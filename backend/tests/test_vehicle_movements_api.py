"""Vehicle check-out and return movement API, permissions, conflicts, and concurrency tests."""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from threading import Barrier
from typing import Any

from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session, sessionmaker

from app.api.deps import get_current_user
from app.db.models import (
    AuditLog,
    Base,
    Employee,
    User,
    UserPermission,
    Vehicle,
    VehicleOdometerReading,
    VehicleSite,
)
from app.db.session import attach_sqlite_pragmas, get_db
from app.main import create_app


def _make_user(db: Session, *, role: str, email: str, capabilities: tuple[str, ...] = ()) -> User:
    user = User(email=email, password_hash="x", role=role, status="active")
    db.add(user)
    db.commit()
    db.refresh(user)
    db.add_all(
        UserPermission(user_id=user.id, capability=capability, effect="grant")
        for capability in capabilities
    )
    db.commit()
    return user


def _client_for(db: Session, user: User) -> TestClient:
    app = create_app()
    app.dependency_overrides[get_db] = lambda: db
    app.dependency_overrides[get_current_user] = lambda: user
    return TestClient(app, raise_server_exceptions=True)


def _seed_vehicle_and_employee(db: Session) -> tuple[Vehicle, Employee]:
    site = VehicleSite(name_ar="المقر الرئيسي", name_en="Main HQ", active=True)
    db.add(site)
    db.flush()
    vehicle = Vehicle(
        plate_code="14",
        plate_number="58216",
        traffic_code="1180021637",
        type_ar="تويوتا كامري",
        type_en="Toyota Camry",
        class_ar="مركبة خفيفة",
        class_en="Light vehicle",
        site_id=site.id,
        license_start=date(2026, 1, 1),
        license_expiry=date(2099, 12, 31),
    )
    employee = Employee(
        id="G1001",
        name_en="Synthetic Driver",
        name_ar="سائق تجريبي",
        doj=date(2024, 1, 1),
    )
    db.add_all([vehicle, employee])
    db.commit()
    db.refresh(vehicle)
    return vehicle, employee


