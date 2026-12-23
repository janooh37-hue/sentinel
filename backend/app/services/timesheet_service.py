"""The monthly time-sheet grid: one month of one site resolved to printable rows.

Two deliverables come off the same grid. The HR attendance sheet prints
``GridRow.codes`` — the truth about each day — while the client statistics
print every day above the contracted post line as manned and pack the month's
real ``AL``/``SL``/``AB``/``TR`` totals below it, in that order, row by row.
Drivers have no room below the line (two or three rows against one month-wide
post count), so their statistics sheet prints every day as manned and their
leave joins Main's totals instead. The month's leave is neither invented nor
hidden: each code's monthly total survives on Main, and a total that does not
fit below the line is a blocking issue rather than a silent loss.

Day codes themselves are not decided here. :mod:`app.core.timesheet_codes` owns
that as a pure function of dates, leave rows, absences and manual overrides; this
module's job is to decide *who* is on the sheet, in what order, and which of the
two blocks each row lands in — and to freeze the answer when the month closes,
because the sheet goes to HQ HR and to the client and a later re-download must
reproduce what they hold rather than absorb a leave recorded afterwards.

Loads are batched per month, never per row: the main sheet is 275 rows and
would otherwise be 275 round trips per load.
"""

from __future__ import annotations

import calendar
import json
from collections import Counter, defaultdict
from collections.abc import Iterable, Iterator, Mapping, Sequence
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import UTC, date, datetime
from itertools import chain, repeat
from typing import Final, cast

from sqlalchemy import and_, func, select, text
from sqlalchemy.orm import Session, SessionTransactionOrigin, outerjoin
from sqlalchemy.sql import ColumnElement, Join

from app.api.errors import ConflictError, NotFoundError, ValidationFailedError
from app.core.constants import DESIGNATION_SEED, TIMESHEET_SHEETS, nationality_en
from app.core.leave_lifecycle import canonical_status, english_part
from app.core.timesheet_codes import (
    CODE_ABSENT,
    CODE_ANNUAL,
    CODE_NATIONAL,
    CODE_NEW,
    CODE_OFF_ROSTER,
    CODE_PRESENT,
    CODE_SICK,
    EMITTED_CODES,
    UNKNOWN_LEAVE,
    LeaveSpan,
    in_roster,
    is_void,
    leave_code,
    month_codes,
)
from app.db.models import (
    Absence,
    AuditLog,
    Employee,
    EmployeeStatusEvent,
    Leave,
    TimesheetDesignation,
    TimesheetOverride,
    TimesheetPeriod,
    TimesheetRosterAssignment,
    TimesheetSnapshotRow,
    TimesheetStartAck,
    User,
)
from app.db.repos._locking import begin_immediate_if_idle
from app.schemas.employee import EMPLOYEE_STATUS_LOANED, WORKING_STATUSES
from app.schemas.timesheet import TimesheetRosterAssignmentWrite
from app.services import absence_service
from app.services.employee_status_history import KIND_APPLIED, KIND_CHANGED, KIND_IMPORTED

#: The manual red block: a day the operator declares outside the billing window.
#: Derived by nothing — the engine never emits it — and kept by both statistics
#: blocks, because forcing it to ``P`` would put the day back on the invoice.
CODE_BLOCKED: Final[str] = "X"

#: Contracted posts for a month with no ``TimesheetPeriod`` row.
DEFAULT_POST_COUNT: Final[int] = 249

#: The two workbooks. Drivers have always been reported separately.
SHEETS: Final[tuple[str, str]] = TIMESHEET_SHEETS

#: What :func:`set_cell` accepts. ``EMITTED_CODES`` is a *tuple*, so it is
#: unpacked — ``EMITTED_CODES | {...}`` is a ``TypeError``.
CELL_CODES: Final[frozenset[str]] = frozenset({*EMITTED_CODES, CODE_BLOCKED})

#: The cells the statistics keep as they are, in **both** blocks. Both roster
#: edges, because a day off the roster is not a manned post; and ``X``, because a
#: red-blocked day is outside the billing window and forcing it to ``P`` would
#: put it back on the client's invoice. Block 2's packing steps over them.
STAT_FIXED: Final[frozenset[str]] = frozenset({CODE_NEW, CODE_OFF_ROSTER, CODE_BLOCKED})

#: The month totals block 2 carries, in the order it prints them: every ``AL``
#: before the first ``SL``, every ``SL`` before the first ``AB``, and so on.
STAT_PACK_ORDER: Final[tuple[str, ...]] = (CODE_ANNUAL, CODE_SICK, CODE_ABSENT, CODE_NATIONAL)


#: Sorts a row with no rank behind every ranked one.
_UNRANKED: Final[int] = 10**9


@dataclass(frozen=True, slots=True)
class AttendanceRow:
    employee_id: str
    row_no: int
    name_en: str
    nationality_en: str | None
    designation_en: str | None
    codes: list[str | None]  # 31 entries, None past month end


@dataclass(frozen=True, slots=True)
class GridRow(AttendanceRow):
    designation_ar: str | None
    rank_order: int | None
    stat_codes: list[str | None]  # the client variant of the same row
    stat_block: int  # 1 = billable block, 2 = below the post line
    joined_day: int | None  # doj falls inside this month -> NG head
    left_day: int | None  # end_date falls inside this month -> `-` tail
    start_confirmed: bool  # operator acknowledged the NG head
    notes: dict[int, str]  # day -> absence note, for the cell tooltip
    designation_id: int | None = None
    edits: dict[int, CellEdit] = field(default_factory=dict)


@dataclass(frozen=True, slots=True)
class Issue:
    employee_id: str
    kind: str
    #  blocking: "no_designation" | "no_nationality" | "stat_overflow"
    #  warning:  "unknown_leave" | "overlapping_leave" | "departed_but_active"
    #            | "no_doj" | "duplicate_name" | "amended_leave" | "deleted_leave"
    #  ``stat_overflow`` is about the month, not a person: ``employee_id`` is
    #  ``""`` and ``count`` is the number of leave days left unprinted.
    detail: str
    count: int | None = None
    suggested_post_count: int | None = None  # largest split that fits all leave
    leave_id: int | None = None  # the live leave named by a warning


@dataclass(frozen=True, slots=True)
class CellEdit:
    """A persisted manual cell: the override or absence row behind it."""

    code: str
    by: str | None
    at: datetime


@dataclass(frozen=True, slots=True)
class Removed:
    """Someone who finished LAST month and is therefore not on this roster.

    Reported so the page can say who dropped off and why: this is the rule the
    client's invoice depends on, and it is invisible by construction.
    """

    employee_id: str
    name_en: str
    end_date: date
    last_day: int  # day of the month he finished
    month: int  # the month he finished in
    year: int  # ...and its year, so a Dec -> Jan step still reads right
    designation_id: int | None = None
    designation_en: str | None = None
    designation_ar: str | None = None


@dataclass(frozen=True, slots=True)
class MonthGrid:
    year: int
    month: int
    days_in_month: int
    sheet: str  # "main" | "drivers"
    post_count: int
    rows: list[GridRow]
    blocking: list[Issue]
    warnings: list[Issue]
    removed: list[Removed]  # departures that took effect before this month
    closed_at: datetime | None
    closed_by: str | None  # the display name behind TimesheetPeriod.closed_by


@dataclass(frozen=True, slots=True)
class EmployeeMonth:
    """An individual attendance sheet, blank if the employee missed the month."""

    year: int
    month: int
    days_in_month: int
    sheet: str
    row: AttendanceRow | None


# --------------------------------------------------------------------------- #
# small pure helpers
# --------------------------------------------------------------------------- #


def _utcnow() -> datetime:
    """Naive UTC, matching every other timestamp column in this database."""

    return datetime.now(UTC).replace(tzinfo=None)


def _month_bounds(year: int, month: int) -> tuple[int, date, date]:
    days_in_month = calendar.monthrange(year, month)[1]
    return days_in_month, date(year, month, 1), date(year, month, days_in_month)


def previous_month(year: int, month: int) -> tuple[int, int]:
    return (year - 1, 12) if month == 1 else (year, month - 1)


def _id_sort_key(employee_id: str) -> tuple[int, str]:
    digits = employee_id.lstrip("Gg")
    return (int(digits), "") if digits.isdigit() else (_UNRANKED, employee_id)


