"""Migration 0126 removes obsolete filler choices and restores only their schema."""

from pathlib import Path

from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine, text

ROOT = Path(__file__).resolve().parents[2]
REVISION = "0126_drop_timesheet_stat_fillers"
PARENT = "0125_employee_added_source"
TABLE_DDL = text("SELECT sql FROM sqlite_master WHERE name = 'timesheet_stat_fillers'")


def test_timesheet_filler_downgrade_restores_original_empty_table(tmp_path: Path) -> None:
    url = f"sqlite:///{(tmp_path / 'timesheet.db').as_posix()}"
    config = Config(str(ROOT / "alembic.ini"))
    config.set_main_option("sqlalchemy.url", url)
    command.upgrade(config, PARENT)

    engine = create_engine(url)
    try:
        with engine.begin() as connection:
            original_ddl = connection.execute(TABLE_DDL).scalar_one()
            connection.exec_driver_sql(
                "INSERT INTO employees (id, name_en, created_at, updated_at) "
                "VALUES ('G100', 'Employee', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)"
            )
            connection.exec_driver_sql(
                "INSERT INTO timesheet_stat_fillers (year, month, employee_id, code) "
                "VALUES (2026, 11, 'G100', 'AL')"
            )

        command.upgrade(config, REVISION)
        with engine.connect() as connection:
            assert connection.execute(TABLE_DDL).scalar_one_or_none() is None

        command.downgrade(config, PARENT)
        with engine.connect() as connection:
            assert connection.execute(TABLE_DDL).scalar_one() == original_ddl
            assert connection.exec_driver_sql("SELECT * FROM timesheet_stat_fillers").all() == []
            assert connection.exec_driver_sql("SELECT id FROM employees").scalars().all() == [
                "G100"
            ]
    finally:
        engine.dispose()