def test_checkout_return_roundtrip_audit_and_odometer_independence(api_db: Session) -> None:
    vehicle, employee = _seed_vehicle_and_employee(api_db)
    editor = _make_user(
        api_db,
        role="operator",
        email="fleet-editor@test.ae",
        capabilities=("vehicles.view", "vehicles.edit"),
    )
    client = _client_for(api_db, editor)

    out_time = (datetime.now(UTC) - timedelta(hours=3)).replace(microsecond=0)
    return_time = (datetime.now(UTC) - timedelta(hours=1)).replace(microsecond=0)

    # 1. Check out the vehicle.
    checkout_res = client.post(
        "/api/v1/vehicles/movements/checkout",
        json={
            "vehicle_id": vehicle.id,
            "employee_id": employee.id,
            "checked_out_at": out_time.isoformat(),
            "checkout_odometer_km": 15200,
            "checkout_notes": "Synthetic site patrol",
        },
    )
    assert checkout_res.status_code == 201, checkout_res.text
    checked_out = checkout_res.json()
    assert checked_out["status"] == "out"
    assert checked_out["vehicle_id"] == vehicle.id
    assert checked_out["employee_id"] == employee.id
    assert checked_out["employee_name_en"] == "Synthetic Driver"
    assert checked_out["checkout_odometer_km"] == 15200
    assert checked_out["checked_out_by_actor"] == "fleet-editor@test.ae"
    assert checked_out["returned_at"] is None
    assert checked_out["distance_km"] is None

    # 2. Verify summary, fleet list, and vehicle detail reflect checked-out state + employee.
    summary_res = client.get("/api/v1/vehicles/summary")
    assert summary_res.status_code == 200
    assert summary_res.json()["vehicles_out"] == 1

    list_res = client.get("/api/v1/vehicles")
    assert list_res.status_code == 200
    list_item = list_res.json()[0]
    assert list_item["availability_status"] == "out"
    assert list_item["active_movement_id"] == checked_out["id"]
    assert list_item["active_movement_employee_id"] == employee.id
    assert list_item["active_movement_employee_name_en"] == "Synthetic Driver"

    detail_res = client.get(f"/api/v1/vehicles/{vehicle.id}")
    assert detail_res.status_code == 200
    detail = detail_res.json()
    assert detail["availability_status"] == "out"
    assert len(detail["movements"]) == 1

    # 3. Return the vehicle with full assessment and damaged zones.
    return_res = client.post(
        f"/api/v1/vehicles/movements/{checked_out['id']}/return",
        json={
            "returned_at": return_time.isoformat(),
            "return_odometer_km": 15340,
            "fuel_level": "three_quarters",
            "cleanliness": "acceptable",
            "condition_status": "damaged",
            "damage_zones": ["left_front_door", "front_bumper", "front_bumper"],
            "return_notes": "Minor scuff on left front door",
        },
    )
    assert return_res.status_code == 200, return_res.text
    returned = return_res.json()
    assert returned["status"] == "returned"
    assert returned["return_odometer_km"] == 15340
    assert returned["distance_km"] == 140
    assert returned["fuel_level"] == "three_quarters"
    assert returned["cleanliness"] == "acceptable"
    assert returned["condition_status"] == "damaged"
    # Deduplicated and canonicalized
    assert returned["damage_zones"] == ["front_bumper", "left_front_door"]
    assert returned["return_notes"] == "Minor scuff on left front door"
    assert returned["returned_by_actor"] == "fleet-editor@test.ae"

    # 4. Reload verifies full persistence and vehicle returns to available.
    reloaded = client.get(f"/api/v1/vehicles/movements/{checked_out['id']}").json()
    assert reloaded == returned
    assert client.get("/api/v1/vehicles/summary").json()["vehicles_out"] == 0
    assert client.get(f"/api/v1/vehicles/{vehicle.id}").json()["availability_status"] == "available"

    # 5. Per-vehicle movements endpoint returns the record.
    per_vehicle = client.get(f"/api/v1/vehicles/{vehicle.id}/movements").json()
    assert len(per_vehicle) == 1
    assert per_vehicle[0]["id"] == checked_out["id"]

    for query in ("٥٨٢١٦", "G۱۰۰۱"):  # noqa: RUF001 - operator-entered digits
        response = client.get("/api/v1/vehicles/movements", params={"q": query})
        assert [row["id"] for row in response.json()] == [checked_out["id"]]

    # 6. Audit logs record both events with the exact actor.
    audits = list(
        api_db.scalars(
            select(AuditLog)
            .where(AuditLog.entity_type == "vehicle", AuditLog.entity_id == vehicle.id)
            .order_by(AuditLog.id.asc())
        )
    )
    assert [entry.action for entry in audits] == ["vehicle.checked_out", "vehicle.returned"]
    assert all(entry.actor == "fleet-editor@test.ae" for entry in audits)

    # 7. Monthly mileage register remains strictly separate.
    assert api_db.scalars(select(VehicleOdometerReading)).all() == []


def test_movement_permissions(api_db: Session) -> None:
    vehicle, employee = _seed_vehicle_and_employee(api_db)
    viewer = _make_user(
        api_db,
        role="operator",
        email="fleet-viewer@test.ae",
        capabilities=("vehicles.view",),
    )
    no_access = _make_user(
        api_db,
        role="operator",
        email="no-vehicles@test.ae",
        capabilities=(),
    )
    editor = _make_user(
        api_db,
        role="operator",
        email="fleet-editor-perm@test.ae",
        capabilities=("vehicles.view", "vehicles.edit"),
    )

    viewer_client = _client_for(api_db, viewer)
    no_access_client = _client_for(api_db, no_access)
    editor_client = _client_for(api_db, editor)

    out_time = (datetime.now(UTC) - timedelta(hours=2)).replace(microsecond=0).isoformat()
    checkout_payload = {
        "vehicle_id": vehicle.id,
        "employee_id": employee.id,
        "checked_out_at": out_time,
        "checkout_odometer_km": 1000,
    }

    # No vehicles.view -> 403 on reads.
    assert no_access_client.get("/api/v1/vehicles/movements").status_code == 403
    assert no_access_client.get(f"/api/v1/vehicles/{vehicle.id}/movements").status_code == 403

    # vehicles.view without vehicles.edit -> can read, 403 on checkout.
    assert viewer_client.get("/api/v1/vehicles/movements").status_code == 200
    assert (
        viewer_client.post("/api/v1/vehicles/movements/checkout", json=checkout_payload).status_code
        == 403
    )

    # Editor checks out; viewer can inspect it, but gets 403 on return.
    created = editor_client.post("/api/v1/vehicles/movements/checkout", json=checkout_payload)
    assert created.status_code == 201
    movement_id = created.json()["id"]

    assert viewer_client.get(f"/api/v1/vehicles/movements/{movement_id}").status_code == 200
    assert (
        viewer_client.post(
            f"/api/v1/vehicles/movements/{movement_id}/return",
            json={
                "returned_at": (datetime.now(UTC) - timedelta(hours=1)).isoformat(),
                "return_odometer_km": 1020,
                "fuel_level": "full",
                "cleanliness": "clean",
                "condition_status": "no_damage",
                "damage_zones": [],
            },
        ).status_code
        == 403
    )


