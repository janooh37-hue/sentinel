"""Backend API, validation, concurrency, archive, and evidence integrity tests for movement damage photos and accident report linking."""

from __future__ import annotations

import io
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from threading import Barrier
from typing import Any

import pytest
from fastapi.testclient import TestClient
from PIL import Image
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session, sessionmaker

from app.api.deps import get_current_user
from app.config import get_settings
from app.core.vehicle_photos import MAX_UPLOAD_BYTES
from app.db.models import (
    Base,
    Employee,
    User,
    UserPermission,
    Vehicle,
    VehicleAccident,
    VehicleMovementPhoto,
    VehicleSite,
)
from app.db.session import attach_sqlite_pragmas, get_db
from app.main import create_app
from app.schemas.vehicle import VehicleAccidentCreate
from app.services import vehicle_movement_service, vehicle_service


def _image_bytes(fmt: str, color: tuple[int, int, int], size: tuple[int, int] = (24, 16)) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", size, color).save(buf, format=fmt)
    return buf.getvalue()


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


def _seed_vehicle_and_employee(
    db: Session,
    *,
    plate_number: str = "58216",
    employee_id: str = "G1001",
) -> tuple[Vehicle, Employee]:
    site = db.scalar(select(VehicleSite).limit(1))
    if site is None:
        site = VehicleSite(name_ar="المقر الرئيسي", name_en="Main HQ", active=True)
        db.add(site)
        db.flush()
    vehicle = Vehicle(
        plate_code="14",
        plate_number=plate_number,
        traffic_code="1180021637",
        type_ar="تويوتا كامري",
        type_en="Toyota Camry",
        class_ar="مركبة خفيفة",
        class_en="Light vehicle",
        site_id=site.id,
        license_start=date(2026, 1, 1),
        license_expiry=date(2099, 12, 31),
    )
    employee = db.get(Employee, employee_id)
    if employee is None:
        employee = Employee(
            id=employee_id,
            name_en="Synthetic Driver",
            name_ar="سائق تجريبي",
            doj=date(2024, 1, 1),
        )
        db.add(employee)
    db.add(vehicle)
    db.commit()
    db.refresh(vehicle)
    return vehicle, employee


def _checkout_and_return(
    client: TestClient,
    *,
    vehicle_id: int,
    employee_id: str,
    damaged: bool = True,
    hours_ago_out: int = 4,
    hours_ago_return: int = 2,
    start_km: int = 10000,
    end_km: int = 10120,
) -> dict[str, Any]:
    out_at = (datetime.now(UTC) - timedelta(hours=hours_ago_out)).replace(microsecond=0)
    ret_at = (datetime.now(UTC) - timedelta(hours=hours_ago_return)).replace(microsecond=0)
    co = client.post(
        "/api/v1/vehicles/movements/checkout",
        json={
            "vehicle_id": vehicle_id,
            "employee_id": employee_id,
            "checked_out_at": out_at.isoformat(),
            "checkout_odometer_km": start_km,
            "checkout_fuel_level": "full",
            "checkout_notes": "Site visit",
        },
    )
    assert co.status_code == 201, co.text
    movement_id = co.json()["id"]
    ret = client.post(
        f"/api/v1/vehicles/movements/{movement_id}/return",
        json={
            "returned_at": ret_at.isoformat(),
            "return_odometer_km": end_km,
            "fuel_level": "three_quarters",
            "cleanliness": "acceptable",
            "condition_status": "damaged" if damaged else "no_damage",
            "damage_zones": ["front_bumper", "right_front_door"] if damaged else [],
            "return_notes": "Scraped bumper on return" if damaged else None,
        },
    )
    assert ret.status_code == 200, ret.text
    return ret.json()


