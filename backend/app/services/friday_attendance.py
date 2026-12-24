"""Translate issued Friday duty into standalone attendance assignments."""

from __future__ import annotations

from collections.abc import Collection, Iterator
from datetime import UTC, date, datetime, time, timedelta
from typing import TYPE_CHECKING

from sqlalchemy import Select, and_, func, or_, select, true
from sqlalchemy.orm import Session

from app.api.errors import ConflictError
from app.core.attendance_verdict import NON_ATTENDANCE_SHIFT_CODES
from app.core.clock import ORGANIZATION_TIMEZONE
from app.db.models import Employee
from app.db.workforce_models import (
    AttendanceCase,
    WorkCrew,
    WorkCrewMembership,
    WorkShiftDefinition,
    WorkShiftOccurrence,
    WorkShiftOverride,
)
from app.schemas.employee import WORKING_STATUSES
from app.services import training_absence
from app.services import workforce_cover_schedule as cover_schedule
from app.services import workforce_schedule_service as schedules
from app.services.attendance_correction_service import active_corrections
from app.services.workforce_access_service import organization_scope
from app.services.workforce_etag import row_etag
from app.services.workforce_seed_service import (
    DUTY_UNIT_TO_CREW,
    OFFICE_CREW_CODE,
    SHIFT_FRIDAY_DUTY,
)

if TYPE_CHECKING:
    from app.schemas.friday_duty import FridayPerson

FRIDAY_START = time(7)
FRIDAY_END = time(11, 30)
OFFICE_UNIT = next(unit for unit, code in DUTY_UNIT_TO_CREW.items() if code == OFFICE_CREW_CODE)
_WORKING_STATUSES = frozenset(status.lower() for status in WORKING_STATUSES)


def _utc_naive(value: datetime) -> datetime:
    return value if value.tzinfo is None else value.astimezone(UTC).replace(tzinfo=None)


def friday_window(day: date) -> tuple[datetime, datetime]:
    """Half-open office duty interval, stored in naive UTC."""
    return (
        _utc_naive(datetime.combine(day, FRIDAY_START, tzinfo=ORGANIZATION_TIMEZONE)),
        _utc_naive(datetime.combine(day, FRIDAY_END, tzinfo=ORGANIZATION_TIMEZONE)),
    )


def _conflict(employee_id: str) -> ConflictError:
    return ConflictError(
        "FRIDAY_ATTENDANCE_CONFLICT",
        "Friday duty conflicts with an existing shift or attendance case.",
        employee_id=employee_id,
    )


def _shift_definition(db: Session, duration_minutes: int) -> WorkShiftDefinition:
    shift = db.scalar(
        select(WorkShiftDefinition).where(WorkShiftDefinition.code == SHIFT_FRIDAY_DUTY)
    )
    if shift is None:
        # Old and fresh installs need neither a seeded office shift nor a Friday
        # step on the office crew's rotation. Only explicit work uses this shift.
        shift = WorkShiftDefinition(
            code=SHIFT_FRIDAY_DUTY,
            start_local_time=FRIDAY_START,
            duration_minutes=duration_minutes,
        )
        db.add(shift)
        db.flush()
    elif shift.start_local_time != FRIDAY_START or shift.duration_minutes != duration_minutes:
        raise ConflictError(
            "FRIDAY_ATTENDANCE_CONFLICT", "The configured Friday attendance shift has other hours."
        )
    return shift


def _location(row: FridayPerson) -> tuple[str | None, str | None]:
    # A paper branch is a display label, not an organizational access boundary.
    return row.department or None, row.post or None


def regular_assignments(
    db: Session, employee_ids: Collection[str], starts: datetime, ends: datetime
) -> Iterator[tuple[str, datetime, datetime]]:
    """Use the same occurrence-time membership for proposals and the locked issue check."""
    membership = WorkCrewMembership
    shift = WorkShiftOccurrence
    query = (
        select(membership.employee_id, shift.starts_at, shift.ends_at)
        .join(shift, shift.crew_id == membership.crew_id)
        .join(WorkShiftDefinition, WorkShiftDefinition.id == shift.shift_definition_id)
        .where(
            membership.employee_id.in_(employee_ids),
            membership.effective_from <= shift.starts_at,
            or_(membership.effective_to.is_(None), membership.effective_to > shift.starts_at),
            shift.starts_at < ends,
            shift.ends_at > starts,
            WorkShiftDefinition.code.not_in(NON_ATTENDANCE_SHIFT_CODES),
        )
    )
    yield from db.execute(query).tuples()


