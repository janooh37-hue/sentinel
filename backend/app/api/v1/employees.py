"""Employees + Violations + Vault + Signature endpoints.

Bundled into one module because they form the Phase 03 vertical slice and
share the same employee scope. Splitting per-resource adds three files of
boilerplate without making anything easier to find.

The router prefix is ``/employees`` for employee-scoped routes; a sibling
router lives at ``/violations`` for the two ID-scoped violation routes
(PATCH/DELETE) since the route can resolve violations directly by id.
"""

from __future__ import annotations

import logging
from collections import Counter
from datetime import UTC, date, datetime
from pathlib import Path
from typing import Annotated

from fastapi import (
    APIRouter,
    Body,
    Depends,
    File,
    Form,
    HTTPException,
    Query,
    Request,
    UploadFile,
    status,
)
from fastapi.responses import FileResponse, Response
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api._responses import maybe_base64
from app.api.deps import get_current_user, require_capability
from app.api.errors import AppError, NotFoundError, ValidationFailedError
from app.api.openapi import sends_etag
from app.config import get_settings
from app.core import signature as signature_core
from app.core.employee_completeness import TRACKED_FIELDS, missing_fields
from app.core.employee_list import MAX_FILE_BYTES, build_template
from app.core.employee_site import EmployeeSite
from app.core.nationalities import NATIONALITIES, search_aliases
from app.core.record_lock import record_lock
from app.core.vault_manager import Vault
from app.db.models import Employee, User, VaultFile
from app.db.repos._locking import begin_immediate_if_idle
from app.db.session import get_db
from app.schemas import employee_activity as activity_schemas
from app.schemas import employee_detail as detail_schemas
from app.schemas import employee_statement as statement_schemas
from app.schemas.absence import (
    AbsenceCreate,
    AbsenceCreateResult,
    AbsenceEpisodeRead,
    AbsenceEpisodeUpdate,
    AbsenceRead,
    AbsenceRecordRead,
)
from app.schemas.employee import (
    WORKING_STATUSES,
    EmployeeCreate,
    EmployeeListItem,
    EmployeeListResponse,
    EmployeeLookupItem,
    EmployeeLookupRead,
    EmployeeLookupResponse,
    EmployeeNationalityOut,
    EmployeeRead,
    EmployeeSuggestion,
    EmployeeUpdate,
)
from app.schemas.employee_bulk import (
    EmployeeBulkCheck,
    EmployeeBulkRead,
    EmployeeBulkResult,
    EmployeeBulkRows,
    EmployeeBulkText,
)
from app.schemas.employee_completeness import CompletenessSummaryOut, MissingFieldCount
from app.schemas.employee_id_change import EmployeeIdChangePreviewRead, EmployeeIdChangeRequest
from app.schemas.leave import LeaveBalanceRead, LeaveRead
from app.schemas.vault_file import VaultEntry, VaultTree
from app.schemas.violation import ViolationCreate, ViolationRead, ViolationUpdate
from app.services import (
    absence_service,
    document_service,
    duty_service,
    employee_activity_service,
    employee_bulk_service,
    employee_detail_service,
    employee_id_change_service,
    employee_place_service,
    employee_service,
    employee_statement_service,
    leave_service,
    passport_ocr_service,
    perm_service,
    photo_service,
    vault_service,
    violation_service,
    workforce_access_service,
    workforce_read_service,
)
from app.services.employee_service import LIST_DEFAULT_LIMIT, LIST_MAX_LIMIT

log = logging.getLogger(__name__)

router = APIRouter(prefix="/employees", tags=["employees"])
violations_router = APIRouter(prefix="/violations", tags=["violations"])


def _photo_fields(db: Session, employee_id: str) -> dict[str, object]:
    """has_photo + photo_version for a single employee read response."""
    version = photo_service.get_photo_version(db, employee_id)
    return {"has_photo": version is not None, "photo_version": version}


def _employee_read(db: Session, row: Employee) -> EmployeeRead:
    return EmployeeRead.model_validate(row).model_copy(
        update={
            **_photo_fields(db, row.id),
            **_passport_scan_field(row.id),
            "former_ids": employee_service.former_ids_by_employee(db, [row.id])[row.id],
        }
    )


def _passport_scan_field(employee_id: str) -> dict[str, object]:
    from app.services import vault_service

    tree = vault_service.list_tree(employee_id)
    return {"has_passport_scan": bool(tree.folders.get("passport"))}


