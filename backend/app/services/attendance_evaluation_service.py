"""Append-only attendance evaluation and reviewed-correction services.

The attendance tables store immutable source facts.  This module derives an
automatic revision from those facts and never mutates an earlier decision.
"""

from __future__ import annotations

import json
from collections.abc import Mapping
from datetime import UTC, datetime, timedelta
from hashlib import sha256
from typing import Any

from sqlalchemy import or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.api.errors import NotFoundError
from app.core import leave_lifecycle
from app.core.attendance_verdict import (
    AWAITING_SHIFT_END,
    NON_ATTENDANCE_SHIFT_CODES,
    PUNCH_ON_DAY_OFF,
    arrival_minutes,
    early_checkout_minutes,
    freshness_covers_end,
)
from app.db.models import Employee, Leave
from app.db.workforce_models import (
    AttendanceCase,
    AttendanceEvaluation,
    AttendanceEvaluationLeaveSource,
    AttendanceEvaluationPunchSource,
    AttendanceProviderPerson,
    AttendancePunch,
    AttendancePunchAssignment,
    AttendancePunchProfile,
    AttendanceSyncState,
    DutyAssignmentEvent,
    WorkAttendancePolicy,
    WorkCrew,
    WorkCrewMembership,
    WorkShiftDefinition,
    WorkShiftOccurrence,
)
from app.schemas.employee import WORKING_STATUSES
from app.services import attendance_policy, attendance_profile_service
from app.services.office_holidays import HOLIDAY_REASON, is_office_holiday
from app.services.workforce_leave import LEAVE_KIND_BY_REASON, resolve_excusing_leave

# v8 recognises actual attendance during every kind of excusing leave.
ALGORITHM_VERSION = "workforce-attendance-v8"
_WORKING_EMPLOYEE_STATUSES = frozenset(s.lower() for s in WORKING_STATUSES)


def _as_utc(value: datetime) -> datetime:
    """Return an aware UTC instant, accepting DB-native naive UTC values."""
    if value.tzinfo is None:
        return value.replace(tzinfo=UTC)
    return value.astimezone(UTC)


def _as_db_utc(value: datetime) -> datetime:
    """Normalize an instant at the persistence boundary to naive UTC."""
    return _as_utc(value).replace(tzinfo=None)


def _datetime_token(value: datetime | None) -> str | None:
    return _as_utc(value).isoformat().replace("+00:00", "Z") if value is not None else None


def _mapping_state(
    db: Session, employee_id: str
) -> tuple[AttendanceProviderPerson | None, str, tuple[tuple[int, str], ...]]:
    """Return the only usable provider mapping and a stable uncertainty reason."""
    rows = db.scalars(
        select(AttendanceProviderPerson)
        .where(
            AttendanceProviderPerson.employee_id == employee_id,
            AttendanceProviderPerson.active.is_(True),
        )
        .order_by(AttendanceProviderPerson.id)
    ).all()
    identity = tuple((row.id, row.mapping_state) for row in rows)
    verified = [row for row in rows if row.mapping_state == "verified"]
    if len(verified) == 1:
        return verified[0], "", identity
    if len(verified) > 1 or any(row.mapping_state == "conflict" for row in rows):
        return None, "IDENTITY_CONFLICT", identity
    return None, "IDENTITY_UNVERIFIED", identity


def _fresh_through(db: Session, provider: str | None) -> datetime | None:
    if provider is None:
        return None
    state = db.get(AttendanceSyncState, (provider, "punches"))
    return state.fresh_through if state is not None else None


def _matching_punches(
    db: Session,
    *,
    case: AttendanceCase,
    provider_person_id: int | None,
    policy: WorkAttendancePolicy | None,
    profile: AttendancePunchProfile | None,
) -> list[AttendancePunch]:
    """Get canonical evidence in the evidence window without stealing assigned punches."""
    if provider_person_id is None or policy is None:
        return []
    start, end = attendance_profile_service.evidence_window(
        db, case=case, policy=policy, profile=profile
    )
    window_start = _as_db_utc(_as_utc(start))
    window_end = _as_db_utc(_as_utc(end))
    punches = db.scalars(
        select(AttendancePunch)
        .outerjoin(
            AttendancePunchAssignment, AttendancePunchAssignment.punch_id == AttendancePunch.id
        )
        .where(
            AttendancePunch.provider_person_id == provider_person_id,
            AttendancePunch.occurred_at >= window_start,
            AttendancePunch.occurred_at <= window_end,
            or_(
                AttendancePunchAssignment.punch_id.is_(None),
                AttendancePunchAssignment.attendance_case_id == case.id,
            ),
        )
        .order_by(
            AttendancePunch.occurred_at, AttendancePunch.external_event_id, AttendancePunch.id
        )
    ).all()
    return list(punches)


