"""Migration 0131: vehicle_movement_photos table, vehicle_accidents.movement_id, legacy rows, and reversibility."""

from __future__ import annotations

from collections.abc import Iterator
from pathlib import Path

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import Engine, create_engine, event, inspect, text
from sqlalchemy.exc import IntegrityError

from app.db.models import VehicleAccident, VehicleMovementPhoto

ROOT = Path(__file__).resolve().parents[2]
HEAD = "0131_vehicle_movement_evidence"
PARENT = "0130_vehicle_checkout_fuel_level"


@pytest.fixture
def at_parent(tmp_path: Path) -> Iterator[tuple[Engine, Config]]:
    database = tmp_path / "vehicle-movement-evidence.db"
    config = Config(str(ROOT / "alembic.ini"))
    config.set_main_option("sqlalchemy.url", f"sqlite:///{database}")
    command.upgrade(config, PARENT)
    engine = create_engine(f"sqlite:///{database}")

    @event.listens_for(engine, "connect")
    def enable_foreign_keys(connection, _record) -> None:
        connection.execute("PRAGMA foreign_keys = ON")

    try:
        with engine.begin() as c:
            c.execute(
                text(
                    "INSERT INTO vehicle_sites (id, name_ar, name_en, created_at) "
                    "VALUES (1, 'اختبار', 'Test', '2026-10-01 00:00:00')"
                )
            )
            c.execute(
                text(
                    "INSERT INTO vehicles (id, plate_code, plate_number, traffic_code, "
                    "type_ar, type_en, class_ar, class_en, site_id, license_start, "
                    "license_expiry, created_at) "
                    "VALUES (1, '14', '58216', '123456', 'سيدان', 'Sedan', 'خفيف', 'Light', 1, "
                    "'2026-01-01', '2027-01-01', '2026-10-01 00:00:00')"
                )
            )
            c.execute(
                text(
                    "INSERT INTO employees (id, name_en, name_ar, status, created_at, updated_at) "
                    "VALUES ('G1001', 'Test Driver', 'سائق تجريبي', 'Active', "
                    "'2026-10-01 00:00:00', '2026-10-01 00:00:00')"
                )
            )
            # Legacy returned damaged movement under 0130.
            c.execute(
                text(
                    "INSERT INTO vehicle_movements "
                    "(id, vehicle_id, employee_id, status, checked_out_at, checkout_odometer_km, "
                    "checkout_fuel_level, returned_at, return_odometer_km, distance_km, "
                    "fuel_level, cleanliness, condition_status, damage_zones, return_notes, created_at) "
                    "VALUES (1, 1, 'G1001', 'returned', '2026-10-01 08:00:00', 1000, 'full', "
                    "'2026-10-01 10:00:00', 1050, 50, 'three_quarters', 'acceptable', 'damaged', "
                    "'[\"front_bumper\"]', 'Bumper scratch', '2026-10-01 08:00:00')"
                )
            )
            # Legacy standalone accidents (two on the same vehicle).
            c.execute(
                text(
                    "INSERT INTO vehicle_accidents "
                    "(id, vehicle_id, employee_id, date, time, location_en, description_en, "
                    "damage_cost, status, photo_file_ids, created_at) "
                    "VALUES (1, 1, 'G1001', '2026-09-15', '09:00', 'Gate A', 'Legacy accident 1', "
                    "0, 'open', '[]', '2026-09-15 09:05:00')"
                )
            )
            c.execute(
                text(
                    "INSERT INTO vehicle_accidents "
                    "(id, vehicle_id, employee_id, date, time, location_en, description_en, "
                    "damage_cost, status, photo_file_ids, created_at) "
                    "VALUES (2, 1, 'G1001', '2026-09-20', '14:30', 'Gate B', 'Legacy accident 2', "
                    "0, 'closed', '[]', '2026-09-20 14:35:00')"
                )
            )
            c.execute(
                text(
                    "INSERT INTO vehicle_files "
                    "(id, vehicle_id, kind, path, original_name, media_type, size, created_at, is_historical) "
                    "VALUES (10, 1, 'damage', 'vehicle_files/1/damage/a.png', 'a.png', "
                    "'image/png', 100, '2026-10-01 10:01:00', 0)"
                )
            )
            c.execute(
                text(
                    "INSERT INTO vehicle_files "
                    "(id, vehicle_id, kind, path, original_name, media_type, size, created_at, is_historical) "
                    "VALUES (11, 1, 'damage', 'vehicle_files/1/damage/b.png', 'b.png', "
                    "'image/png', 120, '2026-10-01 10:02:00', 0)"
                )
            )
        yield engine, config
    finally:
        engine.dispose()


