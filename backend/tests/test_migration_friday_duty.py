"""Migration 0128 keeps employee records while adding and removing Friday duty storage."""

from datetime import date
from pathlib import Path

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine, inspect, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.db.models import Employee, FridayEntry, FridayMember, FridayRoster

ROOT = Path(__file__).resolve().parents[2]
PARENT = "0127_drop_timesheet_stat_fillers"
REVISION = "0128_friday_duty"
DAY = date(2026, 12, 11)
SNAPSHOT = {"employee_id": "G100", "edit": {"employee_id": "G100"}}


def test_friday_duty_roundtrip_preserves_employees(tmp_path: Path) -> None:
    url = f"sqlite:///{(tmp_path / 'friday.db').as_posix()}"
    config = Config(str(ROOT / "alembic.ini"))
    config.set_main_option("sqlalchemy.url", url)
    command.upgrade(config, PARENT)

    engine = create_engine(url)
    try:
        before = set(inspect(engine).get_table_names())
        with engine.begin() as connection:
            connection.exec_driver_sql(
                "INSERT INTO employees (id, name_en, created_at, updated_at) "
                "VALUES ('G100', 'Synthetic employee', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)"
            )
        command.upgrade(config, REVISION)
        with Session(engine) as db:
            db.add_all(
                [
                    FridayMember(employee_id="G100", group_code="A", ordinal=0),
                    FridayRoster(day=DAY, revision=1, finalized=True, saved_by="operator"),
                    FridayRoster(day=DAY, revision=2, finalized=False, saved_by="operator"),
                ]
            )
            db.flush()
            issued = db.scalars(select(FridayRoster).where(FridayRoster.finalized.is_(True))).one()
            db.add(
                FridayEntry(
                    roster_id=issued.id,
                    employee_id="G100",
                    ordinal=0,
                    status="work",
                    cover=False,
                    snapshot=SNAPSHOT,
                )
            )
            db.commit()
            db.add(FridayRoster(day=DAY, revision=1, finalized=False, saved_by="operator"))
            with pytest.raises(IntegrityError):
                db.flush()

        with Session(engine) as db:
            assert db.execute(
                select(FridayRoster.revision, FridayRoster.finalized)
                .where(FridayRoster.day == DAY)
                .order_by(FridayRoster.revision)
            ).all() == [(1, True), (2, False)]
            assert db.scalar(select(FridayEntry.snapshot)) == SNAPSHOT

        with engine.connect() as connection:
            assert connection.exec_driver_sql("PRAGMA foreign_key_check").all() == []
        command.downgrade(config, PARENT)
        assert set(inspect(engine).get_table_names()) == before
        command.upgrade(config, REVISION)
        with Session(engine) as db:
            assert db.scalar(select(Employee.name_en).where(Employee.id == "G100")) == (
                "Synthetic employee"
            )
            assert db.scalars(select(FridayMember)).all() == []
            assert db.scalars(select(FridayRoster)).all() == []
            assert db.scalars(select(FridayEntry)).all() == []
    finally:
        engine.dispose()


def test_group_changes_roundtrip_keeps_standing_groups(tmp_path: Path) -> None:
    url = f"sqlite:///{(tmp_path / 'groups.db').as_posix()}"
    config = Config(str(ROOT / "alembic.ini"))
    config.set_main_option("sqlalchemy.url", url)
    command.upgrade(config, "0145_duty_cover")
    engine = create_engine(url)
    try:
        with engine.begin() as connection:
            connection.exec_driver_sql(
                "INSERT INTO employees (id, name_en, created_at, updated_at) "
                "VALUES ('G100', 'Synthetic employee', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)"
            )
            connection.exec_driver_sql("INSERT INTO friday_members VALUES ('G100', 'A', NULL, 0)")
        command.upgrade(config, "0146_friday_group_changes")
        with engine.begin() as connection:
            insert = (
                "INSERT INTO friday_group_changes "
                "(employee_id, day, previous_group, group_code, saved_at, saved_by) "
                "VALUES ('G100', '2026-12-11', NULL, '{}', CURRENT_TIMESTAMP, 'operator')"
            )
            connection.exec_driver_sql(insert.format("A"))
        for group, day in (
            ("A", "12-11"),
            ("C", "12-18"),
        ):  # A second move on one Friday, then an unknown group.
            with pytest.raises(IntegrityError), engine.begin() as connection:
                connection.exec_driver_sql(insert.format(group).replace("12-11", day))
        command.downgrade(config, "0145_duty_cover")
        assert "friday_group_changes" not in inspect(engine).get_table_names()
        with engine.connect() as connection:
            assert connection.exec_driver_sql("SELECT group_code FROM friday_members").all() == [
                ("A",)
            ]
    finally:
        engine.dispose()