def _statistics(
    codes_by_row: Sequence[Sequence[str | None]],
    post_count: int,
    *,
    carried: Iterable[Sequence[str | None]] = (),
) -> list[list[str | None]]:
    """The client variant of a whole sheet, rows in printed order.

    Above the line (``row_no <= post_count``) every day prints as a manned post.
    The month's real ``AL``/``SL``/``AB``/``TR`` days are counted over **every**
    row, plus the ``carried`` rows of another sheet (the Drivers, on Main), and
    packed below the line in :data:`STAT_PACK_ORDER`, row by row, day 1 onward,
    then ``P`` once the totals run out. A block-2 row's own codes are
    overwritten: its leave is already in the totals. :data:`STAT_FIXED` cells
    and the days past month end keep their value in both blocks and are never a
    packing slot. Totals that outlast block 2 are not printed; see
    :func:`_overflow_issues`.
    """

    owed = Counter(
        code for codes in chain(codes_by_row, carried) for code in codes if code in STAT_PACK_ORDER
    )
    packing = chain.from_iterable(repeat(code, owed[code]) for code in STAT_PACK_ORDER)
    result: list[list[str | None]] = []
    for row_no, codes in enumerate(codes_by_row, start=1):
        result.append(
            [
                code
                if code is None or code in STAT_FIXED
                else CODE_PRESENT
                if row_no <= post_count
                else next(packing, CODE_PRESENT)
                for code in codes
            ]
        )
    return result


def _fitting_post_count(rows: Sequence[GridRow], post_count: int, unplaced: int) -> int | None:
    """The largest post count that fits an already-overflowing sheet.

    Every slot below the current line is filled, so only the shortfall
    (including carried leave) still needs room. Move the line up one row at a
    time, skipping fixed cells and days past month end just as packing does.
    """

    for index in range(min(post_count, len(rows)) - 1, -1, -1):
        unplaced -= sum(code is not None and code not in STAT_FIXED for code in rows[index].codes)
        if unplaced <= 0:
            return index  # this row is now the first below the line
    return None


def _overflow_issues(
    rows: Sequence[GridRow], post_count: int, *, carried: Iterable[Sequence[str | None]] = ()
) -> list[Issue]:
    """Leave days the statistics could not print below the line.

    The packing only ever moves a code, so the shortfall is the month's real
    leave — this sheet's plus the ``carried`` Drivers' — minus the leave the
    statistics print. Blocking, because a workbook that silently drops leave
    bills the client for posts nobody manned.
    """

    unplaced = sum(
        sum(code in STAT_PACK_ORDER for code in row.codes)
        - sum(code in STAT_PACK_ORDER for code in row.stat_codes)
        for row in rows
    ) + sum(code in STAT_PACK_ORDER for codes in carried for code in codes)
    if unplaced <= 0:
        return []
    days = "1 leave day does" if unplaced == 1 else f"{unplaced} leave days do"
    suggested = _fitting_post_count(rows, post_count, unplaced)
    detail = f"{days} not fit below the line. "
    if suggested is None:
        # ``unplaced`` is today's shortfall, not the one at zero posts, so the
        # sentence must not attach the number to that hypothetical split.
        detail += "Lowering the post count, even to 0, cannot make room for all of it."
    else:
        detail += f"Set the post count to {suggested}."
    return [
        Issue(
            "",
            "stat_overflow",
            detail,
            count=unplaced,
            suggested_post_count=suggested,
        )
    ]


def _edge_day(value: date | None, year: int, month: int) -> int | None:
    """A roster edge reported as a day number, when it falls inside this month."""

    if value is not None and (value.year, value.month) == (year, month):
        return value.day
    return None


def _edits(
    overrides: Iterable[TimesheetOverride],
    absences: Iterable[Absence],
    names: Mapping[int, str],
) -> dict[int, CellEdit]:
    edits = {
        row.date.day: CellEdit(
            CODE_ABSENT,
            names.get(row.created_by) if row.created_by is not None else None,
            row.created_at,
        )
        for row in absences
    }
    edits.update(
        {
            row.day: CellEdit(
                row.code,
                names.get(row.created_by) if row.created_by is not None else None,
                row.created_at,
            )
            for row in overrides
        }
    )
    return edits


def _notes(absences: Iterable[Absence]) -> dict[int, str]:
    """Day -> absence note, so the cell tooltip needs no second request."""

    return {row.date.day: row.note for row in absences if row.note}


def _covers_day(employee: Employee, day: date) -> bool:
    """True when ``day`` is inside the employee's roster window.

    Exactly the call :func:`in_roster` makes for a whole month, narrowed to one
    day, so this can never disagree with the ``NG`` / ``-`` cells the engine
    writes from the same two dates.
    """

    return in_roster(doj=employee.doj, end_date=employee.end_date, month_start=day, month_end=day)


def _sheet_or_main(designation_sheet: str | None) -> str:
    """Someone with no designation belongs on Main, where preflight can flag him."""

    return SHEETS[0] if designation_sheet is None else designation_sheet


def _designation_sheet(designation: TimesheetDesignation | None) -> str:
    return _sheet_or_main(designation.sheet if designation is not None else None)


def _row_sort_key(employee_id: str, rank: int | None) -> tuple[int, tuple[int, str]]:
    """Rank first, then the numeric part of the ID; unranked and non-numeric last."""

    return (_UNRANKED if rank is None else rank, _id_sort_key(employee_id))


def _leave_spans(leaves: Iterable[Leave]) -> list[LeaveSpan]:
    return [LeaveSpan(row.leave_type, row.start_date, row.end_date, row.status) for row in leaves]


def _live_leaves(leaves: Iterable[Leave]) -> list[Leave]:
    """Leaves that reach the sheet: not soft-deleted, not cancelled or rejected."""

    return [row for row in leaves if not is_void(row.status)]


# --------------------------------------------------------------------------- #
# batched month loads
# --------------------------------------------------------------------------- #


def _designations_by_id(db: Session) -> dict[int, TimesheetDesignation]:
    return {row.id: row for row in db.execute(select(TimesheetDesignation)).scalars()}


def _roster_assignments_on(db: Session, month_start: date) -> dict[str, TimesheetRosterAssignment]:
    latest = (
        select(
            TimesheetRosterAssignment.employee_id,
            func.max(TimesheetRosterAssignment.effective_from).label("effective_from"),
        )
        .where(TimesheetRosterAssignment.effective_from <= month_start)
        .group_by(TimesheetRosterAssignment.employee_id)
        .subquery()
    )
    rows = db.execute(
        select(TimesheetRosterAssignment).join(
            latest,
            and_(
                TimesheetRosterAssignment.employee_id == latest.c.employee_id,
                TimesheetRosterAssignment.effective_from == latest.c.effective_from,
            ),
        )
    ).scalars()
    return {row.employee_id: row for row in rows}


def _designation_for(
    employee_id: str,
    assignments: Mapping[str, TimesheetRosterAssignment],
    designations: Mapping[int, TimesheetDesignation],
) -> TimesheetDesignation | None:
    assignment = assignments.get(employee_id)
    if assignment is None or assignment.designation_id is None:
        return None
    return designations.get(assignment.designation_id)


def _employee_designations_on(month_start: date) -> Join:
    """Employees with their latest effective assignment, if any."""

    latest = (
        select(func.max(TimesheetRosterAssignment.effective_from))
        .where(
            TimesheetRosterAssignment.employee_id == Employee.id,
            TimesheetRosterAssignment.effective_from <= month_start,
        )
        .correlate(Employee)
        .scalar_subquery()
    )
    roster = outerjoin(
        Employee,
        TimesheetRosterAssignment,
        and_(
            TimesheetRosterAssignment.employee_id == Employee.id,
            TimesheetRosterAssignment.effective_from == latest,
        ),
    )
    return outerjoin(
        roster,
        TimesheetDesignation,
        TimesheetDesignation.id == TimesheetRosterAssignment.designation_id,
    )


def _employee_and_designation_on(
    db: Session, month_start: date, employee_id: str
) -> tuple[Employee, TimesheetDesignation | None]:
    result = db.execute(
        select(Employee, TimesheetDesignation)
        .select_from(_employee_designations_on(month_start))
        .where(Employee.id == employee_id)
    ).one_or_none()
    if result is None:
        raise NotFoundError(
            "EMPLOYEE_NOT_FOUND", f"No employee {employee_id!r}", employee_id=employee_id
        )
    employee, designation = result
    return employee, designation


def employee_sheet(db: Session, year: int, month: int, employee_id: str) -> str:
    """The workbook selected by an employee's effective designation for the month."""

    _, designation = _employee_and_designation_on(db, date(year, month, 1), employee_id)
    return _designation_sheet(designation)


