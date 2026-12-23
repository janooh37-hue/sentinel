"""Record levels and direct send (send / forward / recall / inbox).

The access rule itself lives in ``book_service`` (``user_visibility_clause``
and ``resolve_book_read_access``); this module owns the recipient rows that
feed it and the level-change flow.
"""

from __future__ import annotations

import json
import logging
import uuid
from collections.abc import Sequence
from datetime import UTC, datetime
from pathlib import Path
from typing import Literal, NamedTuple

from sqlalchemy import Select, event, func, select
from sqlalchemy.orm import Session, SessionTransaction
from sqlalchemy.sql.elements import ColumnElement

from app.api.errors import AppError, ConflictError, NotFoundError
from app.core.roles import ADMIN_ROLE, MANAGER_ROLE
from app.core.scoped_roles import SCOPED_ROLES, is_scoped_role
from app.db.ld_tasks import LedgerRecordPreference
from app.db.models import (
    AuditLog,
    Book,
    BookEditSession,
    BookRecipient,
    Document,
    Employee,
    User,
)
from app.db.repos._locking import begin_immediate_if_idle
from app.schemas.book import (
    BookInboxRead,
    BookRecipientRead,
    BookSendResponse,
    BookSendSkipped,
    InboxPurposeCounts,
    InboxSummaryRead,
    SendPurpose,
)
from app.schemas.book_post import PostPermit
from app.services import (
    artifact_service,
    book_link_service,
    book_post_legacy,
    book_service,
    document_service,
    included_papers_service,
    perm_service,
    word_book_service,
)
from app.services.ld_tasks_visibility import record_read_at_expr

log = logging.getLogger(__name__)

INBOX_SECTION_URL = "/ledger?tab=books&scope=incoming"


def _now() -> datetime:
    return datetime.now(UTC).replace(tzinfo=None)


def _is_manager_or_admin(user: User) -> bool:
    return user.role in (ADMIN_ROLE, MANAGER_ROLE)


def _audit(db: Session, user: User, action: str, book: Book, payload: dict[str, object]) -> None:
    db.add(
        AuditLog(
            actor=user.employee_id,
            action=action,
            entity_type="book",
            entity_id=str(book.id),
            payload=json.dumps({"ref_number": book.ref_number, **payload}, ensure_ascii=False),
        )
    )


# ---------------------------------------------------------------------------
# Level
# ---------------------------------------------------------------------------


def can_change_confidentiality(user: User, book: Book) -> bool:
    """Creator, manager, or admin (the caller must also be able to open it)."""
    if is_scoped_role(user):
        return False
    return _is_manager_or_admin(user) or (
        book.created_by_user_id is not None and book.created_by_user_id == user.id
    )


def _change_level(db: Session, user: User, book: Book, level: str) -> None:
    """Stage a level change + its audit row (caller commits)."""
    book_link_service.require_level_floor(db, book, level)
    old = book.confidentiality
    book.confidentiality = level
    _audit(db, user, "book_confidentiality_changed", book, {"old": old, "new": level})
    _restamp_level(db, book)


_LEVEL_RESTAMP_PATHS = "book_level_restamp_paths"


@event.listens_for(Session, "after_commit")
def _keep_level_restamp_files(db: Session) -> None:
    if not db.in_nested_transaction():
        db.info.pop(_LEVEL_RESTAMP_PATHS, None)


@event.listens_for(Session, "after_transaction_end")
def _cleanup_rolled_back_level_restamp(db: Session, transaction: SessionTransaction) -> None:
    # Session.close() ends an uncommitted transaction without after_rollback.
    if transaction.parent is not None:
        return
    for path in reversed(db.info.pop(_LEVEL_RESTAMP_PATHS, [])):
        try:
            path.unlink(missing_ok=True)
        except OSError:
            log.warning("Could not clean rolled-back level artifact %s", path, exc_info=True)


