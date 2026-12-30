"""Migration 0158 creates expiry_followups and reverses cleanly."""

from __future__ import annotations

from pathlib import Path

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine, inspect, text
from sqlalchemy.exc import IntegrityError

ROOT = Path(__file__).resolve().parents[2]
PARENT = "0157_duty_supervisor_site"
REVISION = "0158_expiry_followups"


def _config(database: Path) -> Config:
    config = Config(str(ROOT / "alembic.ini"))
    config.set_main_option("script_location", str(ROOT / "backend" / "app" / "db" / "migrations"))
    config.set_main_option("sqlalchemy.url", f"sqlite:///{database.as_posix()}")
    return config


def test_expiry_followups_migration_up_down_and_unique(tmp_path: Path) -> None:
    database = tmp_path / "expiry-followups.db"
    config = _config(database)
    command.upgrade(config, PARENT)
    engine = create_engine(config.get_main_option("sqlalchemy.url"))
    try:
        command.upgrade(config, REVISION)
        columns = {column["name"] for column in inspect(engine).get_columns("expiry_followups")}
        assert columns == {
            "id",
            "employee_id",
            "doc_type",
            "expiry_date",
            "stage",
            "stage_since",
            "updated_by_user_id",
            "created_at",
            "updated_at",
            "closed_at",
        }
        assert {
            tuple(item["column_names"])
            for item in inspect(engine).get_unique_constraints("expiry_followups")
        } == {("employee_id", "doc_type", "expiry_date")}
        with engine.begin() as db:
            db.execute(
                text(
                    "INSERT INTO employees (id, name_en, status, created_at, updated_at) "
                    "VALUES ('G1', 'One', 'Active', '2026-01-01', '2026-01-01')"
                )
            )
            db.execute(
                text(
                    "INSERT INTO users (email, password_hash, role, status) "
                    "VALUES ('stage@x.ae', 'x', 'operator', 'active')"
                )
            )
            insert = text(
                "INSERT INTO expiry_followups "
                "(employee_id, doc_type, expiry_date, stage, stage_since, "
                "updated_by_user_id, created_at, updated_at) "
                "VALUES ('G1', :doc_type, '2027-01-15', 'told', '2026-12-01', "
                "(SELECT id FROM users WHERE email = 'stage@x.ae'), "
                "'2026-12-01', '2026-12-01')"
            )
            db.execute(insert, {"doc_type": "uae_id"})
        with pytest.raises(IntegrityError), engine.begin() as db:
            db.execute(insert, {"doc_type": "uae_id"})
        with pytest.raises(IntegrityError), engine.begin() as db:
            db.execute(insert, {"doc_type": "training"})

        command.downgrade(config, PARENT)
        assert "expiry_followups" not in inspect(engine).get_table_names()
        command.upgrade(config, REVISION)
        assert "expiry_followups" in inspect(engine).get_table_names()
    finally:
        engine.dispose()
