"""Digest API tests — preview + send routes (Phase 2b Task 10)."""

from __future__ import annotations

import time
from concurrent.futures import ThreadPoolExecutor
from datetime import date

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import Session, sessionmaker

from app.api.deps import get_current_user
from app.db import session as session_mod
from app.db.models import Base, Employee, Leave, OutboundMessage, User
from app.db.session import attach_sqlite_pragmas, get_db
from app.main import create_app
from app.services import duty_supervisor_service as dsv
from app.services import perm_service

# ---------------------------------------------------------------------------
# Fixtures — mirrors test_duty_supervisors_api.py pattern (shared-session)
# ---------------------------------------------------------------------------


@pytest.fixture()
def api_db(monkeypatch, tmp_path) -> Session:
    db_file = tmp_path / "digests.db"
    eng = create_engine(
        f"sqlite:///{db_file}",
        future=True,
        connect_args={"check_same_thread": False},
    )
    attach_sqlite_pragmas(eng, wal=False)
    Base.metadata.create_all(eng)
    TestSession = sessionmaker(bind=eng, autoflush=False, expire_on_commit=False, future=True)
    monkeypatch.setattr(session_mod, "engine", eng)
    monkeypatch.setattr(session_mod, "SessionLocal", TestSession)
    db = TestSession()
    perm_service.seed_role_defaults(db)
    try:
        yield db
    finally:
        db.close()


# Alias so test functions can use the name from the brief's spec.
@pytest.fixture()
def db_session(api_db: Session) -> Session:
    return api_db


def _user(db: Session, role: str = "admin", email: str = "a@x.ae") -> User:
    u = User(email=email, password_hash="x", role=role, status="active")
    db.add(u)
    db.commit()
    db.refresh(u)
    return u


def _client(db: Session, user: User) -> TestClient:
    app = create_app()
    app.dependency_overrides[get_db] = lambda: db
    app.dependency_overrides[get_current_user] = lambda: user
    return TestClient(app, raise_server_exceptions=True)


@pytest.fixture()
def admin_client(api_db: Session) -> TestClient:
    return _client(api_db, _user(api_db, role="admin", email="admin_dig@x.ae"))


@pytest.fixture()
def client(api_db: Session) -> TestClient:
    return _client(api_db, _user(api_db, role="manager", email="mgr_dig@x.ae"))


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def _seed(db: Session) -> None:
    dsv.add_mapping(db, "السرية الأولى", "مسؤول سرية")
    db.add(
        Employee(
            id="SUP",
            name_ar="س",
            name_en="Sup",
            status="Active",
            duty_unit="السرية الأولى",
            duty_post="مسؤول سرية",
            contact="0501112222",
            msg_language="ar",
        )
    )
    db.add(
        Employee(
            id="EMP",
            name_ar="ع",
            name_en="Emp",
            status="Active",
            duty_unit="السرية الأولى",
            duty_post="جندي",
            contact="0503334444",
            msg_language="ar",
        )
    )
    today = date.today()
    db.add(
        Leave(
            id=1,
            employee_id="EMP",
            leave_type="annual leave",
            start_date=today.replace(day=1),
            end_date=today.replace(day=1),
            status="Approved",
            days=1,
        )
    )
    db.commit()


# ---------------------------------------------------------------------------
# API tests
# ---------------------------------------------------------------------------


def test_preview_reports_count(admin_client: TestClient, db_session: Session) -> None:
    _seed(db_session)
    r = admin_client.get(
        "/api/v1/digests/leave/preview",
        params={"duty_unit": "السرية الأولى"},
    )
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["count"] == 1
    assert "السرية الأولى" in body["sample_ar"]


