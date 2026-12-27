"""Announcement-service helpers — Phase 2c OpenWA broadcast.

Provides:
- :func:`resolve_version_pdf` — resolves an authorized revision's PDF bytes (mirrors the
  ``/documents/{id}/download`` endpoint logic) so a group announcement can
  attach it without going through the HTTP layer.
- :class:`Attachment`, :class:`GroupSendResult`, :class:`AnnouncementResult` —
  data-transfer objects for the group-send flow.
- :func:`groups_available` — list WhatsApp groups the connected number belongs to.
- :func:`send_announcement` — fan-out text/file send to a list of groups. The
  ``GroupAnnouncement`` parent and one ``queued`` ``GroupAnnouncementSend`` per
  group are committed before the first call, and each is saved as it is answered.
- :func:`fail_interrupted_sends` — close the group sends a stopped server left.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass, field, replace
from datetime import UTC, datetime

from sqlalchemy import func, or_, select, update
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session, aliased

from app.config import get_settings
from app.core.pdf_merge import merge_pdfs_to_bytes
from app.core.phone import normalize_phone
from app.db.models import Book, BookVersion, Employee, GroupAnnouncement, GroupAnnouncementSend
from app.services import document_service, notify_dispatch, openwa_client

log = logging.getLogger(__name__)

# A group a broadcast never reached: it is certain that nothing was sent.
_NOT_SENT = "Interrupted before sending; not sent"


class BookPdfError(RuntimeError):
    """Raised when a book's served PDF cannot be resolved.

    Covers: book not found, no generated document, no PDF rendition, file
    missing on disk, or a path-containment security violation.
    """


def resolve_version_pdf(db: Session, book: Book, version: BookVersion) -> tuple[str, bytes]:
    """``(filename, pdf_bytes)`` currently served for *version* of *book*."""
    document_id = version.document_id
    if document_id is None:
        raise BookPdfError(f"Book {book.id} version {version.id} has no generated document")

    try:
        artifact = document_service.resolve_document_artifact(
            db, document_id, format="pdf", version=version
        )
    except Exception as exc:
        raise BookPdfError(f"Book {book.id} document {document_id}: {exc}") from exc

    filename = f"{book.ref_number or book.id}.pdf"
    if artifact.companion_paths:
        return filename, merge_pdfs_to_bytes(artifact.path, list(artifact.companion_paths))
    return filename, artifact.path.read_bytes()


# ---------------------------------------------------------------------------
# Group-send DTOs
# ---------------------------------------------------------------------------


@dataclass
class Attachment:
    """Resolved file bytes to attach to a group announcement."""

    filename: str
    data: bytes


@dataclass
class GroupSendResult:
    """Outcome of sending an announcement to one WhatsApp group."""

    group_id: str
    group_name: str
    ok: bool
    error: str | None = None


@dataclass
class AnnouncementResult:
    """Aggregate outcome of a :func:`send_announcement` call."""

    announcement_id: int | None  # None: there was no group to send to
    sent: int
    failed: int
    results: list[GroupSendResult] = field(default_factory=list)


@dataclass
class DirectSendResult:
    """Outcome of sending an announcement directly to one employee."""

    employee_id: str
    employee_name: str
    ok: bool
    fell_back: bool = False
    error: str | None = None


# ---------------------------------------------------------------------------
# Group helpers
# ---------------------------------------------------------------------------


def groups_available(db: Session) -> list[openwa_client.Group]:
    """Return the WhatsApp groups the connected number belongs to.

    Returns an empty list when OpenWA is disabled or the request fails.
    The ``db`` parameter is accepted for API consistency but unused here.
    """
    if not get_settings().openwa_enabled:
        return []
    return openwa_client.list_groups()


# ---------------------------------------------------------------------------
# Fan-out send
# ---------------------------------------------------------------------------


def queue_group_sends(
    db: Session,
    *,
    groups: list[tuple[str, str]],
    body: str | None,
    attachment_kind: str,
    attachment_name: str | None,
    book_id: int | None,
    sent_by: int | None,
    idempotency_key: str | None = None,
) -> list[GroupAnnouncementSend]:
    """Add the announcement and its ``queued`` sends to the caller's transaction."""
    parent = GroupAnnouncement(
        body=body,
        attachment_kind=attachment_kind,
        attachment_name=attachment_name,
        book_id=book_id,
        sent_by=sent_by,
        idempotency_key=idempotency_key,
    )
    db.add(parent)
    db.flush()
    rows = [
        GroupAnnouncementSend(
            announcement_id=parent.id,
            group_id=group_id,
            group_name=group_name,
            status="queued",
            attempts=0,
        )
        for group_id, group_name in groups
    ]
    db.add_all(rows)
    db.flush()
    return rows


