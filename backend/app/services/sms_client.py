"""Thin transport to the on-site SMS Gateway (SMS Gate, local mode).

The ONLY module that knows the gateway's HTTP shape. Sends a plain-text SMS to
one recipient via the Android phone's local HTTP API. A send is tried again only
when no connection was made: after any other transport error the phone may
already hold the message, so the outcome is unknown. HTTP errors are mapped to a
``SendResult`` so callers never see a raw exception.

SMS Gate local API:
  POST {gateway_url}/message            (HTTP Basic auth)
  body: {"textMessage": {"text": ...}, "phoneNumbers": ["+9715..."], "id": "..."}
  → 2xx: {"id": "...", "state": "Pending", ...}

``id`` is the optional, caller-chosen unique message id:
https://docs.sms-gate.app/features/sending-messages/ ("Request Fields"). The
local server takes the same request format:
https://docs.sms-gate.app/integration/api/
"""

from __future__ import annotations

import logging
from dataclasses import dataclass
from typing import Any

import httpx

from app.config import get_settings

log = logging.getLogger(__name__)

_TIMEOUT = httpx.Timeout(10.0)
# Overridable in tests via monkeypatch (httpx.MockTransport).
_transport: httpx.BaseTransport | None = None


@dataclass(frozen=True)
class SendResult:
    ok: bool
    message_id: str | None = None
    error: str | None = None
    # The phone may have the message although no answer came back.
    unknown: bool = False


@dataclass(frozen=True)
class DeliveryResult:
    ok: bool
    state: str | None = None
    error: str | None = None


def _base_url() -> str:
    """Gateway base, tolerant of a scheme-less base or a trailing slash."""
    base = get_settings().sms_gateway_url.strip().rstrip("/")
    if base and "://" not in base:
        base = "http://" + base
    return base


def _post(
    url: str, auth: tuple[str, str], headers: dict[str, str], payload: dict[str, Any]
) -> httpx.Response:
    with httpx.Client(transport=_transport, timeout=_TIMEOUT) as client:
        return client.post(url, auth=auth, headers=headers, json=payload)


def _get(url: str, auth: tuple[str, str], headers: dict[str, str]) -> httpx.Response:
    with httpx.Client(transport=_transport, timeout=_TIMEOUT) as client:
        return client.get(url, auth=auth, headers=headers)


def send(phone: str, text: str, *, message_id: str | None = None) -> SendResult:
    cfg = get_settings()
    url = f"{_base_url()}/message"
    auth = (cfg.sms_username, cfg.sms_password)
    headers = {"Content-Type": "application/json", "Accept": "application/json"}
    payload: dict[str, Any] = {"textMessage": {"text": text}, "phoneNumbers": [phone]}
    if message_id:
        payload["id"] = message_id

    last_err: str | None = None
    for attempt in range(2):  # initial + one retry when nothing was connected
        try:
            resp = _post(url, auth, headers, payload)
        except (httpx.ConnectError, httpx.ConnectTimeout) as e:
            last_err = str(e) or e.__class__.__name__
            log.warning("sms: could not connect (attempt %d): %s", attempt + 1, last_err)
            continue
        except httpx.HTTPError as e:
            error = str(e) or e.__class__.__name__
            log.warning("sms: no answer, outcome unknown: %s", error)
            return SendResult(ok=False, error=error, unknown=True)
        if resp.status_code // 100 == 2:
            try:
                data = resp.json()
            except ValueError:
                data = {}
            return SendResult(ok=True, message_id=data.get("id"))
        return SendResult(ok=False, error=f"HTTP {resp.status_code}: {resp.text}")
    return SendResult(ok=False, error=last_err or "network error")


def get_delivery(message_id: str) -> DeliveryResult:
    """Read the gateway's delivery outcome for one message. We always send to a
    single recipient, so ``recipients[0]`` is the authoritative outcome."""
    cfg = get_settings()
    url = f"{_base_url()}/message/{message_id}"
    auth = (cfg.sms_username, cfg.sms_password)
    headers = {"Accept": "application/json"}

    last_err: str | None = None
    for attempt in range(2):  # initial + one retry on transport error
        try:
            resp = _get(url, auth, headers)
        except httpx.HTTPError as e:
            last_err = str(e) or e.__class__.__name__
            log.warning("sms: delivery transport error (attempt %d): %s", attempt + 1, last_err)
            continue
        if resp.status_code // 100 == 2:
            try:
                data = resp.json()
            except ValueError:
                data = {}
            recips = data.get("recipients") or []
            if recips:
                r0 = recips[0]
                return DeliveryResult(ok=True, state=r0.get("state"), error=r0.get("error"))
            return DeliveryResult(ok=True, state=data.get("state"))
        return DeliveryResult(ok=False, error=f"HTTP {resp.status_code}: {resp.text}")
    return DeliveryResult(ok=False, error=last_err or "network error")
