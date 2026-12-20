"""Effective locations and replacement windows shared by roster and attendance."""

from __future__ import annotations

from collections import defaultdict
from collections.abc import Iterable, Iterator, Sequence
from dataclasses import dataclass
from datetime import UTC, date, datetime, time, timedelta
from typing import Protocol
from zoneinfo import ZoneInfo

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.db.workforce_models import DutyCover
from app.services.workforce_scope_service import WorkforceScope, scope_allows

_SITE = ZoneInfo("Asia/Dubai")
_TICK = timedelta(microseconds=1)
MANUAL_COVER_SHIFT_CODE = "duty_cover"
type DutyPath = tuple[str | None, str | None, str | None]
type CoverIndex = dict[str, list[DutyCover]]


class CaseWindow(Protocol):
    @property
    def employee_id(self) -> str: ...
    @property
    def scheduled_start_at(self) -> datetime: ...
    @property
    def scheduled_end_at(self) -> datetime: ...
    @property
    def department_snapshot(self) -> str | None: ...
    @property
    def duty_unit_snapshot(self) -> str | None: ...
    @property
    def duty_post_snapshot(self) -> str | None: ...
    @property
    def duty_cover_id(self) -> int | None: ...


@dataclass(frozen=True, slots=True)
class DutySegment:
    starts_at: datetime
    ends_at: datetime
    path: DutyPath
    cover_id: int | None = None


def site_day(value: datetime) -> date:
    value = value.replace(tzinfo=UTC) if value.tzinfo is None else value
    return value.astimezone(_SITE).date()


def day_start(value: date) -> datetime:
    """The given Dubai midnight as repository-native naive UTC."""
    return datetime.combine(value, time.min, _SITE).astimezone(UTC).replace(tzinfo=None)


def covers_between(
    db: Session,
    *,
    starts_at: datetime | None = None,
    ends_at: datetime | None = None,
    employee_id: str | None = None,
    mode: str | None = None,
) -> CoverIndex:
    query = select(DutyCover).where(DutyCover.cancelled_at.is_(None))
    if starts_at is not None:
        query = query.where(DutyCover.ends_at > starts_at)
    if ends_at is not None:
        query = query.where(DutyCover.starts_at < ends_at)
    if employee_id is not None:
        query = query.where(DutyCover.employee_id == employee_id)
    if mode is not None:
        query = query.where(DutyCover.mode == mode)
    by_employee: CoverIndex = defaultdict(list)
    for cover in db.scalars(query.order_by(DutyCover.starts_at, DutyCover.id)):
        by_employee[cover.employee_id].append(cover)
    return by_employee


def home_path(cover: DutyCover) -> DutyPath:
    return cover.home_department, cover.home_unit, cover.home_post


def receiving_path(cover: DutyCover) -> DutyPath:
    return cover.to_department, cover.to_unit, cover.to_post


def case_path(case: CaseWindow) -> DutyPath:
    return case.department_snapshot, case.duty_unit_snapshot, case.duty_post_snapshot


def base_path_for(case: CaseWindow, duty: DutyPath | None) -> DutyPath:
    """Use the resolved historical duty for home cases, and the captured path for cover cases."""
    if case.duty_cover_id is not None or duty is None:
        return case_path(case)
    return duty


def path_in_scope(scope: WorkforceScope, employee_id: str, path: DutyPath) -> bool:
    department, unit, post = path
    return scope_allows(
        scope, employee_id=employee_id, department=department, duty_unit=unit, duty_post=post
    )


def replacement_shift_window(
    cover: DutyCover, starts_at: datetime, ends_at: datetime
) -> tuple[datetime, datetime] | None:
    """Clip a receiving shift. Whole days select by start and keep the last overnight."""
    if cover.whole_days and not (cover.starts_at <= starts_at < cover.requested_end_at):
        return None
    start, end = max(starts_at, cover.starts_at), min(ends_at, cover.ends_at)
    return (start, end) if start < end else None


def replacement_suppresses_home(
    cover: DutyCover,
    starts_at: datetime,
    ends_at: datetime,
    *,
    receiving_windows: Iterable[tuple[datetime, datetime]],
) -> bool:
    """Disjoint shifts on a selected day are still replaced, including receiving rest days."""
    end = min(cover.requested_end_at, cover.ends_at)
    if site_day(cover.starts_at) <= site_day(starts_at) <= site_day(end - _TICK):
        return True
    # Only actual receiving work displaces an adjacent day's home shift, not
    # the calendar interval by itself (e.g. yesterday's overnight at midnight).
    return any(start < ends_at and finish > starts_at for start, finish in receiving_windows)


