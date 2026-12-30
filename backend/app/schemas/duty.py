"""Duty-transfer request/result schemas.

``POST /api/v1/duty/transfer`` moves one or more employees, EACH to its own
destination unit/post, and mints a General Book transfer letter (formal intro +
5-col red table + closing) as the audit record. One letter therefore covers a
whole transfer round: several source units, and a different destination per
employee (a swap). Contract is frozen — see the design doc.
"""

from __future__ import annotations

from typing import Annotated, Literal

from pydantic import AwareDatetime, BaseModel, Field

from app.core.duty import DutyUnitName
from app.core.employee_site import EmployeeSite


class DutyTransferMove(BaseModel):
    """One employee's destination. ``to_post`` is optional (unit-only moves)."""

    employee_id: str = Field(min_length=1, max_length=16)  # Employee.id is String(16)
    to_unit: DutyUnitName = Field(min_length=1, max_length=128)
    to_post: str | None = Field(default=None, max_length=128)
    to_site: EmployeeSite | None = Field(
        default=None, description="Null keeps the employee at their current site."
    )


class DutyTransferRequest(BaseModel):
    # Bound the move list and free-text fields so one transfer can't generate a
    # runaway DOCX / DB write (API-02).
    moves: list[DutyTransferMove] = Field(min_length=1, max_length=500)
    # Official-letter metadata — fed into the General Book pipeline.
    recipient_id: int | None = None  # addressee (recipient_name)
    manager_id: int | None = None  # signing manager
    cc: list[str] | None = Field(default=None, max_length=50)  # printed CC names


class DutyTransferResult(BaseModel):
    book_id: int | None = None
    ref: str | None = None
    document_id: int | None = None
    moved: list[str]


DutyCoverMode = Literal["partial", "replacement"]
DutyCoverListState = Literal["open", "ended"]
"""``open``: current and upcoming covers. ``ended``: covers that ended or were cancelled in the last 90 days."""
DutyCoverOutcome = Literal["finished", "returned", "cancelled"]
DutyCoverEventKind = Literal["created", "extended", "returned", "cancelled", "finished"]


class DutyCoverItem(BaseModel):
    """One employee's cover period. Items keep their request order."""

    employee_id: str = Field(min_length=1, max_length=16)
    mode: DutyCoverMode
    whole_days: bool
    starts_at: AwareDatetime
    ends_at: AwareDatetime = Field(
        description="Exclusive requested end, before any overnight carry."
    )
    crew_id: int | None = Field(default=None, gt=0)


class DutyCoverCreate(BaseModel):
    """Assign one or more employees to the same receiving location together.

    Every item is saved, or none is. ``letter`` issues one General Book whose
    table lists the items in request order.
    """

    to_department: str | None = Field(default=None, max_length=128)
    to_unit: DutyUnitName = Field(min_length=1, max_length=128)
    to_post: str | None = Field(default=None, max_length=128)
    items: list[DutyCoverItem] = Field(min_length=1, max_length=100)
    letter: DutyCoverLetterRequest | None = None


class DutyCoverExtend(BaseModel):
    ends_at: AwareDatetime = Field(description="New exclusive requested end.")


class DutyCoverEmployeeRead(BaseModel):
    employee_id: str
    name_en: str
    name_ar: str | None
    home_department: str | None
    home_unit: str | None
    home_post: str | None


class DutyCoverRead(DutyCoverEmployeeRead):
    id: int
    mode: DutyCoverMode
    whole_days: bool
    starts_at: AwareDatetime
    ends_at: AwareDatetime
    requested_end_at: AwareDatetime
    to_department: str | None
    to_unit: str
    to_post: str | None
    crew_id: int | None
    in_home_scope: bool
    in_receiving_scope: bool
    can_manage: bool
    can_issue_letter: bool
    letter_book_id: int | None = Field(
        description="Set when the caller may open or issue the cover letter."
    )
    letter_ref: str | None = Field(
        description="The letter's reference number, with letter_book_id."
    )
    crew_code: str | None = Field(description="Receiving crew code for replacement cover.")
    crew_name_en: str | None = Field(description="Receiving crew's English name, when it has one.")
    crew_name_ar: str | None = Field(description="Receiving crew's Arabic name, when it has one.")
    outcome: DutyCoverOutcome | None = Field(
        description="How an ended cover ended; null while the cover is current or upcoming."
    )
    ended_at: AwareDatetime | None = Field(
        description="When an ended cover stopped: its end, or the cancellation time."
    )


class DutyCoverEventRead(BaseModel):
    """One line of a cover's history; ``finished`` is the automatic end."""

    kind: DutyCoverEventKind
    occurred_at: AwareDatetime
    effective_at: AwareDatetime
    old_ends_at: AwareDatetime | None
    new_ends_at: AwareDatetime
    actor_name: str | None = Field(description="Null for the automatic finish or an unknown user.")


class DutyCoverCrewRead(BaseModel):
    id: int
    code: str
    name_en: str | None
    name_ar: str | None


class DutyCoverLetterRequest(BaseModel):
    recipient_id: int | None = Field(default=None, gt=0)
    manager_id: int | None = Field(default=None, gt=0)
    cc: list[Annotated[str, Field(max_length=256)]] | None = Field(default=None, max_length=50)


class DutyCoverBatchRead(BaseModel):
    covers: list[DutyCoverRead]
    letter: DutyTransferResult | None