def _restamp_level(db: Session, book: Book) -> None:
    """Publish new editable artifacts without touching the previous committed files."""
    version = book_service._current_version(book)
    if (
        version is None
        or version.status == "approved"
        or version.signed_pdf_path
        or version.manager_sig_embedded
    ):
        log.info("Skipping level mark for record %s: no editable version", book.id)
        return
    source = document_service._authored_docx_of(db, version)
    if source is None or not source.is_file():
        log.info("Skipping level mark for record %s: no source DOCX", book.id)
        return
    working_path = db.scalar(
        select(BookEditSession.working_path).where(
            BookEditSession.book_id == book.id, BookEditSession.state == "active"
        )
    )
    if working_path is not None:
        working = Path(working_path)
        if not working.is_absolute():
            working = document_service.get_settings().data_dir / working
        if working.resolve() == source.resolve():
            log.info("Skipping level mark for record %s: source is active Word file", book.id)
            return
    document = db.get(Document, version.document_id)
    assert document is not None
    documents = [document]
    if document.submission_id is not None and document.role != "companion":
        documents.extend(
            db.scalars(
                select(Document)
                .where(
                    Document.submission_id == document.submission_id,
                    Document.role == "companion",
                )
                .order_by(Document.id)
            ).all()
        )
    data_dir = document_service.get_settings().data_dir.resolve()
    converted: dict[int, Path] = {}
    pending_paths = db.info.setdefault(_LEVEL_RESTAMP_PATHS, [])
    for target in documents:
        target_source = Path(target.docx_path) if target.docx_path else None
        if target_source is not None and not target_source.is_absolute():
            target_source = data_dir / target_source
        if target_source is None or not target_source.is_file():
            log.warning("Skipping level mark for document %s: no source DOCX", target.id)
            continue
        if working_path is not None and working.resolve() == target_source.resolve():
            log.info("Skipping level mark for document %s: active Word file", target.id)
            continue
        try:
            rebuilt = artifact_service.produce_from_docx(
                source_path=target_source,
                destination=data_dir
                / "book_packages"
                / str(book.id)
                / f"level-{target.id}-{uuid.uuid4().hex[:10]}.docx",
                collision="exact",
                stamps=artifact_service.StampPlan(level=book.confidentiality),
                converter=document_service.convert_docx_to_pdf,
            )
            pending_paths.extend(rebuilt.created_paths)
            target.docx_path = str(rebuilt.docx_path)
            pdf = rebuilt.conversion.pdf_path
            if rebuilt.conversion.status == "success" and pdf is not None:
                converted[target.id] = pdf
            else:
                log.warning(
                    "Could not refresh level PDF for document %s: %s", target.id, rebuilt.conversion
                )
        except Exception:
            log.warning("Could not restamp document %s", target.id, exc_info=True)
    if len(converted) != len(documents):
        return
    old_companion_pdfs = [(target, target.pdf_path) for target in documents[1:]]
    try:
        for companion, _old_path in old_companion_pdfs:
            companion.pdf_path = converted[companion.id].relative_to(data_dir).as_posix()
        published = included_papers_service.publish_generated_package(
            db,
            book,
            version,
            document,
            converted[document.id],
            invalidate_revision=False,
        )
        pending_paths.extend(published.created_paths)
    except Exception:
        for companion, old_path in old_companion_pdfs:
            companion.pdf_path = old_path
        log.warning("Could not refresh level PDF for record %s", book.id, exc_info=True)


def _discard_inaccessible_word_session(db: Session, book: Book) -> None:
    """Revoke an active editing token when its owner loses write access."""
    session = db.scalar(
        select(BookEditSession).where(
            BookEditSession.book_id == book.id, BookEditSession.state == "active"
        )
    )
    if session is None:
        return
    owner = db.get(User, session.user_id)
    if owner is None:
        return
    try:
        book_service.require_full_book_access(db, owner, book, write=True)
    except AppError:
        word_book_service.discard_word_session(db, user=owner, book_id=book.id)


def set_confidentiality(db: Session, user: User, book: Book, level: str) -> Book:
    book_service.require_full_book_access(db, user, book, write=True)
    if not can_change_confidentiality(user, book):
        raise AppError(
            "FORBIDDEN",
            "Only the creator, a manager, or an admin can change the level.",
            http_status=403,
        )
    book_service.require_confidentiality_clearance(db, user, level)
    if book.confidentiality != level:
        _change_level(db, user, book, level)
        db.flush()
        _discard_inaccessible_word_session(db, book)
        db.commit()
    else:
        book_link_service.require_level_floor(db, book, level)
    return book


# ---------------------------------------------------------------------------
# Users (recipient picker + clearance list)
# ---------------------------------------------------------------------------


class DirectoryEntry(NamedTuple):
    user: User
    name: str
    name_ar: str | None
    g_number: str | None
    cleared: bool