def _decision_fingerprint(
    *,
    case: AttendanceCase,
    policy: WorkAttendancePolicy | None,
    mapping_identity: tuple[tuple[int, str], ...],
    mapping: AttendanceProviderPerson | None,
    leave_reason: str | None,
    leave_ids: tuple[int, ...],
    punches: list[AttendancePunch],
    result: Mapping[str, Any],
    algorithm_version: str,
) -> str:
    """Hash only inputs that can alter the effective decision or its evidence."""
    # Fresh-through itself is descriptive metadata.  Its relevant boundary
    # crossings are already reflected in the derived decision fields below;
    # hashing the raw high-water mark would create weightless revisions.
    fingerprint_result = {
        key: value for key, value in result.items() if key != "sync_fresh_through"
    }
    payload = {
        "algorithm_version": algorithm_version,
        "case": {
            "id": case.id,
            "employee_id": case.employee_id,
            "status": case.employee_status_snapshot.lower(),
            "scheduled_start_at": _datetime_token(case.scheduled_start_at),
            "scheduled_end_at": _datetime_token(case.scheduled_end_at),
            "operational_date": case.operational_date.isoformat(),
            "shift_occurrence_id": case.shift_occurrence_id,
            "shift_override_id": case.shift_override_id,
        },
        "policy": (
            None
            if policy is None
            else {
                "id": policy.id,
                "grace_minutes": policy.grace_minutes,
                "early_exit_grace_minutes": policy.early_exit_grace_minutes,
                "match_before_minutes": policy.match_before_minutes,
                "match_after_minutes": policy.match_after_minutes,
                "require_checkout": policy.require_checkout,
            }
        ),
        "mapping_identity": mapping_identity,
        "provider_person_id": mapping.id if mapping is not None else None,
        "leave": {"reason": leave_reason, "ids": leave_ids},
        "punches": [
            {
                "id": punch.id,
                "occurred_at": _datetime_token(punch.occurred_at),
                "direction": punch.direction,
                "hash": punch.normalized_payload_hash,
            }
            for punch in punches
        ],
        "result": fingerprint_result,
    }
    canonical = json.dumps(payload, separators=(",", ":"), sort_keys=True, default=str)
    return sha256(canonical.encode("utf-8")).hexdigest()