def test_upgrade_model_parity_legacy_rows_and_unique_constraints(
    at_parent: tuple[Engine, Config],
) -> None:
    engine, config = at_parent
    command.upgrade(config, HEAD)

    inspector = inspect(engine)
    assert "vehicle_movement_photos" in inspector.get_table_names()

    photo_cols = {col["name"]: col for col in inspector.get_columns("vehicle_movement_photos")}
    expected_photo_nullable = {
        col.name: col.nullable for col in VehicleMovementPhoto.__table__.columns
    }
    assert {name: col["nullable"] for name, col in photo_cols.items()} == expected_photo_nullable

    acc_cols = {col["name"]: col for col in inspector.get_columns("vehicle_accidents")}
    expected_acc_nullable = {col.name: col.nullable for col in VehicleAccident.__table__.columns}
    assert {name: col["nullable"] for name, col in acc_cols.items()} == expected_acc_nullable

    # Existing legacy accidents survive with movement_id = NULL (multiple NULLs permitted).
    with engine.connect() as c:
        legacy_accidents = c.execute(
            text("SELECT id, movement_id, description_en FROM vehicle_accidents ORDER BY id")
        ).all()
        assert legacy_accidents == [
            (1, None, "Legacy accident 1"),
            (2, None, "Legacy accident 2"),
        ]

    # Unique movement_id enforced when non-null.
    with engine.begin() as c:
        c.execute(
            text(
                "INSERT INTO vehicle_accidents "
                "(id, vehicle_id, employee_id, date, time, location_en, description_en, "
                "damage_cost, status, photo_file_ids, movement_id, created_at) "
                "VALUES (3, 1, 'G1001', '2026-10-01', '09:30', 'Parking', 'Linked report', "
                "0, 'open', '[]', 1, '2026-10-01 10:10:00')"
            )
        )

    with pytest.raises(IntegrityError), engine.begin() as c:
        c.execute(
            text(
                "INSERT INTO vehicle_accidents "
                "(id, vehicle_id, employee_id, date, time, location_en, description_en, "
                "damage_cost, status, photo_file_ids, movement_id, created_at) "
                "VALUES (4, 1, 'G1001', '2026-10-01', '09:45', 'Parking', 'Duplicate link', "
                "0, 'open', '[]', 1, '2026-10-01 10:12:00')"
            )
        )

    # Duplicate content_hash for the same movement is rejected at DB level.
    with engine.begin() as c:
        c.execute(
            text(
                "INSERT INTO vehicle_movement_photos "
                "(movement_id, file_id, content_hash, created_at) "
                "VALUES (1, 10, 'abc123', '2026-10-01 10:01:00')"
            )
        )
    with pytest.raises(IntegrityError), engine.begin() as c:
        c.execute(
            text(
                "INSERT INTO vehicle_movement_photos "
                "(movement_id, file_id, content_hash, created_at) "
                "VALUES (1, 11, 'abc123', '2026-10-01 10:02:00')"
            )
        )


def test_downgrade_and_reupgrade_preserves_legacy_records(
    at_parent: tuple[Engine, Config],
) -> None:
    engine, config = at_parent
    command.upgrade(config, HEAD)

    with engine.begin() as c:
        c.execute(
            text(
                "INSERT INTO vehicle_movement_photos "
                "(movement_id, file_id, content_hash, created_at) "
                "VALUES (1, 10, 'hash1', '2026-10-01 10:01:00')"
            )
        )

    command.downgrade(config, PARENT)
    inspector = inspect(engine)
    assert "vehicle_movement_photos" not in inspector.get_table_names()
    assert "movement_id" not in {col["name"] for col in inspector.get_columns("vehicle_accidents")}
    assert "uq_vehicle_accidents_movement" not in {
        idx["name"] for idx in inspector.get_indexes("vehicle_accidents")
    }

    with engine.connect() as c:
        assert c.execute(text("SELECT COUNT(*) FROM vehicle_accidents")).scalar_one() == 2
        assert c.execute(text("SELECT COUNT(*) FROM vehicle_movements")).scalar_one() == 1

    # Re-upgrade applies cleanly.
    command.upgrade(config, HEAD)
    inspector = inspect(engine)
    assert "vehicle_movement_photos" in inspector.get_table_names()
    assert "movement_id" in {col["name"] for col in inspector.get_columns("vehicle_accidents")}
