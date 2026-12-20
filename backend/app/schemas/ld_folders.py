"""Folder operations and their permission-filtered projections."""

from datetime import datetime
from typing import Annotated, Literal

from pydantic import BaseModel, Field, PositiveInt, StringConstraints, model_validator

from app.schemas._base import ORMBase
from app.schemas.book import BookFolderCreate, BookFolderUpdate

FolderKind = Literal["record", "post"]
Department = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=128)]


class RecordSubfolderCreate(BookFolderCreate):
    parent_id: PositiveInt


class PostFolderCreate(BookFolderUpdate):
    department: Department
    parent_id: PositiveInt | None = None


class FolderMove(BaseModel):
    parent_id: PositiveInt | None


class FolderDelete(BaseModel):
    # A null destination removes associations; it never deletes the item itself.
    destination_id: PositiveInt | None


class PostFolderRead(BaseModel):
    id: int
    name: str
    parent_id: int | None
    count: int
    can_file: bool
    restricted: bool


class FolderDepartmentRead(BaseModel):
    department: str
    name: str
    name_ar: str | None
    can_manage: bool
    can_make_rules: bool
    folders: list[PostFolderRead]


class PostFolderPerson(BaseModel):
    id: int
    name: str
    name_ar: str | None


class PostFolderAudience(BaseModel):
    user_ids: Annotated[list[PositiveInt], Field(min_length=1)] | None


class PostFolderAudienceRead(BaseModel):
    user_ids: list[int] | None
    can_inherit: bool
    people: list[PostFolderPerson]


class FolderBatchSelection(BaseModel):
    ids: list[PositiveInt] = Field(min_length=1, max_length=100)


class FolderBatch(FolderBatchSelection):
    folder_id: PositiveInt
    remove: bool = False


class FolderChoice(BaseModel):
    id: int
    department: str | None
    department_name: str | None = None
    department_name_ar: str | None = None
    team: bool | None = None
    names: list[str]
    eligible: int
    filed: int


class FolderBatchResult(BaseModel):
    changed: int
    unchanged: int
    skipped: int


RuleField = Literal[
    "sender",
    "recipient",
    "department",
    "designation",
    "subject",
    "keywords",
    "record_type",
    "reference",
    "confidentiality",
    "priority",
    "has_attachment",
    "status",
]


class FolderCondition(BaseModel):
    field: RuleField
    value: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=256)]

    @model_validator(mode="after")
    def valid_value(self) -> "FolderCondition":
        choices = {
            "confidentiality": {"general", "personal", "secret", "directed"},
            "priority": {"normal", "high"},
            "has_attachment": {"yes", "no"},
            "status": {
                "none",
                "pending",
                "approved",
                "rejected",
                "returned",
                "unsent",
                "sent",
                "confirmed",
                "voided",
                "released",
                "recalled",
                "unassigned",
                "assigned",
                "in_progress",
                "completed",
                "archived",
            },
        }
        if self.field in choices and self.value not in choices[self.field]:
            raise ValueError("Select a supported value for this condition.")
        return self


class FolderRuleWrite(BookFolderUpdate):
    department: Department | None = None
    enabled: bool = True
    mode: Literal["all", "any"] = "all"
    conditions: list[FolderCondition] = Field(min_length=1, max_length=12)
    folder_ids: list[PositiveInt] = Field(min_length=1, max_length=20)


class FolderRuleRead(FolderRuleWrite, ORMBase):
    id: int
    folder_ids: list[PositiveInt] = Field(max_length=20)
    can_edit: bool
    invalidated_at: datetime | None
    notice_unread: bool


class FolderRuleSample(BaseModel):
    reference: str | None
    subject: str | None


class FolderRulePreview(BaseModel):
    count: int
    additions: int
    sample: list[FolderRuleSample]
    token: str


class FolderRuleApply(BaseModel):
    token: str = Field(pattern=r"^[0-9a-f]{64}$")


class FolderRuleApplied(BaseModel):
    added: int


class FolderNoticeReceipt(ORMBase):
    id: PositiveInt
    invalidated_at: datetime
