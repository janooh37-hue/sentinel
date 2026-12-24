"""UAE office closures. Only observed, statutory or locally approved days affect duty."""

from datetime import date, timedelta
from functools import lru_cache
from typing import cast

from pydantic import TypeAdapter
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.errors import ValidationFailedError
from app.config import OfficeHolidayName, get_settings
from app.db.models import AppSetting
from app.schemas.workforce import (
    OfficeHolidayCalendarRead,
    OfficeHolidayCalendarWrite,
    OfficeHolidayEntry,
)
from app.services import holiday_announcements, settings_service, training_absence, uae_almanac
from app.services.workforce_etag import etag_for, require_if_match
from app.services.workforce_seed_service import (
    OFFICE_CREW_CODE,
    SHIFT_FRIDAY_DUTY,
    SHIFT_OFFICE,
)

HOLIDAY_REASON = "OFFICE_PUBLIC_HOLIDAY"
_NEW_YEAR = OfficeHolidayName(en="New Year's Day", ar="رأس السنة الميلادية")
_FITR = OfficeHolidayName(en="Eid Al Fitr", ar="عيد الفطر")
_ARAFAT = OfficeHolidayName(en="Arafat Day", ar="يوم عرفة")
_ADHA = OfficeHolidayName(en="Eid Al Adha", ar="عيد الأضحى")
_HIJRI = OfficeHolidayName(en="Hijri New Year", ar="رأس السنة الهجرية")
_MAWLID = OfficeHolidayName(en="Prophet Muhammad's Birthday", ar="المولد النبوي الشريف")
_NATIONAL_DAY = OfficeHolidayName(en="National Day", ar="اليوم الوطني")
# MoHRE private-sector dates, including transfers. Do not add nominal dates
# to completed years: National Day, for example, moved in 2025 but not 2026.
_CONFIRMED_HOLIDAYS = {
    date(2025, 1, 1): _NEW_YEAR,
    **dict.fromkeys((date(2025, 3, 30), date(2025, 3, 31), date(2025, 4, 1)), _FITR),
    date(2025, 6, 5): _ARAFAT,
    **dict.fromkeys((date(2025, 6, day) for day in range(6, 9)), _ADHA),
    date(2025, 6, 27): _HIJRI,
    date(2025, 9, 5): _MAWLID,
    date(2025, 12, 1): _NATIONAL_DAY,
    date(2025, 12, 2): _NATIONAL_DAY,
    date(2026, 1, 1): _NEW_YEAR,
    **dict.fromkeys((date(2026, 3, day) for day in range(19, 23)), _FITR),
    date(2026, 5, 26): _ARAFAT,
    **dict.fromkeys((date(2026, 5, day) for day in range(27, 30)), _ADHA),
    date(2026, 6, 15): _HIJRI,
    date(2026, 8, 28): _MAWLID,
    date(2026, 12, 2): _NATIONAL_DAY,
    date(2026, 12, 3): _NATIONAL_DAY,
    date(2027, 1, 1): _NEW_YEAR,
}


@lru_cache(maxsize=80)
def _statutory(year: int) -> dict[date, OfficeHolidayName]:
    # Cabinet Resolution No. 27/2024, arts. 1-2. Future transfers can be filed in-app.
    if year < 2027:
        return {}
    return {
        date(year, 1, 1): _NEW_YEAR,
        date(year, 12, 2): _NATIONAL_DAY,
        date(year, 12, 3): _NATIONAL_DAY,
    }


_Decisions = dict[date, OfficeHolidayName | None]
_DECISIONS = TypeAdapter(_Decisions)


def _key(year: int) -> str:
    return f"office_holidays.{year}"


def _decisions(db: Session, year: int) -> _Decisions:
    # Register and evaluation loops process thousands of cases. Don't query per
    # employee or reuse a previous transaction's calendar after commit/rollback.
    key = _key(year)
    cached = db.info.get(key)
    if cached is not None and cached[0] is db.get_transaction():
        return cast(_Decisions, cached[1])
    raw = db.scalar(select(AppSetting.value).where(AppSetting.key == key))
    changes = _DECISIONS.validate_json(raw) if raw else {}
    db.info[key] = db.get_transaction(), changes
    return changes


def confirmed_office_holidays(db: Session, start: date, end: date) -> dict[date, OfficeHolidayName]:
    """Include closures on weekends without inventing shifts on those days."""
    result: dict[date, OfficeHolidayName] = {}
    for year in range(start.year, end.year + 1):
        baseline = _statutory(year) | get_settings().extra_office_holidays | _CONFIRMED_HOLIDAYS
        result.update(
            {
                day: name
                for day, name in (baseline | _decisions(db, year)).items()
                if day.year == year and start <= day <= end and name is not None
            }
        )
    return result


