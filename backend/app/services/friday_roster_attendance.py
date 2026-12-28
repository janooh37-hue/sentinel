"""Read who scanned on a Friday. Recorded duties use the attendance register's own verdict."""

from __future__ import annotations

from collections import defaultdict
from collections.abc import Collection, Mapping
from datetime import UTC, date, datetime, timedelta
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.attendance_verdict import (
    arrival_minutes,
    early_checkout_minutes,
    freshness_covers_end,
)
from app.core.clock import ORGANIZATION_TIMEZONE, organization_today, utcnow
from app.core.duty import OFFICE_UNIT
from app.db import models as m
from app.db.workforce_models import (
    AttendanceCase,
    AttendanceProviderPerson,
    AttendancePunch,
    AttendanceSyncState,
    WorkShiftDefinition,
    WorkShiftOverride,
)
from app.schemas.friday_duty import EmployeeFridayRead, FridayAttendance
from app.services import (
    attendance_correction_service,
    attendance_profile_service,
    settings_service,
)
from app.services.attendance_policy import policy_for_case
from app.services.friday_attendance import (
    friday_window,
    replaced_fridays,
)
from app.services.office_holidays import HOLIDAY_REASON, confirmed_office_holidays
from app.services.workforce_cover_schedule import path_in_scope
from app.services.workforce_leave import excusing_span
from app.services.workforce_read_service import (
    effective_evaluation_values,
    latest_evaluations,
    verified_punch_sources,
)
from app.services.workforce_schedule_service import FRIDAY_ROSTER_CORRELATION_PREFIX
from app.services.workforce_scope_service import WorkforceScope
from app.services.workforce_seed_service import SHIFT_FRIDAY_DUTY

#: Fridays before the first approved policy still need a window to find scans in.
_DEFAULT_MATCH = timedelta(hours=2)
_PENDING = FridayAttendance(state="pending")


def _site_time(value: datetime | None) -> str | None:
    if value is None:
        return None
    return value.replace(tzinfo=UTC).astimezone(ORGANIZATION_TIMEZONE).strftime("%H:%M")


def _from_verdict(values: Mapping[str, Any]) -> FridayAttendance:
    state = values["presence_state"]
    if state == "excused_leave":
        return FridayAttendance(state="leave")
    if state == "absent":
        return FridayAttendance(state="missing")
    first, last = values["first_in_at"], values["final_out_at"]
    if first is None and last is None and state not in ("completed", "on_duty"):
        return _PENDING
    return FridayAttendance(
        state="present",
        first_in=_site_time(first),
        final_out=_site_time(last),
        late_minutes=values["late_minutes"] or 0,
        early_exit_minutes=values["early_exit_minutes"] or 0,
    )


