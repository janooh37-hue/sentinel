"""Effective-dated workforce rotation and roster administration.

All persisted instants are naive UTC.  Public service inputs may be aware UTC;
helpers normalize them at the persistence boundary.  The generator intentionally
uses timestamp arithmetic from each schedule anchor -- never weekdays -- so the
120-hour crew pattern cannot drift.
"""

from __future__ import annotations

import json
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from datetime import UTC, date, datetime, time, timedelta
from math import floor
from typing import Literal
from uuid import uuid4
from zoneinfo import ZoneInfo

from sqlalchemy import func, or_, select, text
from sqlalchemy.orm import Session

from app.api.errors import AppError, ConflictError, NotFoundError, ValidationFailedError
from app.db.models import AuditLog, Employee, User
from app.db.workforce_models import (
    AttendanceAdjustment,
    AttendanceCase,
    AttendanceEvaluation,
    AttendanceEvaluationPunchSource,
    AttendancePunchAssignment,
    DutyAssignmentEvent,
    DutyCover,
    WorkCrew,
    WorkCrewMembership,
    WorkCrewSchedule,
    WorkRotationPattern,
    WorkRotationStep,
    WorkShiftDefinition,
    WorkShiftOccurrence,
    WorkShiftOverride,
    WorkStaffingRequirement,
)
from app.schemas.employee import WORKING_STATUSES
from app.services import workforce_cover_schedule
from app.services.workforce_access_service import (
    allows_hierarchy,
    employee_in_scope,
    organization_scope,
    require_organization,
)
from app.services.workforce_etag import etag_for, require_if_match, row_etag
from app.services.workforce_scope_service import WorkforceScope

_ORGANIZATION_SCHEDULE_MESSAGE = (
    "Organization workforce scope is required for crew and anchor changes."
)

FRIDAY_ROSTER_CORRELATION_PREFIX = "friday-duty:"


def _shift_boundary_times(db: Session) -> frozenset[time]:
    """Valid roster boundaries are exactly the configured shift start times.

    This was a hardcoded ``(4, 12, 20)`` hour set, which silently encoded one
    site's shift plan into the scheduler. The installed site runs 05:00/13:00/
    21:00 with an additional 07:00 office start, and a literal tuple would
    reject every legitimate anchor. Reading the definitions keeps the rule
    ("a roster change happens on a shift boundary") while letting the boundary
    set follow the configured shifts.
    """
    return frozenset(db.scalars(select(WorkShiftDefinition.start_local_time)))


@dataclass(frozen=True)
class AssignmentResolution:
    """Roster result for an employee at one instant.

    ``unknown`` means no effective crew membership, not an absence.  Attendance
    evaluation owns presence judgements from punches and policy.
    """

    presence: Literal["scheduled", "off", "unknown"]
    occurrence: WorkShiftOccurrence | None
    reason_code: str | None = None
    override: WorkShiftOverride | None = None
    cover: DutyCover | None = None
    starts_at: datetime | None = None
    ends_at: datetime | None = None


