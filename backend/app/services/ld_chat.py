"""Direct messaging scoped to the two participants, including on every file read."""

from __future__ import annotations

import re
from collections import defaultdict
from datetime import UTC, datetime
from pathlib import Path
from typing import BinaryIO

from sqlalchemy import ColumnElement, and_, case, func, or_, select
from sqlalchemy.orm import InstrumentedAttribute, Session, aliased, undefer

from app.api.errors import AppError, ConflictError, NotFoundError, ValidationFailedError
from app.core.clock import organization_today, utcnow
from app.core.scoped_roles import is_scoped_role
from app.db.ld_chat import LedgerChatEntry, LedgerChatFile, LedgerChatFileEvent, LedgerChatThread
from app.db.models import Employee, User
from app.schemas.book_post import PostFile, PostPerson
from app.schemas.ld_chat import (
    ChatDraft,
    ChatDraftWrite,
    ChatFileAction,
    ChatFileEvent,
    ChatFileEvents,
    ChatList,
    ChatMessage,
    ChatPerson,
    ChatRecord,
    ChatRecordList,
    ChatRow,
    ChatSend,
    ChatTranscript,
)
from app.services import ld_chat_records as records
from app.services import perm_service
from app.services.book_post_service import EXTENSIONS, MAX_BYTES

PAGE_SIZE = 40


def _check_actor(db: Session, user: User) -> None:
    if (
        user.status != "active"
        or is_scoped_role(user)
        or not perm_service.has_capability(db, user, "books.ledger")
    ):
        raise AppError("FORBIDDEN", "Direct chats are unavailable.", http_status=403)


def _allows_send(db: Session, user: User, peer: User) -> bool:
    from app.services import ld_org

    return ld_org.can_chat(db, user, peer)


def _require_recipient(db: Session, user: User, peer_id: int) -> User:
    peer = db.get(User, peer_id)
    if peer is None or not _allows_send(db, user, peer):
        raise NotFoundError(
            "CHAT_RECIPIENT", "This person is no longer available for Direct messages."
        )
    return peer


def get_thread(db: Session, user: User, thread_id: int) -> LedgerChatThread:
    _check_actor(db, user)
    thread = db.scalar(
        select(LedgerChatThread).where(
            LedgerChatThread.id == thread_id,
            _participant(user.id),
            or_(
                LedgerChatThread.last_sequence > 0,
                and_(
                    LedgerChatThread.first_id == user.id, LedgerChatThread.first_started.is_(True)
                ),
                and_(
                    LedgerChatThread.second_id == user.id, LedgerChatThread.second_started.is_(True)
                ),
            ),
        )
    )
    if thread is None:
        raise NotFoundError("CHAT_NOT_FOUND", "Conversation not found.")
    return thread


def start(db: Session, user: User, recipient_id: int) -> LedgerChatThread:
    _check_actor(db, user)
    _require_recipient(db, user, recipient_id)
    first, second = sorted((user.id, recipient_id))
    thread = db.scalar(
        select(LedgerChatThread).where(
            LedgerChatThread.first_id == first,
            LedgerChatThread.second_id == second,
        )
    )
    if thread is None:
        thread = LedgerChatThread(first_id=first, second_id=second, year=organization_today().year)
        db.add(thread)
    if first == user.id:
        thread.first_started = True
    else:
        thread.second_started = True
    db.flush()
    return thread


def _participant(user_id: int) -> ColumnElement[bool]:
    return or_(LedgerChatThread.first_id == user_id, LedgerChatThread.second_id == user_id)


def _unread(user_id: int) -> ColumnElement[bool]:
    return and_(
        LedgerChatEntry.thread_id == LedgerChatThread.id,
        LedgerChatEntry.sender_id != user_id,
        LedgerChatEntry.sequence
        > case(
            (LedgerChatThread.first_id == user_id, LedgerChatThread.first_read),
            else_=LedgerChatThread.second_read,
        ),
    )


def unread(db: Session, user: User) -> int:
    _check_actor(db, user)
    return (
        db.scalar(
            select(func.count())
            .select_from(LedgerChatThread)
            .join(LedgerChatEntry, _unread(user.id))
            .where(_participant(user.id))
        )
        or 0
    )


def mark_read(db: Session, user: User, thread: LedgerChatThread, through: int) -> None:
    # Never clear messages that arrived after the client loaded its transcript.
    if through > thread.last_sequence:
        raise NotFoundError("CHAT_NOT_FOUND", "Message not found.")
    if thread.first_id == user.id:
        thread.first_read = max(thread.first_read, through)
    else:
        thread.second_read = max(thread.second_read, through)


