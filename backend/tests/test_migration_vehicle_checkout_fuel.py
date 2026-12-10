"""Migration 0129: checkout_fuel_level column, constraint, legacy rows, and reversibility."""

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
HEAD = "0129_vehicle_checkout_fuel_level"
PARENT = "0128_vehicle_movements"


@pytest.fixture
def at_parent(tmp_path: Path) -> Iterator[tuple[Engine, Config]]:
    database = tmp_path / "vehicle-checkout-fuel.db"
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
            # Legacy returned movement (created under 0128).
            c.execute(
                text(
                    "INSERT INTO vehicle_movements "
                    "(id, vehicle_id, employee_id, status, checked_out_at, checkout_odometer_km, "
                    "returned_at, return_odometer_km, distance_km, fuel_level, cleanliness, "
                    "condition_status, damage_zones, created_at) "
                    "VALUES (1, 1, 'G1001', 'returned', '2026-10-01 08:00:00', 1000, "
                    "'2026-10-01 10:00:00', 1050, 50, 'full', 'clean', 'no_damage', '[]', "
                    "'2026-10-01 08:00:00')"
                )
            )
            # Legacy open movement (created under 0128, still out at upgrade time).
            c.execute(
                text(
                    "INSERT INTO vehicle_movements "
                    "(id, vehicle_id, employee_id, status, checked_out_at, checkout_odometer_km, "
                    "damage_zones, created_at) "
                    "VALUES (2, 1, 'G1001', 'out', '2026-10-02 08:00:00', 1050, '[]', "
                    "'2026-10-02 08:00:00')"
                )
            )
        yield engine, config
    finally:
        engine.dispose()


def test_upgrade_model_parity_legacy_rows_and_constraints(
    at_parent: tuple[Engine, Config],
) -> None:
    engine, config = at_parent
    command.upgrade(config, HEAD)

    inspector = inspect(engine)
    table = "vehicle_movements"
    columns = {column["name"]: column for column in inspector.get_columns(table)}
    model_nullable = {col.name: col.nullable for col in VehicleMovement.__table__.columns}
    assert {name: col["nullable"] for name, col in columns.items()} == model_nullable

    model_types = {col.name: str(col.type) for col in VehicleMovement.__table__.columns}
    assert {name: str(col["type"]) for name, col in columns.items()} == model_types

    assert {constraint["name"] for constraint in inspector.get_check_constraints(table)} == {
        "ck_vehicle_movements_status",
        "ck_vehicle_movements_checkout_km",
        "ck_vehicle_movements_return_km",
        "ck_vehicle_movements_distance_km",
        "ck_vehicle_movements_return_time",
        "ck_vehicle_movements_checkout_fuel_level",
        "ck_vehicle_movements_fuel_level",
        "ck_vehicle_movements_cleanliness",
        "ck_vehicle_movements_condition",
        "ck_vehicle_movements_state_fields",
    }

    with engine.connect() as c:
        idx_sql = c.execute(
            text(
                "SELECT sql FROM sqlite_master "
                "WHERE type = 'index' AND name = 'uq_vehicle_movements_open_vehicle'"
            )
        ).scalar_one()
        assert "WHERE status = 'out'" in idx_sql
        assert c.execute(text("PRAGMA integrity_check")).scalar_one() == "ok"
        assert c.execute(text("PRAGMA foreign_key_check")).all() == []

        # Existing legacy rows stay untouched with NULL checkout_fuel_level (no invented data).
        rows = c.execute(
            text(
                "SELECT id, status, checkout_fuel_level, fuel_level "
                "FROM vehicle_movements ORDER BY id"
            )
        ).all()
        assert rows == [
            (1, "returned", None, "full"),
            (2, "out", None, None),
        ]

    # Partial unique index still blocks a second competing open row.
    with pytest.raises(IntegrityError), engine.begin() as c:
        c.execute(
            text(
                "INSERT INTO vehicle_movements "
                "(vehicle_id, employee_id, status, checked_out_at, checkout_odometer_km, "
                "checkout_fuel_level, damage_zones, created_at) "
                "VALUES (1, 'G1001', 'out', '2026-10-02 09:00:00', 1050, 'half', '[]', "
                "'2026-10-02 09:00:00')"
            )
        )

    # Legacy open trip can close with return fuel_level while keeping checkout_fuel_level NULL.
    with engine.begin() as c:
        c.execute(
            text(
                "UPDATE vehicle_movements "
                "SET status = 'returned', returned_at = '2026-10-02 12:00:00', "
                "return_odometer_km = 1120, distance_km = 70, fuel_level = 'quarter', "
                "cleanliness = 'clean', condition_status = 'no_damage' "
                "WHERE id = 2"
            )
        )
        closed = c.execute(
            text(
                "SELECT status, checkout_fuel_level, fuel_level FROM vehicle_movements WHERE id = 2"
            )
        ).one()
        assert tuple(closed) == ("returned", None, "quarter")

        # New checkout accepts valid checkout_fuel_level distinct from return fuel_level.
        c.execute(
            text(
                "INSERT INTO vehicle_movements "
                "(vehicle_id, employee_id, status, checked_out_at, checkout_odometer_km, "
                "checkout_fuel_level, returned_at, return_odometer_km, distance_km, fuel_level, "
                "cleanliness, condition_status, damage_zones, created_at) "
                "VALUES (1, 'G1001', 'returned', '2026-10-03 08:00:00', 1120, 'three_quarters', "
                "'2026-10-03 10:00:00', 1180, 60, 'quarter', 'acceptable', 'no_damage', '[]', "
                "'2026-10-03 08:00:00')"
            )
        )

    # CHECK constraint rejects invalid checkout_fuel_level values.
    with pytest.raises(IntegrityError), engine.begin() as c:
        c.execute(
            text(
                "INSERT INTO vehicle_movements "
                "(vehicle_id, employee_id, status, checked_out_at, checkout_odometer_km, "
                "checkout_fuel_level, damage_zones, created_at) "
                "VALUES (1, 'G1001', 'out', '2026-10-04 08:00:00', 1180, 'overflow', '[]', "
                "'2026-10-04 08:00:00')"
            )
        )


