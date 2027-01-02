"""Thin transport to the self-hosted OpenWA gateway.

The ONLY module that knows OpenWA's HTTP shape. Sends free-form text, checks
WhatsApp registration, reads message acks, and reports session health. A send is tried
again only when no connection was made; a status read has one retry on any
transport error. API errors map to a result dataclass so callers never see a raw
exception. Paths/fields follow the pinned contract in deploy/openwa/README.md.
"""

from __future__ import annotations

import base64
import logging
import time
from concurrent.futures import Future
from dataclasses import dataclass
from datetime import UTC, datetime
from threading import Lock, Thread

import httpx

from app.config import get_settings

log = logging.getLogger(__name__)

_TIMEOUT = httpx.Timeout(10.0)
_PROBE_TIMEOUT = httpx.Timeout(3.0)  # status path only — keeps a dead gateway from pinning workers
_transport: httpx.BaseTransport | None = None  # overridable in tests

_ACK_STATE = {-1: "failed", 0: "sent", 1: "sent", 2: "delivered", 3: "read", 4: "read"}
# The gateway refused the message without taking it, and may accept it later:
# wrong key, session not working, too many requests, unavailable.
_REFUSED_FOR_NOW = frozenset({401, 422, 429, 503})


@dataclass(frozen=True)
class SendResult:
    ok: bool
    message_id: str | None = None
    error: str | None = None
    not_registered: bool = False
    # Certainly not taken by the gateway, and worth trying again later.
    not_taken: bool = False
    # The gateway may have the message although no answer came back.
    unknown: bool = False


@dataclass(frozen=True)
class DeliveryResult:
    ok: bool
    state: str | None = None
    error: str | None = None
    # The gateway keeps no messages, so no message's delivery can be read.
    no_store: bool = False


@dataclass(frozen=True)
class Group:
    id: str
    name: str


def _base() -> str:
    base = get_settings().openwa_api_base.strip().rstrip("/")
    if base and "://" not in base:
        base = "http://" + base
    return base


def _headers() -> dict[str, str]:
    return {
        "X-API-Key": get_settings().openwa_api_key,
        "Content-Type": "application/json",
        "Accept": "application/json",
    }


def _chat_id(phone: str) -> str:
    return f"{phone.removeprefix('+')}@c.us"


def mention_chat_ids(raws: list[str]) -> list[str]:
    """Normalize raw phone strings to WhatsApp mention ids (``<digits>@c.us``).

    Strips non-digits, drops an international ``00`` prefix, and maps
    org-local forms to the UAE country code: leading ``0`` (``05x…``) and the
    bare 9-digit mobile (``5xxxxxxxx`` — how most employee contacts are
    stored). Without the country code WhatsApp cannot resolve the mention and
    renders the bare digits as a foreign number (+58…). Empty and duplicate
    entries are dropped; order is preserved.
    """
    out: list[str] = []
    for raw in raws:
        digits = "".join(ch for ch in raw if ch.isdigit())
        if digits.startswith("00"):
            digits = digits[2:]
        elif digits.startswith("0") and len(digits) >= 9:
            digits = "971" + digits[1:]
        elif digits.startswith("5") and len(digits) == 9:
            digits = "971" + digits
        if not digits:
            continue
        cid = f"{digits}@c.us"
        if cid not in out:
            out.append(cid)
    return out


def _client() -> httpx.Client:
    return httpx.Client(transport=_transport, timeout=_TIMEOUT)


def _probe_client() -> httpx.Client:
    return httpx.Client(transport=_transport, timeout=_PROBE_TIMEOUT)


def _json_obj(resp: httpx.Response) -> dict[str, object]:
    """Response body as a dict, or ``{}`` when it isn't a JSON object.

    WAHA answers some paths with PNG or an HTML error page; every caller here only
    ever wants named fields, and none of them may raise.
    """
    if not resp.content:
        return {}
    try:
        data = resp.json()
    except ValueError:  # covers JSONDecodeError and UnicodeDecodeError on binary bodies
        return {}
    return data if isinstance(data, dict) else {}