def user_directory(db: Session, *, exclude_user_id: int | None = None) -> list[DirectoryEntry]:
    """Active users except inmate reporters, with their Secret clearance.

    # ponytail: one caps resolution per user (cached per instance); fine for
    # tens of accounts, batch the override query if users reach the thousands.
    """
    users = db.scalars(
        select(User)
        .where(User.status == "active", User.role.not_in(SCOPED_ROLES))
        .order_by(User.id)
    ).all()
    emp_ids = {u.employee_id for u in users if u.employee_id}
    employees = (
        {e.id: e for e in db.scalars(select(Employee).where(Employee.id.in_(emp_ids)))}
        if emp_ids
        else {}
    )
    out: list[DirectoryEntry] = []
    for u in users:
        if u.id == exclude_user_id:
            continue
        emp = employees.get(u.employee_id) if u.employee_id else None
        out.append(
            DirectoryEntry(
                user=u,
                name=emp.name_en if emp is not None else (u.display_name or u.email),
                name_ar=emp.name_ar if emp is not None else None,
                g_number=u.employee_id or None,
                cleared=perm_service.has_capability(db, u, "books.secret"),
            )
        )
    return out


def recipient_candidates(db: Session, user: User, level: str | None) -> list[DirectoryEntry]:
    if is_scoped_role(user):
        raise AppError("FORBIDDEN", "This role cannot send records.", http_status=403)
    entries = user_directory(db, exclude_user_id=user.id)
    if level == "secret":
        entries = [e for e in entries if e.cleared]
    return entries


# ---------------------------------------------------------------------------
# Send / recall
# ---------------------------------------------------------------------------


def _recipient_reads(db: Session, user: User, rows: list[BookRecipient]) -> list[BookRecipientRead]:
    from app.services.ld_record_route import reviewed_ids

    reviewed = reviewed_ids(db, rows)
    names = book_service.resolve_names_by_ids(
        db, {r.user_id for r in rows} | {r.sent_by_user_id for r in rows}
    )
    names_ar = book_service.resolve_names_ar_by_ids(
        db, {r.user_id for r in rows} | {r.sent_by_user_id for r in rows}
    )
    titles = book_service.resolve_titles_by_ids(db, {r.user_id for r in rows})
    return [
        BookRecipientRead(
            id=r.id,
            user_id=r.user_id,
            user_name=names.get(r.user_id),
            user_name_ar=names_ar.get(r.user_id),
            user_title=titles.get(r.user_id, (None, None))[0],
            user_title_ar=titles.get(r.user_id, (None, None))[1],
            sent_by_user_id=r.sent_by_user_id,
            sent_by_name=names.get(r.sent_by_user_id),
            sent_by_name_ar=names_ar.get(r.sent_by_user_id),
            purpose=r.purpose,
            note=r.note,
            created_at=r.created_at,
            read_at=r.read_at,
            done_at=r.done_at,
            archived_at=r.archived_at,
            revoked_at=r.revoked_at,
            can_recall=r.revoked_at is None
            and r.id not in reviewed
            and (r.sent_by_user_id == user.id or _is_manager_or_admin(user)),
        )
        for r in rows
    ]


