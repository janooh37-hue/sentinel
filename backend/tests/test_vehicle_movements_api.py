"""Vehicle check-out and return movement API, permissions, conflicts, and concurrency tests."""

from __future__ import annotations

import json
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
    VehicleMovement,
    VehicleOdometerReading,
    VehicleSite,
)
from app.db.session import attach_sqlite_pragmas, get_db
from app.main import create_app
from app.services import employee_id_change_service
from app.services.auth_service import set_user_employee_link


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
            "checkout_fuel_level": "full",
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
    assert checked_out["checkout_fuel_level"] == "full"
    assert checked_out["fuel_level"] is None
    assert checked_out["checked_out_by_actor"] == "fleet-editor@test.ae"
    assert checked_out["checkout_recorder"] is None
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
    assert list_item["active_movement_employee_name_ar"] == "سائق تجريبي"
    assert list_item["active_movement_checked_out_at"] is not None
    assert list_item["active_movement_odometer_km"] == 15200
    assert list_item["active_movement_checkout_fuel_level"] == "full"

    detail_res = client.get(f"/api/v1/vehicles/{vehicle.id}")
    assert detail_res.status_code == 200
    detail = detail_res.json()
    assert detail["availability_status"] == "out"
    assert detail["active_movement_checkout_fuel_level"] == "full"
    assert len(detail["movements"]) == 1
    assert detail["movements"][0]["checkout_fuel_level"] == "full"
    assert detail["movements"][0]["fuel_level"] is None

    # Both movement read paths expose checkout_fuel_level while out.
    register_out = client.get("/api/v1/vehicles/movements", params={"status": "out"}).json()
    assert len(register_out) == 1
    assert register_out[0]["checkout_fuel_level"] == "full"
    assert register_out[0]["fuel_level"] is None

    per_vehicle_out = client.get(f"/api/v1/vehicles/{vehicle.id}/movements").json()
    assert len(per_vehicle_out) == 1
    assert per_vehicle_out[0]["checkout_fuel_level"] == "full"
    assert per_vehicle_out[0]["fuel_level"] is None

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
    assert returned["checkout_fuel_level"] == "full"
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
    assert per_vehicle[0]["checkout_fuel_level"] == "full"
    assert per_vehicle[0]["fuel_level"] == "three_quarters"

    register_all = client.get("/api/v1/vehicles/movements").json()
    assert len(register_all) == 1
    assert register_all[0]["checkout_fuel_level"] == "full"
    assert register_all[0]["fuel_level"] == "three_quarters"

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
    assert audits[0].payload is not None
    assert audits[1].payload is not None
    checkout_audit = json.loads(audits[0].payload)
    return_audit = json.loads(audits[1].payload)
    assert checkout_audit["checkout_fuel_level"] == "full"
    assert checkout_audit["checkout_odometer_km"] == 15200
    assert return_audit["fuel_level"] == "three_quarters"

    # 7. Monthly mileage register remains strictly separate.
    assert api_db.scalars(select(VehicleOdometerReading)).all() == []


