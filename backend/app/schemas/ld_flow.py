"""Routing-only requests and administrative projections."""

from datetime import datetime
from typing import Literal

from pydantic import BaseModel, Field

from app.db.ld_flow import PostLevel, RestrictedOutcome
from app.schemas._base import ORMBase
from app.schemas.book_post import PostKind, PostPermit, PostPerson


class PostRouteRequest(BaseModel):
    department: str | None = Field(default=None, max_length=128)
    departments: list[str] = Field(default_factory=list, max_length=30)
    recipient_ids: list[int] = Field(default_factory=list, max_length=100)
    level: PostLevel = "general"
    parent_id: int | None = None
    kind: PostKind = "new"
    post_id: int | None = None


class PostRoutePreview(BaseModel):
    department: str | None
    departments: list[str]
    steps: list[PostPerson | None]


class PostFlowAction(BaseModel):
    revision: int = Field(ge=0)
    action: Literal["approve", "return", "reject", "reassign", "remind", "note", "emergency_recall"]
    reason: str = Field(default="", max_length=2000)
    reviewer_id: int | None = None
    all_reviewers: bool = False
    user_ids: list[int] = Field(default_factory=list, max_length=100)
    permits: list[PostPermit] = Field(default_factory=list, max_length=2000)


class PostReshare(BaseModel):
    post_id: int
    file_id: int
    via: int | None = None


class PostFlowException(ORMBase):
    id: int
    ref: str
    department: str | None
    revision: int
    updated_at: datetime
    can_review: bool
    can_reassign: bool
    can_emergency_recall: bool


class PostFlowAudit(ORMBase):
    post_id: int | None
    actor: PostPerson
    recipient: PostPerson
    record_ref: str
    at: datetime
    outcome: RestrictedOutcome