def send(
    db: Session,
    user: User,
    book: Book,
    *,
    user_ids: list[int],
    purpose: SendPurpose,
    note: str | None,
    make_directed: bool,
    include_references: bool = True,
    review_permits: list[PostPermit] | None = None,
) -> BookSendResponse:
    """Send uncovered destinations now, or submit the entire batch to review."""
    from app.services import ld_flow, ld_folders, ld_org, ld_record_route

    # A concurrent recall must not detach this forward from its parent.
    if begin_immediate_if_idle(db):
        db.expire_all()
    if is_scoped_role(user):
        raise AppError("FORBIDDEN", "This role cannot send records.", http_status=403)
    book_service.require_full_book_access(db, user, book)
    if book.confidentiality == "personal":
        if not make_directed:
            raise AppError(
                "PERSONAL_REQUIRES_DIRECTED",
                "A Personal record must become Directed before it is sent.",
                http_status=409,
            )
        if user.role != ADMIN_ROLE and book.created_by_user_id != user.id:
            raise AppError(
                "FORBIDDEN",
                "Only the creator or an admin can make this record Directed.",
                http_status=403,
            )

    wanted = list(dict.fromkeys(user_ids))
    skipped = [BookSendSkipped(user_id=uid, reason="self") for uid in wanted if uid == user.id]
    targets = [uid for uid in wanted if uid != user.id]
    found = {u.id: u for u in db.scalars(select(User).where(User.id.in_(targets)))}
    invalid = [
        uid
        for uid in targets
        if uid not in found or found[uid].status != "active" or is_scoped_role(found[uid])
    ]
    if invalid:
        raise AppError(
            "RECIPIENT_INVALID",
            "Recipients must be active users.",
            http_status=422,
            details={"user_ids": invalid},
        )
    if book.confidentiality == "secret":
        uncleared = [
            uid
            for uid in targets
            if not perm_service.has_capability(db, found[uid], "books.secret")
        ]
        if uncleared:
            for uid in uncleared:
                ld_flow.restricted_attempt(db, user, uid, book, "blocked")
            db.commit()
            raise AppError(
                "RECIPIENT_NOT_CLEARED",
                "Every recipient of a Secret record needs Secret clearance.",
                http_status=422,
                details={"user_ids": uncleared},
            )

    active = set(
        db.scalars(
            select(BookRecipient.user_id).where(
                BookRecipient.book_id == book.id,
                BookRecipient.user_id.in_(targets),
                BookRecipient.revoked_at.is_(None),
            )
        )
    )
    skipped += [
        BookSendSkipped(user_id=uid, reason="already_recipient") for uid in targets if uid in active
    ]
    new_ids = [uid for uid in targets if uid not in active]
    if not new_ids:
        return BookSendResponse(sent=[], skipped=skipped)

    covered = ld_org.requires_review(db, user, new_ids)
    if not covered and review_permits is not None:
        raise ConflictError("LEDGER_ROUTE_CHANGED", "Review requirements changed.")
    if book.confidentiality == "personal":
        _change_level(db, user, book, "directed")
    if covered:
        ref = ld_record_route.submit(
            db,
            user,
            book,
            new_ids,
            purpose,
            note,
            include_references=include_references,
            review_permits=review_permits,
        )
        _audit(db, user, "book_routed", book, {"user_ids": new_ids, "ref": ref, "purpose": purpose})
        db.commit()
        return BookSendResponse(sent=[], skipped=skipped, review_ref=ref)
    if book.confidentiality in ("secret", "directed"):
        for uid in new_ids:
            ld_flow.restricted_attempt(db, user, uid, book, "full")
    now = _now()
    rows = [
        BookRecipient(
            book_id=book.id,
            user_id=uid,
            sent_by_user_id=user.id,
            purpose=purpose,
            note=note or None,
            created_at=now,
        )
        for uid in new_ids
    ]
    db.add_all(rows)
    book_post_legacy.mirror_send(db, user, book, rows, include_references=include_references)
    db.flush()
    ld_folders.apply_record(db, book)
    _audit(db, user, "book_sent", book, {"user_ids": new_ids, "purpose": purpose})
    db.commit()
    _push_new(db, book, rows, user)
    # Reference links live on the post and never generate legacy recipient rows.
    return BookSendResponse(sent=_recipient_reads(db, user, rows), skipped=skipped)


def _push_new(db: Session, book: Book, rows: list[BookRecipient], sender: User) -> None:
    """Immediate best-effort push; marks the item sent so the tick won't repeat it."""
    if not rows:
        return
    # Lazy: scheduler_service imports notification_service, which imports us.
    from app.services import notification_service, push_service, scheduler_service

    sender_name = book_service.user_display_name(db, sender)
    sender_name_ar = book_service.resolve_names_ar_by_ids(db, {sender.id}).get(sender.id)
    for row in rows:
        try:
            item = notification_service.inbox_item(book, row, sender_name, sender_name_ar)
            messages, url = scheduler_service._build_push("inbox", [item], INBOX_SECTION_URL)
            push_service.send_to_user(db, row.user_id, messages, url)
            push_service.mark_sent(db, row.user_id, "inbox", [item.ref])
        except Exception:
            log.exception("book send: push failed for recipient row %s", row.id)


def _get_row(db: Session, book: Book, recipient_id: int) -> BookRecipient:
    row = db.get(BookRecipient, recipient_id)
    if row is None or row.book_id != book.id:
        raise NotFoundError("RECIPIENT_NOT_FOUND", "Recipient not found")
    return row