def _msg_id(data: dict[str, object]) -> str | None:
    mid = data.get("id")
    if isinstance(mid, dict):
        serialized = mid.get("_serialized") or mid.get("id")
        return serialized if isinstance(serialized, str) else None
    if isinstance(mid, str):
        return mid
    key = data.get("key")
    if isinstance(key, dict):
        kid = key.get("id")
        return kid if isinstance(kid, str) else None
    return None


def _post_message(url: str, payload: dict[str, object]) -> httpx.Response | SendResult:
    """POST one send. Tried again only when no connection was made: after any other
    transport error the gateway may already have the message."""
    last_err = "network error"
    for attempt in range(2):
        try:
            with _client() as c:
                return c.post(url, headers=_headers(), json=payload)
        except (httpx.ConnectError, httpx.ConnectTimeout) as e:
            last_err = str(e) or e.__class__.__name__
            log.warning("openwa: could not connect (attempt %d): %s", attempt + 1, last_err)
        except httpx.HTTPError as e:
            error = str(e) or e.__class__.__name__
            log.warning("openwa: no answer, outcome unknown: %s", error)
            return SendResult(ok=False, error=error, unknown=True)
    return SendResult(ok=False, error=last_err, not_taken=True)


def send_to_chat(
    chat_id: str, text: str, mentions: list[str] | None = None, *, session: str = ""
) -> SendResult:
    """Send free-form text to any WhatsApp chat id (person @c.us or group @g.us)."""
    cfg = get_settings()
    url = f"{_base()}/api/sendText"
    payload: dict[str, object] = {
        "session": session or cfg.openwa_session,
        "chatId": chat_id,
        "text": text,
    }
    if mentions:
        payload["mentions"] = mentions
    resp = _post_message(url, payload)
    if isinstance(resp, SendResult):
        return resp
    if resp.status_code // 100 == 2:
        data = _json_obj(resp)
        return SendResult(ok=True, message_id=_msg_id(data))
    body = resp.text
    not_reg = (
        resp.status_code == 422
        or "not a whatsapp" in body.casefold()
        or "not registered" in body.casefold()
    )
    return SendResult(
        ok=False,
        error=f"HTTP {resp.status_code}: {body}",
        not_registered=not_reg,
        not_taken=resp.status_code in _REFUSED_FOR_NOW,
    )


def send(phone: str, text: str, *, session: str = "") -> SendResult:
    return send_to_chat(_chat_id(phone), text, session=session)


def list_groups() -> list[Group]:
    """Groups the connected number belongs to. Empty on any error (never raises)."""
    cfg = get_settings()
    url = f"{_base()}/api/{cfg.openwa_session}/groups"
    try:
        with _client() as c:
            resp = c.get(url, headers=_headers())
    except httpx.HTTPError as e:
        log.warning("openwa: list_groups transport error: %s", e)
        return []
    if resp.status_code // 100 != 2:
        return []
    data = resp.json() if resp.content else []
    if isinstance(data, dict):
        # WAHA: {"groups": [...]} OR a dict keyed by group id ({"<id>@g.us": {...}}, NOWEB engine).
        inner = data.get("groups")
        rows = inner if isinstance(inner, list) else list(data.values())
    else:
        rows = data
    out: list[Group] = []
    for r in rows if isinstance(rows, list) else []:
        if not isinstance(r, dict):
            continue
        raw_id = r.get("id") or r.get("chatId") or r.get("_serialized")
        gid = raw_id.get("_serialized") if isinstance(raw_id, dict) else raw_id
        name = r.get("name") or r.get("subject") or gid
        if gid:
            out.append(Group(id=str(gid), name=str(name)))
    return out