def test_conflicts_validations_and_archive_interaction(api_db: Session) -> None:
    vehicle, employee = _seed_vehicle_and_employee(api_db)
    admin = _make_user(api_db, role="admin", email="fleet-admin@test.ae")
    client = _client_for(api_db, admin)

    t1 = (datetime.now(UTC) - timedelta(hours=5)).replace(microsecond=0)
    t2 = (datetime.now(UTC) - timedelta(hours=3)).replace(microsecond=0)
    t3 = (datetime.now(UTC) - timedelta(hours=1)).replace(microsecond=0)

    # Unknown employee -> 404.
    bad_emp = client.post(
        "/api/v1/vehicles/movements/checkout",
        json={
            "vehicle_id": vehicle.id,
            "employee_id": "G9999",
            "checked_out_at": t1.isoformat(),
            "checkout_odometer_km": 5000,
        },
    )
    assert bad_emp.status_code == 404
    assert bad_emp.json()["error"]["code"] == "EMPLOYEE_NOT_FOUND"

    # Future checkout timestamp -> 422.
    future_res = client.post(
        "/api/v1/vehicles/movements/checkout",
        json={
            "vehicle_id": vehicle.id,
            "employee_id": employee.id,
            "checked_out_at": (datetime.now(UTC) + timedelta(hours=2)).isoformat(),
            "checkout_odometer_km": 5000,
        },
    )
    assert future_res.status_code == 422
    assert future_res.json()["error"]["code"] == "VEHICLE_MOVEMENT_FUTURE_TIMESTAMP"

    # Valid checkout.
    first = client.post(
        "/api/v1/vehicles/movements/checkout",
        json={
            "vehicle_id": vehicle.id,
            "employee_id": employee.id,
            "checked_out_at": t1.isoformat(),
            "checkout_odometer_km": 5000,
        },
    )
    assert first.status_code == 201
    m1_id = first.json()["id"]

    # Competing second checkout while open -> 409 VEHICLE_ALREADY_CHECKED_OUT.
    competing = client.post(
        "/api/v1/vehicles/movements/checkout",
        json={
            "vehicle_id": vehicle.id,
            "employee_id": employee.id,
            "checked_out_at": t2.isoformat(),
            "checkout_odometer_km": 5000,
        },
    )
    assert competing.status_code == 409
    assert competing.json()["error"]["code"] == "VEHICLE_ALREADY_CHECKED_OUT"

    # Cannot archive while checked out -> 409 VEHICLE_CHECKED_OUT.
    archive_out = client.post(f"/api/v1/vehicles/{vehicle.id}/archive")
    assert archive_out.status_code == 409
    assert archive_out.json()["error"]["code"] == "VEHICLE_CHECKED_OUT"

    # Return before checkout -> 422.
    early_return = client.post(
        f"/api/v1/vehicles/movements/{m1_id}/return",
        json={
            "returned_at": (t1 - timedelta(minutes=10)).isoformat(),
            "return_odometer_km": 5050,
            "fuel_level": "half",
            "cleanliness": "clean",
            "condition_status": "no_damage",
            "damage_zones": [],
        },
    )
    assert early_return.status_code == 422
    assert early_return.json()["error"]["code"] == "VEHICLE_MOVEMENT_RETURN_BEFORE_CHECKOUT"

    # Return odometer regression -> 422.
    low_km = client.post(
        f"/api/v1/vehicles/movements/{m1_id}/return",
        json={
            "returned_at": t2.isoformat(),
            "return_odometer_km": 4999,
            "fuel_level": "half",
            "cleanliness": "clean",
            "condition_status": "no_damage",
            "damage_zones": [],
        },
    )
    assert low_km.status_code == 422
    assert low_km.json()["error"]["code"] == "VEHICLE_MOVEMENT_ODOMETER_REGRESSION"

    # Condition / damage_zones mismatches -> 422.
    assert (
        client.post(
            f"/api/v1/vehicles/movements/{m1_id}/return",
            json={
                "returned_at": t2.isoformat(),
                "return_odometer_km": 5050,
                "fuel_level": "half",
                "cleanliness": "clean",
                "condition_status": "damaged",
                "damage_zones": [],
            },
        ).status_code
        == 422
    )
    assert (
        client.post(
            f"/api/v1/vehicles/movements/{m1_id}/return",
            json={
                "returned_at": t2.isoformat(),
                "return_odometer_km": 5050,
                "fuel_level": "half",
                "cleanliness": "clean",
                "condition_status": "no_damage",
                "damage_zones": ["roof"],
            },
        ).status_code
        == 422
    )

    # Valid return with no_damage.
    returned = client.post(
        f"/api/v1/vehicles/movements/{m1_id}/return",
        json={
            "returned_at": t2.isoformat(),
            "return_odometer_km": 5050,
            "fuel_level": "full",
            "cleanliness": "clean",
            "condition_status": "no_damage",
            "damage_zones": [],
        },
    )
    assert returned.status_code == 200
    assert returned.json()["distance_km"] == 50

    # Second return on same movement -> 409 VEHICLE_MOVEMENT_ALREADY_RETURNED.
    second_return = client.post(
        f"/api/v1/vehicles/movements/{m1_id}/return",
        json={
            "returned_at": t3.isoformat(),
            "return_odometer_km": 5060,
            "fuel_level": "half",
            "cleanliness": "dirty",
            "condition_status": "no_damage",
            "damage_zones": [],
        },
    )
    assert second_return.status_code == 409
    assert second_return.json()["error"]["code"] == "VEHICLE_MOVEMENT_ALREADY_RETURNED"

    # Chronological nonoverlap: new checkout earlier than t2 -> 409 VEHICLE_MOVEMENT_TIME_OVERLAP.
    overlap_res = client.post(
        "/api/v1/vehicles/movements/checkout",
        json={
            "vehicle_id": vehicle.id,
            "employee_id": employee.id,
            "checked_out_at": (t2 - timedelta(minutes=5)).isoformat(),
            "checkout_odometer_km": 5050,
        },
    )
    assert overlap_res.status_code == 409
    assert overlap_res.json()["error"]["code"] == "VEHICLE_MOVEMENT_TIME_OVERLAP"

    # Monotonic mileage across movements: checkout km below previous return km (5050) -> 422.
    regress_res = client.post(
        "/api/v1/vehicles/movements/checkout",
        json={
            "vehicle_id": vehicle.id,
            "employee_id": employee.id,
            "checked_out_at": t3.isoformat(),
            "checkout_odometer_km": 5049,
        },
    )
    assert regress_res.status_code == 422
    assert regress_res.json()["error"]["code"] == "VEHICLE_MOVEMENT_ODOMETER_REGRESSION"

    # Now archiving succeeds because vehicle is available.
    archive_ok = client.post(f"/api/v1/vehicles/{vehicle.id}/archive")
    assert archive_ok.status_code == 200

    # Checking out an archived vehicle -> 409 VEHICLE_ARCHIVED.
    archived_checkout = client.post(
        "/api/v1/vehicles/movements/checkout",
        json={
            "vehicle_id": vehicle.id,
            "employee_id": employee.id,
            "checked_out_at": t3.isoformat(),
            "checkout_odometer_km": 5050,
        },
    )
    assert archived_checkout.status_code == 409
    assert archived_checkout.json()["error"]["code"] == "VEHICLE_ARCHIVED"

    # Historical movements remain readable on the archived vehicle.
    archived_history = client.get(f"/api/v1/vehicles/{vehicle.id}/movements")
    assert archived_history.status_code == 200
    assert len(archived_history.json()) == 1
    assert archived_history.json()[0]["vehicle_archived"] is True


