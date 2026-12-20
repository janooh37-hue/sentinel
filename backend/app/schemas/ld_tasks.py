"""Server-authorized work actions and bulk outcomes."""

from datetime import datetime
from typing import Annotated, Literal, Self

from pydantic import BaseModel, Field, model_validator

from app.db.ld_tasks import TaskState
from app.schemas._base import ORMBase
from app.schemas.book_post import PostPerson

TaskAction = Literal["claim", "assign", "start", "complete", "archive", "restore", "reopen"]
BulkAction = Literal[
    "read", "unread", "archive", "restore", "complete", "archive_department", "restore_department"
]
BulkReason = Literal["unavailable", "not_permitted", "open_required", "no_change"]
PositiveId = Annotated[int, Field(gt=0)]
Department = Annotated[str, Field(min_length=1, max_length=128)]


class LedgerDepartmentWork(ORMBase):
    department: str
    state: TaskState
    revision: int
    handler: PostPerson | None
    completed_by: PostPerson | None
    completed_at: datetime | None
    archived_at: datetime | None
    latest_post_id: int | None
    actions: list[TaskAction]
    candidates: list[PostPerson]


class LedgerWorkRead(BaseModel):
    departments: list[LedgerDepartmentWork]
    personal_archive_action: Literal["archive", "restore"] | None


class LedgerWorkAction(BaseModel):
    department: Department
    revision: int = Field(ge=1)
    action: TaskAction
    handler_id: PositiveId | None = None

    @model_validator(mode="after")
    def check_handler(self) -> Self:
        if (self.action == "assign") != (self.handler_id is not None):
            raise ValueError("Assignment requires a handler; other actions do not accept one.")
        return self


class LedgerPersonalArchive(BaseModel):
    value: bool


class LedgerBulkSelection(BaseModel):
    kind: Literal["record", "post"]
    ids: list[PositiveId] = Field(min_length=1, max_length=100)
    department: Department | None = None


class LedgerBulkRequest(LedgerBulkSelection):
    action: BulkAction


class LedgerBulkOptions(BaseModel):
    actions: list[BulkAction]


class LedgerBulkSkip(BaseModel):
    id: int
    reason: BulkReason


class LedgerBulkResult(BaseModel):
    changed: list[int]
    skipped: list[LedgerBulkSkip]