def recall(db: Session, user: User, book: Book, recipient_id: int) -> None:
    """Sender, manager, or admin revokes one active send (history row stays)."""
    if begin_immediate_if_idle(db):
        db.expire_all()
    book_service.require_full_book_access(db, user, book)
    row = _get_row(db, book, recipient_id)
    if row.sent_by_user_id != user.id and not _is_manager_or_admin(user):
        raise AppError(
            "FORBIDDEN",
            "Only the sender, a manager, or an admin can recall a send.",
            http_status=403,
        )
    if row.revoked_at is not None:
        return
    from app.services.ld_record_route import require_recall_path

    require_recall_path(db, row)
    row.revoked_at = book_post_legacy.mirror_recall(db, user, row) or _now()
    row.revoked_by_user_id = user.id
    _audit(db, user, "book_send_recalled", book, {"recipient_id": row.id, "user_id": row.user_id})
    db.flush()
    _discard_inaccessible_word_session(db, book)
    db.commit()


def list_recipients(db: Session, user: User, book: Book) -> list[BookRecipientRead]:
    """Creator/manager/admin see every row; others only rows they sent or received."""
    book_service.require_full_book_access(db, user, book)
    stmt = select(BookRecipient).where(BookRecipient.book_id == book.id)
    sees_all = _is_manager_or_admin(user) or book.created_by_user_id == user.id
    if not sees_all:
        stmt = stmt.where(
            (BookRecipient.sent_by_user_id == user.id) | (BookRecipient.user_id == user.id)
        )
    rows = list(db.scalars(stmt.order_by(BookRecipient.created_at, BookRecipient.id)))
    return _recipient_reads(db, user, rows)


def recipients_by_book(
    db: Session, user: User, books: Sequence[Book]
) -> dict[int, list[BookRecipientRead]]:
    """Active rows per listed book, under ``list_recipients``' visibility rule."""
    if not books:
        return {}
    sees_all = {
        b.id for b in books if _is_manager_or_admin(user) or b.created_by_user_id == user.id
    }
    rows = [
        r
        for r in db.scalars(
            select(BookRecipient)
            .where(
                BookRecipient.book_id.in_([b.id for b in books]),
                BookRecipient.revoked_at.is_(None),
            )
            .order_by(BookRecipient.created_at, BookRecipient.id)
        )
        if r.book_id in sees_all or user.id in (r.sent_by_user_id, r.user_id)
    ]
    out: dict[int, list[BookRecipientRead]] = {b.id: [] for b in books}
    for row, read in zip(rows, _recipient_reads(db, user, rows), strict=True):
        out[row.book_id].append(read)
    return out


# ---------------------------------------------------------------------------
# Inbox
# ---------------------------------------------------------------------------


def my_inbox(db: Session, user_id: int, book_ids: list[int]) -> dict[int, BookInboxRead]:
    """The caller's newest active received row per book."""
    if not book_ids:
        return {}
    rows = db.scalars(
        select(BookRecipient)
        .where(
            BookRecipient.book_id.in_(book_ids),
            BookRecipient.user_id == user_id,
            BookRecipient.revoked_at.is_(None),
        )
        .order_by(BookRecipient.created_at, BookRecipient.id)
    ).all()
    names = book_service.resolve_names_by_ids(db, {r.sent_by_user_id for r in rows})
    names_ar = book_service.resolve_names_ar_by_ids(db, {r.sent_by_user_id for r in rows})
    titles = book_service.resolve_titles_by_ids(db, {r.sent_by_user_id for r in rows})
    from app.services.ld_tasks import record_read_times

    read_times = record_read_times(db, rows)
    return {
        r.book_id: BookInboxRead(
            id=r.id,
            purpose=r.purpose,
            note=r.note,
            sent_by_user_id=r.sent_by_user_id,
            sent_by_name=names.get(r.sent_by_user_id),
            sent_by_name_ar=names_ar.get(r.sent_by_user_id),
            sent_by_title=titles.get(r.sent_by_user_id, (None, None))[0],
            sent_by_title_ar=titles.get(r.sent_by_user_id, (None, None))[1],
            sent_at=r.created_at,
            read_at=read_times.get(r.id, r.read_at),
            done_at=r.done_at,
            archived_at=r.archived_at,
        )
        for r in rows
    }


