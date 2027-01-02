"""Resolve → route → send → log an outbound notification for an HR event.

The router owns the channel policy: WhatsApp-first via OpenWA; SMS immediately
when the number is not on WhatsApp; when WhatsApp is transiently down, mark the
row ``queued`` and let the retry worker re-attempt for RETRY_WINDOW_MINUTES,
then fall back to SMS as a last resort. A send that got no answer may have arrived,
so it is not repeated on either channel. Every message has an OutboundMessage that
is committed before the gateway is called, and only the sender that claims it
sends it. Messages that follow a save or a signature are saved with it
(``Outbox``) and sent in the background; a person pressing Send waits for the
outcome.
Loaders + text rendering are shared with the (retired) SMS path via sms_templates.
"""

from __future__ import annotations

import logging
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from uuid import uuid4

from sqlalchemy import and_, or_, select, update
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session

from app.config import get_settings
from app.core import form_policy, leave_lifecycle
from app.core.phone import normalize_phone
from app.db.models import Book, Document, Employee, Leave, OutboundMessage, Violation
from app.services import book_service, openwa_client, sms_client, sms_templates
from app.services import notify_format as nf

log = logging.getLogger(__name__)

_last_health: bool | None = None
_last_portal_health: bool | None = None
_warned_no_store = False

RETRY_WINDOW_MINUTES = 5
RETRY_BACKOFF_SECONDS = 30
_TERMINAL_DELIVERY = {"Delivered", "Failed", "delivered", "read", "failed"}
_DELIVERY_POLL_WINDOW_HOURS = 24
# Longer than any one send: the gateway requests and two minutes for each save
# (the fall back, then the outcome). A claim older than this was interrupted.
CLAIM_TIMEOUT = timedelta(minutes=10)

# Automatic messages leave on this thread.
_executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="notify")
# The website translates this exact text (``isOutcomeUnknown`` in smsDelivery.ts).
_OUTCOME_UNKNOWN = "Interrupted while sending; outcome unknown"
_OUTBOX = "notify_outbox"  # Session.info key: rows waiting for the caller's commit
_WRITE_TRIES = 24  # each waits SQLite's 5 s busy timeout: two minutes in all


class NotifyDisabledError(RuntimeError):
    """Neither channel is configured to send."""


class RecordNotFoundError(LookupError):
    """The event's source record does not exist."""


# ── loaders (moved verbatim from sms_service) ────────────────────────────────


def _load_leave(db: Session, rid: int) -> Leave | None:
    return db.get(Leave, rid)


def _load_violation(db: Session, rid: int) -> Violation | None:
    return db.get(Violation, rid)


@dataclass(frozen=True)
class BookEvent:
    """Adapter so book-backed events flow through the same render path as
    Leave/Violation records: exposes the fields the builders read."""

    employee: Employee
    fields: dict[str, object]
    today: date
    # Book creation time in LOCAL (Asia/Dubai) wall-clock — the Leave Permit
    # body reports this as the permit's issue time.
    created_at: datetime


def _load_book_event(db: Session, book_id: int) -> BookEvent | None:
    book = db.get(Book, book_id)
    if book is None or not book.versions or book.employee_id is None:
        return None
    employee = db.get(Employee, book.employee_id)
    if employee is None:
        return None
    version = book.versions[-1]  # relationship ordered by version_no ascending
    # Book.created_at is ALREADY local wall-clock on every book that reaches
    # here: document_service stamps it with datetime.now() (naive local), not
    # the naive-UTC the column default implies. Verified on live data — 383
    # book rows sit +4h from their Document.created_at (naive UTC), 26 at +0
    # (the book_service.create_book path, which raises none of these events).
    # Converting again here pushed every permit 4h into the future.
    # A sign-gated permit is notified when signed, so it starts at signing.
    # signed_at is naive UTC; convert to the same local wall-clock. A record
    # issued before the gate keeps its issue time even if it was signed later.
    issued = (
        version.signed_at.replace(tzinfo=UTC).astimezone().replace(tzinfo=None)
        if version.signed_at is not None and book_service.is_enrolled(book)
        else book.created_at
    )
    return BookEvent(
        employee=employee,
        # A Word revision stores no fields; its message keeps the generated form's.
        fields=next((v.fields for v in reversed(book.versions) if v.fields), {}),
        today=date.today(),
        created_at=issued,
    )


