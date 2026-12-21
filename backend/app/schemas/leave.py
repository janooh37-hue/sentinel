"""Leave schemas."""

from __future__ import annotations

from datetime import date, datetime
from typing import Literal

from pydantic import BaseModel, Field, field_validator

from app.schemas._base import ORMBase
from app.schemas.book import GenerateAttachmentSpec
from app.schemas.linked_document import LinkedDocumentRead

# Canonical status values. "Generated" was retired by migration 0034 (old rows
# became Approved). Completed is National-Service-only and is set by the
# certificate endpoint, never accepted in a PATCH (lifecycle enforces this).
LeaveStatus = Literal["Pending", "Approved", "Rejected", "Cancelled", "Completed"]


class LeaveCreate(BaseModel):
    """POST /leaves — manual record creation (v1: National Service only).

    status / days are server-derived (lifecycle birth status; inclusive day
    span); doc_path/certificate_path are never client-settable.
    """

    employee_id: str
    leave_type: str = Field(min_length=1)
    start_date: date
    end_date: date
    notes: str | None = None


class LeaveUpdate(BaseModel):
    """PATCH payload. Dates are accepted only where the lifecycle allows date
    edits (request kinds and National Service while Pending). A date change
    also writes a new version of the owning record's form."""

    status: LeaveStatus | None = None
    notes: str | None = None
    start_date: date | None = None
    end_date: date | None = None
    # Per-decision employee-notification choice. True/False is the operator's
    # explicit choice for this status change; None applies the event default
    # (`msgdefault.<event>`). The UI exposes the switch on Approve only, so
    # Reject/Cancel send None and follow their event's automatic on/off.
    notify_employee: bool | None = None


class LeaveAmend(BaseModel):
    """POST /leaves/{id}/amend — post-approval date change (request kinds).

    ``start_date`` omitted keeps the current start. The reason is required: it
    is sent to the employee in the notification.
    """

    start_date: date | None = None
    end_date: date
    reason: str = Field(min_length=1)

    @field_validator("reason")
    @classmethod
    def _strip_reason(cls, v: str) -> str:
        v = v.strip()
        if not v:
            raise ValueError("reason must not be empty")
        return v


class LeaveReturnRequest(BaseModel):
    """POST /leaves/{id}/return — file the Duty Resumption (return) form."""

    resumption_date: date
    delay_reason: str | None = None
    manager_id: int | None = None
    submitter_id: int | None = None


class LeaveRead(ORMBase):
    id: int
    employee_id: str
    employee_name_en: str | None = None
    employee_name_ar: str | None = None
    leave_type: str
    start_date: date
    end_date: date
    days: int
    status: str
    notes: str | None = None
    request_date: date | None
    doc_path: str | None
    certificate_path: str | None
    return_doc_path: str | None = None
    return_date: date | None = None
    created_at: datetime
    # Original logged-in filer's linked G-number; absent provenance stays unknown.
    submitted_by_g: str | None = None
    updated_at: datetime | None = None
    linked_documents: list[LinkedDocumentRead] = Field(default_factory=list)


class LeaveReportPaper(BaseModel):
    """Current, readable form. A missing rendition cannot be appended."""

    document_id: int
    ref: str
    has_pdf: bool
    permit_reason: str | None = None


class LeaveListItem(ORMBase):
    """Slim projection for list views — omits notes and doc paths."""

    id: int
    employee_id: str
    employee_name_en: str | None = None
    employee_name_ar: str | None = None
    # The employee's working status ("Active" = our staff, "Loaned" = ملحق); the
    # leave report filters on it. List-only: the detail view has no use for it.
    employee_status: str | None = None
    # The employee's duty unit (السرية الأولى, رسمي, …); the leave report totals by it.
    employee_duty_unit: str | None = None
    leave_type: str
    start_date: date
    end_date: date
    days: int
    status: str
    has_certificate: bool = False
    # Filed return (Duty Resumption) date; the single-employee report lists it.
    return_date: date | None = None
    created_at: datetime
    submitted_by_g: str | None = None
    report_papers: list[LeaveReportPaper] = Field(default_factory=list)


class LeaveListResponse(BaseModel):
    items: list[LeaveListItem]
    total: int
    limit: int
    offset: int


class LeaveAwaitingReturnCount(BaseModel):
    count: int


class LeaveReportFiles(BaseModel):
    document_ids: list[int] = Field(default_factory=list)
    attachments: list[GenerateAttachmentSpec] = Field(default_factory=list)


class LeaveReportSendRequest(LeaveReportFiles):
    """POST /leaves/report/send — file the leave report as a General Book and
    send it for approval. The server appends the preparer's signature block."""

    subject: str = Field(min_length=1, max_length=300)
    body_html: str = Field(min_length=1)
    approver_user_id: int


class LeaveReportSendResult(BaseModel):
    book_id: int
    ref: str


class LeaveReportPdfRequest(LeaveReportFiles):
    """POST /leaves/report/pdf — the printable report sheet (the DOM «Print»
    prints) as HTML, printed to PDF by the server's own browser."""

    html: str = Field(min_length=1, max_length=5_000_000)
    lang: Literal["ar", "en"]


class LeaveBalanceRead(BaseModel):
    employee_id: str
    as_of: date
    annual_accrued: float
    # Total available annual days this year (accrual + carry-over, capped at
    # TOTAL_AVAILABLE_CAP). Drives the annual progress-meter denominator on the
    # frontend — never hardcode 30, the cap is 45.
    annual_total: float
    annual_taken: float
    annual_remaining: float
    sick_taken: float
    sick_remaining: float
    carry_over: float
    eligible: bool
    message: str