def _require_employee_lookup(
    user: Annotated[User, Depends(get_current_user)],
    db: Annotated[Session, Depends(get_db)],
) -> User:
    if not (
        perm_service.has_capability(db, user, "documents.generate")
        or perm_service.has_capability(db, user, "employees.view")
        or perm_service.has_capability(db, user, "uniform.edit")
        or perm_service.has_capability(db, user, "training.manage")
        or perm_service.has_capability(db, user, "users.manage")
    ):
        raise AppError(
            "FORBIDDEN",
            "Employee lookup requires document generation, employee viewing, uniform editing, "
            "training management, or user management.",
            http_status=403,
        )
    return user


# --- Employees ---------------------------------------------------------------


@router.get("", response_model=EmployeeListResponse)
def list_employees(
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("employees.view"))],
    q: str | None = None,
    include_matches: bool = False,
    employee_status: Annotated[str | None, Query(alias="status")] = None,
    department: str | None = None,
    site: EmployeeSite | None = None,
    duty_unit: str | None = None,
    pending: bool = False,
    open_violations: bool = False,
    present: bool = False,
    working: bool = False,
    on_leave: bool = False,
    limit: int = Query(LIST_DEFAULT_LIMIT, ge=1, le=LIST_MAX_LIMIT),
    offset: int = Query(0, ge=0),
) -> EmployeeListResponse:
    for requested, capability in (
        (open_violations, "violations.view"),
        (present or on_leave, "leaves.view"),
    ):
        if requested and not perm_service.has_capability(db, _user, capability):
            raise AppError(
                "FORBIDDEN",
                f"Missing capability: {capability}",
                http_status=403,
                details={"capability": capability},
            )
    search_context = employee_service.EmployeeSearchContext()
    rows, total = employee_service.list_employees(
        db,
        q=q,
        search_context=search_context,
        status=employee_status,
        department=department,
        site=site,
        duty_unit=duty_unit,
        pending=pending,
        open_violations=open_violations,
        present=present,
        working=working,
        on_leave=on_leave,
        limit=limit,
        offset=offset,
    )
    # One query for the set of employees with a vault photo — avoids N+1.
    photo_ids = set(
        db.execute(
            select(VaultFile.employee_id).where(VaultFile.kind == "photo").distinct()
        ).scalars()
    )
    former_ids = employee_service.former_ids_by_employee(db, [row.id for row in rows])
    return EmployeeListResponse(
        matches=employee_service.search_matches(
            db, rows, q, former_ids, search_context=search_context
        )
        if include_matches
        else None,
        items=[
            EmployeeListItem.model_validate(r).model_copy(
                update={"has_photo": r.id in photo_ids, "former_ids": former_ids[r.id]}
            )
            for r in rows
        ],
        total=total,
        limit=limit,
        offset=offset,
    )


@router.get("/lookup", response_model=EmployeeLookupResponse)
def lookup_employees(
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(_require_employee_lookup)],
    q: str | None = None,
    limit: int = Query(LIST_DEFAULT_LIMIT, ge=1, le=LIST_MAX_LIMIT),
    offset: int = Query(0, ge=0),
) -> EmployeeLookupResponse:
    """Search the employees the caller may choose, without granting profile access."""
    rows, total = employee_service.list_employees(
        db,
        q=q,
        eligible=employee_place_service.selectable_clause(user),
        limit=limit,
        offset=offset,
    )
    items = [EmployeeLookupItem.model_validate(row) for row in rows]
    left = duty_service.units_left(
        db, [item.id for item in items if item.status not in WORKING_STATUSES]
    )
    for item in items:
        item.unit_left = left.get(item.id)
    return EmployeeLookupResponse(
        items=items,
        total=total,
        limit=limit,
        offset=offset,
    )


@router.get("/lookup/{employee_id}", response_model=EmployeeLookupRead)
def get_employee_lookup(
    employee_id: str,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(_require_employee_lookup)],
) -> EmployeeLookupRead:
    """Resolve a selection; document fields only for the release-list service using them."""
    employee_place_service.require_selectable(db, user, employee_id)
    row = employee_service.get_employee(db, employee_id)
    out = EmployeeLookupRead.model_validate(row)

    # Using a service means generating it (frontend: documents.generate + its
    # service cap); the route also admits uniform/user-management pickers.
    can_generate = perm_service.has_capability(db, user, "documents.generate")

    def can(service: str) -> bool:
        return can_generate and perm_service.has_capability(db, user, f"books.service.{service}")

    # Each release list prefills only its own document's fields; nobody else gets them.
    passport = can("Passport Release List")
    uae_id = can("UAE ID Release List")
    if not (passport or uae_id or can("Work ID Release List")):
        out.nationality = None
    if not passport:
        out.passport_no = None
    if not uae_id:
        out.uae_id_no = None
        out.uae_id_expiry = None
    # The photo route needs employees.view; don't advertise a photo the caller can't load.
    if perm_service.has_capability(db, user, "employees.view"):
        out.has_photo = _photo_fields(db, row.id)["has_photo"] is True
    return out