_LOADERS: dict[str, Callable[[Session, int], object]] = {
    nf.EVENT_LEAVE_REQUESTED: _load_leave,
    nf.EVENT_LEAVE_APPROVED: _load_leave,
    nf.EVENT_LEAVE_REJECTED: _load_leave,
    nf.EVENT_LEAVE_CANCELLED: _load_leave,
    nf.EVENT_SICK_LEAVE_REGISTERED: _load_leave,
    nf.EVENT_LEAVE_ENDING: _load_leave,
    nf.EVENT_DUTY_RESUMPTION: _load_leave,
    # Administrative Leave rides the Leave row it creates (start/end/days).
    nf.EVENT_ADMIN_LEAVE: _load_leave,
    nf.EVENT_VIOLATION: _load_violation,
    **{ev: _load_book_event for ev in nf.BOOK_EVENTS},
}

# Leave canonical status → the notification event for that step.
# 'Completed' is intentionally absent: duty_resumption is sent from the
# leave-return flow, not here.
_LEAVE_STATUS_EVENTS: dict[str, str] = {
    "Pending": nf.EVENT_LEAVE_REQUESTED,
    "Approved": nf.EVENT_LEAVE_APPROVED,
    "Rejected": nf.EVENT_LEAVE_REJECTED,
    "Cancelled": nf.EVENT_LEAVE_CANCELLED,
}


def _now() -> datetime:
    return datetime.now(UTC).replace(tzinfo=None)


def _log_row(db: Session, **kw: object) -> OutboundMessage:
    row = OutboundMessage(**kw)
    db.add(row)
    if (outbox := db.info.get(_OUTBOX)) is not None:
        outbox.append(row)
        return row
    db.commit()
    db.refresh(row)
    return row


def _any_channel_enabled(cfg: object) -> bool:
    return bool(getattr(cfg, "openwa_enabled", False) or getattr(cfg, "sms_enabled", False))


def _attempt_sms(message: OutboundMessage) -> dict[str, object]:
    result = sms_client.send(message.phone, message.body or "", message_id=message.idempotency_key)
    return {
        "channel": "sms",
        "status": "sent" if result.ok else "failed",
        "provider_msg_id": result.message_id,
        # Never resent by itself: a person is asked to confirm first.
        "error": _OUTCOME_UNKNOWN if result.unknown else result.error,
    }


def _send_now(
    db: Session,
    *,
    base: dict[str, object],
    channel: str,
    send: Callable[[OutboundMessage], dict[str, object]],
) -> OutboundMessage:
    """Record the message as claimed, send it while the caller waits, save the outcome.

    ``channel`` is the one ``send`` calls first.

    If the process stops in between, the retry job reports the outcome as unknown.
    When the outcome cannot be saved, a detached row says so to the caller.
    Never inside an ``Outbox``: the row has to be committed before the send.
    """
    key = str(uuid4())
    row = _log_row(
        db,
        **base,
        channel=channel,
        status="queued",
        attempts=0,
        claimed_at=_now(),
        idempotency_key=key,
    )
    message = OutboundMessage(
        phone=row.phone, body=row.body, attempts=0, error=None, idempotency_key=key
    )
    row_id = row.id
    try:
        _finish(db, row_id, message, send)
    except OperationalError:
        # It may be with the recipient: read as failed, it would be sent again. The
        # row stays claimed, and the retry job records the same outcome later.
        log.exception("outcome of message %s was not saved", row_id)
        return OutboundMessage(
            **base, id=row_id, fell_back=False, status="failed", error=_OUTCOME_UNKNOWN
        )
    return row


def _queue_whatsapp(db: Session, *, base: dict[str, object]) -> OutboundMessage:
    """Record the message first, then send it without making the caller wait.

    A message is never sent without its row: if the process stops in between, the
    retry job finds it queued, and no automatic send can repeat it unseen. In an
    ``Outbox`` the row joins the caller's own save.
    """
    row = _log_row(
        db, **base, channel="whatsapp", status="queued", attempts=0, next_retry_at=_now()
    )
    if _OUTBOX not in db.info:
        _deliver_soon(db, row.id)
    return row


class Outbox:
    """An automatic message saved together with the change it announces.

    Call ``save`` before the caller's commit and ``deliver`` after it. Neither can
    then exist without the other, and a gateway or template problem never blocks
    the change itself. With SMS alone there is no queue: ``deliver`` records the
    message and sends it.
    """

    def __init__(self, db: Session, send: Callable[[], object]) -> None:
        self._db = db
        self._send = send
        self._rows: list[OutboundMessage] | None = None

    def save(self) -> None:
        if not get_settings().openwa_enabled:
            return
        self._db.flush()  # the caller's own change; its errors stay the caller's
        self._rows = self._db.info[_OUTBOX] = []
        try:
            self._send()
        except Exception:
            log.exception("could not prepare an automatic message")
        finally:
            del self._db.info[_OUTBOX]

    def deliver(self) -> None:
        if self._rows is None:
            try:
                self._send()
            except Exception:
                self._db.rollback()
                log.exception("could not send an automatic message")
            return
        for row in self._rows:
            if row.status == "queued":
                try:
                    _deliver_soon(self._db, row.id)
                except Exception:  # the change is saved, and the retry job sends the row
                    log.exception("could not hand off message %s", row.id)