def _utc_naive(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value
    return value.astimezone(UTC).replace(tzinfo=None)


def _utc_aware(value: datetime) -> datetime:
    return value.replace(tzinfo=UTC) if value.tzinfo is None else value.astimezone(UTC)


def _now() -> datetime:
    return datetime.now(UTC).replace(tzinfo=None)


def _actor_id(db: Session, current_user: User | None, actor_user_id: int | None) -> int:
    if actor_user_id is not None:
        return actor_user_id
    if current_user is not None:
        return current_user.id
    # Direct service consumers (notably controlled setup) have no request user.
    # The models intentionally require an actor FK, so use one durable local
    # service principal rather than writing a dangling sentinel identifier.
    service_user = db.scalar(select(User).order_by(User.id).limit(1))
    if service_user is None:
        service_user = User(
            email="workforce-system@local.invalid",
            password_hash="!",
            role="admin",
            status="disabled",
            display_name="Workforce system",
        )
        db.add(service_user)
        db.flush()
    return service_user.id


def _actor_label(current_user: User | None, actor_user_id: int | None) -> str | None:
    if current_user is not None:
        return current_user.employee_id or current_user.email
    return str(actor_user_id) if actor_user_id is not None else None


def _audit(
    db: Session,
    *,
    action: str,
    entity_type: str,
    entity_id: int | str | None,
    actor: str | None,
    before: Mapping[str, object] | None = None,
    after: Mapping[str, object] | None = None,
) -> None:
    payload = {"before": before, "after": after}
    db.add(
        AuditLog(
            actor=actor,
            action=action,
            entity_type=entity_type,
            entity_id=str(entity_id) if entity_id is not None else None,
            payload=json.dumps(payload, default=str, sort_keys=True),
        )
    )


def _overlaps(
    existing_from: datetime,
    existing_to: datetime | None,
    requested_from: datetime,
    requested_to: datetime | None,
) -> bool:
    """Return whether two half-open windows overlap."""

    return (existing_to is None or requested_from < existing_to) and (
        requested_to is None or existing_from < requested_to
    )


def _validate_window(starts_at: datetime, ends_at: datetime | None, *, label: str) -> None:
    if ends_at is not None and ends_at <= starts_at:
        raise ValueError(f"{label} effective window must be half-open and non-empty")


def is_shift_boundary(db: Session, value: datetime, timezone: str = "Asia/Dubai") -> bool:
    local = _utc_aware(value).astimezone(ZoneInfo(timezone))
    if local.second or local.microsecond:
        return False
    return local.time().replace(tzinfo=None) in _shift_boundary_times(db)


def _enqueue_evaluation(
    db: Session,
    *,
    employee_id: str,
    starts_at: datetime,
    ends_at: datetime,
    reason_code: str,
) -> None:
    """Stage, never commit, the bounded reevaluation request for a roster change."""

    # The queue is deliberately imported at call time: queue ownership is a
    # separate service and this module remains usable by migration/seed tooling.
    from app.services.attendance_queue_service import enqueue_evaluation

    enqueue_evaluation(
        db,
        employee_id=employee_id,
        window_start_at=_utc_aware(starts_at),
        window_end_at=_utc_aware(ends_at),
        reason_code=reason_code,
        now=datetime.now(UTC),
    )


def _schedule_rows_for_window(
    db: Session, *, crew_id: int, starts_at: datetime, ends_at: datetime
) -> list[WorkCrewSchedule]:
    return list(
        db.scalars(
            select(WorkCrewSchedule)
            .where(
                WorkCrewSchedule.crew_id == crew_id,
                WorkCrewSchedule.effective_from < ends_at,
                or_(
                    WorkCrewSchedule.effective_to.is_(None),
                    WorkCrewSchedule.effective_to > starts_at,
                ),
            )
            .order_by(WorkCrewSchedule.effective_from, WorkCrewSchedule.version)
        )
    )


def crew_schedule_collection_etag(rows: Iterable[WorkCrewSchedule]) -> str:
    """Return the version for the global schedule collection of one crew."""
    return etag_for(
        [
            {
                "id": row.id,
                "version": row.version,
                "updated_at": row.updated_at,
                "created_at": row.created_at,
            }
            for row in sorted(rows, key=lambda item: (item.effective_from, item.version))
        ]
    )


def crew_membership_collection_etag(rows: Iterable[WorkCrewMembership]) -> str:
    """Return the version for an already-authorized membership snapshot."""
    return etag_for(
        [
            {
                "id": row.id,
                "updated_at": row.updated_at,
                "created_at": row.created_at,
            }
            for row in sorted(rows, key=lambda item: (item.effective_from, item.id))
        ]
    )


def _visible_crew_memberships(
    db: Session, *, crew_id: int, scope: WorkforceScope
) -> list[WorkCrewMembership]:
    rows = list(
        db.scalars(
            select(WorkCrewMembership)
            .where(WorkCrewMembership.crew_id == crew_id)
            .order_by(WorkCrewMembership.effective_from, WorkCrewMembership.id)
        )
    )
    employee_ids = {row.employee_id for row in rows}
    employees = {
        row.id: row for row in db.scalars(select(Employee).where(Employee.id.in_(employee_ids)))
    }
    visible = [
        row
        for row in rows
        if (employee := employees.get(row.employee_id)) is not None
        and scope.allows_employee(
            employee_id=employee.id,
            department=employee.department,
            duty_unit=employee.duty_unit,
            duty_post=employee.duty_post,
        )
    ]
    return visible


def _pattern_steps(
    db: Session, pattern_id: int
) -> list[tuple[WorkRotationStep, WorkShiftDefinition]]:
    rows = db.execute(
        select(WorkRotationStep, WorkShiftDefinition)
        .join(WorkShiftDefinition, WorkShiftDefinition.id == WorkRotationStep.shift_definition_id)
        .where(WorkRotationStep.pattern_id == pattern_id)
        .order_by(WorkRotationStep.start_offset_minutes)
    ).all()
    return [(row[0], row[1]) for row in rows]


def acquire_schedule_write_lock(db: Session) -> None:
    """Acquire SQLite's write lock without disturbing a caller-owned transaction.

    SQLAlchemy tracks a logical transaction for dependency reads, but SQLite
    has not necessarily started a DB-API transaction for such a read.  In that
    case ``BEGIN IMMEDIATE`` is both legal and required to serialize the
    following conflict recheck.  Once the DB-API connection has a real
    transaction, leave it to the caller rather than rolling it back or issuing
    a nested ``BEGIN``.
    """

    connection = db.connection()
    if connection.dialect.name != "sqlite":
        return
    pool_connection = connection.connection
    driver_connection = getattr(pool_connection, "driver_connection", pool_connection)
    if not getattr(driver_connection, "in_transaction", True):
        db.execute(text("BEGIN IMMEDIATE"))


def _validate_schedule_alignment(
    db: Session,
    *,
    pattern: WorkRotationPattern,
    anchor_at: datetime,
    effective_from: datetime,
    effective_to: datetime | None,
) -> None:
    if not is_shift_boundary(db, effective_from, pattern.timezone) or (
        effective_to is not None and not is_shift_boundary(db, effective_to, pattern.timezone)
    ):
        raise ValueError("schedule effective boundaries must be Dubai shift boundaries")
    offset_zero_steps = [
        shift for step, shift in _pattern_steps(db, pattern.id) if step.start_offset_minutes == 0
    ]
    if len(offset_zero_steps) != 1:
        raise ValueError("rotation pattern must have exactly one offset-zero shift")
    anchor_local = _utc_aware(anchor_at).astimezone(ZoneInfo(pattern.timezone))
    if anchor_local.time().replace(tzinfo=None) != offset_zero_steps[0].start_local_time:
        raise ValueError("schedule anchor must start the offset-zero shift")


def _validate_shift_override(
    db: Session,
    *,
    assignment_kind: str,
    reason_kind: str,
    starts_at: datetime,
    ends_at: datetime,
    reason: str,
    shift_definition_id: int | None,
    department: str | None,
    duty_unit: str | None,
    duty_post: str | None,
    allow_swap: bool,
) -> str:
    _validate_window(starts_at, ends_at, label="override")
    if assignment_kind not in {"work", "off"}:
        raise ValueError("override assignment_kind must be work or off")
    if reason_kind not in {
        "swap",
        "training",
        "temporary_duty",
        "exceptional_work",
        "exceptional_off",
        "other",
    }:
        raise ValueError("override reason_kind is invalid")
    if reason_kind == "swap" and not allow_swap:
        raise ValueError("swap overrides must use the atomic swap command")
    if assignment_kind == "work" and shift_definition_id is None:
        raise ValueError("work override requires shift_definition_id")
    normalized_reason = reason.strip()
    if not normalized_reason:
        raise ValueError("override reason is required")
    if duty_post is not None and duty_unit is None:
        raise ValueError("override duty_post requires duty_unit prefix")
    if assignment_kind == "work":
        shift = db.get(WorkShiftDefinition, shift_definition_id)
        if shift is None:
            raise ValueError("shift definition does not exist")
        local_start = _utc_aware(starts_at).astimezone(ZoneInfo("Asia/Dubai"))
        if (
            ends_at - starts_at != timedelta(minutes=shift.duration_minutes)
            or local_start.time().replace(tzinfo=None) != shift.start_local_time
        ):
            raise ValueError("work override must occupy one canonical shift window")
    return normalized_reason


def _assert_no_active_shift_override_overlap(
    db: Session, *, employee_id: str, starts_at: datetime, ends_at: datetime
) -> None:
    existing = db.scalar(
        select(WorkShiftOverride.id)
        .where(
            WorkShiftOverride.employee_id == employee_id,
            WorkShiftOverride.cancelled_at.is_(None),
            WorkShiftOverride.starts_at < ends_at,
            WorkShiftOverride.ends_at > starts_at,
        )
        .limit(1)
    )
    if existing is not None:
        raise ValueError("active shift override overlap")


def _audit_created_shift_override(
    db: Session,
    *,
    override: WorkShiftOverride,
    current_user: User | None,
    actor_user_id: int | None,
) -> None:
    _audit(
        db,
        action="workforce.override.created",
        entity_type="work_shift_override",
        entity_id=override.id,
        actor=_actor_label(current_user, actor_user_id),
        after={
            "employee_id": override.employee_id,
            "assignment_kind": override.assignment_kind,
            "reason_kind": override.reason_kind,
            "starts_at": override.starts_at,
            "ends_at": override.ends_at,
            "correlation_id": override.correlation_id,
        },
    )


def _enqueue_shift_override_evaluation(db: Session, *, override: WorkShiftOverride) -> None:
    _enqueue_evaluation(
        db,
        employee_id=override.employee_id,
        starts_at=override.starts_at,
        ends_at=override.ends_at,
        reason_code="SHIFT_OVERRIDE_CHANGED",
    )


def _append_crew_schedule(
    db: Session,
    *,
    crew_id: int,
    pattern_id: int,
    anchor_at: datetime,
    effective_from: datetime,
    effective_to: datetime | None = None,
    current_user: User | None = None,
    actor_user_id: int | None = None,
) -> WorkCrewSchedule:
    anchor = _utc_naive(anchor_at)
    starts = _utc_naive(effective_from)
    ends = _utc_naive(effective_to) if effective_to is not None else None
    _validate_window(starts, ends, label="schedule")
    pattern = db.get(WorkRotationPattern, pattern_id)
    if pattern is None:
        raise ValueError("rotation pattern does not exist")
    _validate_schedule_alignment(
        db,
        pattern=pattern,
        anchor_at=anchor,
        effective_from=starts,
        effective_to=ends,
    )
    existing = list(db.scalars(select(WorkCrewSchedule).where(WorkCrewSchedule.crew_id == crew_id)))
    if any(_overlaps(row.effective_from, row.effective_to, starts, ends) for row in existing):
        raise ValueError("schedule effective window overlap")
    version = max((row.version for row in existing), default=0) + 1
    actor_id = _actor_id(db, current_user, actor_user_id)
    schedule = WorkCrewSchedule(
        crew_id=crew_id,
        pattern_id=pattern_id,
        anchor_at=anchor,
        effective_from=starts,
        effective_to=ends,
        version=version,
        created_by_user_id=actor_id,
    )
    db.add(schedule)
    db.flush()
    _audit(
        db,
        action="workforce.schedule.created",
        entity_type="work_crew_schedule",
        entity_id=schedule.id,
        actor=_actor_label(current_user, actor_user_id),
        after={
            "crew_id": crew_id,
            "pattern_id": pattern_id,
            "anchor_at": anchor,
            "effective_from": starts,
            "effective_to": ends,
            "version": version,
        },
    )
    return schedule


def create_crew_schedule(
    db: Session,
    *,
    scope: WorkforceScope,
    if_match: str | None,
    crew_id: int,
    pattern_id: int,
    anchor_at: datetime,
    effective_from: datetime,
    effective_to: datetime | None = None,
    current_user: User | None = None,
    actor_user_id: int | None = None,
) -> WorkCrewSchedule:
    """Create a non-overlapping schedule version without committing.

    The caller owns transaction boundaries; occurrences are materialized by the
    bounded generator and historical rows are never rewritten here.
    """

    require_organization(scope, message=_ORGANIZATION_SCHEDULE_MESSAGE)
    acquire_schedule_write_lock(db)
    crew = db.get(WorkCrew, crew_id)
    if crew is None:
        raise NotFoundError("WORKFORCE_CREW_NOT_FOUND", "Crew was not found.")
    if not crew.active:
        raise ValidationFailedError("WORKFORCE_CREW_INACTIVE", "Crew is retired.")
    schedules = list(
        db.scalars(
            select(WorkCrewSchedule)
            .where(WorkCrewSchedule.crew_id == crew_id)
            .order_by(WorkCrewSchedule.effective_from, WorkCrewSchedule.version)
        )
    )
    require_if_match(if_match, crew_schedule_collection_etag(schedules))
    return _append_crew_schedule(
        db,
        crew_id=crew_id,
        pattern_id=pattern_id,
        anchor_at=anchor_at,
        effective_from=effective_from,
        effective_to=effective_to,
        current_user=current_user,
        actor_user_id=actor_user_id,
    )


def replace_crew_schedule(
    db: Session,
    *,
    scope: WorkforceScope,
    crew_id: int,
    schedule_id: int,
    if_match: str | None,
    pattern_id: int,
    anchor_at: datetime,
    effective_from: datetime,
    current_user: User | None = None,
    actor_user_id: int | None = None,
    now: datetime | None = None,
) -> WorkCrewSchedule:
    """Close an active version and append its future replacement.

    The replacement preserves the active version's finite endpoint, validates
    every boundary before writes, and never alters a schedule at an already
    started boundary.
    """

    require_organization(scope, message=_ORGANIZATION_SCHEDULE_MESSAGE)
    boundary = _utc_naive(effective_from)
    replacement_anchor = _utc_naive(anchor_at)
    replacement_now = _utc_naive(now) if now is not None else _now()
    acquire_schedule_write_lock(db)
    requested = db.get(WorkCrewSchedule, schedule_id)
    if requested is None or requested.crew_id != crew_id:
        raise NotFoundError("WORKFORCE_SCHEDULE_NOT_FOUND", "Crew schedule was not found.")
    require_if_match(if_match, row_etag(requested))
    if boundary <= replacement_now:
        raise ValueError("schedule replacement boundary has already started")
    current = db.scalar(
        select(WorkCrewSchedule)
        .where(
            WorkCrewSchedule.crew_id == crew_id,
            WorkCrewSchedule.effective_from <= boundary,
            or_(
                WorkCrewSchedule.effective_to.is_(None),
                WorkCrewSchedule.effective_to > boundary,
            ),
        )
        .order_by(WorkCrewSchedule.version.desc())
    )
    if current is None:
        raise ValueError("no schedule is effective at replacement boundary")
    if current.id != requested.id:
        raise ValueError("schedule version conflict")
    if boundary <= current.effective_from:
        raise ValueError("replacement must begin after the active schedule starts")
    pattern = db.get(WorkRotationPattern, pattern_id)
    if pattern is None:
        raise ValueError("rotation pattern does not exist")
    replacement_ends = current.effective_to
    _validate_schedule_alignment(
        db,
        pattern=pattern,
        anchor_at=replacement_anchor,
        effective_from=boundary,
        effective_to=replacement_ends,
    )
    existing = list(db.scalars(select(WorkCrewSchedule).where(WorkCrewSchedule.crew_id == crew_id)))
    if any(
        row.id != current.id
        and _overlaps(row.effective_from, row.effective_to, boundary, replacement_ends)
        for row in existing
    ):
        raise ValueError("schedule effective window overlap")

    prior = {
        "effective_to": current.effective_to,
        "version": current.version,
        "pattern_id": current.pattern_id,
        "anchor_at": current.anchor_at,
    }
    current.effective_to = boundary
    db.flush()
    for occurrence in db.scalars(
        select(WorkShiftOccurrence).where(
            WorkShiftOccurrence.crew_id == crew_id,
            WorkShiftOccurrence.crew_schedule_id == current.id,
            WorkShiftOccurrence.starts_at >= boundary,
            WorkShiftOccurrence.starts_at > replacement_now,
        )
    ):
        if (
            db.scalar(
                select(AttendanceCase.id).where(AttendanceCase.shift_occurrence_id == occurrence.id)
            )
            is None
        ):
            db.delete(occurrence)
    replacement = _append_crew_schedule(
        db,
        crew_id=crew_id,
        pattern_id=pattern_id,
        anchor_at=replacement_anchor,
        effective_from=boundary,
        effective_to=replacement_ends,
        current_user=current_user,
        actor_user_id=actor_user_id,
    )
    _audit(
        db,
        action="workforce.schedule.replaced",
        entity_type="work_crew_schedule",
        entity_id=current.id,
        actor=_actor_label(current_user, actor_user_id),
        before=prior,
        after={"effective_to": boundary, "replacement_id": replacement.id},
    )
    return replacement


@dataclass(frozen=True, slots=True)
class CrewShiftPlan:
    schedule: WorkCrewSchedule
    pattern: WorkRotationPattern
    shift: WorkShiftDefinition
    starts_at: datetime
    ends_at: datetime
    operational_date: date


def iter_crew_shift_plans(
    db: Session, *, crew_id: int, starts_at: datetime, ends_at: datetime
) -> Iterable[CrewShiftPlan]:
    """Read the authoritative rotation starts in a half-open window, including no rows on rest."""
    starts = _utc_naive(starts_at)
    ends = _utc_naive(ends_at)
    for schedule in _schedule_rows_for_window(db, crew_id=crew_id, starts_at=starts, ends_at=ends):
        pattern = db.get(WorkRotationPattern, schedule.pattern_id)
        if pattern is None:
            raise ValueError("schedule rotation pattern does not exist")
        steps = _pattern_steps(db, pattern.id)
        if not steps:
            raise ValueError("rotation pattern has no steps")
        cycle = timedelta(minutes=pattern.cycle_minutes)
        zone = ZoneInfo(pattern.timezone)
        start = max(starts, schedule.effective_from)
        end = min(ends, schedule.effective_to) if schedule.effective_to is not None else ends
        cycle_start = schedule.anchor_at + floor((start - schedule.anchor_at) / cycle) * cycle
        while cycle_start < end:
            for step, shift in steps:
                shift_start = cycle_start + timedelta(minutes=step.start_offset_minutes)
                if start <= shift_start < end:
                    yield CrewShiftPlan(
                        schedule,
                        pattern,
                        shift,
                        shift_start,
                        shift_start + timedelta(minutes=shift.duration_minutes),
                        _utc_aware(shift_start).astimezone(zone).date(),
                    )
            cycle_start += cycle


@dataclass(frozen=True, slots=True)
class ReplacementDuty:
    starts_at: datetime
    ends_at: datetime
    operational_date: date
    plan: CrewShiftPlan | None = None


def iter_replacement_duties(
    db: Session,
    *,
    cover: DutyCover,
    starts_at: datetime,
    ends_at: datetime,
    longest_shift: timedelta,
) -> Iterable[ReplacementDuty]:
    """Project actual receiving work overlapping a window, without creating attendance."""
    if cover.mode != "replacement" or cover.cancelled_at is not None:
        return
    if cover.crew_id is None:
        if cover.starts_at < ends_at and cover.ends_at > starts_at:
            yield ReplacementDuty(
                cover.starts_at, cover.ends_at, workforce_cover_schedule.site_day(cover.starts_at)
            )
        return
    lower = max(starts_at, cover.starts_at) - longest_shift
    if cover.whole_days:
        lower = max(lower, cover.starts_at)
    upper = min(ends_at, cover.requested_end_at, cover.ends_at)
    if lower >= upper:
        return
    for plan in iter_crew_shift_plans(db, crew_id=cover.crew_id, starts_at=lower, ends_at=upper):
        window = workforce_cover_schedule.replacement_shift_window(
            cover, plan.starts_at, plan.ends_at
        )
        if window is not None and window[0] < ends_at and window[1] > starts_at:
            yield ReplacementDuty(*window, plan.operational_date, plan)


def longest_shift_duration(db: Session) -> timedelta:
    return timedelta(minutes=db.scalar(select(func.max(WorkShiftDefinition.duration_minutes))) or 0)


def generate_occurrences(
    db: Session,
    *,
    scope: WorkforceScope,
    crew_id: int,
    starts_at: datetime,
    ends_at: datetime,
) -> list[WorkShiftOccurrence]:
    """Idempotently materialize starts in ``[starts_at, ends_at)`` for one crew."""

    require_organization(scope, message=_ORGANIZATION_SCHEDULE_MESSAGE)
    starts = _utc_naive(starts_at)
    ends = _utc_naive(ends_at)
    if ends <= starts:
        raise ValueError("occurrence generation window must be non-empty")
    existing_starts = set(
        db.scalars(
            select(WorkShiftOccurrence.starts_at).where(
                WorkShiftOccurrence.crew_id == crew_id,
                WorkShiftOccurrence.starts_at >= starts,
                WorkShiftOccurrence.starts_at < ends,
            )
        )
    )
    generated = []
    for plan in iter_crew_shift_plans(db, crew_id=crew_id, starts_at=starts, ends_at=ends):
        if plan.starts_at in existing_starts:
            continue
        occurrence = WorkShiftOccurrence(
            crew_id=crew_id,
            crew_schedule_id=plan.schedule.id,
            shift_definition_id=plan.shift.id,
            starts_at=plan.starts_at,
            ends_at=plan.ends_at,
            operational_date=plan.operational_date,
            pattern_code_snapshot=plan.pattern.code,
            crew_schedule_version_snapshot=plan.schedule.version,
            source_anchor_at=plan.schedule.anchor_at,
        )
        db.add(occurrence)
        generated.append(occurrence)
    db.flush()
    return generated


def create_crew_membership(
    db: Session,
    *,
    scope: WorkforceScope,
    if_match: str | None,
    employee_id: str,
    crew_id: int,
    effective_from: datetime,
    effective_to: datetime | None = None,
    end_reason: str | None = None,
    current_user: User | None = None,
    actor_user_id: int | None = None,
) -> WorkCrewMembership:
    """Append an effective crew membership after rejecting all overlaps."""

    acquire_schedule_write_lock(db)
    employee_in_scope(db, scope=scope, employee_id=employee_id)
    crew = db.get(WorkCrew, crew_id)
    if crew is None:
        raise NotFoundError("WORKFORCE_CREW_NOT_FOUND", "Crew was not found.")
    if not crew.active:
        raise ValidationFailedError("WORKFORCE_CREW_INACTIVE", "Crew is retired.")
    require_if_match(
        if_match,
        crew_membership_collection_etag(
            _visible_crew_memberships(db, crew_id=crew_id, scope=scope)
        ),
    )
    starts = _utc_naive(effective_from)
    ends = _utc_naive(effective_to) if effective_to is not None else None
    _validate_window(starts, ends, label="membership")
    if not is_shift_boundary(db, starts) or (ends is not None and not is_shift_boundary(db, ends)):
        raise ValueError("membership changes must use Dubai shift boundaries")
    existing = list(
        db.scalars(select(WorkCrewMembership).where(WorkCrewMembership.employee_id == employee_id))
    )
    if any(_overlaps(row.effective_from, row.effective_to, starts, ends) for row in existing):
        raise ValueError("crew membership effective window overlap")
    actor_id = _actor_id(db, current_user, actor_user_id)
    membership = WorkCrewMembership(
        employee_id=employee_id,
        crew_id=crew_id,
        effective_from=starts,
        effective_to=ends,
        end_reason=end_reason,
        created_by_user_id=actor_id,
        updated_by_user_id=actor_id,
    )
    db.add(membership)
    db.flush()
    _audit(
        db,
        action="workforce.membership.created",
        entity_type="work_crew_membership",
        entity_id=membership.id,
        actor=_actor_label(current_user, actor_user_id),
        after={
            "employee_id": employee_id,
            "crew_id": crew_id,
            "effective_from": starts,
            "effective_to": ends,
            "end_reason": end_reason,
        },
    )
    _enqueue_evaluation(
        db,
        employee_id=employee_id,
        starts_at=starts,
        # A membership with no end affects only future, not-yet-evaluated work.
        ends_at=ends or starts + timedelta(days=1),
        reason_code="CREW_MEMBERSHIP_CHANGED",
    )
    return membership


def end_crew_membership(
    db: Session,
    *,
    scope: WorkforceScope,
    crew_id: int,
    membership_id: int,
    if_match: str | None,
    effective_to: datetime,
    end_reason: str,
    current_user: User | None = None,
    actor_user_id: int | None = None,
) -> WorkCrewMembership:
    """Close, rather than delete, a membership at a shift boundary."""

    acquire_schedule_write_lock(db)
    membership = db.get(WorkCrewMembership, membership_id)
    if membership is None or membership.crew_id != crew_id:
        raise NotFoundError("WORKFORCE_MEMBERSHIP_NOT_FOUND", "Crew membership was not found.")
    employee_in_scope(db, scope=scope, employee_id=membership.employee_id)
    require_if_match(if_match, row_etag(membership))
    boundary = _utc_naive(effective_to)
    if boundary <= membership.effective_from or not is_shift_boundary(db, boundary):
        raise ValueError("membership end must be a later Dubai shift boundary")
    if membership.effective_to is not None and boundary > membership.effective_to:
        raise ValueError("membership is already closed earlier")
    before = {"effective_to": membership.effective_to, "end_reason": membership.end_reason}
    membership.effective_to = boundary
    membership.end_reason = end_reason
    membership.updated_by_user_id = _actor_id(db, current_user, actor_user_id)
    _audit(
        db,
        action="workforce.membership.ended",
        entity_type="work_crew_membership",
        entity_id=membership.id,
        actor=_actor_label(current_user, actor_user_id),
        before=before,
        after={"effective_to": boundary, "end_reason": end_reason},
    )
    _enqueue_evaluation(
        db,
        employee_id=membership.employee_id,
        starts_at=boundary - timedelta(days=1),
        ends_at=boundary,
        reason_code="CREW_MEMBERSHIP_CHANGED",
    )
    return membership


_DUTY_MOVE_REASON = "Duty location changed"
_DUTY_RECONCILIATION_CONFLICT_CODE = "WORKFORCE_DUTY_RECONCILIATION_CONFLICT"
_DUTY_RECONCILIATION_CONFLICT_MESSAGE = (
    "Duty location conflicts with recorded attendance or scheduled memberships."
)


def _next_shift_boundary_after(
    db: Session, after: datetime, timezone: str = "Asia/Dubai"
) -> datetime | None:
    """First configured Dubai shift boundary strictly after ``after``.

    ``after`` and the return value are both UTC-naive. A shift starting
    exactly at ``after`` has already started and is never returned - the
    caller's whole point is to preserve it.  ``None`` means no shift is
    configured at all, so no boundary can be invented.
    """
    boundaries = _shift_boundary_times(db)
    if not boundaries:
        return None
    zone = ZoneInfo(timezone)
    local = _utc_aware(after).astimezone(zone)
    later_today = sorted(t for t in boundaries if t > local.time())
    if later_today:
        boundary_local = datetime.combine(local.date(), later_today[0], tzinfo=zone)
    else:
        boundary_local = datetime.combine(
            local.date() + timedelta(days=1), min(boundaries), tzinfo=zone
        )
    return _utc_naive(boundary_local)


def _redirect_waiting_move(
    db: Session,
    waiting: WorkCrewMembership,
    crew: WorkCrew,
    *,
    current_user: User | None,
) -> None:
    """Send a move that has not taken effect yet to another crew."""
    before = {"crew_id": waiting.crew_id}
    waiting.crew_id = crew.id
    waiting.updated_by_user_id = _actor_id(db, current_user, None)
    _audit(
        db,
        action="workforce.membership.redirected",
        entity_type="work_crew_membership",
        entity_id=waiting.id,
        actor=_actor_label(current_user, None),
        before=before,
        after={"crew_id": crew.id},
    )
    _enqueue_evaluation(
        db,
        employee_id=waiting.employee_id,
        starts_at=waiting.effective_from,
        ends_at=waiting.effective_to or waiting.effective_from + timedelta(days=1),
        reason_code="CREW_MEMBERSHIP_CHANGED",
    )


def reconcile_duty_crew_membership(
    db: Session,
    *,
    employee_id: str,
    effective_at: datetime,
    current_user: User | None = None,
) -> None:
    """Move an already-enrolled employee's crew membership to match their duty unit.

    A duty-unit edit (through ``employee_service.update_employee`` or
    ``duty_service.transfer``) changes ``Employee.duty_unit``/``duty_post`` but
    never touched ``WorkCrewMembership`` on its own, so shift generation kept
    following the OLD crew (wrong shifts) while the duty hierarchy on those
    cases followed the NEW unit (wrong Company/Office mix). This closes that
    gap at its source: the scheduler, the employee PATCH route, and the duty
    transfer service all call this after staging the unit change.

    Scope is strictly this site's seeded mapping
    (``workforce_seed_service.DUTY_UNIT_TO_CREW``): a blank/unmapped duty
    unit, an employee with no currently effective membership, or a membership
    in a crew outside the mapping (a hand-managed custom rotation) is left
    untouched - this synchronizes existing enrollment, it does not enroll
    unscheduled staff or redefine custom scheduling.

    An already-started shift is a historical fact: the move takes effect at
    the first configured Dubai shift boundary strictly after ``effective_at``,
    never earlier. Recorded attendance evidence (adjustments, punch
    allocations, or evaluations built from punches) on a future case, and a
    conflicting future membership already scheduled for this employee, both
    block the move with ``ConflictError`` instead of being silently
    overwritten; the caller's transaction rolls back and nothing is lost.

    An earlier move still waiting for its boundary is redirected instead: a
    choice corrected before the next shift leaves no trace of the wrong crew.
    """
    from app.core.duty import schedule_unit
    from app.services.workforce_seed_service import DUTY_UNIT_TO_CREW

    employee = db.get(Employee, employee_id)
    if employee is None or employee.status.lower() not in {s.lower() for s in WORKING_STATUSES}:
        return
    unit = (employee.duty_unit or "").strip()
    if not unit:
        return
    dest_code = DUTY_UNIT_TO_CREW.get(schedule_unit(unit, employee.works_with))
    if dest_code is None:
        return

    effective_at_n = _utc_naive(effective_at)

    def _current_membership() -> WorkCrewMembership | None:
        return db.scalar(
            select(WorkCrewMembership).where(
                WorkCrewMembership.employee_id == employee_id,
                WorkCrewMembership.effective_from <= effective_at_n,
                or_(
                    WorkCrewMembership.effective_to.is_(None),
                    WorkCrewMembership.effective_to > effective_at_n,
                ),
            )
        )

    def _waiting_move(current: WorkCrewMembership) -> WorkCrewMembership | None:
        if current.effective_to is None or current.end_reason != _DUTY_MOVE_REASON:
            return None
        return db.scalar(
            select(WorkCrewMembership)
            .join(WorkCrew, WorkCrew.id == WorkCrewMembership.crew_id)
            .where(
                WorkCrewMembership.employee_id == employee_id,
                WorkCrewMembership.effective_from == current.effective_to,
                WorkCrew.code.in_(DUTY_UNIT_TO_CREW.values()),
            )
        )

    current = _current_membership()
    if current is None:
        return
    current_crew = db.get(WorkCrew, current.crew_id)
    if current_crew is None or current_crew.code not in DUTY_UNIT_TO_CREW.values():
        return
    waiting = _waiting_move(current)
    heading_crew = db.get(WorkCrew, waiting.crew_id) if waiting is not None else current_crew
    if heading_crew is not None and heading_crew.code == dest_code:
        return

    acquire_schedule_write_lock(db)
    # Recheck under the write lock: a concurrent writer may have already
    # reconciled or ended this membership since the read above.
    current = _current_membership()
    if current is None:
        return
    current_crew = db.get(WorkCrew, current.crew_id)
    if current_crew is None or current_crew.code not in DUTY_UNIT_TO_CREW.values():
        return

    dest_crew = db.scalar(select(WorkCrew).where(WorkCrew.code == dest_code))
    if dest_crew is None:
        raise NotFoundError("WORKFORCE_CREW_NOT_FOUND", "Crew was not found.")
    if not dest_crew.active:
        raise ValidationFailedError("WORKFORCE_CREW_INACTIVE", "Crew is retired.")
    waiting = _waiting_move(current)
    # The membership this move replaces: its crew's coming cases go with it.
    replaced = waiting or current
    if dest_crew.id == replaced.crew_id:
        return

    boundary = (
        waiting.effective_from
        if waiting is not None
        else _next_shift_boundary_after(db, effective_at_n)
    )
    if boundary is None:
        return

    original_effective_to = replaced.effective_to
    if waiting is None and original_effective_to is not None:
        successor = db.scalar(
            select(WorkCrewMembership)
            .where(
                WorkCrewMembership.employee_id == employee_id,
                WorkCrewMembership.id != current.id,
                WorkCrewMembership.effective_from > current.effective_from,
            )
            .order_by(WorkCrewMembership.effective_from)
        )
        if successor is not None:
            if successor.effective_from == boundary and successor.crew_id == dest_crew.id:
                return
            raise ConflictError(
                _DUTY_RECONCILIATION_CONFLICT_CODE, _DUTY_RECONCILIATION_CONFLICT_MESSAGE
            )
        if original_effective_to <= boundary:
            # An already-bounded schedule that ends at/before the new
            # boundary is an intentional gap - fill it in, don't extend it.
            return

    old_crew_code = db.get_one(WorkCrew, replaced.crew_id).code
    case_query = select(AttendanceCase).where(
        AttendanceCase.employee_id == employee_id,
        AttendanceCase.crew_code_snapshot == old_crew_code,
        AttendanceCase.shift_occurrence_id.is_not(None),
        AttendanceCase.duty_cover_id.is_(None),
        AttendanceCase.scheduled_start_at >= boundary,
        AttendanceCase.scheduled_start_at > effective_at_n,
    )
    if original_effective_to is not None:
        case_query = case_query.where(AttendanceCase.scheduled_start_at < original_effective_to)
    candidate_cases = list(db.scalars(case_query))
    case_ids = [case.id for case in candidate_cases]
    if case_ids:
        has_adjustment = db.scalar(
            select(AttendanceAdjustment.id)
            .where(AttendanceAdjustment.attendance_case_id.in_(case_ids))
            .limit(1)
        )
        has_assignment = db.scalar(
            select(AttendancePunchAssignment.punch_id)
            .where(AttendancePunchAssignment.attendance_case_id.in_(case_ids))
            .limit(1)
        )
        evaluation_ids = list(
            db.scalars(
                select(AttendanceEvaluation.id).where(
                    AttendanceEvaluation.attendance_case_id.in_(case_ids)
                )
            )
        )
        has_punch_source = (
            db.scalar(
                select(AttendanceEvaluationPunchSource.evaluation_id)
                .where(AttendanceEvaluationPunchSource.evaluation_id.in_(evaluation_ids))
                .limit(1)
            )
            if evaluation_ids
            else None
        )
        if has_adjustment is not None or has_assignment is not None or has_punch_source is not None:
            raise ConflictError(
                _DUTY_RECONCILIATION_CONFLICT_CODE, _DUTY_RECONCILIATION_CONFLICT_MESSAGE
            )

    if waiting is not None:
        _redirect_waiting_move(db, waiting, dest_crew, current_user=current_user)
        new_membership = waiting
    else:
        scope = organization_scope()
        end_crew_membership(
            db,
            scope=scope,
            crew_id=current.crew_id,
            membership_id=current.id,
            if_match=row_etag(current),
            effective_to=boundary,
            end_reason=_DUTY_MOVE_REASON,
            current_user=current_user,
        )
        db.flush()
        new_membership = create_crew_membership(
            db,
            scope=scope,
            if_match=crew_membership_collection_etag(
                _visible_crew_memberships(db, crew_id=dest_crew.id, scope=scope)
            ),
            employee_id=employee_id,
            crew_id=dest_crew.id,
            effective_from=boundary,
            effective_to=original_effective_to,
            current_user=current_user,
        )
    db.flush()

    if case_ids:
        assignments = db.scalars(
            select(AttendancePunchAssignment).where(
                AttendancePunchAssignment.attendance_case_id.in_(case_ids)
            )
        ).all()
        adjustments = db.scalars(
            select(AttendanceAdjustment).where(
                AttendanceAdjustment.attendance_case_id.in_(case_ids)
            )
        ).all()
        evaluations = db.scalars(
            select(AttendanceEvaluation).where(
                AttendanceEvaluation.attendance_case_id.in_(case_ids)
            )
        ).all()
        for row in [*assignments, *adjustments, *evaluations]:
            db.delete(row)
        for case in candidate_cases:
            db.delete(case)
        db.flush()

    department = (employee.department or "").strip() or None
    to_post = (employee.duty_post or "").strip() or None
    latest_event = db.scalar(
        select(DutyAssignmentEvent)
        .where(
            DutyAssignmentEvent.employee_id == employee_id,
            DutyAssignmentEvent.effective_at <= boundary,
        )
        .order_by(DutyAssignmentEvent.effective_at.desc(), DutyAssignmentEvent.id.desc())
    )
    matches = (
        latest_event is not None
        and latest_event.to_department == department
        and latest_event.to_unit == unit
        and latest_event.to_post == to_post
    )
    if not matches:
        db.add(
            DutyAssignmentEvent(
                employee_id=employee_id,
                event_type="manual_change",
                from_department=None,
                from_unit=None,
                from_post=None,
                to_department=department,
                to_unit=unit,
                to_post=to_post,
                effective_at=boundary,
                actor_user_id=new_membership.created_by_user_id,
                reason="Workforce duty location reconciliation",
            )
        )
        db.flush()


def create_shift_override(
    db: Session,
    *,
    scope: WorkforceScope,
    employee_id: str,
    assignment_kind: Literal["work", "off"],
    reason_kind: Literal[
        "swap", "training", "temporary_duty", "exceptional_work", "exceptional_off", "other"
    ],
    starts_at: datetime,
    ends_at: datetime,
    reason: str,
    shift_definition_id: int | None = None,
    crew_id: int | None = None,
    department: str | None = None,
    duty_unit: str | None = None,
    duty_post: str | None = None,
    correlation_id: str | None = None,
    current_user: User | None = None,
    actor_user_id: int | None = None,
) -> WorkShiftOverride:
    """Create one non-swap, non-contradictory dated exception."""

    employee_in_scope(db, scope=scope, employee_id=employee_id)
    starts = _utc_naive(starts_at)
    ends = _utc_naive(ends_at)
    acquire_schedule_write_lock(db)
    normalized_reason = _validate_shift_override(
        db,
        assignment_kind=assignment_kind,
        reason_kind=reason_kind,
        starts_at=starts,
        ends_at=ends,
        reason=reason,
        shift_definition_id=shift_definition_id,
        department=department,
        duty_unit=duty_unit,
        duty_post=duty_post,
        allow_swap=False,
    )
    _assert_no_active_shift_override_overlap(
        db, employee_id=employee_id, starts_at=starts, ends_at=ends
    )
    override = WorkShiftOverride(
        employee_id=employee_id,
        assignment_kind=assignment_kind,
        reason_kind=reason_kind,
        starts_at=starts,
        ends_at=ends,
        shift_definition_id=shift_definition_id,
        crew_id=crew_id,
        department=department,
        duty_unit=duty_unit,
        duty_post=duty_post,
        correlation_id=correlation_id,
        reason=normalized_reason,
        created_by_user_id=_actor_id(db, current_user, actor_user_id),
    )
    db.add(override)
    db.flush()
    _audit_created_shift_override(
        db,
        override=override,
        current_user=current_user,
        actor_user_id=actor_user_id,
    )
    _enqueue_shift_override_evaluation(db, override=override)
    return override


def create_shift_swap(
    db: Session,
    *,
    scope: WorkforceScope,
    from_employee_id: str,
    to_employee_id: str,
    starts_at: datetime,
    ends_at: datetime,
    shift_definition_id: int,
    reason: str,
    current_user: User | None = None,
    actor_user_id: int | None = None,
) -> tuple[WorkShiftOverride, WorkShiftOverride, str]:
    """Atomically create the surrendered-off and acquired-work swap legs."""

    employee_in_scope(db, scope=scope, employee_id=from_employee_id)
    employee_in_scope(db, scope=scope, employee_id=to_employee_id)
    starts = _utc_naive(starts_at)
    ends = _utc_naive(ends_at)
    if from_employee_id == to_employee_id:
        raise ValueError("shift swap requires two different employees")
    acquire_schedule_write_lock(db)
    normalized_reason = _validate_shift_override(
        db,
        assignment_kind="off",
        reason_kind="swap",
        starts_at=starts,
        ends_at=ends,
        reason=reason,
        shift_definition_id=None,
        department=None,
        duty_unit=None,
        duty_post=None,
        allow_swap=True,
    )
    _validate_shift_override(
        db,
        assignment_kind="work",
        reason_kind="swap",
        starts_at=starts,
        ends_at=ends,
        reason=normalized_reason,
        shift_definition_id=shift_definition_id,
        department=None,
        duty_unit=None,
        duty_post=None,
        allow_swap=True,
    )
    _assert_no_active_shift_override_overlap(
        db, employee_id=from_employee_id, starts_at=starts, ends_at=ends
    )
    _assert_no_active_shift_override_overlap(
        db, employee_id=to_employee_id, starts_at=starts, ends_at=ends
    )

    correlation_id = uuid4().hex
    actor_id = _actor_id(db, current_user, actor_user_id)
    off = WorkShiftOverride(
        employee_id=from_employee_id,
        assignment_kind="off",
        reason_kind="swap",
        starts_at=starts,
        ends_at=ends,
        shift_definition_id=None,
        correlation_id=correlation_id,
        reason=normalized_reason,
        created_by_user_id=actor_id,
    )
    work = WorkShiftOverride(
        employee_id=to_employee_id,
        assignment_kind="work",
        reason_kind="swap",
        starts_at=starts,
        ends_at=ends,
        shift_definition_id=shift_definition_id,
        correlation_id=correlation_id,
        reason=normalized_reason,
        created_by_user_id=actor_id,
    )
    db.add_all((off, work))
    db.flush()
    for override in (off, work):
        _audit_created_shift_override(
            db,
            override=override,
            current_user=current_user,
            actor_user_id=actor_user_id,
        )
        _enqueue_shift_override_evaluation(db, override=override)
    return off, work, correlation_id


def cancel_shift_override(
    db: Session,
    *,
    scope: WorkforceScope,
    override_id: int,
    if_match: str | None,
    current_user: User | None = None,
    actor_user_id: int | None = None,
    now: datetime | None = None,
    friday_roster_revision: bool = False,
) -> WorkShiftOverride:
    """Audit-cancel an override; never remove a historical row."""

    override = db.get(WorkShiftOverride, override_id)
    if override is None:
        raise NotFoundError("WORKFORCE_OVERRIDE_NOT_FOUND", "Shift override was not found.")
    employee_in_scope(db, scope=scope, employee_id=override.employee_id)
    require_if_match(if_match, row_etag(override))
    if not friday_roster_revision and (override.correlation_id or "").startswith(
        FRIDAY_ROSTER_CORRELATION_PREFIX
    ):
        raise ConflictError(
            "FRIDAY_ATTENDANCE_CONFLICT",
            "Revise the issued Friday roster to change this shift.",
        )
    if override.cancelled_at is not None:
        raise ValueError("shift override is already cancelled")
    cancelled = _utc_naive(now) if now is not None else _now()
    override.cancelled_at = cancelled
    override.cancelled_by_user_id = _actor_id(db, current_user, actor_user_id)
    _audit(
        db,
        action="workforce.override.cancelled",
        entity_type="work_shift_override",
        entity_id=override.id,
        actor=_actor_label(current_user, actor_user_id),
        before={"cancelled_at": None},
        after={"cancelled_at": cancelled},
    )
    _enqueue_evaluation(
        db,
        employee_id=override.employee_id,
        starts_at=override.starts_at,
        ends_at=override.ends_at,
        reason_code="SHIFT_OVERRIDE_CANCELLED",
    )
    return override


def create_staffing_requirement(
    db: Session,
    *,
    scope: WorkforceScope,
    scope_kind: Literal["department", "duty_unit", "duty_post"],
    department: str | None,
    duty_unit: str | None,
    duty_post: str | None,
    minimum_headcount: int,
    effective_from: date,
    effective_to: date | None = None,
    shift_definition_id: int | None = None,
    current_user: User | None = None,
    actor_user_id: int | None = None,
) -> WorkStaffingRequirement:
    """Create a draft target, rejecting same-scope effective conflicts."""

    if not allows_hierarchy(
        scope,
        department=department,
        duty_unit=duty_unit,
        duty_post=duty_post,
    ):
        raise AppError(
            "FORBIDDEN",
            "Requested filter is outside workforce scope.",
            http_status=403,
        )
    if minimum_headcount < 0:
        raise ValueError("minimum_headcount must be non-negative")
    if effective_to is not None and effective_to <= effective_from:
        raise ValueError("staffing effective window must be half-open and non-empty")
    # A department target names a department; a unit or post target names its own
    # levels and may leave the department unrecorded.
    expected_hierarchy = {
        "department": (department is not None, duty_unit is None, duty_post is None),
        "duty_unit": (True, duty_unit is not None, duty_post is None),
        "duty_post": (True, duty_unit is not None, duty_post is not None),
    }
    if scope_kind not in expected_hierarchy or not all(expected_hierarchy[scope_kind]):
        raise ValueError("staffing requirement hierarchy does not match scope_kind")
    candidates = list(
        db.scalars(
            select(WorkStaffingRequirement).where(
                WorkStaffingRequirement.scope_kind == scope_kind,
                WorkStaffingRequirement.department == department,
                WorkStaffingRequirement.duty_unit == duty_unit,
                WorkStaffingRequirement.duty_post == duty_post,
                WorkStaffingRequirement.shift_definition_id == shift_definition_id,
            )
        )
    )
    if any(
        _overlaps(
            datetime.combine(row.effective_from, datetime.min.time()),
            datetime.combine(row.effective_to, datetime.min.time()) if row.effective_to else None,
            datetime.combine(effective_from, datetime.min.time()),
            datetime.combine(effective_to, datetime.min.time()) if effective_to else None,
        )
        for row in candidates
    ):
        raise ValueError("staffing requirement effective window overlap")
    requirement = WorkStaffingRequirement(
        scope_kind=scope_kind,
        department=department,
        duty_unit=duty_unit,
        duty_post=duty_post,
        shift_definition_id=shift_definition_id,
        minimum_headcount=minimum_headcount,
        effective_from=effective_from,
        effective_to=effective_to,
        created_by_user_id=_actor_id(db, current_user, actor_user_id),
    )
    db.add(requirement)
    db.flush()
    _audit(
        db,
        action="workforce.staffing_requirement.created",
        entity_type="work_staffing_requirement",
        entity_id=requirement.id,
        actor=_actor_label(current_user, actor_user_id),
        after={
            "scope_kind": scope_kind,
            "department": department,
            "duty_unit": duty_unit,
            "duty_post": duty_post,
            "shift_definition_id": shift_definition_id,
            "minimum_headcount": minimum_headcount,
            "effective_from": effective_from,
            "effective_to": effective_to,
        },
    )
    return requirement


def approve_staffing_requirement(
    db: Session,
    *,
    scope: WorkforceScope,
    requirement_id: int,
    if_match: str | None,
    current_user: User | None = None,
    actor_user_id: int | None = None,
    now: datetime | None = None,
) -> WorkStaffingRequirement:
    """Approve an unchanged draft with an optional If-Match timestamp."""

    requirement = db.get(WorkStaffingRequirement, requirement_id)
    if requirement is None:
        raise NotFoundError(
            "WORKFORCE_REQUIREMENT_NOT_FOUND", "Staffing requirement was not found."
        )
    if not allows_hierarchy(
        scope,
        department=requirement.department,
        duty_unit=requirement.duty_unit,
        duty_post=requirement.duty_post,
    ):
        raise AppError(
            "FORBIDDEN",
            "Requested filter is outside workforce scope.",
            http_status=403,
        )
    require_if_match(if_match, row_etag(requirement))
    if requirement.approved_at is not None:
        raise ValueError("staffing requirement is already approved")
    approved_at = _utc_naive(now) if now is not None else _now()
    requirement.approved_by_user_id = _actor_id(db, current_user, actor_user_id)
    requirement.approved_at = approved_at
    _audit(
        db,
        action="workforce.staffing_requirement.approved",
        entity_type="work_staffing_requirement",
        entity_id=requirement.id,
        actor=_actor_label(current_user, actor_user_id),
        before={"approved_at": None},
        after={"approved_at": approved_at},
    )
    return requirement


def _resolve_home_assignment(
    db: Session, *, employee_id: str, instant: datetime
) -> AssignmentResolution:
    override = db.scalar(
        select(WorkShiftOverride)
        .where(
            WorkShiftOverride.employee_id == employee_id,
            WorkShiftOverride.cancelled_at.is_(None),
            WorkShiftOverride.starts_at <= instant,
            WorkShiftOverride.ends_at > instant,
        )
        .order_by(WorkShiftOverride.created_at.desc(), WorkShiftOverride.id.desc())
    )
    if override is not None:
        if override.assignment_kind == "off":
            return AssignmentResolution("off", None, "SHIFT_OVERRIDE_OFF", override)
        occurrence = None
        if override.crew_id is not None:
            occurrence = db.scalar(
                select(WorkShiftOccurrence).where(
                    WorkShiftOccurrence.crew_id == override.crew_id,
                    WorkShiftOccurrence.starts_at == override.starts_at,
                    WorkShiftOccurrence.ends_at == override.ends_at,
                    WorkShiftOccurrence.shift_definition_id == override.shift_definition_id,
                )
            )
        return AssignmentResolution("scheduled", occurrence, "SHIFT_OVERRIDE_WORK", override)

    membership = db.scalar(
        select(WorkCrewMembership)
        .where(
            WorkCrewMembership.employee_id == employee_id,
            WorkCrewMembership.effective_from <= instant,
            or_(
                WorkCrewMembership.effective_to.is_(None),
                WorkCrewMembership.effective_to > instant,
            ),
        )
        .order_by(WorkCrewMembership.effective_from.desc(), WorkCrewMembership.id.desc())
    )
    if membership is None:
        return AssignmentResolution("unknown", None, "NO_CREW_MEMBERSHIP")
    schedule = db.scalar(
        select(WorkCrewSchedule)
        .where(
            WorkCrewSchedule.crew_id == membership.crew_id,
            WorkCrewSchedule.effective_from <= instant,
            or_(
                WorkCrewSchedule.effective_to.is_(None),
                WorkCrewSchedule.effective_to > instant,
            ),
        )
        .order_by(WorkCrewSchedule.effective_from.desc(), WorkCrewSchedule.version.desc())
    )
    if schedule is None:
        return AssignmentResolution("unknown", None, "NO_CREW_SCHEDULE")
    pattern = db.get(WorkRotationPattern, schedule.pattern_id)
    if pattern is None or pattern.cycle_minutes <= 0:
        return AssignmentResolution("unknown", None, "NO_CREW_SCHEDULE")
    cycle = timedelta(minutes=pattern.cycle_minutes)
    cycle_start = schedule.anchor_at + floor((instant - schedule.anchor_at) / cycle) * cycle
    phase: tuple[datetime, datetime, WorkShiftDefinition] | None = None
    for step, shift in _pattern_steps(db, pattern.id):
        starts_at = cycle_start + timedelta(minutes=step.start_offset_minutes)
        ends_at = starts_at + timedelta(minutes=shift.duration_minutes)
        if starts_at <= instant < ends_at:
            phase = (starts_at, ends_at, shift)
            break
    if phase is None:
        return AssignmentResolution("off", None, "CREW_SCHEDULE_OFF")
    starts_at, ends_at, shift = phase
    from app.services.office_holidays import HOLIDAY_REASON, is_office_holiday
    from app.services.workforce_seed_service import SHIFT_OFFICE

    if shift.code == SHIFT_OFFICE:
        day = _utc_aware(starts_at).astimezone(ZoneInfo(pattern.timezone)).date()
        crew = db.get(WorkCrew, membership.crew_id)
        if crew is not None and is_office_holiday(db, day, shift.code, crew.code):
            return AssignmentResolution("off", None, HOLIDAY_REASON)
    occurrence = db.scalar(
        select(WorkShiftOccurrence).where(
            WorkShiftOccurrence.crew_id == membership.crew_id,
            WorkShiftOccurrence.starts_at == starts_at,
            WorkShiftOccurrence.ends_at == ends_at,
            WorkShiftOccurrence.shift_definition_id == shift.id,
        )
    )
    if occurrence is None:
        return AssignmentResolution("unknown", None, "NO_SCHEDULED_OCCURRENCE")
    return AssignmentResolution(
        "scheduled", occurrence, starts_at=occurrence.starts_at, ends_at=occurrence.ends_at
    )


def resolve_assignment(db: Session, *, employee_id: str, at: datetime) -> AssignmentResolution:
    """Resolve the effective schedule at an instant independently of punch evidence."""
    instant = _utc_naive(at)
    home = _resolve_home_assignment(db, employee_id=employee_id, instant=instant)
    home_start = home.override.starts_at if home.override is not None else home.starts_at
    home_end = home.override.ends_at if home.override is not None else home.ends_at
    cover_schedule = workforce_cover_schedule
    day = cover_schedule.site_day(instant)
    begins = min(cover_schedule.day_start(day), home_start or instant)
    ends = cover_schedule.day_start(day + timedelta(days=1))
    covers = cover_schedule.covers_between(
        db, starts_at=begins, ends_at=max(ends, home_end or instant), employee_id=employee_id
    ).get(employee_id, ())
    off_cover = None
    for cover in covers:
        if cover.mode == "partial":
            if (
                home.presence == "scheduled"
                and home_start is not None
                and home_end is not None
                and (
                    slice_window := cover_schedule.replacement_shift_window(
                        cover, home_start, home_end
                    )
                )
                is not None
                and slice_window[0] <= instant < slice_window[1]
            ):
                return AssignmentResolution(
                    "scheduled",
                    home.occurrence,
                    home.reason_code,
                    home.override,
                    cover,
                    home_start,
                    home_end,
                )
            continue
        duties = list(
            iter_replacement_duties(
                db,
                cover=cover,
                starts_at=min(instant, home_start or instant),
                ends_at=max(instant + timedelta(microseconds=1), home_end or instant),
                longest_shift=longest_shift_duration(db)
                if cover.crew_id is not None
                else timedelta(),
            )
        )
        for duty in duties:
            if duty.starts_at <= instant < duty.ends_at:
                occurrence = (
                    db.scalar(
                        select(WorkShiftOccurrence).where(
                            WorkShiftOccurrence.crew_id == cover.crew_id,
                            WorkShiftOccurrence.starts_at == duty.plan.starts_at,
                        )
                    )
                    if duty.plan is not None
                    else None
                )
                return AssignmentResolution(
                    "scheduled",
                    occurrence,
                    "DUTY_COVER_REPLACEMENT",
                    cover=cover,
                    starts_at=duty.starts_at,
                    ends_at=duty.ends_at,
                )
        if cover.starts_at <= instant < cover.ends_at or (
            home_start is not None
            and home_end is not None
            and cover_schedule.replacement_suppresses_home(
                cover,
                home_start,
                home_end,
                receiving_windows=((duty.starts_at, duty.ends_at) for duty in duties),
            )
        ):
            off_cover = cover
    return (
        AssignmentResolution("off", None, "DUTY_COVER_OFF", cover=off_cover)
        if off_cover is not None
        else home
    )


__all__ = [
    "AssignmentResolution",
    "CrewShiftPlan",
    "acquire_schedule_write_lock",
    "approve_staffing_requirement",
    "cancel_shift_override",
    "create_crew_membership",
    "create_crew_schedule",
    "create_shift_override",
    "create_shift_swap",
    "create_staffing_requirement",
    "crew_membership_collection_etag",
    "crew_schedule_collection_etag",
    "end_crew_membership",
    "generate_occurrences",
    "is_shift_boundary",
    "iter_crew_shift_plans",
    "reconcile_duty_crew_membership",
    "replace_crew_schedule",
    "resolve_assignment",
]