def test_recorder_is_the_operator_at_save_not_the_driver_or_a_later_link(api_db: Session) -> None:
    vehicle, driver = _seed_vehicle_and_employee(api_db)
    clerk = _make_user(api_db, role="admin", email="desk@test.ae")
    receiver = _make_user(api_db, role="admin", email="returns@test.ae")
    for number, name in (("G3664", "Desk Clerk"), ("G1288", "Return Clerk")):
        api_db.add(Employee(id=number, name_en=name, doj=date(2024, 1, 1)))
    api_db.commit()
    clerk.employee_id = "G3664"
    receiver.employee_id = "G1288"
    api_db.commit()
    client = _client_for(api_db, clerk)
    now = datetime.now(UTC)
    checkout = client.post(
        "/api/v1/vehicles/movements/checkout",
        json={
            "vehicle_id": vehicle.id,
            "employee_id": driver.id,
            "checked_out_at": (now - timedelta(hours=4)).isoformat(),
            "checkout_odometer_km": 5000,
            "checkout_fuel_level": "full",
        },
    )
    assert checkout.status_code == 201, checkout.text
    assert checkout.json()["checkout_recorder"]["id"] == "G3664"
    path = f"/api/v1/vehicles/movements/{checkout.json()['id']}"
    set_user_employee_link(api_db, clerk.id, employee_id=None)
    returned = _client_for(api_db, receiver).post(
        f"{path}/return",
        json={
            "returned_at": (now - timedelta(hours=1)).isoformat(),
            "return_odometer_km": 5060,
            "fuel_level": "full",
            "cleanliness": "clean",
            "condition_status": "no_damage",
        },
    )
    assert returned.status_code == 200, returned.text
    detail = client.get(path).json()
    assert detail["employee_id"] == driver.id
    assert detail["checkout_recorder"] == {"id": "G3664", "name_en": "Desk Clerk", "name_ar": None}
    assert detail["return_recorder"] == {"id": "G1288", "name_en": "Return Clerk", "name_ar": None}

    employee_id_change_service.change(api_db, receiver, "G3664", "G3665", "Correct number")
    assert client.get(path).json()["checkout_recorder"]["id"] == "G3665"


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
        "checkout_fuel_level": "half",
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
            "checkout_fuel_level": "three_quarters",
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
            "checkout_fuel_level": "three_quarters",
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
            "checkout_fuel_level": "three_quarters",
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
            "checkout_fuel_level": "three_quarters",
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
            "checkout_fuel_level": "full",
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
            "checkout_fuel_level": "full",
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
            "checkout_fuel_level": "full",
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
                    "checkout_fuel_level": "full",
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
                    "checkout_fuel_level": "half",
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
                    "checkout_fuel_level": "half",
                },
            ).status_code

        with ThreadPoolExecutor(max_workers=2) as pool:
            checkout = pool.submit(race_request, False)
            archive = pool.submit(race_request, True)
            assert (checkout.result(), archive.result()) in {(201, 409), (409, 200)}

    finally:
        engine.dispose()


def test_checkout_fuel_level_required_and_validated(api_db: Session) -> None:
    vehicle, employee = _seed_vehicle_and_employee(api_db)
    editor = _make_user(
        api_db,
        role="operator",
        email="fuel-validator@test.ae",
        capabilities=("vehicles.view", "vehicles.edit"),
    )
    client = _client_for(api_db, editor)
    out_time = (datetime.now(UTC) - timedelta(hours=1)).replace(microsecond=0).isoformat()

    # Missing checkout_fuel_level -> 422.
    missing_res = client.post(
        "/api/v1/vehicles/movements/checkout",
        json={
            "vehicle_id": vehicle.id,
            "employee_id": employee.id,
            "checked_out_at": out_time,
            "checkout_odometer_km": 1000,
        },
    )
    assert missing_res.status_code == 422

    # Explicit null checkout_fuel_level -> 422.
    null_res = client.post(
        "/api/v1/vehicles/movements/checkout",
        json={
            "vehicle_id": vehicle.id,
            "employee_id": employee.id,
            "checked_out_at": out_time,
            "checkout_odometer_km": 1000,
            "checkout_fuel_level": None,
        },
    )
    assert null_res.status_code == 422

    # Invalid enum value -> 422.
    bad_enum_res = client.post(
        "/api/v1/vehicles/movements/checkout",
        json={
            "vehicle_id": vehicle.id,
            "employee_id": employee.id,
            "checked_out_at": out_time,
            "checkout_odometer_km": 1000,
            "checkout_fuel_level": "overflow",
        },
    )
    assert bad_enum_res.status_code == 422