def send_file(
    chat_id: str,
    *,
    data: bytes,
    filename: str,
    caption: str,
    mimetype: str = "application/pdf",
    mentions: list[str] | None = None,
) -> SendResult:
    """Send a file to a WhatsApp chat id as a base64 attachment (WAHA sendFile)."""
    cfg = get_settings()
    url = f"{_base()}/api/sendFile"
    payload: dict[str, object] = {
        "session": cfg.openwa_session,
        "chatId": chat_id,
        "file": {
            "mimetype": mimetype,
            "filename": filename,
            "data": base64.b64encode(data).decode("ascii"),
        },
        "caption": caption,
    }
    if mentions:
        payload["mentions"] = mentions
    resp = _post_message(url, payload)
    if isinstance(resp, SendResult):
        return resp
    if resp.status_code // 100 == 2:
        return SendResult(ok=True, message_id=_msg_id(_json_obj(resp)))
    return SendResult(
        ok=False,
        error=f"HTTP {resp.status_code}: {resp.text}",
        not_taken=resp.status_code in _REFUSED_FOR_NOW,
    )


def is_registered(phone: str, *, session: str = "") -> bool | None:
    """True/False if the gateway can tell us; None when unknown (endpoint error)."""
    cfg = get_settings()
    url = f"{_base()}/api/contacts/check-exists"
    try:
        with _client() as c:
            resp = c.get(
                url,
                headers=_headers(),
                params={
                    "phone": phone.removeprefix("+"),
                    "session": session or cfg.openwa_session,
                },
            )
    except httpx.HTTPError as e:
        log.warning("openwa: is_registered transport error: %s", e)
        return None
    if resp.status_code // 100 != 2:
        return None
    data = _json_obj(resp)
    val = data.get("numberExists")
    return bool(val) if val is not None else None


def get_ack(message_id: str, chat_id: str) -> DeliveryResult:
    cfg = get_settings()
    url = f"{_base()}/api/{cfg.openwa_session}/chats/{chat_id}/messages/{message_id}"
    last_err: str | None = None
    for _attempt in range(2):
        try:
            with _client() as c:
                resp = c.get(url, headers=_headers())
        except httpx.HTTPError as e:
            last_err = str(e) or e.__class__.__name__
            continue
        if resp.status_code // 100 == 2:
            data = _json_obj(resp)
            ack = data.get("ack")
            # WAHA sends a number here, but the body is untyped JSON — a surprise
            # shape must read as "unknown", not raise out of a never-raises call.
            try:
                state = None if ack is None else _ACK_STATE.get(int(ack), "sent")  # type: ignore[call-overload]
            except (TypeError, ValueError):
                state = None
            return DeliveryResult(ok=True, state=state)
        return DeliveryResult(
            ok=False,
            error=f"HTTP {resp.status_code}: {resp.text}",
            no_store=resp.status_code == 400 and "noweb.store.enabled" in resp.text,
        )
    return DeliveryResult(ok=False, error=last_err or "network error")


_CONNECTED_STATUSES = frozenset({"CONNECTED", "READY", "WORKING"})
_QR_READY_STATUS = "SCAN_QR_CODE"


def session_state() -> str:
    """4-state session probe: disabled | unreachable | disconnected | connected.

    Returns ``"disabled"`` immediately (no HTTP) when openwa is not enabled.
    Never raises.
    """
    cfg = get_settings()
    if not cfg.openwa_enabled:
        return "disabled"
    url = f"{_base()}/api/sessions/{cfg.openwa_session}"
    try:
        with _probe_client() as c:
            resp = c.get(url, headers=_headers())
    except httpx.HTTPError as e:
        log.warning("openwa: session_state transport error: %s", e)
        return "unreachable"
    if resp.status_code // 100 != 2:
        return "unreachable"
    data = _json_obj(resp)
    if str(data.get("status", "")).strip().upper() in _CONNECTED_STATUSES:
        return "connected"
    return "disconnected"


