"""Post each approved Inmate Conduct Violations record to one WhatsApp group.

The target group is a single organization-global ``AppSetting``; unset means
the feature is off. Every approval site calls :func:`queue_send` before its
own commit, which saves a ``queued`` group send together with the approval. It
is sent after that commit, on a background thread, so a WhatsApp failure can
never fail or roll back the approval. :func:`retry_due` sends what is still
queued: a post the gateway certainly did not take is tried again, within
``_MAX_ATTEMPTS`` and ``_RETRY_WINDOW``; one it may have taken never is.
"""

from __future__ import annotations

import json
import logging
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta
from typing import TYPE_CHECKING

from sqlalchemy import ColumnElement, Select, event, func, or_, select, update
from sqlalchemy.orm import Session

from app.config import get_settings
from app.db.models import (
    AppSetting,
    AuditLog,
    Book,
    BookVersion,
    GroupAnnouncement,
    GroupAnnouncementSend,
)
from app.services import notify_format as nf

if TYPE_CHECKING:
    from app.services.openwa_client import SendResult

log = logging.getLogger(__name__)

TEMPLATE_ID = "Inmate Conduct Violations"
SETTING_KEY = "settings.inmate_violation_whatsapp_group"
# Audited when a post is sent. Before 0153 it was written ahead of the only
# attempt, so a version that has it is never queued again.
SENT_ACTION = "inmate_violation.whatsapp_sent"
KEY_PREFIX = "inmate_violation:"  # + version id: one post per approved version
_PENDING = "inmate_violation_whatsapp_pending"
_MAX_ATTEMPTS = 4  # with the steps below, the last comes 70 minutes after the first
_RETRY_WINDOW = timedelta(minutes=90)  # an older post is no longer news
_RETRY_STEP = timedelta(minutes=10)  # doubles after every failed attempt

_executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="icv-whatsapp")


def get_group(db: Session) -> tuple[str, str] | None:
    """The configured ``(group_id, group_name)``, or None when the feature is off."""
    row = db.get(AppSetting, SETTING_KEY, populate_existing=True)
    value = json.loads(row.value) if row is not None else None
    if not isinstance(value, dict) or not value.get("id"):
        return None
    return str(value["id"]), str(value.get("name") or value["id"])


def set_group(db: Session, group: tuple[str, str] | None, *, actor: str | None) -> None:
    """Store (or clear, with None) the target group and audit the change."""
    row = db.get(AppSetting, SETTING_KEY)
    if group is None:
        if row is not None:
            db.delete(row)
    else:
        encoded = json.dumps({"id": group[0], "name": group[1]}, ensure_ascii=False)
        if row is None:
            db.add(AppSetting(key=SETTING_KEY, value=encoded))
        else:
            row.value = encoded
    db.add(
        AuditLog(
            actor=actor,
            action="inmate_violation.whatsapp_group_set",
            entity_type="app_setting",
            entity_id=SETTING_KEY,
            payload=json.dumps({"group_id": group[0] if group else None}),
        )
    )
    db.commit()


def queue_send(db: Session, version: BookVersion) -> None:
    """Queue the group post for *version* in the caller's own transaction.

    No-op unless the version is an approved Inmate Conduct Violations record,
    OpenWA is enabled, a group is configured and the version was never queued,
    or its post ended with certainly nothing delivered.
    """
    if version.template_id != TEMPLATE_ID or version.status != "approved":
        return
    book = db.get(Book, version.book_id)
    if book is None or book.confidentiality != "general":
        return
    group = get_group(db)
    if not get_settings().openwa_enabled or group is None:
        return
    if version.id is None:
        db.flush()
    key = f"{KEY_PREFIX}{version.id}"
    queued = select(GroupAnnouncement.id).where(GroupAnnouncement.idempotency_key == key)
    announcement_id = db.scalar(queued)
    if announcement_id is not None:
        if not _revive(db, announcement_id):
            return
    else:
        posted_before = select(AuditLog.id).where(
            AuditLog.action == SENT_ACTION,
            AuditLog.entity_type == "book_version",
            AuditLog.entity_id == str(version.id),
        )
        if db.scalar(posted_before.limit(1)) is not None:
            return

        from app.services import announce_service

        announce_service.queue_group_sends(
            db,
            groups=[group],
            body=None,  # the caption and the PDF are built at each attempt
            attachment_kind="book",
            attachment_name=None,
            book_id=book.id,
            sent_by=None,
            idempotency_key=key,
        )
    db.info.setdefault(_PENDING, set()).add(version.id)


