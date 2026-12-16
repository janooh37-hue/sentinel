"""App feedback request and response shapes (``/api/v1/feedback``).

Submitter shapes (``FeedbackMine*``) carry no Owner note, Engineering brief,
related submission id or other user's data by construction: their timeline
kinds exclude ``owner_note`` and they have no field that could hold the rest.
"""

from __future__ import annotations

from datetime import datetime
from typing import Annotated, Literal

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
    SOLUTION_ANSWER_MAX,
    SOLUTION_QUESTION_MAX,
    SUMMARY_MAX,
    ClosureReason,
    FeedbackCategory,
    FeedbackEventKind,
    FeedbackKind,
    FeedbackPriority,
    FeedbackSolutionKind,
    FeedbackStatus,
    is_in_app_path,
)
from app.schemas._base import ORMBase

Summary = Annotated[
    str, StringConstraints(strip_whitespace=True, min_length=1, max_length=SUMMARY_MAX)
]
Body = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=BODY_MAX)]


RequestId = Annotated[
    str, Field(pattern=r"^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$")
]
Version = Annotated[int, Field(ge=1)]


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


_SolutionQuestion = Annotated[
    str, StringConstraints(strip_whitespace=True, min_length=1, max_length=SOLUTION_QUESTION_MAX)
]
_SolutionAnswer = Annotated[
    str, StringConstraints(strip_whitespace=True, min_length=1, max_length=SOLUTION_ANSWER_MAX)
]


class _FeedbackSolutionText(ORMBase):
    question_en: _SolutionQuestion
    question_ar: _SolutionQuestion
    answer_en: _SolutionAnswer
    answer_ar: _SolutionAnswer


# ─── Requests ──────────────────────────────────────────────────────────────────


class FeedbackCreate(_Strict):
    """A new Feedback submission plus the context the client shows as "Technical details".

    Nothing else is accepted: ``app_commit`` and the User-Agent are server-side.
    """

    kind: FeedbackKind
    summary: Summary
    category: FeedbackCategory = "general"
    request_id: RequestId | None = None
    images: list[Annotated[str, Field(max_length=2_796_227)]] = Field(
        default_factory=list, max_length=2
    )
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
    request_id: RequestId | None = None
    version: Version


class FeedbackOwnerMessageCreate(_Strict):
    """A Reply (optionally with an in-app link) or an Owner note."""

    kind: Literal["reply", "owner_note"]
    body: Body
    request_id: RequestId | None = None
    version: Version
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


class FeedbackVersion(_Strict):
    version: Version


class FeedbackSolutionPublish(_FeedbackSolutionText, FeedbackVersion):
    confirmed: Literal[True]

    @field_validator("confirmed", mode="before")
    @classmethod
    def _require_confirmation(cls, value: object) -> Literal[True]:
        if value is not True:
            raise ValueError("Confirmation must be true")
        return value


class FeedbackTarget(FeedbackVersion):
    id: Annotated[int, Field(ge=1, le=9_007_199_254_740_991)]


class FeedbackStatusChange(FeedbackVersion):
    status: FeedbackStatus
    closure_reason: ClosureReason | None = None
    related: list[FeedbackTarget] = Field(default_factory=list, max_length=100)


class FeedbackTriage(FeedbackVersion):
    priority: FeedbackPriority
    category: FeedbackCategory


class FeedbackSavedReplyCreate(_Strict):
    title: Summary
    body_en: Body
    body_ar: Body


class FeedbackSavedReplyRead(ORMBase):
    id: int
    title: str
    body_en: str
    body_ar: str


class FeedbackRelatedCreate(_Strict):
    other_id: int


class FeedbackBriefCreate(_Strict):
    """An Engineering brief: a GitHub issue link on this repository's host."""

    issue_number: Annotated[int, Field(ge=1, le=9_007_199_254_740_991)]
    url: Annotated[str, Field(max_length=PATH_MAX)]

    @model_validator(mode="after")
    def _github(self) -> FeedbackBriefCreate:
        if self.url != f"https://github.com/janooh37-hue/sentinel/issues/{self.issue_number}":
            raise ValueError("Enter the GitHub issue URL matching this issue number")
        return self


# ─── Submitter responses ───────────────────────────────────────────────────────


class FeedbackMineItem(ORMBase):
    category: FeedbackCategory
    version: int
    confirmed_at: datetime | None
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
    images: list[str]
    body: str
    events: list[FeedbackMineEvent]
    can_reply: bool
    can_withdraw: bool
    can_reopen: bool


class FeedbackSolutionRead(_FeedbackSolutionText):
    id: int
    kind: FeedbackSolutionKind


# ─── Owner (Feedback inbox) responses ──────────────────────────────────────────


class FeedbackInboxItem(ORMBase):
    category: FeedbackCategory
    priority: FeedbackPriority
    version: int
    first_response_at: datetime | None
    waiting_since: datetime | None
    confirmed_at: datetime | None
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


class FeedbackOverview(BaseModel):
    new: int
    awaiting_response: int
    overdue: int
    resolved: int


class FeedbackInboxPage(BaseModel):
    overview: FeedbackOverview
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
    version: int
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


class FeedbackSolutionOwnerRead(_FeedbackSolutionText):
    published: bool


class FeedbackInboxDetail(FeedbackInboxItem):
    images: list[str]
    body: str
    context: FeedbackContextRead
    events: list[FeedbackInboxEvent]
    related: list[FeedbackRelatedRead]
    briefs: list[FeedbackBriefRead]
    solution: FeedbackSolutionOwnerRead | None = None
