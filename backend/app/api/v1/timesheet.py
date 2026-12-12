"""Monthly time-sheet endpoints — the grid, corrections, catalog, roster, and workbooks.

Routes:
  GET    /timesheet/designations                              — the catalog
  POST   /timesheet/designations                              — add a catalog row
  PATCH  /timesheet/designations/{id}                         — rename a catalog row
  PUT    /timesheet/designations/order                        — re-rank it
  PUT    /timesheet/{year}/{month}/roster                     — replace assignments
  GET    /timesheet/{year}/{month}                            — the grid
  PUT    /timesheet/{year}/{month}/cell                       — force one cell
  PATCH  /timesheet/{year}/{month}                            — post count
  POST   /timesheet/{year}/{month}/close                      — seal it
  POST   /timesheet/{year}/{month}/reopen                     — break the seal
  POST   /timesheet/{year}/{month}/start-ack                  — accept a joiner
  GET    /timesheet/{year}/{month}/export                     — the workbook or statistics draft
  GET    /timesheet/employee/{id}/{year}/{month}/export        — one man's sheet

Static catalog and roster routes are declared before the dynamic month routes.
Otherwise a two-segment ``PATCH /designations/{id}`` would be captured as a
month path and fail its integer conversion.

The month export can freeze the month, so it is gated on ``timesheet.edit`` while
the per-employee export freezes nothing and needs only ``timesheet.view``.
Every write passes the signed-in user down for audit columns.
"""

import logging
from datetime import date
from typing import Annotated
from urllib.parse import quote

from fastapi import APIRouter, Depends, Path, Query, status
from fastapi.responses import Response
from sqlalchemy import and_, func, select
from sqlalchemy.orm import Session

from app.api.deps import require_capability
from app.api.errors import ConflictError, NotFoundError, ValidationFailedError
from app.core import timesheet_xlsx
from app.db.models import Employee, TimesheetDesignation, TimesheetRosterAssignment, User
from app.db.session import get_db
from app.schemas.timesheet import (
    Sheet,
    TimesheetCellUpdate,
    TimesheetDesignationCreate,
    TimesheetDesignationOrder,
    TimesheetDesignationRead,
    TimesheetDesignationUpdate,
    TimesheetGridResponse,
    TimesheetPeriodPatch,
    TimesheetRosterBatch,
    TimesheetStartAckRequest,
    Variant,
)
from app.services import timesheet_service as svc

log = logging.getLogger(__name__)

router = APIRouter(prefix="/timesheet", tags=["timesheet"])

XLSX_MEDIA_TYPE = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"

#: Workbooks rendered for one sealing download before it gives up, when the month
#: keeps changing under the render. Each attempt renders outside the write lock.
_SEAL_ATTEMPTS = 3

#: Bounds on the path, so an impossible month answers 422 instead of a 500 out of
#: ``calendar.monthrange``. The site's records start in the 2020s.
_MIN_YEAR = 2000
_MAX_YEAR = 2100

Year = Annotated[int, Path(ge=_MIN_YEAR, le=_MAX_YEAR)]
Month = Annotated[int, Path(ge=1, le=12)]


def _grid(db: Session, year: int, month: int, sheet: str) -> TimesheetGridResponse:
    return TimesheetGridResponse.model_validate(svc.build_month(db, year, month, sheet=sheet))


def _preflight(
    db: Session, year: int, month: int, *, allow_blocked: bool = False
) -> tuple[dict[str, svc.MonthGrid], int]:
    """Build both deliverables, requiring both to pass unless exporting a draft."""

    grids = svc.build_sheets(db, year, month)
    if not allow_blocked:
        svc.require_unblocked(grids)
    return grids, sum(len(grid.blocking) for grid in grids.values())


def _attachment(payload: bytes, filename: str) -> Response:
    """The workbook as a download named in Arabic.

    ``filename*`` only: the percent-encoded form is the one every browser this
    office runs reads, and the ASCII fallback of an Arabic name is punctuation.
    """

    return Response(
        content=payload,
        media_type=XLSX_MEDIA_TYPE,
        headers={
            "Content-Disposition": f"attachment; filename*=UTF-8''{quote(filename, safe='')}",
            "X-Content-Type-Options": "nosniff",
        },
    )


def _workbook(grid: svc.MonthGrid, variant: str) -> Response:
    return _attachment(
        timesheet_xlsx.render(grid, variant=variant),
        timesheet_xlsx.filename_for(grid, variant=variant),
    )