def _deliver_soon(db: Session, row_id: int) -> None:
    _executor.submit(_deliver_in_background, row_id)


def _deliver_in_background(row_id: int) -> None:
    from app.db import session as session_mod

    try:
        with session_mod.SessionLocal() as db:
            deliver_queued(db, row_id)
    except Exception:
        log.exception("background delivery failed for message %s", row_id)


def patiently[T](db: Session, write: Callable[[], T], what: str) -> T:
    """Run ``write``, waiting out a long writer. Each try already waits SQLite's
    busy timeout; a document being generated can hold the lock longer than that."""
    for attempt in range(1, _WRITE_TRIES + 1):
        try:
            return write()
        except OperationalError:
            db.rollback()
            if attempt == _WRITE_TRIES:
                raise
            log.warning("database busy; trying again to %s (%d)", what, attempt)
    raise AssertionError("unreachable")


def deliver_queued(db: Session, row_id: int) -> None:
    """Make the first attempt at one queued message, unless the retry job already has."""
    row = db.get(OutboundMessage, row_id, populate_existing=True)
    if row is None or row.status != "queued" or row.attempts or row.claimed_at is not None:
        return
    _send_claimed(db, row, _attempt_whatsapp)


def _send_claimed(
    db: Session, row: OutboundMessage, send: Callable[[OutboundMessage], dict[str, object]]
) -> str | None:
    """Claim a queued row, send it, save the outcome; return the final status.

    ``None``: another sender claimed it first. A claimed row has ``claimed_at``, so
    nothing picks it up again. When an outcome cannot be saved, the message shows
    as failed even if it arrived, and automatic sends leave it alone
    (``_may_auto_send``).
    """
    row_id, attempts = row.id, row.attempts
    message = OutboundMessage(
        phone=row.phone,
        body=row.body,
        attempts=attempts,
        error=row.error,
        idempotency_key=row.idempotency_key or str(uuid4()),
    )
    claim = db.execute(
        update(OutboundMessage)
        .where(
            OutboundMessage.id == row_id,
            OutboundMessage.status == "queued",
            OutboundMessage.claimed_at.is_(None),
            OutboundMessage.attempts == attempts,
        )
        .values(claimed_at=_now(), idempotency_key=message.idempotency_key)
    )
    db.commit()  # raises when the database is busy: not claimed, not sent
    if not claim.rowcount:  # type: ignore[attr-defined]
        return None
    return _finish(db, row_id, message, send)


def _finish(
    db: Session,
    row_id: int,
    message: OutboundMessage,
    send: Callable[[OutboundMessage], dict[str, object]],
) -> str:
    """Send a claimed message with no write open, then save what happened.

    An outcome without a status means WhatsApp gave way to SMS: that is saved
    first, so that the row names the channel in use while the phone has it.
    """

    def save(values: dict[str, object], what: str) -> None:
        def write() -> None:
            db.execute(update(OutboundMessage).where(OutboundMessage.id == row_id).values(**values))
            db.commit()

        patiently(db, write, f"save {what} of message {row_id}")

    outcome = send(message)
    if "status" not in outcome:
        save(outcome, "the fall back")
        outcome = {**outcome, **_attempt_sms(message)}
    save(outcome, "the outcome")
    db.expire_all()
    return str(outcome["status"])


def _attempt_whatsapp(message: OutboundMessage) -> dict[str, object]:
    """One gateway attempt; returns the row values that record what happened.

    Without a status, SMS is still to be sent (``_finish``).
    """
    first = message.attempts == 0
    text = message.body or ""
    if not first or openwa_client.is_registered(message.phone) is not False:
        result = openwa_client.send(message.phone, text)
        tried = {"channel": "whatsapp", "attempts": message.attempts + 1}
        if result.ok:
            return {
                **tried,
                "status": "sent",
                "provider_msg_id": result.message_id,
                "error": None,
            }
        if result.unknown:
            # Never resent by itself, and no SMS: a person is asked to confirm first.
            return {**tried, "status": "failed", "error": _OUTCOME_UNKNOWN}
        if not result.not_registered:
            return {
                **tried,
                "status": "queued",
                "claimed_at": None,  # waiting again
                "next_retry_at": _now() + timedelta(seconds=RETRY_BACKOFF_SECONDS),
                "error": result.error,
            }
        message.attempts += 1
    # A retry with SMS off keeps the error that explains why it was retried.
    return _sms_outcome(
        message, "not_on_whatsapp", disabled="SMS not enabled" if first else message.error
    )


