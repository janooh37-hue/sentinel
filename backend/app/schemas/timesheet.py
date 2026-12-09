"""Time-sheet schemas — the grid response and the write payloads.

The read models mirror ``services.timesheet_service``'s dataclasses field for
field. Nothing is dropped: the page reads ``removed`` and ``closed_by`` off the
grid and ``joined_day``, ``left_day``, ``start_confirmed`` and ``notes`` off
every row, so a model that silently omits one disables a feature.

``TimesheetRow.notes`` is ``dict[int, str]`` because the service keys it by day
number; JSON has no integer keys, so it serialises as ``{"9": "no show"}`` and
the page indexes it with ``row.notes[String(day)]``.

Day codes are **not** a ``Literal`` here. ``timesheet_service.CELL_CODES`` is the
one source of truth and it is a runtime set, so the service validates the code
and answers ``TIMESHEET_BAD_CODE`` — a duplicated literal list would drift, and
would replace that message with a generic envelope.
"""

from __future__ import annotations

from datetime import date, datetime
from typing import Literal

from pydantic import BaseModel, Field

from app.schemas._base import ORMBase

#: The two workbooks and the two deliverables, as static types: a mistyped value
#: is refused at the door rather than yielding an empty roster. Neither
#: ``timesheet_service.SHEETS`` nor ``timesheet_xlsx.VARIANTS`` can be spelled as
#: a ``Literal``, so ``test_timesheet_api`` pins these against them.
Sheet = Literal["main", "drivers"]
Variant = Literal["attendance", "statistics"]


class TimesheetIssue(ORMBase):
    """One preflight finding. Blocking stops a download; a warning never does.

    Reported per employee, never nested inside a row: ``warnings`` is recomputed
    live even on a closed month, so an ``employee_id`` here may name someone with
    no row in the same response (a departure, or someone hired after the seal).
    ``stat_overflow`` is about the whole month: its ``employee_id`` is ``""`` and
    ``count`` carries the leave days that did not fit below the post line, so the
    page can say it in either language. ``suggested_post_count`` is the largest
    count that fits all the leave, or ``None`` if even zero posts cannot fit it.
    Both fields are ``None`` for every other kind. ``leave_id`` points to the
    live leave behind an unknown, overlapping or amended leave warning; a
    deleted leave cannot be opened.
    """

    employee_id: str
    kind: str
    detail: str
    count: int | None = None
    suggested_post_count: int | None = None
    leave_id: int | None = None


class TimesheetCellEdit(ORMBase):
    """A persisted manual cell and who set it."""

    code: str
    by: str | None
    at: datetime


class TimesheetRemoved(ORMBase):
    """Someone off this roster, with the designation held in their departure month."""

    employee_id: str
    name_en: str
    end_date: date
    last_day: int
    month: int
    year: int
    designation_id: int | None = None
    designation_en: str | None = None
    designation_ar: str | None = None


class TimesheetRow(ORMBase):
    """One printed row: the identity block, 31 cells, and both statistics."""

    employee_id: str
    row_no: int
    name_en: str
    nationality_en: str | None
    designation_en: str | None
    designation_ar: str | None
    rank_order: int | None
    codes: list[str | None]
    stat_codes: list[str | None]
    stat_block: int
    joined_day: int | None
    left_day: int | None
    start_confirmed: bool
    notes: dict[int, str]
    edits: dict[int, TimesheetCellEdit]
    designation_id: int | None = None


class TimesheetGridResponse(ORMBase):
    """One month of one workbook, live or sealed."""

    year: int
    month: int
    days_in_month: int
    sheet: str
    post_count: int
    rows: list[TimesheetRow]
    blocking: list[TimesheetIssue]
    warnings: list[TimesheetIssue]
    removed: list[TimesheetRemoved]
    closed_at: datetime | None
    closed_by: str | None


class TimesheetDesignationRead(ORMBase):
    """One printable designation from the catalog."""

    id: int
    name_en: str
    name_ar: str
    rank_order: int
    sheet: str
    active: bool
    system_key: str | None


class TimesheetDesignationCreate(BaseModel):
    """A user-created catalog designation."""

    name_en: str = Field(min_length=1, max_length=128)
    name_ar: str = Field(min_length=1, max_length=128)
    sheet: Sheet


class TimesheetDesignationUpdate(BaseModel):
    """The two printable names changed by a catalog rename."""

    name_en: str = Field(min_length=1, max_length=128)
    name_ar: str = Field(min_length=1, max_length=128)


class TimesheetRosterAssignmentWrite(BaseModel):
    """One employee's designation from an effective month onward."""

    employee_id: str = Field(min_length=1, max_length=16)
    designation_id: int | None


class TimesheetRosterBatch(BaseModel):
    """A non-empty atomic month roster update."""

    assignments: list[TimesheetRosterAssignmentWrite] = Field(min_length=1)


class TimesheetDesignationOrder(BaseModel):
    """The full designation catalog in its new order — every id, exactly once."""

    ids: list[int]


class TimesheetCellUpdate(BaseModel):
    """Force one cell. ``code: null`` clears it back to the derived value."""

    employee_id: str
    day: int = Field(ge=1, le=31)
    code: str | None = None
    note: str | None = None


class TimesheetPeriodPatch(BaseModel):
    """The month's contracted post count."""

    post_count: int | None = Field(default=None, ge=0)


class TimesheetStartAckRequest(BaseModel):
    """Accept a mid-month joiner's starting point. Changes no cell."""

    employee_id: str


__all__ = [
    "Sheet",
    "TimesheetCellEdit",
    "TimesheetCellUpdate",
    "TimesheetDesignationCreate",
    "TimesheetDesignationOrder",
    "TimesheetDesignationRead",
    "TimesheetDesignationUpdate",
    "TimesheetGridResponse",
    "TimesheetIssue",
    "TimesheetPeriodPatch",
    "TimesheetRemoved",
    "TimesheetRosterAssignmentWrite",
    "TimesheetRosterBatch",
    "TimesheetRow",
    "TimesheetStartAckRequest",
    "Variant",
]
