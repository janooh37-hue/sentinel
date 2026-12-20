"""Read-only oversight; content exists only in audited POST responses."""

import json
from datetime import UTC, date, datetime, time, timedelta

from sqlalchemy import Select, case, func, or_, select
from sqlalchemy.orm import Session, aliased

from app.api.errors import AppError, NotFoundError
from app.core.clock import ORGANIZATION_TIMEZONE
from app.db.ld_chat import LedgerChatEntry, LedgerChatThread
from app.db.models import AuditLog, Employee, User
from app.schemas.ld_chat import (
    ChatAuditList,
    ChatAuditRow,
    ChatFileAction,
    ChatOversightList,
    ChatOversightRow,
    ChatOversightTranscript,
    ChatRecord,
    OversightAction,
)
from app.services import ld_chat as chat
from app.services import ld_org
from app.services.ld_files_source import Source

AUDIT_ACTION = "ledger.direct.oversight.open"
AUDIT_ENTITY = "ledger_direct"


def _start_of_day(value: date) -> datetime:
    return (
        datetime.combine(value, time.min, ORGANIZATION_TIMEZONE)
        .astimezone(UTC)
        .replace(tzinfo=None)
    )


def _matching_people(q: str) -> Select[int]:
    return (
        select(User.id)
        .outerjoin(Employee, Employee.id == User.employee_id)
        .where(chat.person_match(q))
    )


def listing(
    db: Session,
    q: str,
    sender: str,
    recipient: str,
    start: date | None,
    end: date | None,
    offset: int,
    limit: int,
) -> ChatOversightList:
    message = aliased(LedgerChatEntry)
    receiver = case(
        (message.sender_id == LedgerChatThread.first_id, LedgerChatThread.second_id),
        else_=LedgerChatThread.first_id,
    )
    latest = select(message.id).where(
        message.thread_id == LedgerChatThread.id,
        message.sequence.is_not(None),
    )
    if sender:
        latest = latest.where(
            or_(
                message.sender_id.in_(_matching_people(sender)),
                message.sender_name.icontains(sender, autoescape=True),
                message.sender_name_ar.icontains(sender, autoescape=True),
            )
        )
    if recipient:
        latest = latest.where(receiver.in_(_matching_people(recipient)))
    if start is not None and start != date.min:
        latest = latest.where(message.sent_at >= _start_of_day(start))
    if end is not None and end != date.max:
        latest = latest.where(message.sent_at < _start_of_day(end + timedelta(days=1)))
    matching_entry = latest.order_by(message.sequence.desc()).limit(1).correlate(LedgerChatThread)
    stmt = (
        select(LedgerChatThread, LedgerChatEntry.sender_id, LedgerChatEntry.sent_at)
        .join(LedgerChatEntry, LedgerChatEntry.id == matching_entry.scalar_subquery())
        .where(LedgerChatThread.last_sequence > 0)
        .order_by(LedgerChatEntry.sent_at.desc(), LedgerChatThread.id.desc())
        .offset(offset)
        .limit(limit + 1)
    )
    if q:
        participants = _matching_people(q)
        stmt = stmt.where(
            or_(
                chat.reference_expression().icontains(q, autoescape=True),
                LedgerChatThread.first_id.in_(participants),
                LedgerChatThread.second_id.in_(participants),
            )
        )
    rows = db.execute(stmt).tuples().all()
    parties = chat.people(
        db, {uid for thread, _, _ in rows for uid in (thread.first_id, thread.second_id)}
    )
    return ChatOversightList(
        items=[
            ChatOversightRow(
                id=thread.id,
                reference=thread.reference,
                sender=parties[actor],
                recipient=parties[thread.peer_id(actor)],
                at=chat.timestamp(at),
            )
            for thread, actor, at in rows[:limit]
            if at is not None
        ],
        next_offset=offset + limit if len(rows) > limit else None,
    )


def require_owner(db: Session, user: User) -> None:
    if not ld_org.direct_owner(db, user):
        raise AppError("FORBIDDEN", "Direct oversight is unavailable.", http_status=403)


