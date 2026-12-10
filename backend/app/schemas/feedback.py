"""App feedback request and response shapes (``/api/v1/feedback``).

Submitter shapes (``FeedbackMine*``) carry no Owner note, Engineering brief,
related submission id or other user's data by construction: their timeline
kinds exclude ``owner_note`` and they have no field that could hold the rest.
"""

from __future__ import annotations

from datetime import datetime
from typing import Annotated, Literal
from urllib.parse import urlsplit

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StringConstraints,
    field_validator,
    model_validator,
)

from app.core.feedback import (
    BODY_MAX,
    ERROR_MESSAGE_MAX,
    PATH_MAX,
    SUMMARY_MAX,
    ClosureReason,
    FeedbackEventKind,
    FeedbackKind,
    FeedbackStatus,
    is_in_app_path,
)
from app.schemas._base import ORMBase

Summary = Annotated[
    str, StringConstraints(strip_whitespace=True, min_length=1, max_length=SUMMARY_MAX)
]
Body = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=BODY_MAX)]


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


# ─── Requests ──────────────────────────────────────────────────────────────────


class FeedbackCreate(_Strict):
    """A new Feedback submission plus the context the client shows as "Technical details".

    Nothing else is accepted: ``app_commit`` and the User-Agent are server-side.
    """

    kind: FeedbackKind
    summary: Summary
    body: Body
    stops_work: bool = False
    route_pattern: Annotated[str, Field(min_length=1, max_length=PATH_MAX, pattern=r"^/")]
    ui_language: Literal["en", "ar"]
    viewport: Annotated[str, Field(pattern=r"^\d{1,5}x\d{1,5}$")] | None = None
    crash_report_id: Annotated[str, Field(pattern=r"^\d{8}T\d{6}Z$")] | None = None
    error_message: (
        Annotated[
            str,
            StringConstraints(strip_whitespace=True, min_length=1, max_length=ERROR_MESSAGE_MAX),
        ]
        | None
    ) = None


class FeedbackMessageCreate(_Strict):
    """A Submitter message, or the message that must accompany a reopen."""

    body: Body


class FeedbackOwnerMessageCreate(_Strict):
    """A Reply (optionally with an in-app link) or an Owner note."""

    kind: Literal["reply", "owner_note"]
    body: Body
    link_path: str | None = None

    @field_validator("link_path")
    @classmethod
    def _in_app(cls, value: str | None) -> str | None:
        if value is not None and not is_in_app_path(value):
            raise ValueError("link_path must be an in-app path such as /leaves")
        return value

    @model_validator(mode="after")
    def _link_only_on_reply(self) -> FeedbackOwnerMessageCreate:
        if self.link_path is not None and self.kind != "reply":
            raise ValueError("Only a reply can carry link_path")
        return self


class FeedbackStatusChange(_Strict):
    status: FeedbackStatus
    closure_reason: ClosureReason | None = None


class FeedbackRelatedCreate(_Strict):
    other_id: int


class FeedbackBriefCreate(_Strict):
    """An Engineering brief: a GitHub issue link on this repository's host."""

    issue_number: Annotated[int, Field(ge=1)]
    url: Annotated[str, Field(max_length=PATH_MAX)]

    @field_validator("url")
    @classmethod
    def _github(cls, value: str) -> str:
        parts = urlsplit(value)
        if (
            not value.startswith("https://github.com/")
            or parts.scheme != "https"
            or parts.netloc != "github.com"
            or any(ch.isspace() for ch in value)
        ):
            raise ValueError("url must be a https://github.com/ link")
        return value


# ─── Submitter responses ───────────────────────────────────────────────────────


class FeedbackMineItem(ORMBase):
    id: int
    ref: str
    kind: FeedbackKind
    summary: str
    status: FeedbackStatus
    closure_reason: ClosureReason | None
    stops_work: bool
    created_at: datetime
    activity_at: datetime
    unread: bool
    #: Tracked together with another submission; which one is never disclosed.
    tracked_with_related: bool


class FeedbackMineEvent(ORMBase):
    id: int
    kind: Literal["submitter", "reply", "status_change"]
    body: str | None
    link_path: str | None
    from_status: FeedbackStatus | None
    to_status: FeedbackStatus | None
    closure_reason: ClosureReason | None
    #: True for the Submitter's own messages and actions.
    by_submitter: bool
    created_at: datetime


class FeedbackMineDetail(FeedbackMineItem):
    body: str
    events: list[FeedbackMineEvent]
    can_reply: bool
    can_withdraw: bool
    can_reopen: bool


# ─── Owner (Feedback inbox) responses ──────────────────────────────────────────


class FeedbackInboxItem(ORMBase):
    id: int
    ref: str
    kind: FeedbackKind
    summary: str
    status: FeedbackStatus
    closure_reason: ClosureReason | None
    stops_work: bool
    route_pattern: str
    submitter_user_id: int
    submitter_name: str | None
    submitter_name_ar: str | None
    created_at: datetime
    activity_at: datetime
    unread: bool


class FeedbackInboxPage(BaseModel):
    items: list[FeedbackInboxItem]
    total: int


class FeedbackContextRead(BaseModel):
    route_pattern: str
    ui_language: Literal["en", "ar"]
    viewport: str | None
    crash_report_id: str | None
    error_message: str | None
    app_commit: str | None
    user_agent: str | None


class FeedbackInboxEvent(ORMBase):
    id: int
    kind: FeedbackEventKind
    body: str | None
    link_path: str | None
    from_status: FeedbackStatus | None
    to_status: FeedbackStatus | None
    closure_reason: ClosureReason | None
    actor_user_id: int | None
    actor_name: str | None
    actor_name_ar: str | None
    by_submitter: bool
    created_at: datetime


class FeedbackRelatedRead(BaseModel):
    id: int
    ref: str
    summary: str
    status: FeedbackStatus
    closure_reason: ClosureReason | None


class FeedbackBriefRead(ORMBase):
    id: int
    issue_number: int
    url: str
    created_at: datetime


class FeedbackInboxDetail(FeedbackInboxItem):
    body: str
    context: FeedbackContextRead
    events: list[FeedbackInboxEvent]
    related: list[FeedbackRelatedRead]
    briefs: list[FeedbackBriefRead]
