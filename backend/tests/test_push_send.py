"""Web Push delivery — every push service, including Microsoft WNS (Edge on Windows).

WNS rejects a push whose ``TTL`` header is 0 with ``400 Bad Request``, an empty
body and ``X-WNS-Error-Description: Ttl value conflicts with X-WNS-Cache-Policy``
(web-push-libs/pywebpush#162). pywebpush sends ``TTL: 0`` unless told otherwise,
so every Edge subscription failed while Chrome (FCM) and Safari (Apple) worked.
"""

from __future__ import annotations

import base64
import logging
import os
import ssl
from datetime import date, timedelta
from pathlib import Path
from typing import Any

import pytest
import requests
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from fastapi.testclient import TestClient
from py_vapid import Vapid
from sqlalchemy import delete, select
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session
from urllib3.exceptions import MaxRetryError, NewConnectionError, ProtocolError
from urllib3.exceptions import SSLError as TransportSSLError

from app.api.deps import COOKIE_NAME
from app.core.roles import INMATE_REPORTER_ROLE
from app.core.security import hash_token
from app.db.models import AuthSession, Employee, PushSubscription
from app.db.session import get_db
from app.main import create_app
from app.services import auth_service, expiry_reminder_service, push_service
from tests.conftest import make_user

_WNS_TOKEN = "wns-secret-channel-token"
_WNS = f"https://wns2-pn1p.notify.windows.com/w/?token={_WNS_TOKEN}"
_FCM = "https://fcm.googleapis.com/fcm/send/fcm-secret-token"
_MESSAGES = {"en": ("GSSG Manager", "You have 1 item"), "ar": ("GSSG Manager", "لديك عنصر")}