def _period(db: Session, year: int, month: int) -> TimesheetPeriod | None:
    return db.execute(
        select(TimesheetPeriod).where(TimesheetPeriod.year == year, TimesheetPeriod.month == month)
    ).scalar_one_or_none()


def _departed_from_loaned(db: Session) -> set[str]:
    """Non-working employees whose latest exit from a working status was from Loaned."""
    latest = (
        select(
            EmployeeStatusEvent.employee_id,
            func.max(EmployeeStatusEvent.id).label("event_id"),
        )
        .join(Employee, Employee.id == EmployeeStatusEvent.employee_id)
        .where(
            Employee.status.not_in(WORKING_STATUSES),
            EmployeeStatusEvent.from_status.in_(WORKING_STATUSES),
            EmployeeStatusEvent.to_status.not_in(WORKING_STATUSES),
            EmployeeStatusEvent.kind.in_((KIND_CHANGED, KIND_APPLIED, KIND_IMPORTED)),
        )
        .group_by(EmployeeStatusEvent.employee_id)
        .subquery()
    )
    return set(
        db.scalars(
            select(EmployeeStatusEvent.employee_id)
            .join(latest, EmployeeStatusEvent.id == latest.c.event_id)
            .where(EmployeeStatusEvent.from_status == EMPLOYEE_STATUS_LOANED)
        )
    )


def _paid_on_timesheet(employee_id: str, status: str, departed_from_loaned: set[str]) -> bool:
    # ponytail: regenerated unsealed historical months follow current status/last working exit;
    # resolve EmployeeStatusEvent history per month if historical eligibility is needed.
    return status != EMPLOYEE_STATUS_LOANED and employee_id not in departed_from_loaned


def _roster(
    db: Session, month_start: date, month_end: date, departed_from_loaned: set[str]
) -> list[Employee]:
    """Everyone paid here and employed for at least one day of the month.

    A departure from Active keeps the employee on the sheet for the month he
    left — the copy HR receives on termination — and drops him the month after.

    The predicate is deliberately not pushed into the WHERE clause.
    :func:`in_roster` is the one place the two roster edges are decided, and the
    engine reads the same pair of dates when it writes the ``NG`` head and the
    ``-`` tail; a hand-written SQL copy of it is a second definition that can
    drift. The table is the site's staff — a few hundred rows — so reading all of
    it is cheaper than the risk.
    """

    return [
        employee
        for employee in db.execute(select(Employee)).scalars()
        if _paid_on_timesheet(employee.id, employee.status, departed_from_loaned)
        and in_roster(
            doj=employee.doj,
            end_date=employee.end_date,
            month_start=month_start,
            month_end=month_end,
        )
    ]


def _undeleted_leaves_in_month(month_start: date, month_end: date) -> ColumnElement[bool]:
    return and_(
        Leave.deleted_at.is_(None),
        Leave.start_date <= month_end,
        Leave.end_date >= month_start,
    )


def _leaves_by_employee(db: Session, month_start: date, month_end: date) -> dict[str, list[Leave]]:
    rows = db.scalars(select(Leave).where(_undeleted_leaves_in_month(month_start, month_end)))
    out: dict[str, list[Leave]] = defaultdict(list)
    for row in rows:
        out[row.employee_id].append(row)
    return out


def _absences_by_employee(
    db: Session, month_start: date, month_end: date
) -> dict[str, list[Absence]]:
    rows = db.execute(
        select(Absence).where(Absence.date >= month_start, Absence.date <= month_end)
    ).scalars()
    out: dict[str, list[Absence]] = defaultdict(list)
    for row in rows:
        out[row.employee_id].append(row)
    return out


def _overrides_by_employee(
    db: Session, year: int, month: int
) -> dict[str, list[TimesheetOverride]]:
    rows = db.execute(
        select(TimesheetOverride).where(
            TimesheetOverride.year == year, TimesheetOverride.month == month
        )
    ).scalars()
    out: dict[str, list[TimesheetOverride]] = defaultdict(list)
    for row in rows:
        out[row.employee_id].append(row)
    return out


def _start_acks(db: Session, year: int, month: int) -> set[str]:
    return set(
        db.execute(
            select(TimesheetStartAck.employee_id).where(
                TimesheetStartAck.year == year, TimesheetStartAck.month == month
            )
        ).scalars()
    )


def _employees_by_id(db: Session, employee_ids: Sequence[str]) -> dict[str, Employee]:
    if not employee_ids:
        return {}
    rows = db.execute(select(Employee).where(Employee.id.in_(employee_ids))).scalars()
    return {row.id: row for row in rows}


def _display_names(db: Session, user_ids: Iterable[int | None]) -> dict[int, str]:
    ids = {user_id for user_id in user_ids if user_id is not None}
    if not ids:
        return {}
    users = db.execute(select(User).where(User.id.in_(ids))).scalars()
    return {user.id: user.display_name or user.email for user in users}


def _display_name(db: Session, user_id: int | None) -> str | None:
    if user_id is None:
        return None
    user = db.get(User, user_id)
    if user is None:
        return None
    return user.display_name or user.email


# --------------------------------------------------------------------------- #
# preflight
# --------------------------------------------------------------------------- #


def _blocking_issues(
    members: Sequence[tuple[Employee, TimesheetDesignation | None]],
) -> list[Issue]:
    """What must be fixed before the workbook can be produced.

    Both columns are printed, and neither has a defensible fallback: a blank
    designation loses the row's place in the client's ranked roster, and an
    unmapped nationality would print Arabic into an English column.
    """

    issues: list[Issue] = []
    for employee, designation in members:
        if designation is None:
            issues.append(
                Issue(employee.id, "no_designation", f"{employee.name_en} has no designation.")
            )
        if nationality_en(employee.nationality) is None:
            issues.append(
                Issue(
                    employee.id,
                    "no_nationality",
                    f"{employee.name_en}: nationality {employee.nationality or '(blank)'} "
                    "is not a recognised country.",
                )
            )
    return issues


def _overlapping_leave_issues(employee: Employee, leaves: Sequence[Leave]) -> list[Issue]:
    """Two live leave rows of the same type whose ranges intersect.

    Same-type only: an annual leave inside a national-service stint is a ranking
    question the engine already answers, while two overlapping annual leaves are
    a double entry nobody meant to file.
    """

    by_type: dict[str, list[Leave]] = defaultdict(list)
    for row in leaves:
        by_type[english_part(row.leave_type)].append(row)

    issues: list[Issue] = []
    for leave_type, rows in by_type.items():
        rows.sort(key=lambda row: (row.start_date, row.id))
        covered_to = rows[0].end_date
        for row in rows[1:]:
            if row.start_date <= covered_to:
                issues.append(
                    Issue(
                        employee.id,
                        "overlapping_leave",
                        f"{employee.name_en}: two {leave_type} rows overlap on "
                        f"{row.start_date:%Y-%m-%d}.",
                        leave_id=row.id,
                    )
                )
            covered_to = max(covered_to, row.end_date)
    return issues


