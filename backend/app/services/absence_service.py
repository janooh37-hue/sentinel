"""Absence records — the employee-facing writes for day-level absences.

An absence is a plain employee record: one ``absences`` row per day, stating a
fact about the employee the same way a sick-leave row does. The time sheet only
*reads* this table (``timesheet_service`` renders it as ``AB``); ownership of
record-side writes lives here.

Two write paths exist, deliberately separate:

- ``set_cell`` in the time sheet keeps its own add/clear, because it arbitrates
  against sheet-local overrides in the same unit of work.
- This module serves the employee record: list, range add, scoped delete, and
  the sick-leave supersede. A leave covering absent days removes those rows —
  the employee produced the paper — and returns the removed dates so the
  generation flow can announce the overwrite.
"""

from __future__ import annotations

import itertools
from collections.abc import Collection, Iterable
from dataclasses import dataclass
from datetime import date, timedelta
from typing import Final

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.api.errors import AppError, NotFoundError, ValidationFailedError
from app.core.leave_lifecycle import TRAINING_LEAVE_TYPES, canonical_status, english_part
from app.core.timesheet_codes import UNKNOWN_LEAVE, in_roster, is_void
from app.db.models import Absence, Employee, Leave, TrainingEnrolment, TrainingMissedDay, User
from app.services.workforce_scope_service import WorkforceScope, resolve_workforce_scope

#: English leave types whose record explains an absence and therefore removes it.
SUPERSEDING_LEAVE_TYPES: Final[frozenset[str]] = frozenset(
    {"Sick Leave", "Annual Leave", "Leave Permit", "Administrative Leave"}
    # A missed course day has no cover row, so it stays open to an absence.
    | {english_part(kind) for kind in TRAINING_LEAVE_TYPES.values()}
)
#: Sign-gated types: they explain an absence only once approved. A Sick Leave
#: is Pending only while its generated Leave Application awaits the signature.
_APPROVAL_GATED_TYPES: Final[frozenset[str]] = frozenset(
    {"Leave Permit", "Administrative Leave", "Sick Leave"}
)


def supersedes_absence(leave_type: str) -> bool:
    """True for a leave whose paper explains the absence days it covers.

    Bilingual labels collapse via ``english_part``; ``"Unknown"`` keeps today's
    behaviour (treated as annual leave by ``timesheet_codes.leave_code``).
    """
    english = english_part(leave_type)
    return english == UNKNOWN_LEAVE or english in SUPERSEDING_LEAVE_TYPES


@dataclass
class AddRangeResult:
    """What a range add did: the rows it created, and the days it refused.

    ``skipped_off_roster`` holds the requested days outside the employee's
    roster window (before joining / after departure) — an absence there could
    never render on a sheet, so it is reported rather than recorded.
    ``skipped_on_leave`` holds days inside a non-void leave for which
    ``supersedes_absence`` is true; the leave already explains the day, so
    absence creation is refused and reported.
    """

    created: list[Absence]
    skipped_off_roster: list[date]
    skipped_on_leave: list[date]


def _get_employee_or_404(db: Session, employee_id: str) -> Employee:
    row = db.get(Employee, employee_id)
    if row is None:
        raise NotFoundError(
            "EMPLOYEE_NOT_FOUND",
            f"Employee {employee_id!r} does not exist",
            id=employee_id,
        )
    return row


def _covers_day(employee: Employee, day: date) -> bool:
    """Same roster window the time sheet computes, narrowed to one day."""

    return in_roster(doj=employee.doj, end_date=employee.end_date, month_start=day, month_end=day)


def _days_on_leave(db: Session, employee_id: str, start: date, end: date) -> set[date]:
    """Days in ``[start, end]`` inside a live leave that supersedes absence."""
    rows = db.execute(
        select(Leave.leave_type, Leave.status, Leave.start_date, Leave.end_date).where(
            Leave.employee_id == employee_id,
            Leave.deleted_at.is_(None),
            Leave.start_date <= end,
            Leave.end_date >= start,
        )
    ).all()
    covered: set[date] = set()
    for leave_type, status, leave_start, leave_end in rows:
        if is_void(status) or not supersedes_absence(leave_type):
            continue
        if english_part(leave_type) in _APPROVAL_GATED_TYPES and canonical_status(status) != (
            "Approved"
        ):
            continue
        day = max(leave_start, start)
        while day <= min(leave_end, end):
            covered.add(day)
            day += timedelta(days=1)
    return covered


def mark_course_days(
    db: Session, employee_id: str, days: Collection[date], *, settled: bool
) -> None:
    """Tell missed course days what just happened to their absence.

    ``settled`` means a person removed it, so the course must not add it again.
    Otherwise the course has no claim: a person recorded their own absence,
    which it must never withdraw, or a leave replaced one that may come back.
    """
    if not days:
        return
    for missed in db.scalars(
        select(TrainingMissedDay)
        .join(TrainingEnrolment, TrainingEnrolment.id == TrainingMissedDay.enrolment_id)
        .where(TrainingEnrolment.employee_id == employee_id, TrainingMissedDay.day.in_(days))
    ):
        # A mark that never had an absence has nothing to give back.
        if settled or missed.absence_added is not None:
            missed.absence_added = settled