def _b64(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


@pytest.fixture()
def vapid_key(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    v = Vapid()
    v.generate_keys()
    path = tmp_path / ".vapid_key"
    v.save_key(str(path))
    monkeypatch.setattr(push_service.vapid, "private_pem_path", lambda: str(path))


def _subscribe(db: Session, user_id: int, endpoint: str) -> PushSubscription:
    browser_key = ec.generate_private_key(ec.SECP256R1()).public_key()
    sub = PushSubscription(
        user_id=user_id,
        endpoint=endpoint,
        p256dh=_b64(browser_key.public_bytes(Encoding.X962, PublicFormat.UncompressedPoint)),
        auth=_b64(os.urandom(16)),
        locale="ar",
    )
    db.add(sub)
    db.commit()
    return sub


def _response(status: int, headers: dict[str, str] | None = None) -> requests.Response:
    resp = requests.Response()
    resp.status_code = status
    resp.reason = {201: "Created", 400: "Bad Request"}.get(status, "")
    resp.headers.update(headers or {})
    resp._content = b""
    return resp


def _push_services(monkeypatch: pytest.MonkeyPatch) -> list[dict[str, str]]:
    """Answer like the real services: WNS refuses ``TTL: 0``, FCM accepts it."""
    sent: list[dict[str, str]] = []

    def post(endpoint: str, **kwargs: Any) -> requests.Response:
        headers = {k.lower(): str(v) for k, v in dict(kwargs["headers"]).items()}
        sent.append(headers)
        if "notify.windows.com" in endpoint and int(headers.get("ttl", "0")) == 0:
            return _response(
                400,
                {
                    "X-WNS-Error-Description": "Ttl value conflicts with X-WNS-Cache-Policy.",
                    "X-WNS-Status": "dropped",
                },
            )
        return _response(201)

    monkeypatch.setattr(push_service._PushSession, "post", staticmethod(post))
    return sent


def test_push_reaches_edge_wns_subscription(
    db_session: Session, vapid_key: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    user = make_user(db_session)
    edge = _subscribe(db_session, user.id, _WNS)
    chrome = _subscribe(db_session, user.id, _FCM)
    sent = _push_services(monkeypatch)

    delivered = push_service.send_to_user(db_session, user.id, _MESSAGES, "/inbox")

    assert delivered == 2
    db_session.refresh(edge)
    db_session.refresh(chrome)
    assert edge.last_used_at is not None
    assert chrome.last_used_at is not None
    # A positive TTL also lets FCM/Apple hold the push for a device that is offline.
    assert all(int(h["ttl"]) > 0 for h in sent)


@pytest.mark.parametrize(("broken", "pushes"), [("execute", 0), ("commit", 1)])
def test_a_caller_can_tell_whether_a_push_left_before_the_database_failed(
    db_session: Session,
    vapid_key: None,
    monkeypatch: pytest.MonkeyPatch,
    broken: str,
    pushes: int,
) -> None:
    user_id = make_user(db_session).id
    _subscribe(db_session, user_id, _FCM)
    sent = _push_services(monkeypatch)
    outcome = push_service.PushOutcome()

    def busy(*_args: object, **_kwargs: object) -> None:
        raise OperationalError("write", {}, Exception("database is locked"))

    with monkeypatch.context() as patch:
        patch.setattr(db_session, broken, busy)
        with pytest.raises(OperationalError):
            push_service.deliver_to_user(db_session, user_id, _MESSAGES, outcome=outcome)
    assert (len(sent), outcome.started) == (pushes, pushes > 0)


def test_rejected_push_logs_service_reason_without_channel_token(
    db_session: Session,
    vapid_key: None,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    user = make_user(db_session)
    edge = _subscribe(db_session, user.id, _WNS)

    def reject(endpoint: str, **kwargs: object) -> requests.Response:
        return _response(400, {"X-WNS-Error-Description": "Invalid notification payload"})

    monkeypatch.setattr(push_service._PushSession, "post", staticmethod(reject))

    with caplog.at_level(logging.WARNING, logger=push_service.log.name):
        delivered = push_service.send_to_user(db_session, user.id, _MESSAGES, "/inbox")

    assert delivered == 0
    # A 400 is our request's fault, not a dead endpoint: the subscription stays.
    assert db_session.get(PushSubscription, edge.id) is not None
    text = caplog.text
    assert "wns2-pn1p.notify.windows.com" in text
    assert "Invalid notification payload" in text
    assert _WNS_TOKEN not in text


@pytest.mark.parametrize("provider_status", [201, 410])
def test_delayed_push_result_leaves_the_replacement_subscription_alone(
    api_db: Session,
    vapid_key: None,
    monkeypatch: pytest.MonkeyPatch,
    provider_status: int,
) -> None:
    previous = make_user(api_db, email="original@example.test")
    next_user = make_user(api_db, email="replacement@example.test")
    original = _subscribe(api_db, previous.id, _FCM)
    subscription_id = original.id

    def replace_before_reply(endpoint: str, **kwargs: object) -> requests.Response:
        with Session(api_db.get_bind()) as db:
            db.execute(delete(PushSubscription).where(PushSubscription.id == subscription_id))
            db.add(
                PushSubscription(
                    id=subscription_id,
                    user_id=next_user.id,
                    endpoint=_WNS,
                    p256dh=original.p256dh,
                    auth=original.auth,
                )
            )
            db.commit()
        return _response(provider_status)

    monkeypatch.setattr(push_service._PushSession, "post", staticmethod(replace_before_reply))
    push_service.send_to_user(api_db, previous.id, _MESSAGES, "/inbox")

    api_db.expire_all()
    replacement = api_db.get(PushSubscription, subscription_id)
    assert replacement is not None
    assert replacement.user_id == next_user.id
    assert replacement.last_used_at is None


def test_feedback_skips_a_reassigned_device_during_delivery(
    api_db: Session, vapid_key: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    previous = make_user(api_db, email="previous@example.test")
    replacement = make_user(api_db, email="replacement@example.test")
    _subscribe(api_db, previous.id, _FCM)
    _subscribe(api_db, previous.id, _WNS)
    sent: list[str] = []

    def replace_other_device(endpoint: str, **kwargs: object) -> requests.Response:
        sent.append(endpoint)
        if len(sent) == 1:
            with Session(api_db.get_bind()) as writer:
                other = writer.scalars(
                    select(PushSubscription).where(PushSubscription.endpoint != endpoint)
                ).one()
                other.user_id = replacement.id
                writer.commit()
        return _response(201)

    monkeypatch.setattr(push_service._PushSession, "post", staticmethod(replace_other_device))
    with Session(api_db.get_bind()) as delivery:
        push_service.send_to_user(delivery, previous.id, _MESSAGES, "/feedback/42", feedback=True)
    assert len(sent) == 1


_NOT_PUSH_SERVICES = [
    "http://127.0.0.1:8765/api",
    "https://192.168.15.1/",
    "http://fcm.googleapis.com/fcm/send/x",
    "https://fcm.googleapis.com:8443/x",
    "https://fcm.googleapis.com.evil.example/x",
    "https://user@fcm.googleapis.com/x",
    "https://jmt17.google.com.evil.example/fcm/send/x",
    "https://evil.google.com/fcm/send/x",
    "https://evil.example\\.push.apple.com/x",
]


def test_every_address_browsers_hand_out_is_accepted() -> None:
    addresses = [
        _FCM,
        _WNS,
        "https://jmt17.google.com/fcm/send/x",
        "https://web.push.apple.com/x",
        "https://updates.push.services.mozilla.com/wpush/v2/x",
    ]
    assert [a for a in addresses if not push_service.is_browser_push_endpoint(a)] == []


@pytest.mark.parametrize("endpoint", _NOT_PUSH_SERVICES)
def test_no_role_can_point_pushes_at_another_server(
    api_db: Session, vapid_key: None, monkeypatch: pytest.MonkeyPatch, endpoint: str
) -> None:
    admin = make_user(api_db, role="admin")
    app = create_app()
    app.dependency_overrides[get_db] = lambda: api_db
    client = TestClient(app)
    client.cookies.set(COOKIE_NAME, auth_service.start_session(api_db, admin))
    payload = {"endpoint": endpoint, "keys": {"p256dh": "p", "auth": "a"}}

    response = client.post("/api/v1/push/subscribe", json=payload)
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "PUSH_ENDPOINT_INVALID"

    # A row saved before the check covered this role is not contacted either.
    _subscribe(api_db, admin.id, endpoint)
    _subscribe(api_db, admin.id, _FCM)
    sent = _push_services(monkeypatch)
    assert push_service.send_to_user(api_db, admin.id, _MESSAGES) == 1
    assert len(sent) == 1


def test_push_does_not_follow_a_redirect_and_has_a_time_limit(
    db_session: Session, vapid_key: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    user = make_user(db_session)
    _subscribe(db_session, user.id, _FCM)
    seen: list[tuple[str | None, Any]] = []

    def redirect(
        _self: object, request: requests.PreparedRequest, **kwargs: Any
    ) -> requests.Response:
        seen.append((request.url, kwargs["timeout"]))
        response = _response(307, {"Location": "http://127.0.0.1:8765/internal"})
        response.request = request
        response.url = request.url or ""
        return response

    monkeypatch.setattr(requests.adapters.HTTPAdapter, "send", redirect)
    assert push_service.send_to_user(db_session, user.id, _MESSAGES) == 0
    assert [url for url, _ in seen] == [_FCM]
    assert seen[0][1] is not None


@pytest.mark.parametrize("fault", ["lost_reply", "dead_device", "accepted_then_dead"])
def test_expiry_retries_only_if_no_device_could_have_received_the_push(
    db_session: Session, vapid_key: None, monkeypatch: pytest.MonkeyPatch, fault: str
) -> None:
    today = date(2026, 12, 30)
    user_id = make_user(db_session).id
    db_session.add(Employee(id="G1", name_en="Test", passport_expiry=today))
    _subscribe(db_session, user_id, _FCM)
    if fault != "lost_reply":
        _subscribe(db_session, user_id, _WNS)
    attempts: list[str] = []

    def post(endpoint: str, **kwargs: object) -> requests.Response:
        attempts.append(endpoint)
        if fault == "lost_reply":
            raise requests.ConnectionError(
                ProtocolError("Connection aborted", ConnectionResetError())
            )
        if endpoint == (_FCM if fault == "dead_device" else _WNS):
            return _response(410)
        return _response(201)

    execute = db_session.execute

    def busy_delete(stmt: Any, *args: Any, **kwargs: Any) -> Any:
        if getattr(stmt, "is_delete", False) and stmt.table.name == "push_subscriptions":
            raise OperationalError("delete", {}, Exception("database is locked"))
        return execute(stmt, *args, **kwargs)

    monkeypatch.setattr(push_service._PushSession, "post", staticmethod(post))
    with monkeypatch.context() as patch:
        patch.setattr(db_session, "execute", busy_delete)
        expiry_reminder_service.send_due_reminders(db_session, today=today)
    expiry_reminder_service.send_due_reminders(db_session, today=today)
    if fault == "dead_device":
        assert attempts.count(_WNS) == 1
    else:
        assert attempts.count(_FCM) == 1


@pytest.mark.parametrize(
    "error",
    [
        requests.exceptions.ProxyError("proxy unavailable"),
        requests.exceptions.SSLError(
            MaxRetryError(None, _FCM, TransportSSLError(ssl.SSLCertVerificationError()))
        ),
    ],
)
def test_expiry_retries_after_a_failed_handshake(
    db_session: Session, vapid_key: None, monkeypatch: pytest.MonkeyPatch, error: Exception
) -> None:
    today = date(2026, 12, 30)
    user_id = make_user(db_session).id
    db_session.add(Employee(id="G1", name_en="Test", passport_expiry=today))
    _subscribe(db_session, user_id, _FCM)

    def offline(endpoint: str, **kwargs: object) -> requests.Response:
        raise error

    with monkeypatch.context() as patch:
        patch.setattr(push_service._PushSession, "post", staticmethod(offline))
        first = expiry_reminder_service.send_due_reminders(db_session, today=today)
    sent = _push_services(monkeypatch)
    for _ in range(2):
        expiry_reminder_service.send_due_reminders(db_session, today=today)
    assert (first.failed, len(sent)) == (1, 1)


def test_a_slow_push_service_does_not_block_the_other_devices(
    db_session: Session,
    vapid_key: None,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    user = make_user(db_session)
    _subscribe(db_session, user.id, _WNS)
    _subscribe(db_session, user.id, _FCM)

    def slow_edge(endpoint: str, **kwargs: object) -> requests.Response:
        if endpoint == _WNS:
            raise requests.ReadTimeout(f"timed out: {endpoint}")
        return _response(201)

    monkeypatch.setattr(push_service._PushSession, "post", staticmethod(slow_edge))
    with caplog.at_level(logging.WARNING, logger=push_service.log.name):
        assert push_service.send_to_user(db_session, user.id, _MESSAGES) == 1
    assert "ReadTimeout" in caplog.text
    assert _WNS_TOKEN not in caplog.text


@pytest.mark.parametrize("fcm_works", [True, False])
def test_an_outage_is_reported_only_when_no_device_got_the_push(
    db_session: Session, vapid_key: None, monkeypatch: pytest.MonkeyPatch, fcm_works: bool
) -> None:
    """Raising keeps the item unsent, so the notifier tries it again later."""
    user = make_user(db_session)
    _subscribe(db_session, user.id, _FCM)
    _subscribe(db_session, user.id, _WNS)

    def offline(endpoint: str, **kwargs: object) -> requests.Response:
        if fcm_works and endpoint == _FCM:
            return _response(201)
        cause = NewConnectionError(None, "no route")
        raise requests.ConnectionError(MaxRetryError(None, endpoint, cause))

    monkeypatch.setattr(push_service._PushSession, "post", staticmethod(offline))
    if fcm_works:
        assert push_service.send_to_user(db_session, user.id, _MESSAGES) == 1
        return
    with pytest.raises(requests.ConnectionError) as raised:
        push_service.send_to_user(db_session, user.id, _MESSAGES)
    assert _WNS_TOKEN not in str(raised.value)


def test_a_push_that_may_have_arrived_is_not_sent_again(
    db_session: Session, vapid_key: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    user = make_user(db_session)
    _subscribe(db_session, user.id, _FCM)
    _subscribe(db_session, user.id, _WNS)

    def fail(endpoint: str, **kwargs: object) -> requests.Response:
        raise requests.ReadTimeout if endpoint == _FCM else requests.ConnectTimeout

    monkeypatch.setattr(push_service._PushSession, "post", staticmethod(fail))
    # Returning, not raising, lets the notifier mark the item as sent.
    assert push_service.send_to_user(db_session, user.id, _MESSAGES) == 0


def test_inmate_subscription_receives_feedback_but_not_other_pushes(
    db_session: Session, vapid_key: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    user = make_user(db_session, role=INMATE_REPORTER_ROLE)
    _subscribe(db_session, user.id, _FCM)
    sent = _push_services(monkeypatch)

    assert push_service.send_to_user(db_session, user.id, _MESSAGES, "/books/42") == 0
    assert sent == []
    assert (
        push_service.send_to_user(db_session, user.id, _MESSAGES, "/feedback/42", feedback=True)
        == 1
    )


def test_inmate_can_register_push_but_cannot_open_other_notification_routes(
    api_db: Session, monkeypatch: pytest.MonkeyPatch
) -> None:
    reporter = make_user(api_db, role=INMATE_REPORTER_ROLE)
    app = create_app()
    app.dependency_overrides[get_db] = lambda: api_db
    client = TestClient(app)
    client.cookies.set(COOKIE_NAME, auth_service.start_session(api_db, reporter))
    monkeypatch.setattr(push_service.vapid, "public_key", lambda: "test-key")

    assert client.get("/api/v1/push/vapid-public-key").status_code == 200
    path = "/api/v1/push/subscribe"
    endpoint = "https://web.push.apple.com/test-device"
    payload = {"endpoint": endpoint, "keys": {"p256dh": "p", "auth": "a"}, "locale": "ar"}
    assert client.post(path, json=payload).status_code == 201
    bad_endpoint = client.post(path, json={**payload, "endpoint": "https://example.test/device"})
    assert bad_endpoint.status_code == 422

    for closed in ("counts", "stream?max_events=1", "decisions"):
        response = client.get(f"/api/v1/notifications/{closed}")
        assert response.status_code == 403
        assert response.json()["error"]["code"] == "INMATE_REPORTER_ROUTE_FORBIDDEN"

    assert client.request("DELETE", path, json={"endpoint": endpoint}).status_code == 204
    subscription = api_db.scalar(
        select(PushSubscription).where(PushSubscription.user_id == reporter.id)
    )
    assert subscription is None


def test_logout_revokes_only_the_signed_in_accounts_device(api_db: Session) -> None:
    user = make_user(api_db)
    app = create_app()
    app.dependency_overrides[get_db] = lambda: api_db
    client = TestClient(app)
    client.cookies.set(COOKIE_NAME, auth_service.start_session(api_db, user))
    _subscribe(api_db, user.id, _FCM)
    _subscribe(api_db, user.id, _WNS)
    logout = "/api/v1/auth/logout"
    payload = {"expected_user_id": user.id, "push_endpoint": _FCM}

    stale = client.post(logout, json={**payload, "expected_user_id": user.id + 1})
    assert stale.status_code == 409
    assert client.get("/api/v1/auth/me").status_code == 200
    assert set(api_db.scalars(select(PushSubscription.endpoint))) == {_FCM, _WNS}

    assert client.post(logout, json=payload).status_code == 204
    assert list(api_db.scalars(select(PushSubscription.endpoint))) == [_WNS]
    assert client.get("/api/v1/auth/me").status_code == 401


def test_signing_out_after_an_idle_timeout_still_removes_the_device(api_db: Session) -> None:
    user = make_user(api_db)
    app = create_app()
    app.dependency_overrides[get_db] = lambda: api_db
    client = TestClient(app)
    token = auth_service.start_session(api_db, user)
    client.cookies.set(COOKIE_NAME, token)
    _subscribe(api_db, user.id, _FCM)
    session = api_db.scalar(select(AuthSession).where(AuthSession.token_hash == hash_token(token)))
    assert session is not None
    session.last_seen_at = auth_service._utcnow() - timedelta(days=1)
    api_db.commit()
    # Any request ends the idle session, so it is already revoked when the user signs out.
    assert client.get("/api/v1/auth/me").status_code == 401
    assert session.revoked

    payload = {"expected_user_id": user.id, "push_endpoint": _FCM}
    assert client.post("/api/v1/auth/logout", json=payload).status_code == 204

    assert list(api_db.scalars(select(PushSubscription.endpoint))) == []


def test_old_account_cannot_remove_a_reclaimed_shared_subscription(api_db: Session) -> None:
    prior = make_user(api_db, email="first-device-user@example.test")
    next_user = make_user(api_db, email="next-device-user@example.test")
    app = create_app()
    app.dependency_overrides[get_db] = lambda: api_db
    first = TestClient(app)
    second = TestClient(app)
    first.cookies.set(COOKIE_NAME, auth_service.start_session(api_db, prior))
    second.cookies.set(COOKIE_NAME, auth_service.start_session(api_db, next_user))
    path = "/api/v1/push/subscribe"
    payload = {"endpoint": _FCM, "keys": {"p256dh": "p", "auth": "a"}}

    assert first.post(path, json=payload).status_code == 201
    assert first.post(path, json={**payload, "endpoint": _WNS}).status_code == 201
    assert second.post(path, json={**payload, "locale": "ar"}).status_code == 201
    assert first.request("DELETE", path, json={"endpoint": _FCM}).status_code == 204

    shared = api_db.scalar(select(PushSubscription).where(PushSubscription.endpoint == _FCM))
    other = api_db.scalar(select(PushSubscription).where(PushSubscription.endpoint == _WNS))
    assert shared is not None and shared.user_id == next_user.id and shared.locale == "ar"
    assert other is not None and other.user_id == prior.id
