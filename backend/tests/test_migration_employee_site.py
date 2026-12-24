"""The site backfill moves only people whose department already says Wathba 1."""

from pathlib import Path

from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine, inspect

ROOT = Path(__file__).resolve().parents[2]


def test_backfill_and_round_trip_keep_every_department(tmp_path: Path) -> None:
    url = f"sqlite:///{tmp_path / 'site.sqlite'}"
    cfg = Config(str(ROOT / "alembic.ini"))
    cfg.set_main_option("sqlalchemy.url", url)
    command.upgrade(cfg, "0146_friday_group_changes")
    people = {
        "G1": ("مجموعة دعم المستشفيات وثبة 1", "al_wathba_1"),
        "G2": ("مدير مركز الأصلاح والتأهيل - الوثبة 1", "al_wathba_1"),
        "G3": ("مجموعة دعم المستشفيات وثبة 2", "al_wathba_2"),
        "G4": ("الأمن الداخلي", "al_wathba_2"),
        "G5": (None, "al_wathba_2"),
        "G6": ("Al Wathba 12", "al_wathba_2"),
        "G7": ("الوثبة رقم ١", "al_wathba_1"),  # noqa: RUF001
        "G8": ("الوثبة الأولى", "al_wathba_1"),
        "G9": ("وثبـة ۱", "al_wathba_1"),  # noqa: RUF001
        "G10": ("Wathba_1", "al_wathba_1"),
    }
    engine = create_engine(url)
    try:
        with engine.begin() as conn:
            for number, (department, _) in people.items():
                conn.exec_driver_sql(
                    "INSERT INTO employees (id,name_en,department,created_at,updated_at) "
                    "VALUES (?,'Synthetic',?,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)",
                    (number, department),
                )
        command.upgrade(cfg, "0147_employee_site")
        with engine.begin() as conn:
            rows = conn.exec_driver_sql("SELECT id,department,site FROM employees").all()
        assert {number: (department, site) for number, department, site in rows} == people

        command.downgrade(cfg, "0146_friday_group_changes")
        assert "site" not in {column["name"] for column in inspect(engine).get_columns("employees")}
        with engine.begin() as conn:
            kept = conn.exec_driver_sql("SELECT id,department FROM employees").all()
        assert dict(kept) == {number: department for number, (department, _) in people.items()}
        command.upgrade(cfg, "0147_employee_site")
    finally:
        engine.dispose()
