"""Scoped, persisted workforce dashboard projections.

The request path deliberately reads only Sentinel's local schedule, leave, evaluation,
and sync-state tables.  Provider clients are never imported here.
"""

from __future__ import annotations

import json
from collections import Counter, defaultdict
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from typing import Any
from zoneinfo import ZoneInfo

from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session

from app.core import leave_lifecycle
from app.core.attendance_verdict import (
    arrival_offset_minutes,
    early_checkout_minutes,
    is_attendance_unit,
)
from app.db.models import AppSetting, Employee, Leave
from app.db.workforce_models import (
    AttendanceAdjustment,
    AttendanceCase,
    AttendanceEvaluation,
    AttendanceEvaluationQueue,
    AttendanceProviderPerson,
    AttendancePunch,
    AttendancePunchAssignment,
    AttendanceSyncState,
    DutyAssignmentEvent,
    WorkAttendancePolicy,
    WorkCrew,
    WorkCrewMembership,
    WorkCrewSchedule,
    WorkShiftDefinition,
    WorkShiftOccurrence,
)
from app.schemas.employee import WORKING_STATUSES
from app.services import (
    attendance_correction_service,
    attendance_policy,
    attendance_profile_service,
    workforce_leave,
    workforce_read_service,
    workforce_schedule_service,
)
from app.services import workforce_cover_schedule as cover_schedule
from app.services.attendance_roster_query import (
    AttendanceDuty,
    attendance_case_duty,
    attendance_roster_rows,
    eligible_attendance_cases,
)
from app.services.friday_attendance import SHIFT_FRIDAY_DUTY
from app.services.office_holidays import is_office_holiday
from app.services.workforce_scope_service import normalize_scope_value, scope_allows
from app.services.workforce_seed_service import OFFICE_CREW_CODE, SHIFT_OFFICE

_ORGANIZATION_TIMEZONE = ZoneInfo("Asia/Dubai")
_WORKING_EMPLOYEE_STATUSES = frozenset(s.casefold() for s in WORKING_STATUSES)
_NON_EMPLOYEE_ROW = "__aggregate_row__"


@dataclass(frozen=True)
class DashboardProjection:
    """JSON-ready dashboard result, separated from FastAPI response plumbing."""

    value: dict[str, Any]