def _revive(db: Session, announcement_id: int) -> bool:
    """Queue again a post that ended with certainly nothing delivered.

    A post keeps ``claimed_at`` once the gateway may have taken it. A failed one
    without it was never attempted, or every attempt was refused.
    """
    revived = db.execute(
        update(GroupAnnouncementSend)
        .where(
            GroupAnnouncementSend.announcement_id == announcement_id,
            GroupAnnouncementSend.status == "failed",
            GroupAnnouncementSend.claimed_at.is_(None),
        )
        .values(status="queued", attempts=0, next_retry_at=None, error=None)
    )
    if not revived.rowcount:  # type: ignore[attr-defined]
        return False
    from app.services import notify_dispatch

    db.execute(  # the retry window runs from here again
        update(GroupAnnouncement)
        .where(GroupAnnouncement.id == announcement_id)
        .values(created_at=notify_dispatch._now())
    )
    return True


@event.listens_for(Session, "after_commit")
def _after_commit(session: Session) -> None:
    for version_id in session.info.pop(_PENDING, ()):
        _executor.submit(deliver, version_id)


@event.listens_for(Session, "after_rollback")
def _after_rollback(session: Session) -> None:
    session.info.pop(_PENDING, None)


def _unclaimed() -> Select[int]:
    return (
        select(GroupAnnouncementSend.id)
        .join(GroupAnnouncement, GroupAnnouncement.id == GroupAnnouncementSend.announcement_id)
        .where(
            GroupAnnouncementSend.status == "queued",
            GroupAnnouncementSend.claimed_at.is_(None),
        )
    )


def deliver(version_id: int) -> None:
    """Make the first attempt at a post, unless the retry job already has."""
    from app.db import session as session_mod
    from app.services import notify_dispatch

    try:
        with session_mod.SessionLocal() as db:
            row_id = db.scalar(
                _unclaimed().where(
                    GroupAnnouncement.idempotency_key == f"{KEY_PREFIX}{version_id}",
                    func.coalesce(GroupAnnouncementSend.attempts, 0) == 0,
                )
            )
            if row_id is not None:
                _attempt(db, row_id, now=notify_dispatch._now())
    except Exception:
        log.exception("inmate violation WhatsApp send failed for version %s", version_id)


def retry_due(db: Session, *, now: datetime | None = None) -> int:
    """Attempt the queued posts that are due; return how many are finished."""
    from app.services import notify_dispatch

    started = now or notify_dispatch._now()
    due = db.scalars(
        _unclaimed().where(
            GroupAnnouncement.idempotency_key.startswith(KEY_PREFIX),
            or_(
                GroupAnnouncementSend.next_retry_at.is_(None),
                GroupAnnouncementSend.next_retry_at <= started,
            ),
        )
    ).all()
    finished = 0
    for row_id in due:
        try:
            # Each claim is timed when it is made: an earlier post can take minutes.
            finished += _attempt(db, row_id, now=now or notify_dispatch._now())
        except Exception:
            db.rollback()  # or every later post fails on the same session
            log.exception("inmate violation WhatsApp retry failed for send %s", row_id)
    return finished


