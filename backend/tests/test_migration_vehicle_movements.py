"""Migration 0128: vehicle_movements schema parity, partial unique index, constraints, and reversibility."""

from __future__ import annotations

from collections.abc import Iterator
from pathlib import Path

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import Engine, create_engine, event, inspect, text
from sqlalchemy.exc import IntegrityError

from app.db.models import VehicleMovement

ROOT = Path(__file__).resolve().parents[2]
HEAD = "0128_vehicle_movements"
PARENT = "0127_drop_timesheet_stat_fillers"


@pytest.fixture
def at_parent(tmp_path: Path) -> Iterator[tuple[Engine, Config]]:
    database = tmp_path / "vehicle-movements.db"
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
                    "INSERT INTO vehicles (id, plate_number, traffic_code, type_ar, type_en, "
                    "class_ar, class_en, site_id, license_start, license_expiry, created_at) "
                    "VALUES (1, '58216', '123456', 'سيدان', 'Sedan', 'خفيف', 'Light', 1, "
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
        yield engine, config
    finally:
        engine.dispose()


def test_upgrade_schema_model_parity_partial_unique_and_constraints(
    at_parent: tuple[Engine, Config],
) -> None:
    engine, config = at_parent
    command.upgrade(config, HEAD)
    inspector = inspect(engine)
    table = "vehicle_movements"

    columns = {column["name"]: column for column in inspector.get_columns(table)}
    # checkout_fuel_level is added by 0129_vehicle_checkout_fuel_level.
    model_columns_0128 = [
        col for col in VehicleMovement.__table__.columns if col.name != "checkout_fuel_level"
    ]
    model_nullable = {col.name: col.nullable for col in model_columns_0128}
    assert {name: col["nullable"] for name, col in columns.items()} == model_nullable

    model_types = {col.name: str(col.type) for col in model_columns_0128}
    assert {name: str(col["type"]) for name, col in columns.items()} == model_types

    assert inspector.get_pk_constraint(table)["constrained_columns"] == ["id"]

    indexes = {idx["name"]: idx for idx in inspector.get_indexes(table)}
    assert "uq_vehicle_movements_open_vehicle" in indexes
    assert indexes["uq_vehicle_movements_open_vehicle"]["unique"] == 1
    assert {
        "uq_vehicle_movements_open_vehicle",
        "ix_vehicle_movements_vehicle_checked_out",
        "ix_vehicle_movements_status_checked_out",
        "ix_vehicle_movements_employee",
    }.issubset(indexes.keys())

    assert {constraint["name"] for constraint in inspector.get_check_constraints(table)} == {
        "ck_vehicle_movements_status",
        "ck_vehicle_movements_checkout_km",
        "ck_vehicle_movements_return_km",
        "ck_vehicle_movements_distance_km",
        "ck_vehicle_movements_return_time",
        "ck_vehicle_movements_fuel_level",
        "ck_vehicle_movements_cleanliness",
        "ck_vehicle_movements_condition",
        "ck_vehicle_movements_state_fields",
    }

    # Returned movements can stack indefinitely; only ONE open ('out') row per vehicle is allowed.
    with engine.begin() as c:
        c.execute(
            text(
                "INSERT INTO vehicle_movements "
                "(vehicle_id, employee_id, status, checked_out_at, checkout_odometer_km, "
                "returned_at, return_odometer_km, distance_km, fuel_level, cleanliness, "
                "condition_status, damage_zones, created_at) "
                "VALUES (1, 'G1001', 'returned', '2026-10-01 08:00:00', 1000, "
                "'2026-10-01 10:00:00', 1050, 50, 'full', 'clean', 'no_damage', '[]', "
                "'2026-10-01 08:00:00')"
            )
        )
        c.execute(
            text(
                "INSERT INTO vehicle_movements "
                "(vehicle_id, employee_id, status, checked_out_at, checkout_odometer_km, "
                "returned_at, return_odometer_km, distance_km, fuel_level, cleanliness, "
                "condition_status, damage_zones, created_at) "
                "VALUES (1, 'G1001', 'returned', '2026-10-02 08:00:00', 1050, "
                "'2026-10-02 10:00:00', 1120, 70, 'three_quarters', 'acceptable', "
                "'damaged', '[\"front_bumper\"]', '2026-10-02 08:00:00')"
            )
        )
        c.execute(
            text(
                "INSERT INTO vehicle_movements "
                "(vehicle_id, employee_id, status, checked_out_at, checkout_odometer_km, "
                "damage_zones, created_at) "
                "VALUES (1, 'G1001', 'out', '2026-10-03 08:00:00', 1120, '[]', "
                "'2026-10-03 08:00:00')"
            )
        )

    # Partial unique index must block a second competing open movement for vehicle 1.
    with pytest.raises(IntegrityError), engine.begin() as c:
        c.execute(
            text(
                "INSERT INTO vehicle_movements "
                "(vehicle_id, employee_id, status, checked_out_at, checkout_odometer_km, "
                "damage_zones, created_at) "
                "VALUES (1, 'G1001', 'out', '2026-10-03 09:00:00', 1120, '[]', "
                "'2026-10-03 09:00:00')"
            )
        )

    # CHECK constraints reject invalid states, regressions, and bad enums.
    invalid_statements = (
        # Negative checkout odometer
        "INSERT INTO vehicle_movements (vehicle_id, employee_id, status, checked_out_at, "
        "checkout_odometer_km, damage_zones, created_at) "
        "VALUES (1, 'G1001', 'returned', '2026-10-04 08:00:00', -1, '[]', '2026-10-04 08:00:00')",
        # Return odometer below checkout
        "INSERT INTO vehicle_movements (vehicle_id, employee_id, status, checked_out_at, "
        "checkout_odometer_km, returned_at, return_odometer_km, distance_km, fuel_level, "
        "cleanliness, condition_status, damage_zones, created_at) "
        "VALUES (1, 'G1001', 'returned', '2026-10-04 08:00:00', 2000, '2026-10-04 10:00:00', "
        "1999, -1, 'half', 'clean', 'no_damage', '[]', '2026-10-04 08:00:00')",
        # Returned before checkout
        "INSERT INTO vehicle_movements (vehicle_id, employee_id, status, checked_out_at, "
        "checkout_odometer_km, returned_at, return_odometer_km, distance_km, fuel_level, "
        "cleanliness, condition_status, damage_zones, created_at) "
        "VALUES (1, 'G1001', 'returned', '2026-10-04 10:00:00', 2000, '2026-10-04 08:00:00', "
        "2010, 10, 'half', 'clean', 'no_damage', '[]', '2026-10-04 10:00:00')",
        # Mismatched distance_km
        "INSERT INTO vehicle_movements (vehicle_id, employee_id, status, checked_out_at, "
        "checkout_odometer_km, returned_at, return_odometer_km, distance_km, fuel_level, "
        "cleanliness, condition_status, damage_zones, created_at) "
        "VALUES (1, 'G1001', 'returned', '2026-10-04 08:00:00', 2000, '2026-10-04 10:00:00', "
        "2050, 99, 'half', 'clean', 'no_damage', '[]', '2026-10-04 08:00:00')",
        # Invalid fuel level
        "INSERT INTO vehicle_movements (vehicle_id, employee_id, status, checked_out_at, "
        "checkout_odometer_km, returned_at, return_odometer_km, distance_km, fuel_level, "
        "cleanliness, condition_status, damage_zones, created_at) "
        "VALUES (1, 'G1001', 'returned', '2026-10-04 08:00:00', 2000, '2026-10-04 10:00:00', "
        "2050, 50, 'overflow', 'clean', 'no_damage', '[]', '2026-10-04 08:00:00')",
        # Returned row missing assessment fields
        "INSERT INTO vehicle_movements (vehicle_id, employee_id, status, checked_out_at, "
        "checkout_odometer_km, damage_zones, created_at) "
        "VALUES (1, 'G1001', 'returned', '2026-10-04 08:00:00', 2000, '[]', '2026-10-04 08:00:00')",
    )
    for stmt in invalid_statements:
        with pytest.raises(IntegrityError), engine.begin() as c:
            c.execute(text(stmt))

    # Cascade delete from vehicles removes movements.
    with engine.begin() as c:
        c.execute(text("DELETE FROM vehicles WHERE id = 1"))
        assert c.execute(text("SELECT COUNT(*) FROM vehicle_movements")).scalar_one() == 0


def test_downgrade_round_trip_preserves_vehicles(at_parent: tuple[Engine, Config]) -> None:
    engine, config = at_parent
    command.upgrade(config, HEAD)
    with engine.begin() as c:
        c.execute(
            text(
                "INSERT INTO vehicle_movements "
                "(vehicle_id, employee_id, status, checked_out_at, checkout_odometer_km, "
                "damage_zones, created_at) "
                "VALUES (1, 'G1001', 'out', '2026-10-03 08:00:00', 1120, '[]', "
                "'2026-10-03 08:00:00')"
            )
        )
    command.downgrade(config, PARENT)
    with engine.connect() as c:
        assert "vehicle_movements" not in inspect(c).get_table_names()
        assert c.execute(text("SELECT version_num FROM alembic_version")).scalar_one() == PARENT
        assert c.execute(text("SELECT id, plate_number FROM vehicles")).all() == [(1, "58216")]
    command.upgrade(config, HEAD)
    with engine.connect() as c:
        assert "vehicle_movements" in inspect(c).get_table_names()
        assert c.execute(text("SELECT COUNT(*) FROM vehicle_movements")).scalar_one() == 0