def _leave_change_issues(
    db: Session,
    members: Sequence[tuple[Employee, TimesheetDesignation | None]],
    *,
    leaves_by_employee: Mapping[str, list[Leave]],
    month_start: date,
    month_end: date,
) -> list[Issue]:
    """Warn when an approved leave changed or disappeared after approval."""

    employees = {employee.id: employee for employee, _designation in members}
    member_ids = tuple(employees)
    if not member_ids:
        return []

    deleted_candidates: list[Leave] = []
    deleted_rows = db.execute(
        select(Leave).where(
            Leave.deleted_at.is_not(None),
            # Training cover is rewritten on every change; no leave was deleted.
            Leave.training_enrolment_id.is_(None),
            Leave.employee_id.in_(member_ids),
            Leave.start_date <= month_end,
            Leave.end_date >= month_start,
        )
    ).scalars()
    for row in deleted_rows:
        code = leave_code(row.leave_type)
        if code is None or canonical_status(row.status) not in ("Approved", "Completed"):
            continue
        first = max(row.start_date, month_start)
        last = min(row.end_date, month_end)
        required_days = set(range(first.day, last.day + 1))
        covered_days: set[int] = set()
        for live in _live_leaves(leaves_by_employee.get(row.employee_id, ())):
            if leave_code(live.leave_type) != code:
                continue
            live_first = max(live.start_date, month_start)
            live_last = min(live.end_date, month_end)
            if live_first <= live_last:
                covered_days.update(range(live_first.day, live_last.day + 1))
        if required_days <= covered_days:
            continue
        deleted_candidates.append(row)

    candidates: list[tuple[str, Leave, str]] = [
        (row.employee_id, row, "deleted_leave") for row in deleted_candidates
    ]
    candidates.extend(
        (employee.id, row, "amended_leave")
        for employee, _designation in members
        for row in _live_leaves(leaves_by_employee.get(employee.id, ()))
    )
    candidate_ids = [str(row.id) for _employee_id, row, _kind in candidates]
    if not candidate_ids:
        return []

    audit_rows = db.execute(
        select(AuditLog)
        .where(
            AuditLog.entity_type == "leave",
            AuditLog.action.in_(("leave.amended", "leave.deleted")),
            AuditLog.entity_id.in_(candidate_ids),
        )
        .order_by(AuditLog.ts, AuditLog.id)
    ).scalars()
    audits: dict[tuple[str, str], AuditLog] = {}
    for audit_row in audit_rows:
        if audit_row.entity_id is None:
            continue
        audits[(audit_row.entity_id, audit_row.action)] = audit_row

    actor_emails = {audit.actor for audit in audits.values() if audit.actor is not None}
    actor_names: dict[str, str] = {}
    if actor_emails:
        users = db.execute(select(User).where(User.email.in_(actor_emails))).scalars()
        actor_names = {user.email: user.display_name or user.email for user in users}

    def who(audit: AuditLog | None) -> str:
        if audit is None or audit.actor is None:
            return "an unrecorded user"
        return actor_names.get(audit.actor, audit.actor)

    issues: list[tuple[str, date, int, Issue]] = []
    for employee_id, row, kind in candidates:
        employee = employees[employee_id]
        action = "leave.deleted" if kind == "deleted_leave" else "leave.amended"
        change_audit = audits.get((str(row.id), action))
        if kind == "deleted_leave":
            when = change_audit.ts if change_audit is not None else row.deleted_at
            assert when is not None
            detail = (
                f"{employee.name_en}: {english_part(row.leave_type)} "
                f"{row.start_date:%Y-%m-%d} → {row.end_date:%Y-%m-%d} "
                f"({canonical_status(row.status)}) was deleted by {who(change_audit)} "
                f"on {when:%Y-%m-%d}."
            )
        else:
            if change_audit is None:
                continue
            data = json.loads(change_audit.payload or "{}")
            old = data.get("from", {}).get("end")
            new = data.get("to", {}).get("end")
            reason = data.get("reason") or ""
            detail = (
                f"{employee.name_en}: {english_part(row.leave_type)} "
                f"from {row.start_date:%Y-%m-%d} was amended by {who(change_audit)} "
                f"on {change_audit.ts:%Y-%m-%d}: end {old} → {new}"
                f"{f' ({reason})' if reason else ''}. The printed form still shows {old}."
            )
        issue = Issue(
            employee_id, kind, detail, leave_id=row.id if kind == "amended_leave" else None
        )
        issues.append((employee_id, row.start_date, row.id, issue))

    issues.sort(key=lambda item: (item[0], item[1], item[2]))
    return [issue for _employee_id, _start_date, _leave_id, issue in issues]


def _warning_issues(
    db: Session,
    members: Sequence[tuple[Employee, TimesheetDesignation | None]],
    *,
    leaves_by_employee: Mapping[str, list[Leave]],
    assignments: Mapping[str, TimesheetRosterAssignment],
    designations: Mapping[int, TimesheetDesignation],
    departed_from_loaned: set[str],
    month_start: date,
    month_end: date,
    sheet: str,
) -> list[Issue]:
    """Everything worth telling the operator that does not stop the download."""

    issues: list[Issue] = []
    names: dict[str, list[Employee]] = defaultdict(list)

    for employee, _designation in members:
        names[employee.name_en].append(employee)
        if employee.doj is None:
            issues.append(
                Issue(employee.id, "no_doj", f"{employee.name_en} has no date of joining.")
            )
        leaves = _live_leaves(leaves_by_employee.get(employee.id, ()))
        for row in leaves:
            if english_part(row.leave_type) == UNKNOWN_LEAVE:
                issues.append(
                    Issue(
                        employee.id,
                        "unknown_leave",
                        f"{employee.name_en}: leave from {row.start_date:%Y-%m-%d} has no type; "
                        "counted as annual leave.",
                        leave_id=row.id,
                    )
                )
        issues.extend(_overlapping_leave_issues(employee, leaves))

    issues.extend(
        _leave_change_issues(
            db,
            members,
            leaves_by_employee=leaves_by_employee,
            month_start=month_start,
            month_end=month_end,
        )
    )

    for name, sharers in names.items():
        if len(sharers) > 1:
            issues.extend(
                Issue(employee.id, "duplicate_name", f"{name} appears {len(sharers)} times.")
                for employee in sharers
            )

    # Off the roster but still working: the departure explains a row the
    # operator expected to see, so it is reported even though there is no row.
    departed = db.execute(
        select(Employee).where(
            Employee.end_date.is_not(None),
            Employee.end_date < month_start,
            Employee.status.in_(WORKING_STATUSES),
        )
    ).scalars()
    issues.extend(
        Issue(
            employee.id,
            "departed_but_active",
            f"{employee.name_en} finished on {employee.end_date:%Y-%m-%d} but is still "
            f"{employee.status}.",
        )
        for employee in departed
        if employee.end_date is not None
        and _paid_on_timesheet(employee.id, employee.status, departed_from_loaned)
        and _designation_sheet(_designation_for(employee.id, assignments, designations)) == sheet
    )
    return issues


def _sealed_issues(rows: Sequence[GridRow]) -> list[Issue]:
    """The preflight for a closed month, read off the frozen rows.

    Deliberately not recomputed from the live employee records: the sheet has
    already gone out, and a designation edited next year must not be able to make
    a workbook the client already holds refuse to re-download.
    """

    issues: list[Issue] = []
    for row in rows:
        if row.designation_en is None:
            issues.append(
                Issue(
                    row.employee_id,
                    "no_designation",
                    f"{row.name_en} was sealed with no designation.",
                )
            )
        if row.nationality_en is None:
            issues.append(
                Issue(
                    row.employee_id,
                    "no_nationality",
                    f"{row.name_en} was sealed with no nationality.",
                )
            )
    return issues


def _removed(
    db: Session,
    year: int,
    month: int,
    *,
    designations: Mapping[int, TimesheetDesignation],
    departed_from_loaned: set[str],
    sheet: str,
) -> list[Removed]:
    """Who was on last month's workbook and is deliberately absent from this one."""

    prev_year, prev_month = previous_month(year, month)
    _, prev_start, prev_end = _month_bounds(prev_year, prev_month)
    assignments = _roster_assignments_on(db, prev_start)
    candidates = db.execute(
        select(Employee).where(Employee.end_date >= prev_start, Employee.end_date <= prev_end)
    ).scalars()

    out: list[Removed] = []
    for employee in candidates:
        if employee.end_date is None or not _paid_on_timesheet(
            employee.id, employee.status, departed_from_loaned
        ):
            continue
        designation = _designation_for(employee.id, assignments, designations)
        # Without a designation there was no post to replace.
        if designation is None or designation.sheet != sheet:
            continue
        out.append(
            Removed(
                employee_id=employee.id,
                name_en=employee.name_en,
                end_date=employee.end_date,
                last_day=employee.end_date.day,
                month=prev_month,
                year=prev_year,
                designation_id=designation.id,
                designation_en=designation.name_en,
                designation_ar=designation.name_ar,
            )
        )
    out.sort(key=lambda row: (row.last_day, _id_sort_key(row.employee_id)))
    return out


# --------------------------------------------------------------------------- #
# the grid
# --------------------------------------------------------------------------- #


def _members(
    db: Session,
    *,
    month_start: date,
    month_end: date,
    assignments: Mapping[str, TimesheetRosterAssignment],
    designations: Mapping[int, TimesheetDesignation],
    departed_from_loaned: set[str],
    sheet: str,
) -> list[tuple[Employee, TimesheetDesignation | None]]:
    """The sheet's roster in printed order, each member with its designation.

    Needed by both branches of :func:`build_month`: the live one turns it into
    rows, and the sealed one still reports warnings off it, because a warning is
    about the live records rather than about the workbook that went out.
    """

    members = [
        (employee, designation)
        for employee, designation in (
            (
                employee,
                _designation_for(employee.id, assignments, designations),
            )
            for employee in _roster(db, month_start, month_end, departed_from_loaned)
        )
        if _designation_sheet(designation) == sheet
    ]
    members.sort(
        key=lambda member: _row_sort_key(
            member[0].id, member[1].rank_order if member[1] is not None else None
        )
    )
    return members


