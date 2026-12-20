"""Book Ledger working copy request and read shapes."""

from datetime import datetime
from typing import Literal

from pydantic import BaseModel, Field

from app.db.ld_copies import CopyReviewAction
from app.schemas._base import ORMBase
from app.schemas.book_post import PostPerson

CopyPublishBlocker = Literal["record_changed", "record_pending", "word_session"]


class LedgerCopySource(BaseModel):
    book_id: int
    version_id: int
    version_no: int
    ref: str


class LedgerCopyVersionRead(ORMBase):
    number: int
    size: int
    editor: PostPerson
    created_at: datetime


class LedgerCopyReviewRead(ORMBase):
    action: CopyReviewAction
    actor: PostPerson
    copy_revision: int
    post_revision: int
    created_at: datetime


class LedgerWorkingCopyRead(BaseModel):
    id: int
    source: LedgerCopySource
    can_edit: bool
    can_publish: bool
    publish_blocked: CopyPublishBlocker | None
    linked: bool
    versions: list[LedgerCopyVersionRead]
    reviews: list[LedgerCopyReviewRead]
    published_version_id: int | None
    published_version_no: int | None


class LedgerWorkingCopiesRead(BaseModel):
    post_revision: int
    sources: list[LedgerCopySource]
    copies: list[LedgerWorkingCopyRead]


class LedgerCopyFork(BaseModel):
    book_id: int = Field(gt=0)
    version_id: int = Field(gt=0)
    post_revision: int = Field(gt=0)


class LedgerCopyPublish(BaseModel):
    revision: int = Field(gt=1)
    post_revision: int = Field(gt=0)


class LedgerCopyPublished(BaseModel):
    book_id: int
    version_id: int
    version_no: int