_STATUS_TTL = 15.0
_STATUS_MAX_AGE = 75.0  # one 60 s header poll plus the fresh window
_QR_RESTART_COOLDOWN = 15.0


@dataclass(frozen=True, slots=True)
class SessionStatus:
    state: str
    checked_at: datetime | None
    _checked_tick: float

    def age(self) -> float:
        return time.monotonic() - self._checked_tick

    @property
    def stale(self) -> bool:
        return self.checked_at is not None and self.age() >= _STATUS_TTL


_DISABLED_STATUS = SessionStatus("disabled", None, 0.0)
_status_lock = Lock()
_status_cache: SessionStatus | None = None
_status_flight: Future[SessionStatus | None] | None = None
_status_generation = 0
_last_qr_restart_at: float | None = None
_qr_restarting = False


def reset_status_cache() -> None:
    """Invalidate observations made before unlink and allow a new pairing attempt."""
    global _status_cache, _status_generation, _last_qr_restart_at
    with _status_lock:
        _status_cache = None
        _status_generation += 1
        _last_qr_restart_at = None


def _refresh_status(flight: Future[SessionStatus | None], generation: int) -> None:
    global _status_cache, _status_flight
    try:
        state = session_state()
        sample: SessionStatus | None = (
            _DISABLED_STATUS
            if state == "disabled"
            else SessionStatus(state, datetime.now(UTC), time.monotonic())
        )
    except BaseException as exc:
        # An unexpected exception must still release callers waiting on this flight.
        with _status_lock:
            _status_flight = None
            flight.set_exception(exc)
        raise

    with _status_lock:
        if generation == _status_generation:
            _status_cache = sample
        else:
            sample = None
        _status_flight = None
        flight.set_result(sample)


def read_session_status(*, fresh: bool = False) -> SessionStatus:
    """Serve recent observations while one probe refreshes them, up to the age limit.

    Pairing and cold or hard-expired reads wait for that same probe. Unreachable
    is a new observation, not a reason to keep reporting an old connected state.
    """
    global _status_flight
    while get_settings().openwa_enabled:
        with _status_lock:
            stale = None
            if not fresh and (cached := _status_cache) is not None:
                age = cached.age()
                if age < _STATUS_TTL:
                    return cached
                if age < _STATUS_MAX_AGE:
                    stale = cached

            flight = _status_flight
            leader = flight is None
            if flight is None:
                flight = _status_flight = Future()
            generation = _status_generation

        if leader:
            if stale is not None:
                try:
                    Thread(
                        target=_refresh_status,
                        args=(flight, generation),
                        name="openwa-status",
                        daemon=True,
                    ).start()
                except RuntimeError:
                    log.warning("openwa: could not start status worker; probing inline")
                else:
                    return stale
            _refresh_status(flight, generation)
        elif stale is not None:
            return stale

        sample = flight.result()
        if sample is not None:
            return sample
        # A reset happened before the probe finished. Join/lead a new observation.

    return _DISABLED_STATUS


def logout() -> bool:
    """Unlink the current WhatsApp session on the gateway. Never raises.

    WAHA session logout (POST /api/sessions/{session}/logout) — confirm the path
    against the reconciled WAHA client / dumped OpenAPI. Returns False on any error.
    """
    cfg = get_settings()
    if not cfg.openwa_enabled:
        return False
    url = f"{_base()}/api/sessions/{cfg.openwa_session}/logout"
    try:
        with _client() as c:
            resp = c.post(url, headers=_headers())
    except httpx.HTTPError as e:
        log.warning("openwa: logout transport error: %s", e)
        return False
    return resp.status_code // 100 == 2