@router.post("", response_model=EmployeeRead, status_code=status.HTTP_201_CREATED)
def create_employee(
    payload: EmployeeCreate,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("employees.create"))],
) -> EmployeeRead:
    row = employee_service.create_employee(db, payload, actor_user_id=user.id)
    return _employee_read(db, row)


@router.get("/bulk/template")
def download_employee_list_template(
    _user: Annotated[User, Depends(require_capability("employees.create"))],
) -> Response:
    return Response(
        content=build_template(),
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={
            "Content-Disposition": 'attachment; filename="employee-list-template.xlsx"',
            "X-Content-Type-Options": "nosniff",
        },
    )


@router.post("/bulk/read", response_model=EmployeeBulkRead)
def read_employee_list(
    payload: EmployeeBulkText,
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("employees.create"))],
) -> EmployeeBulkRead:
    """Read and check cells pasted from a sheet. Saves nothing."""
    return employee_bulk_service.read(db, payload.text)


@router.post("/bulk/upload", response_model=EmployeeBulkRead)
def upload_employee_list(
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("employees.create"))],
    upload: Annotated[UploadFile, File(alias="file")],
) -> EmployeeBulkRead:
    """Read and check an ``.xlsx`` list. Neither the file nor its rows are saved."""
    return employee_bulk_service.read(db, upload.file.read(MAX_FILE_BYTES + 1))


@router.post("/bulk/check", response_model=EmployeeBulkCheck)
def check_employee_list(
    payload: EmployeeBulkRows,
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("employees.create"))],
) -> EmployeeBulkCheck:
    """Check the list again after the reviewer changed it. Saves nothing."""
    return EmployeeBulkCheck(rows=employee_bulk_service.check(db, payload.rows))


@router.post("/bulk", response_model=EmployeeBulkResult, status_code=status.HTTP_201_CREATED)
def add_employee_list(
    payload: EmployeeBulkRows,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("employees.create"))],
) -> EmployeeBulkResult:
    return employee_bulk_service.add(db, payload.rows, actor_user_id=user.id)


@router.get("/nationalities", response_model=list[EmployeeNationalityOut])
def list_employee_nationalities(
    _user: Annotated[User, Depends(get_current_user)],
) -> list[EmployeeNationalityOut]:
    """The country catalog an employee's nationality is chosen from (reference data)."""

    return [
        EmployeeNationalityOut(
            code=item.code,
            label_ar=item.label_ar,
            label_en=item.label_en,
            aliases=list(search_aliases(item.code)),
        )
        for item in NATIONALITIES
        if item.selectable
    ]


@router.get("/suggestions", response_model=list[EmployeeSuggestion])
def list_employee_suggestions(
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("employees.view"))],
) -> list[EmployeeSuggestion]:
    """Places and positions in use, suggested on the Employees page. Names nobody."""
    return employee_service.list_suggestions(db)


@router.get("/completeness", response_model=CompletenessSummaryOut)
def employees_completeness(
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("employees.view"))],
) -> CompletenessSummaryOut:
    """Aggregate profile gaps over working (Active/Loaned) employees (lookup-page hero card)."""
    columns = [getattr(Employee, field) for field in TRACKED_FIELDS]
    rows = db.execute(
        select(Employee.id, Employee.position_ar, *columns).where(
            Employee.status.in_(WORKING_STATUSES)
        )
    ).all()
    counter: Counter[str] = Counter()
    worst: tuple[int, str] | None = None
    incomplete = 0
    for emp in rows:
        gaps = missing_fields(emp)
        if not gaps:
            continue
        incomplete += 1
        counter.update(gaps)
        key = (-len(gaps), emp.id)
        if worst is None or key < (-worst[0], worst[1]):
            worst = (len(gaps), emp.id)
    return CompletenessSummaryOut(
        incomplete=incomplete,
        tracked=len(TRACKED_FIELDS),
        top_missing=[MissingFieldCount(field=f, count=c) for f, c in counter.most_common(3)],
        first_incomplete_id=worst[1] if worst else None,
    )