def replaced_fridays(
    db: Session, employee_ids: Collection[str], days: Collection[date]
) -> set[tuple[date, str]]:
    """Fridays a replacement posting takes over, even when that post rests on the day."""
    if not employee_ids or not days:
        return set()
    wanted = set(employee_ids)
    covers = cover_schedule.covers_between(
        db,
        starts_at=cover_schedule.day_start(min(days)),
        ends_at=cover_schedule.day_start(max(days) + timedelta(days=1)),
        mode="replacement",
    )
    longest = schedules.longest_shift_duration(db) if covers else timedelta()
    result = set()
    for employee_id in wanted & covers.keys():
        for day in days:
            starts, ends = friday_window(day)
            if any(
                cover_schedule.replacement_suppresses_home(
                    cover,
                    starts,
                    ends,
                    receiving_windows=(
                        (duty.starts_at, duty.ends_at)
                        for duty in schedules.iter_replacement_duties(
                            db, cover=cover, starts_at=starts, ends_at=ends, longest_shift=longest
                        )
                    ),
                )
                for cover in covers[employee_id]
            ):
                result.add((day, employee_id))
    return result


def cancelled_friday_overrides() -> Select[int]:
    """Duties a manager took off a recorded Friday. Their cases must stay hidden."""
    return select(WorkShiftOverride.id).where(
        WorkShiftOverride.correlation_id.startswith(schedules.FRIDAY_ROSTER_CORRELATION_PREFIX),
        WorkShiftOverride.cancelled_at.is_not(None),
    )