def test_downgrade_and_reupgrade_preserves_rows_and_partial_index(
    at_parent: tuple[Engine, Config],
) -> None:
    engine, config = at_parent
    command.upgrade(config, HEAD)

    with engine.begin() as c:
        c.execute(text("UPDATE vehicle_movements SET checkout_fuel_level = 'full' WHERE id = 2"))

    command.downgrade(config, PARENT)
    with engine.connect() as c:
        column_names = {col["name"] for col in inspect(c).get_columns("vehicle_movements")}
        assert "checkout_fuel_level" not in column_names
        constraint_names = {
            ck["name"] for ck in inspect(c).get_check_constraints("vehicle_movements")
        }
        assert "ck_vehicle_movements_checkout_fuel_level" not in constraint_names
        assert "ck_vehicle_movements_fuel_level" in constraint_names
        idx_sql = c.execute(
            text(
                "SELECT sql FROM sqlite_master "
                "WHERE type = 'index' AND name = 'uq_vehicle_movements_open_vehicle'"
            )
        ).scalar_one()
        assert "WHERE status = 'out'" in idx_sql
        assert c.execute(text("SELECT version_num FROM alembic_version")).scalar_one() == PARENT
        assert c.execute(
            text("SELECT id, status, fuel_level FROM vehicle_movements ORDER BY id")
        ).all() == [
            (1, "returned", "full"),
            (2, "out", None),
        ]
        assert c.execute(text("PRAGMA integrity_check")).scalar_one() == "ok"
        assert c.execute(text("PRAGMA foreign_key_check")).all() == []

    command.upgrade(config, HEAD)
    with engine.connect() as c:
        column_names = {col["name"] for col in inspect(c).get_columns("vehicle_movements")}
        assert "checkout_fuel_level" in column_names
        assert c.execute(text("SELECT version_num FROM alembic_version")).scalar_one() == HEAD
        assert c.execute(
            text("SELECT id, checkout_fuel_level FROM vehicle_movements ORDER BY id")
        ).all() == [(1, None), (2, None)]
