"""Schemas for the employee detail aggregate endpoint (TAMM redesign §6.6a).

Returned by ``GET /api/v1/employees/{id}/detail`` so the Employee Detail page
can render its hero card, stats strip, and tabbed history in a single request.

Field names mirror the actual ORM column names (e.g. ``Document.template_id``
not ``form_key``; ``Violation.date`` not ``occurred_at``) so ``model_validate``
works directly on a SQLAlchemy row.
"""

from __future__ import annotations

from datetime import date as date_t
from datetime import datetime
from typing import Literal

from pydantic import BaseModel, Field

from app.core.employee_site import EmployeeSite
from app.schemas._base import ORMBase
from app.schemas.employee import EmployeeRead
from app.schemas.employee_activity import (
    DutyCoverActivityRead,
    DutyLocationEventType,
    StatusEventKind,
    StatusEventSource,
)
from app.schemas.employee_completeness import CompletenessRead
from app.schemas.linked_document import LinkedDocumentRead
from app.schemas.notify import NotifyMessageRead as NotifyMessageRead


class EmployeeStatsRead(BaseModel):
    documents: int
    leaves_taken_days: int
    leaves_allowed_days: int
    violations: int
    #: Days marked absent in the current calendar year — the record-side count,
    #: scoped like ``leaves_taken_days`` so the figures stay comparable. ``None``
    #: when the viewer's workforce scope does not cover the employee.
    absence_days: int | None
    ledger_count: int
    tenure_years: float


class RecentDocumentRead(ORMBase):
    id: int
    template_id: str
    ref_number: str
    created_at: datetime
    book_id: int | None = None
    approval_state: str | None = None


class RecentLeaveRead(ORMBase):
    id: int
    leave_type: str
    start_date: date_t
    end_date: date_t
    days: int
    status: str
    linked_documents: list[LinkedDocumentRead] = Field(default_factory=list)


class RecentViolationRead(ORMBase):
    id: int
    date: date_t
    violation_type: str
    status: str
    description: str | None = None
    linked_documents: list[LinkedDocumentRead] = Field(default_factory=list)


class RecentAbsenceRead(ORMBase):
    id: int
    date: date_t
    note: str | None = None


class RecentLedgerRead(ORMBase):
    id: int
    subject: str
    direction: str
    counterparty: str | None = None
    created_at: datetime


class ActivityItemRead(ORMBase):
    when: datetime
    kind: Literal[
        "document",
        "leave",
        "violation",
        "ledger",
        "absence",
        "duty_location",
        "duty_cover",
        "status",
    ]
    summary: str
    ref_id: int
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
    # kind == "status" only (see EmployeeStatusEvent).
    from_status: str | None = None
    to_status: str | None = None
    effective_date: date_t | None = None
    site: str | None = None
    return_date: date_t | None = None
    status_event_kind: StatusEventKind | None = None
    status_source: StatusEventSource | None = None
    actor_name: str | None = None


class EmployeeDetailRead(BaseModel):
    employee: EmployeeRead
    stats: EmployeeStatsRead
    recent_documents: list[RecentDocumentRead]
    recent_leaves: list[RecentLeaveRead]
    recent_violations: list[RecentViolationRead]
    recent_absences: list[RecentAbsenceRead]
    recent_ledger: list[RecentLedgerRead]
    recent_activity: list[ActivityItemRead]
    recent_sms: list[NotifyMessageRead]
    missing_fields: list[str]
    completeness: CompletenessRead