def duty_segments(
    case: CaseWindow,
    covers: Sequence[DutyCover],
    *,
    base_path: DutyPath | None = None,
) -> Iterator[DutySegment]:
    """Partition one duty into half-open location slices without adding another case."""
    yield from location_segments(
        case.scheduled_start_at,
        case.scheduled_end_at,
        base_path_for(case, base_path),
        covers,
        cover_id=case.duty_cover_id,
    )


def location_segments(
    start: datetime,
    end: datetime,
    base: DutyPath,
    covers: Sequence[DutyCover],
    *,
    cover_id: int | None = None,
) -> Iterator[DutySegment]:
    if cover_id is not None:
        yield DutySegment(start, end, base, cover_id)
        return
    cursor = start
    for cover in covers:
        if (
            cover.mode != "partial"
            or (interval := replacement_shift_window(cover, start, end)) is None
        ):
            continue
        covered_from, covered_until = interval
        if cursor < covered_from:
            yield DutySegment(cursor, covered_from, base)
        yield DutySegment(covered_from, covered_until, receiving_path(cover), cover.id)
        cursor = covered_until
    if cursor < end:
        yield DutySegment(cursor, end, base)


def visible_segments(
    case: CaseWindow,
    scope: WorkforceScope,
    covers: Sequence[DutyCover],
    *,
    base_path: DutyPath | None = None,
) -> list[DutySegment]:
    return [
        segment
        for segment in duty_segments(case, covers, base_path=base_path)
        if path_in_scope(scope, case.employee_id, segment.path)
    ]


def attendance_path(
    case: CaseWindow,
    scope: WorkforceScope,
    covers: Sequence[DutyCover],
    *,
    base_path: DutyPath | None = None,
) -> DutyPath | None:
    if not covers or case.duty_cover_id is not None:
        path = base_path_for(case, base_path)
        return path if path_in_scope(scope, case.employee_id, path) else None
    return next(
        (
            segment.path
            for segment in duty_segments(case, covers, base_path=base_path)
            if path_in_scope(scope, case.employee_id, segment.path)
        ),
        None,
    )


def case_covers(db: Session, case: CaseWindow) -> list[DutyCover]:
    return covers_between(
        db,
        starts_at=case.scheduled_start_at,
        ends_at=case.scheduled_end_at,
        employee_id=case.employee_id,
        mode="partial",
    ).get(case.employee_id, [])


def path_at(
    case: CaseWindow,
    covers: Sequence[DutyCover],
    at: datetime,
    *,
    base_path: DutyPath | None = None,
) -> DutyPath:
    # For a completed or upcoming duty, use its last or first location respectively.
    point = min(max(at, case.scheduled_start_at), case.scheduled_end_at - _TICK)
    return next(
        segment.path
        for segment in duty_segments(case, covers, base_path=base_path)
        if segment.starts_at <= point < segment.ends_at
    )


def affected_case(case: CaseWindow, covers: Sequence[DutyCover]) -> bool:
    return case.duty_cover_id is not None or any(
        row.mode == "partial"
        and replacement_shift_window(row, case.scheduled_start_at, case.scheduled_end_at)
        is not None
        for row in covers
    )


def segment_payload(
    segments: Sequence[DutySegment],
    *,
    presence_state: str | None,
    first_in_at: datetime | None,
    final_out_at: datetime | None,
) -> list[dict[str, object]]:
    """Only settled, paired attendance is credited, and never beyond a segment's work window."""
    return [
        {
            "cover_id": segment.cover_id,
            "starts_at": segment.starts_at,
            "ends_at": segment.ends_at,
            "department": segment.path[0],
            "duty_unit": segment.path[1],
            "duty_post": segment.path[2],
            "scheduled_hours": (segment.ends_at - segment.starts_at).total_seconds() / 3600,
            "credited_hours": max(
                0.0,
                (
                    min(final_out_at, segment.ends_at) - max(first_in_at, segment.starts_at)
                ).total_seconds()
                / 3600,
            )
            if presence_state == "completed"
            and first_in_at is not None
            and final_out_at is not None
            else 0.0,
        }
        for segment in segments
    ]