def list_for_employee(db: Session, employee_id: str) -> list[Absence]:
    """Every absence on the record, newest day first."""

    _get_employee_or_404(db, employee_id)
    return list(
        db.execute(
            select(Absence).where(Absence.employee_id == employee_id).order_by(Absence.date.desc())
        )
        .scalars()
        .all()
    )


def add_range(
    db: Session,
    employee_id: str,
    *,
    start: date,
    end: date,
    note: str | None = None,
    user_id: int | None = None,
    commit: bool = True,
    recorded: Collection[date] = (),
) -> AddRangeResult:
    """Record an absence for every day in ``[start, end]`` (inclusive).

    Idempotent per day: a day already marked keeps its existing row and is not
    reported again, so a double-submit changes nothing. Days outside the
    employee's roster window are skipped and reported. Allowed on a closed
    time-sheet month on purpose: the record is fact, while the sheet that went
    out is protected by its snapshot.
    """

    if end < start:
        raise ValidationFailedError(
            "ABSENCE_RANGE_INVERTED",
            f"End date {end:%Y-%m-%d} is before start date {start:%Y-%m-%d}.",
            start=start.isoformat(),
            end=end.isoformat(),
        )
    employee = _get_employee_or_404(db, employee_id)

    existing = set(
        db.execute(
            select(Absence.date).where(
                Absence.employee_id == employee_id,
                Absence.date >= start,
                Absence.date <= end,
            )
        )
        .scalars()
        .all()
    )
    # ``recorded`` days were already absences in the row being redrawn: editing
    # their note must not let a leave quietly drop them.
    on_leave = _days_on_leave(db, employee_id, start, end) - set(recorded)

    created: list[Absence] = []
    skipped_off_roster: list[date] = []
    skipped_on_leave: list[date] = []
    day = start
    while day <= end:
        if day in existing:
            pass
        elif not _covers_day(employee, day):
            skipped_off_roster.append(day)
        elif day in on_leave:
            skipped_on_leave.append(day)
        else:
            row = Absence(employee_id=employee_id, date=day, note=note, created_by=user_id)
            db.add(row)
            created.append(row)
        day += timedelta(days=1)
    own = {row.date for row in created} - set(recorded)
    mark_course_days(db, employee_id, own, settled=False)
    db.commit() if commit else db.flush()
    return AddRangeResult(created, skipped_off_roster, skipped_on_leave)


def continues_absence(db: Session, employee_id: str, start: date) -> bool:
    """Whether the day before ``start`` is already an absence of this employee."""
    previous = db.scalar(
        select(func.max(Absence.date)).where(
            Absence.employee_id == employee_id, Absence.date < start
        )
    )
    return previous is not None and previous + timedelta(days=1) == start


def replace_episode(
    db: Session,
    employee_id: str,
    *,
    old_start: date,
    old_end: date,
    start: date,
    end: date,
    note: str | None,
    user_id: int | None,
) -> AddRangeResult:
    """Drop the days a register row spans, then record its new span — one commit.

    The note is written to every day of the new span (a row shows one note);
    days that already exist outside the old span keep theirs.
    """

    if old_end < old_start or end < start:
        invalid_start, invalid_end = (old_start, old_end) if old_end < old_start else (start, end)
        raise ValidationFailedError(
            "ABSENCE_RANGE_INVERTED",
            f"End date {invalid_end:%Y-%m-%d} is before start date {invalid_start:%Y-%m-%d}.",
            start=invalid_start.isoformat(),
            end=invalid_end.isoformat(),
        )
    _get_employee_or_404(db, employee_id)
    recorded = _delete_days(db, employee_id, old_start, old_end)
    dropped = [day for day in recorded if not start <= day <= end]
    mark_course_days(db, employee_id, dropped, settled=True)
    result = add_range(
        db,
        employee_id,
        start=start,
        end=end,
        note=note,
        user_id=user_id,
        commit=False,
        recorded=recorded,
    )
    db.commit()
    return result


@dataclass
class Episode:
    """A contiguous run of absence days — one row in the register table."""

    rows: list[Absence]

    @property
    def start(self) -> date:
        return self.rows[0].date

    @property
    def end(self) -> date:
        return self.rows[-1].date

    @property
    def day_count(self) -> int:
        return len(self.rows)

    @property
    def notes(self) -> str | None:
        """Distinct non-null day notes in day order, joined for the register."""
        seen: list[str] = []
        for row in self.rows:
            if row.note and row.note not in seen:
                seen.append(row.note)
        return "; ".join(seen) if seen else None