def reference_expression() -> ColumnElement[str]:
    return func.printf("DIR-%04d-%05d", LedgerChatThread.year, LedgerChatThread.id)


def person_match(q: str) -> ColumnElement[bool]:
    return or_(
        Employee.name_en.icontains(q, autoescape=True),
        Employee.name_ar.icontains(q, autoescape=True),
        Employee.position.icontains(q, autoescape=True),
        Employee.position_ar.icontains(q, autoescape=True),
        User.display_name.icontains(q, autoescape=True),
        User.employee_id.icontains(q, autoescape=True),
    )


def people(db: Session, ids: set[int]) -> dict[int, ChatPerson]:
    if not ids:
        return {}
    result = {
        user_id: ChatPerson(
            id=user_id,
            name="—",
            name_ar=None,
            employee_id=None,
            position=None,
            position_ar=None,
        )
        for user_id in ids
    }
    for user, employee in db.execute(
        select(User, Employee)
        .outerjoin(Employee, Employee.id == User.employee_id)
        .where(User.id.in_(ids))
    ).tuples():
        result[user.id] = ChatPerson(
            id=user.id,
            name=(employee.name_en if employee else user.display_name) or "—",
            name_ar=employee.name_ar if employee else None,
            employee_id=user.employee_id,
            position=employee.position if employee else None,
            position_ar=employee.position_ar if employee else None,
        )
    return result


def _file_exists(entry_id: ColumnElement[int] | InstrumentedAttribute[int]) -> ColumnElement[bool]:
    return select(1).where(LedgerChatFile.entry_id == entry_id).exists()


def listing(
    db: Session, user: User, q: str, unread_only: bool, offset: int, limit: int
) -> ChatList:
    _check_actor(db, user)
    latest, draft = aliased(LedgerChatEntry), aliased(LedgerChatEntry)
    count = (
        select(func.count())
        .select_from(LedgerChatEntry)
        .where(_unread(user.id))
        .correlate(LedgerChatThread)
        .scalar_subquery()
    )
    peer_id = case(
        (LedgerChatThread.first_id == user.id, LedgerChatThread.second_id),
        else_=LedgerChatThread.first_id,
    )
    selected = func.coalesce(draft.id, latest.id)
    when = func.coalesce(draft.saved_at, latest.sent_at)
    excerpt = None
    if q:
        match = aliased(LedgerChatEntry)
        excerpt = (
            select(func.substr(match.body, 1, 180))
            .where(
                match.thread_id == LedgerChatThread.id,
                match.sequence.is_not(None),
                match.body.icontains(q, autoescape=True),
            )
            .order_by(match.sequence.desc())
            .limit(1)
            .scalar_subquery()
        )
    snippet = func.substr(func.coalesce(draft.body, latest.body), 1, 180)
    stmt = (
        select(
            LedgerChatThread,
            peer_id,
            count,
            when,
            func.coalesce(excerpt, snippet) if excerpt is not None else snippet,
            _file_exists(selected),
            func.coalesce(draft.book_versions, latest.book_versions) != "{}",
            draft.id.is_not(None),
            func.coalesce(draft.sender_id, latest.sender_id) == user.id,
        )
        .outerjoin(
            latest,
            and_(
                latest.thread_id == LedgerChatThread.id,
                latest.sequence == LedgerChatThread.last_sequence,
            ),
        )
        .outerjoin(
            draft,
            and_(
                draft.thread_id == LedgerChatThread.id,
                draft.sender_id == user.id,
                draft.sequence.is_(None),
                or_(
                    func.trim(draft.body) != "", draft.book_versions != "{}", _file_exists(draft.id)
                ),
            ),
        )
        .where(_participant(user.id), selected.is_not(None))
        .order_by(when.desc(), LedgerChatThread.id.desc())
        .offset(offset)
        .limit(limit + 1)
    )
    if unread_only:
        stmt = stmt.where(count > 0)
    if q and excerpt is not None:
        peers = (
            select(User.id)
            .outerjoin(Employee, Employee.id == User.employee_id)
            .where(person_match(q))
        )
        stmt = stmt.where(
            or_(
                peer_id.in_(peers),
                reference_expression().icontains(q, autoescape=True),
                draft.body.icontains(q, autoescape=True),
                excerpt.is_not(None),
            )
        )
    rows = db.execute(stmt).tuples().all()
    names = people(db, {row[1] for row in rows})
    return ChatList(
        items=[
            ChatRow(
                id=thread.id,
                reference=thread.reference,
                peer=names[peer],
                at=timestamp(at),
                snippet=text,
                has_files=files,
                has_records=links,
                draft=is_draft,
                own=own,
                unread=n,
            )
            for thread, peer, n, at, text, files, links, is_draft, own in rows[:limit]
        ],
        next_offset=offset + limit if len(rows) > limit else None,
        today=organization_today(),
    )


