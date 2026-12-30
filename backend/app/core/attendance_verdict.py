"""Effective attendance verdicts shared with the register's rowState in attendanceModel.ts."""

from collections.abc import Mapping
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from math import ceil
from typing import Any, Literal

RowState = Literal["verified", "late", "unpaired", "absent", "leave", "national_service", "pending"]

# These administrative categories do not describe timed attendance duties.
NON_ATTENDANCE_SHIFT_CODES = ("منتهي الخدمة", "غير محدد")
DEFAULT_GRACE_MINUTES = 30
AWAITING_SHIFT_END = "SCHEDULED_BEFORE_ABSENCE_BOUNDARY"
PUNCH_ON_DAY_OFF = "PUNCH_ON_DAY_OFF"


@dataclass(frozen=True)
class JudgedRow:
    presence_state: str | None
    punch_count: int
    late_minutes: int | None
    grace_minutes: int | None
    absence_due_at: datetime | None
    judgment_due_at: datetime | None
    on_leave: bool = False
    leave_kind: str | None = None
    absence_verifiable: bool = False
    corrected: bool = False


def is_attendance_unit(value: str | None) -> bool:
    return bool(value and (unit := value.strip()) and unit not in NON_ATTENDANCE_SHIFT_CODES)


def _as_utc(value: datetime) -> datetime:
    if value.utcoffset() is None:
        return value.replace(tzinfo=UTC)
    return value.astimezone(UTC)


def parse_instant(value: str | datetime | None) -> datetime | None:
    """Read an ISO instant as aware UTC; missing or invalid text has no boundary."""
    if value is None:
        return None
    if isinstance(value, str):
        try:
            value = datetime.fromisoformat(value)
        except ValueError:
            return None
    return _as_utc(value)


def _boundary_reached(due_at: datetime | None, now: datetime) -> bool:
    if due_at is None:
        return False
    if due_at.tzinfo is None and now.tzinfo is None:
        return due_at <= now
    return _as_utc(due_at) <= _as_utc(now)


def arrival_minutes(scheduled_start_at: datetime, arrival_at: datetime) -> int:
    """Compare whole minutes, as displayed in the HH:MM register."""
    if scheduled_start_at.tzinfo is None and arrival_at.tzinfo is None:
        offset = arrival_at - scheduled_start_at
    else:
        offset = _as_utc(arrival_at) - _as_utc(scheduled_start_at)
    return max(0, offset // timedelta(minutes=1))


#: The first raw punch under these reasons may be a departure.
_NOT_AN_ARRIVAL = ("PUNCH_OUT_ONLY_INFERRED", "PUNCH_SEQUENCE_INVALID", PUNCH_ON_DAY_OFF)


def shown_arrival(row: Mapping[str, Any]) -> datetime | None:
    """The register's In time; mirrors ``inAt`` in attendanceModel.ts.

    A punch shows before its evaluation runs. A correction is a full overlay, so
    one that cleared the arrival does not bring the raw punch back.
    """
    arrival: datetime | None = row["first_in_at"]
    if arrival is None and not row["corrected"] and row["reason_code"] not in _NOT_AN_ARRIVAL:
        arrival = row["first_punch_at"]
    return arrival


def arrival_offset_minutes(
    scheduled_start_at: datetime, arrival_at: datetime | None, reason: str | None
) -> int | None:
    """Arrival offset from shift start. The displayed late minutes exclude grace."""
    # A lone directionless departure can still be the first raw scan on leave.
    if reason and reason.startswith("LEAVE_"):
        return None
    if arrival_at is None or reason in _NOT_AN_ARRIVAL:
        return None
    return arrival_minutes(scheduled_start_at, arrival_at)


def early_checkout_minutes(scheduled_end_at: datetime, out_at: datetime, grace_minutes: int) -> int:
    """Count only time outside the allowed early-exit window."""
    if scheduled_end_at.tzinfo is None and out_at.tzinfo is None:
        offset = scheduled_end_at - out_at
    else:
        offset = _as_utc(scheduled_end_at) - _as_utc(out_at)
    return max(0, ceil(offset.total_seconds() / 60) - grace_minutes)


def freshness_covers_end(scheduled_end_at: datetime, fresh_through: datetime | None) -> bool:
    return fresh_through is not None and _boundary_reached(scheduled_end_at, fresh_through)


def automatic_absence_override(
    scheduled_end_at: datetime, *, now: datetime, absence_verifiable: bool
) -> tuple[str, str] | None:
    """Hide an old automatic absence outside the new rule without altering its audit record."""
    if not _boundary_reached(scheduled_end_at, now):
        return "scheduled", AWAITING_SHIFT_END
    if not absence_verifiable:
        return "unknown", "SYNC_STALE"
    return None


def judge_register_row(
    row: JudgedRow, *, now: datetime, fallback_grace_minutes: int = DEFAULT_GRACE_MINUTES
) -> tuple[RowState, int]:
    """Return the register state; only late verdicts contribute minutes past grace."""
    if row.on_leave or row.presence_state == "excused_leave":
        return ("national_service" if row.leave_kind == "national_service" else "leave", 0)
    if row.corrected and row.presence_state == "absent":
        return "absent", 0
    corrected_present = row.corrected and row.presence_state in ("completed", "on_duty")
    if row.punch_count == 0 and not corrected_present:
        if row.presence_state in ("completed", "on_duty"):
            return "verified", 0
        if (
            not row.corrected
            and row.absence_verifiable
            and _boundary_reached(row.absence_due_at, now)
        ):
            return "absent", 0
        return "pending", 0

    late_minutes = row.late_minutes if row.late_minutes is not None else 0
    grace_minutes = row.grace_minutes if row.grace_minutes is not None else fallback_grace_minutes
    minutes_past_grace = late_minutes - grace_minutes
    if minutes_past_grace > 0:
        return "late", minutes_past_grace
    if not row.corrected and row.punch_count == 1 and _boundary_reached(row.judgment_due_at, now):
        return "unpaired", 0
    return "verified", 0
