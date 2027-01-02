# backend/tests/conftest.py
from __future__ import annotations

import functools
import gc
from pathlib import Path
from typing import TYPE_CHECKING

import pytest

from tests import sharding

if TYPE_CHECKING:
    from sqlalchemy.orm import Session

    from app.db.models import User

_shard = pytest.StashKey[set[str]]()


def pytest_addoption(parser: pytest.Parser) -> None:
    parser.addoption("--shard", metavar="INDEX/COUNT", help="run one part of the test files")


def pytest_configure(config: pytest.Config) -> None:
    if value := config.getoption("--shard"):
        config.stash[_shard] = sharding.parse(value)
    # With ``-n``, only the workers run tests, so only they need the application.
    if hasattr(config, "workerinput") or not config.getoption("numprocesses", None):
        _analyse_endpoints_once()
        config.pluginmanager.import_plugin("tests.app_fixtures")


def _analyse_endpoints_once() -> None:
    """FastAPI reads an endpoint's signature when a router declares it and again when the app
    includes the router, and a shared dependency's once per route. Reading each one once
    takes half a second off every run.
    """
    from fastapi.dependencies import utils

    utils.get_typed_signature = functools.cache(utils.get_typed_signature)


def pytest_ignore_collect(collection_path: Path, config: pytest.Config) -> bool | None:
    selected = config.stash.get(_shard, None)
    if selected is None or collection_path.is_dir():
        return None
    return collection_path.relative_to(sharding.ROOT).as_posix() not in selected or None


def pytest_collection_finish() -> None:
    gc.collect()
    gc.freeze()
    gc.enable()


def make_user(db: Session, *, role="operator", status="active", email="u@x.ae") -> User:
    from app.db.models import User

    u = User(email=email, password_hash="x", role=role, status=status)
    db.add(u)
    db.commit()
    db.refresh(u)
    return u


def make_branch_manager(db: Session, user: User) -> None:
    """Give the account's employee the Branch Manager designation, from 2020 on."""
    from datetime import date

    from app.db.models import Employee, TimesheetDesignation, TimesheetRosterAssignment

    designation = db.query(TimesheetDesignation).filter_by(system_key="branch_manager").first()
    if designation is None:
        designation = TimesheetDesignation(
            system_key="branch_manager", name_en="Branch Manager", name_ar="مدير فرع", rank_order=4
        )
        db.add(designation)
    if user.employee_id is None:
        user.employee_id = f"G-BR{user.id}"
        db.add(Employee(id=user.employee_id, name_en="Branch Holder", status="Active"))
    db.flush()
    db.add(
        TimesheetRosterAssignment(
            employee_id=user.employee_id,
            designation_id=designation.id,
            effective_from=date(2020, 1, 1),
        )
    )
    db.commit()