def _attempt(db: Session, row_id: int, *, now: datetime) -> bool:
    """Claim one queued post, check it may still go out, and send it.

    True when this call finished the row.
    """
    from app.services import announce_service, notify_dispatch, openwa_client

    row = db.get(GroupAnnouncementSend, row_id, populate_existing=True)
    if row is None or row.status != "queued" or row.claimed_at is not None:
        return False
    parent = db.get_one(GroupAnnouncement, row.announcement_id, populate_existing=True)
    assert parent.idempotency_key is not None  # only automatic posts are attempted
    version_id = int(parent.idempotency_key.removeprefix(KEY_PREFIX))
    announcement_id, attempts = parent.id, row.attempts or 0
    deadline = parent.created_at + _RETRY_WINDOW

    def look() -> tuple[str | None, tuple[str, str] | None, BookVersion | None, Book | None]:
        version = db.get(BookVersion, version_id, populate_existing=True)
        book = None if version is None else db.get(Book, version.book_id, populate_existing=True)
        group = get_group(db)
        reason = _no_longer_due(group, version, book)
        if reason is None and now > deadline:
            reason = "Gave up: too long since the approval"
        return reason, group, version, book

    reason, group, version, book = look()
    if reason is not None:
        if not _update_unclaimed(db, row_id, attempts, status="failed", error=reason):
            db.rollback()
            return False
        # That write holds the database: an approval saved since the first look
        # shows now, and a later one finds the post ended and queues it again.
        if look()[0] is None:
            db.rollback()
            return False
        db.commit()
        log.warning("inmate violation WhatsApp post for version %s ended: %s", version_id, reason)
        return True
    assert group is not None and version is not None and book is not None

    book_id = book.id  # nothing of the record is read once the post may be out
    text = caption(book, version)
    prepared = (group, text, version.signed_pdf_path, version.signed_at)
    attachment, pdf_error = None, ""
    try:
        filename, data = announce_service.resolve_version_pdf(db, book, version)
        attachment = announce_service.Attachment(filename=filename, data=data)
    except Exception as exc:
        db.rollback()
        pdf_error = f"PDF not ready: {exc}"

    db.execute(
        update(GroupAnnouncement)
        .where(GroupAnnouncement.id == announcement_id)
        .values(body=text, attachment_name=attachment.filename if attachment else None)
    )
    # Building the PDF takes time. That write holds the database, so what shows now
    # stays true until the claim: a record made secret, voided or scanned again
    # since the first look is not posted. The row stays queued for the next run.
    reason, group_now, version, book = look()
    if (
        reason is not None
        or version is None
        or book is None
        or (group_now, caption(book, version), version.signed_pdf_path, version.signed_at)
        != prepared
    ):
        db.rollback()
        return False
    if not _claim(
        db,
        row_id,
        attempts,
        now=now,
        attempts=attempts + 1,
        group_id=group[0],
        group_name=group[1],
    ):
        return False

    result = (
        openwa_client.SendResult(ok=False, error=pdf_error, not_taken=True)
        if attachment is None
        else announce_service.deliver_to_group(
            group[0], text=text, attachment=attachment, mentions=None
        )
    )
    outcome = _outcome(result, attempts=attempts + 1, now=now, deadline=deadline)

    def save() -> None:
        db.execute(
            update(GroupAnnouncementSend)
            .where(GroupAnnouncementSend.id == row_id)
            .values(**outcome)
        )
        if result.ok:
            db.add(
                AuditLog(
                    actor=None,
                    action=SENT_ACTION,
                    entity_type="book_version",
                    entity_id=str(version_id),
                    payload=json.dumps({"book_id": book_id, "group_id": group[0]}),
                )
            )
        db.commit()

    notify_dispatch.patiently(db, save, f"save the outcome of group send {row_id}")
    if not result.ok:
        log.warning(
            "inmate violation WhatsApp send to %s %s for version %s: %s",
            group[0],
            "will be retried" if outcome["status"] == "queued" else "failed",
            version_id,
            result.error,
        )
    return outcome["status"] != "queued"