@router.get("/activity", response_model=activity_schemas.EmployeeActivityListRead)
def list_employee_activity(
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[User, Depends(require_capability("employees.view"))],
    employee_id: str | None = None,
    kind: activity_schemas.EmployeeActivityKind | None = None,
    limit: int = Query(
        employee_activity_service.DEFAULT_LIMIT,
        ge=1,
        le=employee_activity_service.MAX_LIMIT,
    ),
    offset: int = Query(0, ge=0),
) -> activity_schemas.EmployeeActivityListRead:
    return employee_activity_service.list_employee_activity(
        db,
        owner_user_id=current_user.id,
        employee_id=employee_id,
        kind=kind,
        limit=limit,
        offset=offset,
    )


@router.get("/{employee_id}", response_model=EmployeeRead)
def get_employee(
    employee_id: str,
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("employees.view"))],
) -> EmployeeRead:
    row = employee_service.get_employee(db, employee_id)
    return _employee_read(db, row)


@router.patch("/{employee_id}", response_model=EmployeeRead)
def update_employee(
    employee_id: str,
    payload: EmployeeUpdate,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("employees.edit"))],
) -> EmployeeRead:
    row = employee_service.update_employee(db, employee_id, payload, actor_user_id=user.id)
    return _employee_read(db, row)


@router.get("/{employee_id}/id-change/preview", response_model=EmployeeIdChangePreviewRead)
def preview_employee_id_change(
    employee_id: str,
    new_id: str,
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("employees.change_id"))],
) -> EmployeeIdChangePreviewRead:
    return employee_id_change_service.preview(db, employee_id, new_id)


@router.post("/{employee_id}/id-change", response_model=EmployeeRead)
def change_employee_id(
    employee_id: str,
    payload: EmployeeIdChangeRequest,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("employees.change_id"))],
) -> EmployeeRead:
    row = employee_id_change_service.change(db, user, employee_id, payload.new_id, payload.reason)
    return _employee_read(db, row)


# --- Employee detail (aggregate for the Employee Detail page) ----------------


@router.get("/{employee_id}/detail", response_model=detail_schemas.EmployeeDetailRead)
def get_employee_detail(
    employee_id: str,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("employees.view"))],
) -> detail_schemas.EmployeeDetailRead:
    """Aggregate everything tied to an employee — for the Employee Detail page."""
    detail = employee_detail_service.get_employee_detail(db, employee_id, user=user)
    if detail is None:
        raise HTTPException(status_code=404, detail="Employee not found")
    return detail


# --- Statements (Activity statement + issued print serials) ------------------


@router.get(
    "/{employee_id}/statement/activity",
    response_model=statement_schemas.ActivityStatementRead,
)
def get_activity_statement(
    employee_id: str,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("employees.view"))],
    from_date: date | None = None,
    to_date: date | None = None,
) -> statement_schemas.ActivityStatementRead:
    """Every readable fact in the employee's record in the period, newest first."""
    if from_date is not None and to_date is not None and to_date < from_date:
        raise ValidationFailedError(
            "STATEMENT_RANGE_INVALID", "The statement period ends before it starts."
        )
    statement = employee_statement_service.activity_statement(
        db, employee_id, user=user, from_date=from_date, to_date=to_date
    )
    if statement is None:
        raise HTTPException(status_code=404, detail="Employee not found")
    return statement


@router.post(
    "/{employee_id}/statement/prints",
    response_model=statement_schemas.StatementPrintRead,
    status_code=status.HTTP_201_CREATED,
)
def create_statement_print(
    employee_id: str,
    body: statement_schemas.StatementPrintCreate,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(get_current_user)],
) -> statement_schemas.StatementPrintRead:
    """Issue the next statement serial: activity needs ``employees.view``;
    attendance follows the employee attendance read rule exactly."""
    if body.kind == "attendance":
        scope = workforce_access_service.employee_attendance_reader_scope(db, user, employee_id)
        employee = workforce_read_service.employee_for_attendance_print(
            db, scope=scope, employee_id=employee_id, from_date=body.from_date, to_date=body.to_date
        )
    else:
        require_capability("employees.view")(user, db)
        found = db.get(Employee, employee_id)
        if found is None:
            raise HTTPException(status_code=404, detail="Employee not found")
        employee = found
    return employee_statement_service.create_print(db, employee, body, user=user)


