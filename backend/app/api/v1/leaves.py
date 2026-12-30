"""Leave History endpoints — Phase 06.

Routes:
  GET    /leaves                        — paginated list with filters
  GET    /leaves/awaiting-return/count  — bell badge: leaves awaiting a return form
  GET    /leaves/{leave_id}             — detail
  PATCH  /leaves/{leave_id}             — update status / notes
  POST   /leaves/{leave_id}/amend       — post-approval date amendment (request kinds)
  DELETE /leaves/{leave_id}             — soft-delete (returns 204)

The balance endpoint lives on the employees router:
  GET    /employees/{employee_id}/leave-balance?as_of=YYYY-MM-DD
"""

from __future__ import annotations

import mimetypes
from datetime import date
from typing import Annotated

from fastapi import APIRouter, Depends, File, Query, UploadFile, status
from fastapi.responses import Response
from sqlalchemy.orm import Session

from app.api._responses import maybe_base64
from app.api.deps import require_capability, require_paper_access
from app.core.record_lock import record_lock
from app.db.models import Leave, User
from app.db.session import get_db
from app.schemas.leave import (
    LeaveAmend,
    LeaveAwaitingReturnCount,
    LeaveCreate,
    LeaveListItem,
    LeaveListResponse,
    LeaveRead,
    LeaveReportPdfRequest,
    LeaveReportSendRequest,
    LeaveReportSendResult,
    LeaveReturnRequest,
    LeaveUpdate,
)
from app.services import (
    document_service,
    employee_place_service,
    leave_report,
    leave_service,
    sheet_pdf_service,
)

router = APIRouter(prefix="/leaves", tags=["leaves"])

LIST_DEFAULT_LIMIT = 50
# 500 matches the books/ledger/employees list caps; the desktop Annual Report
# view fetches one limit=500 page and derives its figures client-side.
LIST_MAX_LIMIT = 500


def _with_employee_name[T: (LeaveListItem, LeaveRead)](
    item: T, row: Leave, db: Session, submitters: dict[int, str | None] | None = None
) -> T:
    """Stamp employee names and known submission provenance onto a leave schema."""
    if submitters is None:
        submitters = leave_service.submitter_g_numbers(db, [row])
    emp = row.employee
    return item.model_copy(
        update={
            "employee_name_en": emp.name_en if emp else None,
            "employee_name_ar": emp.name_ar if emp else None,
            "submitted_by_g": submitters.get(row.id),
        }
    )


@router.get("", response_model=LeaveListResponse)
def list_leaves(
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("leaves.view"))],
    employee_id: str | None = None,
    leave_status: Annotated[str | None, Query(alias="status")] = None,
    leave_type: str | None = None,
    from_date: date | None = None,
    to_date: date | None = None,
    on_date: date | None = None,
    end_from: date | None = None,
    end_to: date | None = None,
    q: str | None = None,
    include_deleted: bool = False,
    include_report_papers: bool = False,
    limit: int = Query(LIST_DEFAULT_LIMIT, ge=1, le=LIST_MAX_LIMIT),
    offset: int = Query(0, ge=0),
) -> LeaveListResponse:
    rows, total = leave_service.list_leaves(
        db,
        employee_id=employee_id,
        status=leave_status,
        leave_type=leave_type,
        from_date=from_date,
        to_date=to_date,
        on_date=on_date,
        end_from=end_from,
        end_to=end_to,
        q=q,
        include_deleted=include_deleted,
        limit=limit,
        offset=offset,
    )
    submitters = leave_service.submitter_g_numbers(db, rows)
    papers = leave_report.papers(db, _user, rows) if include_report_papers else {}
    return LeaveListResponse(
        items=[
            _with_employee_name(
                LeaveListItem.model_validate(r).model_copy(
                    update={
                        "has_certificate": bool(r.certificate_path),
                        "report_papers": papers.get(r.id, []),
                        "employee_status": r.employee.status if r.employee else None,
                        "employee_duty_unit": r.employee.duty_unit if r.employee else None,
                    }
                ),
                r,
                db,
                submitters,
            )
            for r in rows
        ],
        total=total,
        limit=limit,
        offset=offset,
    )


@router.get("/awaiting-return/count", response_model=LeaveAwaitingReturnCount)
def awaiting_return_count(
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("leaves.view"))],
) -> LeaveAwaitingReturnCount:
    return LeaveAwaitingReturnCount(count=leave_service.awaiting_return_count(db))


@router.post("/report/send", response_model=LeaveReportSendResult)
def send_report(
    payload: LeaveReportSendRequest,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("leaves.view"))],
    _generate: Annotated[User, Depends(require_capability("documents.generate"))],
    _books: Annotated[User, Depends(require_paper_access)],
    _submit: Annotated[User, Depends(require_capability("books.submit"))],
) -> LeaveReportSendResult:
    """File the report as a General Book carrying the caller's saved signature
    under «Prepared by» and send it to the picked manager for approval."""
    book_id, ref = leave_service.send_report_for_approval(
        db,
        user,
        subject=payload.subject,
        body_html=payload.body_html,
        approver_user_id=payload.approver_user_id,
        attachments=leave_report.sources(db, user, payload),
    )
    return LeaveReportSendResult(book_id=book_id, ref=ref)


