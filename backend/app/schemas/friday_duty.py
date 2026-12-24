"""Friday duty: current proposals, weekly edits and issued snapshots."""

from datetime import date, datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

from app.schemas._base import ORMBase

Group = Literal["A", "B"]
Status = Literal["work", "off", "annual", "leave", "rest", "unassigned"]
#: Why someone from the other group works. Only cover earns the next two Fridays off.
Reason = Literal["cover", "penalty"]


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
    reason: Reason | None = None
    post: str | None = Field(default=None, max_length=128)
    branch: str | None = Field(default=None, max_length=128)


class FridayWrite(BaseModel):
    token: str
    rows: list[FridayEdit]
    finalize: bool = False


class FridayAttendance(BaseModel):
    """``missing`` is a verified lack of scans; ``pending`` cannot be judged yet."""

    state: Literal["present", "missing", "leave", "pending"]
    first_in: str | None = None
    final_out: str | None = None
    late_minutes: int = 0
    early_exit_minutes: int = 0


class FridayGroupMove(BaseModel):
    from_group: Group | None
    to_group: Group | None
    day: date
    saved_by: str


class EmployeeFridayRead(BaseModel):
    """An issued Friday on one employee's calendar. The reason stays on the roster."""

    status: Status
    attendance: FridayAttendance | None = None


class FridayPerson(BaseModel):
    employee_id: str
    name_ar: str
    name_en: str
    position_ar: str
    position_en: str
    #: Place in the timesheet's designation order, highest first. Only editable rosters have it.
    rank: int | None = None
    #: The timesheet designation behind that rank; it can differ from the printed position.
    designation_ar: str | None = None
    designation_en: str | None = None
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
        Literal[
            "new", "location", "leave", "returned", "consecutive", "override", "assignment", "rest"
        ]
    ]
    edit: FridayEdit
    #: Scanned on a finished Friday, or already recorded on duty there. Either keeps
    #: the person on duty whoever's turn it was, until a manager takes them off.
    on_record: bool = False
    #: Read live for roster managers, never stored in an issued copy.
    attendance: FridayAttendance | None = None
    group_history: list[FridayGroupMove] = Field(default_factory=list)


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
    #: The Friday has passed, so issuing it records who was on duty.
    recording: bool = False
    #: Recording also creates register cases. Fridays before attendance began have none.
    in_register: bool = False


class FridaySummary(ORMBase):
    day: date
    group: Group
    state: Literal["proposal", "draft", "final"]
    revision: int
    working: int
    annual: int
    holiday: bool = False
    recording: bool = False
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