def _from_scans(
    db: Session, day: date, employee_ids: Collection[str]
) -> dict[str, FridayAttendance]:
    """Preview a Friday with no recorded duty, under the rules that would judge it."""
    starts, ends = friday_window(day)
    now = utcnow()
    # Never added to the session: it only carries the shift to the shared rules.
    shift = AttendanceCase(
        operational_date=day,
        shift_code_snapshot=SHIFT_FRIDAY_DUTY,
        scheduled_start_at=starts,
        scheduled_end_at=ends,
    )
    definition_id = db.scalar(
        select(WorkShiftDefinition.id).where(WorkShiftDefinition.code == SHIFT_FRIDAY_DUTY)
    )
    policy = policy_for_case(db, shift, override_shift_definition_id=definition_id)
    if policy is None:
        shift.operational_date = organization_today()
        policy = policy_for_case(db, shift, override_shift_definition_id=definition_id)
    before = timedelta(minutes=policy.match_before_minutes) if policy else _DEFAULT_MATCH
    after = timedelta(minutes=policy.match_after_minutes) if policy else _DEFAULT_MATCH
    people = {
        person.id: person
        for person in db.scalars(
            select(AttendanceProviderPerson).where(
                AttendanceProviderPerson.employee_id.in_(employee_ids),
                AttendanceProviderPerson.mapping_state == "verified",
                AttendanceProviderPerson.active.is_(True),
            )
        )
    }
    fresh = {
        state.provider: state.fresh_through
        for state in db.scalars(
            select(AttendanceSyncState).where(AttendanceSyncState.stream == "punches")
        )
    }
    scans: dict[int, list[datetime]] = defaultdict(list)
    for person_id, occurred_at in db.execute(
        select(AttendancePunch.provider_person_id, AttendancePunch.occurred_at)
        .where(
            AttendancePunch.provider_person_id.in_(people),
            AttendancePunch.occurred_at.between(starts - before, ends + after),
        )
        .order_by(AttendancePunch.occurred_at)
    ):
        scans[person_id].append(occurred_at)
    configuration = settings_service.get_workforce_configuration(db)
    # Scans past their retention may be gone, which is not the same as never made.
    kept = configuration is None or now - ends < timedelta(days=configuration.punch_retention_days)
    result = dict.fromkeys(employee_ids, _PENDING)
    for leave in db.scalars(
        select(m.Leave).where(
            m.Leave.employee_id.in_(employee_ids),
            m.Leave.deleted_at.is_(None),
            m.Leave.start_date <= day,
            m.Leave.end_date >= day,
        )
    ):
        span = excusing_span(leave)
        if span is not None and span.covers(day):
            result[leave.employee_id] = FridayAttendance(state="leave")
    for employee_id in db.scalars(
        select(m.Employee.id).where(
            m.Employee.id.in_(employee_ids), (m.Employee.end_date < day) | (m.Employee.doj > day)
        )
    ):
        # Not serving that day, so having no scans is not an absence.
        del result[employee_id]
    for person_id, person in people.items():
        assert person.employee_id is not None
        times = scans.get(person_id)
        if not times:
            if (
                result.get(person.employee_id) is _PENDING
                and kept
                and now >= ends
                and freshness_covers_end(ends, fresh.get(person.provider))
            ):
                result[person.employee_id] = FridayAttendance(state="missing")
            continue
        first: datetime | None = times[0]
        # Later scans may still be on their way, as the register also assumes.
        settled = now >= ends + after and freshness_covers_end(
            ends + after, fresh.get(person.provider)
        )
        last = times[-1] if len(times) > 1 and settled else None
        # The register reads a lone scan near closing time as a departure.
        if (
            len(times) == 1
            and settled
            and attendance_profile_service.infer_direction(
                case=shift, punch_at=times[0], profile=None
            )
            == "out"
        ):
            first, last = None, times[0]
        excused = result.get(person.employee_id)
        if excused is not None and excused.state == "leave":
            # Coming in on leave is never late, as in the register.
            result[person.employee_id] = FridayAttendance(
                state="present", first_in=_site_time(first), final_out=_site_time(last)
            )
            continue
        result[person.employee_id] = FridayAttendance(
            state="present",
            first_in=_site_time(first),
            final_out=_site_time(last),
            late_minutes=max(
                0, arrival_minutes(starts, first) - (policy.grace_minutes if policy else 0)
            )
            if first
            else 0,
            early_exit_minutes=early_checkout_minutes(
                ends, last, policy.early_exit_grace_minutes if policy else 0
            )
            if last
            else 0,
        )
    return result