def timestamp(value: datetime) -> datetime:
    return value.replace(tzinfo=UTC)


def author(entry: LedgerChatEntry) -> PostPerson:
    return PostPerson(
        id=entry.sender_id, name=entry.sender_name or "—", name_ar=entry.sender_name_ar
    )


def entry_page(
    db: Session, thread: LedgerChatThread, before: int | None
) -> tuple[list[LedgerChatEntry], int | None]:
    stmt = select(LedgerChatEntry).where(
        LedgerChatEntry.thread_id == thread.id, LedgerChatEntry.sequence.is_not(None)
    )
    if before is not None:
        stmt = stmt.where(LedgerChatEntry.sequence < before)
    rows = list(db.scalars(stmt.order_by(LedgerChatEntry.sequence.desc()).limit(PAGE_SIZE + 1)))
    result = rows[:PAGE_SIZE]
    result.reverse()
    return result, result[0].sequence if len(rows) > PAGE_SIZE else None


def _files(db: Session, entries: list[int]) -> dict[int, list[PostFile]]:
    by_entry: dict[int, list[PostFile]] = defaultdict(list)
    if entries:
        for file in db.scalars(
            select(LedgerChatFile)
            .where(LedgerChatFile.entry_id.in_(entries))
            .order_by(LedgerChatFile.id)
        ):
            by_entry[file.entry_id].append(PostFile.model_validate(file))
    return by_entry


def project_messages(db: Session, user: User, rows: list[LedgerChatEntry]) -> list[ChatMessage]:
    linked = records.RecordProjection(db, user, (entry.book_versions for entry in rows))
    files = _files(db, [entry.id for entry in rows])
    messages = []
    for entry in rows:
        assert entry.sent_at is not None and entry.sequence is not None
        links = linked.links(entry.book_versions)
        messages.append(
            ChatMessage(
                id=entry.id,
                sequence=entry.sequence,
                sender=author(entry),
                body=entry.body,
                at=timestamp(entry.sent_at),
                files=files.get(entry.id, []),
                records=links,
                hidden_records=len(entry.book_versions) - len(links),
            )
        )
    return messages


def transcript(
    db: Session, user: User, thread: LedgerChatThread, before: int | None
) -> ChatTranscript:
    rows, older = entry_page(db, thread, before)
    peer_id = thread.peer_id(user.id)
    peer = db.get(User, peer_id)
    messages = project_messages(db, user, rows)
    return ChatTranscript(
        reference=thread.reference,
        peer=people(db, {peer_id})[peer_id],
        can_send=peer is not None and _allows_send(db, user, peer),
        peer_read=thread.read_through(peer_id),
        read_through=thread.read_through(user.id),
        today=organization_today(),
        items=messages,
        before=older,
    )


def current_draft(db: Session, user: User, thread: LedgerChatThread) -> LedgerChatEntry | None:
    return db.scalar(
        select(LedgerChatEntry).where(
            LedgerChatEntry.thread_id == thread.id,
            LedgerChatEntry.sender_id == user.id,
            LedgerChatEntry.sequence.is_(None),
        )
    )


def draft_read(
    db: Session, user: User, thread: LedgerChatThread, entry: LedgerChatEntry
) -> ChatDraft:
    peer = db.get(User, thread.peer_id(user.id))
    links = (
        records.RecordProjection(db, user, [entry.book_versions], peer).links(entry.book_versions)
        if peer
        else []
    )
    return ChatDraft(
        id=entry.id,
        revision=entry.revision,
        body=entry.body,
        files=_files(db, [entry.id]).get(entry.id, []),
        records=links,
        hidden_records=len(entry.book_versions) - len(links),
    )


def _check_revision(entry: LedgerChatEntry, revision: int) -> None:
    if revision != entry.revision:
        raise ConflictError("CHAT_DRAFT_CHANGED", "Another session changed this draft.")