# --- Leaves (read-only list + balance) ---------------------------------------


@router.get("/{employee_id}/leaves", response_model=list[LeaveRead])
def list_employee_leaves(
    employee_id: str,
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("employees.view"))],
) -> list[LeaveRead]:
    rows = leave_service.list_for_employee(db, employee_id)
    linked_documents = document_service.documents_for_leaves(
        db, [row.id for row in rows], user=_user
    )
    submitters = leave_service.submitter_g_numbers(db, rows)
    return [
        LeaveRead.model_validate(row).model_copy(
            update={
                "linked_documents": linked_documents.get(row.id, []),
                "submitted_by_g": submitters.get(row.id),
            }
        )
        for row in rows
    ]


@router.get("/{employee_id}/leave-balance", response_model=LeaveBalanceRead)
def get_leave_balance(
    employee_id: str,
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("employees.view"))],
    as_of: date | None = None,
) -> LeaveBalanceRead:
    effective_date = as_of if as_of is not None else date.today()
    return leave_service.compute_balance(db, employee_id, as_of=effective_date)


# --- Violations --------------------------------------------------------------


@router.get("/{employee_id}/violations", response_model=list[ViolationRead])
def list_employee_violations(
    employee_id: str,
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("violations.view"))],
) -> list[ViolationRead]:
    rows = violation_service.list_for_employee(db, employee_id)
    linked_documents = document_service.documents_for_violations(
        db, [row.id for row in rows], user=_user
    )
    return [
        ViolationRead.model_validate(row).model_copy(
            update={"linked_documents": linked_documents.get(row.id, [])}
        )
        for row in rows
    ]


@router.post(
    "/{employee_id}/violations",
    response_model=ViolationRead,
    status_code=status.HTTP_201_CREATED,
)
def create_employee_violation(
    employee_id: str,
    payload: ViolationCreate,
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("violations.create"))],
) -> ViolationRead:
    row = violation_service.create(db, employee_id, payload)
    return ViolationRead.model_validate(row)


@violations_router.patch("/{violation_id}", response_model=ViolationRead)
def update_violation(
    violation_id: int,
    payload: ViolationUpdate,
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("violations.edit"))],
) -> ViolationRead:
    return ViolationRead.model_validate(violation_service.update(db, violation_id, payload))


@violations_router.delete("/{violation_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_violation(
    violation_id: int,
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("violations.delete"))],
) -> Response:
    violation_service.delete(db, violation_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


# --- Absences --------------------------------------------------------------- #
# A day-level record on the employee, recorded the same way a sick leave is. #
# The time sheet only reads it; nothing here is timesheet-owned.             #


@router.get("/{employee_id}/absences", response_model=list[AbsenceRead])
def list_employee_absences(
    employee_id: str,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("leaves.view"))],
) -> list[AbsenceRead]:
    absence_service.employee_in_reach(db, user, employee_id)
    rows = absence_service.list_for_employee(db, employee_id)
    return [AbsenceRead.model_validate(r) for r in rows]


@router.get("/{employee_id}/absences/episodes", response_model=AbsenceRecordRead)
def list_employee_absence_episodes(
    employee_id: str,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("leaves.view"))],
) -> AbsenceRecordRead:
    emp = absence_service.employee_in_reach(db, user, employee_id)
    episodes = absence_service.list_episodes(db, employee_id)
    return AbsenceRecordRead(
        employee_id=emp.id,
        employee_name_en=emp.name_en,
        employee_name_ar=emp.name_ar,
        duty_post=emp.duty_post,
        duty_unit=emp.duty_unit,
        episodes=[
            AbsenceEpisodeRead(
                start_date=e.start,
                end_date=e.end,
                days=e.day_count,
                notes=e.notes,
            )
            for e in episodes
        ],
    )


@router.post(
    "/{employee_id}/absences",
    response_model=AbsenceCreateResult,
    status_code=status.HTTP_201_CREATED,
)
def create_employee_absences(
    employee_id: str,
    payload: AbsenceCreate,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("leaves.edit"))],
) -> AbsenceCreateResult:
    absence_service.employee_in_reach(db, user, employee_id)
    # An absence already on record may run on after the person moves.
    if not absence_service.continues_absence(db, employee_id, payload.start_date):
        employee_place_service.require_selectable(db, user, employee_id)
    result = absence_service.add_range(
        db,
        employee_id,
        start=payload.start_date,
        end=payload.end_date,
        note=payload.note,
        user_id=user.id,
    )
    return AbsenceCreateResult(
        created=[AbsenceRead.model_validate(r) for r in result.created],
        skipped_off_roster=result.skipped_off_roster,
        skipped_on_leave=result.skipped_on_leave,
    )