@router.post(
    "/report/pdf",
    response_class=Response,
    responses={200: {"content": {"text/plain": {}}, "description": "The PDF, base64"}},
)
def report_pdf(
    payload: LeaveReportPdfRequest,
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("leaves.view"))],
) -> Response:
    """The printable report sheet as a PDF, printed by the server's browser so
    it matches «Print» without a print dialog. Reading the report is enough to
    save it. Base64 text/plain, like every in-app download, so download
    managers leave it alone."""
    sources = leave_report.sources(db, _user, payload)
    pdf = sheet_pdf_service.print_sheet(payload.html, lang=payload.lang)
    if sources:
        pdf = leave_report.append_papers(db, _user, pdf, sources)
    b64 = maybe_base64(pdf, "base64")
    assert b64 is not None
    return b64


@router.post("", response_model=LeaveRead, status_code=status.HTTP_201_CREATED)
def create_leave(
    payload: LeaveCreate,
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("leaves.create"))],
) -> LeaveRead:
    """Manual record creation — National Service only (other kinds are born
    from form generation)."""
    employee_place_service.require_selectable(db, _user, payload.employee_id)
    row = leave_service.create_leave(db, payload, actor=_user.email, actor_user_id=_user.id)
    return _with_employee_name(LeaveRead.model_validate(row), row, db)


@router.get("/{leave_id}", response_model=LeaveRead)
def get_leave(
    leave_id: int,
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("leaves.view"))],
) -> LeaveRead:
    row = leave_service.get_leave(db, leave_id)
    detail = _with_employee_name(LeaveRead.model_validate(row), row, db)
    documents = document_service.documents_for_leaves(db, [row.id], user=_user)
    detail.linked_documents = documents.get(row.id, [])
    return detail


@router.patch("/{leave_id}", response_model=LeaveRead)
def update_leave(
    leave_id: int,
    payload: LeaveUpdate,
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("leaves.edit"))],
) -> LeaveRead:
    row = leave_service.update_leave(db, leave_id, payload, actor=_user.email)
    return _with_employee_name(LeaveRead.model_validate(row), row, db)


@router.post("/{leave_id}/amend", response_model=LeaveRead)
def amend_leave(
    leave_id: int,
    payload: LeaveAmend,
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("leaves.edit"))],
) -> LeaveRead:
    """Post-approval amendment (request kinds): change the start and/or end
    date with a required reason; the employee is notified with the new dates."""
    row = leave_service.amend_approved_leave(
        db,
        leave_id,
        start_date=payload.start_date,
        end_date=payload.end_date,
        reason=payload.reason,
        actor=_user.email,
    )
    return _with_employee_name(LeaveRead.model_validate(row), row, db)


@router.post("/{leave_id}/certificate", response_model=LeaveRead)
def upload_leave_certificate(
    leave_id: int,
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("leaves.edit"))],
    upload: Annotated[UploadFile, File(alias="file")],
) -> LeaveRead:
    data = upload.file.read()
    with record_lock("leave", leave_id):
        row = leave_service.add_certificate(
            db, leave_id, upload.filename or "certificate", data, actor=_user.email
        )
        return _with_employee_name(LeaveRead.model_validate(row), row, db)


@router.post("/{leave_id}/return", response_model=LeaveRead)
def file_leave_return(
    leave_id: int,
    payload: LeaveReturnRequest,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("leaves.edit"))],
) -> LeaveRead:
    """File the Duty Resumption (return) form and complete the leave."""
    document_service.authorize_interactive_generation(db, user, "Duty Resumption Form")
    row = leave_service.file_return(
        db,
        leave_id,
        resumption_date=payload.resumption_date,
        delay_reason=payload.delay_reason,
        manager_id=payload.manager_id,
        submitter_id=payload.submitter_id,
        actor=user.email,
        current_user=user,
    )
    return _with_employee_name(LeaveRead.model_validate(row), row, db)


@router.get("/{leave_id}/certificate")
def download_leave_certificate(
    leave_id: int,
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("leaves.view"))],
    encoding: Annotated[str | None, Query(pattern="^base64$")] = None,
) -> Response:
    path = leave_service.get_certificate_file(db, leave_id)
    raw = path.read_bytes()
    # IDM-safe: text/plain + base64 (same trick as document download).
    if (b64 := maybe_base64(raw, encoding)) is not None:
        return b64
    media = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
    return Response(
        content=raw,
        media_type=media,
        headers={
            "Content-Disposition": f'attachment; filename="{path.name}"',
            "X-Content-Type-Options": "nosniff",
        },
    )


@router.delete("/{leave_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_leave(
    leave_id: int,
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("leaves.delete"))],
) -> Response:
    leave_service.soft_delete_leave(db, leave_id, actor=_user.email)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


__all__ = ["router"]