def _derive_result(
    db: Session,
    *,
    case: AttendanceCase,
    policy: WorkAttendancePolicy | None,
    mapping: AttendanceProviderPerson | None,
    mapping_reason: str,
    fresh_through: datetime | None,
    evaluated_at: datetime,
    leave_reason: str | None,
    punches: list[AttendancePunch],
    profile: AttendancePunchProfile | None = None,
) -> dict[str, Any]:
    """Apply precedence first, then use timing only when source completeness permits it."""
    scheduled_start = _as_utc(case.scheduled_start_at)
    scheduled_end = _as_utc(case.scheduled_end_at)
    fresh = _as_utc(fresh_through) if fresh_through is not None else None
    sync_value = _as_db_utc(fresh) if fresh is not None else None

    first_in = latest_in = last_out = last_directional = None
    for punch in punches:
        if punch.direction == "in":
            if first_in is None:
                first_in = punch
            latest_in = last_directional = punch
        elif punch.direction == "out":
            last_out = last_directional = punch
    # An earlier Out before a later In does not close the duty. An Out without
    # any In is still a real departure, but cannot establish an arrival or span.
    final_out = (
        last_out
        if last_out is not None
        and (latest_in is None or _as_utc(last_out.occurred_at) >= _as_utc(latest_in.occurred_at))
        else None
    )

    result: dict[str, Any] = {
        "provider_person_id": mapping.id if mapping is not None else None,
        "first_in_at": _as_db_utc(first_in.occurred_at) if first_in is not None else None,
        "latest_in_at": _as_db_utc(latest_in.occurred_at) if latest_in is not None else None,
        "final_out_at": _as_db_utc(final_out.occurred_at) if final_out is not None else None,
        "last_directional_punch_at": (
            _as_db_utc(last_directional.occurred_at) if last_directional is not None else None
        ),
        "last_direction": last_directional.direction if last_directional is not None else None,
        "late_minutes": None,
        "early_exit_minutes": None,
        "missing_checkout": False,
        "sync_fresh_through": sync_value,
        "policy_id": policy.id if policy is not None else None,
    }

    # A live excuse wins before identity, policy, timing, and punch-sequence
    # evaluation.  Punches remain linked as immutable context for the revision.
    if leave_reason is not None:
        result.update(presence_state="excused_leave", reason_code=leave_reason)
        return result
    # Keep the case as a punch allocation window even on an office closure.
    # Explicit duty overrides, actual work and leave retain their own evidence.
    if (
        not punches
        and case.shift_occurrence_id is not None
        and is_office_holiday(
            db, case.operational_date, case.shift_code_snapshot, case.crew_code_snapshot
        )
    ):
        result.update(presence_state="off", reason_code=HOLIDAY_REASON)
        return result
    if case.employee_status_snapshot.lower() not in _WORKING_EMPLOYEE_STATUSES:
        result.update(presence_state="unknown", reason_code="EMPLOYMENT_STATUS_UNKNOWN")
        return result
    if policy is None:
        result.update(presence_state="unknown", reason_code="POLICY_MISSING")
        return result
    if mapping is None:
        result.update(presence_state="unknown", reason_code=mapping_reason)
        return result
    if final_out is not None:
        result["early_exit_minutes"] = early_checkout_minutes(
            scheduled_end, final_out.occurred_at, policy.early_exit_grace_minutes
        )
        if latest_in is None:
            result.update(presence_state="unknown", reason_code="PUNCH_SEQUENCE_INVALID")
            return result

    checkout_boundary = scheduled_end + timedelta(minutes=policy.match_after_minutes)
    fresh_for_checkout = fresh is not None and fresh >= checkout_boundary
    # Missing checkout waits for the entire match window. A no-show does not.
    settled = evaluated_at >= checkout_boundary

    if not punches:
        if evaluated_at < scheduled_end:
            result.update(presence_state="scheduled", reason_code=AWAITING_SHIFT_END)
        elif not freshness_covers_end(scheduled_end, fresh):
            result.update(presence_state="unknown", reason_code="SYNC_STALE")
        else:
            result.update(presence_state="absent", reason_code="NO_IN_AFTER_THRESHOLD")
        return result

    if last_directional is None:
        # This site's terminals report punch_state 255 for every event, so order
        # is the only evidence of direction: inside a closed window the earliest
        # punch is the arrival and the latest is the departure. The inference is
        # deliberately withheld until the window closes - mid-duty it would turn
        # an ordinary arrival into a departure the moment nobody punched again.
        first, last = punches[0], punches[-1]
        result["first_in_at"] = _as_db_utc(first.occurred_at)
        result["latest_in_at"] = _as_db_utc(first.occurred_at)
        if not settled:
            result.update(presence_state="on_duty", reason_code="PUNCH_RECORDED_DIRECTIONLESS")
            return result
        if not fresh_for_checkout:
            result.update(presence_state="unknown", reason_code="SYNC_STALE")
            return result
        if last is first and (
            attendance_profile_service.infer_direction(
                case=case, punch_at=_as_utc(first.occurred_at), profile=profile
            )
            == "out"
        ):
            # The lone punch sits where this person habitually leaves, so what
            # went unrecorded is the arrival. Timing it as one would invent hours
            # of lateness out of a missing punch.
            result["first_in_at"] = None
            result["latest_in_at"] = None
            result["final_out_at"] = _as_db_utc(first.occurred_at)
            result["early_exit_minutes"] = early_checkout_minutes(
                scheduled_end, first.occurred_at, policy.early_exit_grace_minutes
            )
            result.update(presence_state="completed", reason_code="PUNCH_OUT_ONLY_INFERRED")
            return result
        result["late_minutes"] = max(
            0, arrival_minutes(scheduled_start, first.occurred_at) - policy.grace_minutes
        )
        if last is not first:
            result["final_out_at"] = _as_db_utc(last.occurred_at)
            result["early_exit_minutes"] = early_checkout_minutes(
                scheduled_end, last.occurred_at, policy.early_exit_grace_minutes
            )
        elif policy.require_checkout:
            result["missing_checkout"] = True
        result.update(presence_state="completed", reason_code="PUNCH_ORDER_INFERRED")
        return result

    assert first_in is not None
    result["late_minutes"] = max(
        0, arrival_minutes(scheduled_start, first_in.occurred_at) - policy.grace_minutes
    )

    if final_out is not None:
        if settled and not fresh_for_checkout:
            result.update(presence_state="unknown", reason_code="SYNC_STALE")
            return result
        result.update(presence_state="completed", reason_code="PUNCH_OUT_RECORDED")
        return result

    if not settled:
        result.update(presence_state="on_duty", reason_code="PUNCH_IN_ACTIVE")
        return result
    if not fresh_for_checkout:
        result.update(presence_state="unknown", reason_code="SYNC_STALE")
        return result

    if policy.require_checkout:
        result["missing_checkout"] = True
    result.update(presence_state="completed", reason_code="SHIFT_ENDED")
    return result


