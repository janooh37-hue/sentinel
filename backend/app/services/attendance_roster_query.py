"""Eligible attendance duties and their historical assignment, without rewriting cases."""

from __future__ import annotations

from collections.abc import Iterator
from typing import NamedTuple

from sqlalchemy import ColumnElement, and_, case, func, or_, select
from sqlalchemy.orm import Session, aliased
from sqlalchemy.sql import Select

from app.core.attendance_verdict import NON_ATTENDANCE_SHIFT_CODES
from app.db.models import Employee, EmployeeStatusEvent
from app.db.workforce_models import AttendanceCase, DutyAssignmentEvent
from app.schemas.employee import EMPLOYEE_STATUS_RESIGNED, EMPLOYEE_STATUS_TERMINATED
from app.services.employee_status_history import KIND_APPLIED, KIND_CHANGED, KIND_IMPORTED


class AttendanceDuty(NamedTuple):
    department: str | None
    unit: str | None
    post: str | None


_assignment = aliased(DutyAssignmentEvent)
_employee = aliased(Employee)
_latest_assignment_id = (
    select(DutyAssignmentEvent.id)
    .where(
        DutyAssignmentEvent.employee_id == AttendanceCase.employee_id,
        DutyAssignmentEvent.effective_at <= AttendanceCase.scheduled_start_at,
    )
    .order_by(DutyAssignmentEvent.effective_at.desc(), DutyAssignmentEvent.id.desc())
    .limit(1)
    .correlate(AttendanceCase)
    .scalar_subquery()
)
# A captured placement can include a legacy move missing from the journal.
# Only use a change recorded or taking effect after capture. Reconstructed cases
# already come from the journal. An explicit NULL destination clears the unit.
_assignment_applies = and_(
    _assignment.id == _latest_assignment_id,
    or_(
        AttendanceCase.organization_snapshot_state != "captured",
        _assignment.created_at > AttendanceCase.created_at,
        _assignment.effective_at > AttendanceCase.created_at,
    ),
)
ATTENDANCE_DEPARTMENT: ColumnElement[str | None] = case(
    (_assignment.id.is_not(None), _assignment.to_department),
    else_=AttendanceCase.department_snapshot,
)
ATTENDANCE_UNIT: ColumnElement[str | None] = case(
    (_assignment.id.is_not(None), _assignment.to_unit), else_=AttendanceCase.duty_unit_snapshot
)
ATTENDANCE_POST: ColumnElement[str | None] = case(
    (_assignment.id.is_not(None), _assignment.to_post), else_=AttendanceCase.duty_post_snapshot
)

# History stores the effective business date, not the date of the edit. Legacy
# rows without one take effect on the Dubai calendar date of their recorded edit.
_status_day = func.coalesce(
    EmployeeStatusEvent.effective_date, func.date(EmployeeStatusEvent.created_at, "+4 hours")
)
_status_at_duty = (
    select(EmployeeStatusEvent.to_status)
    .where(
        EmployeeStatusEvent.employee_id == AttendanceCase.employee_id,
        EmployeeStatusEvent.kind.in_((KIND_CHANGED, KIND_APPLIED, KIND_IMPORTED)),
        _status_day <= AttendanceCase.operational_date,
    )
    .order_by(_status_day.desc(), EmployeeStatusEvent.id.desc())
    .limit(1)
    .correlate(AttendanceCase)
    .scalar_subquery()
)
_ended = (EMPLOYEE_STATUS_RESIGNED.lower(), EMPLOYEE_STATUS_TERMINATED.lower())


def eligible_attendance_cases[*Columns](query: Select[*Columns]) -> Select[*Columns]:
    """Apply the same dated eligibility filter before every roster/rollup read."""
    # A pending departure's effective date still applies if its daily job has
    # not run yet. It (or a legacy departure with no event) cannot hide old duties.
    has_ended = and_(
        _employee.end_date.is_not(None),
        _employee.end_date <= AttendanceCase.operational_date,
        func.lower(func.coalesce(_employee.pending_status, _employee.status)).in_(_ended),
    )
    return (
        query.select_from(AttendanceCase)
        .outerjoin(_assignment, _assignment_applies)
        .join(_employee, _employee.id == AttendanceCase.employee_id)
        .where(
            AttendanceCase.shift_code_snapshot.not_in(NON_ATTENDANCE_SHIFT_CODES),
            func.trim(func.coalesce(ATTENDANCE_UNIT, ""), " \t\r\n\v\f\xa0").not_in(
                ("", *NON_ATTENDANCE_SHIFT_CODES)
            ),
            func.lower(
                func.coalesce(_status_at_duty, AttendanceCase.employee_status_snapshot)
            ).not_in(_ended),
            ~has_ended,
        )
    )


def attendance_case_duty(db: Session, attendance_case: AttendanceCase) -> AttendanceDuty:
    """Use the roster path for review, or the captured path for archived evidence."""
    row = (
        db.execute(
            eligible_attendance_cases(
                select(ATTENDANCE_DEPARTMENT, ATTENDANCE_UNIT, ATTENDANCE_POST).where(
                    AttendanceCase.id == attendance_case.id
                )
            )
        )
        .tuples()
        .one_or_none()
    )
    if row is not None:
        return AttendanceDuty(*row)
    return AttendanceDuty(
        attendance_case.department_snapshot,
        attendance_case.duty_unit_snapshot,
        attendance_case.duty_post_snapshot,
    )


def attendance_roster_rows(
    db: Session, query: Select[AttendanceCase]
) -> Iterator[tuple[AttendanceCase, AttendanceDuty]]:
    """Yield scoped-read inputs without modifying the stored hierarchy snapshots."""
    with db.execute(
        eligible_attendance_cases(
            query.with_only_columns(
                AttendanceCase, ATTENDANCE_DEPARTMENT, ATTENDANCE_UNIT, ATTENDANCE_POST
            )
        )
    ).tuples() as rows:
        for attendance_case, department, unit, post in rows:
            yield attendance_case, AttendanceDuty(department, unit, post)
