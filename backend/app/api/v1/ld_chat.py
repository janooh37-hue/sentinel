"""Participant-only conversations and separately permissioned Direct oversight."""

from datetime import date
from typing import Annotated
from urllib.parse import quote

from fastapi import APIRouter, Depends, Query, Response, UploadFile

from app.api.deps import require_capability
from app.schemas.ld_chat import (
    ChatAuditList,
    ChatDraft,
    ChatDraftWrite,
    ChatFileEvents,
    ChatFileEventWrite,
    ChatList,
    ChatOversightList,
    ChatOversightOpen,
    ChatOversightTranscript,
    ChatRead,
    ChatRecord,
    ChatRecordList,
    ChatSend,
    ChatStart,
    ChatStarted,
    ChatTranscript,
    ChatUnread,
)
from app.services import ld_chat as chat
from app.services import ld_chat_oversight as oversight

from .book_post import DB, Actor, WriteDB


def _private(response: Response) -> None:
    response.headers["Cache-Control"] = "no-store"


router = APIRouter(
    prefix="/book-post/chat",
    dependencies=[Depends(require_capability("books.ledger")), Depends(_private)],
    tags=["Books Ledger"],
)


def _owner(db: DB, user: Actor) -> None:
    oversight.require_owner(db, user)


_owner_only = [Depends(require_capability("books.routing_admin")), Depends(_owner)]
Search = Annotated[str, Query(max_length=256)]
Offset = Annotated[int, Query(ge=0)]
Limit = Annotated[int, Query(ge=1, le=100)]
Before = Annotated[int | None, Query(gt=0)]
DraftId = Annotated[int, Query(gt=0)]
Revision = Annotated[int, Query(ge=0)]


@router.get("")
def listing(
    db: DB,
    user: Actor,
    q: Search = "",
    unread_only: bool = False,
    offset: Offset = 0,
    limit: Limit = 40,
) -> ChatList:
    return chat.listing(db, user, q.strip(), unread_only, offset, limit)


@router.get("/unread")
def unread(db: DB, user: Actor) -> ChatUnread:
    return ChatUnread(count=chat.unread(db, user))


@router.post("/start")
def start(db: WriteDB, user: Actor, payload: ChatStart) -> ChatStarted:
    return ChatStarted(id=chat.start(db, user, payload.recipient_id).id)


@router.get("/oversight", dependencies=_owner_only)
def oversight_listing(
    db: DB,
    _user: Actor,
    q: Search = "",
    sender: Search = "",
    recipient: Search = "",
    start: date | None = None,
    end: date | None = None,
    offset: Offset = 0,
    limit: Limit = 40,
) -> ChatOversightList:
    return oversight.listing(
        db, q.strip(), sender.strip(), recipient.strip(), start, end, offset, limit
    )


@router.get("/oversight/audit", dependencies=_owner_only)
def oversight_audit(
    db: DB, _user: Actor, q: Search = "", offset: Offset = 0, limit: Limit = 40
) -> ChatAuditList:
    return oversight.audit(db, q.strip(), offset, limit)


@router.post("/oversight/{thread_id}/open", dependencies=_owner_only)
def oversight_open(
    thread_id: int, db: WriteDB, user: Actor, payload: ChatOversightOpen
) -> ChatOversightTranscript:
    return oversight.inspect(db, user, thread_id, payload.before)


@router.post(
    "/oversight/{thread_id}/messages/{entry_id}/records/{book_id}", dependencies=_owner_only
)
def oversight_record(
    thread_id: int, entry_id: int, book_id: int, db: WriteDB, user: Actor
) -> ChatRecord:
    return oversight.open_record(db, user, thread_id, entry_id, book_id)


@router.post("/oversight/{thread_id}/files/{file_id}", dependencies=_owner_only)
def oversight_file(
    thread_id: int, file_id: int, payload: ChatFileEventWrite, db: WriteDB, user: Actor
) -> Response:
    file, _ = chat.thread_file(db, thread_id, file_id, with_data=True)
    response = _attachment(file.name, file.data)
    oversight.log_file(db, user, thread_id, file_id, payload.action)
    return response