def deliver_to_group(
    group_id: str, *, text: str, attachment: Attachment | None, mentions: list[str] | None
) -> openwa_client.SendResult:
    """One gateway call for one group. Never raises.

    A post that may have arrived gets the stored unknown-outcome text as its error.
    """
    try:
        if attachment is not None:
            result = openwa_client.send_file(
                group_id,
                data=attachment.data,
                filename=attachment.filename,
                caption=text,
                mentions=mentions,
            )
        else:
            result = openwa_client.send_to_chat(group_id, text, mentions=mentions)
    except Exception as exc:
        log.exception("group send to %s raised", group_id)
        result = openwa_client.SendResult(ok=False, error=str(exc), unknown=True)
    if result.unknown:
        return replace(result, error=notify_dispatch._OUTCOME_UNKNOWN)
    return result


def fail_interrupted_sends(db: Session, *, now: datetime | None = None) -> int:
    """Close as ``failed`` the group sends nothing is working on.

    A send claimed too long ago was interrupted: its outcome is unknown. A group a
    stopped broadcast never reached is closed as not sent: an operator's broadcast
    is never sent later by itself.
    An automatic post that was not started stays queued for its own retry job.
    """
    waiting = GroupAnnouncementSend.status == "queued"
    if db.scalar(select(GroupAnnouncementSend.id).where(waiting).limit(1)) is None:
        return 0
    stale = (now or datetime.now(UTC).replace(tzinfo=None)) - notify_dispatch.CLAIM_TIMEOUT
    sibling = aliased(GroupAnnouncementSend)
    last_claim = (
        select(func.max(sibling.claimed_at))
        .where(sibling.announcement_id == GroupAnnouncementSend.announcement_id)
        .scalar_subquery()
    )
    operators_own = select(GroupAnnouncement.id).where(
        GroupAnnouncement.idempotency_key.is_(None), GroupAnnouncement.created_at <= stale
    )
    interrupted = GroupAnnouncementSend.claimed_at <= stale
    never_reached = (
        GroupAnnouncementSend.claimed_at.is_(None)
        & GroupAnnouncementSend.announcement_id.in_(operators_own)
        & (func.coalesce(last_claim, stale) <= stale)
    )
    closed = 0
    for which, error in (
        (interrupted, notify_dispatch._OUTCOME_UNKNOWN),
        (never_reached, _NOT_SENT),
    ):
        result = db.execute(
            update(GroupAnnouncementSend)
            .where(waiting, which)
            .values(status="failed", error=error)
            .execution_options(synchronize_session=False)
        )
        closed += int(result.rowcount)  # type: ignore[attr-defined]
    db.commit()
    return closed


def send_announcement(
    db: Session,
    *,
    groups: list[tuple[str, str]],
    text: str,
    attachment: Attachment | None,
    book_id: int | None,
    sent_by: int | None,
    mentions: list[str] | None = None,
) -> AnnouncementResult:
    """Send *text* (optionally with *attachment*) to each group in *groups*.

    Parameters
    ----------
    db:
        Active database session.
    groups:
        List of ``(group_id, group_name)`` pairs to deliver to.
    text:
        Message body / caption.
    attachment:
        Optional resolved file bytes.  When present the delivery uses
        ``openwa_client.send_file``; otherwise ``openwa_client.send_to_chat``.
    book_id:
        If the attachment was resolved from a book, pass its ID here so the
        ``GroupAnnouncement`` row records ``attachment_kind = "book"``.
    sent_by:
        ``User.id`` of the operator who triggered the send (nullable).
    mentions:
        Raw phone strings (e.g. ``"971509059931"`` or ``"+971 50 905 9931"``)
        that the message text already references with ``@<digits>`` tokens.
        Normalized once here via :func:`openwa_client.mention_chat_ids` to
        ``"<digits>@c.us"`` format and forwarded to the WAHA gateway.  The
        gateway degrades to rendering them as literal text if @-mentions are
        unsupported by the session engine.

    Raises
    ------
    notify_dispatch.NotifyDisabledError
        When ``settings.openwa_enabled`` is ``False``.
    """
    if not get_settings().openwa_enabled:
        raise notify_dispatch.NotifyDisabledError("OpenWA is not enabled")
    if not groups:
        return AnnouncementResult(announcement_id=None, sent=0, failed=0)

    mention_ids = openwa_client.mention_chat_ids(mentions or [])

    # Derive attachment_kind from what we received.
    if attachment is not None and book_id is not None:
        attachment_kind = "book"
    elif attachment is not None:
        attachment_kind = "upload"
    else:
        attachment_kind = "none"

    # Commit every row before the first call: a stop then leaves a trace, and no
    # open write blocks other saves while the gateway answers.
    rows = queue_group_sends(
        db,
        groups=groups,
        body=text,
        attachment_kind=attachment_kind,
        attachment_name=attachment.filename if attachment is not None else None,
        book_id=book_id,
        sent_by=sent_by,
    )
    announcement_id = rows[0].announcement_id
    targets = [(row.id, row.group_id, row.group_name) for row in rows]
    rows[0].claimed_at, rows[0].attempts = datetime.now(UTC).replace(tzinfo=None), 1
    db.commit()

    results: list[GroupSendResult] = []
    for index, (row_id, group_id, group_name) in enumerate(targets):
        sent_result = deliver_to_group(
            group_id, text=text, attachment=attachment, mentions=mention_ids or None
        )
        results.append(
            GroupSendResult(
                group_id=group_id,
                group_name=group_name,
                ok=sent_result.ok,
                error=sent_result.error,
            )
        )
        next_id = targets[index + 1][0] if index + 1 < len(targets) else None
        if not _save_and_claim_next(db, row_id, sent_result, next_id):
            # Without its claim on record, a group must not be sent to.
            results += [
                GroupSendResult(group_id=gid, group_name=name, ok=False, error=_NOT_SENT)
                for _, gid, name in targets[index + 1 :]
            ]
            break

    sent = sum(1 for r in results if r.ok)
    failed = len(results) - sent
    return AnnouncementResult(
        announcement_id=announcement_id,
        sent=sent,
        failed=failed,
        results=results,
    )