@router.delete("/{employee_id}/absences", status_code=status.HTTP_204_NO_CONTENT)
def delete_employee_absences(
    employee_id: str,
    start_date: Annotated[date, Query()],
    end_date: Annotated[date, Query()],
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("leaves.edit"))],
) -> Response:
    """Un-mark a whole episode (any day range) from the register."""
    absence_service.employee_in_reach(db, user, employee_id)
    absence_service.delete_range(db, employee_id, start_date, end_date)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.put("/{employee_id}/absences/episodes", response_model=AbsenceCreateResult)
def update_employee_absence_episode(
    employee_id: str,
    payload: AbsenceEpisodeUpdate,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("leaves.edit"))],
) -> AbsenceCreateResult:
    """Redraw one register row (dates and note) in a single unit of work."""
    absence_service.employee_in_reach(db, user, employee_id)
    result = absence_service.replace_episode(
        db,
        employee_id,
        old_start=payload.start_date,
        old_end=payload.end_date,
        start=payload.new_start_date,
        end=payload.new_end_date,
        note=payload.note,
        user_id=user.id,
    )
    return AbsenceCreateResult(
        created=[AbsenceRead.model_validate(row) for row in result.created],
        skipped_off_roster=result.skipped_off_roster,
        skipped_on_leave=result.skipped_on_leave,
    )


# --- Vault -------------------------------------------------------------------


@router.get("/{employee_id}/vault", response_model=VaultTree)
def get_employee_vault(
    employee_id: str,
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("employees.view"))],
) -> VaultTree:
    # 404 fast if the employee row is gone — avoids producing a tree for an
    # orphaned vault directory that the importer happened to leave behind.
    employee_service.get_employee(db, employee_id)
    return vault_service.list_tree(employee_id)


@router.post(
    "/{employee_id}/vault/upload",
    response_model=VaultEntry,
    status_code=status.HTTP_201_CREATED,
)
def upload_to_vault(
    employee_id: str,
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("employees.vault.manage"))],
    kind: Annotated[str, Form()],
    upload: Annotated[UploadFile, File(alias="file")],
    document_name: Annotated[str | None, Form()] = None,
) -> VaultEntry:
    employee_service.get_employee(db, employee_id)
    is_profile_pdf = kind == vault_service.PROFILE_PDF_KIND
    data = (
        upload.file.read(vault_service.MAX_UPLOAD_BYTES + 1)
        if is_profile_pdf
        else upload.file.read()
    )
    raw_filename = upload.filename or "" if is_profile_pdf else upload.filename or "upload"
    owns_transaction = begin_immediate_if_idle(db)
    try:
        # A correction may have moved this employee while the upload was read.
        if db.get(Employee, employee_id, populate_existing=True) is None:
            raise NotFoundError(
                "EMPLOYEE_NOT_FOUND", f"Employee {employee_id!r} does not exist", id=employee_id
            )
        if document_name is not None:
            entry = vault_service.save_upload(
                employee_id,
                kind,
                raw_filename,
                data,
                document_name=document_name,
            )
        else:
            entry = vault_service.save_upload(employee_id, kind, raw_filename, data)
    finally:
        if owns_transaction:
            db.rollback()
    if kind == "passport":
        # Best-effort: fill passport_no from a validated MRZ. Never fail the
        # upload if OCR is unavailable or the scan is unreadable.
        try:
            result = passport_ocr_service.extract_passport_for_employee(db, employee_id)
            emp = db.get(Employee, employee_id)
            if result is not None and emp is not None:
                passport_ocr_service.apply_passport_extraction(db, emp, result)
        except Exception:
            log.warning("passport auto-extract failed for %s", employee_id, exc_info=True)
    return entry