def office_holiday_name(
    db: Session, day: date, shift: str, crew: str | None
) -> OfficeHolidayName | None:
    if shift not in (SHIFT_OFFICE, SHIFT_FRIDAY_DUTY) or crew != OFFICE_CREW_CODE:
        return None
    changes = _decisions(db, day.year)
    if day in changes:
        return changes[day]
    return (
        _CONFIRMED_HOLIDAYS.get(day)
        or get_settings().extra_office_holidays.get(day)
        or _statutory(day.year).get(day)
    )


def closure_applies(shift_occurrence_id: int | None, shift: str) -> bool:
    """A closure ends rostered office duty. Friday duty exists only as
    overrides from an issued roster; other explicit overrides still stand."""
    return shift_occurrence_id is not None or shift == SHIFT_FRIDAY_DUTY


def is_office_holiday(db: Session, day: date, shift: str, crew: str | None) -> bool:
    return office_holiday_name(db, day, shift, crew) is not None


def _defaults(year: int) -> dict[date, OfficeHolidayEntry]:
    rows: dict[date, OfficeHolidayEntry] = {}
    # Isolate the forecast from attendance. A lunar date is not evidence of
    # the day actually granted by MoHRE, even when its conversion is certain.
    for month, start in uae_almanac.month_starts(year):
        if month == 1:
            offsets = [(0, _HIJRI)]
        elif month == 3:
            offsets = [(11, _MAWLID)]
        elif month == 10:
            offsets = [(0, _FITR), (1, _FITR), (2, _FITR)]
        elif month == 12:
            offsets = [(8, _ARAFAT), (9, _ADHA), (10, _ADHA), (11, _ADHA)]
        else:  # Ramadan 30 is added only if the month completes 30 days.
            offsets = [(29, _FITR)]
        for offset, name in offsets:
            day = start + timedelta(days=offset)
            if day.year == year:
                rows[day] = OfficeHolidayEntry(
                    day=day, name=name, source="conditional" if month == 9 else "estimated"
                )
    for day, name in _statutory(year).items():
        rows[day] = OfficeHolidayEntry(day=day, name=name, source="statutory")
    for day, name in get_settings().extra_office_holidays.items():
        if day.year == year:
            rows[day] = OfficeHolidayEntry(day=day, name=name, source="manual")
    for day, name in _CONFIRMED_HOLIDAYS.items():
        if day.year == year:
            rows[day] = OfficeHolidayEntry(day=day, name=name, source="official")
    return rows


def calendar_for_year(db: Session, year: int) -> OfficeHolidayCalendarRead:
    return _calendar(year, _defaults(year), _decisions(db, year))


def _calendar(
    year: int, defaults: dict[date, OfficeHolidayEntry], decisions: _Decisions
) -> OfficeHolidayCalendarRead:
    rows = defaults.copy()
    for day, name in decisions.items():
        if name is not None:
            rows[day] = OfficeHolidayEntry(day=day, name=name, source="manual")
        elif day in rows:
            rows[day] = OfficeHolidayEntry(day=day, name=rows[day].name, source="removed")
    return OfficeHolidayCalendarRead(
        year=year,
        entries=[rows[day] for day in sorted(rows)],
        announcements=holiday_announcements.for_period(date(year, 1, 1), date(year, 12, 31)),
    )


def calendar_etag(calendar: OfficeHolidayCalendarRead) -> str:
    # A new article alone must not invalidate an edit in progress.
    return etag_for(calendar.model_dump(mode="json", exclude={"announcements"}))


def update_calendar(
    db: Session, year: int, body: OfficeHolidayCalendarWrite, if_match: str | None, *, actor: str
) -> OfficeHolidayCalendarRead:
    days = {change.day for change in body.changes}
    if len(days) != len(body.changes) or any(day.year != year for day in days):
        raise ValidationFailedError(
            "INVALID_HOLIDAY_DATES", "Use unique dates within the selected year."
        )
    # Re-read under the writer lock, including for a reused Session.
    db.info.pop(_key(year), None)
    defaults = _defaults(year)
    decisions = _decisions(db, year).copy()
    require_if_match(if_match, calendar_etag(_calendar(year, defaults, decisions)))
    for change in body.changes:
        if change.reset or (change.name is None and change.day not in defaults):
            decisions.pop(change.day, None)
        else:
            decisions[change.day] = change.name
    settings_service.set_audited_setting(
        db,
        _key(year),
        _DECISIONS.dump_python(decisions, mode="json") if decisions else None,
        actor=actor,
        action="office_holidays_updated",
        entity_type="office_holidays",
        entity_id=str(year),
        commit=False,
    )
    db.flush()
    db.info.pop(_key(year), None)
    # The closure and the absences it changes are saved together, or not at all.
    training_absence.settle_closures(db, days)
    db.commit()
    return _calendar(year, defaults, decisions)