def save_draft(
    db: Session, user: User, thread: LedgerChatThread, data: ChatDraftWrite
) -> LedgerChatEntry:
    # A debounced write originating before an account switch must not save
    # private text as a different participant, even on the same conversation.
    if data.account_id != user.id:
        raise AppError("FORBIDDEN", "This draft belongs to a different account.", http_status=403)
    peer = _require_recipient(db, user, thread.peer_id(user.id))
    entry = current_draft(db, user, thread)
    if data.draft_id != (entry.id if entry is not None else None):
        raise ConflictError("CHAT_DRAFT_CHANGED", "Another session changed this draft.")
    if entry is None:
        entry = LedgerChatEntry(
            thread_id=thread.id, sender_id=user.id, book_versions={}, revision=0
        )
        db.add(entry)
    _check_revision(entry, data.revision)
    versions = records.pin(db, user, peer, data.book_ids, entry.book_versions)
    entry.body = data.body
    entry.book_versions = versions
    _touch(entry)
    db.flush()
    return entry


def _touch(entry: LedgerChatEntry) -> None:
    entry.revision += 1
    entry.saved_at = utcnow()


def _owned_entry(
    db: Session, user: User, thread: LedgerChatThread, entry_id: int
) -> LedgerChatEntry:
    entry = db.scalar(
        select(LedgerChatEntry).where(
            LedgerChatEntry.id == entry_id,
            LedgerChatEntry.thread_id == thread.id,
            LedgerChatEntry.sender_id == user.id,
        )
    )
    if entry is None:
        raise NotFoundError("CHAT_DRAFT_NOT_FOUND", "Draft not found.")
    return entry


def _write_draft(
    db: Session, user: User, thread: LedgerChatThread, draft_id: int, revision: int
) -> LedgerChatEntry:
    entry = _owned_entry(db, user, thread, draft_id)
    if entry.sequence is not None:
        raise ConflictError("CHAT_DRAFT_CHANGED", "This draft has already been sent.")
    _check_revision(entry, revision)
    _require_recipient(db, user, thread.peer_id(user.id))
    return entry


def send(db: Session, user: User, thread: LedgerChatThread, data: ChatSend) -> None:
    entry = _owned_entry(db, user, thread, data.draft_id)
    _check_revision(entry, data.revision)
    # A retry of a response lost after commit must not send a second message.
    if entry.sequence is not None:
        return
    peer = _require_recipient(db, user, thread.peer_id(user.id))
    projection = records.RecordProjection(db, user, [entry.book_versions], peer)
    if len(projection.links(entry.book_versions)) != len(entry.book_versions):
        raise ValidationFailedError("CHAT_RECORD_RESTRICTED", "A linked Record cannot be shared.")
    if not (
        entry.body.strip()
        or entry.book_versions
        or db.scalar(select(1).where(LedgerChatFile.entry_id == entry.id).limit(1))
    ):
        raise ValidationFailedError("CHAT_EMPTY", "Write a message or add an attachment.")
    sender = people(db, {user.id})[user.id]
    thread.last_sequence += 1
    entry.sequence = thread.last_sequence
    entry.sent_at = utcnow()
    entry.sender_name = sender.name
    entry.sender_name_ar = sender.name_ar


def upload(
    db: Session,
    user: User,
    thread: LedgerChatThread,
    draft_id: int,
    revision: int,
    name: str,
    stream: BinaryIO,
) -> LedgerChatEntry:
    entry = _write_draft(db, user, thread, draft_id, revision)
    if (
        not name
        or len(name) > 255
        or re.search(r"[\\/:\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]", name)
        or Path(name).suffix.lower() not in EXTENSIONS
    ):
        raise ValidationFailedError("POST_FILE_TYPE", "Choose a supported document or image.")
    count, total = db.execute(
        select(func.count(), func.coalesce(func.sum(LedgerChatFile.size), 0)).where(
            LedgerChatFile.entry_id == entry.id
        )
    ).one()
    if count >= 20:
        raise ValidationFailedError("POST_FILE_LIMIT", "Attach up to 20 files per message.")
    remaining = MAX_BYTES - total
    data = stream.read(remaining + 1)
    if not data or len(data) > remaining:
        raise ValidationFailedError(
            "POST_FILE_SIZE", "Choose non-empty files up to 20 MB combined."
        )
    db.add(LedgerChatFile(entry_id=entry.id, name=name, size=len(data), data=data))
    _touch(entry)
    db.flush()
    return entry