def _member_codes(
    year: int,
    month: int,
    members: Sequence[tuple[Employee, TimesheetDesignation | None]],
    *,
    leaves_by_employee: Mapping[str, list[Leave]],
    absences: Mapping[str, list[Absence]],
    overrides: Mapping[str, list[TimesheetOverride]],
) -> list[list[str | None]]:
    """Every member's attendance codes, in the order given, off the batched loads."""

    return [
        month_codes(
            year,
            month,
            doj=employee.doj,
            end_date=employee.end_date,
            leaves=_leave_spans(leaves_by_employee.get(employee.id, ())),
            absences=[row.date for row in absences.get(employee.id, [])],
            overrides={row.day: row.code for row in overrides.get(employee.id, [])},
        )
        for employee, _designation in members
    ]


def _live_rows(
    year: int,
    month: int,
    *,
    members: Sequence[tuple[Employee, TimesheetDesignation | None]],
    codes_by_row: Sequence[list[str | None]],
    post_count: int,
    carried: Sequence[Sequence[str | None]],
    absences: Mapping[str, list[Absence]],
    overrides: Mapping[str, list[TimesheetOverride]],
    names: Mapping[int, str],
    acks: set[str],
) -> list[GridRow]:
    """Recompute the whole sheet from the live records.

    The attendance codes of every row come first: the statistics are a function
    of the whole sheet's month totals (plus any ``carried`` sheet's), never of
    one row alone.
    """

    stat_codes_by_row = _statistics(codes_by_row, post_count, carried=carried)

    rows: list[GridRow] = []
    for row_no, ((employee, designation), codes, stat_codes) in enumerate(
        zip(members, codes_by_row, stat_codes_by_row, strict=True), start=1
    ):
        employee_absences = absences.get(employee.id, [])
        employee_overrides = overrides.get(employee.id, [])
        rows.append(
            GridRow(
                employee_id=employee.id,
                row_no=row_no,
                name_en=employee.name_en,
                nationality_en=nationality_en(employee.nationality),
                designation_en=designation.name_en if designation is not None else None,
                designation_ar=designation.name_ar if designation is not None else None,
                rank_order=designation.rank_order if designation is not None else None,
                codes=codes,
                stat_codes=stat_codes,
                stat_block=1 if row_no <= post_count else 2,
                joined_day=_edge_day(employee.doj, year, month),
                left_day=_edge_day(employee.end_date, year, month),
                start_confirmed=employee.id in acks,
                notes=_notes(employee_absences),
                designation_id=designation.id if designation is not None else None,
                edits=_edits(employee_overrides, employee_absences, names),
            )
        )
    return rows


def _sealed_rows(
    db: Session,
    period: TimesheetPeriod,
    *,
    sheet: str,
    absences: Mapping[str, list[Absence]],
    overrides: Mapping[str, list[TimesheetOverride]],
    names: Mapping[int, str],
    acks: set[str],
) -> list[GridRow]:
    """The frozen sheet, plus the four fields the snapshot deliberately omits.

    ``TimesheetSnapshotRow`` stores identity, ``codes``, ``stat_codes`` and
    ``stat_block`` — the part that was printed and must never move. The rest is
    recomputed from sources that are either immutable history (``doj`` /
    ``end_date``) or deliberately still mutable: absence notes are display-only,
    and ``start_confirmed`` **must** stay live because a joiner's
    starting point may be acknowledged after the month closed. Freezing that flag
    into the snapshot would strand it forever.
    """

    snapshot = list(
        db.execute(
            select(TimesheetSnapshotRow)
            .where(
                TimesheetSnapshotRow.period_id == period.id,
                TimesheetSnapshotRow.sheet == sheet,
            )
            .order_by(TimesheetSnapshotRow.row_no)
        ).scalars()
    )
    employees = _employees_by_id(db, [row.employee_id for row in snapshot])

    rows: list[GridRow] = []
    for frozen in snapshot:
        employee = employees.get(frozen.employee_id)
        employee_absences = absences.get(frozen.employee_id, [])
        employee_overrides = overrides.get(frozen.employee_id, [])
        rows.append(
            GridRow(
                employee_id=frozen.employee_id,
                row_no=frozen.row_no,
                name_en=frozen.name_en,
                nationality_en=frozen.nationality_en,
                designation_en=frozen.designation_en,
                designation_ar=frozen.designation_ar,
                rank_order=frozen.rank_order,
                codes=list(frozen.codes),
                stat_codes=list(frozen.stat_codes),
                stat_block=frozen.stat_block,
                joined_day=_edge_day(
                    employee.doj if employee is not None else None, period.year, period.month
                ),
                left_day=_edge_day(
                    employee.end_date if employee is not None else None,
                    period.year,
                    period.month,
                ),
                start_confirmed=frozen.employee_id in acks,
                notes=_notes(employee_absences),
                designation_id=None,
                edits=_edits(employee_overrides, employee_absences, names),
            )
        )
    return rows


def _frozen_attendance_row(
    db: Session, period_id: int, employee_id: str, sheet: str
) -> AttendanceRow | None:
    result = db.execute(
        select(
            TimesheetSnapshotRow.row_no,
            TimesheetSnapshotRow.name_en,
            TimesheetSnapshotRow.nationality_en,
            TimesheetSnapshotRow.designation_en,
            TimesheetSnapshotRow.codes,
        ).where(
            TimesheetSnapshotRow.period_id == period_id,
            TimesheetSnapshotRow.employee_id == employee_id,
            TimesheetSnapshotRow.sheet == sheet,
        )
    ).one_or_none()
    if result is None:
        return None
    row_no, name_en, nationality, designation, codes = result
    return AttendanceRow(employee_id, row_no, name_en, nationality, designation, codes)


def _live_attendance_row(
    db: Session,
    employee: Employee,
    designation: TimesheetDesignation | None,
    month_start: date,
    month_end: date,
    *,
    sheet: str,
) -> AttendanceRow | None:
    if not in_roster(
        doj=employee.doj, end_date=employee.end_date, month_start=month_start, month_end=month_end
    ):
        return None
    departed = _departed_from_loaned(db)
    if not _paid_on_timesheet(employee.id, employee.status, departed):
        return None

    # Only the position depends on the rest of the roster, not the day codes.
    peers = db.execute(
        select(
            Employee.id,
            Employee.status,
            Employee.doj,
            Employee.end_date,
            TimesheetDesignation.sheet,
            TimesheetDesignation.rank_order,
        ).select_from(_employee_designations_on(month_start))
    )
    target_key = _row_sort_key(
        employee.id, designation.rank_order if designation is not None else None
    )
    row_no = 1
    before_target = True
    for employee_id, status, doj, end_date, assigned_sheet, rank in peers:
        if employee_id == employee.id:
            before_target = False
            continue
        if (
            _sheet_or_main(assigned_sheet) != sheet
            or not _paid_on_timesheet(employee_id, status, departed)
            or not in_roster(
                doj=doj, end_date=end_date, month_start=month_start, month_end=month_end
            )
        ):
            continue
        # The grid's stable sort keeps the employee scan order for equal keys.
        key = _row_sort_key(employee_id, rank)
        if key < target_key or (before_target and key == target_key):
            row_no += 1

    return AttendanceRow(
        employee.id,
        row_no,
        employee.name_en,
        nationality_en(employee.nationality),
        designation.name_en if designation is not None else None,
        _employee_month_codes(db, employee, month_start, month_end, include_overrides=True),
    )


def _build_employee_month(db: Session, year: int, month: int, employee_id: str) -> EmployeeMonth:
    days, month_start, month_end = _month_bounds(year, month)
    employee, designation = _employee_and_designation_on(db, month_start, employee_id)
    sheet = _designation_sheet(designation)
    period = _period(db, year, month)
    if period is not None and period.closed_at is not None:
        row = _frozen_attendance_row(db, period.id, employee_id, sheet)
    else:
        row = _live_attendance_row(db, employee, designation, month_start, month_end, sheet=sheet)
    return EmployeeMonth(year, month, days, sheet, row)


def build_employee_months(
    db: Session, employee_id: str, span: Iterable[tuple[int, int]]
) -> list[EmployeeMonth]:
    """Read just one employee's attendance, with every month on the same snapshot."""

    with read_snapshot(db):
        return [_build_employee_month(db, year, month, employee_id) for year, month in span]


