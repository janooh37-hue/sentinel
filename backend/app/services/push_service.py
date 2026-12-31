"""Web Push sender + subscription lifecycle (Phase 5).

Responsibilities:
- ``store_subscription`` — upsert one (user, endpoint) row.
- ``remove_subscription`` — delete by (user, endpoint).
- ``send_to_user`` — VAPID-sign and POST a push to every subscription for a
  user; prune dead rows on 410/404 Gone.

The VAPID private key lives off-DB at ``<data_dir>/.vapid_key`` (see
``core/vapid.py``).  ``pywebpush.webpush`` is called synchronously on the
scheduler thread; the round-trip to the push service is typically < 1 s.
"""

from __future__ import annotations

import json
import logging
import re
import ssl
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any
from urllib.parse import urlsplit

import requests
from pywebpush import WebPushException, webpush
from sqlalchemy import delete, select, update
from sqlalchemy.orm import Session
from urllib3.exceptions import MaxRetryError, NewConnectionError
from urllib3.exceptions import SSLError as TransportSSLError

from app.core import vapid
from app.core.roles import INMATE_REPORTER_ROLE
from app.db.models import PushSent, PushSubscription, User
from app.schemas.push import PushSubscriptionIn

log = logging.getLogger(__name__)

# VAPID 'sub' claim — a contact URL/email the push service can use to reach
# the operator in case of problems.  Change to the real ops address.
_VAPID_SUB = "mailto:it@gssg.ae"

# How long a push service holds a push for an offline device (seconds).
# pywebpush defaults to 0, which drops the push when the device is offline,
# and Microsoft WNS (Edge on Windows) rejects TTL 0 with 400 Bad Request.
_PUSH_TTL_SECONDS = 24 * 60 * 60

# pywebpush waits forever by default; sends run on the scheduler thread.
_PUSH_TIMEOUT_SECONDS = 10

_HOSTNAME = re.compile(r"[a-z0-9.-]+")
# Chrome also hands out Google push addresses on these, e.g. jmt17.google.com.
_GOOGLE_PUSH = re.compile(r"jmt[0-9]+\.google\.com")


def is_browser_push_endpoint(endpoint: str) -> bool:
    """Whether ``endpoint`` belongs to a browser vendor's push service.

    The browser supplies this address and the server later connects to it, so
    any other host would let a user direct requests into the office network.
    """
    try:
        url = urlsplit(endpoint)
        host = url.hostname or ""
        return (
            url.scheme == "https"
            and url.port in (None, 443)
            and url.username is None
            and url.password is None
            and not url.fragment
            # urllib3 ends the host at a backslash and urlsplit does not, so
            # "evil.example\.push.apple.com" must not pass on its suffix.
            and _HOSTNAME.fullmatch(host) is not None
            and (
                host in {"fcm.googleapis.com", "updates.push.services.mozilla.com"}
                or _GOOGLE_PUSH.fullmatch(host) is not None
                or host.endswith((".push.apple.com", ".notify.windows.com"))
            )
        )
    except ValueError:
        return False


class _PushSession(requests.Session):
    """A redirect must not carry a push to a host the allowlist never saw."""

    def request(self, *args: Any, **kwargs: Any) -> requests.Response:
        kwargs["allow_redirects"] = False
        return super().request(*args, **kwargs)


def store_subscription(
    db: Session,
    user_id: int,
    sub: PushSubscriptionIn,
    user_agent: str | None,
    locale: str | None = None,
) -> None:
    """Upsert a push subscription row for (user_id, endpoint).

    ``locale`` is the device's UI language ('en'/'ar') so pushes to this
    endpoint can be localized; re-subscribing refreshes it.
    """
    # An endpoint identifies one device/browser, owned by whoever is currently
    # signed in there. Drop any claim on it by a DIFFERENT user so a shared
    # device (e.g. two people signing in on the same phone) doesn't receive
    # both users' notifications — the "double message" bug.
    db.execute(
        delete(PushSubscription).where(
            PushSubscription.endpoint == sub.endpoint,
            PushSubscription.user_id != user_id,
        )
    )
    existing = db.scalar(
        select(PushSubscription).where(
            PushSubscription.user_id == user_id,
            PushSubscription.endpoint == sub.endpoint,
        )
    )
    if existing:
        existing.p256dh = sub.keys.p256dh
        existing.auth = sub.keys.auth
        existing.user_agent = user_agent
        existing.locale = locale
    else:
        db.add(
            PushSubscription(
                user_id=user_id,
                endpoint=sub.endpoint,
                p256dh=sub.keys.p256dh,
                auth=sub.keys.auth,
                user_agent=user_agent,
                locale=locale,
            )
        )
    db.commit()