def _naive_utc(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value
    return value.astimezone(UTC).replace(tzinfo=None)


def _aware_utc(value: datetime) -> datetime:
    return value.replace(tzinfo=UTC) if value.tzinfo is None else value.astimezone(UTC)


def _now(now: datetime | None) -> tuple[datetime, datetime, date]:
    aware = (now or datetime.now(UTC)).astimezone(UTC)
    naive = aware.replace(tzinfo=None)
    return aware, naive, aware.astimezone(_ORGANIZATION_TIMEZONE).date()


def _setting(db: Session, key: str, default: Any) -> Any:
    row = db.get(AppSetting, key)
    if row is None:
        return default
    try:
        return json.loads(row.value)
    except (TypeError, json.JSONDecodeError):
        return default


def _scope_allows(
    scope: Any,
    *,
    department: str | None,
    duty_unit: str | None,
    duty_post: str | None,
    employee_id: str | None = None,
) -> bool:
    """Delegate hierarchy matching to the canonical authorization service."""
    return scope_allows(
        scope,
        # Aggregate rows (duty events) carry no person; a sentinel keeps the
        # check purely hierarchical so a self-only scope never matches them.
        employee_id=employee_id if employee_id is not None else _NON_EMPLOYEE_ROW,
        department=normalize_scope_value(department),
        duty_unit=normalize_scope_value(duty_unit),
        duty_post=normalize_scope_value(duty_post),
    )


def _is_active_employee(status: str | None) -> bool:
    return (status or "").strip().casefold() in _WORKING_EMPLOYEE_STATUSES


def _live_leaves(db: Session, *, operational_date: date) -> dict[str, leave_lifecycle.LeaveKind]:
    """Return the strongest excusing leave kind per employee on the local date."""
    priority = {
        "national_service": 5,
        "sick": 4,
        "annual": 3,
        "training": 2,
        "duty": 1,
        "other": 0,
    }
    result: dict[str, leave_lifecycle.LeaveKind] = {}
    rows = db.scalars(
        select(Leave).where(
            Leave.deleted_at.is_(None),
            Leave.start_date <= operational_date,
            Leave.end_date >= operational_date,
        )
    )
    for row in rows:
        span = workforce_leave.excusing_span(row)
        if span is None or not span.covers(operational_date):
            continue
        kind = span.kind
        previous = result.get(row.employee_id)
        if previous is None or priority[kind] > priority[previous]:
            result[row.employee_id] = kind
    return result


def _training_label(db: Session, *, employee_id: str, day: date) -> str | None:
    """The course covering this person's day, named; other kinds need no name."""
    row = db.execute(
        select(Leave.leave_type, workforce_leave.COURSE_NAME).where(
            Leave.employee_id == employee_id,
            Leave.training_enrolment_id.is_not(None),
            Leave.deleted_at.is_(None),
            Leave.start_date <= day,
            Leave.end_date >= day,
        )
    ).first()
    return leave_lifecycle.leave_label(row[0], row[1]) if row else None


def _case_in_scope(case: AttendanceCase, scope: Any, duty: AttendanceDuty) -> bool:
    return _scope_allows(
        scope,
        employee_id=case.employee_id,
        department=duty.department,
        duty_unit=duty.unit,
        duty_post=duty.post,
    )


def _employee_in_scope(employee: Employee, scope: Any) -> bool:
    return _scope_allows(
        scope,
        employee_id=employee.id,
        department=employee.department,
        duty_unit=employee.duty_unit,
        duty_post=employee.duty_post,
    )


def _queued_case_ids(db: Session, cases: Iterable[AttendanceCase]) -> set[int]:
    by_employee: dict[str, list[AttendanceCase]] = defaultdict(list)
    for case in cases:
        by_employee[case.employee_id].append(case)
    employee_ids = list(by_employee)
    if not employee_ids:
        return set()
    queued: set[int] = set()
    rows = db.scalars(
        select(AttendanceEvaluationQueue).where(
            AttendanceEvaluationQueue.employee_id.in_(employee_ids),
            AttendanceEvaluationQueue.failed_at.is_(None),
        )
    )
    for row in rows:
        for case in by_employee[row.employee_id]:
            if (
                row.window_start_at < case.scheduled_end_at
                and row.window_end_at > case.scheduled_start_at
            ):
                queued.add(case.id)
    return queued


def _stream_health(
    db: Session,
    *,
    now: datetime,
) -> dict[str, dict[str, Any]]:
    stale_after_value = _setting(
        db,
        "workforce.stale_after_minutes",
        None,
    )
    stale_after = (
        stale_after_value
        if isinstance(stale_after_value, int)
        and not isinstance(stale_after_value, bool)
        and stale_after_value > 0
        else None
    )
    rows = list(db.scalars(select(AttendanceSyncState)))
    health: dict[str, dict[str, Any]] = {}
    for row in rows:
        fresh = row.fresh_through
        if stale_after is None:
            state = "not_configured"
        elif row.last_error_code:
            state = "error"
        elif fresh is None:
            state = "pending"
        elif fresh < now.replace(tzinfo=None) - timedelta(minutes=stale_after):
            state = "stale"
        else:
            state = "healthy"
        health[row.stream] = {
            "state": state,
            "fresh_through": fresh,
            "last_success_at": row.last_success_at,
            "last_error_code": row.last_error_code,
        }
    health.setdefault(
        "people",
        {
            "state": "not_configured",
            "fresh_through": None,
            "last_success_at": None,
            "last_error_code": None,
        },
    )
    health.setdefault(
        "punches",
        {
            "state": "not_configured",
            "fresh_through": None,
            "last_success_at": None,
            "last_error_code": None,
        },
    )
    return health


def _attendance_is_trustworthy(sync_health: dict[str, dict[str, Any]]) -> bool:
    return bool(sync_health["punches"]["state"] == "healthy")


def _case_is_on_site(
    evaluation: AttendanceEvaluation,
    adjustment: AttendanceAdjustment | None,
    *,
    now: datetime,
) -> bool:
    effective = attendance_correction_service.overlay(
        {
            "presence_state": evaluation.presence_state,
            "first_in_at": evaluation.first_in_at,
            "final_out_at": evaluation.final_out_at,
        },
        adjustment,
    )
    return (
        effective["presence_state"] == "on_duty"
        and effective["first_in_at"] is not None
        and effective["first_in_at"] <= now
        and effective["final_out_at"] is None
    )


def on_site_employee_ids_at_duty_path(
    db: Session, *, duty_unit: str, duty_post: str, now: datetime
) -> set[str]:
    """Employees present now at exactly this (duty_unit, duty_post) per local Workforce data."""
    now = _naive_utc(now)
    unit, post = normalize_scope_value(duty_unit), normalize_scope_value(duty_post)
    if unit is None or post is None or not _attendance_is_trustworthy(_stream_health(db, now=now)):
        return set()
    rows = list(
        attendance_roster_rows(
            db,
            select(AttendanceCase).where(
                AttendanceCase.cover_suppressed.is_(False),
                AttendanceCase.duty_cover_id.is_(None),
                AttendanceCase.scheduled_start_at <= now,
                AttendanceCase.scheduled_end_at > now,
            ),
        )
    )
    covers = cover_schedule.covers_between(
        db, starts_at=now, ends_at=now + timedelta(microseconds=1), mode="partial"
    )
    cases = [
        case
        for case, duty in rows
        if normalize_scope_value(duty.unit) == unit
        and normalize_scope_value(duty.post) == post
        # A temporary posting is not physical evidence for Armory handovers,
        # even if arrival/departure evidence exists for the duty.
        and not any(
            segment.cover_id is not None and segment.starts_at <= now < segment.ends_at
            for segment in cover_schedule.duty_segments(
                case,
                covers.get(case.employee_id, ()),
                base_path=(duty.department, duty.unit, duty.post),
            )
        )
    ]
    queued = _queued_case_ids(db, cases)
    latest = workforce_read_service.latest_evaluations(
        db, (case.id for case in cases if case.id not in queued)
    )
    adjustments = attendance_correction_service.active_corrections(db, latest)
    return {
        case.employee_id
        for case in cases
        if (evaluation := latest.get(case.id)) is not None
        and _case_is_on_site(evaluation, adjustments.get(case.id), now=now)
    }


def _case_metrics(
    db: Session,
    *,
    cases: list[AttendanceCase],
    sync_health: dict[str, dict[str, Any]],
    live_leave_by_date: dict[date, dict[str, leave_lifecycle.LeaveKind]],
    latest: dict[int, AttendanceEvaluation] | None = None,
    adjustments: dict[int, AttendanceAdjustment] | None = None,
) -> dict[str, Any]:
    latest = (
        latest
        if latest is not None
        else workforce_read_service.latest_evaluations(db, (case.id for case in cases))
    )
    adjustments = (
        adjustments
        if adjustments is not None
        else attendance_correction_service.active_corrections(db, (case.id for case in cases))
    )
    cases = [
        case
        for case in cases
        if not workforce_read_service.holiday_without_duty(
            db, case, latest.get(case.id), adjustments.get(case.id)
        )
    ]
    excluded_case_ids = _queued_case_ids(db, cases) | {
        case.id for case in cases if case.id not in latest
    }
    scheduled = len(cases)
    excused_case_ids: set[int] = set()
    for case in cases:
        if case.employee_id not in live_leave_by_date[case.operational_date]:
            continue
        if (evaluation := latest.get(case.id)) is not None:
            effective = attendance_correction_service.overlay(
                {
                    "presence_state": evaluation.presence_state,
                    "first_in_at": evaluation.first_in_at,
                },
                adjustments.get(case.id),
            )
            if (
                effective["presence_state"] in {"on_duty", "completed"}
                and effective["first_in_at"] is not None
            ):
                continue
        excused_case_ids.add(case.id)
    excused = len(excused_case_ids)
    expected = scheduled - excused
    suppressed = not _attendance_is_trustworthy(sync_health)
    evaluable = [case for case in cases if case.id not in excluded_case_ids]
    evaluated_count = 0 if suppressed else len(evaluable)
    pending_or_error = len(excluded_case_ids)
    if suppressed:
        working: int | None = None
    else:
        working = sum(
            attendance_correction_service.overlay(
                {"presence_state": latest[case.id].presence_state},
                adjustments.get(case.id),
            )["presence_state"]
            in {"on_duty", "completed"}
            for case in evaluable
            if case.id not in excused_case_ids
        )
    return {
        "scheduled": scheduled,
        "excused": excused,
        "expected": expected,
        "evaluated_count": evaluated_count,
        "pending_or_error_excluded_count": pending_or_error,
        "working": working,
    }


def _current_cases(
    db: Session, *, scope: Any, as_of_naive: datetime, operational_date: date
) -> list[AttendanceCase]:
    # Keep today's fallback candidates, plus yesterday's still-running overnight cases.
    rows = list(
        attendance_roster_rows(
            db,
            select(AttendanceCase).where(
                AttendanceCase.cover_suppressed.is_(False),
                AttendanceCase.operational_date >= operational_date - timedelta(days=1),
                AttendanceCase.operational_date <= operational_date,
                or_(
                    AttendanceCase.operational_date == operational_date,
                    (AttendanceCase.scheduled_start_at <= as_of_naive)
                    & (AttendanceCase.scheduled_end_at > as_of_naive),
                ),
            ),
        )
    )
    cases = [case for case, _duty in rows]
    if not cases:
        return []
    covers = _partial_covers(db, cases)
    current = [
        (case, duty)
        for case, duty in rows
        if case.scheduled_start_at <= as_of_naive < case.scheduled_end_at
    ]
    # A temporary assignment is one job. Prefer its effective case before
    # filtering by viewer scope, so another post cannot count the same worker.
    # Unrelated roster cases retain their independent operational-date verdicts.
    covered: dict[str, AttendanceCase] = {}
    for case, _duty in current:
        if cover_schedule.affected_case(case, covers.get(case.employee_id, ())):
            prior = covered.get(case.employee_id)
            if prior is None or (case.scheduled_start_at, case.id) > (
                prior.scheduled_start_at,
                prior.id,
            ):
                covered[case.employee_id] = case
    visible: list[AttendanceCase] = []
    for case, duty in current:
        if covered.get(case.employee_id, case) is not case:
            continue
        base_path = cover_schedule.base_path_for(case, (duty.department, duty.unit, duty.post))
        path = cover_schedule.path_at(
            case,
            covers.get(case.employee_id, ()),
            as_of_naive,
            base_path=base_path,
        )
        if cover_schedule.path_in_scope(scope, case.employee_id, path):
            visible.append(case)
    if visible:
        return visible
    # The normal roster's last-duty summary is not proof of off-hours cover.
    latest_start = max((case.scheduled_start_at for case, _duty in rows), default=None)
    fallback: list[AttendanceCase] = []
    for case, duty in rows:
        if case.scheduled_start_at != latest_start:
            continue
        if case.employee_id in covered:
            continue
        if cover_schedule.affected_case(case, covers.get(case.employee_id, ())):
            continue
        base_path = cover_schedule.base_path_for(case, (duty.department, duty.unit, duty.post))
        if cover_schedule.path_in_scope(scope, case.employee_id, base_path):
            fallback.append(case)
    return fallback


def _partial_covers(db: Session, cases: list[AttendanceCase]) -> cover_schedule.CoverIndex:
    if not cases:
        return {}
    return cover_schedule.covers_between(
        db,
        starts_at=min(case.scheduled_start_at for case in cases),
        ends_at=max(case.scheduled_end_at for case in cases),
        mode="partial",
    )


def _leave_composition(db: Session, *, scope: Any, operational_date: date) -> dict[str, int]:
    leave_by_employee = _live_leaves(db, operational_date=operational_date)
    employees = db.scalars(select(Employee).where(Employee.id.in_(list(leave_by_employee)))).all()
    # The composition keeps its four published buckets; Duty Leave (official
    # mission) and training count under "other" there, and keep their kind elsewhere.
    result = {"annual": 0, "sick": 0, "national_service": 0, "other": 0}
    for employee in employees:
        if _employee_in_scope(employee, scope):
            kind = leave_by_employee[employee.id]
            result["other" if kind in ("duty", "training") else kind] += 1
    return result


def _self_punch_bounds(
    db: Session,
    case: AttendanceCase,
    policy: WorkAttendancePolicy | None,
    person: workforce_read_service.PunchSource | None,
) -> tuple[datetime | None, datetime | None]:
    """Use the register's policy/profile window and non-stealing assignment rule."""
    if person is None or policy is None:
        return None, None
    profile = attendance_profile_service.profile_for(
        db, employee_id=case.employee_id, shift_code=case.shift_code_snapshot
    )
    start, end = attendance_profile_service.evidence_window(
        db, case=case, policy=policy, profile=profile
    )
    first_at, last_at = db.execute(
        select(func.min(AttendancePunch.occurred_at), func.max(AttendancePunch.occurred_at))
        .outerjoin(
            AttendancePunchAssignment,
            AttendancePunchAssignment.punch_id == AttendancePunch.id,
        )
        .where(
            AttendancePunch.provider_person_id == person.person_id,
            AttendancePunch.occurred_at >= start,
            AttendancePunch.occurred_at <= end,
            or_(
                AttendancePunchAssignment.attendance_case_id.is_(None),
                AttendancePunchAssignment.attendance_case_id == case.id,
            ),
        )
    ).one()
    return first_at, last_at


def _self_block(
    db: Session, *, employee_id: str, as_of_naive: datetime, operational_date: date
) -> dict[str, Any]:
    cases = list(
        db.scalars(
            eligible_attendance_cases(
                select(AttendanceCase).where(
                    AttendanceCase.employee_id == employee_id,
                    AttendanceCase.cover_suppressed.is_(False),
                    AttendanceCase.operational_date >= operational_date - timedelta(days=1),
                    AttendanceCase.operational_date <= operational_date,
                    or_(
                        AttendanceCase.operational_date == operational_date,
                        (AttendanceCase.scheduled_start_at <= as_of_naive)
                        & (AttendanceCase.scheduled_end_at > as_of_naive),
                    ),
                )
            )
        )
    )
    case = next(
        (item for item in cases if item.scheduled_start_at <= as_of_naive < item.scheduled_end_at),
        max(cases, key=lambda item: item.scheduled_start_at, default=None),
    )
    if case is None:
        live_kind = _live_leaves(db, operational_date=operational_date).get(employee_id)
        return {
            "employee_id": employee_id,
            "shift_code": None,
            "presence_state": None,
            "reason_code": None,
            "scheduled_start_at": None,
            "scheduled_end_at": None,
            "first_punch_at": None,
            "last_punch_at": None,
            "final_out_at": None,
            "first_in_at": None,
            "corrected": False,
            "leave_kind": live_kind,
            "leave_label": _training_label(db, employee_id=employee_id, day=operational_date)
            if live_kind == "training"
            else None,
        }
    latest = workforce_read_service.latest_evaluations(db, [case.id]).get(case.id)
    adjustment = attendance_correction_service.active_corrections(db, [case.id]).get(case.id)
    policy = attendance_policy.policy_for_case(db, case)
    source = workforce_read_service.verified_punch_sources(db, {employee_id}).get(employee_id)
    effective = workforce_read_service.effective_evaluation_values(
        db, latest, adjustment, case=case, now=as_of_naive, policy=policy, source=source
    )
    first_at, last_at = _self_punch_bounds(db, case, policy, source)
    early = effective["early_exit_minutes"] if effective else None
    holiday = workforce_read_service.case_holiday_name(db, case)
    if effective and (adjustment is not None or holiday is not None):
        late = effective["late_minutes"]
    else:
        late = arrival_offset_minutes(
            case.scheduled_start_at,
            (effective["first_in_at"] if effective else None) or first_at,
            effective["reason_code"] if effective else None,
        )
        if effective and effective["final_out_at"] and early is None and policy:
            early = early_checkout_minutes(
                case.scheduled_end_at, effective["final_out_at"], policy.early_exit_grace_minutes
            )
    duty = attendance_case_duty(db, case)
    covers = cover_schedule.case_covers(db, case) if case.duty_cover_id is None else ()
    parts = (
        cover_schedule.segment_payload(
            list(
                cover_schedule.duty_segments(
                    case,
                    covers,
                    base_path=(duty.department, duty.unit, duty.post),
                )
            ),
            presence_state=effective["presence_state"] if effective else None,
            first_in_at=effective["first_in_at"] if effective else None,
            final_out_at=effective["final_out_at"] if effective else None,
        )
        if cover_schedule.affected_case(case, covers)
        else []
    )
    leave_kind = (
        workforce_leave.LEAVE_KIND_BY_REASON.get(effective["reason_code"]) if effective else None
    )
    return {
        "employee_id": employee_id,
        "shift_code": case.shift_code_snapshot or None,
        "holiday_name": holiday,
        "presence_state": effective["presence_state"] if effective else None,
        "reason_code": effective["reason_code"] if effective else None,
        "scheduled_start_at": case.scheduled_start_at,
        "scheduled_end_at": case.scheduled_end_at,
        "first_punch_at": first_at,
        "last_punch_at": last_at,
        "late_minutes": late,
        "grace_minutes": policy.grace_minutes if policy else None,
        "early_exit_minutes": early,
        "final_out_at": effective["final_out_at"] if effective else None,
        "first_in_at": effective["first_in_at"] if effective else None,
        "corrected": adjustment is not None,
        "leave_kind": leave_kind,
        "leave_label": _training_label(db, employee_id=employee_id, day=case.operational_date)
        if leave_kind == "training"
        else None,
        **({"duty_segments": parts} if parts else {}),
    }


def _setup_readiness(
    db: Session,
    *,
    as_of_naive: datetime,
    operational_date: date,
    sync_health: dict[str, dict[str, Any]],
) -> dict[str, bool]:
    schedules_ready = (
        db.scalar(
            select(WorkCrewSchedule.id)
            .where(
                WorkCrewSchedule.effective_from <= as_of_naive,
                (
                    WorkCrewSchedule.effective_to.is_(None)
                    | (WorkCrewSchedule.effective_to > as_of_naive)
                ),
            )
            .limit(1)
        )
        is not None
    )

    policies = list(
        db.scalars(
            select(WorkAttendancePolicy).where(
                WorkAttendancePolicy.approved_at.is_not(None),
                WorkAttendancePolicy.effective_from <= operational_date,
                (
                    WorkAttendancePolicy.effective_to.is_(None)
                    | (WorkAttendancePolicy.effective_to > operational_date)
                ),
            )
        )
    )
    policy_ready = any(policy.shift_definition_id is None for policy in policies)
    if not policy_ready:
        shifts = {
            code: shift_id
            for code, shift_id in db.execute(
                select(WorkShiftDefinition.code, WorkShiftDefinition.id)
            )
        }
        covered_shift_ids = {
            policy.shift_definition_id
            for policy in policies
            if policy.shift_definition_id is not None
        }
        office_id, friday_id = shifts.get(SHIFT_OFFICE), shifts.get(SHIFT_FRIDAY_DUTY)
        if friday_id is not None and office_id in covered_shift_ids:
            covered_shift_ids.add(friday_id)
        policy_ready = bool(shifts) and covered_shift_ids.issuperset(shifts.values())

    membership_employee_ids = set(
        db.scalars(
            select(WorkCrewMembership.employee_id).where(
                WorkCrewMembership.effective_from <= as_of_naive,
                (
                    WorkCrewMembership.effective_to.is_(None)
                    | (WorkCrewMembership.effective_to > as_of_naive)
                ),
            )
        )
    )
    active_scheduled_ids = {
        employee_id
        for employee_id, status in db.execute(
            select(Employee.id, Employee.status).where(Employee.id.in_(membership_employee_ids))
        ).tuples()
        if _is_active_employee(status)
    }
    verified_mapping_counts = Counter(
        employee_id
        for employee_id in db.scalars(
            select(AttendanceProviderPerson.employee_id).where(
                AttendanceProviderPerson.employee_id.in_(active_scheduled_ids),
                AttendanceProviderPerson.mapping_state == "verified",
                AttendanceProviderPerson.active.is_(True),
            )
        )
        if employee_id is not None
    )
    mappings_ready = bool(active_scheduled_ids) and all(
        verified_mapping_counts[employee_id] == 1 for employee_id in active_scheduled_ids
    )
    integration_ready = all(
        sync_health[stream]["state"] != "not_configured" for stream in ("people", "punches")
    )
    return {
        "schedules_ready": schedules_ready,
        "policy_ready": policy_ready,
        "mappings_ready": mappings_ready,
        "integration_ready": integration_ready,
    }


def _scoped_roster(
    db: Session, *, scope: Any | None, self_employee_id: str | None
) -> tuple[set[str], set[str]]:
    """Return ``(all scoped employee ids, active scoped employee ids)`` in one pass.

    Provider mapping completeness counts inactive people too; crews, schedules and
    the aggregate count active people only. Without an aggregate scope the roster
    is at most the caller's own record, so it never reaches anyone else.
    """
    if scope is None:
        own = db.get(Employee, self_employee_id) if self_employee_id is not None else None
        employees = [] if own is None else [own]
    else:
        employees = [
            employee
            for employee in db.scalars(select(Employee))
            if _employee_in_scope(employee, scope)
        ]
    return (
        {employee.id for employee in employees},
        {
            employee.id
            for employee in employees
            if _is_active_employee(employee.status) and is_attendance_unit(employee.duty_unit)
        },
    )


@dataclass(frozen=True, slots=True)
class _NextDuty:
    employee_id: str
    starts_at: datetime
    ends_at: datetime
    day: date
    crew_id: int | None
    shift_code: str


def _crew_entries(db: Session, crew_ids: set[int]) -> list[dict[str, Any]]:
    if not crew_ids:
        return []
    return [
        {"code": crew.code, "name_en": crew.name_en, "name_ar": crew.name_ar}
        for crew in db.scalars(
            select(WorkCrew)
            .where(WorkCrew.id.in_(crew_ids), WorkCrew.code != OFFICE_CREW_CODE)
            .order_by(WorkCrew.code)
        )
    ]


def _planned_shifts(
    db: Session, *, as_of: datetime, scope: Any | None, self_employee_id: str | None
) -> tuple[set[int], list[_NextDuty]]:
    if scope is None and self_employee_id is None:
        return set(), []
    start = (
        db.scalar(
            select(func.min(WorkShiftOccurrence.starts_at)).where(
                WorkShiftOccurrence.starts_at <= as_of, WorkShiftOccurrence.ends_at > as_of
            )
        )
        or as_of
    )
    covers = cover_schedule.covers_between(
        db,
        starts_at=cover_schedule.day_start(cover_schedule.site_day(start)),
        ends_at=None,
    )

    def allowed(employee_id: str, path: cover_schedule.DutyPath) -> bool:
        if scope is None:
            return employee_id == self_employee_id
        return cover_schedule.path_in_scope(scope, employee_id, path)

    placements = select(
        Employee.id, Employee.status, Employee.department, Employee.duty_unit, Employee.duty_post
    )
    if scope is None:
        placements = placements.where(Employee.id == self_employee_id)
    people = {
        row.id: (row.department, row.duty_unit, row.duty_post)
        for row in db.execute(placements)
        if _is_active_employee(row.status)
        and (
            (
                is_attendance_unit(row.duty_unit)
                and allowed(row.id, (row.department, row.duty_unit, row.duty_post))
            )
            or any(
                allowed(row.id, cover_schedule.receiving_path(cover))
                for cover in covers.get(row.id, ())
            )
        )
    }
    if not people:
        return set(), []
    members: dict[int, list[WorkCrewMembership]] = defaultdict(list)
    for row in db.scalars(
        select(WorkCrewMembership).where(
            WorkCrewMembership.employee_id.in_(people),
            or_(WorkCrewMembership.effective_to.is_(None), WorkCrewMembership.effective_to > start),
        )
    ):
        members[row.crew_id].append(row)
    scheduled = (
        WorkShiftOccurrence.starts_at >= start,
        WorkShiftOccurrence.ends_at > as_of,
        select(WorkCrewMembership.id)
        .where(
            WorkCrewMembership.crew_id == WorkShiftOccurrence.crew_id,
            WorkCrewMembership.employee_id.in_(people),
            WorkCrewMembership.effective_from <= WorkShiftOccurrence.starts_at,
            or_(
                WorkCrewMembership.effective_to.is_(None),
                WorkCrewMembership.effective_to > WorkShiftOccurrence.starts_at,
            ),
        )
        .exists(),
    )
    end = as_of + timedelta(days=28)
    if members and any(c.mode == "replacement" for key in people for c in covers.get(key, ())):
        last_end = db.scalar(select(func.max(WorkShiftOccurrence.ends_at)).where(*scheduled))
        if last_end is not None:
            end = max(end, last_end)
    current: set[int] = set()
    future: list[_NextDuty] = []
    windows: dict[int, list[tuple[datetime, datetime]]] = {}
    longest = (
        workforce_schedule_service.longest_shift_duration(db)
        if any(cover.crew_id is not None for rows in covers.values() for cover in rows)
        else timedelta()
    )
    for employee_id in people.keys() & covers.keys():
        for cover in covers[employee_id]:
            if cover.mode != "replacement":
                continue
            windows[cover.id] = []
            for duty in workforce_schedule_service.iter_replacement_duties(
                db, cover=cover, starts_at=start, ends_at=end, longest_shift=longest
            ):
                windows[cover.id].append((duty.starts_at, duty.ends_at))
                if not allowed(employee_id, cover_schedule.receiving_path(cover)):
                    continue
                if duty.starts_at > as_of:
                    code = (
                        duty.plan.shift.code
                        if duty.plan
                        else cover_schedule.MANUAL_COVER_SHIFT_CODE
                    )
                    future.append(
                        _NextDuty(
                            employee_id,
                            duty.starts_at,
                            duty.ends_at,
                            duty.operational_date,
                            cover.crew_id,
                            code,
                        )
                    )
                elif duty.ends_at > as_of and cover.crew_id is not None:
                    current.add(cover.crew_id)

    if not members:
        return current, future
    # The first visible block can be arbitrarily far down the schedule. Stream
    # starts in order and include every crew tied at the earliest visible start.
    occurrences = (
        select(WorkShiftOccurrence, WorkShiftDefinition.code, WorkCrew.code)
        .where(*scheduled)
        .join(
            WorkShiftDefinition, WorkShiftDefinition.id == WorkShiftOccurrence.shift_definition_id
        )
        .join(WorkCrew, WorkCrew.id == WorkShiftOccurrence.crew_id)
        .order_by(WorkShiftOccurrence.starts_at, WorkShiftOccurrence.id)
        .execution_options(yield_per=256)
    )
    next_start = min((duty.starts_at for duty in future), default=None)
    for row_data in db.execute(occurrences):
        occurrence, shift_code, crew_code = row_data[0], row_data[1], row_data[2]
        begins, ends = occurrence.starts_at, occurrence.ends_at
        if next_start is not None and begins > next_start:
            break
        holiday_home = is_office_holiday(db, occurrence.operational_date, shift_code, crew_code)
        for member in members[occurrence.crew_id]:
            employee_id = member.employee_id
            if member.effective_from > begins or (
                member.effective_to is not None and member.effective_to <= begins
            ):
                continue
            employee_covers = covers.get(employee_id, ())
            if any(
                cover.mode == "replacement"
                and cover_schedule.replacement_suppresses_home(
                    cover, begins, ends, receiving_windows=windows[cover.id]
                )
                for cover in employee_covers
            ):
                continue
            segments = list(
                cover_schedule.location_segments(begins, ends, people[employee_id], employee_covers)
            )
            if holiday_home:
                segments = [segment for segment in segments if segment.path != people[employee_id]]
            blocks: list[tuple[cover_schedule.DutySegment, cover_schedule.DutySegment]] = []
            block: list[cover_schedule.DutySegment] = []
            for segment in segments:
                if not allowed(employee_id, segment.path):
                    if block:
                        blocks.append((block[0], block[-1]))
                        block = []
                    continue
                if block and block[-1].ends_at != segment.starts_at:
                    blocks.append((block[0], block[-1]))
                    block = []
                block.append(segment)
            if block:
                blocks.append((block[0], block[-1]))
            for first, last in blocks:
                if last.ends_at <= as_of:
                    continue
                if first.starts_at > as_of:
                    if next_start is None or first.starts_at < next_start:
                        next_start = first.starts_at
                    future.append(
                        _NextDuty(
                            employee_id,
                            first.starts_at,
                            last.ends_at,
                            occurrence.operational_date,
                            occurrence.crew_id,
                            shift_code,
                        )
                    )
                else:
                    current.add(occurrence.crew_id)
    return current, future


def _next_shift(db: Session, duties: list[_NextDuty]) -> dict[str, Any]:
    if not duties:
        return {
            "starts_at": None,
            "ends_at": None,
            "shift_code": None,
            "crews": [],
            "scheduled": 0,
            "expected": None,
            "staffing_minimum": None,
        }
    start = min(row.starts_at for row in duties)
    group = [row for row in duties if row.starts_at == start]
    employees = {row.employee_id for row in group}
    leave = _live_leaves(db, operational_date=group[0].day)
    return {
        "starts_at": start,
        "ends_at": max(row.ends_at for row in group),
        "shift_code": ", ".join(sorted({row.shift_code for row in group})),
        "crews": _crew_entries(db, {row.crew_id for row in group if row.crew_id is not None}),
        "scheduled": len(employees),
        "expected": sum(employee_id not in leave for employee_id in employees),
        "staffing_minimum": None,
    }


def get_workforce_snapshot(
    db: Session,
    *,
    scope: Any | None,
    self_employee_id: str | None,
    include_aggregate: bool,
    now: datetime | None = None,
) -> DashboardProjection:
    """Build the fast dashboard snapshot from local projections only."""
    aware_now, naive_now, operational_date = _now(now)
    sync_health = _stream_health(db, now=aware_now)
    aggregate_scope = scope if include_aggregate else None
    scoped_employees, eligible_employees = _scoped_roster(
        db, scope=aggregate_scope, self_employee_id=self_employee_id
    )
    current_crews, future = _planned_shifts(
        db, as_of=naive_now, scope=aggregate_scope, self_employee_id=self_employee_id
    )
    value: dict[str, Any] = {
        "as_of": aware_now,
        "operational_date": operational_date,
        "timezone": "Asia/Dubai",
        "sync_health": sync_health,
        "evaluation_health": {"pending_count": 0, "error_count": 0, "oldest_pending_at": None},
        "readiness": _setup_readiness(
            db,
            as_of_naive=naive_now,
            operational_date=operational_date,
            sync_health=sync_health,
        ),
        "current_shift": {
            "starts_at": None,
            "ends_at": None,
            "crews": _crew_entries(db, current_crews),
            "scheduled": 0,
            "excused": 0,
            "expected": 0,
            "evaluated_count": 0,
            "pending_or_error_excluded_count": 0,
            "working": None,
            "verified_roster_gap": None,
            "verified_coverage_percent": None,
            "staffing_status": None,
        },
        "next_shift": _next_shift(db, future),
        "leave_today": {"annual": 0, "sick": 0, "national_service": 0, "other": 0},
        "mapping_completeness": {"verified": 0, "unmapped": 0, "conflict": 0},
        "schedule_completeness": {"scheduled": 0, "unscheduled": 0},
    }
    # Queue health is organization-wide operational metadata. A self-only caller
    # (workforce.self.view without workforce.dashboard.view) must see at most
    # their own pending work, never the installation's backlog.
    queue_query = select(AttendanceEvaluationQueue)
    if not include_aggregate or aggregate_scope is None:
        queue_query = queue_query.where(
            AttendanceEvaluationQueue.employee_id == (self_employee_id or "")
        )
    queue_rows = list(db.scalars(queue_query))
    pending = [row for row in queue_rows if row.failed_at is None]
    failed = [row for row in queue_rows if row.failed_at is not None]
    value["evaluation_health"] = {
        "pending_count": len(pending),
        "error_count": len(failed),
        "oldest_pending_at": min((row.created_at for row in pending), default=None),
    }
    if self_employee_id:
        value["self"] = _self_block(
            db,
            employee_id=self_employee_id,
            as_of_naive=naive_now,
            operational_date=operational_date,
        )
    if not include_aggregate or aggregate_scope is None:
        # Setup readiness and provider stream health describe the whole
        # installation, so they are aggregate blocks the spec omits here.
        value.pop("readiness", None)
        value.pop("sync_health", None)
        return DashboardProjection(value)

    cases = _current_cases(
        db,
        scope=aggregate_scope,
        as_of_naive=naive_now,
        operational_date=operational_date,
    )
    live_by_date = {
        case_date: _live_leaves(db, operational_date=case_date)
        for case_date in {case.operational_date for case in cases}
    }
    latest = workforce_read_service.latest_evaluations(db, (case.id for case in cases))
    adjustments = attendance_correction_service.active_corrections(db, (case.id for case in cases))
    metrics = _case_metrics(
        db,
        cases=cases,
        sync_health=sync_health,
        live_leave_by_date=live_by_date,
        latest=latest,
        adjustments=adjustments,
    )
    if metrics["scheduled"]:
        value["current_shift"].update(
            metrics,
            starts_at=min(case.scheduled_start_at for case in cases),
            ends_at=max(case.scheduled_end_at for case in cases),
        )
    value["leave_today"] = _leave_composition(
        db, scope=aggregate_scope, operational_date=operational_date
    )
    memberships = list(db.scalars(select(WorkCrewMembership)))
    membership_employee_ids = {
        row.employee_id
        for row in memberships
        if row.effective_to is None or row.effective_to > naive_now
    }
    # Every provider row counts, so one person with two rows counts twice.
    mapped: Counter[str] = Counter()
    for row in db.scalars(select(AttendanceProviderPerson)):
        if row.employee_id in scoped_employees:
            mapped[row.mapping_state] += 1
    value["mapping_completeness"] = {
        "verified": mapped["verified"],
        "unmapped": mapped["unmapped"],
        "conflict": mapped["conflict"],
    }
    value["schedule_completeness"] = {
        "scheduled": len(eligible_employees & membership_employee_ids),
        "unscheduled": len(eligible_employees - membership_employee_ids),
    }
    # Current cases include overnight staff; fallback cases must not claim "on site now".
    on_site_cases = [
        case for case in cases if case.scheduled_start_at <= naive_now < case.scheduled_end_at
    ]
    on_site_available = (
        _attendance_is_trustworthy(sync_health)
        and not _queued_case_ids(db, on_site_cases)
        and all(case.id in latest for case in on_site_cases)
    )
    on_site = (
        len(
            {
                case.employee_id
                for case in on_site_cases
                if _case_is_on_site(latest[case.id], adjustments.get(case.id), now=naive_now)
            }
        )
        if on_site_available
        else None
    )
    value["aggregate"] = {
        "active_employees": len(eligible_employees),
        "on_site": on_site,
    }
    return DashboardProjection(value)


def get_coverage_children(
    db: Session,
    *,
    scope: Any,
    operational_date: date,
    parent_kind: str,
    department: str | None = None,
    duty_unit: str | None = None,
    now: datetime | None = None,
) -> list[dict[str, Any]]:
    """Return child aggregates only, never names or employee identifiers."""
    _, naive_now, _ = _now(now)
    rows = list(
        attendance_roster_rows(
            db,
            select(AttendanceCase).where(
                AttendanceCase.operational_date == operational_date,
                AttendanceCase.cover_suppressed.is_(False),
            ),
        )
    )
    candidates = [case for case, _duty in rows]
    covers = _partial_covers(db, candidates)
    keys: dict[int, tuple[str | None, ...]] = {}
    depth = {"organization": 1, "department": 2, "duty_unit": 3}.get(parent_kind)
    if depth is None:
        raise ValueError("parent_kind must be organization, department, or duty_unit")
    child_kind = ("department", "duty_unit", "duty_post")[depth - 1]
    for case, duty in rows:
        base_path = cover_schedule.base_path_for(case, (duty.department, duty.unit, duty.post))
        path = cover_schedule.path_at(
            case, covers.get(case.employee_id, ()), naive_now, base_path=base_path
        )
        if not cover_schedule.path_in_scope(scope, case.employee_id, path):
            continue
        key = tuple(map(normalize_scope_value, path[:depth]))
        if (depth >= 2 and key[0] != department) or (depth == 3 and key[1] != duty_unit):
            continue
        keys[case.id] = key
    cases = [case for case in candidates if case.id in keys]
    live_by_date = {operational_date: _live_leaves(db, operational_date=operational_date)}
    health = _stream_health(db, now=naive_now)
    latest = workforce_read_service.latest_evaluations(db, (case.id for case in cases))
    adjustments = attendance_correction_service.active_corrections(db, (case.id for case in cases))
    buckets: dict[tuple[str | None, ...], list[AttendanceCase]] = defaultdict(list)
    for case in cases:
        buckets[keys[case.id]].append(case)
    result: list[dict[str, Any]] = []
    for key, bucket in buckets.items():
        metrics = _case_metrics(
            db,
            cases=bucket,
            sync_health=health,
            live_leave_by_date=live_by_date,
            latest=latest,
            adjustments=adjustments,
        )
        department_value = key[0]
        unit_value = key[1] if len(key) > 1 else None
        post_value = key[2] if len(key) > 2 else None
        result.append(
            {
                "kind": child_kind,
                "department": department_value,
                "duty_unit": unit_value,
                "duty_post": post_value,
                **metrics,
                "child_count": len(bucket),
            }
        )
    return sorted(
        result,
        key=lambda item: (
            (item["department"] or ""),
            (item["duty_unit"] or ""),
            (item["duty_post"] or ""),
        ),
    )


def get_workforce_analytics(
    db: Session, *, scope: Any, now: datetime | None = None
) -> DashboardProjection:
    """Build the heavier aggregate analytics projection without identity leakage."""
    aware_now, naive_now, operational_date = _now(now)
    health = _stream_health(db, now=aware_now)
    rows = list(
        attendance_roster_rows(
            db,
            select(AttendanceCase).where(
                AttendanceCase.operational_date == operational_date,
                AttendanceCase.cover_suppressed.is_(False),
            ),
        )
    )
    candidates = [case for case, _duty in rows]
    covers = _partial_covers(db, candidates)
    locations: dict[int, cover_schedule.DutyPath] = {}
    for case, duty in rows:
        base_path = cover_schedule.base_path_for(case, (duty.department, duty.unit, duty.post))
        path = cover_schedule.path_at(
            case, covers.get(case.employee_id, ()), naive_now, base_path=base_path
        )
        if cover_schedule.path_in_scope(scope, case.employee_id, path):
            locations[case.id] = path
    cases = [case for case, _duty in rows if case.id in locations]
    live_by_date = {operational_date: _live_leaves(db, operational_date=operational_date)}
    by_department: dict[str | None, list[AttendanceCase]] = defaultdict(list)
    by_shift: dict[str, list[AttendanceCase]] = defaultdict(list)
    for case in cases:
        by_department[locations[case.id][0]].append(case)
        by_shift[case.shift_code_snapshot].append(case)
    latest = workforce_read_service.latest_evaluations(db, (case.id for case in cases))
    adjustments = attendance_correction_service.active_corrections(db, (case.id for case in cases))
    coverage: list[dict[str, Any]] = []
    for department, bucket in sorted(by_department.items(), key=lambda item: item[0] or ""):
        coverage.append(
            {
                "kind": "department",
                "department": department,
                "duty_unit": None,
                "duty_post": None,
                **_case_metrics(
                    db,
                    cases=bucket,
                    sync_health=health,
                    live_leave_by_date=live_by_date,
                    latest=latest,
                    adjustments=adjustments,
                ),
                "child_count": len({locations[case.id][1] for case in bucket}),
            }
        )
    shift_roster = [
        {
            "shift_code": shift_code,
            **_case_metrics(
                db,
                cases=bucket,
                sync_health=health,
                live_leave_by_date=live_by_date,
                latest=latest,
                adjustments=adjustments,
            ),
        }
        for shift_code, bucket in sorted(by_shift.items())
    ]
    # The widget's denominator is active employees in scope; resigned or
    # terminated records must not inflate a bucket or the total.
    employees = [
        employee
        for employee in db.scalars(select(Employee))
        if _is_active_employee(employee.status) and _employee_in_scope(employee, scope)
    ]
    fold_value = _setting(
        db,
        "workforce.nationality_fold_min_count",
        None,
    )
    fold_minimum = (
        fold_value
        if isinstance(fold_value, int) and not isinstance(fold_value, bool) and fold_value > 0
        else None
    )
    distribution: list[dict[str, Any]] = []
    if fold_minimum is not None:
        nationalities = Counter(employee.nationality or "Not recorded" for employee in employees)
        folded = 0
        for nationality, count in sorted(nationalities.items()):
            if nationality == "Not recorded":
                distribution.append({"nationality": nationality, "count": count})
            elif count < fold_minimum:
                folded += count
            else:
                distribution.append({"nationality": nationality, "count": count})
        # An "Other" bucket below the threshold is exactly as re-identifying as
        # the row it replaced (with a floor of 2, "Other: 1" names one person),
        # so it is suppressed rather than published. Suppression is preferred
        # over absorbing a disclosable group, which would destroy valid data.
        if folded >= fold_minimum:
            distribution.append({"nationality": "Other", "count": folded})
        recorded = [
            row for row in distribution if row["nationality"] not in {"Other", "Not recorded"}
        ]
        other = [row for row in distribution if row["nationality"] == "Other"]
        missing = [row for row in distribution if row["nationality"] == "Not recorded"]
        distribution = recorded + other + missing
    events: list[dict[str, Any]] = []
    for event in db.scalars(
        select(DutyAssignmentEvent)
        .where(DutyAssignmentEvent.event_type != "baseline")
        .order_by(DutyAssignmentEvent.effective_at.desc())
        .limit(20)
    ):
        if _scope_allows(
            scope, department=event.to_department, duty_unit=event.to_unit, duty_post=event.to_post
        ):
            events.append(
                {
                    "id": event.id,
                    "event_type": event.event_type,
                    "to_department": event.to_department,
                    "to_unit": event.to_unit,
                    "to_post": event.to_post,
                    "effective_at": event.effective_at,
                }
            )
    return DashboardProjection(
        {
            "department_coverage": coverage,
            "shift_roster": shift_roster,
            "leave_today": _leave_composition(db, scope=scope, operational_date=operational_date),
            "leave_trend": [],
            "nationality_distribution": distribution,
            "duty_assignment_events": events,
        }
    )


__all__ = [
    "DashboardProjection",
    "get_coverage_children",
    "get_workforce_analytics",
    "get_workforce_snapshot",
    "on_site_employee_ids_at_duty_path",
]