def sync_friday(
    db: Session, day: date, rows: list[FridayPerson], actor_id: int, *, recording: bool = False
) -> list[int]:
    """Stage a finalized roster inside the caller's issuance transaction.

    The caller checks the Friday, eligibility and deadline. No draft calls this.
    Keep unchanged assignments and cancel superseded ones with audit. Before the
    shift no case may exist. Once the Friday has passed (``recording``), taking
    someone off duty hides their case with its evidence, and putting them back
    restores it. Return the restored case ids for the caller to evaluate.
    """
    starts, ends = friday_window(day)
    correlation = f"{schedules.FRIDAY_ROSTER_CORRELATION_PREFIX}{day.isoformat()}"
    desired = {row.employee_id: row for row in rows if row.status == "work"}
    # Leave excuses a recorded duty; only a manager takes someone off it.
    excused = {
        row.employee_id
        for row in rows
        if recording and row.status in ("annual", "leave") and row.edit.working is not False
    }
    schedules.acquire_schedule_write_lock(db)
    previous = {
        row.employee_id: row
        for row in db.scalars(
            select(WorkShiftOverride).where(
                WorkShiftOverride.correlation_id == correlation,
                WorkShiftOverride.cancelled_at.is_(None),
            )
        )
    }
    superseded = {
        employee_id: row
        for employee_id, row in previous.items()
        if (employee_id not in desired and employee_id not in excused)
        # A post changed since then must not rewrite where a past duty was worked.
        or (not recording and (row.department, row.duty_post) != _location(desired[employee_id]))
    }
    replacements = {
        employee_id: row
        for employee_id, row in desired.items()
        if employee_id not in previous or employee_id in superseded
    }
    if superseded:
        cases = db.scalars(
            select(AttendanceCase).where(
                AttendanceCase.shift_override_id.in_([row.id for row in superseded.values()])
            )
        ).all()
        if cases and not recording:
            raise _conflict(cases[0].employee_id)
        # A person's correction outranks a roster edit; it is withdrawn first.
        corrections = active_corrections(db, [case.id for case in cases])
        for case in cases:
            if case.id in corrections:
                raise ConflictError(
                    "FRIDAY_CORRECTION_CONFLICT",
                    "Withdraw this person's attendance correction before taking them off duty.",
                    employee_id=case.employee_id,
                )
            case.cover_suppressed = True
        # A hidden duty is no longer evidence, so a course day it called absent
        # is settled again. Restoring the duty evaluates it afresh.
        for employee_id in {case.employee_id for case in cases}:
            training_absence.settle_days(db, employee_id, day, day)
    hidden: dict[str, AttendanceCase] = {}
    if replacements:
        other_override = db.scalar(
            select(WorkShiftOverride.employee_id)
            .where(
                WorkShiftOverride.employee_id.in_(replacements),
                WorkShiftOverride.cancelled_at.is_(None),
                WorkShiftOverride.correlation_id.is_distinct_from(correlation),
                WorkShiftOverride.starts_at < ends,
                WorkShiftOverride.ends_at > starts,
            )
            .limit(1)
        )
        if other_override is not None:
            raise _conflict(other_override)
        hidden = {
            case.employee_id: case
            for case in db.scalars(
                select(AttendanceCase).where(
                    AttendanceCase.employee_id.in_(replacements),
                    AttendanceCase.scheduled_start_at == starts,
                    AttendanceCase.shift_override_id.in_(cancelled_friday_overrides()),
                )
            )
        }
        other_case = db.scalar(
            select(AttendanceCase.employee_id)
            .where(
                AttendanceCase.employee_id.in_(replacements),
                AttendanceCase.cover_suppressed.is_(False),
                AttendanceCase.scheduled_start_at < ends,
                AttendanceCase.scheduled_end_at > starts,
            )
            .limit(1)
        )
        if other_case is not None:
            raise _conflict(other_case)
        for employee_id, _, _ in regular_assignments(db, replacements.keys(), starts, ends):
            raise _conflict(employee_id)

    scope = organization_scope()
    for row in superseded.values():
        schedules.cancel_shift_override(
            db,
            scope=scope,
            override_id=row.id,
            if_match=row_etag(row),
            actor_user_id=actor_id,
            friday_roster_revision=True,
        )
    if not replacements:
        return []
    shift = _shift_definition(db, (ends - starts) // timedelta(minutes=1))
    crew_id = db.scalar(select(WorkCrew.id).where(WorkCrew.code == OFFICE_CREW_CODE))
    for person in replacements.values():
        department, post = _location(person)
        override = schedules.create_shift_override(
            db,
            scope=scope,
            employee_id=person.employee_id,
            assignment_kind="work",
            reason_kind="exceptional_work",
            starts_at=starts,
            ends_at=ends,
            reason="Issued Friday duty roster",
            shift_definition_id=shift.id,
            crew_id=crew_id,
            department=department,
            duty_unit=OFFICE_UNIT,
            duty_post=post,
            correlation_id=correlation,
            actor_user_id=actor_id,
        )
        restored = hidden.get(person.employee_id)
        if restored is not None:
            restored.shift_override_id = override.id
            restored.cover_suppressed = False
    db.flush()
    return [case.id for case in hidden.values()]


def materialize_started_fridays(
    db: Session,
    *,
    now: datetime,
    evaluation_start_at: datetime,
    retain_since: datetime,
    day: date | None = None,
) -> Iterator[AttendanceCase]:
    """Yield one new expected case at a time, never ahead of Friday's start."""
    eligible = and_(
        WorkShiftOverride.starts_at == friday_window(day)[0] if day is not None else true(),
        WorkShiftOverride.correlation_id.startswith(schedules.FRIDAY_ROSTER_CORRELATION_PREFIX),
        WorkShiftOverride.cancelled_at.is_(None),
        WorkShiftOverride.starts_at >= _utc_naive(evaluation_start_at),
        WorkShiftOverride.starts_at <= _utc_naive(now),
        WorkShiftOverride.ends_at >= _utc_naive(retain_since),
        # A recorded roster already checked who was serving that day.
        func.lower(Employee.status).in_(_WORKING_STATUSES) if day is None else true(),
        # A distinct case may have arrived since issuance (e.g. a crew move).
        # Preserve it rather than competing for the same punches or case key.
        ~select(AttendanceCase.id)
        .where(
            AttendanceCase.employee_id == WorkShiftOverride.employee_id,
            AttendanceCase.scheduled_start_at < WorkShiftOverride.ends_at,
            AttendanceCase.scheduled_end_at > WorkShiftOverride.starts_at,
            # A hidden posting no longer competes, but a hidden home case still
            # owns its start time.
            or_(AttendanceCase.cover_suppressed.is_(False), AttendanceCase.duty_cover_id.is_(None)),
        )
        .exists(),
    )
    candidates = db.scalars(
        select(WorkShiftOverride.id)
        .join(Employee, Employee.id == WorkShiftOverride.employee_id)
        .where(eligible)
        .order_by(WorkShiftOverride.starts_at, WorkShiftOverride.id)
    ).all()
    for override_id in candidates:
        # The caller can commit between yields; recheck under the writer lock.
        schedules.acquire_schedule_write_lock(db)
        source = db.execute(
            select(
                WorkShiftOverride,
                Employee.status,
                func.coalesce(WorkCrew.name_en, WorkCrew.name_ar),
            )
            .join(Employee, Employee.id == WorkShiftOverride.employee_id)
            .outerjoin(WorkCrew, WorkCrew.id == WorkShiftOverride.crew_id)
            .where(WorkShiftOverride.id == override_id, eligible)
        ).one_or_none()
        if source is None:
            continue
        override, status, crew_name = source
        # A replacement posting supersedes the home shift even when the receiving
        # shift starts later that day. Partial cover keeps the original shift.
        resolved = schedules.resolve_assignment(
            db, employee_id=override.employee_id, at=override.starts_at
        )
        if resolved.cover is not None and resolved.cover.mode == "replacement":
            continue
        case = AttendanceCase(
            employee_id=override.employee_id,
            shift_override_id=override.id,
            employee_status_snapshot=status if status.lower() in _WORKING_STATUSES else "Active",
            crew_code_snapshot=OFFICE_CREW_CODE,
            crew_name_snapshot=crew_name,
            shift_code_snapshot=SHIFT_FRIDAY_DUTY,
            department_snapshot=override.department,
            duty_unit_snapshot=override.duty_unit,
            duty_post_snapshot=override.duty_post,
            scheduled_start_at=override.starts_at,
            scheduled_end_at=override.ends_at,
            operational_date=override.starts_at.replace(tzinfo=UTC)
            .astimezone(ORGANIZATION_TIMEZONE)
            .date(),
            organization_snapshot_state="captured",
        )
        db.add(case)
        db.flush()
        yield case