def _primary_leave_id(
    db: Session, *, source_leave_ids: tuple[int, ...], reason_code: str | None
) -> int | None:
    """Pick the source whose lifecycle class supplied the winning leave reason."""
    if not source_leave_ids or reason_code is None:
        return None
    winning_kind = LEAVE_KIND_BY_REASON.get(reason_code)
    leaves = db.scalars(
        select(Leave).where(Leave.id.in_(source_leave_ids)).order_by(Leave.id)
    ).all()
    for leave in leaves:
        kind = leave_lifecycle.excusing_kind(
            leave.leave_type, leave.status, deleted=leave.deleted_at is not None
        )
        if kind is not None and kind == winning_kind:
            return leave.id
    return source_leave_ids[0]


def evaluate_case(
    db: Session,
    case_id: int,
    *,
    evaluated_at: datetime,
    evaluation_start_at: datetime | None = None,
    algorithm_version: str = ALGORITHM_VERSION,
) -> AttendanceEvaluation | None:
    """Append a revision only when the canonical decision fingerprint changes.

    The function intentionally does not commit.  Callers can therefore persist
    their source mutation, queue row, decision, and evidence in one transaction.
    """
    case = db.scalar(select(AttendanceCase).where(AttendanceCase.id == case_id).with_for_update())
    if case is None:
        raise NotFoundError(
            "ATTENDANCE_CASE_NOT_FOUND", "Attendance case was not found.", case_id=case_id
        )
    if evaluation_start_at is not None and _as_utc(case.scheduled_start_at) < _as_utc(
        evaluation_start_at
    ):
        return None

    policy = attendance_policy.policy_for_case(db, case)
    mapping, mapping_reason, mapping_identity = _mapping_state(db, case.employee_id)
    fresh = _fresh_through(db, mapping.provider if mapping is not None else None)
    leave = resolve_excusing_leave(
        db,
        employee_id=case.employee_id,
        starts_at=_as_utc(case.scheduled_start_at),
        ends_at=_as_utc(case.scheduled_end_at),
    )
    leave_reason = leave.reason_code if leave is not None else None
    leave_ids = leave.source_leave_ids if leave is not None else ()
    primary_leave_id = _primary_leave_id(db, source_leave_ids=leave_ids, reason_code=leave_reason)
    profile = attendance_profile_service.profile_for(
        db, employee_id=case.employee_id, shift_code=case.shift_code_snapshot
    )
    punches = _matching_punches(
        db,
        case=case,
        provider_person_id=mapping.id if mapping is not None else None,
        policy=policy,
        profile=profile,
    )
    # Use the ordinary matching, direction and checkout rules. An Out alone
    # cannot establish that somebody clocked in during leave.
    leave_with_punches = leave_reason is not None and bool(punches)
    result = _derive_result(
        db,
        case=case,
        policy=policy,
        mapping=mapping,
        mapping_reason=mapping_reason,
        fresh_through=fresh,
        evaluated_at=_as_utc(evaluated_at),
        leave_reason=None if leave_with_punches else leave_reason,
        punches=punches,
        profile=profile,
    )
    if leave_with_punches:
        # No timekeeping penalties on a day the employee wasn't required to work.
        result.update(late_minutes=None, early_exit_minutes=0, missing_checkout=False)
        # A single directionless scan near departure is not proof of an In,
        # even while the normal evaluator is waiting for the window to close.
        if (
            len(punches) == 1
            and punches[0].direction == "unknown"
            and result["first_in_at"] is not None
            and attendance_profile_service.infer_direction(
                case=case, punch_at=punches[0].occurred_at, profile=profile
            )
            == "out"
        ):
            result.update(first_in_at=None, latest_in_at=None)
        if result["first_in_at"] is None:
            result.update(presence_state="excused_leave", reason_code=leave_reason)
        else:
            finished = result["final_out_at"] is not None or _as_utc(evaluated_at) >= _as_utc(
                case.scheduled_end_at
            )
            result.update(
                presence_state="completed" if finished else "on_duty", reason_code=PUNCH_ON_DAY_OFF
            )
    fingerprint = _decision_fingerprint(
        case=case,
        policy=policy,
        mapping_identity=mapping_identity,
        mapping=mapping,
        leave_reason=leave_reason,
        leave_ids=leave_ids,
        punches=punches,
        result=result,
        algorithm_version=algorithm_version,
    )
    # Only the latest decision is effective. Leave → absent → leave must append
    # a new revision even if its evidence exactly matches the first decision.
    latest_query = (
        select(AttendanceEvaluation)
        .where(AttendanceEvaluation.attendance_case_id == case.id)
        .order_by(AttendanceEvaluation.revision.desc())
        .limit(1)
    )

    def append_revision(revision: int) -> AttendanceEvaluation:
        evaluation = AttendanceEvaluation(
            attendance_case_id=case.id,
            revision=revision,
            algorithm_version=algorithm_version,
            # The database requires unique fingerprints per case. Keep the
            # digest readable alongside legacy unsuffixed digests.
            input_fingerprint=f"{fingerprint}:{revision}",
            evaluated_at=_as_db_utc(evaluated_at),
            **result,
        )
        with db.begin_nested():
            db.add(evaluation)
            db.flush()
            db.add_all(
                AttendanceEvaluationPunchSource(
                    evaluation_id=evaluation.id,
                    punch_id=punch.id,
                    ordinal=ordinal,
                )
                for ordinal, punch in enumerate(punches, start=1)
            )
            db.add_all(
                AttendanceEvaluationLeaveSource(
                    evaluation_id=evaluation.id,
                    leave_id=leave_id,
                    is_primary=leave_id == primary_leave_id,
                )
                for leave_id in leave_ids
            )
            db.flush()
        return evaluation

    latest = db.scalar(latest_query)
    for attempt in range(2):
        if latest is not None and latest.input_fingerprint.partition(":")[0] == fingerprint:
            return latest
        revision = latest.revision + 1 if latest is not None else 1
        try:
            return append_revision(revision)
        except IntegrityError:
            latest = db.scalar(latest_query)
            if latest is None or latest.revision < revision:
                raise
            if attempt:
                if latest.input_fingerprint.partition(":")[0] == fingerprint:
                    return latest
                raise
    raise AssertionError("unreachable")


