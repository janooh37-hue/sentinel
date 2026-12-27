"""``/system/ready`` reports the database and startup seeding; ``/system/health`` stays live."""

from __future__ import annotations

import logging

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, text
from sqlalchemy.orm import Session, sessionmaker

from app.db import session as session_mod
from app.main import create_app
from app.services import perm_service

_READY = "/api/v1/system/ready"


def _body(status: str, database: str, startup_seed: str) -> dict[str, object]:
    return {"status": status, "checks": {"database": database, "startup_seed": startup_seed}}


def test_ready_after_a_clean_startup_without_signing_in(api_db: Session):
    with TestClient(create_app()) as client:
        response = client.get(_READY)

    assert response.status_code == 200
    assert response.json() == _body("ready", "ok", "ok")


def test_failed_seeding_keeps_serving_but_is_not_ready(
    api_db: Session, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
):
    def fail(_db: Session) -> None:
        raise RuntimeError("synthetic /srv/private/detail")

    monkeypatch.setattr(perm_service, "seed_role_defaults", fail)
    app = create_app()
    # ``create_app`` reconfigures root logging, which drops caplog's handler.
    monkeypatch.setattr(logging.getLogger("app.main"), "handlers", [caplog.handler])

    with TestClient(app) as client:
        health = client.get("/api/v1/system/health")
        response = client.get(_READY)

    assert health.status_code == 200
    assert response.status_code == 503
    assert response.json() == _body("degraded", "ok", "failed")
    assert any(
        r.levelno == logging.ERROR and r.getMessage() == "startup seeding failed"
        for r in caplog.records
    )


def test_unreachable_database_is_not_ready(
    api_db: Session, monkeypatch: pytest.MonkeyPatch, tmp_path
):
    with TestClient(create_app()) as client:
        broken = create_engine(f"sqlite:///{tmp_path / 'missing' / 'gssg.db'}")
        monkeypatch.setattr(session_mod, "SessionLocal", sessionmaker(bind=broken))
        response = client.get(_READY)
        broken.dispose()

    assert response.status_code == 503
    assert response.json() == _body("degraded", "error", "ok")


def test_damaged_database_file_is_not_ready(
    api_db: Session, monkeypatch: pytest.MonkeyPatch, tmp_path
):
    path = tmp_path / "gssg.db"
    engine = create_engine(f"sqlite:///{path}")
    with engine.begin() as connection:
        connection.execute(text("CREATE TABLE t (a)"))
    path.write_bytes(b"not a database " * 500)

    with TestClient(create_app()) as client:
        monkeypatch.setattr(session_mod, "SessionLocal", sessionmaker(bind=engine))
        response = client.get(_READY)
        engine.dispose()

    assert response.status_code == 503
    assert response.json() == _body("degraded", "error", "ok")


def test_app_that_has_not_started_is_not_ready(api_db: Session):
    response = TestClient(create_app()).get(_READY)

    assert response.status_code == 503
    assert response.json() == _body("degraded", "ok", "failed")
