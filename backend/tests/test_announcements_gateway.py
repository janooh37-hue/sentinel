"""Gateway status + QR endpoints — TDD tests for /announcements/status and /announcements/qr."""

from __future__ import annotations

from types import SimpleNamespace

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import Session, sessionmaker

from app.api.deps import get_current_user
from app.db import session as session_mod
from app.db.models import Base, User
from app.db.session import attach_sqlite_pragmas, get_db
from app.main import create_app
from app.services import announce_service, openwa_client, perm_service

# ---------------------------------------------------------------------------
# Fixtures — mirrors test_announcements_api.py
# ---------------------------------------------------------------------------


@pytest.fixture()
def api_db(monkeypatch, tmp_path) -> Session:
    db_file = tmp_path / "announcements_gw.db"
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
def admin_client(api_db) -> TestClient:
    return _client(api_db, _user(api_db, role="admin", email="admin_gw@x.ae"))


@pytest.fixture()
def client(api_db) -> TestClient:
    return _client(api_db, _user(api_db, role="manager", email="mgr_gw@x.ae"))


# ---------------------------------------------------------------------------
# Tests
# ---------------------------------------------------------------------------


def _mock_gateway(monkeypatch, handler, *, enabled=True):
    settings = SimpleNamespace(
        openwa_enabled=enabled,
        openwa_api_base="http://gateway.invalid",
        openwa_api_key="synthetic",
        openwa_session="fixture",
    )
    monkeypatch.setattr(openwa_client, "get_settings", lambda: settings)
    monkeypatch.setattr(openwa_client, "_transport", httpx.MockTransport(handler))


def test_pairing_status_bypasses_cached_disconnection(admin_client, monkeypatch):
    raw_state = "SCAN_QR_CODE"
    _mock_gateway(monkeypatch, lambda request: httpx.Response(200, json={"status": raw_state}))
    path = "/api/v1/announcements/status"

    initial = admin_client.get(path)
    assert initial.status_code == 200 and initial.json()["state"] == "disconnected"
    raw_state = "WORKING"

    assert admin_client.get(path).json() == initial.json()
    paired = admin_client.get(path, params={"fresh": "true"})
    assert paired.status_code == 200 and paired.json()["state"] == "connected"
    assert paired.json()["checked_at"] != initial.json()["checked_at"]
    assert admin_client.get(path).json() == paired.json()


def test_status_disabled_is_not_reported_as_checked(admin_client, monkeypatch):
    def unexpected_request(request):
        pytest.fail("Disabled status must not contact the gateway")

    _mock_gateway(monkeypatch, unexpected_request, enabled=False)
    status = admin_client.get("/api/v1/announcements/status", params={"fresh": "true"})
    assert status.status_code == 200
    assert status.json()["state"] == "disabled"
    assert status.json()["checked_at"] is None


def test_qr_admin_only(admin_client, monkeypatch):
    monkeypatch.setattr(openwa_client, "fetch_qr", lambda: "data:image/png;base64,AAAA")
    r = admin_client.get("/api/v1/announcements/qr")
    assert r.status_code == 200 and r.json()["qr"].startswith("data:image")


def test_qr_requires_settings_edit(client):
    # `client` = manager role (has neither messages.broadcast nor settings.edit)
    r = client.get("/api/v1/announcements/qr")
    assert r.status_code in (401, 403)


def test_qr_forbidden_for_broadcast_only_user(api_db, monkeypatch):
    """A user with messages.broadcast but NOT settings.edit must get 403 on /qr.

    Also asserts the same user CAN reach /status (200), proving the split is
    real: broadcast operators see gateway status but cannot hijack the QR.
    """
    # Build an operator-role user (no settings.edit by default).
    user = _user(api_db, role="operator", email="broadcast_only@x.ae")

    # Grant messages.broadcast explicitly via the override table.
    from app.db.models import UserPermission as UP

    api_db.add(UP(user_id=user.id, capability="messages.broadcast", effect="grant"))
    api_db.commit()
    # Invalidate the memoised caps so effective_caps re-reads from DB.
    user._effective_caps_cache = None  # type: ignore[attr-defined]

    bc_client = _client(api_db, user)

    # QR requires settings.edit — must be 403 (not 401, since the user IS authenticated).
    monkeypatch.setattr(openwa_client, "fetch_qr", lambda: "data:image/png;base64,AAAA")
    r_qr = bc_client.get("/api/v1/announcements/qr")
    assert r_qr.status_code == 403, f"expected 403, got {r_qr.status_code}: {r_qr.text}"

    # Broadcast operators can read status but cannot force a pairing probe.
    _mock_gateway(monkeypatch, lambda request: httpx.Response(200, json={"status": "WORKING"}))
    path = "/api/v1/announcements/status"
    r_status = bc_client.get(path)
    assert r_status.status_code == 200, f"expected 200, got {r_status.status_code}: {r_status.text}"
    assert r_status.json()["state"] == "connected"
    assert bc_client.get(path, params={"fresh": "true"}).status_code == 403


@pytest.fixture(autouse=True)
def _reset_status_cache():
    openwa_client.reset_status_cache()
    yield
    openwa_client.reset_status_cache()


def test_unlink_admin_ok(admin_client, monkeypatch, api_db):
    from app.db.models import AuditLog

    raw_state = "WORKING"

    def handler(request):
        nonlocal raw_state
        if request.method == "POST":
            raw_state = "SCAN_QR_CODE"
            return httpx.Response(200)
        return httpx.Response(200, json={"status": raw_state})

    _mock_gateway(monkeypatch, handler)
    path = "/api/v1/announcements/status"
    assert admin_client.get(path).json()["state"] == "connected"

    r = admin_client.post("/api/v1/announcements/unlink")
    assert r.status_code == 200 and r.json() == {"ok": True}
    assert admin_client.get(path).json()["state"] == "disconnected"
    row = api_db.query(AuditLog).filter_by(action="unlink_whatsapp").one()
    assert row.entity_type == "gateway"


def test_unlink_requires_settings_edit(client):
    # `client` = manager role (no settings.edit)
    r = client.post("/api/v1/announcements/unlink")
    assert r.status_code == 403


# ---------------------------------------------------------------------------
# Service-level mention tests
# ---------------------------------------------------------------------------


def _enable_openwa(monkeypatch: pytest.MonkeyPatch) -> None:
    from types import SimpleNamespace as _SN

    monkeypatch.setattr(announce_service, "get_settings", lambda: _SN(openwa_enabled=True))


def test_send_announcement_passes_normalized_mentions(
    db_session: Session, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls: list[dict[str, object]] = []

    def fake_send_to_chat(
        chat_id: str, text: str, mentions: list[str] | None = None
    ) -> openwa_client.SendResult:
        calls.append({"chat_id": chat_id, "text": text, "mentions": mentions})
        return openwa_client.SendResult(ok=True, message_id="m1")

    monkeypatch.setattr(announce_service.openwa_client, "send_to_chat", fake_send_to_chat)
    _enable_openwa(monkeypatch)

    announce_service.send_announcement(
        db_session,
        groups=[("g1@g.us", "Duty Officers")],
        text="Hi @971509059931",
        attachment=None,
        book_id=None,
        sent_by=None,
        mentions=["+971 50 905 9931"],
    )
    assert calls[0]["mentions"] == ["971509059931@c.us"]