def test_legacy_null_checkout_fuel_reads_and_closes_without_invented_data(
    api_db: Session,
) -> None:
    vehicle, employee = _seed_vehicle_and_employee(api_db)
    editor = _make_user(
        api_db,
        role="operator",
        email="legacy-editor@test.ae",
        capabilities=("vehicles.view", "vehicles.edit"),
    )
    client = _client_for(api_db, editor)

    t1 = (datetime.now(UTC) - timedelta(hours=6)).replace(tzinfo=None, microsecond=0)
    t2 = (datetime.now(UTC) - timedelta(hours=4)).replace(tzinfo=None, microsecond=0)
    t3 = (datetime.now(UTC) - timedelta(hours=2)).replace(tzinfo=None, microsecond=0)
    t4 = (datetime.now(UTC) - timedelta(hours=1)).replace(microsecond=0)

    legacy_returned = VehicleMovement(
        vehicle_id=vehicle.id,
        employee_id=employee.id,
        status="returned",
        checked_out_at=t1,
        checkout_odometer_km=1000,
        checkout_fuel_level=None,
        returned_at=t2,
        return_odometer_km=1080,
        distance_km=80,
        fuel_level="half",
        cleanliness="clean",
        condition_status="no_damage",
        damage_zones=[],
        created_at=t1,
    )
    legacy_open = VehicleMovement(
        vehicle_id=vehicle.id,
        employee_id=employee.id,
        status="out",
        checked_out_at=t3,
        checkout_odometer_km=1080,
        checkout_fuel_level=None,
        damage_zones=[],
        created_at=t3,
    )
    api_db.add_all([legacy_returned, legacy_open])
    api_db.commit()
    api_db.refresh(legacy_returned)
    api_db.refresh(legacy_open)

    # Vehicle list & detail expose open movement metadata with null checkout_fuel_level.
    list_item = client.get("/api/v1/vehicles").json()[0]
    assert list_item["availability_status"] == "out"
    assert list_item["active_movement_id"] == legacy_open.id
    assert list_item["active_movement_employee_id"] == employee.id
    assert list_item["active_movement_checkout_fuel_level"] is None

    detail = client.get(f"/api/v1/vehicles/{vehicle.id}").json()
    assert detail["active_movement_checkout_fuel_level"] is None
    assert {m["id"]: (m["checkout_fuel_level"], m["fuel_level"]) for m in detail["movements"]} == {
        legacy_returned.id: (None, "half"),
        legacy_open.id: (None, None),
    }

    # Both movement read paths preserve NULL checkout_fuel_level without inventing values.
    for path in ("/api/v1/vehicles/movements", f"/api/v1/vehicles/{vehicle.id}/movements"):
        rows = client.get(path).json()
        assert {r["id"]: (r["checkout_fuel_level"], r["fuel_level"]) for r in rows} == {
            legacy_returned.id: (None, "half"),
            legacy_open.id: (None, None),
        }

    # Legacy open trip closes cleanly while keeping checkout_fuel_level NULL.
    close_res = client.post(
        f"/api/v1/vehicles/movements/{legacy_open.id}/return",
        json={
            "returned_at": t4.isoformat(),
            "return_odometer_km": 1150,
            "fuel_level": "quarter",
            "cleanliness": "acceptable",
            "condition_status": "no_damage",
            "damage_zones": [],
        },
    )
    assert close_res.status_code == 200, close_res.text
    closed = close_res.json()
    assert closed["status"] == "returned"
    assert closed["checkout_fuel_level"] is None
    assert closed["fuel_level"] == "quarter"
    assert closed["distance_km"] == 70

    reloaded = client.get(f"/api/v1/vehicles/movements/{legacy_open.id}").json()
    assert reloaded["checkout_fuel_level"] is None
    assert reloaded["fuel_level"] == "quarter"