def _sms_outcome(
    message: OutboundMessage, reason: str, *, disabled: str | None
) -> dict[str, object]:
    """Last resort for a WhatsApp message: SMS, or a recorded failure when it is off."""
    fallback = {"fell_back": True, "fallback_reason": reason, "attempts": message.attempts}
    if not get_settings().sms_enabled:
        channel = "whatsapp" if message.attempts > 1 or reason != "not_on_whatsapp" else "sms"
        return {**fallback, "channel": channel, "status": "failed", "error": disabled}
    return {**fallback, "channel": "sms"}


def _resolve(db: Session, event_type: str, record_id: int) -> tuple[Employee, str, str | None, str]:
    """Load the record, derive employee/lang/phone/text. Raises RecordNotFoundError."""
    loader = _LOADERS.get(event_type)
    if loader is None:
        raise RecordNotFoundError(f"unknown event_type {event_type!r}")
    record = loader(db, record_id)
    if record is None:
        raise RecordNotFoundError(f"{event_type} record {record_id} not found")
    employee: Employee | None = getattr(record, "employee", None)
    if employee is None:
        raise RecordNotFoundError(f"{event_type} {record_id} has no employee")
    lang = "ar" if (employee.msg_language or "ar") == "ar" else "en"
    phone = normalize_phone(employee.contact, default_cc=get_settings().sms_country_code)
    text: str = sms_templates.render_text(event_type, lang, record, employee, db=db)
    return employee, lang, phone, text


def _route(
    db: Session,
    *,
    base: dict[str, object],
    cfg: object,
    wait: bool = True,
) -> OutboundMessage:
    """Phone-check + channel decision shared by send_for_event and send_direct.

    ``wait=False`` is for messages that follow a save or a signature: the person
    who saved is not asked to wait for the WhatsApp gateway.
    """
    if not base.get("phone"):
        return _log_row(
            db,
            **base,
            channel=None,
            status="failed",
            error="No valid phone number for this employee",
        )
    if getattr(cfg, "openwa_enabled", False):
        if wait:
            return _send_now(db, base=base, channel="whatsapp", send=_attempt_whatsapp)
        return _queue_whatsapp(db, base=base)
    return _send_now(db, base=base, channel="sms", send=_attempt_sms)


def send_for_event(
    db: Session,
    event_type: str,
    record_id: int,
    *,
    sent_by: int | None,
    wait: bool = True,
) -> OutboundMessage:
    cfg = get_settings()
    if not _any_channel_enabled(cfg):
        raise NotifyDisabledError("No notification channel is enabled")
    employee, lang, phone, text = _resolve(db, event_type, record_id)
    base: dict[str, object] = dict(
        employee_id=employee.id,
        event_type=event_type,
        event_ref=f"{event_type}:{record_id}",
        language=lang,
        phone=phone or "",
        body=text,
        sent_by=sent_by,
    )
    return _route(db, base=base, cfg=cfg, wait=wait)


def send_direct(
    db: Session,
    *,
    employee: Employee,
    body: str,
    language: str,
    event_type: str,
    event_ref: str,
    sent_by: int | None,
    wait: bool = True,
) -> OutboundMessage:
    """Send arbitrary bilingual text to one employee through the router.

    Used by broadcasts/digests where the recipient is not the subject of an HR
    record and the text is pre-rendered. Same WhatsApp-first / SMS policy.
    """
    cfg = get_settings()
    if not _any_channel_enabled(cfg):
        raise NotifyDisabledError("No notification channel is enabled")
    phone = normalize_phone(employee.contact, default_cc=cfg.sms_country_code)
    base: dict[str, object] = dict(
        employee_id=employee.id,
        event_type=event_type,
        event_ref=event_ref,
        language=language,
        phone=phone or "",
        body=body,
        sent_by=sent_by,
    )
    return _route(db, base=base, cfg=cfg, wait=wait)