def roster_attendance(
    db: Session, day: date, employee_ids: Collection[str]
) -> dict[str, FridayAttendance]:
    """One reading per employee, or nothing before the Friday starts."""
    if not employee_ids or utcnow() < friday_window(day)[0]:
        return {}
    cases = {
        case.id: case
        for case in db.scalars(
            select(AttendanceCase)
            .join(WorkShiftOverride, WorkShiftOverride.id == AttendanceCase.shift_override_id)
            .where(
                WorkShiftOverride.correlation_id == f"{FRIDAY_ROSTER_CORRELATION_PREFIX}{day}",
                AttendanceCase.employee_id.in_(employee_ids),
                AttendanceCase.cover_suppressed.is_(False),
            )
        )
    }
    corrections = attendance_correction_service.active_corrections(db, cases)
    result = {case.employee_id: _PENDING for case in cases.values()}
    for case_id, evaluation in latest_evaluations(db, cases).items():
        case, correction = cases[case_id], corrections.get(case_id)
        values = attendance_correction_service.overlay(
            {
                "presence_state": evaluation.presence_state,
                "reason_code": evaluation.reason_code,
                "first_in_at": evaluation.first_in_at,
                "final_out_at": evaluation.final_out_at,
                "late_minutes": evaluation.late_minutes,
                "early_exit_minutes": evaluation.early_exit_minutes,
            },
            correction,
        )
        if correction is not None and values["late_minutes"]:
            # A correction stores minutes from the shift start; verdicts exclude the grace.
            policy = policy_for_case(db, case)
            values["late_minutes"] = max(
                0, values["late_minutes"] - (policy.grace_minutes if policy else 0)
            )
        if correction is None and evaluation.reason_code == HOLIDAY_REASON:
            # Judged during a closure since withdrawn: read it as the register does.
            withdrawn = effective_evaluation_values(
                db,
                evaluation,
                None,
                case=case,
                now=utcnow(),
                policy=policy_for_case(db, case),
                source=verified_punch_sources(db, {case.employee_id}).get(case.employee_id),
            )
            values = withdrawn or values
        result[case.employee_id] = _from_verdict(values)
    # Someone posted elsewhere was not expected here, so scans cannot make them absent.
    replaced = replaced_fridays(db, employee_ids, [day])
    others = [
        employee_id
        for employee_id in employee_ids
        if employee_id not in result and (day, employee_id) not in replaced
    ]
    if others:
        result.update(_from_scans(db, day, others))
    return result


def employee_fridays(
    db: Session, scope: WorkforceScope, employee_id: str, start: date, end: date
) -> dict[date, EmployeeFridayRead]:
    """This person's issued Fridays that have no attendance case, where the reader may see them."""
    rows = db.execute(
        select(m.FridayRoster.day, m.FridayRoster.id)
        .where(m.FridayRoster.day.between(start, end), m.FridayRoster.finalized.is_(True))
        .order_by(m.FridayRoster.revision)
    ).tuples()
    issued = dict(rows.all())
    if not issued:
        return {}
    # Cases outside the reader's scope count too: the calendar already withheld them.
    judged = set(
        db.scalars(
            select(AttendanceCase.operational_date).where(
                AttendanceCase.employee_id == employee_id,
                AttendanceCase.cover_suppressed.is_(False),
                AttendanceCase.operational_date.in_(issued),
            )
        )
    )
    skipped = judged | confirmed_office_holidays(db, start, end).keys()
    replaced = replaced_fridays(db, [employee_id], list(issued))
    result: dict[date, EmployeeFridayRead] = {}
    for day, entry in db.execute(
        select(m.FridayRoster.day, m.FridayEntry)
        .join(m.FridayRoster, m.FridayRoster.id == m.FridayEntry.roster_id)
        .where(
            m.FridayEntry.roster_id.in_(issued.values()),
            m.FridayEntry.employee_id == employee_id,
        )
    ).tuples():
        path = (
            entry.snapshot["department"] or None,
            entry.snapshot.get("duty_unit", OFFICE_UNIT),
            entry.snapshot["post"] or None,
        )
        if (
            day in skipped
            or (day, employee_id) in replaced
            or not path_in_scope(scope, employee_id, path)
        ):
            continue
        attendance = (
            roster_attendance(db, day, [employee_id]).get(employee_id)
            if entry.status == "work"
            else None
        )
        if entry.status == "work" and attendance is None and utcnow() >= friday_window(day)[0]:
            continue
        result[day] = EmployeeFridayRead(status=entry.status, attendance=attendance)
    return result