def remove_subscription(db: Session, user_id: int, endpoint: str) -> int:
    """Delete the subscription row for (user_id, endpoint). Returns row count."""
    res = db.execute(
        delete(PushSubscription).where(
            PushSubscription.user_id == user_id,
            PushSubscription.endpoint == endpoint,
        )
    )
    db.commit()
    rowcount: int = getattr(res, "rowcount", 0) or 0
    return rowcount


@dataclass
class PushOutcome:
    """What the push services answered for one user's devices."""

    delivered: int = 0
    rejected: int = 0
    # No connection was made: nobody got it.
    unreachable: int = 0
    # No answer in time: it may have been accepted.
    uncertain: int = 0
    # At least one device may have received the push, even if bookkeeping raises.
    started: bool = False


def _never_connected(error: requests.RequestException) -> bool:
    # A ConnectionError can also mean a reset while reading the response.
    if isinstance(error, (requests.ConnectTimeout, requests.exceptions.ProxyError)):
        return True
    cause = error.args[0] if error.args else None
    if isinstance(cause, MaxRetryError):
        cause = cause.reason
    if isinstance(cause, TransportSSLError) and cause.args:
        cause = cause.args[0]
    return isinstance(cause, (NewConnectionError, ssl.SSLCertVerificationError))


def send_to_user(
    db: Session,
    user_id: int,
    messages: dict[str, tuple[str, str]],
    url: str = "/",
    *,
    feedback: bool = False,
) -> int:
    """``deliver_to_user`` for callers that need only the number delivered."""
    outcome = deliver_to_user(db, user_id, messages, url, feedback=feedback)
    if outcome.unreachable and not outcome.delivered and not outcome.uncertain:
        # Likely our own outage and nobody got it: callers must not mark it sent.
        raise requests.ConnectionError("push: no push service could be reached")
    return outcome.delivered


