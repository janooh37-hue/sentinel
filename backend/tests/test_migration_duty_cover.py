"""Rebuilding the case table must not detach existing attendance evidence."""

from pathlib import Path

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine

ROOT = Path(__file__).resolve().parents[2]
PARENT = "0144_ledger_departments"
REVISION = "0145_duty_cover"


def test_preserve_evidence_and_refuse_lossy_downgrade(tmp_path: Path) -> None:
    url = f"sqlite:///{tmp_path / 'evidence.sqlite'}"
    cfg = Config(str(ROOT / "alembic.ini"))
    cfg.set_main_option("sqlalchemy.url", url)
    command.upgrade(cfg, PARENT)
    engine = create_engine(url)
    try:
        with engine.begin() as conn:
            conn.exec_driver_sql("PRAGMA foreign_keys=ON")
            conn.exec_driver_sql(
                "INSERT INTO employees (id,name_en,created_at,updated_at) "
                "VALUES ('G100','Synthetic employee',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)"
            )
            conn.exec_driver_sql(
                "INSERT INTO users (id,email,password_hash,employee_id) "
                "VALUES (2001,'test@example.invalid','unused','G100')"
            )
            conn.exec_driver_sql(
                "INSERT INTO work_shift_overrides (id,employee_id,assignment_kind,reason_kind,"
                "starts_at,ends_at,shift_definition_id,reason,created_by_user_id) "
                "SELECT 41,'G100','work','other','2026-12-08 04:00','2026-12-08 12:00',"
                "id,'Synthetic',2001 FROM work_shift_definitions WHERE code='morning'"
            )
            conn.exec_driver_sql(
                "INSERT INTO attendance_cases (id,employee_id,shift_override_id,"
                "employee_status_snapshot,shift_code_snapshot,scheduled_start_at,scheduled_end_at,"
                "operational_date,organization_snapshot_state) VALUES (72,'G100',41,'Active',"
                "'morning','2026-12-08 04:00','2026-12-08 12:00','2026-12-08','captured')"
            )
            conn.exec_driver_sql(
                "INSERT INTO attendance_evaluations (attendance_case_id,revision,presence_state,"
                "reason_code,algorithm_version,input_fingerprint) "
                "VALUES (72,1,'completed','synthetic','1','original')"
            )

        command.upgrade(cfg, REVISION)
        with engine.begin() as conn:
            assert conn.exec_driver_sql(
                "SELECT duty_cover_id,cover_suppressed FROM attendance_cases WHERE id=72"
            ).one() == (None, 0)
            conn.exec_driver_sql(
                "INSERT INTO duty_covers (id,employee_id,mode,whole_days,starts_at,"
                "requested_end_at,ends_at,to_unit) VALUES (11,'G100','replacement',0,"
                "'2026-12-08 04:00','2026-12-08 12:00','2026-12-08 12:00','B')"
            )
            conn.exec_driver_sql(
                "INSERT INTO duty_cover_events (cover_id,kind,occurred_at,effective_at,"
                "new_ends_at,actor_user_id) VALUES (11,'created','2026-12-07','2026-12-08 04:00',"
                "'2026-12-08 12:00',2001)"
            )
            conn.exec_driver_sql(
                "INSERT INTO attendance_cases (employee_id,duty_cover_id,employee_status_snapshot,"
                "shift_code_snapshot,scheduled_start_at,scheduled_end_at,operational_date,"
                "organization_snapshot_state) SELECT employee_id,11,employee_status_snapshot,"
                "shift_code_snapshot,scheduled_start_at,scheduled_end_at,operational_date,"
                "organization_snapshot_state FROM attendance_cases WHERE id=72"
            )
            assert not conn.exec_driver_sql("PRAGMA foreign_key_check").all()
        with pytest.raises(RuntimeError, match="temporary duty records"):
            command.downgrade(cfg, PARENT)
        with engine.begin() as conn:
            assert conn.exec_driver_sql("SELECT count(*) FROM attendance_cases").scalar_one() == 2
            conn.exec_driver_sql("DELETE FROM attendance_cases WHERE duty_cover_id=11")
        with pytest.raises(RuntimeError, match="temporary duty records"):
            command.downgrade(cfg, PARENT)
        with engine.begin() as conn:
            assert conn.exec_driver_sql("SELECT kind FROM duty_cover_events").one() == ("created",)
            conn.exec_driver_sql("DELETE FROM duty_cover_events WHERE cover_id=11")
            conn.exec_driver_sql("DELETE FROM duty_covers WHERE id=11")
        command.downgrade(cfg, PARENT)
        command.upgrade(cfg, REVISION)
        with engine.connect() as conn:
            assert conn.exec_driver_sql(
                "SELECT c.id,c.shift_override_id,e.input_fingerprint FROM attendance_cases c "
                "JOIN attendance_evaluations e ON c.id=e.attendance_case_id"
            ).one() == (72, 41, "original")
            assert not conn.exec_driver_sql("PRAGMA foreign_key_check").all()
    finally:
        engine.dispose()
