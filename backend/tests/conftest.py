# backend/tests/conftest.py
from __future__ import annotations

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
        config.pluginmanager.import_plugin("tests.app_fixtures")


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