def _sheet_of(db: Session, year: int, month: int, employee_id: str) -> str:
    """Resolve one employee's latest effective designation for this month."""

    month_start = date(year, month, 1)
    latest = (
        select(func.max(TimesheetRosterAssignment.effective_from))
        .where(
            TimesheetRosterAssignment.employee_id == employee_id,
            TimesheetRosterAssignment.effective_from <= month_start,
        )
        .scalar_subquery()
    )
    employee_and_designation = db.execute(
        select(Employee, TimesheetDesignation)
        .select_from(Employee)
        .outerjoin(
            TimesheetRosterAssignment,
            and_(
                TimesheetRosterAssignment.employee_id == employee_id,
                TimesheetRosterAssignment.effective_from == latest,
            ),
        )
        .outerjoin(
            TimesheetDesignation,
            TimesheetDesignation.id == TimesheetRosterAssignment.designation_id,
        )
        .where(Employee.id == employee_id)
    ).one_or_none()
    if employee_and_designation is None:
        raise NotFoundError(
            "EMPLOYEE_NOT_FOUND", f"No employee {employee_id!r}", employee_id=employee_id
        )
    _, designation = employee_and_designation
    return svc.SHEETS[0] if designation is None else designation.sheet


def _require_on_roster(db: Session, year: int, month: int, employee_id: str) -> None:
    """Refuse an acknowledgement for a month the employee is not on.

    ``acknowledge_start`` only checks that the employee *exists*, and
    ``timesheet_start_acks`` carries no foreign key, so without this an ack for
    someone whose ``doj`` is months away is stored and answered 204. That is not
    inert: ``start_confirmed`` is read live, so once he does reach the roster —
    a corrected ``doj``, an extended ``end_date`` — his row would render
    ``start_confirmed: true`` over a starting point nobody ever accepted.

    Deliberately a roster check, not an open-month check: a closed month must
    still accept the acknowledgement.
    """

    grid = svc.build_month(db, year, month, sheet=_sheet_of(db, year, month, employee_id))
    if not any(row.employee_id == employee_id for row in grid.rows):
        raise NotFoundError(
            "EMPLOYEE_NOT_ON_SHEET",
            f"{employee_id!r} is not on the {month}/{year} roster",
            employee_id=employee_id,
        )


@router.post("/designations", response_model=TimesheetDesignationRead)
def create_designation(
    payload: TimesheetDesignationCreate,
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("timesheet.edit"))],
) -> TimesheetDesignation:
    return svc.create_designation(db, payload.name_en, payload.name_ar, sheet=payload.sheet)


@router.patch("/designations/{designation_id}", response_model=TimesheetDesignationRead)
def rename_designation(
    designation_id: int,
    payload: TimesheetDesignationUpdate,
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("timesheet.edit"))],
) -> TimesheetDesignation:
    return svc.rename_designation(db, designation_id, payload.name_en, payload.name_ar)


# --------------------------------------------------------------------------- #
# the catalog — declared BEFORE /{year}/{month}, which would shadow it
# --------------------------------------------------------------------------- #


@router.get("/designations", response_model=list[TimesheetDesignationRead])
def list_designations(
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("timesheet.view"))],
) -> list[TimesheetDesignation]:
    return svc.list_designations(db)


@router.put("/designations/order", response_model=list[TimesheetDesignationRead])
def reorder_designations(
    payload: TimesheetDesignationOrder,
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("timesheet.edit"))],
) -> list[TimesheetDesignation]:
    svc.reorder_designations(db, payload.ids)
    return svc.list_designations(db)


@router.put("/{year}/{month}/roster", status_code=status.HTTP_204_NO_CONTENT)
def set_roster(
    year: Year,
    month: Month,
    payload: TimesheetRosterBatch,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("timesheet.edit"))],
) -> Response:
    svc.set_roster_assignments(db, year, month, payload.assignments, actor_id=user.id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


# --------------------------------------------------------------------------- #
# the grid
# --------------------------------------------------------------------------- #


@router.get("/{year}/{month}", response_model=TimesheetGridResponse)
def get_month(
    year: Year,
    month: Month,
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("timesheet.view"))],
    sheet: Sheet = "main",
) -> TimesheetGridResponse:
    return _grid(db, year, month, sheet)


@router.put("/{year}/{month}/cell", response_model=TimesheetGridResponse)
def set_cell(
    year: Year,
    month: Month,
    payload: TimesheetCellUpdate,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("timesheet.edit"))],
    sheet: Sheet = "main",
) -> TimesheetGridResponse:
    svc.set_cell(
        db,
        year,
        month,
        payload.employee_id,
        payload.day,
        payload.code,
        note=payload.note,
        user_id=user.id,
        actor=user.email,
    )
    return _grid(db, year, month, sheet)


@router.patch("/{year}/{month}", response_model=TimesheetGridResponse)
def patch_month(
    year: Year,
    month: Month,
    payload: TimesheetPeriodPatch,
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("timesheet.edit"))],
    sheet: Sheet = "main",
) -> TimesheetGridResponse:
    """The contracted post count: the line that splits the statistics."""

    if payload.post_count is not None:
        svc.set_post_count(db, year, month, payload.post_count)
    return _grid(db, year, month, sheet)


@router.post("/{year}/{month}/close", response_model=TimesheetGridResponse)
def close_month(
    year: Year,
    month: Month,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("timesheet.edit"))],
    sheet: Sheet = "main",
) -> TimesheetGridResponse:
    svc.close_month(db, year, month, user_id=user.id)
    return _grid(db, year, month, sheet)