@router.patch(
    "/{employee_id}/vault/profile_pdfs/{filename}",
    status_code=status.HTTP_204_NO_CONTENT,
)
def rename_profile_pdf(
    employee_id: str,
    filename: str,
    document_name: Annotated[str, Body(embed=True, min_length=1)],
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("employees.vault.manage"))],
) -> Response:
    # Serialize with uploads, deletion and employee ID corrections.
    owns_transaction = begin_immediate_if_idle(db)
    try:
        employee_service.get_employee(db, employee_id)
        vault_service.rename_profile_pdf(employee_id, filename, document_name)
    finally:
        if owns_transaction:
            db.rollback()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.delete(
    "/{employee_id}/vault/{kind}/{filename:path}",
    status_code=status.HTTP_204_NO_CONTENT,
)
def delete_vault_file(
    employee_id: str,
    kind: str,
    filename: str,
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("employees.vault.manage"))],
) -> Response:
    if kind == vault_service.PROFILE_PDF_KIND:
        begin_immediate_if_idle(db)
    employee_service.get_employee(db, employee_id)
    vault_service.delete_file(db, employee_id, kind, filename)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get(
    "/{employee_id}/vault/{kind}/{filename:path}/preview",
)
def vault_preview(
    employee_id: str,
    kind: str,
    filename: str,
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("employees.view"))],
) -> FileResponse:
    employee_service.get_employee(db, employee_id)
    path = vault_service.preview_image_for(employee_id, kind, filename)
    media = "image/png" if path.suffix.lower() == ".png" else "image/jpeg"
    return FileResponse(str(path), media_type=media)


@router.get(
    "/{employee_id}/vault/{kind}/{filename:path}/download",
    response_model=None,
)
def vault_download(
    employee_id: str,
    kind: str,
    filename: str,
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("employees.view"))],
    encoding: Annotated[str | None, Query(pattern="^base64$")] = None,
) -> FileResponse | Response:
    employee_service.get_employee(db, employee_id)
    path = vault_service.resolve_file(employee_id, kind, filename)
    # Base64 text/plain so Internet Download Manager / the browser's PDF handler
    # never intercept the bytes — pdf.js decodes them.
    if (b64 := maybe_base64(path.read_bytes(), encoding)) is not None:
        return b64
    return FileResponse(str(path), filename=path.name)


# --- Signature ---------------------------------------------------------------


def _signature_path_for(employee_id: str) -> Path:
    """Resolve the employee's signature path with vault containment.

    Defense-in-depth (mirrors the photo route's guard): the id comes from a DB
    primary-key lookup, but nothing constrains seeded ids from carrying path
    separators — never dereference a path that escapes the vault root.
    """
    try:
        return signature_core.employee_signature_path(get_settings().vault_dir, employee_id)
    except signature_core.SignatureError as exc:
        raise HTTPException(status_code=400, detail="invalid signature path") from exc


@router.post(
    "/{employee_id}/signature",
    status_code=status.HTTP_201_CREATED,
)
def upload_signature(
    employee_id: str,
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("employees.edit"))],
    upload: Annotated[UploadFile, File(alias="file")],
) -> dict[str, str]:
    data = upload.file.read()
    with record_lock("employee", employee_id):
        employee_service.get_employee(db, employee_id)
        try:
            data = signature_core.normalize_to_png(data)
            path = signature_core.save(data, employee_id, Vault(get_settings().vault_dir))
        except signature_core.SignatureError as exc:
            raise ValidationFailedError(
                "SIGNATURE_INVALID", str(exc), employee_id=employee_id
            ) from exc
        return {"path": str(path), "filename": path.name}


@router.get("/{employee_id}/signature")
def get_employee_signature(
    employee_id: str,
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("employees.view"))],
    encoding: Annotated[str | None, Query(pattern="^base64$")] = None,
) -> Response:
    """Saved signature for ``employee_id`` — raw PNG, or base64 ``text/plain``
    with ``?encoding=base64`` (IDM workaround, mirrors ``/signatures/me``).
    ``X-Signature-Updated`` carries the file mtime (ISO) for the UI info line."""
    employee_service.get_employee(db, employee_id)
    path = _signature_path_for(employee_id)
    if not path.is_file():
        raise NotFoundError(
            "SIGNATURE_NOT_FOUND",
            "No signature on file for this employee.",
            employee_id=employee_id,
        )
    updated = datetime.fromtimestamp(path.stat().st_mtime, tz=UTC).isoformat()
    data = path.read_bytes()
    if (
        b64 := maybe_base64(data, encoding, extra_headers={"X-Signature-Updated": updated})
    ) is not None:
        return b64
    return Response(
        content=data,
        media_type="image/png",
        headers={"X-Signature-Updated": updated},
    )