def _raw_status() -> str | None:
    """Raw WAHA session status (STOPPED/STARTING/SCAN_QR_CODE/WORKING/FAILED).

    None when the gateway can't be read. Distinct from ``session_state()``, which
    collapses everything that isn't linked into ``disconnected``.
    """
    cfg = get_settings()
    url = f"{_base()}/api/sessions/{cfg.openwa_session}"
    try:
        with _probe_client() as c:
            resp = c.get(url, headers=_headers())
    except httpx.HTTPError as e:
        log.warning("openwa: raw status transport error: %s", e)
        return None
    if resp.status_code // 100 != 2:
        return None
    data = _json_obj(resp)
    status = data.get("status")
    return str(status).strip().upper() if status else None


def _restart_for_qr(generation: int) -> bool:
    global _last_qr_restart_at, _qr_restarting
    with _status_lock:
        if generation != _status_generation or _qr_restarting:
            return False
        now = time.monotonic()
        if _last_qr_restart_at is not None and now - _last_qr_restart_at < _QR_RESTART_COOLDOWN:
            return False
        _qr_restarting = True
        _last_qr_restart_at = now

    cfg = get_settings()
    url = f"{_base()}/api/sessions/{cfg.openwa_session}/restart"
    try:
        # Short timeout on purpose: this only ever runs to revive a dead session for QR
        # pairing, and the dialog re-polls on a bounded cadence. Better to give up and
        # let a later poll retry than to pin a worker behind a busy gateway.
        with _probe_client() as c:
            resp = c.post(url, headers=_headers())
    except httpx.HTTPError as e:
        log.warning("openwa: session restart transport error: %s", e)
        return False
    finally:
        with _status_lock:
            _qr_restarting = False
    return resp.status_code // 100 == 2


# WAHA force-stops a session roughly 90 s after an unscanned QR expires, so the admin
# reconnect dialog is almost always opened onto a dead session. Restart from these two
# states only: restarting a STARTING or SCAN_QR_CODE session would thrash/reset it,
# and restarting a WORKING one would knock the linked number offline.
_QR_RESTARTABLE = frozenset({"STOPPED", "FAILED"})


def fetch_qr() -> str | None:
    """Fetch the current QR code from the gateway as a data URL, or None when not ready.

    WAHA only serves ``/auth/qr`` while the session is in ``SCAN_QR_CODE``; calling it
    while ``STARTING`` or already connected stalls the request. When the session is
    ``STOPPED`` or ``FAILED``, this triggers one bounded restart (throttled by
    ``_QR_RESTART_COOLDOWN``) and re-checks status once. Any non-ready state returns
    ``None`` immediately without hitting ``/auth/qr`` so the dialog can re-poll shortly.
    Returns a ``data:image/png;base64,...`` URL built from WAHA's binary QR response.
    Never raises.
    """
    cfg = get_settings()
    if not cfg.openwa_enabled:
        return None

    with _status_lock:
        generation = _status_generation
    status = _raw_status()
    if status in _QR_RESTARTABLE:
        if not _restart_for_qr(generation):
            return None
        status = _raw_status()
    if status != _QR_READY_STATUS:
        return None
    url = f"{_base()}/api/{cfg.openwa_session}/auth/qr"
    try:
        with _client() as c:
            resp = c.get(url, headers={"X-API-Key": cfg.openwa_api_key, "Accept": "image/png"})
    except httpx.HTTPError as e:
        log.warning("openwa: fetch_qr transport error: %s", e)
        return None
    if resp.status_code // 100 != 2 or not resp.content:
        return None
    with _status_lock:
        if generation != _status_generation:
            return None
    ctype = resp.headers.get("content-type", "image/png")
    return f"data:{ctype};base64," + base64.b64encode(resp.content).decode("ascii")


def health(session: str = "") -> bool:
    cfg = get_settings()
    url = f"{_base()}/api/sessions/{session or cfg.openwa_session}"
    try:
        with _client() as c:
            resp = c.get(url, headers=_headers())
    except httpx.HTTPError:
        return False
    if resp.status_code // 100 != 2:
        return False
    data = _json_obj(resp)
    return str(data.get("status", "")).strip().upper() in _CONNECTED_STATUSES