def send_direct_file(
    db: Session,
    *,
    employee: Employee,
    phone: str,
    filename: str,
    data: bytes,
    caption: str,
    language: str,
    sent_by: int | None,
) -> OutboundMessage:
    """WhatsApp a file to one employee, recorded like any other message.

    WhatsApp only, as SMS cannot carry a file. Never retried: the file is not kept.
    """

    def send(message: OutboundMessage) -> dict[str, object]:
        result = openwa_client.send_file(
            openwa_client._chat_id(message.phone),
            data=data,
            filename=filename,
            caption=message.body or "",
        )
        return {
            "channel": "whatsapp",
            "attempts": 1,
            "status": "sent" if result.ok else "failed",
            "provider_msg_id": result.message_id,
            "error": _OUTCOME_UNKNOWN if result.unknown else result.error,
        }

    base: dict[str, object] = dict(
        employee_id=employee.id,
        event_type="announcement_direct",
        event_ref=f"announcement_direct:{employee.id}",
        language=language,
        phone=phone,
        body=caption,
        sent_by=sent_by,
    )
    return _send_now(db, base=base, channel="whatsapp", send=send)


def leave_status_event(leave: Leave) -> str | None:
    """The event matching a leave's current canonical status, or ``None``."""
    event = _LEAVE_STATUS_EVENTS.get(leave_lifecycle.canonical_status(leave.status))
    # Sick leave is recorded, not requested — the dedicated wording replaces
    # the generic approval message (spec 2026-07-15, decision 3).
    if (
        event == nf.EVENT_LEAVE_APPROVED
        and leave_lifecycle.classify_group(leave.leave_type) == "sick"
    ):
        return nf.EVENT_SICK_LEAVE_REGISTERED
    # Administrative Leave uses its dedicated issued wording after approval,
    # including generated records settled by the manager's signing chain.
    if (
        event == nf.EVENT_LEAVE_APPROVED
        and nf.type_label(leave.leave_type, "en") == "Administrative Leave"
    ):
        return nf.EVENT_ADMIN_LEAVE
    return event


def _autosend_enabled(db: Session) -> bool:
    from app.services import settings_service

    cfg = get_settings()
    return _any_channel_enabled(cfg) and bool(
        settings_service.get_settings(db).sms_autosend_enabled
    )


def skip_reason(db: Session, event: str, choice: nf.NotifyChoice) -> str | None:
    """Why an automatic ``event`` send is suppressed, or ``None`` to send.

    An explicit True/False wins; None follows the event default. "silent" is the
    caller's to handle (it writes no row).
    """
    if choice is True:
        return None
    if choice is False:
        return nf.SKIP_USER_OFF
    return None if sms_templates.default_send_enabled(db, event) else nf.SKIP_DEFAULT_OFF


def _log_skip(
    db: Session,
    *,
    employee: Employee,
    event_type: str,
    event_ref: str,
    reason: str,
    sent_by: int | None,
) -> OutboundMessage:
    """Log one terminal ``skipped`` row in place of an automatic send."""
    phone = normalize_phone(employee.contact, default_cc=get_settings().sms_country_code)
    return _log_row(
        db,
        employee_id=employee.id,
        event_type=event_type,
        event_ref=event_ref,
        language="ar" if (employee.msg_language or "ar") == "ar" else "en",
        phone=phone or "",
        channel=None,
        status="skipped",
        skip_reason=reason,
        body=None,
        sent_by=sent_by,
    )


def _auto_send_event(
    db: Session,
    event_type: str,
    record_id: int,
    *,
    choice: nf.NotifyChoice,
    sent_by: int | None,
) -> OutboundMessage | None:
    """Send ``event_type`` for a record, or log why the choice/default suppressed it."""
    if choice == "silent":
        return None
    reason = skip_reason(db, event_type, choice)
    if reason is None:
        return send_for_event(db, event_type, record_id, sent_by=sent_by, wait=False)
    loader = _LOADERS.get(event_type)
    record = loader(db, record_id) if loader is not None else None
    employee: Employee | None = getattr(record, "employee", None)
    if employee is None:
        return None
    return _log_skip(
        db,
        employee=employee,
        event_type=event_type,
        event_ref=f"{event_type}:{record_id}",
        reason=reason,
        sent_by=sent_by,
    )


def auto_send_leave_status(
    db: Session,
    leave_id: int,
    *,
    sent_by: int | None = None,
    choice: nf.NotifyChoice = None,
) -> OutboundMessage | None:
    """Best-effort notification for a leave's current status (request/approved/rejected/
    cancelled). No-ops unless a channel + auto-send are enabled and the status maps to
    an event; a choice or event default that suppresses it logs a skipped row.
    Called on generation and on every status change."""
    if not _autosend_enabled(db):
        return None
    leave = db.get(Leave, leave_id)
    if leave is None or leave.employee_id is None:
        return None
    event = leave_status_event(leave)
    if event is None:
        return None
    return _auto_send_event(db, event, leave_id, choice=choice, sent_by=sent_by)