def test_concurrent_checkout_and_atomic_return_once(tmp_path: Path) -> None:
    db_file = tmp_path / "concurrent-movements.db"
    engine = create_engine(
        f"sqlite:///{db_file}",
        connect_args={"check_same_thread": False, "timeout": 30},
    )
    attach_sqlite_pragmas(engine)
    Base.metadata.create_all(engine)
    SessionFactory = sessionmaker(bind=engine, autoflush=False, autocommit=False)

    try:
        with SessionFactory() as seed_db:
            vehicle, employee = _seed_vehicle_and_employee(seed_db)
            editor = _make_user(
                seed_db,
                role="operator",
                email="concurrent-editor@test.ae",
                capabilities=("vehicles.view", "vehicles.edit", "vehicles.delete"),
            )
            vehicle_id = vehicle.id
            employee_id = employee.id
            editor_id = editor.id

        out_time = (datetime.now(UTC) - timedelta(hours=2)).replace(microsecond=0).isoformat()
        return_time = (datetime.now(UTC) - timedelta(hours=1)).replace(microsecond=0).isoformat()

        def make_client() -> TestClient:
            app = create_app()

            def _get_db():
                session = SessionFactory()
                try:
                    yield session
                finally:
                    session.close()

            def _get_user() -> User:
                with SessionFactory() as session:
                    user = session.get(User, editor_id)
                    assert user is not None
                    session.expunge(user)
                    return user

            app.dependency_overrides[get_db] = _get_db
            app.dependency_overrides[get_current_user] = _get_user
            return TestClient(app, raise_server_exceptions=True)

        # Two threads race to check out the same vehicle simultaneously.
        checkout_barrier = Barrier(2)

        def run_checkout() -> tuple[int, dict[str, Any]]:
            client = make_client()
            checkout_barrier.wait()
            res = client.post(
                "/api/v1/vehicles/movements/checkout",
                json={
                    "vehicle_id": vehicle_id,
                    "employee_id": employee_id,
                    "checked_out_at": out_time,
                    "checkout_odometer_km": 9000,
                },
            )
            return res.status_code, res.json()

        with ThreadPoolExecutor(max_workers=2) as pool:
            checkout_results = [
                f.result() for f in [pool.submit(run_checkout), pool.submit(run_checkout)]
            ]

        statuses = sorted(status_code for status_code, _ in checkout_results)
        assert statuses == [201, 409]
        winner_body = next(body for code, body in checkout_results if code == 201)
        loser_body = next(body for code, body in checkout_results if code == 409)
        assert loser_body["error"]["code"] == "VEHICLE_ALREADY_CHECKED_OUT"
        movement_id = winner_body["id"]

        # Two threads race to return the exact same movement simultaneously.
        return_barrier = Barrier(2)

        def run_return() -> tuple[int, dict[str, Any]]:
            client = make_client()
            return_barrier.wait()
            res = client.post(
                f"/api/v1/vehicles/movements/{movement_id}/return",
                json={
                    "returned_at": return_time,
                    "return_odometer_km": 9120,
                    "fuel_level": "half",
                    "cleanliness": "clean",
                    "condition_status": "no_damage",
                    "damage_zones": [],
                },
            )
            return res.status_code, res.json()

        with ThreadPoolExecutor(max_workers=2) as pool:
            return_results = [
                f.result() for f in [pool.submit(run_return), pool.submit(run_return)]
            ]

        return_statuses = sorted(status_code for status_code, _ in return_results)
        assert return_statuses == [200, 409]
        return_loser = next(body for code, body in return_results if code == 409)
        assert return_loser["error"]["code"] == "VEHICLE_MOVEMENT_ALREADY_RETURNED"

        # At minute precision, two successive trips can share a timestamp.
        client = make_client()
        for km in (9120, 9121):
            trip = client.post(
                "/api/v1/vehicles/movements/checkout",
                json={
                    "vehicle_id": vehicle_id,
                    "employee_id": employee_id,
                    "checked_out_at": return_time,
                    "checkout_odometer_km": km,
                },
            )
            assert trip.status_code == 201, trip.text
            returned = client.post(
                f"/api/v1/vehicles/movements/{trip.json()['id']}/return",
                json={
                    "returned_at": return_time,
                    "return_odometer_km": km + 1,
                    "fuel_level": "half",
                    "cleanliness": "clean",
                    "condition_status": "no_damage",
                },
            )
            assert returned.status_code == 200, returned.text

        # A car may be checked out or archived; concurrent requests cannot do both.
        race = Barrier(2)

        def race_request(archive: bool) -> int:
            racer = make_client()
            race.wait()
            if archive:
                return racer.post(f"/api/v1/vehicles/{vehicle_id}/archive").status_code
            return racer.post(
                "/api/v1/vehicles/movements/checkout",
                json={
                    "vehicle_id": vehicle_id,
                    "employee_id": employee_id,
                    "checked_out_at": return_time,
                    "checkout_odometer_km": 9122,
                },
            ).status_code

        with ThreadPoolExecutor(max_workers=2) as pool:
            checkout = pool.submit(race_request, False)
            archive = pool.submit(race_request, True)
            assert (checkout.result(), archive.result()) in {(201, 409), (409, 200)}

    finally:
        engine.dispose()
