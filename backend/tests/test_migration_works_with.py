"""0155 keeps the shifts of female staff who already work with a company."""

from pathlib import Path

from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine, inspect, text

_PREVIOUS = "0154_books_ledger_capability"
_OLD, _GONE = "2026-01-01 00:00:00.000000", "2026-02-01 00:00:00.000000"


def test_upgrade_gives_female_staff_the_company_whose_shifts_they_work(tmp_path, monkeypatch):
    url = f"sqlite:///{tmp_path / 'm.db'}"
    monkeypatch.setenv("GSSG_DATA_DIR", str(tmp_path))
    config = Config(str(Path(__file__).resolve().parents[2] / "alembic.ini"))
    config.set_main_option("sqlalchemy.url", url)
    command.upgrade(config, _PREVIOUS)
    engine = create_engine(url)
    women, company = "العنصر النسائي", "السرية الثانية"
    with engine.begin() as db:

        def insert(table: str, **row: object) -> None:
            db.execute(
                text(f"INSERT INTO {table} ({', '.join(row)}) VALUES (:{', :'.join(row)})"), row
            )

        for code, crew_id in (("crew_2", 902), ("office", 906)):
            insert("work_crews", id=crew_id, code=code, name_ar=code)
        for number, unit, crew_id, ends in (
            ("T1", women, 902, None),
            ("T2", women, 906, None),
            ("T3", women, 902, _GONE),
            ("T4", company, 902, None),
            ("T5", women, None, None),
        ):
            insert(
                "employees",
                id=number,
                name_en=number,
                duty_unit=unit,
                created_at=_OLD,
                updated_at=_OLD,
            )
            if crew_id:
                insert(
                    "work_crew_memberships", employee_id=number, crew_id=crew_id, effective_from=_OLD,
                    effective_to=ends, created_by_user_id=1, created_at=_OLD, updated_by_user_id=1,
                    updated_at=_OLD,
                )  # fmt: skip
    command.upgrade(config, "0155_works_with")
    with engine.connect() as db:
        kept = dict(db.execute(text("SELECT id, works_with FROM employees")).all())
    assert kept == {"T1": company, "T2": None, "T3": None, "T4": None, "T5": None}
    command.downgrade(config, _PREVIOUS)
    assert "works_with" not in {c["name"] for c in inspect(engine).get_columns("employees")}
    engine.dispose()
