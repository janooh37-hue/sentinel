"""Calendar-day device evidence, independent of schedules and verdicts.

Synced events remain available offline. Ask the provider for history outside
sync coverage too, without importing it or advancing the sync watermark.
"""

from __future__ import annotations

from bisect import bisect_right
from collections import defaultdict
from collections.abc import Callable
from datetime import UTC, date, datetime, time, timedelta
from time import monotonic
from typing import NamedTuple
from zoneinfo import ZoneInfo

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.errors import AppError, ValidationFailedError
from app.db.workforce_models import (
    AttendanceCase,
    AttendanceProviderPerson,
    AttendancePunch,
    AttendancePunchAssignment,
    DutyAssignmentEvent,
)
from app.services.attendance_provider import AttendanceProvider
from app.services.attendance_roster_query import AttendanceDuty, attendance_roster_rows
from app.services.workforce_access_service import employee_in_scope
from app.services.workforce_scope_service import WorkforceScope

MAX_SUMMARY_PAGES = 40
MAX_RANGE_DAYS = 400
_MAX_DETAIL_DAYS = 31
# A slow or broken provider must not occupy the request thread indefinitely.
# A healthy selected month, however, must not lose scans to a small page size.
_DETAIL_READ_SECONDS = 30


class _Event(NamedTuple):
    occurred_at: datetime
    direction: str
    device_name: str | None


def _utc(moment: datetime) -> datetime:
    return moment.replace(tzinfo=UTC) if moment.tzinfo is None else moment.astimezone(UTC)


def _visibility(
    db: Session,
    scope: WorkforceScope,
    employee_id: str,
    from_date: date,
    to_date: date,
    zone: ZoneInfo,
) -> Callable[[datetime, int | None], bool]:
    """Apply historical scope to both sources, including unassigned scans."""

    def allowed(duty: AttendanceDuty) -> bool:
        return scope.allows_employee(
            employee_id=employee_id,
            department=duty.department,
            duty_unit=duty.unit,
            duty_post=duty.post,
        )

    # Organization and self access don't depend on a date's placement.
    if allowed(AttendanceDuty(None, None, None)):
        return lambda moment, case_id: True

    query = select(AttendanceCase).where(
        AttendanceCase.employee_id == employee_id,
        AttendanceCase.operational_date.between(from_date - timedelta(days=1), to_date),
    )
    # Use the register's effective placement, falling back to the captured
    # hierarchy for archived duties just as the case evidence reader does.
    duties = {case.id: duty for case, duty in attendance_roster_rows(db, query)}
    cases: dict[int, bool] = {}
    by_day: dict[date, list[AttendanceCase]] = defaultdict(list)
    for case in db.scalars(query):
        duty = duties.get(case.id) or AttendanceDuty(
            case.department_snapshot, case.duty_unit_snapshot, case.duty_post_snapshot
        )
        cases[case.id] = allowed(duty)
        by_day[case.operational_date].append(case)
        end_day = _utc(case.scheduled_end_at).astimezone(zone).date()
        if end_day != case.operational_date:
            by_day[end_day].append(case)

    moves = list(
        db.scalars(
            select(DutyAssignmentEvent)
            .where(DutyAssignmentEvent.employee_id == employee_id)
            .order_by(DutyAssignmentEvent.effective_at, DutyAssignmentEvent.id)
        )
    )
    starts = [move.effective_at for move in moves]

    def visible(moment: datetime, case_id: int | None) -> bool:
        if case_id is not None:
            return cases.get(case_id, False)
        at = moment.replace(tzinfo=None)
        day = moment.astimezone(zone).date()
        # An unassigned event must not reveal a hidden duty through a live
        # provider replay, including the next morning of a night shift.
        matched = False
        for case in by_day.get(day, ()):
            if case.scheduled_start_at <= at <= case.scheduled_end_at:
                if not cases[case.id]:
                    return False
                matched = True
        if matched:
            return True
        # Outside a shift, respect both an archived placement and the
        # transfer journal. Today's directory must not unlock older history.
        if any(not cases[c.id] and c.operational_date == day for c in by_day.get(day, ())):
            return False
        if not moves:
            return True  # Current placement was authorized at entry.
        index = bisect_right(starts, at)
        if index:
            move = moves[index - 1]
            return allowed(AttendanceDuty(move.to_department, move.to_unit, move.to_post))
        first = moves[0]
        return allowed(AttendanceDuty(first.from_department, first.from_unit, first.from_post))

    return visible