def test_register_history_plate_and_nonplate_search(api_db: Session) -> None:
    site = VehicleSite(name_ar="المقر الرئيسي", name_en="Main HQ", active=True)
    api_db.add(site)
    api_db.flush()

    v1 = Vehicle(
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
    v2 = Vehicle(
        plate_code="15",
        plate_number="58216",
        traffic_code="1180021638",
        type_ar="نيسان باترول",
        type_en="Nissan Patrol",
        class_ar="مركبة خفيفة",
        class_en="Light vehicle",
        site_id=site.id,
        license_start=date(2026, 1, 1),
        license_expiry=date(2099, 12, 31),
    )
    v3 = Vehicle(
        plate_code="1",
        plate_number="458216",
        traffic_code="1180021639",
        type_ar="فورد ترانزيت",
        type_en="Ford Transit",
        class_ar="حافلة",
        class_en="Bus",
        site_id=site.id,
        license_start=date(2026, 1, 1),
        license_expiry=date(2099, 12, 31),
    )
    v4 = Vehicle(
        plate_code=None,
        plate_number="77321",
        traffic_code="1180021640",
        type_ar="حافلة هيونداي",
        type_en="Hyundai Bus",
        class_ar="حافلة",
        class_en="Bus",
        site_id=site.id,
        license_start=date(2026, 1, 1),
        license_expiry=date(2099, 12, 31),
    )
    emp1 = Employee(
        id="G1001",
        name_en="Synthetic Driver",
        name_ar="سائق تجريبي",
        doj=date(2024, 1, 1),
    )
    emp2 = Employee(
        id="G2002",
        name_en="Other Operator",
        name_ar="موظف آخر",
        doj=date(2024, 1, 1),
    )
    api_db.add_all([v1, v2, v3, v4, emp1, emp2])
    api_db.commit()

    editor = _make_user(
        api_db,
        role="operator",
        email="search-editor@test.ae",
        capabilities=("vehicles.view", "vehicles.edit"),
    )
    client = _client_for(api_db, editor)
    out_time = (datetime.now(UTC) - timedelta(hours=2)).replace(microsecond=0).isoformat()

    def checkout(vehicle_id: int, employee_id: str, notes: str) -> int:
        res = client.post(
            "/api/v1/vehicles/movements/checkout",
            json={
                "vehicle_id": vehicle_id,
                "employee_id": employee_id,
                "checked_out_at": out_time,
                "checkout_odometer_km": 1000,
                "checkout_fuel_level": "full",
                "checkout_notes": notes,
            },
        )
        assert res.status_code == 201, res.text
        return int(res.json()["id"])

    m1 = checkout(v1.id, emp1.id, "Airport dropoff")
    m2 = checkout(v2.id, emp2.id, "Garage check")
    m3 = checkout(v3.id, emp2.id, "Site shuttle")
    m4 = checkout(v4.id, emp2.id, "Depot transfer")

    def search_ids(query: str) -> set[int]:
        res = client.get("/api/v1/vehicles/movements", params={"q": query})
        assert res.status_code == 200, res.text
        return {row["id"] for row in res.json()}

    # Common separators + Arabic/Persian digits match only code 14 / number 58216 (m1),
    # never code 15 / 58216 (m2), code 1 / 458216 (m3), or no-code 77321 (m4).
    for query in (
        "14 \\ 58216",
        "14\\58216",
        "14/58216",
        "14 / 58216",
        "14-58216",
        "14 - 58216",
        "14\u201358216",
        "14\u201458216",
        "14 58216",
        "14   58216",
        "14|58216",
        "\u200e14 \\ 58216\u200f",
        "14/582",
        "14-216",
        "14/",
        "١٤/٥٨٢١٦",
        "١٤\\٥٨٢١٦",
        "١٤-٥٨٢١٦",
        "١٤ ٥٨٢١٦",
        "۱۴/۵۸۲۱۶",
        "۱۴\\۵۸۲۱۶",
        "۱۴-۵۸۲۱۶",
        "۱۴ ۵۸۲۱۶",
    ):
        assert search_ids(query) == {m1}, f"Failed for query={query!r}"

    # Full concatenated code+number (Latin, Arabic-Indic, Persian).
    for query in (
        "1458216",
        "١٤٥٨٢١٦",
        "۱۴۵۸۲۱۶",
    ):
        assert search_ids(query) == {m1, m3}, f"Failed for query={query!r}"

    for query in (
        "1558216",
        "١٥٥٨٢١٦",
        "۱۵۵۸۲۱۶",
    ):
        assert search_ids(query) == {m2}, f"Failed for query={query!r}"

    # Bare plate number without code works for all digit scripts; separated code does not match no-code vehicle.
    for query in (
        "77321",
        "٧٧٣٢١",
        "۷۷۳۲۱",
    ):
        assert search_ids(query) == {m4}, f"Failed for query={query!r}"
    assert search_ids("14/77321") == set()

    # Non-plate and employee searches remain intact.
    assert search_ids("G1001") == {m1}
    assert search_ids("g1001") == {m1}
    assert search_ids("G١٠٠١") == {m1}  # noqa: RUF001 - operator-entered Arabic digits
    assert search_ids("G۱۰۰۱") == {m1}  # noqa: RUF001 - operator-entered Persian digits
    assert search_ids("Synthetic Driver") == {m1}
    assert search_ids("  synthetic   driver ") == {m1}
    assert search_ids("سائق تجريبي") == {m1}
    assert search_ids("Patrol") == {m2}
    assert search_ids("باترول") == {m2}
    assert search_ids("Airport") == {m1}
