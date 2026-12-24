# backend/tests/conftest.py
from __future__ import annotations

import gc
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path

import httpx
import pytest
from sqlalchemy import Engine, create_engine, event
from sqlalchemy.orm import Session, sessionmaker

from app.db import session as session_mod
from app.db.models import Base, User
from app.db.session import attach_sqlite_pragmas
from app.services import evg_client, notify_dispatch, openwa_client, perm_service
from tests import app_factory, sharding

app_factory.install()

_shard = pytest.StashKey[set[str]]()


def pytest_addoption(parser: pytest.Parser) -> None:
    parser.addoption("--shard", metavar="INDEX/COUNT", help="run one part of the test files")


def pytest_configure(config: pytest.Config) -> None:
    if value := config.getoption("--shard"):
        config.stash[_shard] = sharding.parse(value)


def pytest_ignore_collect(collection_path: Path, config: pytest.Config) -> bool | None:
    selected = config.stash.get(_shard, None)
    if selected is None or collection_path.is_dir():
        return None
    return collection_path.relative_to(sharding.ROOT).as_posix() not in selected or None


def pytest_collection_finish() -> None:
    gc.collect()
    gc.freeze()
    gc.enable()


@pytest.fixture(autouse=True)
def _block_live_whatsapp_gateway(monkeypatch) -> None:
    """Keep the suite off the real WhatsApp gateway.

    ``openwa_client`` reads ``GSSG_OPENWA_API_BASE`` from the operator's ``.env``, so
    an unmocked call reaches the live office gateway — and with a number linked,
    ``POST /api/sendText`` would put a real message on a fixture phone number. Tests
    that exercise gateway behaviour assign ``_transport`` themselves and override this;
    this only makes the *default* a closed door (and skips 10 s connect timeouts).
    """

    def refuse(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("live WhatsApp gateway is blocked in tests")

    monkeypatch.setattr(openwa_client, "_transport", httpx.MockTransport(refuse))


@pytest.fixture(autouse=True)
def _deliver_automatic_messages_inline(monkeypatch) -> None:
    """Send automatic messages before the call returns, on the test's own session.

    An in-memory database is private to its connection, so the background thread
    could not see the row. Tests of the hand-off itself restore the original.
    """
    monkeypatch.setattr(notify_dispatch, "_deliver_soon", notify_dispatch.deliver_queued)


@pytest.fixture(autouse=True)
def _block_live_evg_gateway(monkeypatch) -> None:
    """Keep the suite off the live Emirates Vehicle Gate.

    An unmocked EVG fetch would otherwise reach the live Emirates Vehicle Gate.
    Tests that exercise the client assign their own ``_transport`` and override
    this closed-door default.
    """

    def refuse(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError(
            "live Emirates Vehicle Gate is blocked in tests",
            request=request,
        )

    monkeypatch.setattr(evg_client, "_transport", httpx.MockTransport(refuse))


@pytest.fixture(scope="session")
def fresh_schema() -> Iterator[Callable[[Engine], None]]:
    """Build the baseline once per worker; copy it into a private database per test."""
    template = create_engine("sqlite://")
    attach_sqlite_pragmas(template, wal=False)
    try:
        Base.metadata.create_all(template)
        with Session(template) as db:
            perm_service.seed_role_defaults(db)
        with template.connect() as source:

            def copy_into(engine: Engine) -> None:
                with engine.connect() as destination:
                    source.connection.driver_connection.backup(
                        destination.connection.driver_connection
                    )

            yield copy_into
    finally:
        template.dispose()


@pytest.fixture()
def db_session(monkeypatch, fresh_schema) -> Iterator[Session]:
    # A single shared in-memory connection so the schema survives across calls.
    eng = create_engine("sqlite://", future=True)
    attach_sqlite_pragmas(eng, wal=False)
    fresh_schema(eng)
    TestSession = sessionmaker(bind=eng, autoflush=False, expire_on_commit=False, future=True)
    # Point app code (services) at this engine/session factory.
    monkeypatch.setattr(session_mod, "engine", eng)
    monkeypatch.setattr(session_mod, "SessionLocal", TestSession)
    db = TestSession()
    try:
        yield db
    finally:
        db.close()
        eng.dispose()


class _QueryCounter:
    count: int = 0


@pytest.fixture()
def count_queries(db_session: Session) -> Callable[[], object]:
    """Context manager that counts SQL statements executed on the test engine.

    Usage::

        with count_queries() as q:
            do_work()
        assert q.count <= N
    """
    engine = db_session.get_bind()

    @contextmanager
    def _counter() -> Iterator[_QueryCounter]:
        counter = _QueryCounter()
        counter.count = 0

        def _on_exec(conn, cursor, statement, parameters, context, executemany):
            counter.count += 1

        event.listen(engine, "before_cursor_execute", _on_exec)
        try:
            yield counter
        finally:
            event.remove(engine, "before_cursor_execute", _on_exec)

    return _counter


def make_user(db: Session, *, role="operator", status="active", email="u@x.ae") -> User:
    u = User(email=email, password_hash="x", role=role, status=status)
    db.add(u)
    db.commit()
    db.refresh(u)
    return u


@pytest.fixture()
def admin_user(db_session: Session) -> User:
    return make_user(db_session, role="admin", email="admin@test.ae")


@pytest.fixture()
def api_db(monkeypatch, tmp_path, fresh_schema) -> Iterator[Session]:
    """A file-backed SQLite database shared by API handlers and test setup.

    Lives here rather than in one test module because more than one suite needs
    it, and importing a fixture across test modules makes every consumer's
    parameter shadow the import (ruff F811) while quietly depending on import
    order. ``check_same_thread=False`` is required: TestClient runs handlers on a
    worker thread while the test body uses the same session.
    """
    engine = create_engine(
        f"sqlite:///{tmp_path / 'api_fixture.db'}",
        future=True,
        connect_args={"check_same_thread": False},
    )
    attach_sqlite_pragmas(engine, wal=False)
    fresh_schema(engine)
    test_session = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False, future=True)
    monkeypatch.setattr(session_mod, "engine", engine)
    monkeypatch.setattr(session_mod, "SessionLocal", test_session)
    db = test_session()
    try:
        yield db
    finally:
        db.close()
        engine.dispose()


# Fleet-reporter harness (scoped role, authoring, line-manager chain).
from tests.fleet_support import fleet_env  # noqa: E402, F401
