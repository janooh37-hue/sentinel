"""Distinct payloads for participant conversations and audited administration."""

from datetime import date, datetime
from typing import Annotated, Literal

from pydantic import BaseModel, Field

from app.schemas._base import ORMBase
from app.schemas.book_post import PostFile, PostPerson

PositiveId = Annotated[int, Field(gt=0)]
ChatFileAction = Literal["preview", "download"]


class ChatPerson(PostPerson):
    employee_id: str | None
    position: str | None
    position_ar: str | None


class ChatStart(BaseModel):
    recipient_id: PositiveId


class ChatStarted(BaseModel):
    id: int


class ChatUnread(BaseModel):
    count: int


class ChatRow(ORMBase):
    id: int
    reference: str
    peer: ChatPerson
    at: datetime
    snippet: str
    has_files: bool
    has_records: bool
    draft: bool
    own: bool
    unread: int


class ChatList(BaseModel):
    items: list[ChatRow]
    next_offset: int | None
    today: date


class ChatRead(BaseModel):
    through: PositiveId


class ChatRecord(BaseModel):
    book_id: int
    reference: str
    title: str | None
    version_id: int | None
    version_no: int | None


class ChatRecordList(BaseModel):
    items: list[ChatRecord]
    next_offset: int | None


class ChatMessage(ORMBase):
    id: int
    sequence: int
    sender: PostPerson
    body: str
    at: datetime
    files: list[PostFile]
    records: list[ChatRecord]
    hidden_records: int


class ChatTranscript(BaseModel):
    reference: str
    peer: ChatPerson
    can_send: bool
    peer_read: int
    read_through: int
    today: date
    items: list[ChatMessage]
    before: int | None


class ChatDraftWrite(BaseModel):
    account_id: PositiveId
    draft_id: PositiveId | None
    revision: int = Field(ge=0)
    body: str = Field(max_length=4000)
    book_ids: list[PositiveId] = Field(max_length=20)


class ChatDraft(BaseModel):
    id: int
    revision: int
    body: str
    files: list[PostFile]
    records: list[ChatRecord]
    hidden_records: int


class ChatSend(BaseModel):
    draft_id: PositiveId
    revision: int = Field(ge=0)


class ChatFileEventWrite(BaseModel):
    action: ChatFileAction


class ChatFileEvent(ORMBase):
    actor: PostPerson
    action: ChatFileAction
    at: datetime


class ChatFileEvents(BaseModel):
    items: list[ChatFileEvent]
    next_offset: int | None


class ChatOversightRow(ORMBase):
    id: int
    reference: str
    sender: ChatPerson
    recipient: ChatPerson
    at: datetime


class ChatOversightList(BaseModel):
    items: list[ChatOversightRow]
    next_offset: int | None


class ChatOversightOpen(BaseModel):
    before: PositiveId | None = None


class ChatOversightTranscript(BaseModel):
    reference: str
    parties: list[ChatPerson]
    items: list[ChatMessage]
    before: int | None


OversightAction = Literal["conversation", "record", "preview", "download"]


class ChatAuditRow(ORMBase):
    id: int
    actor: str | None
    reference: str
    at: datetime
    first_message: int
    last_message: int
    action: OversightAction
    item_id: int | None


class ChatAuditList(BaseModel):
    items: list[ChatAuditRow]
    next_offset: int | None