def _claim(db: Session, row_id: int, seen: int, /, *, now: datetime, **values: object) -> bool:
    """Claim a due post: :func:`_update_unclaimed`, committed."""
    due = or_(
        GroupAnnouncementSend.next_retry_at.is_(None),
        GroupAnnouncementSend.next_retry_at <= now,
    )
    claimed = _update_unclaimed(db, row_id, seen, due, claimed_at=now, **values)
    db.commit()
    return claimed


def _update_unclaimed(
    db: Session,
    row_id: int,
    seen: int,
    /,
    *conditions: ColumnElement[bool],
    **values: object,
) -> bool:
    """Update a row still queued, unclaimed and tried ``seen`` times."""
    claim = db.execute(
        update(GroupAnnouncementSend)
        .where(
            GroupAnnouncementSend.id == row_id,
            GroupAnnouncementSend.status == "queued",
            GroupAnnouncementSend.claimed_at.is_(None),
            func.coalesce(GroupAnnouncementSend.attempts, 0) == seen,
            *conditions,
        )
        .values(**values)
    )
    return bool(claim.rowcount)  # type: ignore[attr-defined]


def _no_longer_due(
    group: tuple[str, str] | None, version: BookVersion | None, book: Book | None
) -> str | None:
    """Why the post must not go out, or None."""
    if not get_settings().openwa_enabled:
        return "WhatsApp is turned off"
    if group is None:
        return "No WhatsApp group is configured"
    if (
        version is None
        or book is None
        or version.status != "approved"
        or version.template_id != TEMPLATE_ID
        or book.voided_at is not None
        or book.deleted_at is not None
    ):
        return "The record is no longer approved"
    if book.confidentiality != "general":
        return "The record is no longer general"
    return None


def _outcome(
    result: SendResult, *, attempts: int, now: datetime, deadline: datetime
) -> dict[str, object]:
    """The row values that record one attempt."""
    if result.ok:
        return {"status": "sent", "provider_msg_id": result.message_id, "error": None}
    if not result.not_taken:
        return {"status": "failed", "error": result.error}
    # Certainly not taken. ``_revive`` relies on the claim being cleared.
    released: dict[str, object] = {"claimed_at": None}
    retry_at = now + _RETRY_STEP * 2 ** (attempts - 1)
    if attempts >= _MAX_ATTEMPTS or retry_at > deadline:
        error = f"Gave up after {attempts} attempts: {result.error}"
        return {**released, "status": "failed", "error": error}
    return {
        **released,
        "status": "queued",
        "next_retry_at": retry_at,
        "error": result.error,
    }


def _isolate(value: str) -> str:
    """Keep a Latin/mixed fragment from reordering the Arabic line around it."""
    return f"\u2068{value}\u2069"


_MAX_NAMES = 5


def caption(book: Book, version: BookVersion) -> str:
    """Short Arabic caption: reference, inmate names, report date (dd/mm/yyyy)."""
    fields = version.fields if isinstance(version.fields, dict) else {}
    inmates = fields.get("inmates")
    names = [
        str(item.get("name") or "").strip()
        for item in (inmates if isinstance(inmates, list) else [])
        if isinstance(item, dict)
    ]
    names = [name for name in names if name]
    lines = ["مخالفة مسلكية معتمدة", f"المرجع: {_isolate(book.ref_number)}"]
    if names:
        # The PDF carries the full roster; keep the caption well under WhatsApp's limit.
        listed = "، ".join(_isolate(name) for name in names[:_MAX_NAMES])
        if len(names) > _MAX_NAMES:
            listed += f" وآخرون ({_isolate(str(len(names) - _MAX_NAMES))})"
        lines.append(f"النزلاء: {listed}")
    try:
        report_date = date.fromisoformat(str(fields.get("report_date") or ""))
    except ValueError:
        report_date = None
    if report_date is not None:
        lines.append(f"التاريخ: {_isolate(nf.fmt_date(report_date))}")
    return "\n".join(lines)
