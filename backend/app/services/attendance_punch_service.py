"""Deterministic allocation of immutable attendance punches to current cases."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.db.workforce_models import (
    AttendanceCase,
    AttendanceProviderPerson,
    AttendancePunch,
    AttendancePunchAssignment,
    WorkAttendancePolicy,
    WorkShiftOverride,
)
from app.services import attendance_profile_service
from app.services.attendance_policy import policy_for_case

ALLOCATION_ALGORITHM_VERSION = "attendance-punch-allocation-v1"


def _aware_utc(value: datetime) -> datetime:
    """Interpret repository-persisted naive datetimes as UTC at the service boundary."""

    if value.tzinfo is None:
        return value.replace(tzinfo=UTC)
    return value.astimezone(UTC)


def _naive_utc(value: datetime) -> datetime:
    return _aware_utc(value).replace(tzinfo=None)


def match_margins(db: Session) -> tuple[timedelta, timedelta]:
    before, after = db.execute(
        select(
            func.max(WorkAttendancePolicy.match_before_minutes),
            func.max(WorkAttendancePolicy.match_after_minutes),
        ).where(WorkAttendancePolicy.approved_at.is_not(None))
    ).one()
    minimum = attendance_profile_service.MAX_WIDEN_MINUTES
    return timedelta(minutes=max(before or 0, minimum)), timedelta(minutes=max(after or 0, minimum))


def _eligible_case_candidates(
    db: Session, *, punch: AttendancePunch, employee_id: str
) -> list[AttendanceCase]:
    """Find active cases whose effective evidence window contains the punch."""

    occurred = _naive_utc(punch.occurred_at)
    before, after = match_margins(db)
    sources = db.execute(
        select(AttendanceCase, WorkShiftOverride.shift_definition_id)
        .outerjoin(WorkShiftOverride, AttendanceCase.shift_override_id == WorkShiftOverride.id)
        .where(
            AttendanceCase.employee_id == employee_id,
            AttendanceCase.cover_suppressed.is_(False),
            AttendanceCase.scheduled_start_at <= occurred + before,
            AttendanceCase.scheduled_end_at >= occurred - after,
        )
    ).all()
    cover_nearby = any(case.duty_cover_id is not None for case, _ in sources)
    if punch.direction == "unknown" and not cover_nearby:
        return []
    candidates: list[AttendanceCase] = []
    for case, override_shift_definition_id in sources:
        policy = policy_for_case(
            db,
            case,
            override_shift_definition_id=override_shift_definition_id,
        )
        if policy is None:
            continue
        if cover_nearby:
            profile = attendance_profile_service.profile_for(
                db, employee_id=employee_id, shift_code=case.shift_code_snapshot
            )
            start, end = attendance_profile_service.evidence_window(
                db, case=case, policy=policy, profile=profile
            )
        else:
            start = case.scheduled_start_at - timedelta(minutes=policy.match_before_minutes)
            end = case.scheduled_end_at + timedelta(minutes=policy.match_after_minutes)
        if _naive_utc(start) <= occurred <= _naive_utc(end):
            candidates.append(case)
    return candidates


def select_punch_case(db: Session, *, punch: AttendancePunch) -> AttendanceCase | None:
    """Select one case by the published deterministic directional tie-break rules."""

    person = db.get(AttendanceProviderPerson, punch.provider_person_id)
    if (
        person is None
        or not person.active
        or person.mapping_state != "verified"
        or person.employee_id is None
        or punch.direction not in {"in", "out", "unknown"}
    ):
        return None

    candidates = _eligible_case_candidates(db, punch=punch, employee_id=person.employee_id)
    if not candidates:
        return None

    occurred_at = _aware_utc(punch.occurred_at)
    if punch.direction == "unknown":
        if not any(case.duty_cover_id is not None for case in candidates):
            return None
        # Do not infer direction here. Allocate one owner when a replacement
        # and a neighboring duty can both see the same directionless event.
        return min(
            candidates,
            key=lambda case: (
                not (
                    _aware_utc(case.scheduled_start_at)
                    <= occurred_at
                    < _aware_utc(case.scheduled_end_at)
                ),
                min(
                    abs(occurred_at - _aware_utc(case.scheduled_start_at)),
                    abs(occurred_at - _aware_utc(case.scheduled_end_at)),
                ),
                _aware_utc(case.scheduled_start_at),
                case.id,
            ),
        )
    if punch.direction == "in":
        return min(
            candidates,
            key=lambda case: (
                abs(occurred_at - _aware_utc(case.scheduled_start_at)),
                _aware_utc(case.scheduled_start_at),
                case.id,
            ),
        )
    return min(
        candidates,
        key=lambda case: (
            abs(occurred_at - _aware_utc(case.scheduled_end_at)),
            _aware_utc(case.scheduled_start_at),
            case.id,
        ),
    )


def resolve_punch_assignment(
    db: Session, *, punch_id: int, now: datetime
) -> AttendancePunchAssignment | None:
    """Atomically create or move the punch's one current assignment.

    The caller remains responsible for reevaluating a moved assignment's old and new cases in the
    same transaction.  This function never commits.
    """

    punch = db.get(AttendancePunch, punch_id)
    if punch is None:
        return None
    assignment = db.scalar(
        select(AttendancePunchAssignment)
        .where(AttendancePunchAssignment.punch_id == punch.id)
        .with_for_update()
    )
    selected_case = select_punch_case(db, punch=punch)
    return store_punch_assignment(
        db, punch_id=punch.id, case=selected_case, now=now, current=assignment
    )


def store_punch_assignment(
    db: Session,
    *,
    punch_id: int,
    case: AttendanceCase | None,
    now: datetime,
    current: AttendancePunchAssignment | None,
) -> AttendancePunchAssignment | None:
    """Persist the caller's allocation without another pass over the roster."""
    if case is None:
        if current is not None:
            db.delete(current)
            db.flush()
        return None

    persisted_now = _naive_utc(now)
    if current is None:
        current = AttendancePunchAssignment(
            punch_id=punch_id,
            attendance_case_id=case.id,
            algorithm_version=ALLOCATION_ALGORITHM_VERSION,
            assigned_at=persisted_now,
            updated_at=persisted_now,
        )
        db.add(current)
    elif current.attendance_case_id != case.id:
        current.attendance_case_id = case.id
        current.algorithm_version = ALLOCATION_ALGORITHM_VERSION
        current.updated_at = persisted_now
    db.flush()
    return current


def resolve_assignment(
    db: Session, *, punch_id: int, now: datetime
) -> AttendancePunchAssignment | None:
    """Allocate a punch then reevaluate every case whose current ownership changed.

    ``AttendancePunchAssignment`` is the one-current-choice record.  Evaluation evidence is
    append-only, so a reassignment must reevaluate both its prior and selected cases before the
    caller can commit.  The import is deliberately lazy to keep allocation independent of the
    evaluator's implementation module.
    """

    previous = db.scalar(
        select(AttendancePunchAssignment)
        .where(AttendancePunchAssignment.punch_id == punch_id)
        .with_for_update()
    )
    previous_case_id = previous.attendance_case_id if previous is not None else None
    assignment = resolve_punch_assignment(db, punch_id=punch_id, now=now)

    from app.services.attendance_evaluation_service import evaluate_case

    if assignment is None:
        if previous_case_id is not None:
            evaluate_case(db, previous_case_id, evaluated_at=now)
        return None

    case_ids = {assignment.attendance_case_id}
    if previous_case_id is not None and previous_case_id != assignment.attendance_case_id:
        case_ids.add(previous_case_id)
    for case_id in sorted(case_ids):
        evaluate_case(db, case_id, evaluated_at=now)
    return assignment