def set_inbox_state(
    db: Session,
    user: User,
    book: Book,
    *,
    field: Literal["done_at", "archived_at"],
    enabled: bool,
) -> BookInboxRead:
    """Change only the caller's active sends, without changing record access."""
    from app.services.ld_tasks_visibility import set_record_archive

    book_service.require_full_book_access(db, user, book)
    rows = db.scalars(
        select(BookRecipient).where(
            BookRecipient.book_id == book.id,
            BookRecipient.user_id == user.id,
            BookRecipient.revoked_at.is_(None),
        )
    ).all()
    if not rows:
        raise NotFoundError("RECIPIENT_NOT_FOUND", "Recipient not found")
    for row in rows:
        if field == "done_at":
            mirrored_at = book_post_legacy.mirror_done(db, user, row, enabled)
            row.done_at = (mirrored_at or _now()) if enabled else None
            if enabled and row.read_at is None:
                row.read_at = row.done_at
        else:
            set_record_archive(db, row, enabled)
    db.commit()
    return my_inbox(db, user.id, [book.id])[book.id]


def mark_read(db: Session, user_id: int, book_id: int) -> datetime | None:
    """Clear personal reminders without inventing document views or replacing receipts."""
    rows = db.execute(
        select(BookRecipient, LedgerRecordPreference)
        .outerjoin(LedgerRecordPreference, LedgerRecordPreference.recipient_id == BookRecipient.id)
        .where(
            BookRecipient.book_id == book_id,
            BookRecipient.user_id == user_id,
            BookRecipient.revoked_at.is_(None),
        )
        .order_by(BookRecipient.created_at.desc(), BookRecipient.id.desc())
    ).all()
    if not rows:
        return None
    now = None
    changed = False
    for row, pref in rows:
        if row.read_at is None:
            now = now or _now()
            row.read_at = now
            changed = True
        if pref is not None and pref.read_overridden:
            pref.read_overridden = False
            pref.read_at = None
            changed = True
    first_read = rows[0][0].read_at
    if changed:
        db.commit()
    return first_read


def _received_stmt(
    user_id: int, visibility: ColumnElement[bool] | None
) -> Select[BookRecipient, Book]:
    stmt = (
        select(BookRecipient, Book)
        .select_from(BookRecipient)
        .join(Book, Book.id == BookRecipient.book_id)
        .where(
            BookRecipient.user_id == user_id,
            BookRecipient.revoked_at.is_(None),
            BookRecipient.archived_at.is_(None),
            BookRecipient.done_at.is_(None),
            Book.deleted_at.is_(None),
        )
    )
    return stmt if visibility is None else stmt.where(visibility)


def _unread_received_stmt(db: Session, user: User) -> Select[BookRecipient, Book]:
    return _received_stmt(user.id, book_service.user_visibility_clause(db, user)).where(
        record_read_at_expr().is_(None)
    )


def unread_received(db: Session, user: User) -> list[tuple[BookRecipient, Book]]:
    """Unread, not-done incoming sends on visible records for push delivery."""
    # A manual unread marker must not make an opened Record a new delivery.
    stmt = (
        _unread_received_stmt(db, user)
        .where(BookRecipient.read_at.is_(None))
        .order_by(BookRecipient.id.desc())
    )
    return [(row, book) for row, book in db.execute(stmt)]


def unread_received_count(db: Session, user: User) -> int:
    """Personal unread count, including reminders set with Mark unread."""
    stmt = _unread_received_stmt(db, user).with_only_columns(func.count())
    return db.execute(stmt).scalar_one()


def inbox_summary(db: Session, user: User) -> InboxSummaryRead:
    visibility = book_service.user_visibility_clause(db, user)
    groups = (
        _received_stmt(user.id, visibility)
        .with_only_columns(
            BookRecipient.purpose,
            func.count(),
            func.count().filter(record_read_at_expr().is_(None)),
        )
        .group_by(BookRecipient.purpose)
    )
    by_purpose = InboxPurposeCounts()
    received = unread = 0
    for purpose, count, unread_count in db.execute(groups):
        setattr(by_purpose, purpose, count)
        received += count
        unread += unread_count

    # The few sends decide which Records matter; check access once, for those only.
    live = select(Book.id).where(Book.deleted_at.is_(None))
    sent = set(db.scalars(live.where(book_service.inbox_clause(user, "sent"))))
    archived = set(db.scalars(live.where(book_service.inbox_clause(user, "archived"))))
    if visibility is not None and (sent or archived):
        visible = set(db.scalars(select(Book.id).where(Book.id.in_(sent | archived), visibility)))
        sent &= visible
        archived &= visible
    return InboxSummaryRead(
        unread=unread,
        received=received,
        sent=len(sent),
        archived=len(archived),
        by_purpose=by_purpose,
    )