def materialize_scheduled_cases(
    db: Session,
    *,
    employee_id: str,
    horizon: datetime,
    evaluation_start_at: datetime | None = None,
) -> list[AttendanceCase]:
    """Create this employee's cases for every occurrence starting up to ``horizon``.

    The horizon reaches past ``now`` on purpose: a register that only holds
    started shifts cannot show the rest of the day, so a site running three
    rotations would see one of them at a time. A case created before its shift
    begins carries no absence verdict until its scheduled end, so materializing
    early informs the roster without judging it.
    """
    employee = db.get(Employee, employee_id)
    if employee is None or employee.status.lower() not in _WORKING_EMPLOYEE_STATUSES:
        return []
    horizon_db = _as_db_utc(horizon)
    cutoff = _as_db_utc(evaluation_start_at) if evaluation_start_at is not None else None
    occurrence_query = select(WorkShiftOccurrence).where(
        WorkShiftOccurrence.starts_at <= horizon_db
    )
    if cutoff is not None:
        occurrence_query = occurrence_query.where(WorkShiftOccurrence.starts_at >= cutoff)
    occurrences = db.scalars(
        occurrence_query.order_by(WorkShiftOccurrence.starts_at, WorkShiftOccurrence.id)
    ).all()
    if not occurrences:
        return []

    first_start = occurrences[0].starts_at
    last_start = occurrences[-1].starts_at
    existing_keys: set[tuple[str, datetime]] = set(
        db.execute(
            select(AttendanceCase.employee_id, AttendanceCase.scheduled_start_at).where(
                AttendanceCase.employee_id == employee_id,
                AttendanceCase.scheduled_start_at >= first_start,
                AttendanceCase.scheduled_start_at <= last_start,
            )
        )
        .tuples()
        .all()
    )
    memberships_by_crew: dict[int, list[WorkCrewMembership]] = {}
    for membership in db.scalars(
        select(WorkCrewMembership).where(
            WorkCrewMembership.employee_id == employee_id,
            WorkCrewMembership.effective_from <= last_start,
            or_(
                WorkCrewMembership.effective_to.is_(None),
                WorkCrewMembership.effective_to > first_start,
            ),
        )
    ):
        memberships_by_crew.setdefault(membership.crew_id, []).append(membership)

    crew_ids = {occurrence.crew_id for occurrence in occurrences}
    crews = {
        crew.id: crew for crew in db.scalars(select(WorkCrew).where(WorkCrew.id.in_(crew_ids)))
    }
    shift_ids = {occurrence.shift_definition_id for occurrence in occurrences}
    shifts = {
        shift.id: shift
        for shift in db.scalars(
            select(WorkShiftDefinition).where(WorkShiftDefinition.id.in_(shift_ids))
        )
    }
    duty_events = db.scalars(
        select(DutyAssignmentEvent)
        .where(
            DutyAssignmentEvent.employee_id == employee_id,
            DutyAssignmentEvent.effective_at <= last_start,
        )
        .order_by(DutyAssignmentEvent.effective_at, DutyAssignmentEvent.id)
    ).all()
    duty_event_index = 0
    duty_event = None
    created: list[AttendanceCase] = []
    for occurrence in occurrences:
        case_key = (employee_id, occurrence.starts_at)
        if case_key in existing_keys:
            continue
        memberships = memberships_by_crew.get(occurrence.crew_id, ())
        if not any(
            membership.effective_from <= occurrence.starts_at
            and (membership.effective_to is None or membership.effective_to > occurrence.starts_at)
            for membership in memberships
        ):
            continue
        crew = crews.get(occurrence.crew_id)
        shift = shifts.get(occurrence.shift_definition_id)
        if shift is not None and shift.code in NON_ATTENDANCE_SHIFT_CODES:
            continue
        while (
            duty_event_index < len(duty_events)
            and duty_events[duty_event_index].effective_at <= occurrence.starts_at
        ):
            duty_event = duty_events[duty_event_index]
            duty_event_index += 1
        # A legacy direct edit may not have a journal entry. At creation only, the
        # last directory save proves its placement was already in effect by this
        # shift. Never date the move itself or re-evaluate a captured assignment
        # from a later employee edit.
        assignment = duty_event
        if (
            assignment is not None
            and assignment.effective_at < employee.updated_at <= occurrence.starts_at
            and assignment.created_at < employee.updated_at
            and (assignment.to_department, assignment.to_unit, assignment.to_post)
            != (employee.department, employee.duty_unit, employee.duty_post)
        ):
            assignment = None
        case = AttendanceCase(
            employee_id=employee_id,
            shift_occurrence_id=occurrence.id,
            duty_assignment_event_id=assignment.id if assignment is not None else None,
            employee_status_snapshot=employee.status,
            crew_code_snapshot=crew.code if crew is not None else None,
            crew_name_snapshot=(crew.name_en or crew.name_ar) if crew is not None else None,
            shift_code_snapshot=shift.code if shift is not None else "unknown",
            department_snapshot=(
                assignment.to_department if assignment is not None else employee.department
            ),
            duty_unit_snapshot=(
                assignment.to_unit if assignment is not None else employee.duty_unit
            ),
            duty_post_snapshot=(
                assignment.to_post if assignment is not None else employee.duty_post
            ),
            scheduled_start_at=occurrence.starts_at,
            scheduled_end_at=occurrence.ends_at,
            operational_date=occurrence.operational_date,
            organization_snapshot_state="reconstructed" if assignment is not None else "captured",
        )
        db.add(case)
        existing_keys.add(case_key)
        created.append(case)
    if created:
        db.flush()
    return created


# Allocation is implemented beside raw punch persistence.  Re-exporting here
# preserves the domain-facing evaluator contract and keeps callers decoupled
# from provider/import plumbing.
from app.services.attendance_punch_service import resolve_assignment  # noqa: E402

__all__ = [
    "ALGORITHM_VERSION",
    "evaluate_case",
    "materialize_scheduled_cases",
    "resolve_assignment",
]