def test_damaged_return_without_and_with_delayed_photos_and_authorized_read(
    api_db: Session,
) -> None:
    vehicle, employee = _seed_vehicle_and_employee(api_db)
    editor = _make_user(
        api_db,
        role="operator",
        email="editor@test.ae",
        capabilities=("vehicles.view", "vehicles.edit"),
    )
    viewer = _make_user(
        api_db,
        role="operator",
        email="viewer@test.ae",
        capabilities=("vehicles.view",),
    )
    editor_client = _client_for(api_db, editor)
    viewer_client = _client_for(api_db, viewer)

    # Damaged return works cleanly with 0 photos.
    movement = _checkout_and_return(
        editor_client, vehicle_id=vehicle.id, employee_id=employee.id, damaged=True
    )
    assert movement["damage_photos"] == []
    assert movement["accident_id"] is None

    # Delayed append: PNG, JPEG, WebP, and extensionless camera capture.
    png_bytes = _image_bytes("PNG", (200, 40, 40))
    jpg_bytes = _image_bytes("JPEG", (40, 180, 60))
    webp_bytes = _image_bytes("WEBP", (40, 60, 200))

    r1 = editor_client.post(
        f"/api/v1/vehicles/movements/{movement['id']}/photos",
        files={"file": ("bumper.png", png_bytes, "image/png")},
    )
    assert r1.status_code == 201, r1.text
    f1 = r1.json()
    assert f1["kind"] == "damage"
    assert f1["media_type"] == "image/png"

    r2 = editor_client.post(
        f"/api/v1/vehicles/movements/{movement['id']}/photos",
        files={"file": ("camera_capture", jpg_bytes, "application/octet-stream")},
    )
    assert r2.status_code == 201, r2.text
    f2 = r2.json()
    assert f2["original_name"] == "camera_capture.jpg"
    assert f2["media_type"] == "image/jpeg"

    r3 = editor_client.post(
        f"/api/v1/vehicles/movements/{movement['id']}/photos",
        files={"file": ("door.webp", webp_bytes, "image/webp")},
    )
    assert r3.status_code == 201, r3.text
    f3 = r3.json()
    assert f3["media_type"] == "image/webp"

    # Idempotent retry of identical image returns existing file without duplicating rows or files.
    retry = editor_client.post(
        f"/api/v1/vehicles/movements/{movement['id']}/photos",
        files={"file": ("bumper-retry.png", png_bytes, "image/png")},
    )
    assert retry.status_code == 201, retry.text
    assert retry.json()["id"] == f1["id"]

    # Movement detail, movements register, and vehicle detail all surface the 3 photos in order.
    detail = viewer_client.get(f"/api/v1/vehicles/movements/{movement['id']}")
    assert detail.status_code == 200
    assert [p["id"] for p in detail.json()["damage_photos"]] == [f1["id"], f2["id"], f3["id"]]

    reg = viewer_client.get("/api/v1/vehicles/movements")
    assert reg.status_code == 200
    assert [p["id"] for p in reg.json()[0]["damage_photos"]] == [f1["id"], f2["id"], f3["id"]]

    veh = viewer_client.get(f"/api/v1/vehicles/{vehicle.id}")
    assert veh.status_code == 200
    veh_json = veh.json()
    assert [p["id"] for p in veh_json["movements"][0]["damage_photos"]] == [
        f1["id"],
        f2["id"],
        f3["id"],
    ]
    # Damage photos never pollute generic vehicle profile/gallery photos.
    assert veh_json["photos"] == []

    # Viewer can read/download the evidence through the authorized vehicle file route.
    img_resp = viewer_client.get(f1["url"])
    assert img_resp.status_code == 200
    assert img_resp.content == png_bytes
    assert img_resp.headers["x-content-type-options"] == "nosniff"


def test_retry_recovers_original_photo_after_post_commit_refresh_failure(
    api_db: Session, monkeypatch: pytest.MonkeyPatch
) -> None:
    vehicle, employee = _seed_vehicle_and_employee(api_db)
    editor = _make_user(
        api_db,
        role="operator",
        email="retry@test.ae",
        capabilities=("vehicles.view", "vehicles.edit"),
    )
    movement = _checkout_and_return(
        _client_for(api_db, editor), vehicle_id=vehicle.id, employee_id=employee.id, damaged=True
    )
    data = _image_bytes("PNG", (80, 80, 80))

    def fail_refresh(*args: Any, **kwargs: Any) -> None:
        raise RuntimeError("refresh unavailable")

    with monkeypatch.context() as patch:
        patch.setattr(api_db, "refresh", fail_refresh)
        with pytest.raises(RuntimeError, match="refresh unavailable"):
            vehicle_movement_service.attach_damage_photo(
                api_db, movement["id"], filename="scratch.png", data=data
            )

    recovered = vehicle_movement_service.attach_damage_photo(
        api_db, movement["id"], filename="scratch.png", data=data
    )
    assert (get_settings().data_dir / recovered.path).read_bytes() == data