def get_file(
    db: Session, user: User, thread_id: int, file_id: int, *, with_data: bool = False
) -> tuple[LedgerChatFile, LedgerChatEntry]:
    get_thread(db, user, thread_id)
    return thread_file(db, thread_id, file_id, draft_author=user.id, with_data=with_data)


def thread_file(
    db: Session,
    thread_id: int,
    file_id: int,
    *,
    draft_author: int | None = None,
    with_data: bool = False,
) -> tuple[LedgerChatFile, LedgerChatEntry]:
    visible: ColumnElement[bool] = LedgerChatEntry.sequence.is_not(None)
    if draft_author is not None:
        visible = or_(visible, LedgerChatEntry.sender_id == draft_author)
    stmt = (
        select(LedgerChatFile, LedgerChatEntry)
        .join(LedgerChatEntry, LedgerChatFile.entry_id == LedgerChatEntry.id)
        .where(
            LedgerChatFile.id == file_id,
            LedgerChatEntry.thread_id == thread_id,
            visible,
        )
    )
    if with_data:
        stmt = stmt.options(undefer(LedgerChatFile.data))
    row = db.execute(stmt).tuples().one_or_none()
    if row is None:
        raise NotFoundError("CHAT_FILE_NOT_FOUND", "Attachment not found.")
    file, entry = row
    return file, entry


def remove_file(
    db: Session, user: User, thread: LedgerChatThread, draft_id: int, revision: int, file_id: int
) -> LedgerChatEntry:
    entry = _write_draft(db, user, thread, draft_id, revision)
    file = db.scalar(
        select(LedgerChatFile).where(
            LedgerChatFile.id == file_id, LedgerChatFile.entry_id == entry.id
        )
    )
    if file is None:
        raise NotFoundError("CHAT_FILE_NOT_FOUND", "Attachment not found.")
    db.delete(file)
    _touch(entry)
    db.flush()
    return entry


def file_event(
    db: Session, user: User, thread_id: int, file_id: int, action: ChatFileAction
) -> None:
    file, entry = get_file(db, user, thread_id, file_id)
    if entry.sequence is None:
        # Checking a draft attachment is not a participant receipt.
        return
    db.add(LedgerChatFileEvent(file_id=file.id, user_id=user.id, action=action))


def file_events(
    db: Session, user: User, thread_id: int, file_id: int, offset: int, limit: int
) -> ChatFileEvents:
    file, entry = get_file(db, user, thread_id, file_id)
    if entry.sequence is None or entry.sender_id != user.id:
        raise NotFoundError("CHAT_FILE_NOT_FOUND", "Attachment not found.")
    events = list(
        db.execute(
            select(
                LedgerChatFileEvent.user_id,
                LedgerChatFileEvent.action,
                LedgerChatFileEvent.occurred_at,
            )
            .where(LedgerChatFileEvent.file_id == file.id)
            .order_by(LedgerChatFileEvent.id.desc())
            .offset(offset)
            .limit(limit + 1)
        ).tuples()
    )
    names = people(db, {row[0] for row in events})
    return ChatFileEvents(
        items=[
            ChatFileEvent(actor=names[actor], action=action, at=timestamp(at))
            for actor, action, at in events[:limit]
        ],
        next_offset=offset + limit if len(events) > limit else None,
    )


def candidate_records(
    db: Session, user: User, thread: LedgerChatThread, q: str, offset: int, limit: int
) -> ChatRecordList:
    return records.candidates(
        db, user, _require_recipient(db, user, thread.peer_id(user.id)), q, offset, limit
    )


def sent_entry(db: Session, thread: LedgerChatThread, entry_id: int) -> LedgerChatEntry:
    entry = db.scalar(
        select(LedgerChatEntry).where(
            LedgerChatEntry.id == entry_id,
            LedgerChatEntry.thread_id == thread.id,
            LedgerChatEntry.sequence.is_not(None),
        )
    )
    if entry is None:
        raise NotFoundError("CHAT_NOT_FOUND", "Message not found.")
    return entry


def linked_record(db: Session, user: User, entry: LedgerChatEntry, book_id: int) -> ChatRecord:
    key = str(book_id)
    if key in entry.book_versions:
        pin = {key: entry.book_versions[key]}
        visible = records.RecordProjection(db, user, [pin]).links(pin)
        if visible:
            return visible[0]
    raise NotFoundError("CHAT_RECORD_RESTRICTED", "Linked Record not available.")