@router.post("/{year}/{month}/reopen", response_model=TimesheetGridResponse)
def reopen_month(
    year: Year,
    month: Month,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("timesheet.edit"))],
    sheet: Sheet = "main",
) -> TimesheetGridResponse:
    svc.reopen_month(db, year, month, user_id=user.id)
    return _grid(db, year, month, sheet)


@router.post("/{year}/{month}/start-ack", status_code=status.HTTP_204_NO_CONTENT)
def acknowledge_start(
    year: Year,
    month: Month,
    payload: TimesheetStartAckRequest,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("timesheet.edit"))],
) -> Response:
    """Accept a mid-month joiner's starting point.

    Idempotent, and deliberately allowed on a closed month: it changes no cell,
    so refusing it after the seal would strand the flag forever.
    """

    _require_on_roster(db, year, month, payload.employee_id)
    svc.acknowledge_start(db, year, month, payload.employee_id, user_id=user.id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


# --------------------------------------------------------------------------- #
# the workbooks
# --------------------------------------------------------------------------- #


@router.get("/{year}/{month}/export")
def export_month(
    year: Year,
    month: Month,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("timesheet.edit"))],
    sheet: Sheet = "main",
    variant: Variant = "attendance",
    force: Annotated[bool, Query()] = False,
) -> Response:
    """Download a workbook and seal the month, or export blocked statistics as a draft.

    Preflight and rendering run before the seal so a refused download freezes nothing.
    Unsealed statistics drafts carry ``X-Timesheet-Draft: true``.

    Rendering runs outside the write lock, so the seal re-reads both sheets under
    it and goes on only when they still equal what was rendered. A month edited
    in between is rendered again from the fresh read; a month another download
    sealed first answers with the winning seal's workbook.
    """
    if force and variant != "statistics":
        raise ValidationFailedError(
            "TIMESHEET_FORCE_STATISTICS_ONLY",
            "Download anyway is available only for the statistics workbook.",
        )
    grids, blocking_count = _preflight(db, year, month, allow_blocked=force)
    grid = grids[sheet]
    response = _workbook(grid, variant)
    if blocking_count:
        if grid.closed_at is None:
            response.headers["X-Timesheet-Draft"] = "true"
            log.info(
                "Statistics draft downloaded: user_id=%s month=%04d-%02d blocking_count=%d",
                user.id,
                year,
                month,
                blocking_count,
            )
        return response
    if grid.closed_at is not None:
        return response

    held = svc.close_month(db, year, month, user_id=user.id, expected=grids)
    attempts = 1
    while held != grids:
        if held[sheet].closed_at is not None:
            return _workbook(held[sheet], variant)  # another download sealed first
        if attempts == _SEAL_ATTEMPTS:
            raise ConflictError(
                "TIMESHEET_CHANGED",
                "The month kept changing while its workbook was prepared. Download it again.",
                year=year,
                month=month,
            )
        grids = held
        response = _workbook(grids[sheet], variant)
        held = svc.close_month(db, year, month, user_id=user.id, expected=grids)
        attempts += 1
    return response


@router.get("/employee/{employee_id}/{year}/{month}/export")
def export_employee(
    employee_id: str,
    year: Year,
    month: Month,
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("timesheet.view"))],
    # A bounded int, not ``Literal[1, 2]``: pydantic does not coerce the query
    # string "2" to the literal 2, so the two-month form would 422 on arrival.
    months: Annotated[int, Query(ge=1, le=2)] = 1,
) -> Response:
    """One employee's own sheet. Freezes nothing, so ``timesheet.view`` is enough.

    ``months=2`` is the resignation and termination handover HR asked for: the
    month of departure and the one before it, earlier sheet first, named for the
    later month. ``render_single`` cannot produce a second sheet, so the span
    renderer takes both grids.

    The span renderer tolerates a month he was not on the roster for, and the
    name follows it: someone who finished in the **earlier** month is exactly the
    handover this parameter exists for, so the later month's name is used
    whenever it can be resolved and the earlier grid names the file otherwise.
    A man on neither month still 404s, out of ``render_single_span``.
    """

    sheet = _sheet_of(db, year, month, employee_id)
    grid = svc.build_month(db, year, month, sheet=sheet)
    if months == 1:
        return _attachment(
            timesheet_xlsx.render_single(grid, employee_id),
            timesheet_xlsx.filename_for_single(grid, employee_id),
        )
    earlier_year, earlier_month = svc.previous_month(year, month)
    earlier_sheet = _sheet_of(db, earlier_year, earlier_month, employee_id)
    earlier = svc.build_month(db, earlier_year, earlier_month, sheet=earlier_sheet)
    payload = timesheet_xlsx.render_single_span([earlier, grid], employee_id)
    named = grid if any(row.employee_id == employee_id for row in grid.rows) else earlier
    return _attachment(payload, timesheet_xlsx.filename_for_single(named, employee_id))


__all__ = ["router"]
