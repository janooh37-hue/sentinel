"""A sign-in that goes unused ends on the server, not only when its week is up."""

from __future__ import annotations

from datetime import datetime, timedelta

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session, sessionmaker

from app.api.v1 import notifications
from app.config import get_settings
from app.core.security import hash_token
from app.db.models import AuthSession, Base
from app.db.session import get_db
from app.main import create_app
from app.services import auth_service
from tests.conftest import make_user

COOKIE = "gssg_session"


def _sign_in(db: Session, *, idle: timedelta | None, age: timedelta = timedelta()) -> str:
    """A session created ``age`` ago and last used ``idle`` ago (``None``: never)."""
    token = auth_service.start_session(db, make_user(db, role="admin", email="idle@x.ae"))
    row = _row(db, token)
    now = auth_service._utcnow()
    row.created_at = now - age
    row.last_seen_at = None if idle is None else now - idle
    db.commit()
    return token


def _row(db: Session, token: str) -> AuthSession:
    row = db.scalar(select(AuthSession).where(AuthSession.token_hash == hash_token(token)))
    assert row is not None
    db.refresh(row)
    return row


def _last_seen(db: Session, token: str) -> datetime | None:
    return _row(db, token).last_seen_at


@pytest.mark.parametrize(
    ("idle", "age"),
    [
        (timedelta(minutes=481), timedelta(days=1)),
        # Never used since sign-in: the clock starts at creation.
        (None, timedelta(minutes=481)),
    ],
)
def test_an_idle_session_is_revoked_before_its_lifetime_ends(db_session, idle, age) -> None:
    token = _sign_in(db_session, idle=idle, age=age)
    assert _row(db_session, token).expires_at > auth_service._utcnow()

    assert auth_service.resolve_session(db_session, token) is None
    assert _row(db_session, token).revoked


@pytest.mark.parametrize(
    ("idle", "age"),
    [(timedelta(minutes=479), timedelta(days=1)), (None, timedelta(minutes=479))],
)
def test_a_session_inside_the_window_stays_and_is_refreshed(db_session, idle, age) -> None:
    token = _sign_in(db_session, idle=idle, age=age)
    before = _last_seen(db_session, token)

    assert auth_service.resolve_session(db_session, token) is not None
    after = _last_seen(db_session, token)
    assert after is not None and after != before


def test_zero_minutes_turns_the_cutoff_off(db_session, monkeypatch) -> None:
    monkeypatch.setattr(get_settings(), "session_idle_minutes", 0)
    token = _sign_in(db_session, idle=timedelta(days=6), age=timedelta(days=6))

    assert auth_service.resolve_session(db_session, token) is not None


def test_the_notification_stream_does_not_count_as_activity(tmp_path, monkeypatch) -> None:
    # A file database: the request and the stream's ticks use their own connections.
    engine = create_engine(
        f"sqlite:///{tmp_path / 'idle.db'}", connect_args={"check_same_thread": False}
    )
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, expire_on_commit=False)
    db_session = factory()
    token = _sign_in(db_session, idle=timedelta(hours=2), age=timedelta(days=1))

    def database():
        with factory() as db:
            yield db

    app = create_app()
    app.dependency_overrides[get_db] = database
    monkeypatch.setattr(notifications, "_counts_cache", {})
    client = TestClient(app)
    client.cookies.set(COOKIE, token)
    before = _last_seen(db_session, token)

    stream = client.get("/api/v1/notifications/stream?max_events=1")

    assert stream.status_code == 200, stream.text
    assert "event: counts" in stream.text
    assert _last_seen(db_session, token) == before
    # An ordinary request on the same router still counts.
    assert client.get("/api/v1/notifications/counts").status_code == 200
    assert _last_seen(db_session, token) != before