def test_send_unit_returns_result(
    admin_client: TestClient, db_session: Session, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Enable a channel + stub the transport so no real send happens.
    from app.services import notify_dispatch

    monkeypatch.setattr(
        notify_dispatch,
        "get_settings",
        lambda: __import__("types").SimpleNamespace(
            openwa_enabled=False, sms_enabled=True, sms_country_code="971"
        ),
    )
    monkeypatch.setattr(
        notify_dispatch.sms_client,
        "send",
        lambda p, b, **_: notify_dispatch.sms_client.SendResult(ok=True, message_id="m"),
    )
    _seed(db_session)
    r = admin_client.post(
        "/api/v1/digests/leave/send",
        json={"duty_unit": "السرية الأولى"},
    )
    assert r.status_code == 200, r.text
    assert r.json()["sent"] == 1


@pytest.mark.parametrize("unit", ["السرية الأولى", None])
@pytest.mark.parametrize(
    ("first", "asks"),
    [
        ({"ok": True, "message_id": "m"}, True),
        ({"ok": False, "error": "timed out", "unknown": True}, True),
        ({"ok": False, "error": "refused"}, False),
    ],
)
def test_a_unit_digest_is_repeated_only_on_confirmation(
    admin_client: TestClient,
    db_session: Session,
    monkeypatch: pytest.MonkeyPatch,
    first: dict[str, object],
    asks: bool,
    unit: str | None,
) -> None:
    from types import SimpleNamespace

    from app.services import notify_dispatch

    cfg = SimpleNamespace(openwa_enabled=False, sms_enabled=True, sms_country_code="971")
    monkeypatch.setattr(notify_dispatch, "get_settings", lambda: cfg)
    calls: list[int] = []

    def send(*_args: object, **_kwargs: object) -> notify_dispatch.sms_client.SendResult:
        calls.append(1)
        return notify_dispatch.sms_client.SendResult(**first)  # type: ignore[arg-type]

    monkeypatch.setattr(notify_dispatch.sms_client, "send", send)
    _seed(db_session)
    url, request = "/api/v1/digests/leave/send", {"duty_unit": unit}

    assert admin_client.post(url, json=request).status_code == 200
    again = admin_client.post(url, json=request)
    if asks:
        assert again.status_code == 409
        assert again.json()["error"]["code"] == "DIGEST_ALREADY_SENT"
        assert len(calls) == 1
        again = admin_client.post(url, json={**request, "repeat": True})
    assert again.status_code == 200
    assert len(calls) == 2


def test_two_operators_at_once_send_one_digest(
    api_db: Session, monkeypatch: pytest.MonkeyPatch
) -> None:
    from types import SimpleNamespace

    from app.services import digest_service, notify_dispatch

    cfg = SimpleNamespace(openwa_enabled=False, sms_enabled=True, sms_country_code="971")
    monkeypatch.setattr(notify_dispatch, "get_settings", lambda: cfg)
    calls: list[int] = []

    def send(*_args: object, **_kwargs: object) -> notify_dispatch.sms_client.SendResult:
        calls.append(1)
        return notify_dispatch.sms_client.SendResult(ok=True, message_id="m")

    monkeypatch.setattr(notify_dispatch.sms_client, "send", send)
    real = digest_service.may_have_been_sent

    def slow_check(*args: object) -> bool:
        found = real(*args)  # type: ignore[arg-type]
        time.sleep(0.3)  # the other operator presses Send here
        return found

    monkeypatch.setattr(digest_service, "may_have_been_sent", slow_check)
    _seed(api_db)
    user = _user(api_db, email="two@x.ae")

    def press(_: int) -> int:
        with session_mod.SessionLocal() as db:
            answer = _client(db, db.get_one(User, user.id)).post(
                "/api/v1/digests/leave/send", json={"duty_unit": "السرية الأولى"}
            )
            return answer.status_code

    with ThreadPoolExecutor(2) as pool:
        assert sorted(pool.map(press, range(2))) == [200, 409]
    assert len(calls) == 1


def test_long_unit_names_keep_their_own_digests(db_session: Session) -> None:
    from app.services.digest_service import _digest_ref, may_have_been_sent

    month = date(2026, 7, 1)
    first, second = "A" * 60 + "1", "A" * 60 + "2"
    assert len(_digest_ref(first, month)) <= 64
    assert _digest_ref("السرية الأولى", month) == "leave_digest:2026-07:السرية الأولى"

    _seed(db_session)

    def sent(ref: str) -> None:
        db_session.add(
            OutboundMessage(
                employee_id="SUP",
                event_type="leave_digest",
                event_ref=ref,
                language="ar",
                phone="+971501112222",
                status="sent",
            )
        )
        db_session.commit()

    sent(_digest_ref(first, month))
    assert may_have_been_sent(db_session, first, month)
    assert not may_have_been_sent(db_session, second, month)

    sent(f"leave_digest:2026-07:{second}"[:64])  # as written before this format
    assert may_have_been_sent(db_session, second, month)


def test_send_all_returns_result(
    admin_client: TestClient, db_session: Session, monkeypatch: pytest.MonkeyPatch
) -> None:
    """POST with duty_unit=None exercises send_all_digests across ALL mapped units."""
    from app.services import notify_dispatch

    monkeypatch.setattr(
        notify_dispatch,
        "get_settings",
        lambda: __import__("types").SimpleNamespace(
            openwa_enabled=False, sms_enabled=True, sms_country_code="971"
        ),
    )
    monkeypatch.setattr(
        notify_dispatch.sms_client,
        "send",
        lambda p, b, **_: notify_dispatch.sms_client.SendResult(ok=True, message_id="m"),
    )
    # Seed unit 1 — same structure as _seed() but inline for two units.
    dsv.add_mapping(db_session, "السرية الأولى", "مسؤول سرية")
    db_session.add(
        Employee(
            id="SUP1",
            name_ar="س1",
            name_en="Sup1",
            status="Active",
            duty_unit="السرية الأولى",
            duty_post="مسؤول سرية",
            contact="0501112222",
            msg_language="ar",
        )
    )
    db_session.add(
        Employee(
            id="EMP1",
            name_ar="ع1",
            name_en="Emp1",
            status="Active",
            duty_unit="السرية الأولى",
            duty_post="جندي",
            contact="0503334444",
            msg_language="ar",
        )
    )
    # Seed unit 2 — distinct duty unit, own supervisor + leave.
    dsv.add_mapping(db_session, "السرية الثانية", "مسؤول سرية")
    db_session.add(
        Employee(
            id="SUP2",
            name_ar="س2",
            name_en="Sup2",
            status="Active",
            duty_unit="السرية الثانية",
            duty_post="مسؤول سرية",
            contact="0507778888",
            msg_language="ar",
        )
    )
    db_session.add(
        Employee(
            id="EMP2",
            name_ar="ع2",
            name_en="Emp2",
            status="Active",
            duty_unit="السرية الثانية",
            duty_post="جندي",
            contact="0509990000",
            msg_language="ar",
        )
    )
    today = date.today()
    db_session.add(
        Leave(
            id=10,
            employee_id="EMP1",
            leave_type="annual leave",
            start_date=today.replace(day=1),
            end_date=today.replace(day=1),
            status="Approved",
            days=1,
        )
    )
    db_session.add(
        Leave(
            id=11,
            employee_id="EMP2",
            leave_type="annual leave",
            start_date=today.replace(day=1),
            end_date=today.replace(day=1),
            status="Approved",
            days=1,
        )
    )
    db_session.commit()

    r = admin_client.post(
        "/api/v1/digests/leave/send",
        json={"duty_unit": None},
    )
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["sent"] == 2, body
    assert body["skips"] == []


def test_send_requires_settings_edit(client: TestClient) -> None:
    r = client.post("/api/v1/digests/leave/send", json={"duty_unit": None})
    assert r.status_code in (401, 403)


def test_send_reports_supervisors_whose_message_may_have_arrived(
    admin_client: TestClient, db_session: Session, monkeypatch: pytest.MonkeyPatch
) -> None:
    from app.services import notify_dispatch

    monkeypatch.setattr(
        notify_dispatch,
        "get_settings",
        lambda: __import__("types").SimpleNamespace(
            openwa_enabled=False, sms_enabled=True, sms_country_code="971"
        ),
    )
    monkeypatch.setattr(
        notify_dispatch.sms_client,
        "send",
        lambda p, b, **_: notify_dispatch.sms_client.SendResult(
            ok=False, error="timed out", unknown=True
        ),
    )
    _seed(db_session)
    r = admin_client.post("/api/v1/digests/leave/send", json={"duty_unit": "السرية الأولى"})
    assert r.status_code == 200, r.text
    assert (r.json()["sent"], r.json().get("unknown")) == (0, 1)