def build_month(db: Session, year: int, month: int, *, sheet: str = "main") -> MonthGrid:
    """One month of one workbook, live or sealed.

    ``warnings`` are recomputed live either way. They describe the live records,
    never affect a code and never gate a download, so the same reasoning rule 8
    applies to ``notes`` applies to them: display-only values
    stay live. ``blocking`` is the one thing the seal freezes, precisely because it
    *does* gate a download — see :func:`_sealed_issues`.

    Never writes: no ``TimesheetPeriod`` row is created for a month that has none,
    because this runs against the live database on every page load and on the
    golden-file test.
    """

    with read_snapshot(db):
        return _build_month(db, year, month, sheet=sheet)


def _build_month(db: Session, year: int, month: int, *, sheet: str) -> MonthGrid:
    days_in_month, month_start, month_end = _month_bounds(year, month)
    designations = _designations_by_id(db)
    assignments = _roster_assignments_on(db, month_start)
    departed_from_loaned = _departed_from_loaned(db)
    period = _period(db, year, month)
    post_count = DEFAULT_POST_COUNT if period is None else period.post_count

    absences = _absences_by_employee(db, month_start, month_end)
    overrides = _overrides_by_employee(db, year, month)
    names = _display_names(
        db,
        (
            row.created_by
            for rows in chain(
                cast(Iterable[Sequence[Absence] | Sequence[TimesheetOverride]], absences.values()),
                cast(
                    Iterable[Sequence[Absence] | Sequence[TimesheetOverride]],
                    overrides.values(),
                ),
            )
            for row in rows
        ),
    )
    acks = _start_acks(db, year, month)
    members = _members(
        db,
        month_start=month_start,
        month_end=month_end,
        assignments=assignments,
        designations=designations,
        departed_from_loaned=departed_from_loaned,
        sheet=sheet,
    )
    leaves_by_employee = _leaves_by_employee(db, month_start, month_end)
    if period is not None and period.closed_at is not None:
        rows = _sealed_rows(
            db,
            period,
            sheet=sheet,
            absences=absences,
            overrides=overrides,
            names=names,
            acks=acks,
        )
        blocking = _sealed_issues(rows)
        closed_at: datetime | None = period.closed_at
        closed_by = _display_name(db, period.closed_by)
    else:
        codes_by_row = _member_codes(
            year,
            month,
            members,
            leaves_by_employee=leaves_by_employee,
            absences=absences,
            overrides=overrides,
        )
        # Drivers print every day as manned; their leave is packed below Main's
        # line instead, because their own sheet has no rows below it.
        is_main = sheet == SHEETS[0]
        carried = (
            _member_codes(
                year,
                month,
                _members(
                    db,
                    month_start=month_start,
                    month_end=month_end,
                    assignments=assignments,
                    designations=designations,
                    departed_from_loaned=departed_from_loaned,
                    sheet=SHEETS[1],
                ),
                leaves_by_employee=leaves_by_employee,
                absences=absences,
                overrides=overrides,
            )
            if is_main
            else []
        )
        rows = _live_rows(
            year,
            month,
            members=members,
            codes_by_row=codes_by_row,
            post_count=post_count if is_main else len(members),
            carried=carried,
            absences=absences,
            overrides=overrides,
            names=names,
            acks=acks,
        )
        blocking = _blocking_issues(members)
        if is_main:
            blocking.extend(_overflow_issues(rows, post_count, carried=carried))
        closed_at, closed_by = None, None

    warnings = _warning_issues(
        db,
        members,
        leaves_by_employee=leaves_by_employee,
        assignments=assignments,
        designations=designations,
        departed_from_loaned=departed_from_loaned,
        month_start=month_start,
        month_end=month_end,
        sheet=sheet,
    )

    return MonthGrid(
        year=year,
        month=month,
        days_in_month=days_in_month,
        sheet=sheet,
        post_count=post_count,
        rows=rows,
        blocking=blocking,
        warnings=warnings,
        removed=_removed(
            db,
            year,
            month,
            designations=designations,
            departed_from_loaned=departed_from_loaned,
            sheet=sheet,
        ),
        closed_at=closed_at,
        closed_by=closed_by,
    )


@contextmanager
def read_snapshot(db: Session) -> Iterator[None]:
    """Keep every read inside the block on one database snapshot.

    pysqlite runs a SELECT outside a transaction on its own, so each read would
    otherwise see whatever was committed just before it. On an idle connection a
    deferred ``BEGIN`` pins the snapshot the first read sees (under WAL, without
    blocking writers), and is ended on leaving so nothing is held while a
    workbook renders. Rows the session cached earlier are expired so they are
    read from that snapshot too; pending changes are flushed first so the expiry
    cannot discard them. Inside a caller's transaction, including the seal's
    write lock, the reads already share it and it is left alone.

    A transaction the caller opened with ``Session.begin()`` is theirs even
    before its first write, when SQLite has none open yet: the ``BEGIN`` still
    pins the reads, but only the caller's commit or rollback ends it.
    """

    transaction = db.get_transaction()
    caller_began = transaction is not None and (
        transaction.origin is not SessionTransactionOrigin.AUTOBEGIN
    )
    db.flush()
    driver_connection = db.connection().connection.driver_connection
    idle = getattr(driver_connection, "in_transaction", None) is False
    owned = idle and not caller_began
    if idle:
        db.execute(text("BEGIN"))
        db.expire_all()
    try:
        yield
    finally:
        if owned:
            db.commit()  # read-only: this only releases the snapshot


def build_sheets(db: Session, year: int, month: int) -> dict[str, MonthGrid]:
    """Both workbooks of one month, keyed by sheet, read from one database snapshot.

    One snapshot for every read of both, so a reopen committed between reading
    ``closed_at`` and the frozen rows cannot hand back a seal with no rows, and
    an edit committed between the two builds cannot pair one sheet's rows with
    the other's state.
    """

    with read_snapshot(db):
        return {sheet: build_month(db, year, month, sheet=sheet) for sheet in SHEETS}


def require_unblocked(grids: Mapping[str, MonthGrid]) -> None:
    """Refuse a month whose workbooks still carry blocking issues, naming each one."""

    blocked_sheets = ", ".join(sorted(sheet for sheet, grid in grids.items() if grid.blocking))
    if not blocked_sheets:
        return
    raise ValidationFailedError(
        "TIMESHEET_BLOCKED",
        f"Fix the blocking issues on the following sheet(s) before downloading: {blocked_sheets}.",
        blocking=[
            {
                "sheet": sheet,
                "employee_id": issue.employee_id,
                "kind": issue.kind,
                "detail": issue.detail,
                "count": issue.count,
            }
            for sheet, grid in grids.items()
            for issue in grid.blocking
        ],
    )


# --------------------------------------------------------------------------- #
# the catalog
# --------------------------------------------------------------------------- #


def seed_designations(db: Session) -> None:
    """Insert missing built-in designations by stable key, without overwrites.

    Called at startup and from the test fixtures, because the suite builds schema
    with ``metadata.create_all`` and never runs the migration that first inserted
    these rows. ``rank_order`` and all printable fields belong to the operator
    once the catalog exists, so a re-seed only fills in a missing row. A restored
    row takes its seed rank when that rank is free and the next one after the last
    otherwise, because the rank is uniquely constrained.
    """

    rows = list(db.execute(select(TimesheetDesignation)).scalars())
    existing = {row.system_key: row for row in rows if row.system_key is not None}
    taken = {row.rank_order for row in rows}
    for system_key, rank, name_en, name_ar, sheet in DESIGNATION_SEED:
        if system_key in existing:
            continue
        rank_order = rank if rank not in taken else max(taken, default=0) + 1
        taken.add(rank_order)
        db.add(
            TimesheetDesignation(
                system_key=system_key,
                name_en=name_en,
                name_ar=name_ar,
                rank_order=rank_order,
                sheet=sheet,
            )
        )
    db.commit()


def list_designations(db: Session) -> list[TimesheetDesignation]:
    """The catalog in printed order."""

    return list(
        db.execute(select(TimesheetDesignation).order_by(TimesheetDesignation.rank_order)).scalars()
    )


def _catalog_names(name_en: str, name_ar: str) -> tuple[str, str]:
    names = (name_en.strip(), name_ar.strip())
    if not all(names):
        raise ValidationFailedError(
            "DESIGNATION_NAME_REQUIRED",
            "Designation names must not be blank.",
        )
    return names


def _ensure_catalog_names_unique(
    db: Session, name_en: str, name_ar: str, *, exclude_id: int | None = None
) -> None:
    wanted = {"name_en": name_en.casefold(), "name_ar": name_ar.casefold()}
    for row in db.execute(select(TimesheetDesignation)).scalars():
        if row.id == exclude_id:
            continue
        if (
            row.name_en.casefold() == wanted["name_en"]
            or row.name_ar.casefold() == wanted["name_ar"]
        ):
            raise ValidationFailedError(
                "DESIGNATION_NAME_DUPLICATE",
                "Designation names must be unique, ignoring case.",
            )


