"""Training permissions follow leave permissions, and records block a downgrade."""

from pathlib import Path

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine, inspect

ROOT = Path(__file__).resolve().parents[2]
PARENT = "0146_friday_group_changes"
REVISION = "0147_training"


def test_access_is_copied_and_the_inverse_is_clean(tmp_path: Path) -> None:
    url = f"sqlite:///{tmp_path / 'training.sqlite'}"
    cfg = Config(str(ROOT / "alembic.ini"))
    cfg.set_main_option("sqlalchemy.url", url)
    command.upgrade(cfg, PARENT)
    engine = create_engine(url)
    try:
        with engine.begin() as conn:
            for user_id, role in ((1, "operator"), (2, "operator"), (3, "manager"), (4, "viewer")):
                conn.exec_driver_sql(
                    "INSERT INTO users (id,email,password_hash,role) "
                    f"VALUES ({user_id},'u{user_id}@example.invalid','unused','{role}')"
                )
            conn.exec_driver_sql(
                "INSERT INTO user_permissions (user_id,capability,effect,expires_at) VALUES "
                "(1,'leaves.view','deny',NULL),(2,'leaves.create','grant',NULL),"
                "(3,'leaves.create','grant','2027-01-01'),"
                "(4,'leaves.create','grant','2027-01-01')"
            )
            conn.exec_driver_sql(
                "INSERT INTO employees (id,name_en,created_at,updated_at) "
                "VALUES ('G100','Synthetic',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)"
            )
            conn.exec_driver_sql(
                "INSERT INTO leaves (employee_id,leave_type,start_date,end_date,days,status,created_at) "
                "VALUES ('G100','Annual Leave','2026-08-01','2026-08-02',2,'Approved',CURRENT_TIMESTAMP)"
            )
        command.upgrade(cfg, REVISION)
        with engine.connect() as conn:
            assert conn.exec_driver_sql(
                "SELECT user_id,capability,effect,expires_at FROM user_permissions "
                "WHERE capability LIKE 'training.%' ORDER BY user_id"
            ).all() == [
                (1, "training.view", "deny", None),
                (2, "training.manage", "grant", None),
                (3, "training.manage", "deny", None),
            ]

        command.downgrade(cfg, PARENT)
        assert "training_courses" not in inspect(engine).get_table_names()
        assert "training_enrolment_id" not in {
            c["name"] for c in inspect(engine).get_columns("leaves")
        }
        with engine.connect() as conn:
            assert conn.exec_driver_sql("SELECT leave_type FROM leaves").all() == [
                ("Annual Leave",)
            ]
            assert not conn.exec_driver_sql(
                "SELECT 1 FROM user_permissions WHERE capability LIKE 'training.%'"
            ).all()

        command.upgrade(cfg, REVISION)
        with engine.begin() as conn:
            conn.exec_driver_sql(
                "INSERT INTO training_courses (kind,name,start_date,end_date,certificate_expected,"
                "created_by_id,created_at,updated_at) VALUES ('general','First aid','2026-08-01',"
                "'2026-08-02',1,1,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)"
            )
        with pytest.raises(RuntimeError, match="training records would be lost"):
            command.downgrade(cfg, PARENT)
    finally:
        engine.dispose()