def deliver_to_user(
    db: Session,
    user_id: int,
    messages: dict[str, tuple[str, str]],
    url: str = "/",
    *,
    feedback: bool = False,
    outcome: PushOutcome | None = None,
) -> PushOutcome:
    """Send a localized push to every registered endpoint for ``user_id``.

    ``messages`` maps a locale ('en'/'ar') to a ``(title, body)`` pair; each
    subscription is delivered the message for its own ``locale`` (falling back
    to 'en', then any). The click payload includes ``url`` so the service
    worker can deep-link to the item. Dead endpoints (404/410) are pruned.
    Inmate reporters register only for App feedback, not other notifications.
    A caller that passes ``outcome`` can still read it when this raises.
    """
    # Snapshot values, not ORM instances: a commit after one send can expire
    # the next instance and reload a different device under a reused row id.
    query = select(
        PushSubscription.id,
        PushSubscription.locale,
        PushSubscription.endpoint,
        PushSubscription.p256dh,
        PushSubscription.auth,
    ).where(PushSubscription.user_id == user_id)
    if not feedback:
        query = query.join(User, User.id == PushSubscription.user_id).where(
            User.role != INMATE_REPORTER_ROLE
        )
    subs = db.execute(query).all()
    outcome = PushOutcome() if outcome is None else outcome
    for index, s in enumerate(subs):
        # Logout and re-registration can replace this row during delivery.
        # SQLite can reuse its integer id; only touch the subscription we sent.
        sent_subscription = (
            PushSubscription.id == s.id,
            PushSubscription.user_id == user_id,
            PushSubscription.endpoint == s.endpoint,
            PushSubscription.p256dh == s.p256dh,
            PushSubscription.auth == s.auth,
        )
        # Other devices may have signed out during a previous network call.
        if index and db.scalar(select(PushSubscription.id).where(*sent_subscription)) is None:
            continue
        # Rows saved before every role was checked may hold any address.
        if not is_browser_push_endpoint(s.endpoint):
            log.warning("push: skipping sub %s: not a browser push service", s.id)
            continue
        loc = (s.locale or "en").split("-")[0].lower()
        title, body = messages.get(loc) or messages.get("en") or next(iter(messages.values()))
        data = json.dumps({"title": title, "body": body, "url": url})
        try:
            with _PushSession() as http:
                private_key = vapid.private_pem_path()
                outcome.started = True
                webpush(
                    subscription_info={
                        "endpoint": s.endpoint,
                        "keys": {"p256dh": s.p256dh, "auth": s.auth},
                    },
                    data=data,
                    vapid_private_key=private_key,
                    vapid_claims={"sub": _VAPID_SUB},
                    timeout=_PUSH_TIMEOUT_SECONDS,
                    ttl=_PUSH_TTL_SECONDS,
                    requests_session=http,
                )
            db.execute(
                update(PushSubscription)
                .where(*sent_subscription)
                .values(last_used_at=datetime.now(UTC).replace(tzinfo=None))
            )
            db.commit()
            outcome.delivered += 1
        except requests.RequestException as e:
            # One slow service must not cost the user's other devices the push.
            # The exception text holds the device's channel token: log its type.
            log.warning("push: send failed for sub %s: %s", s.id, type(e).__name__)
            if _never_connected(e):
                outcome.unreachable += 1
                outcome.started = bool(outcome.delivered or outcome.uncertain)
            else:
                outcome.uncertain += 1
        except WebPushException as e:
            # This endpoint did not accept it. A failed 410 cleanup must not
            # hide an untried phone, nor undo a prior success on another one.
            outcome.started = bool(outcome.delivered or outcome.uncertain)
            resp = getattr(e, "response", None)
            code = getattr(resp, "status_code", None)
            if code in (404, 410):
                log.info("push: pruning dead subscription %s (HTTP %s)", s.id, code)
                db.execute(delete(PushSubscription).where(*sent_subscription))
                db.commit()
            elif resp is None:
                outcome.rejected += 1
                log.warning("push: send failed for sub %s: %s", s.id, e)
            else:
                outcome.rejected += 1
                # The endpoint path and query carry the device's channel
                # token, so log only its host. WNS leaves the body empty and
                # gives its reason in a response header.
                log.warning(
                    "push: send failed for sub %s (%s): HTTP %s; body: %s; WNS reason: %s",
                    s.id,
                    urlsplit(s.endpoint).hostname,
                    code,
                    (resp.text or "")[:200],
                    resp.headers.get("X-WNS-Error-Description"),
                )
    return outcome


# ---------------------------------------------------------------------------
# Durable "already notified" ledger (push_sent) — so each actionable item is
# pushed exactly once and the notifier survives process restarts.
# ---------------------------------------------------------------------------


def sent_refs_by_kind(db: Session, user_id: int) -> dict[str, set[str]]:
    """Item refs already pushed to ``user_id``, by kind."""
    refs: dict[str, set[str]] = {}
    for kind, ref in db.execute(
        select(PushSent.kind, PushSent.ref).where(PushSent.user_id == user_id)
    ).tuples():
        refs.setdefault(kind, set()).add(ref)
    return refs


def mark_sent(db: Session, user_id: int, kind: str, refs: Iterable[str]) -> None:
    """Record ``refs`` as notified for (user, kind). Caller passes only new refs."""
    added = False
    for ref in refs:
        db.add(PushSent(user_id=user_id, kind=kind, ref=ref))
        added = True
    if added:
        db.commit()


def prune_sent(db: Session, user_id: int, kind: str, current_refs: set[str]) -> None:
    """Drop ledger rows for items no longer actionable.

    Keeps the table small and lets a genuinely-recurring item (same ref that
    disappears then returns) notify again.
    """
    rows = (
        db.execute(select(PushSent).where(PushSent.user_id == user_id, PushSent.kind == kind))
        .scalars()
        .all()
    )
    removed = False
    for row in rows:
        if row.ref not in current_refs:
            db.delete(row)
            removed = True
    if removed:
        db.commit()