def employee_punch_history(
    db: Session,
    *,
    scope: WorkforceScope,
    employee_id: str,
    from_date: date,
    to_date: date,
    provider: AttendanceProvider | None,
    zone: ZoneInfo,
    detail: bool = False,
) -> dict[str, object]:
    """Group one verified identity's unique events by site-local day, newest day first."""
    employee_in_scope(db, scope=scope, employee_id=employee_id)
    if to_date < from_date:
        raise ValidationFailedError(
            "WORKFORCE_HISTORY_RANGE_INVALID", "to_date must not precede from_date."
        )
    max_days = _MAX_DETAIL_DAYS if detail else MAX_RANGE_DAYS
    if (to_date - from_date).days + 1 > max_days:
        raise ValidationFailedError(
            "WORKFORCE_HISTORY_RANGE_INVALID",
            f"Range must not exceed {max_days} days.",
        )
    mapping = db.scalar(
        select(AttendanceProviderPerson).where(
            AttendanceProviderPerson.employee_id == employee_id,
            AttendanceProviderPerson.mapping_state == "verified",
            AttendanceProviderPerson.active.is_(True),
        )
    )
    code = mapping.external_employee_code if mapping else None
    payload: dict[str, object] = {
        "employee_id": employee_id,
        "provider_code": mapping.provider if mapping else provider.code if provider else None,
        "external_employee_code": code,
        "from_date": from_date,
        "to_date": to_date,
        "linked": mapping is not None,
        "truncated": False,
        "provider_unavailable": False,
        "days": [],
    }
    if mapping is None:
        return payload

    since = datetime.combine(from_date, time.min, tzinfo=zone).astimezone(UTC)
    until = datetime.combine(to_date + timedelta(days=1), time.min, tzinfo=zone).astimezone(UTC)
    visible = _visibility(db, scope, employee_id, from_date, to_date, zone)
    # The natural key is (provider, external_event_id), never time or device.
    # Remember denied IDs too: a provider copy has no assignment of its own.
    events: dict[str, _Event | None] = {}
    local = (
        select(
            AttendancePunch.external_event_id,
            AttendancePunch.occurred_at,
            AttendancePunch.direction,
            AttendancePunch.device_name,
            AttendancePunch.device_id,
            AttendancePunchAssignment.attendance_case_id,
            AttendanceCase.employee_id,
        )
        .outerjoin(
            AttendancePunchAssignment, AttendancePunchAssignment.punch_id == AttendancePunch.id
        )
        .outerjoin(
            AttendanceCase, AttendanceCase.id == AttendancePunchAssignment.attendance_case_id
        )
        .where(
            AttendancePunch.provider_person_id == mapping.id,
            AttendancePunch.provider == mapping.provider,
            AttendancePunch.occurred_at >= since.replace(tzinfo=None),
            AttendancePunch.occurred_at < until.replace(tzinfo=None),
        )
    )
    for event_id, occurred_at, direction, device_name, device_id, case_id, owner in db.execute(
        local
    ):
        at = _utc(occurred_at)
        events[event_id] = (
            _Event(at, direction, device_name or device_id)
            if (case_id is None or owner == employee_id) and visible(at, case_id)
            else None
        )

    if provider is None or provider.code != mapping.provider or not code:
        payload["provider_unavailable"] = True
    else:
        # Nothing below reads the database. Return the pooled connection before
        # waiting on the network, or a slow provider starves every other page.
        db.commit()
        cursor: str | None = None
        seen_cursors: set[str | None] = set()
        deadline = monotonic() + _DETAIL_READ_SECONDS
        while cursor not in seen_cursors:
            seen_cursors.add(cursor)
            try:
                page = provider.list_person_punches(
                    external_employee_code=code, since=since, until=until, cursor=cursor
                )
            except Exception as exc:
                # Never forward vendor response text. Preserve already-read pages
                # and synced evidence even if the next request fails.
                if not any(events.values()):
                    raise AppError(
                        "PROVIDER_UNAVAILABLE",
                        "The attendance provider could not be read.",
                        http_status=502,
                    ) from exc
                payload["provider_unavailable"] = True
                break
            for punch in page.items:
                # emp_code may be shared by multiple enrollments.
                if (
                    punch.external_person_id != mapping.external_person_id
                    or punch.external_event_id in events
                ):
                    continue
                at = _utc(punch.occurred_at)
                if since <= at < until and visible(at, None):
                    events[punch.external_event_id] = _Event(
                        at, punch.direction or "unknown", punch.device_name or punch.device_id
                    )
            cursor = page.next_cursor
            payload["truncated"] = not page.exhausted
            if page.exhausted or cursor is None:
                break
            if detail:
                if monotonic() >= deadline:
                    break
            elif len(seen_cursors) >= MAX_SUMMARY_PAGES:
                break

    by_day: dict[date, list[_Event]] = defaultdict(list)
    for event in events.values():
        if event is not None:
            by_day[event.occurred_at.astimezone(zone).date()].append(event)
    days: list[dict[str, object]] = []
    for day, rows in sorted(by_day.items(), reverse=True):
        rows.sort(key=lambda event: event.occurred_at)
        summary: dict[str, object] = {
            "operational_date": day,
            "first_seen_at": rows[0].occurred_at,
            "last_seen_at": rows[-1].occurred_at,
            "punch_count": len(rows),
            "devices": sorted({event.device_name for event in rows if event.device_name}),
        }
        if detail:
            summary["punches"] = [event._asdict() for event in rows]
        days.append(summary)
    payload["days"] = days
    return payload


__all__ = ["MAX_RANGE_DAYS", "MAX_SUMMARY_PAGES", "employee_punch_history"]
