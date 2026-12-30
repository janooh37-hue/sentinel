"""Internal correspondence is separate from both official Records and Outlook."""

from datetime import datetime
from typing import Literal

from pydantic import BaseModel, Field

from app.db.ld_flow import PostLevel, PostPriority, PostState
from app.schemas._base import ORMBase

PostKind = Literal["new", "reply", "reply_all", "forward"]
SendPurpose = Literal["info", "action", "reply", "circulate"]
# Record level (Book.confidentiality).
BookConfidentiality = Literal["general", "personal", "secret", "directed"]


class PostPerson(BaseModel):
    id: int
    name: str
    name_ar: str | None
    position: str | None = None
    position_ar: str | None = None


class PostFile(ORMBase):
    id: int
    name: str
    size: int


class PostLink(BaseModel):
    book_id: int | None
    version_id: int | None
    ref: str | None
    subject: str | None
    access: Literal["full", "limited", "restricted"]


class PostPermit(BaseModel):
    book_id: int
    version_id: int
    user_id: int


class PostWarning(PostPermit):
    eligible: bool


class PostDraft(BaseModel):
    subject: str = Field(max_length=512)
    body_html: str = Field(max_length=100_000)
    recipient_ids: list[int] = Field(max_length=100)
    book_ids: list[int] = Field(max_length=20)
    kind: PostKind
    parent_id: int | None
    revision: int = Field(ge=0)
    department: str | None = Field(default=None, max_length=128)
    departments: list[str] = Field(default_factory=list, max_length=30)
    level: PostLevel = "general"
    priority: PostPriority = "normal"


class PostSend(BaseModel):
    revision: int
    permits: list[PostPermit] = Field(max_length=2000)


class PostRecall(BaseModel):
    user_ids: list[int] = Field(max_length=100)


class PostDone(BaseModel):
    value: bool


class PostRecord(BaseModel):
    """The official Record this correspondence delivers, sent from Records."""

    book_id: int | None  # None when the reader cannot open the Record.
    ref: str | None
    # Defaults when the reader cannot open the Record.
    confidentiality: BookConfidentiality = "general"
    urgent: bool = False
    purpose: SendPurpose
    # The sender's own progress; zero for everyone else.
    recipients: int = 0
    opened: int = 0
    done: int = 0


class PostSource(BaseModel):
    post_id: int | None


class PostRow(ORMBase):
    id: int
    ref: str | None
    subject: str
    sender: PostPerson
    recipients: list[PostPerson]
    kind: PostKind
    parent_id: int | None
    parent_ref: str | None
    updated_at: datetime
    read_at: datetime | None
    done_at: datetime | None
    revoked: bool
    has_files: bool
    preview: str
    revision: int
    department: str | None = None
    departments: list[str] = Field(default_factory=list)
    level: PostLevel = "general"
    priority: PostPriority = "normal"
    state: PostState = "released"
    reviewer_id: int | None = None
    previous: bool = False
    record: PostRecord | None = None


class PostList(BaseModel):
    items: list[PostRow]
    total: int
    unread: int


class PostMessage(PostRow):
    body_html: str
    files: list[PostFile]
    links: list[PostLink]


class PostOpening(ORMBase):
    viewed_at: datetime
    document: bool
    book_ref: str | None


class PostTrack(ORMBase):
    post_id: int
    ref: str
    sender: PostPerson
    recipient: PostPerson
    parent_id: int | None
    kind: PostKind
    sent_at: datetime
    read_at: datetime | None
    done_at: datetime | None
    revoked_at: datetime | None
    views: list[PostOpening]
    note: str | None
    can_recall: bool


class PostRouteEvent(ORMBase):
    action: str
    actor: PostPerson | None
    at: datetime
    revision: int
    reason: str | None


class PostRouteVersion(ORMBase):
    revision: int
    actor: PostPerson
    at: datetime
    subject: str
    body_html: str
    recipients: list[PostPerson]
    departments: list[str]
    level: PostLevel
    priority: PostPriority
    files: list[PostFile]
    links: list[PostLink]


class PostRouteNote(ORMBase):
    actor: PostPerson
    at: datetime
    body: str


class PostRoute(BaseModel):
    steps: list[PostPerson | None]
    holder: PostPerson | None
    recall_holder: PostPerson | None
    events: list[PostRouteEvent]
    versions: list[PostRouteVersion]
    notes: list[PostRouteNote]
    original_revision: int | None
    note_targets: list[PostPerson]
    reminder_targets: list[PostPerson]


class PostPermissions(BaseModel):
    edit: bool = False
    approve: bool = False
    approval_blocked: bool = False
    lower_level: bool = False
    return_for_correction: bool = False
    reject: bool = False
    recall: bool = False
    remind: bool = False
    note: bool = False
    reassign: bool = False
    emergency_recall: bool = False
    mark_done: bool = False


class PostReplyAudience(BaseModel):
    recipient_ids: list[int] = Field(default_factory=list)
    departments: list[str] = Field(default_factory=list)
    can_reply: bool = False
    can_reply_all: bool = False
    can_forward: bool = False


class PostDetail(PostMessage):
    history: list[PostMessage]
    tracking: list[PostTrack]
    routing: PostRoute | None = None
    permissions: PostPermissions = Field(default_factory=PostPermissions)
    target_recipients: list[PostPerson] = Field(default_factory=list)
    reply: PostReplyAudience = Field(default_factory=PostReplyAudience)


PostNoticeKind = Literal[
    "new",
    "opened",
    "forward",
    "reply",
    "done",
    "unassigned",
    "review",
    "reviewed",
    "returned",
    "rejected",
    "reminder",
    "vacancy",
]


class PostNoticeRead(ORMBase):
    id: int
    kind: PostNoticeKind
    url: str
    created_at: datetime


class PostNotices(BaseModel):
    items: list[PostNoticeRead]
    total: int
    has_earlier: bool


class PostSeen(BaseModel):
    ids: list[int] = Field(max_length=100)