@router.get("/{thread_id}/messages")
def messages(thread_id: int, db: DB, user: Actor, before: Before = None) -> ChatTranscript:
    return chat.transcript(db, user, chat.get_thread(db, user, thread_id), before)


@router.post("/{thread_id}/read", status_code=204)
def read(thread_id: int, db: WriteDB, user: Actor, payload: ChatRead) -> None:
    chat.mark_read(db, user, chat.get_thread(db, user, thread_id), payload.through)


@router.get("/{thread_id}/draft")
def draft(thread_id: int, db: DB, user: Actor) -> ChatDraft | None:
    thread = chat.get_thread(db, user, thread_id)
    entry = chat.current_draft(db, user, thread)
    return chat.draft_read(db, user, thread, entry) if entry is not None else None


@router.put("/{thread_id}/draft")
def save_draft(thread_id: int, db: WriteDB, user: Actor, payload: ChatDraftWrite) -> ChatDraft:
    thread = chat.get_thread(db, user, thread_id)
    return chat.draft_read(db, user, thread, chat.save_draft(db, user, thread, payload))


@router.post("/{thread_id}/draft/files", status_code=201)
def upload(
    thread_id: int,
    db: WriteDB,
    user: Actor,
    draft_id: DraftId,
    revision: Revision,
    file: UploadFile,
) -> ChatDraft:
    thread = chat.get_thread(db, user, thread_id)
    entry = chat.upload(db, user, thread, draft_id, revision, file.filename or "", file.file)
    return chat.draft_read(db, user, thread, entry)


@router.delete("/{thread_id}/draft/files/{file_id}")
def remove_file(
    thread_id: int, file_id: int, db: WriteDB, user: Actor, draft_id: DraftId, revision: Revision
) -> ChatDraft:
    thread = chat.get_thread(db, user, thread_id)
    entry = chat.remove_file(db, user, thread, draft_id, revision, file_id)
    return chat.draft_read(db, user, thread, entry)


@router.post("/{thread_id}/send", status_code=204)
def send(thread_id: int, db: WriteDB, user: Actor, payload: ChatSend) -> None:
    chat.send(db, user, chat.get_thread(db, user, thread_id), payload)


@router.get("/{thread_id}/records")
def candidates(
    thread_id: int,
    db: DB,
    user: Actor,
    q: Search = "",
    offset: Offset = 0,
    limit: Limit = 30,
) -> ChatRecordList:
    return chat.candidate_records(
        db, user, chat.get_thread(db, user, thread_id), q.strip(), offset, limit
    )


@router.get("/{thread_id}/messages/{entry_id}/records/{book_id}")
def open_record(thread_id: int, entry_id: int, book_id: int, db: DB, user: Actor) -> ChatRecord:
    entry = chat.sent_entry(db, chat.get_thread(db, user, thread_id), entry_id)
    return chat.linked_record(db, user, entry, book_id)


@router.head("/{thread_id}/files/{file_id}", status_code=204)
def file_access(thread_id: int, file_id: int, db: DB, user: Actor) -> Response:
    chat.get_file(db, user, thread_id, file_id)
    return Response(status_code=204, headers={"Cache-Control": "no-store"})


@router.get("/{thread_id}/files/{file_id}")
def file_bytes(thread_id: int, file_id: int, db: DB, user: Actor) -> Response:
    file, _entry = chat.get_file(db, user, thread_id, file_id, with_data=True)
    return _attachment(file.name, file.data)


def _attachment(name: str, data: bytes) -> Response:
    return Response(
        data,
        media_type="application/octet-stream",
        headers={
            "Content-Disposition": f"attachment; filename*=UTF-8''{quote(name, safe='')}",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
        },
    )


@router.post("/{thread_id}/files/{file_id}/event", status_code=204)
def file_event(
    thread_id: int, file_id: int, db: WriteDB, user: Actor, payload: ChatFileEventWrite
) -> None:
    chat.file_event(db, user, thread_id, file_id, payload.action)


@router.get("/{thread_id}/files/{file_id}/events")
def file_events(
    thread_id: int,
    file_id: int,
    db: DB,
    user: Actor,
    offset: Offset = 0,
    limit: Limit = 40,
) -> ChatFileEvents:
    return chat.file_events(db, user, thread_id, file_id, offset, limit)