def template_event(template_id: str, leave: Leave | None = None) -> str | None:
    """Pure generated-form route, with the leave's send-time status when needed."""
    route = nf.SPECIAL_TEMPLATE_ROUTES.get(template_id)
    if route == "leave_status":
        return leave_status_event(leave) if leave is not None else None
    if route == "duty_resumption":
        return nf.EVENT_DUTY_RESUMPTION
    if route == "violation":
        return nf.EVENT_VIOLATION
    return nf.TEMPLATE_EVENTS.get(template_id)


def send_timing(template_id: str) -> str:
    """Approval-chain forms notify at approval; other forms notify on save."""
    return "on_approval" if form_policy.signing_path_of(template_id) == "chain" else "on_save"


def book_event(db: Session, book: Book) -> tuple[str, int] | None:
    """The (event, record id) a book's automatic notification sends now, or ``None``.

    Leave/violation forms carry their record on the generated Document (a book id
    is the wrong key for their loaders): route those by the newest version whose
    document links one (a Word revision may not), and for leave pick the event
    from its status (a freshly generated leave is a *request*).
    """
    if not book.versions or book.employee_id is None:
        return None
    tpl = book.versions[-1].template_id or ""
    route = nf.SPECIAL_TEMPLATE_ROUTES.get(tpl)
    if route is not None:
        for version in reversed(book.versions):
            doc = db.get(Document, version.document_id) if version.document_id else None
            if doc is None:
                continue
            if route == "violation":
                if doc.violation_id is not None:
                    return nf.EVENT_VIOLATION, doc.violation_id
            elif doc.leave_id is not None:
                leave = db.get(Leave, doc.leave_id)
                if leave is None or leave.employee_id is None or leave.deleted_at is not None:
                    return None
                event = template_event(tpl, leave)
                return (event, leave.id) if event is not None else None
    # Special routes found no linked record: a book id is the wrong key for them.
    event = nf.TEMPLATE_EVENTS.get(tpl)
    return (event, book.id) if event is not None else None


def _may_auto_send(db: Session, event_type: str, record_id: int) -> bool:
    """Whether an automatic send is due: nothing went out yet, or it surely failed.

    An interrupted send may have arrived, so only a person repeats it, even after
    a later attempt failed. A skipped row is terminal like a sent one.
    """
    last = last_status(db, event_type, record_id)
    if last is None:
        return True
    if last.status != "failed":
        return False
    interrupted = select(OutboundMessage.id).where(
        OutboundMessage.event_ref == f"{event_type}:{record_id}",
        OutboundMessage.status == "failed",
        OutboundMessage.error == _OUTCOME_UNKNOWN,
    )
    return db.scalar(interrupted.limit(1)) is None


def approval_notification_eligible(
    db: Session,
    book: Book,
    *,
    template_id: str | None,
    target: tuple[str, int | None] | None,
    gated: bool,
    status_changed: bool,
) -> bool:
    """Shared send policy for committed approvals and prospective revisions.

    A missing record id means generation will insert a new record, with no
    previous send to deduplicate. The caller owns the approval-state guards.
    """
    from app.services import document_service

    # No signing snapshot (or a system suppression) means no notification at all;
    # an operator's or default's "off" still reaches the sender as a skipped row.
    if (
        document_service.inherited_notify_employee(book) == "silent"
        or (gated and not status_changed)
        or target is None
    ):
        return False
    event, record_id = target
    # Annual Leave approval acknowledges the request, not its later verdict.
    if template_id == "Leave Application Form" and not gated and event != nf.EVENT_LEAVE_REQUESTED:
        return False
    return record_id is None or _may_auto_send(db, event, record_id)


def auto_send_for_book(
    db: Session,
    book_id: int,
    *,
    sent_by: int | None = None,
    choice: nf.NotifyChoice = None,
) -> OutboundMessage | None:
    """Best-effort automatic notification for a generated or approved service form.

    No-ops unless a channel and auto-send are enabled, the book maps to an event
    (``book_event``), and the book has an employee. An approval-chain form must
    first reach approved: generating or returning one sends nothing. ``choice`` is
    the record's notify switch (None: event default); a suppressed send logs a
    skipped row. A record already sent or skipped (a re-save that reuses it) is
    final; only an attempt known to have failed is retried.
    """
    if not _autosend_enabled(db):
        return None
    book = db.get(Book, book_id)
    if book is None or not book.versions:
        return None
    if (
        send_timing(book.versions[-1].template_id or "") == "on_approval"
        and book.approval_state != "approved"
    ):
        return None
    target = book_event(db, book)
    if target is None:
        return None
    if not _may_auto_send(db, target[0], target[1]):
        return None
    return _auto_send_event(db, target[0], target[1], choice=choice, sent_by=sent_by)


