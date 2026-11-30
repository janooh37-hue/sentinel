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
from pathlib import Path
from typing import Any

import pytest
import requests
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from py_vapid import Vapid
from sqlalchemy.orm import Session

from app.db.models import PushSubscription
from app.services import push_service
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

    monkeypatch.setattr(requests, "post", post)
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

    monkeypatch.setattr(requests, "post", reject)

    with caplog.at_level(logging.WARNING, logger=push_service.log.name):
        delivered = push_service.send_to_user(db_session, user.id, _MESSAGES, "/inbox")

    assert delivered == 0
    # A 400 is our request's fault, not a dead endpoint: the subscription stays.
    assert db_session.get(PushSubscription, edge.id) is not None
    text = caplog.text
    assert "wns2-pn1p.notify.windows.com" in text
    assert "Invalid notification payload" in text
    assert _WNS_TOKEN not in text