def test_authorization_wrong_state_archive_and_invalid_image_validation(
    api_db: Session,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    vehicle, employee = _seed_vehicle_and_employee(api_db)
    editor = _make_user(
        api_db,
        role="operator",
        email="editor2@test.ae",
        capabilities=("vehicles.view", "vehicles.edit"),
    )
    viewer = _make_user(
        api_db,
        role="operator",
        email="viewer2@test.ae",
        capabilities=("vehicles.view",),
    )
    admin = _make_user(
        api_db,
        role="admin",
        email="admin2@test.ae",
        capabilities=("vehicles.view", "vehicles.edit", "vehicles.delete"),
    )
    editor_client = _client_for(api_db, editor)
    viewer_client = _client_for(api_db, viewer)
    admin_client = _client_for(api_db, admin)

    png_bytes = _image_bytes("PNG", (120, 80, 40))

    # Non-existent movement -> 404.
    missing = editor_client.post(
        "/api/v1/vehicles/movements/99999/photos",
        files={"file": ("a.png", png_bytes, "image/png")},
    )
    assert missing.status_code == 404
    assert missing.json()["error"]["code"] == "VEHICLE_MOVEMENT_NOT_FOUND"

    # Generic vehicle file endpoint rejects kind="damage".
    bad_kind = editor_client.post(
        f"/api/v1/vehicles/{vehicle.id}/files",
        data={"kind": "damage"},
        files={"file": ("a.png", png_bytes, "image/png")},
    )
    assert bad_kind.status_code == 422
    assert bad_kind.json()["error"]["code"] == "VEHICLE_FILE_BAD_KIND"

    # Open movement rejects photo upload -> 409.
    out_at = (datetime.now(UTC) - timedelta(hours=6)).replace(microsecond=0)
    open_mov = editor_client.post(
        "/api/v1/vehicles/movements/checkout",
        json={
            "vehicle_id": vehicle.id,
            "employee_id": employee.id,
            "checked_out_at": out_at.isoformat(),
            "checkout_odometer_km": 1000,
            "checkout_fuel_level": "full",
        },
    ).json()
    open_reject = editor_client.post(
        f"/api/v1/vehicles/movements/{open_mov['id']}/photos",
        files={"file": ("a.png", png_bytes, "image/png")},
    )
    assert open_reject.status_code == 409
    assert open_reject.json()["error"]["code"] == "VEHICLE_MOVEMENT_NOT_RETURNED"

    # Returned no_damage movement rejects photo upload -> 422.
    no_dmg_ret = editor_client.post(
        f"/api/v1/vehicles/movements/{open_mov['id']}/return",
        json={
            "returned_at": (out_at + timedelta(hours=1)).isoformat(),
            "return_odometer_km": 1020,
            "fuel_level": "full",
            "cleanliness": "clean",
            "condition_status": "no_damage",
            "damage_zones": [],
        },
    )
    assert no_dmg_ret.status_code == 200
    no_dmg_reject = editor_client.post(
        f"/api/v1/vehicles/movements/{open_mov['id']}/photos",
        files={"file": ("a.png", png_bytes, "image/png")},
    )
    assert no_dmg_reject.status_code == 422
    assert no_dmg_reject.json()["error"]["code"] == "VEHICLE_MOVEMENT_NOT_DAMAGED"

    # Returned damaged movement for validation + permission checks.
    damaged = _checkout_and_return(
        editor_client,
        vehicle_id=vehicle.id,
        employee_id=employee.id,
        damaged=True,
        hours_ago_out=3,
        hours_ago_return=1,
        start_km=1020,
        end_km=1080,
    )

    # Viewer without vehicles.edit gets 403.
    forbidden = viewer_client.post(
        f"/api/v1/vehicles/movements/{damaged['id']}/photos",
        files={"file": ("a.png", png_bytes, "image/png")},
    )
    assert forbidden.status_code == 403

    # Real image validation: empty, fake text as .png, SVG, GIF, extension mismatch, media mismatch, oversized.
    empty = editor_client.post(
        f"/api/v1/vehicles/movements/{damaged['id']}/photos",
        files={"file": ("empty.png", b"", "image/png")},
    )
    assert empty.status_code == 422
    assert empty.json()["error"]["code"] == "VEHICLE_PHOTO_EMPTY"

    fake = editor_client.post(
        f"/api/v1/vehicles/movements/{damaged['id']}/photos",
        files={"file": ("fake.png", b"not actually a png", "image/png")},
    )
    assert fake.status_code == 422
    assert fake.json()["error"]["code"] == "VEHICLE_PHOTO_INVALID"

    svg = editor_client.post(
        f"/api/v1/vehicles/movements/{damaged['id']}/photos",
        files={
            "file": ("xss.svg", b"<svg xmlns='http://www.w3.org/2000/svg'></svg>", "image/svg+xml")
        },
    )
    assert svg.status_code == 422

    gif_bytes = _image_bytes("GIF", (10, 20, 30))
    gif = editor_client.post(
        f"/api/v1/vehicles/movements/{damaged['id']}/photos",
        files={"file": ("anim.gif", gif_bytes, "image/gif")},
    )
    assert gif.status_code == 422
    assert gif.json()["error"]["code"] == "VEHICLE_PHOTO_UNSUPPORTED_FORMAT"

    ext_mismatch = editor_client.post(
        f"/api/v1/vehicles/movements/{damaged['id']}/photos",
        files={"file": ("actually-png.jpg", png_bytes, "image/jpeg")},
    )
    assert ext_mismatch.status_code == 422
    assert ext_mismatch.json()["error"]["code"] == "VEHICLE_PHOTO_INVALID"

    media_mismatch = editor_client.post(
        f"/api/v1/vehicles/movements/{damaged['id']}/photos",
        files={"file": ("ok.png", png_bytes, "text/plain")},
    )
    assert media_mismatch.status_code == 422
    assert media_mismatch.json()["error"]["code"] == "VEHICLE_PHOTO_INVALID"

    # Bounded byte cap enforced before decoding.
    monkeypatch.setattr("app.api.v1.vehicles.MAX_UPLOAD_BYTES", 64)
    too_big = editor_client.post(
        f"/api/v1/vehicles/movements/{damaged['id']}/photos",
        files={"file": ("big.png", png_bytes, "image/png")},
    )
    assert too_big.status_code == 422
    assert too_big.json()["error"]["code"] == "VEHICLE_PHOTO_TOO_LARGE"
    monkeypatch.setattr("app.api.v1.vehicles.MAX_UPLOAD_BYTES", MAX_UPLOAD_BYTES)

    # Partial DB failure cleans up written disk file.
    damage_dir = get_settings().data_dir.resolve() / "vehicle_files" / str(vehicle.id) / "damage"
    before_files = set(damage_dir.iterdir()) if damage_dir.exists() else set()
    original_commit = api_db.commit

    def boom_commit() -> None:
        raise RuntimeError("simulated disk/db failure")

    monkeypatch.setattr(api_db, "commit", boom_commit)
    with pytest.raises(RuntimeError, match="simulated disk/db failure"):
        vehicle_movement_service.attach_damage_photo(
            api_db,
            damaged["id"],
            filename="cleanup.png",
            data=png_bytes,
            media_type="image/png",
            actor=editor.email,
        )
    monkeypatch.setattr(api_db, "commit", original_commit)
    after_files = set(damage_dir.iterdir()) if damage_dir.exists() else set()
    assert after_files == before_files

    # Upload one valid photo, then archive vehicle -> further uploads & accident filing blocked, read preserved.
    ok_photo = editor_client.post(
        f"/api/v1/vehicles/movements/{damaged['id']}/photos",
        files={"file": ("saved.png", png_bytes, "image/png")},
    )
    assert ok_photo.status_code == 201
    arch = admin_client.post(f"/api/v1/vehicles/{vehicle.id}/archive")
    assert arch.status_code == 200

    archived_upload = editor_client.post(
        f"/api/v1/vehicles/movements/{damaged['id']}/photos",
        files={"file": ("after-archive.png", _image_bytes("PNG", (5, 5, 5)), "image/png")},
    )
    assert archived_upload.status_code == 409
    assert archived_upload.json()["error"]["code"] == "VEHICLE_ARCHIVED"
    assert viewer_client.get(ok_photo.json()["url"]).status_code == 200


def test_concurrent_independent_and_duplicate_photo_uploads(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    db_file = tmp_path / "concurrent-photos.db"
    data_dir = tmp_path / "data"
    data_dir.mkdir()
    monkeypatch.setenv("GSSG_DATA_DIR", str(data_dir))
    get_settings.cache_clear()

    engine = create_engine(f"sqlite:///{db_file}", connect_args={"check_same_thread": False})
    attach_sqlite_pragmas(engine)
    Base.metadata.create_all(engine)
    SessionLocal = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)

    try:
        with SessionLocal() as db:
            vehicle, employee = _seed_vehicle_and_employee(db)
            editor = _make_user(
                db,
                role="operator",
                email="conc@test.ae",
                capabilities=("vehicles.view", "vehicles.edit"),
            )
            client = _client_for(db, editor)
            movement = _checkout_and_return(
                client, vehicle_id=vehicle.id, employee_id=employee.id, damaged=True
            )
            movement_id = movement["id"]
            vehicle_id = vehicle.id

        img_a = _image_bytes("PNG", (220, 10, 10))
        img_b = _image_bytes("PNG", (10, 220, 10))
        barrier = Barrier(3)

        def worker(name: str, payload: bytes) -> int:
            with SessionLocal() as session:
                barrier.wait()
                row = vehicle_movement_service.attach_damage_photo(
                    session,
                    movement_id,
                    filename=name,
                    data=payload,
                    media_type="image/png",
                    actor="conc@test.ae",
                )
                return row.id

        # Upload img_a twice concurrently AND img_b concurrently -> 2 distinct photos, 0 lost, 0 duplicates.
        with ThreadPoolExecutor(max_workers=3) as pool:
            f_a1 = pool.submit(worker, "a1.png", img_a)
            f_a2 = pool.submit(worker, "a2.png", img_a)
            f_b = pool.submit(worker, "b.png", img_b)
            id_a1, id_a2, id_b = f_a1.result(), f_a2.result(), f_b.result()

        assert id_a1 == id_a2
        assert id_b != id_a1

        with SessionLocal() as db:
            links = db.scalars(
                select(VehicleMovementPhoto).where(VehicleMovementPhoto.movement_id == movement_id)
            ).all()
            assert len(links) == 2
            damage_dir = data_dir / "vehicle_files" / str(vehicle_id) / "damage"
            assert len(list(damage_dir.iterdir())) == 2
    finally:
        engine.dispose()
        get_settings.cache_clear()


def test_linked_accident_prefill_reuse_duplicate_prevention_standalone_and_shared_file_integrity(
    api_db: Session,
) -> None:
    vehicle_a, employee = _seed_vehicle_and_employee(
        api_db, plate_number="58216", employee_id="G1001"
    )
    vehicle_b, _ = _seed_vehicle_and_employee(api_db, plate_number="99001", employee_id="G1001")
    admin = _make_user(
        api_db,
        role="admin",
        email="fleet-admin@test.ae",
        capabilities=("vehicles.view", "vehicles.edit", "vehicles.delete"),
    )
    client = _client_for(api_db, admin)

    # Damaged movement 1 on vehicle A with one damage photo.
    mov1 = _checkout_and_return(
        client,
        vehicle_id=vehicle_a.id,
        employee_id=employee.id,
        damaged=True,
        hours_ago_out=8,
        hours_ago_return=6,
        start_km=5000,
        end_km=5040,
    )
    mov1_photo = client.post(
        f"/api/v1/vehicles/movements/{mov1['id']}/photos",
        files={"file": ("mov1-bumper.png", _image_bytes("PNG", (180, 20, 20)), "image/png")},
    ).json()

    # Damaged movement 2 on vehicle A with its own damage photo.
    mov2 = _checkout_and_return(
        client,
        vehicle_id=vehicle_a.id,
        employee_id=employee.id,
        damaged=True,
        hours_ago_out=4,
        hours_ago_return=2,
        start_km=5040,
        end_km=5100,
    )
    mov2_photo = client.post(
        f"/api/v1/vehicles/movements/{mov2['id']}/photos",
        files={"file": ("mov2-door.png", _image_bytes("PNG", (20, 20, 180)), "image/png")},
    ).json()

    # Cross-vehicle movement_id rejected.
    wrong_vehicle = client.post(
        "/api/v1/vehicles/accidents",
        json={
            "vehicle_id": vehicle_b.id,
            "employee_id": employee.id,
            "date": "2026-12-10",
            "time": "09:15",
            "location_en": "Main Road",
            "description_en": "Mismatch test",
            "movement_id": mov1["id"],
        },
    )
    assert wrong_vehicle.status_code == 422
    assert wrong_vehicle.json()["error"]["code"] == "VEHICLE_MOVEMENT_VEHICLE_MISMATCH"

    # Cross-movement damage photo rejected (cannot attach mov2's damage photo to mov1's accident).
    cross_photo = client.post(
        "/api/v1/vehicles/accidents",
        json={
            "vehicle_id": vehicle_a.id,
            "employee_id": employee.id,
            "date": "2026-12-10",
            "time": "09:15",
            "location_en": "Main Road",
            "description_en": "Cross photo test",
            "movement_id": mov1["id"],
            "photo_file_ids": [mov2_photo["id"]],
        },
    )
    assert cross_photo.status_code == 422
    assert cross_photo.json()["error"]["code"] == "VEHICLE_FILE_KIND_MISMATCH"

    # File accident linked to mov1 reusing mov1_photo by reference (plus extra standalone accident photo).
    extra_photo = client.post(
        f"/api/v1/vehicles/{vehicle_a.id}/files",
        data={"kind": "accident"},
        files={"file": ("scene.png", _image_bytes("PNG", (50, 150, 50)), "image/png")},
    ).json()

    created = client.post(
        "/api/v1/vehicles/accidents",
        json={
            "vehicle_id": vehicle_a.id,
            "employee_id": employee.id,
            "date": "2026-12-10",
            "time": "09:15",
            "location_en": "Gate 2 Parking",
            "description_en": "Confirmed incident details",
            "movement_id": mov1["id"],
            "photo_file_ids": [mov1_photo["id"], extra_photo["id"], mov1_photo["id"]],
        },
    )
    assert created.status_code == 201, created.text
    acc = created.json()
    assert acc["movement_id"] == mov1["id"]
    assert acc["photo_file_ids"] == [mov1_photo["id"], extra_photo["id"]]
    assert [p["id"] for p in acc["photos"]] == [mov1_photo["id"], extra_photo["id"]]

    # Movement surfaces linked accident_id across detail, register, and vehicle detail.
    mov1_detail = client.get(f"/api/v1/vehicles/movements/{mov1['id']}").json()
    assert mov1_detail["accident_id"] == acc["id"]

    # Repeat submission for same movement returns 409 VEHICLE_MOVEMENT_ACCIDENT_EXISTS with accident_id.
    dup = client.post(
        "/api/v1/vehicles/accidents",
        json={
            "vehicle_id": vehicle_a.id,
            "employee_id": employee.id,
            "date": "2026-12-10",
            "time": "09:15",
            "location_en": "Gate 2 Parking",
            "description_en": "Duplicate attempt",
            "movement_id": mov1["id"],
        },
    )
    assert dup.status_code == 409
    assert dup.json()["error"]["code"] == "VEHICLE_MOVEMENT_ACCIDENT_EXISTS"
    assert dup.json()["error"]["details"]["accident_id"] == acc["id"]

    # Photos are optional for a linked accident report (mov2 filed with 0 photos).
    mov2_acc = client.post(
        "/api/v1/vehicles/accidents",
        json={
            "vehicle_id": vehicle_a.id,
            "employee_id": employee.id,
            "date": "2026-12-10",
            "time": "10:00",
            "location_en": "Yard",
            "description_en": "No photos report",
            "movement_id": mov2["id"],
            "photo_file_ids": [],
        },
    )
    assert mov2_acc.status_code == 201
    assert mov2_acc.json()["photo_file_ids"] == []

    # Standalone accident flow still allows multiple unlinked reports on the same vehicle.
    for idx in (1, 2):
        standalone = client.post(
            "/api/v1/vehicles/accidents",
            json={
                "vehicle_id": vehicle_a.id,
                "date": "2026-12-09",
                "time": f"1{idx}:00",
                "location_en": f"Road {idx}",
                "description_en": f"Standalone {idx}",
            },
        )
        assert standalone.status_code == 201
        assert standalone.json()["movement_id"] is None

    # Shared file deletion guards: damage file cannot be deleted via /files/{id}.
    del_damage = client.delete(f"/api/v1/vehicles/{vehicle_a.id}/files/{mov1_photo['id']}")
    assert del_damage.status_code == 422
    assert del_damage.json()["error"]["code"] == "FILE_NOT_DELETABLE"

    # Even if a gallery file is referenced by vehicle_movement_photos, delete_file rejects with 409.
    gallery_photo = client.post(
        f"/api/v1/vehicles/{vehicle_a.id}/files",
        data={"kind": "gallery"},
        files={"file": ("shared-gallery.png", _image_bytes("PNG", (80, 80, 80)), "image/png")},
    ).json()
    api_db.add(
        VehicleMovementPhoto(
            movement_id=mov1["id"],
            file_id=gallery_photo["id"],
            content_hash="gallery-guard-hash",
        )
    )
    api_db.commit()
    del_shared = client.delete(f"/api/v1/vehicles/{vehicle_a.id}/files/{gallery_photo['id']}")
    assert del_shared.status_code == 409
    assert del_shared.json()["error"]["code"] == "VEHICLE_FILE_IN_USE"
    assert del_shared.json()["error"]["details"]["movement_id"] == mov1["id"]

    # Deleting the linked accident preserves shared movement damage photo and clears accident_id.
    del_acc = client.delete(f"/api/v1/vehicles/{vehicle_a.id}/accidents/{acc['id']}")
    assert del_acc.status_code == 204
    assert client.get(mov1_photo["url"]).status_code == 200
    mov1_after = client.get(f"/api/v1/vehicles/movements/{mov1['id']}").json()
    assert mov1_after["accident_id"] is None
    assert any(p["id"] == mov1_photo["id"] for p in mov1_after["damage_photos"])


def test_concurrent_accident_creation_for_same_movement_creates_exactly_one(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    db_file = tmp_path / "concurrent-accident.db"
    data_dir = tmp_path / "data"
    data_dir.mkdir()
    monkeypatch.setenv("GSSG_DATA_DIR", str(data_dir))
    get_settings.cache_clear()

    engine = create_engine(f"sqlite:///{db_file}", connect_args={"check_same_thread": False})
    attach_sqlite_pragmas(engine)
    Base.metadata.create_all(engine)
    SessionLocal = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)

    try:
        with SessionLocal() as db:
            vehicle, employee = _seed_vehicle_and_employee(db)
            editor = _make_user(
                db,
                role="operator",
                email="acc-conc@test.ae",
                capabilities=("vehicles.view", "vehicles.edit"),
            )
            client = _client_for(db, editor)
            movement = _checkout_and_return(
                client, vehicle_id=vehicle.id, employee_id=employee.id, damaged=True
            )
            movement_id = movement["id"]
            vehicle_id = vehicle.id
            employee_id = employee.id

        barrier = Barrier(2)

        def attempt() -> tuple[str, int | str]:
            with SessionLocal() as session:
                barrier.wait()
                try:
                    row = vehicle_service.create_accident(
                        session,
                        VehicleAccidentCreate(
                            vehicle_id=vehicle_id,
                            employee_id=employee_id,
                            date=date(2026, 12, 10),
                            time="11:30",
                            location_en="Gate 1",
                            description_en="Concurrent filing test",
                            movement_id=movement_id,
                        ),
                        actor="acc-conc@test.ae",
                    )
                    return ("created", row.id)
                except Exception as exc:
                    return ("conflict", getattr(exc, "code", type(exc).__name__))

        with ThreadPoolExecutor(max_workers=2) as pool:
            f1 = pool.submit(attempt)
            f2 = pool.submit(attempt)
            results = sorted([f1.result(), f2.result()], key=lambda item: item[0])

        assert results[0][0] == "conflict"
        assert results[0][1] == "VEHICLE_MOVEMENT_ACCIDENT_EXISTS"
        assert results[1][0] == "created"

        with SessionLocal() as db:
            accidents = db.scalars(
                select(VehicleAccident).where(VehicleAccident.movement_id == movement_id)
            ).all()
            assert len(accidents) == 1
    finally:
        engine.dispose()
        get_settings.cache_clear()