def auto_send_leave_amended(
    db: Session, leave_id: int, *, old_days: int, reason: str, sent_by: int | None = None
) -> OutboundMessage | None:
    """Best-effort 'your leave was amended' notification.

    Pre-rendered via sms_templates.render_leave_amended because the old
    duration is gone from the record after the update. Same gating as the
    other auto-sends; an event default of off logs a skipped row instead.
    """
    if not _autosend_enabled(db):
        return None
    leave = db.get(Leave, leave_id)
    if leave is None or leave.employee_id is None:
        return None
    employee = leave.employee
    event_ref = f"leave_amended:{leave_id}"
    if not sms_templates.default_send_enabled(db, nf.EVENT_LEAVE_AMENDED):
        return _log_skip(
            db,
            employee=employee,
            event_type=nf.EVENT_LEAVE_AMENDED,
            event_ref=event_ref,
            reason=nf.SKIP_DEFAULT_OFF,
            sent_by=sent_by,
        )
    lang = "ar" if (employee.msg_language or "ar") == "ar" else "en"
    body = sms_templates.render_leave_amended(
        leave, employee, lang, old_days=old_days, reason=reason, db=db
    )
    return send_direct(
        db,
        employee=employee,
        body=body,
        language=lang,
        event_type="leave_amended",
        event_ref=event_ref,
        sent_by=sent_by,
        wait=False,
    )


def send_ending_reminders(db: Session, *, today: date | None = None) -> int:
    """One-time reminder 2 days before an Approved Annual Leave ends.

    Selection: end_date in [today, today+2] (catch-up window), not soft-deleted,
    no return recorded, Annual + Approved (bilingual/legacy labels handled by
    leave_lifecycle).  Dedup rides on outbound_messages.event_ref — restart-safe,
    one per leave.  A missed 09:00 run (deploy/restart) is recovered on the next
    run; dedup suppresses duplicates unless the previous attempt hard-failed
    (status="failed"), in which case the reminder is retried. With the event
    default off, a candidate gets one terminal skipped row instead.
    """
    if not _autosend_enabled(db):
        return 0
    today = today or date.today()
    target_end = today + timedelta(days=2)
    rows = list(
        db.scalars(
            select(Leave).where(
                Leave.end_date >= today,
                Leave.end_date <= target_end,
                Leave.deleted_at.is_(None),
                Leave.return_date.is_(None),
            )
        )
    )
    sent = 0
    for leave in rows:
        if not leave_lifecycle.is_annual(leave.leave_type):
            continue
        if leave_lifecycle.canonical_status(leave.status) != "Approved":
            continue
        if not _may_auto_send(db, nf.EVENT_LEAVE_ENDING, leave.id):
            continue
        try:
            if skip_reason(db, nf.EVENT_LEAVE_ENDING, None) is None:
                # Never sent without a record, or tomorrow's run would repeat it.
                send_for_event(db, nf.EVENT_LEAVE_ENDING, leave.id, sent_by=None, wait=False)
                sent += 1
            else:
                _auto_send_event(db, nf.EVENT_LEAVE_ENDING, leave.id, choice=None, sent_by=None)
        except Exception:
            db.rollback()  # or every later reminder fails on the same session
            log.exception("leave-ending reminder failed for leave %s", leave.id)
    return sent


def retry_queued(db: Session, *, now: datetime | None = None) -> int:
    """Re-attempt WhatsApp for queued rows; fall to SMS once the window expires."""
    now = now or _now()
    # A claim this old is not being sent any more. The old code claimed by taking
    # the channel away and saved no time; which one it used is not known.
    abandoned = db.scalars(
        select(OutboundMessage).where(
            OutboundMessage.status == "queued",
            or_(
                OutboundMessage.claimed_at <= now - CLAIM_TIMEOUT,
                and_(OutboundMessage.claimed_at.is_(None), OutboundMessage.channel.is_(None)),
            ),
        )
    ).all()
    for row in abandoned:
        row.status, row.error = "failed", _OUTCOME_UNKNOWN
    if abandoned:
        db.commit()
    window_start = now - timedelta(minutes=RETRY_WINDOW_MINUTES)
    rows = list(
        db.scalars(
            select(OutboundMessage).where(
                OutboundMessage.status == "queued",
                OutboundMessage.claimed_at.is_(None),
                OutboundMessage.channel == "whatsapp",
                or_(
                    OutboundMessage.next_retry_at.is_(None),
                    OutboundMessage.next_retry_at <= now,
                    # Window-expired rows must be finalized regardless of next_retry_at
                    OutboundMessage.created_at <= window_start,
                ),
            )
        )
    )
    finalized = len(abandoned)
    for row_id, attempts in [(row.id, row.attempts) for row in rows]:
        row = db.get_one(OutboundMessage, row_id, populate_existing=True)
        if row.attempts != attempts:
            continue  # another sender tried it since the query
        # A message never attempted (the server stopped first) still gets its try.
        expired = row.attempts > 0 and row.created_at <= window_start
        status = _send_claimed(db, row, _give_up_on_whatsapp if expired else _attempt_whatsapp)
        finalized += status not in (None, "queued")
    return finalized