def create_designation(
    db: Session, name_en: str, name_ar: str, *, sheet: str
) -> TimesheetDesignation:
    name_en, name_ar = _catalog_names(name_en, name_ar)
    _ensure_catalog_names_unique(db, name_en, name_ar)
    max_rank = db.execute(select(func.max(TimesheetDesignation.rank_order))).scalar_one()
    row = TimesheetDesignation(
        name_en=name_en,
        name_ar=name_ar,
        rank_order=(max_rank or 0) + 1,
        sheet=sheet,
        system_key=None,
    )
    db.add(row)
    db.commit()
    return row


def rename_designation(
    db: Session, designation_id: int, name_en: str, name_ar: str
) -> TimesheetDesignation:
    row = db.get(TimesheetDesignation, designation_id)
    if row is None:
        raise NotFoundError(
            "DESIGNATION_NOT_FOUND",
            f"No designation {designation_id}.",
            designation_id=designation_id,
        )
    name_en, name_ar = _catalog_names(name_en, name_ar)
    _ensure_catalog_names_unique(db, name_en, name_ar, exclude_id=designation_id)
    row.name_en = name_en
    row.name_ar = name_ar
    db.commit()
    return row


def reorder_designations(db: Session, ids: list[int]) -> None:
    """Rewrite ``rank_order`` to the given order.

    Two passes with a flush between them: ``rank_order`` is uniquely constrained,
    so writing the final ranks directly collides with the ranks still held by the
    rows not yet moved. The temporary values are negative, which is a space no
    real rank occupies.
    """

    rows = {row.id: row for row in db.execute(select(TimesheetDesignation)).scalars()}
    if sorted(ids) != sorted(rows):
        raise ValidationFailedError(
            "DESIGNATION_ORDER_INCOMPLETE",
            "The order must list every designation exactly once.",
            expected=len(rows),
            given=len(ids),
        )
    for position, designation_id in enumerate(ids, start=1):
        rows[designation_id].rank_order = -position
    db.flush()
    for position, designation_id in enumerate(ids, start=1):
        rows[designation_id].rank_order = position
    db.commit()


# --------------------------------------------------------------------------- #
# editing a month
# --------------------------------------------------------------------------- #


def _hold_write_lock(db: Session) -> bool:
    """Take SQLite's write lock before the reads it protects, and read fresh under it.

    pysqlite defers ``BEGIN`` to the first write, so a check made before then
    reads a month that another connection may seal, or edit, before this one
    writes. ``BEGIN IMMEDIATE`` makes the check and the write one serial step;
    expiring the session drops rows it cached before the lock, which
    ``expire_on_commit=False`` would otherwise serve as current. Pending changes
    are flushed first so the expiry cannot discard them.

    Returns whether this call opened the transaction, which is exactly when the
    caller may roll it back.
    """

    db.flush()
    owned = begin_immediate_if_idle(db)
    db.expire_all()
    return owned


def _require_open(db: Session, year: int, month: int) -> None:
    """Refuse an edit to a sealed month, holding the write lock through the edit.

    The lock is what stops a seal from landing between this check and the
    caller's write; it is released by the caller's commit.
    """

    owned = _hold_write_lock(db)
    period = _period(db, year, month)
    if period is not None and period.closed_at is not None:
        if owned:
            db.rollback()
        raise ConflictError(
            "TIMESHEET_CLOSED",
            "Month is closed. Reopen it before editing.",
            year=year,
            month=month,
        )


def _require_employee(db: Session, employee_id: str) -> Employee:
    """The employee a per-employee writer in this module edits on behalf of.

    ``timesheet_start_acks`` deliberately has no foreign key, so an unchecked
    write there is a silent orphan row no grid will ever read.
    """

    employee = db.get(Employee, employee_id)
    if employee is None:
        raise NotFoundError(
            "EMPLOYEE_NOT_FOUND", f"No employee {employee_id!r}", employee_id=employee_id
        )
    return employee


def set_roster_assignments(
    db: Session,
    year: int,
    month: int,
    assignments: Sequence[TimesheetRosterAssignmentWrite],
    *,
    actor_id: int | None,
) -> None:
    """Validate and upsert one effective roster month as a single transaction."""

    if not assignments:
        raise ValidationFailedError(
            "ROSTER_EMPTY",
            "At least one roster assignment is required.",
        )
    _require_open(db, year, month)
    employee_ids = [assignment.employee_id for assignment in assignments]
    if len(employee_ids) != len(set(employee_ids)):
        raise ValidationFailedError(
            "ROSTER_DUPLICATE_EMPLOYEE",
            "Each employee may appear only once in a roster batch.",
        )

    employees = {
        row.id
        for row in db.execute(select(Employee).where(Employee.id.in_(employee_ids))).scalars()
    }
    missing_employees = sorted(set(employee_ids) - employees)
    if missing_employees:
        raise NotFoundError(
            "EMPLOYEE_NOT_FOUND",
            f"No employee {missing_employees[0]!r}.",
            employee_ids=missing_employees,
        )

    designation_ids = {
        assignment.designation_id
        for assignment in assignments
        if assignment.designation_id is not None
    }
    designations = {
        row.id
        for row in db.execute(
            select(TimesheetDesignation).where(TimesheetDesignation.id.in_(designation_ids))
        ).scalars()
    }
    missing_designations = sorted(designation_ids - designations)
    if missing_designations:
        raise NotFoundError(
            "DESIGNATION_NOT_FOUND",
            f"No designation {missing_designations[0]}.",
            designation_ids=missing_designations,
        )
    inactive = [
        row.id
        for row in db.execute(
            select(TimesheetDesignation).where(
                TimesheetDesignation.id.in_(designation_ids),
                TimesheetDesignation.active.is_(False),
            )
        ).scalars()
    ]
    if inactive:
        raise ValidationFailedError(
            "DESIGNATION_INACTIVE",
            "Roster assignments require active designations.",
            designation_ids=sorted(inactive),
        )

    effective_from = date(year, month, 1)
    existing = {
        row.employee_id: row
        for row in db.execute(
            select(TimesheetRosterAssignment).where(
                TimesheetRosterAssignment.employee_id.in_(employee_ids),
                TimesheetRosterAssignment.effective_from == effective_from,
            )
        ).scalars()
    }
    for assignment in assignments:
        row = existing.get(assignment.employee_id)
        if row is None:
            db.add(
                TimesheetRosterAssignment(
                    employee_id=assignment.employee_id,
                    designation_id=assignment.designation_id,
                    effective_from=effective_from,
                    assigned_by=actor_id,
                )
            )
        else:
            row.designation_id = assignment.designation_id
            row.assigned_by = actor_id
            row.assigned_at = _utcnow()
    db.commit()


def _employee_month_codes(
    db: Session,
    employee: Employee,
    month_start: date,
    month_end: date,
    *,
    include_overrides: bool,
) -> list[str | None]:
    leaves = db.execute(
        select(Leave.leave_type, Leave.start_date, Leave.end_date, Leave.status).where(
            Leave.employee_id == employee.id,
            _undeleted_leaves_in_month(month_start, month_end),
        )
    )
    absences = db.scalars(
        select(Absence.date).where(
            Absence.employee_id == employee.id,
            Absence.date.between(month_start, month_end),
        )
    ).all()
    year, month = month_start.year, month_start.month
    overrides = (
        {
            day: code
            for day, code in db.execute(
                select(TimesheetOverride.day, TimesheetOverride.code).where(
                    TimesheetOverride.employee_id == employee.id,
                    TimesheetOverride.year == year,
                    TimesheetOverride.month == month,
                )
            )
        }
        if include_overrides
        else None
    )
    return month_codes(
        year,
        month,
        doj=employee.doj,
        end_date=employee.end_date,
        leaves=(LeaveSpan(kind, start, end, status) for kind, start, end, status in leaves),
        absences=absences,
        overrides=overrides,
    )


