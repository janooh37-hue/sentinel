from __future__ import annotations

from datetime import date, datetime
from typing import Final, Literal, get_args

from pydantic import BaseModel

from app.core.employee_site import EmployeeSite
from app.schemas._base import ORMBase

# Duty events shown in employee timelines; baseline and manual_change are not.
DutyLocationEventType = Literal[
    "initial_placement", "transfer", "service_end", "transfer_out", "reinstatement"
]
DUTY_LOCATION_EVENT_TYPES: Final[tuple[str, ...]] = get_args(DutyLocationEventType)
EmployeeActivityKind = Literal[
    "document",
    "leave",
    "violation",
    "ledger",
    "duty_location",
    "duty_cover",
    "status",
    "id_change",
    "employee_added",
]
# `employee_status_events.kind` / `.source` — see EmployeeStatusEvent.
StatusEventKind = Literal["changed", "scheduled", "scheduled_cancelled", "applied", "imported"]
StatusEventSource = Literal["manual", "resignation_letter", "scheduler", "backfill"]


DutyCoverActivityKind = Literal["created", "extended", "returned", "cancelled", "finished"]


class DutyCoverActivityRead(ORMBase):
    """The cover's two postings and the dates recorded at this lifecycle event."""

    event_kind: DutyCoverActivityKind
    home_department: str | None = None
    home_unit: str | None = None
    home_post: str | None = None
    to_department: str | None = None
    to_unit: str
    to_post: str | None = None
    effective_at: datetime
    starts_at: datetime
    old_ends_at: datetime | None = None
    new_ends_at: datetime


class EmployeeActivityItemRead(ORMBase):
    kind: EmployeeActivityKind
    source_id: int
    target_id: int
    occurred_at: datetime
    employee_id: str
    employee_name_en: str
    employee_name_ar: str | None = None
    title: str
    detail: str | None = None
    status: str | None = None
    days: int | None = None
    direction: str | None = None
    channel: str | None = None
    reference: str

    event_type: DutyLocationEventType | None = None
    from_department: str | None = None
    from_unit: str | None = None
    from_post: str | None = None
    to_department: str | None = None
    to_unit: str | None = None
    to_post: str | None = None
    from_site: EmployeeSite | None = None  # both only when the move changed site
    to_site: EmployeeSite | None = None
    reason: str | None = None
    duty_cover: DutyCoverActivityRead | None = None

    # kind == "status" only.
    from_status: str | None = None
    to_status: str | None = None
    effective_date: date | None = None
    site: str | None = None
    return_date: date | None = None
    status_event_kind: StatusEventKind | None = None
    status_source: StatusEventSource | None = None
    # Recorder for duty_cover, status, id_change and employee_added events.
    actor_name: str | None = None
    # kind == "employee_added" only: the employee's date of joining, if set.
    joining_date: date | None = None


class EmployeeActivityListRead(BaseModel):
    items: list[EmployeeActivityItemRead]
    total: int
    limit: int
    offset: int