def _give_up_on_whatsapp(message: OutboundMessage) -> dict[str, object]:
    return _sms_outcome(
        message, "whatsapp_unrecoverable", disabled="WhatsApp unrecoverable; SMS not enabled"
    )


def poll_deliveries(db: Session, *, now: datetime | None = None) -> int:
    """Channel-aware delivery poll for accepted, non-terminal, recent rows."""
    global _warned_no_store
    now = now or _now()
    cutoff = now - timedelta(hours=_DELIVERY_POLL_WINDOW_HOURS)
    rows = list(
        db.scalars(
            select(OutboundMessage).where(
                OutboundMessage.provider_msg_id.is_not(None),
                OutboundMessage.status == "sent",
                OutboundMessage.created_at >= cutoff,
                or_(
                    OutboundMessage.delivery_state.is_(None),
                    OutboundMessage.delivery_state.not_in(_TERMINAL_DELIVERY),
                ),
            )
        )
    )
    finalized = 0
    no_store = False
    for row in rows:
        assert row.provider_msg_id is not None  # query ensures provider_msg_id IS NOT NULL
        if no_store and row.channel != "sms":
            continue  # the gateway would refuse each one, at about two seconds a request
        if row.channel == "sms":
            res = sms_client.get_delivery(row.provider_msg_id)
            state: str | None = res.state
        else:
            res_wa = openwa_client.get_ack(row.provider_msg_id, openwa_client._chat_id(row.phone))
            state = res_wa.state
            res = res_wa  # type: ignore[assignment]
            no_store = res_wa.no_store
            if no_store and not _warned_no_store:
                log.warning(
                    "openwa: WhatsApp delivery status is unavailable: "
                    "the gateway session runs without its message store"
                )
                _warned_no_store = True
        row.delivery_checked_at = now
        if not res.ok:
            continue
        row.delivery_state = state
        if state in _TERMINAL_DELIVERY:
            finalized += 1
    db.commit()
    return finalized


def refresh_delivery(db: Session, msg_id: int) -> OutboundMessage | None:
    """On-demand delivery re-check for one message (the manual 're-check now')."""
    row = db.get(OutboundMessage, msg_id)
    if row is None:
        return None
    if not row.provider_msg_id:
        return row  # nothing to poll (never accepted by the gateway)
    if row.channel == "sms":
        res_sms = sms_client.get_delivery(row.provider_msg_id)
        row.delivery_checked_at = _now()
        if res_sms.ok:
            row.delivery_state = res_sms.state
    else:
        res_wa = openwa_client.get_ack(row.provider_msg_id, openwa_client._chat_id(row.phone))
        row.delivery_checked_at = _now()
        if res_wa.ok:
            row.delivery_state = res_wa.state
    db.commit()
    db.refresh(row)
    return row


def last_status(db: Session, event_type: str, record_id: int) -> OutboundMessage | None:
    return db.scalar(
        select(OutboundMessage)
        .where(OutboundMessage.event_ref == f"{event_type}:{record_id}")
        .order_by(OutboundMessage.id.desc())
        .limit(1)
    )


def is_outcome_unknown(message: OutboundMessage) -> bool:
    """Failed, but it may have arrived: only a person may repeat it."""
    return message.status == "failed" and message.error == _OUTCOME_UNKNOWN


def record_health(ok: bool) -> None:
    """Record the OpenWA session health. Logs a warning on a True→False transition."""
    global _last_health
    if _last_health is True and not ok:
        log.warning("openwa: WhatsApp session went DOWN — messages will fall back to SMS")
    _last_health = ok


def record_portal_health(ok: bool) -> None:
    """Record the health of the employee page's own number. Its codes have no other way out,
    so a number that is already down at the first look is reported too."""
    global _last_portal_health
    if not ok and _last_portal_health is not False:
        log.warning("openwa: the employee page's number is DOWN — sign-in codes are not sent")
    _last_portal_health = ok