def _group_episodes(rows: Iterable[Absence]) -> list[Episode]:
    """Group date-ordered absence rows into contiguous episodes."""
    episodes: list[Episode] = []
    for row in rows:
        if episodes and row.date == episodes[-1].end + timedelta(days=1):
            episodes[-1].rows.append(row)
        else:
            episodes.append(Episode(rows=[row]))
    return episodes


def list_episodes(db: Session, employee_id: str) -> list[Episode]:
    """Group the employee's absence days into contiguous episodes.

    Days that touch (``d`` then ``d + 1``) form one row — adding a new day
    that extends a run updates that row's end date. Any gap, including a
    single day (a sick-leave day in between, a rest day), starts a new row.
    """
    _get_employee_or_404(db, employee_id)
    rows = list(
        db.execute(
            select(Absence).where(Absence.employee_id == employee_id).order_by(Absence.date)
        ).scalars()
    )
    return _group_episodes(rows)


def _covers(scope: WorkforceScope, employee: Employee) -> bool:
    """Whether the holder of ``scope`` may see and change this employee's absences.

    A user with no grant has their own record alone.
    """
    return scope.allows_employee(
        employee_id=employee.id,
        department=employee.department,
        duty_unit=employee.duty_unit,
        duty_post=employee.duty_post,
    )


def may_read(db: Session, viewer: User | None, employee: Employee) -> bool:
    """``_covers`` for one employee; ``None`` is an internal caller."""
    return viewer is None or _covers(resolve_workforce_scope(db, viewer), employee)


def employee_in_reach(db: Session, viewer: User, employee_id: str) -> Employee:
    """The employee, or a refusal when their absences are not ``viewer``'s to see or change."""
    employee = _get_employee_or_404(db, employee_id)
    if not may_read(db, viewer, employee):
        raise AppError(
            "ABSENCE_OUTSIDE_SCOPE",
            "The employee is outside the assigned workforce scope.",
            http_status=403,
        )
    return employee


def list_register(db: Session, viewer: User) -> list[tuple[Employee, Episode]]:
    """The register ``viewer`` may read, newest last day first (ties: employee id)."""
    scope = resolve_workforce_scope(db, viewer)
    pairs = db.execute(
        select(Absence, Employee)
        .join(Employee, Employee.id == Absence.employee_id)
        .order_by(Absence.employee_id, Absence.date)
    ).all()
    out: list[tuple[Employee, Episode]] = []
    for employee, group in itertools.groupby(pairs, key=lambda pair: pair[1]):
        if _covers(scope, employee):
            out.extend((employee, episode) for episode in _group_episodes(row for row, _ in group))
    out.sort(key=lambda pair: (-pair[1].end.toordinal(), pair[0].id))
    return out


def delete_range(db: Session, employee_id: str, start: date, end: date) -> int:
    """Un-mark every day in ``[start, end]``. Scoped to the employee.

    This is how an episode row is removed from the register: the UI deletes
    the whole run, not day by day. Returns the number of days removed.
    """
    if start > end:
        raise ValidationFailedError(
            "ABSENCE_RANGE_INVERTED",
            f"start_date {start} is after end_date {end}",
            start_date=str(start),
            end_date=str(end),
        )
    removed = _delete_days(db, employee_id, start, end)
    mark_course_days(db, employee_id, removed, settled=True)
    db.commit()
    return len(removed)


def _delete_days(db: Session, employee_id: str, start: date, end: date) -> list[date]:
    rows = db.scalars(
        select(Absence)
        .where(Absence.employee_id == employee_id, Absence.date >= start, Absence.date <= end)
        .order_by(Absence.date)
    ).all()
    for row in rows:
        db.delete(row)
    db.flush()
    return [row.date for row in rows]


def delete_absences_covered_by(
    db: Session, employee_id: str, start: date, end: date, *, commit: bool = True
) -> list[date]:
    """Drop the absences a leave now covers, and return the removed dates.

    A sick certificate produced after the fact supersedes the absence it
    explains, so the row is removed rather than left to argue with the leave on
    the time sheet. Allowed on a closed month on purpose: the absence is the
    employee's record, while the sheet that went out is protected by its
    snapshot. The dates come back so document generation can announce the
    overwrite to the operator.

    ``commit=False`` is what document generation passes: the supersede belongs
    to the same unit of work as the leave row that caused it, so a later
    failure in the generation pipeline takes both back.
    """

    removed = _delete_days(db, employee_id, start, end)
    mark_course_days(db, employee_id, removed, settled=False)
    if commit:
        db.commit()
    else:
        db.flush()
    return removed


__all__ = [
    "SUPERSEDING_LEAVE_TYPES",
    "AddRangeResult",
    "Episode",
    "add_range",
    "delete_absences_covered_by",
    "delete_range",
    "employee_in_reach",
    "list_episodes",
    "list_for_employee",
    "list_register",
    "mark_course_days",
    "may_read",
    "replace_episode",
    "supersedes_absence",
]
