"""Migration 0132 creates the App feedback tables exactly as the models declare them."""

from pathlib import Path

from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine, inspect
from sqlalchemy.engine import Engine

from app.db.base import Base

ROOT = Path(__file__).resolve().parents[2]
REVISION = "0132_feedback"
PARENT = "0131_vehicle_movement_evidence"
TABLES = (
    "feedback_submissions",
    "feedback_events",
    "feedback_relations",
    "feedback_briefs",
    "feedback_saved_replies",
)


def _shape(engine: Engine) -> dict[str, object]:
    inspector = inspect(engine)
    return {
        table: (
            [
                (c["name"], str(c["type"]), c["nullable"], c["default"])
                for c in inspector.get_columns(table)
            ],
            sorted(
                (i["name"], tuple(i["column_names"]), i["unique"])
                for i in inspector.get_indexes(table)
            ),
            sorted(
                (u["name"], tuple(u["column_names"]))
                for u in inspector.get_unique_constraints(table)
            ),
            sorted((c["name"], c["sqltext"]) for c in inspector.get_check_constraints(table)),
            sorted(
                (tuple(f["constrained_columns"]), f["referred_table"], f["options"].get("ondelete"))
                for f in inspector.get_foreign_keys(table)
            ),
            # AUTOINCREMENT keeps ids, and so FB- refs, from ever being reused.
            "AUTOINCREMENT" in _ddl(engine, table),
        )
        for table in TABLES
    }


def _ddl(engine: Engine, table: str) -> str:
    with engine.connect() as connection:
        return str(
            connection.exec_driver_sql(
                "SELECT sql FROM sqlite_master WHERE name = ?", (table,)
            ).scalar_one()
        )


def test_feedback_migration_matches_models_and_downgrades(tmp_path: Path) -> None:
    url = f"sqlite:///{(tmp_path / 'feedback.db').as_posix()}"
    config = Config(str(ROOT / "alembic.ini"))
    config.set_main_option("sqlalchemy.url", url)
    command.upgrade(config, PARENT)
    command.upgrade(config, REVISION)

    migrated = create_engine(url)
    declared = create_engine(f"sqlite:///{(tmp_path / 'models.db').as_posix()}")
    try:
        Base.metadata.create_all(declared, tables=[Base.metadata.tables[t] for t in TABLES])
        assert _shape(migrated) == _shape(declared)

        command.downgrade(config, PARENT)
        assert set(TABLES).isdisjoint(inspect(migrated).get_table_names())
        command.upgrade(config, REVISION)
        assert set(TABLES) <= set(inspect(migrated).get_table_names())
    finally:
        migrated.dispose()
        declared.dispose()