def log_open(
    db: Session,
    user: User,
    thread: LedgerChatThread,
    first: int,
    last: int,
    action: OversightAction,
    item_id: int | None = None,
    version_id: int | None = None,
) -> None:
    db.add(
        AuditLog(
            actor=user.employee_id or f"user:{user.id}",
            action=AUDIT_ACTION,
            entity_type=AUDIT_ENTITY,
            entity_id=str(thread.id),
            payload=json.dumps(
                {
                    "reference": thread.reference,
                    "user_id": user.id,
                    "action": action,
                    "item_id": item_id,
                    "version_id": version_id,
                    "first_message": first,
                    "last_message": last,
                }
            ),
        )
    )
    # Persist the audit before releasing any body, file or Record target.
    db.commit()


def file_source(db: Session, user: User, thread_id: int, file_id: int) -> Source:
    require_owner(db, user)
    file, entry = chat.thread_file(db, thread_id, file_id)
    return Source(
        file.name,
        file.size,
        (entry.id, file.id),
        lambda: chat.thread_file(db, thread_id, file_id, with_data=True)[0].data,
    )


def log_file(db: Session, user: User, thread_id: int, file_id: int, action: ChatFileAction) -> None:
    thread = db.get(LedgerChatThread, thread_id)
    if thread is None:
        raise NotFoundError("CHAT_NOT_FOUND", "Conversation not found.")
    _, entry = chat.thread_file(db, thread_id, file_id)
    assert entry.sequence is not None
    log_open(db, user, thread, entry.sequence, entry.sequence, action, file_id)


def open_record(db: Session, user: User, thread_id: int, entry_id: int, book_id: int) -> ChatRecord:
    thread = db.get(LedgerChatThread, thread_id)
    if thread is None:
        raise NotFoundError("CHAT_NOT_FOUND", "Conversation not found.")
    entry = chat.sent_entry(db, thread, entry_id)
    record = chat.linked_record(db, user, entry, book_id)
    assert entry.sequence is not None
    log_open(db, user, thread, entry.sequence, entry.sequence, "record", book_id, record.version_id)
    return record


def inspect(db: Session, user: User, thread_id: int, before: int | None) -> ChatOversightTranscript:
    thread = db.get(LedgerChatThread, thread_id)
    if thread is None or not thread.last_sequence:
        raise NotFoundError("CHAT_NOT_FOUND", "Conversation not found.")
    rows, older = chat.entry_page(db, thread, before)
    if not rows:
        raise NotFoundError("CHAT_NOT_FOUND", "No messages in this range.")
    items = chat.project_messages(db, user, rows)
    parties = chat.people(db, {thread.first_id, thread.second_id})
    transcript = ChatOversightTranscript(
        reference=thread.reference,
        parties=[parties[thread.first_id], parties[thread.second_id]],
        items=items,
        before=older,
    )
    log_open(db, user, thread, items[0].sequence, items[-1].sequence, "conversation")
    return transcript


def audit(db: Session, q: str, offset: int, limit: int) -> ChatAuditList:
    ref = func.json_extract(AuditLog.payload, "$.reference")
    stmt = (
        select(
            AuditLog.id,
            AuditLog.actor,
            AuditLog.ts,
            ref,
            func.json_extract(AuditLog.payload, "$.first_message"),
            func.json_extract(AuditLog.payload, "$.last_message"),
            func.coalesce(func.json_extract(AuditLog.payload, "$.action"), "conversation"),
            func.json_extract(AuditLog.payload, "$.item_id"),
        )
        .where(AuditLog.action == AUDIT_ACTION, AuditLog.entity_type == AUDIT_ENTITY)
        .order_by(AuditLog.ts.desc(), AuditLog.id.desc())
        .offset(offset)
        .limit(limit + 1)
    )
    if q:
        stmt = stmt.where(
            or_(ref.icontains(q, autoescape=True), AuditLog.actor.icontains(q, autoescape=True))
        )
    rows = db.execute(stmt).tuples().all()
    return ChatAuditList(
        items=[
            ChatAuditRow(
                id=row_id,
                actor=actor,
                at=chat.timestamp(at),
                reference=reference,
                first_message=first,
                last_message=last,
                action=action,
                item_id=item_id,
            )
            for row_id, actor, at, reference, first, last, action, item_id in rows[:limit]
        ],
        next_offset=offset + limit if len(rows) > limit else None,
    )
