"""Append-only attendance evaluation and reviewed-correction services.

The attendance tables store immutable source facts.  This module derives an
automatic revision from those facts and never mutates an earlier decision.
"""

from __future__ import annotations

import json
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from hashlib import sha256
from itertools import chain
from typing import Any

from sqlalchemy import func, or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, aliased

from app.api.errors import ConflictError, NotFoundError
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
    AttendanceAdjustment,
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
    DutyCover,
    DutyCoverEvent,
    WorkAttendancePolicy,
    WorkCrew,
    WorkCrewMembership,
    WorkShiftDefinition,
    WorkShiftOccurrence,
    WorkShiftOverride,
)
from app.schemas.employee import WORKING_STATUSES
from app.services import (
    attendance_policy,
    attendance_profile_service,
    training_absence,
    workforce_cover_schedule,
    workforce_schedule_service,
)
from app.services.friday_attendance import cancelled_friday_overrides
from app.services.office_holidays import HOLIDAY_REASON, closure_applies, is_office_holiday
from app.services.workforce_access_service import organization_scope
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
    cover_revision: int | None,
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
        **({"cover_revision": cover_revision} if cover_revision is not None else {}),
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
    # Other explicit duty overrides, actual work and leave retain their own evidence.
    if (
        not punches
        and closure_applies(case.shift_occurrence_id, case.shift_code_snapshot)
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


@dataclass(frozen=True, slots=True)
class _CaseDecision:
    policy: WorkAttendancePolicy | None
    mapping: AttendanceProviderPerson | None
    mapping_identity: tuple[tuple[int, str], ...]
    leave_reason: str | None
    leave_ids: tuple[int, ...]
    punches: list[AttendancePunch]
    result: dict[str, Any]


def _decide_case(db: Session, case: AttendanceCase, *, evaluated_at: datetime) -> _CaseDecision:
    """Resolve the live evidence without writing an attendance revision."""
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
    return _CaseDecision(
        policy, mapping, mapping_identity, leave_reason, leave_ids, punches, result
    )


def evaluate_case(
    db: Session,
    case_id: int,
    *,
    evaluated_at: datetime,
    evaluation_start_at: datetime | None = None,
    algorithm_version: str = ALGORITHM_VERSION,
) -> AttendanceEvaluation | None:
    """Append a revision only when the canonical decision fingerprint changes.

    The function intentionally does not commit. Callers can therefore persist
    their source mutation, queue row, decision, and evidence in one transaction.
    A missed course day follows the verdict: absent there is an absence on the file.
    """
    evaluation = _evaluate_case(
        db,
        case_id,
        evaluated_at=evaluated_at,
        evaluation_start_at=evaluation_start_at,
        algorithm_version=algorithm_version,
    )
    if evaluation is not None:
        training_absence.settle_case(db, case_id)
    return evaluation


def _evaluate_case(
    db: Session,
    case_id: int,
    *,
    evaluated_at: datetime,
    evaluation_start_at: datetime | None,
    algorithm_version: str,
) -> AttendanceEvaluation | None:
    case = db.scalar(select(AttendanceCase).where(AttendanceCase.id == case_id).with_for_update())
    if case is None:
        raise NotFoundError(
            "ATTENDANCE_CASE_NOT_FOUND", "Attendance case was not found.", case_id=case_id
        )
    if case.cover_suppressed:
        return None
    if evaluation_start_at is not None and _as_utc(case.scheduled_start_at) < _as_utc(
        evaluation_start_at
    ):
        return None

    decision = _decide_case(db, case, evaluated_at=evaluated_at)
    cover_revision = (
        db.scalar(
            select(func.max(DutyCoverEvent.id)).where(DutyCoverEvent.cover_id == case.duty_cover_id)
        )
        if case.duty_cover_id is not None
        else None
    )
    fingerprint = _decision_fingerprint(
        case=case,
        policy=decision.policy,
        mapping_identity=decision.mapping_identity,
        mapping=decision.mapping,
        leave_reason=decision.leave_reason,
        leave_ids=decision.leave_ids,
        punches=decision.punches,
        cover_revision=cover_revision,
        result=decision.result,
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

    primary_leave_id = _primary_leave_id(
        db, source_leave_ids=decision.leave_ids, reason_code=decision.leave_reason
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
            **decision.result,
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
                for ordinal, punch in enumerate(decision.punches, start=1)
            )
            db.add_all(
                AttendanceEvaluationLeaveSource(
                    evaluation_id=evaluation.id,
                    leave_id=leave_id,
                    is_primary=leave_id == primary_leave_id,
                )
                for leave_id in decision.leave_ids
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


def _receiving_cases(
    db: Session, *, cover: DutyCover, earliest: datetime | None, horizon: datetime
) -> list[tuple[datetime, datetime, WorkShiftOccurrence | None]]:
    if cover.crew_id is None:
        return (
            [(cover.starts_at, cover.ends_at, None)]
            if cover.starts_at <= horizon and (earliest is None or cover.starts_at >= earliest)
            else []
        )
    occurrences = db.scalars(
        select(WorkShiftOccurrence)
        .where(
            WorkShiftOccurrence.crew_id == cover.crew_id,
            WorkShiftOccurrence.starts_at <= horizon,
            WorkShiftOccurrence.starts_at < min(cover.requested_end_at, cover.ends_at),
            WorkShiftOccurrence.ends_at > cover.starts_at,
        )
        .order_by(WorkShiftOccurrence.starts_at)
    )
    result: list[tuple[datetime, datetime, WorkShiftOccurrence | None]] = []
    for occurrence in occurrences:
        window = workforce_cover_schedule.replacement_shift_window(
            cover, occurrence.starts_at, occurrence.ends_at
        )
        if window is not None and (earliest is None or window[0] >= earliest):
            result.append((*window, occurrence))
    return result


def _case_for_source(
    employee: Employee,
    *,
    source: WorkShiftOccurrence | WorkShiftOverride | None,
    crew: WorkCrew | None,
    shift: WorkShiftDefinition | None,
    duty_event: DutyAssignmentEvent | None,
    starts_at: datetime,
    ends_at: datetime,
    cover: DutyCover | None = None,
) -> AttendanceCase:
    if cover is not None:
        path = workforce_cover_schedule.receiving_path(cover)
    elif isinstance(source, WorkShiftOverride) and source.duty_unit is not None:
        path = source.department, source.duty_unit, source.duty_post
    elif duty_event is not None:
        path = duty_event.to_department, duty_event.to_unit, duty_event.to_post
    else:
        path = employee.department, employee.duty_unit, employee.duty_post
    return AttendanceCase(
        employee_id=employee.id,
        shift_occurrence_id=source.id if isinstance(source, WorkShiftOccurrence) else None,
        shift_override_id=source.id if isinstance(source, WorkShiftOverride) else None,
        duty_cover_id=cover.id if cover is not None else None,
        cover_suppressed=False,
        duty_assignment_event_id=duty_event.id if duty_event is not None else None,
        employee_status_snapshot=employee.status,
        crew_code_snapshot=crew.code if crew is not None else None,
        crew_name_snapshot=(crew.name_en or crew.name_ar) if crew is not None else None,
        shift_code_snapshot=shift.code
        if shift is not None
        else workforce_cover_schedule.MANUAL_COVER_SHIFT_CODE,
        department_snapshot=path[0],
        duty_unit_snapshot=path[1],
        duty_post_snapshot=path[2],
        scheduled_start_at=starts_at,
        scheduled_end_at=ends_at,
        operational_date=(
            source.operational_date
            if isinstance(source, WorkShiftOccurrence)
            else workforce_cover_schedule.site_day(starts_at)
        ),
        organization_snapshot_state="reconstructed" if duty_event is not None else "captured",
    )


def _home_sources(
    db: Session, *, employee_id: str, earliest: datetime | None, horizon: datetime
) -> list[WorkShiftOccurrence | WorkShiftOverride]:
    published = select(AttendanceCase.id).where(
        AttendanceCase.employee_id == employee_id, AttendanceCase.duty_cover_id.is_(None)
    )
    occurrences = (
        select(WorkShiftOccurrence)
        .join(
            WorkCrewMembership,
            (WorkCrewMembership.crew_id == WorkShiftOccurrence.crew_id)
            & (WorkCrewMembership.employee_id == employee_id)
            & (WorkCrewMembership.effective_from <= WorkShiftOccurrence.starts_at)
            & (
                WorkCrewMembership.effective_to.is_(None)
                | (WorkCrewMembership.effective_to > WorkShiftOccurrence.starts_at)
            ),
        )
        .where(
            WorkShiftOccurrence.starts_at <= horizon,
            ~published.where(AttendanceCase.scheduled_start_at == WorkShiftOccurrence.starts_at)
            .correlate(WorkShiftOccurrence)
            .exists(),
        )
    )
    overrides = select(
        WorkShiftOverride,
        published.where(AttendanceCase.scheduled_start_at == WorkShiftOverride.starts_at)
        .correlate(WorkShiftOverride)
        .exists(),
    ).where(
        WorkShiftOverride.employee_id == employee_id,
        WorkShiftOverride.cancelled_at.is_(None),
        WorkShiftOverride.starts_at <= horizon,
        func.coalesce(WorkShiftOverride.correlation_id, "").not_like(
            f"{workforce_schedule_service.FRIDAY_ROSTER_CORRELATION_PREFIX}%"
        ),
    )
    if earliest is not None:
        occurrences = occurrences.where(WorkShiftOccurrence.starts_at >= earliest)
        overrides = overrides.where(WorkShiftOverride.ends_at > earliest)
    exception_rows = db.execute(overrides).all()
    return sorted(
        [
            occurrence
            for occurrence in db.scalars(occurrences)
            if not any(
                exception.starts_at < occurrence.ends_at
                and exception.ends_at > occurrence.starts_at
                for exception, _ in exception_rows
            )
        ]
        + [
            row
            for row, has_case in exception_rows
            if not has_case
            and row.assignment_kind == "work"
            and (earliest is None or row.starts_at >= earliest)
        ],
        key=lambda row: row.starts_at,
    )


def _cover_case_rows(
    db: Session,
    *,
    employee_id: str,
    covers: Sequence[DutyCover],
    earliest: datetime | None,
    horizon: datetime,
) -> list[AttendanceCase]:
    # Apply the affected window before hydrating unrelated historical cases.
    affected = AttendanceCase.cover_suppressed.is_(True) | AttendanceCase.duty_cover_id.is_not(None)
    if covers:
        schedule = workforce_cover_schedule
        start = schedule.day_start(min(schedule.site_day(cover.starts_at) for cover in covers))
        end = schedule.day_start(
            max(schedule.site_day(cover.ends_at) for cover in covers) + timedelta(days=1)
        )
        affected |= (AttendanceCase.scheduled_start_at < end) & (
            AttendanceCase.scheduled_end_at > start
        )
    query = select(AttendanceCase).where(
        AttendanceCase.employee_id == employee_id,
        AttendanceCase.scheduled_start_at <= horizon,
        affected,
        # Only the roster restores a Friday it took back; no cover ever hid it.
        or_(
            AttendanceCase.shift_override_id.is_(None),
            AttendanceCase.shift_override_id.not_in(cancelled_friday_overrides()),
        ),
    )
    if earliest is not None:
        query = query.where(AttendanceCase.scheduled_start_at >= earliest)
    return list(db.scalars(query))


def _confirmed_home_attendance(db: Session, cases: list[AttendanceCase], *, now: datetime) -> bool:
    """Detect earned work or review before any case or punch ownership changes."""
    if not cases:
        return False
    ids = [case.id for case in cases]
    if (
        db.scalar(
            select(AttendanceAdjustment.id)
            .where(
                AttendanceAdjustment.attendance_case_id.in_(ids),
                AttendanceAdjustment.revoked_at.is_(None),
            )
            .limit(1)
        )
        is not None
    ):
        return True

    now_db = _as_db_utc(now)
    revision = aliased(AttendanceEvaluation)
    latest = (
        select(revision.id)
        .where(revision.attendance_case_id == AttendanceEvaluation.attendance_case_id)
        .order_by(revision.revision.desc())
        .limit(1)
        .correlate(AttendanceEvaluation)
        .scalar_subquery()
    )
    if (
        db.scalar(
            select(AttendanceEvaluation.id)
            .where(
                AttendanceEvaluation.attendance_case_id.in_(ids),
                AttendanceEvaluation.id == latest,
                AttendanceEvaluation.presence_state == "completed",
                AttendanceEvaluation.first_in_at <= now_db,
                AttendanceEvaluation.missing_checkout.is_(False),
                or_(
                    AttendanceEvaluation.final_out_at.is_(None),
                    AttendanceEvaluation.final_out_at <= now_db,
                ),
            )
            .limit(1)
        )
        is not None
    ):
        return True

    # The provider may have committed punches before the evaluation queue drained.
    # Reuse normal attendance rules without appending revisions during validation.
    for case in cases:
        if case.scheduled_start_at >= now_db:
            continue
        decision = _decide_case(db, case, evaluated_at=now)
        result = decision.result
        first_in, final_out = result["first_in_at"], result["final_out_at"]
        # Do not discard a recorded span while the checkout watermark catches
        # up. This protects the evidence without inferring a verdict or hours.
        if (
            result["reason_code"] == "SYNC_STALE"
            and first_in is not None
            and any(first_in < punch.occurred_at <= now_db for punch in decision.punches)
        ):
            return True
        if (
            result["presence_state"] == "completed"
            and not result["missing_checkout"]
            and first_in is not None
            and first_in <= now_db
            and (final_out is None or final_out <= now_db)
        ):
            return True
    return False


def _materialize_cases(
    db: Session,
    *,
    employee: Employee,
    earliest: datetime | None,
    horizon: datetime,
    now: datetime,
    protect_home_for: DutyCover | None,
) -> tuple[list[AttendanceCase], set[datetime]]:
    """Synchronize case visibility and geometry; preserve evidence and corrections."""
    cover_schedule = workforce_cover_schedule
    day_begin = cover_schedule.day_start(cover_schedule.site_day(earliest)) if earliest else None
    day_end = cover_schedule.day_start(cover_schedule.site_day(horizon) + timedelta(days=1))
    covers = cover_schedule.covers_between(
        db, starts_at=day_begin, ends_at=day_end, employee_id=employee.id, mode="replacement"
    ).get(employee.id, ())
    receiving = {
        cover.id: _receiving_cases(db, cover=cover, earliest=earliest, horizon=horizon)
        for cover in covers
    }
    receiving_windows = {
        cover_id: [(start, end) for start, end, _ in windows]
        for cover_id, windows in receiving.items()
    }

    def suppress_home(start: datetime, end: datetime) -> bool:
        return any(
            cover_schedule.replacement_suppresses_home(
                cover, start, end, receiving_windows=receiving_windows[cover.id]
            )
            for cover in covers
        )

    existing = {
        (row.duty_cover_id, row.scheduled_start_at): row
        for row in _cover_case_rows(
            db, employee_id=employee.id, covers=covers, earliest=earliest, horizon=horizon
        )
    }
    working = employee.status.lower() in _WORKING_EMPLOYEE_STATUSES
    new_home_rows: list[AttendanceCase] = []
    if working:
        new_home = _home_sources(db, employee_id=employee.id, earliest=earliest, horizon=horizon)
        event = None
        events = (
            iter(
                db.scalars(
                    select(DutyAssignmentEvent)
                    .where(
                        DutyAssignmentEvent.employee_id == employee.id,
                        DutyAssignmentEvent.effective_at <= new_home[-1].starts_at,
                    )
                    .order_by(DutyAssignmentEvent.effective_at, DutyAssignmentEvent.id)
                )
            )
            if new_home
            else iter(())
        )
        next_event = next(events, None)
        for source in new_home:
            while next_event is not None and next_event.effective_at <= source.starts_at:
                event, next_event = next_event, next(events, None)
            crew = db.get(WorkCrew, source.crew_id) if source.crew_id is not None else None
            shift = (
                db.get(WorkShiftDefinition, source.shift_definition_id)
                if source.shift_definition_id is not None
                else None
            )
            if shift is not None and shift.code in NON_ATTENDANCE_SHIFT_CODES:
                continue
            # A legacy direct edit may not have a journal entry. At creation only, the
            # last directory save proves its placement was already in effect by this
            # shift. Never date the move itself or re-evaluate a captured assignment
            # from a later employee edit.
            assignment = event
            if (
                assignment is not None
                and assignment.effective_at < employee.updated_at <= source.starts_at
                and assignment.created_at < employee.updated_at
                and (assignment.to_department, assignment.to_unit, assignment.to_post)
                != (employee.department, employee.duty_unit, employee.duty_post)
            ):
                assignment = None
            row = _case_for_source(
                employee,
                source=source,
                crew=crew,
                shift=shift,
                duty_event=assignment,
                starts_at=source.starts_at,
                ends_at=source.ends_at,
            )
            db.add(row)
            new_home_rows.append(row)

    if protect_home_for is not None and protect_home_for.id in receiving_windows:
        if new_home_rows:
            db.flush()
        affected_home = [
            row
            for row in chain(existing.values(), new_home_rows)
            if row.duty_cover_id is None
            and not row.cover_suppressed
            and cover_schedule.replacement_suppresses_home(
                protect_home_for,
                row.scheduled_start_at,
                row.scheduled_end_at,
                receiving_windows=receiving_windows[protect_home_for.id],
            )
        ]
        if _confirmed_home_attendance(db, affected_home, now=now):
            raise ConflictError(
                "DUTY_COVER_HOME_ATTENDANCE_CONFLICT",
                "Home attendance is already recorded for this duty. Choose a different cover interval.",
            )

    changes: list[AttendanceCase] = []
    reallocate: set[datetime] = set()
    for row in existing.values():
        if row.duty_cover_id is None:
            suppressed = suppress_home(row.scheduled_start_at, row.scheduled_end_at)
        else:
            suppressed = not any(
                start == row.scheduled_start_at
                for start, _, _ in receiving.get(row.duty_cover_id, ())
            )
        if row.cover_suppressed != suppressed:
            row.cover_suppressed = suppressed
            changes.append(row)
            reallocate.update((row.scheduled_start_at, row.scheduled_end_at))
    for row in new_home_rows:
        row.cover_suppressed = suppress_home(row.scheduled_start_at, row.scheduled_end_at)
        changes.append(row)

    if not working:
        db.flush()
        return changes, reallocate

    for cover in covers:
        for start, end, occurrence in receiving[cover.id]:
            existing_case = existing.get((cover.id, start))
            if existing_case is not None:
                if existing_case.scheduled_end_at != end:
                    reallocate.update((start, existing_case.scheduled_end_at, end))
                    existing_case.scheduled_end_at = end
                    if existing_case not in changes:
                        changes.append(existing_case)
                continue
            crew = db.get(WorkCrew, cover.crew_id) if cover.crew_id is not None else None
            shift = (
                db.get(WorkShiftDefinition, occurrence.shift_definition_id)
                if occurrence is not None
                else None
            )
            row = _case_for_source(
                employee,
                source=occurrence,
                crew=crew,
                shift=shift,
                duty_event=None,
                starts_at=start,
                ends_at=end,
                cover=cover,
            )
            db.add(row)
            changes.append(row)
            reallocate.update((start, end))
    if changes:
        db.flush()
    return changes, reallocate


def _reallocate_cover_punches(
    db: Session, *, employee_id: str, boundaries: set[datetime], now: datetime
) -> set[int]:
    if not boundaries:
        return set()
    from app.services.attendance_punch_service import match_margins, resolve_punch_assignment

    before, after = match_margins(db)
    punches = db.execute(
        select(AttendancePunch.id, AttendancePunchAssignment.attendance_case_id)
        .join(
            AttendanceProviderPerson,
            AttendanceProviderPerson.id == AttendancePunch.provider_person_id,
        )
        .outerjoin(
            AttendancePunchAssignment, AttendancePunchAssignment.punch_id == AttendancePunch.id
        )
        .where(
            AttendanceProviderPerson.employee_id == employee_id,
            AttendanceProviderPerson.mapping_state == "verified",
            AttendanceProviderPerson.active.is_(True),
            AttendancePunch.occurred_at.between(min(boundaries) - before, max(boundaries) + after),
        )
    ).all()
    affected: set[int] = set()
    for punch_id, old_case in punches:
        assignment = resolve_punch_assignment(db, punch_id=punch_id, now=now)
        new_case = assignment.attendance_case_id if assignment is not None else None
        if old_case != new_case:
            affected.update(case_id for case_id in (old_case, new_case) if case_id is not None)
    return affected


def _sync_case_window(
    db: Session,
    *,
    employee_id: str,
    earliest: datetime | None,
    horizon: datetime,
    now: datetime,
    protect_home_for: DutyCover | None = None,
) -> list[AttendanceCase]:
    employee = db.get(Employee, employee_id)
    if employee is None:
        return []
    changed, boundaries = _materialize_cases(
        db,
        employee=employee,
        earliest=earliest,
        horizon=horizon,
        now=now,
        protect_home_for=protect_home_for,
    )
    affected = _reallocate_cover_punches(
        db, employee_id=employee_id, boundaries=boundaries, now=now
    )
    changed_ids = {case.id for case in changed}
    for case_id in sorted(affected - changed_ids):
        evaluate_case(db, case_id, evaluated_at=now)
    if suppressed := [case.id for case in changed if case.cover_suppressed]:
        # These are never evaluated, but an absence they caused must not outlive them.
        db.flush()
        for case_id in suppressed:
            training_absence.settle_case(db, case_id)
    return [case for case in changed if not case.cover_suppressed]


def materialize_scheduled_cases(
    db: Session,
    *,
    employee_id: str,
    horizon: datetime,
    evaluation_start_at: datetime | None = None,
    now: datetime | None = None,
) -> list[AttendanceCase]:
    """Publish normal and covered duties from the roster, idempotently through the horizon."""
    return _sync_case_window(
        db,
        employee_id=employee_id,
        earliest=_as_db_utc(evaluation_start_at) if evaluation_start_at is not None else None,
        horizon=_as_db_utc(horizon),
        now=now if now is not None else datetime.now(UTC),
    )


def reconcile_duty_cover_cases(
    db: Session, *, cover: DutyCover, now: datetime, previous_end_at: datetime | None = None
) -> None:
    """Apply a cover mutation to persisted cases and evidence in the caller's transaction."""
    from app.services import settings_service

    cover_schedule = workforce_cover_schedule
    # Include a neighboring overnight/home duty and all cases already published
    # for the before/after interval. Do not create future register days early.
    earliest = cover_schedule.day_start(
        cover_schedule.site_day(cover.starts_at) - timedelta(days=1)
    )
    day_end = cover_schedule.day_start(cover_schedule.site_day(now) + timedelta(days=1))
    last_published = db.scalar(
        select(func.max(AttendanceCase.scheduled_start_at)).where(
            AttendanceCase.employee_id == cover.employee_id,
            AttendanceCase.scheduled_start_at >= earliest,
            AttendanceCase.scheduled_start_at
            < max(cover.ends_at, previous_end_at or cover.ends_at) + timedelta(days=1),
        )
    )
    latest = max(day_end - timedelta(microseconds=1), last_published or datetime.min)
    configuration = settings_service.get_workforce_configuration(db)
    if configuration is not None:
        earliest = max(earliest, _as_db_utc(configuration.evaluation_start_at))
    if latest < earliest:
        return
    crew_ids = set(
        db.scalars(
            select(WorkCrewMembership.crew_id).where(
                WorkCrewMembership.employee_id == cover.employee_id,
                WorkCrewMembership.effective_from <= latest,
                or_(
                    WorkCrewMembership.effective_to.is_(None),
                    WorkCrewMembership.effective_to > earliest,
                ),
            )
        )
    )
    if cover.crew_id is not None and cover.cancelled_at is None:
        crew_ids.add(cover.crew_id)
    for crew_id in sorted(crew_ids):
        workforce_schedule_service.generate_occurrences(
            db,
            scope=organization_scope(),
            crew_id=crew_id,
            starts_at=earliest,
            ends_at=latest + timedelta(microseconds=1),
        )
    protect_home_for = (
        cover
        if cover.mode == "replacement"
        and cover.cancelled_at is None
        and (previous_end_at is None or cover.ends_at > previous_end_at)
        else None
    )
    for case in _sync_case_window(
        db,
        employee_id=cover.employee_id,
        earliest=earliest,
        horizon=latest,
        now=now,
        protect_home_for=protect_home_for,
    ):
        evaluate_case(db, case.id, evaluated_at=now)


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