def _save_and_claim_next(
    db: Session, row_id: int, result: openwa_client.SendResult, next_id: int | None
) -> bool:
    """Save one group's answer and claim the next group in the same commit.

    False when the database stayed busy and neither was recorded.
    """

    def save() -> None:
        db.execute(
            update(GroupAnnouncementSend)
            .where(GroupAnnouncementSend.id == row_id)
            .values(
                status="sent" if result.ok else "failed",
                provider_msg_id=result.message_id,
                error=result.error,
            )
        )
        if next_id is not None:
            db.execute(
                update(GroupAnnouncementSend)
                .where(GroupAnnouncementSend.id == next_id)
                .values(claimed_at=datetime.now(UTC).replace(tzinfo=None), attempts=1)
            )
        db.commit()

    try:
        notify_dispatch.patiently(db, save, f"save the result of group send {row_id}")
    except OperationalError:
        # The group has the message. An error here would make the operator send it again.
        log.exception("result of group send %s was not saved", row_id)
        return False
    return True


def send_direct_announcement(
    db: Session,
    *,
    employee_ids: list[str],
    text: str,
    attachment: Attachment | None,
    sent_by: int | None,
) -> list[DirectSendResult]:
    """Deliver the announcement to individual employees as private messages.

    Text-only sends go through notify_dispatch.send_direct — the standard
    WhatsApp-first / SMS-fallback router with outbound_messages logging.
    With an attachment the file goes to the employee's personal chat via
    notify_dispatch.send_direct_file with the text as caption (WhatsApp only —
    SMS cannot carry a file), logged in outbound_messages too.
    """
    results: list[DirectSendResult] = []
    for emp_id in employee_ids:
        emp: Employee | None = db.get(Employee, emp_id)
        if emp is None:
            results.append(DirectSendResult(emp_id, emp_id, ok=False, error="employee not found"))
            continue
        name = emp.name_en or emp.name_ar or emp.id
        lang = "ar" if (emp.msg_language or "ar") == "ar" else "en"
        if attachment is None:
            try:
                row = notify_dispatch.send_direct(
                    db,
                    employee=emp,
                    body=text,
                    language=lang,
                    event_type="announcement_direct",
                    event_ref=f"announcement_direct:{emp.id}",
                    sent_by=sent_by,
                )
            except notify_dispatch.NotifyDisabledError:
                raise  # config-level: no channel enabled — identical for every recipient
            except Exception as exc:
                db.rollback()  # or every later employee fails on the same session
                results.append(DirectSendResult(emp_id, name, ok=False, error=str(exc)))
                continue
            results.append(
                DirectSendResult(
                    emp.id,
                    name,
                    ok=row.status in ("sent", "queued"),
                    fell_back=bool(row.fell_back),
                    error=row.error,
                )
            )
            continue
        phone = normalize_phone(emp.contact, default_cc=get_settings().sms_country_code)
        if not phone:
            results.append(DirectSendResult(emp.id, name, ok=False, error="no valid phone number"))
            continue
        try:
            row = notify_dispatch.send_direct_file(
                db,
                employee=emp,
                phone=phone,
                filename=attachment.filename,
                data=attachment.data,
                caption=text,
                language=lang,
                sent_by=sent_by,
            )
            results.append(DirectSendResult(emp.id, name, ok=row.status == "sent", error=row.error))
        except Exception as exc:
            db.rollback()
            results.append(DirectSendResult(emp_id, name, ok=False, error=str(exc)))
    return results
