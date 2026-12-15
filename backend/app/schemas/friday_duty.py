"""Friday duty: current proposals, weekly edits and issued snapshots."""

from datetime import date, datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

from app.schemas._base import ORMBase

Group = Literal["A", "B"]
Status = Literal["work", "off", "annual", "leave", "rest", "unassigned"]


class FridayMemberWrite(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    employee_id: str = Field(min_length=1, max_length=16)
    group: Group | None
    branch: str | None = Field(default=None, max_length=128)


class FridayGroupsWrite(BaseModel):
    token: str
    members: list[FridayMemberWrite]


class FridayEdit(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    employee_id: str = Field(min_length=1, max_length=16)
    working: bool | None = None
    post: str | None = Field(default=None, max_length=128)
    branch: str | None = Field(default=None, max_length=128)


class FridayWrite(BaseModel):
    token: str
    rows: list[FridayEdit]
    finalize: bool = False


class FridayPerson(BaseModel):
    employee_id: str
    name_ar: str
    name_en: str
    position_ar: str
    position_en: str
    department: str
    duty_post: str
    group: Group | None
    group_branch: str | None
    branch: str
    post: str
    status: Status
    cover: bool
    recent_count: int
    changes: list[
        Literal["new", "location", "leave", "returned", "consecutive", "override", "assignment"]
    ]
    edit: FridayEdit


class FridayWeek(ORMBase):
    day: date
    group: Group
    state: Literal["proposal", "draft", "final"]
    revision: int
    token: str
    editable: bool
    saved_by: str | None
    saved_at: datetime | None
    rows: list[FridayPerson]
    removed_ids: list[str]
    holiday: bool = False


class FridaySummary(ORMBase):
    day: date
    group: Group
    state: Literal["proposal", "draft", "final"]
    revision: int
    working: int
    annual: int
    holiday: bool = False
    saved_by: str | None
    saved_at: datetime | None


class FridaySchedule(BaseModel):
    employee_id: str
    day: date
    status: Status
    cover: bool
    post: str
    finalized: bool


class FridayOverview(BaseModel):
    today: date
    upcoming: date
    weeks: list[FridaySummary]
    assignments: list[FridaySchedule]