@router.delete("/{employee_id}/signature", status_code=status.HTTP_204_NO_CONTENT)
def delete_employee_signature(
    employee_id: str,
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("employees.edit"))],
) -> Response:
    """Remove the employee's saved signature. Idempotent."""
    employee_service.get_employee(db, employee_id)
    _signature_path_for(employee_id).unlink(missing_ok=True)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


# --- Photo (convenience: stream the first vault photo) ----------------------


@router.post("/{employee_id}/photo", status_code=status.HTTP_201_CREATED)
def upload_employee_photo(
    employee_id: str,
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("employees.edit"))],
    upload: Annotated[UploadFile, File(alias="file")],
) -> dict[str, object]:
    """Replace the employee's avatar photo (one per employee)."""
    data = upload.file.read()
    with record_lock("employee", employee_id):
        employee_service.get_employee(db, employee_id)
        row = photo_service.save_photo(db, employee_id, upload.filename or "photo.png", data)
        return {
            "filename": row.filename,
            "size_bytes": row.size_bytes,
            "photo_version": str(row.id),
        }


@router.delete("/{employee_id}/photo", status_code=status.HTTP_204_NO_CONTENT)
def delete_employee_photo(
    employee_id: str,
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("employees.edit"))],
) -> Response:
    """Remove the employee's photo. Idempotent."""
    employee_service.get_employee(db, employee_id)
    photo_service.delete_photo(db, employee_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get(
    "/{employee_id}/photo",
    response_class=FileResponse,
    responses={304: {"description": "Not Modified"}},
)
@sends_etag
def get_employee_photo(
    employee_id: str,
    request: Request,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(get_current_user)],
) -> Response:
    """Stream the first vault photo for the employee.

    Used by the AccountMenu + LockOverlay to render the linked user's photo
    without needing to know the filename. Cached privately for 60 seconds.
    """
    if user.employee_id != employee_id and not perm_service.has_capability(
        db, user, "employees.view"
    ):
        raise AppError(
            "FORBIDDEN",
            "Missing capability: employees.view",
            http_status=403,
            details={"capability": "employees.view"},
        )
    row = db.execute(
        select(VaultFile)
        .where(VaultFile.employee_id == employee_id, VaultFile.kind == "photo")
        .order_by(VaultFile.created_at.asc())
        .limit(1)
    ).scalar_one_or_none()
    if row is None:
        raise HTTPException(status_code=404, detail="no photo on file")
    # Resolve via the stored vault-relative path (row.path) to avoid
    # _ensure_kind raising 422 — "photo" is not in VAULT_KINDS (those are
    # document-folder kinds); the path is already safe from when it was written.
    vault_root = get_settings().vault_dir.resolve()
    abs_path = (vault_root / row.path).resolve()
    if vault_root not in abs_path.parents:
        raise HTTPException(status_code=400, detail="invalid photo path")
    if not abs_path.is_file():
        raise HTTPException(status_code=404, detail="photo file missing on disk")
    response = FileResponse(
        str(abs_path),
        filename=row.filename,
        headers={"Cache-Control": "private, max-age=60"},
        stat_result=abs_path.stat(),
    )
    # After those 60 seconds an unchanged photo costs a 304, not the file again.
    if response.headers["etag"] in request.headers.get("if-none-match", ""):
        return Response(
            status_code=status.HTTP_304_NOT_MODIFIED,
            headers={
                "Cache-Control": response.headers["cache-control"],
                "ETag": response.headers["etag"],
            },
        )
    return response


# --- Passport OCR (on-demand suggest, never writes) --------------------------


class PassportSuggestion(BaseModel):
    number: str | None
    confidence: float
    method: str
    source_snippet: str | None
    scan_filename: str | None


@router.post("/{employee_id}/passport/extract", response_model=PassportSuggestion)
def extract_passport(
    employee_id: str,
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[object, Depends(require_capability("employees.edit"))],
) -> PassportSuggestion:
    result = passport_ocr_service.extract_passport_for_employee(db, employee_id)
    if result is None:
        raise NotFoundError(
            "PASSPORT_SCAN_NOT_FOUND",
            f"Employee {employee_id!r} has no passport scan to read",
            employee_id=employee_id,
        )
    return PassportSuggestion(
        number=result.number,
        confidence=result.confidence,
        method=result.method,
        source_snippet=result.source_snippet,
        scan_filename=result.scan_filename,
    )


__all__ = ["router", "violations_router"]
