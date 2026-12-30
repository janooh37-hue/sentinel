"""0157 keeps the existing supervisors at Al Wathba 2 and lets Al Wathba 1 have its own."""

from pathlib import Path

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine, text
from sqlalchemy.exc import IntegrityError


def test_existing_designations_stay_at_wathba_2_and_survive_a_downgrade(tmp_path, monkeypatch):
    url = f"sqlite:///{tmp_path / 'm.db'}"
    monkeypatch.setenv("GSSG_DATA_DIR", str(tmp_path))
    config = Config(str(Path(__file__).resolve().parents[2] / "alembic.ini"))
    config.set_main_option("sqlalchemy.url", url)
    command.upgrade(config, "0156_employee_places")
    engine = create_engine(url)
    pairs = text("SELECT duty_unit, recipient_duty_post FROM duty_supervisors ORDER BY id")
    with engine.connect() as db:
        before = db.execute(pairs).all()
    assert before

    command.upgrade(config, "0157_duty_supervisor_site")
    copy = text(
        "INSERT INTO duty_supervisors (site, duty_unit, recipient_duty_post)"
        " SELECT :site, duty_unit, recipient_duty_post FROM duty_supervisors LIMIT 1"
    )
    with engine.begin() as db:
        sites = db.execute(text("SELECT DISTINCT site FROM duty_supervisors")).scalars().all()
        assert sites == ["al_wathba_2"]
        db.execute(copy, {"site": "al_wathba_1"})
    with pytest.raises(IntegrityError), engine.begin() as db:
        db.execute(copy, {"site": "al_wathba_2"})

    command.downgrade(config, "0156_employee_places")
    with engine.connect() as db:
        assert db.execute(pairs).all() == before
    engine.dispose()