def set_cell(
    db: Session,
    year: int,
    month: int,
    employee_id: str,
    day: int,
    code: str | None,
    *,
    note: str | None = None,
    user_id: int | None = None,
    actor: str | None = None,
) -> None:
    """Force one cell: ``AB`` records an absence, anything else an override.

    Absence is the only code with no other source in this database, so it becomes
    a real :class:`Absence` row on the employee's record rather than a sheet-local
    scribble. Everything else — including the manual red block ``X`` — is a
    :class:`TimesheetOverride`, and ``None`` clears whichever of the two exists.
    Setting one form clears the other, so the cell always shows what was last set.

    A day outside the employee's roster window is refused. The engine applies
    overrides last and unconditionally, so an override there would paint over an
    ``NG`` or ``-`` cell that the roster edge owns; and an absence there could
    never render at all, which would leave a permanent, invisible row on an
    employee's record. Painting a whole row may therefore be refused cell by cell
    at the edges, which is the intended answer.
    """

    days_in_month, month_start, month_end = _month_bounds(year, month)
    if not 1 <= day <= days_in_month:
        raise ValidationFailedError(
            "TIMESHEET_BAD_DAY",
            f"{year}-{month:02d} has no day {day}.",
            year=year,
            month=month,
            day=day,
        )
    if code is not None and code not in CELL_CODES:
        # ``day_code``, not ``code``: ``AppError``'s first positional parameter is
        # itself named ``code``, so that detail key collides with the error code.
        raise ValidationFailedError(
            "TIMESHEET_BAD_CODE", f"{code!r} is not a time-sheet code.", day_code=code
        )
    employee = _require_employee(db, employee_id)
    _require_open(db, year, month)

    cell_date = date(year, month, day)
    if code is not None and not _covers_day(employee, cell_date):
        raise ValidationFailedError(
            "TIMESHEET_OFF_ROSTER",
            f"{employee_id} was not on the roster on {cell_date:%Y-%m-%d}.",
            employee_id=employee_id,
            day=day,
        )

    absence = db.execute(
        select(Absence).where(Absence.employee_id == employee_id, Absence.date == cell_date)
    ).scalar_one_or_none()
    override = db.execute(
        select(TimesheetOverride).where(
            TimesheetOverride.year == year,
            TimesheetOverride.month == month,
            TimesheetOverride.day == day,
            TimesheetOverride.employee_id == employee_id,
        )
    ).scalar_one_or_none()

    # Replace rather than update, so ``created_by`` names whoever set the cell
    # that is actually there. The flush forces the DELETEs ahead of the INSERT,
    # which the unique constraint on the cell requires.
    for stale in (absence, override):
        if stale is not None:
            db.delete(stale)
    db.flush()

    derived_codes = _employee_month_codes(
        db, employee, month_start, month_end, include_overrides=False
    )
    derived = derived_codes[day - 1]
    before = (
        override.code if override is not None else CODE_ABSENT if absence is not None else derived
    )
    after = code if code is not None else derived

    if absence is not None and code != CODE_ABSENT:
        absence_service.mark_course_days(db, employee_id, [cell_date], settled=True)
    if code == CODE_ABSENT:
        db.add(Absence(employee_id=employee_id, date=cell_date, note=note, created_by=user_id))
        if absence is None:
            absence_service.mark_course_days(db, employee_id, [cell_date], settled=False)
    elif code is not None and derived != code:
        # An override equal to the derived value is a silent pin that stops the
        # cell tracking records; skip it because this is what Undo last change
        # depends on when it restores a displayed derived code.
        db.add(
            TimesheetOverride(
                year=year,
                month=month,
                day=day,
                employee_id=employee_id,
                code=code,
                note=note,
                created_by=user_id,
            )
        )
    db.add(
        AuditLog(
            actor=actor,
            action="timesheet.cell_set",
            entity_type="timesheet_cell",
            entity_id=f"{employee_id}:{cell_date:%Y-%m-%d}",
            payload=json.dumps({"from": before, "to": after, "code": code, "note": note}),
        )
    )
    db.commit()


def set_post_count(db: Session, year: int, month: int, post_count: int) -> None:
    """Set the contracted post count: the line that splits the statistics in two.

    Refused on a closed month: every row's ``stat_block`` is frozen in the
    snapshot at the split computed when the seal went on, so moving the count
    afterwards would hand the page a ``post_count`` that disagrees with its own
    rows — and rule 8 promises a later re-download reproduces what the client
    already holds.
    """

    _require_open(db, year, month)
    period = _period(db, year, month)
    if period is None:
        db.add(TimesheetPeriod(year=year, month=month, post_count=post_count))
    else:
        period.post_count = post_count
    db.commit()


def acknowledge_start(
    db: Session, year: int, month: int, employee_id: str, *, user_id: int | None = None
) -> None:
    """Record that a mid-month joiner's starting point was seen and accepted.

    An acknowledgement, not a correction: it writes no override, changes no code,
    and is never required before a download. A wrong date of joining is fixed on
    the employee record instead. Idempotent, and allowed on a closed month —
    which is why the flag is read live rather than frozen into the snapshot.

    ``user_id`` is keyword-only with a default, so the four-argument call the
    Interfaces block mandates still works untouched; it exists so rule 15's
    ``acked_by`` column records *who* accepted the starting point, which is the
    only reason an acknowledgement is worth storing at all.
    """

    _require_employee(db, employee_id)
    existing = db.execute(
        select(TimesheetStartAck).where(
            TimesheetStartAck.year == year,
            TimesheetStartAck.month == month,
            TimesheetStartAck.employee_id == employee_id,
        )
    ).scalar_one_or_none()
    if existing is not None:
        return
    db.add(TimesheetStartAck(year=year, month=month, employee_id=employee_id, acked_by=user_id))
    db.commit()


# --------------------------------------------------------------------------- #
# the seal
# --------------------------------------------------------------------------- #


def _clear_snapshot(db: Session, period: TimesheetPeriod) -> None:
    """A snapshot exists exactly while the month is closed."""

    for row in db.execute(
        select(TimesheetSnapshotRow).where(TimesheetSnapshotRow.period_id == period.id)
    ).scalars():
        db.delete(row)
    db.flush()


def close_month(
    db: Session,
    year: int,
    month: int,
    *,
    user_id: int | None = None,
    expected: Mapping[str, MonthGrid] | None = None,
) -> dict[str, MonthGrid]:
    """Check and freeze both workbooks for the month as one serial step.

    Both sheets, not just the requested one: the drivers workbook is downloaded
    separately and would render empty after a close that only snapshotted the
    main roster. Both are read under the write lock, so the rows sealed are the
    rows checked, and an edit that passed :func:`_require_open` has committed
    before they are read.

    A blocked month raises ``TIMESHEET_BLOCKED`` and seals nothing. Already
    closed is a no-op: the first seal owns both snapshots and every later
    download has to reproduce it. ``expected`` is what a caller already rendered;
    when the fresh read differs from it, nothing is sealed, so a workbook is never
    handed out under a seal holding other rows.

    Returns the grids read under the lock. They are the winning seal's when
    ``closed_at`` is set, and were sealed by this call only when the month was
    open and they equal ``expected`` (or ``expected`` was not given).
    """

    owned = _hold_write_lock(db)
    try:
        grids = build_sheets(db, year, month)
        require_unblocked(grids)
        already_closed = grids[SHEETS[0]].closed_at is not None
        if already_closed or (expected is not None and grids != expected):
            if owned:
                db.rollback()
            return grids

        period = _period(db, year, month)
        if period is None:
            period = TimesheetPeriod(year=year, month=month, post_count=DEFAULT_POST_COUNT)
            db.add(period)
            db.flush()
        _clear_snapshot(db, period)

        for sheet, grid in grids.items():
            for row in grid.rows:
                db.add(
                    TimesheetSnapshotRow(
                        period_id=period.id,
                        employee_id=row.employee_id,
                        row_no=row.row_no,
                        name_en=row.name_en,
                        nationality_en=row.nationality_en,
                        designation_en=row.designation_en,
                        designation_ar=row.designation_ar,
                        rank_order=row.rank_order,
                        sheet=sheet,
                        codes=list(row.codes),
                        stat_codes=list(row.stat_codes),
                        stat_block=row.stat_block,
                    )
                )
        period.closed_at = _utcnow()
        period.closed_by = user_id
        db.commit()
    except BaseException:
        if owned:
            db.rollback()
        raise
    return grids


def reopen_month(db: Session, year: int, month: int, *, user_id: int | None = None) -> None:
    """Break the seal and go back to live recomputation."""

    owned = _hold_write_lock(db)
    period = _period(db, year, month)
    if period is None or period.closed_at is None:
        if owned:
            db.rollback()
        return
    _clear_snapshot(db, period)
    period.closed_at = None
    period.closed_by = None
    period.reopened_at = _utcnow()
    period.reopened_by = user_id
    db.commit()
