"""Confirmed site closures, by local operational date, never by today's employee unit."""

from datetime import date

from app.config import OfficeHolidayName, get_settings
from app.services.workforce_seed_service import OFFICE_CREW_CODE, SHIFT_OFFICE

HOLIDAY_REASON = "OFFICE_PUBLIC_HOLIDAY"
# Confirmed private-sector closures only. Observed dates may differ from
# federal offices or the nominal lunar date (notably June and August 2026).
_NEW_YEAR = OfficeHolidayName(en="New Year's Day", ar="رأس السنة الميلادية")
_FITR = OfficeHolidayName(en="Eid Al Fitr", ar="عيد الفطر")
_ADHA = OfficeHolidayName(en="Eid Al Adha", ar="عيد الأضحى")
_NATIONAL_DAY = OfficeHolidayName(en="National Day", ar="اليوم الوطني")
_CONFIRMED_HOLIDAYS = {
    date(2026, 1, 1): _NEW_YEAR,
    **dict.fromkeys((date(2026, 3, day) for day in range(19, 23)), _FITR),
    date(2026, 5, 26): OfficeHolidayName(en="Arafat Day", ar="يوم عرفة"),
    **dict.fromkeys((date(2026, 5, day) for day in range(27, 30)), _ADHA),
    date(2026, 6, 15): OfficeHolidayName(en="Hijri New Year", ar="رأس السنة الهجرية"),
    date(2026, 8, 28): OfficeHolidayName(
        en="Prophet Muhammad's Birthday", ar="المولد النبوي الشريف"
    ),
    date(2026, 12, 2): _NATIONAL_DAY,
    date(2026, 12, 3): _NATIONAL_DAY,
    date(2027, 1, 1): _NEW_YEAR,
}


def confirmed_office_holidays(start: date, end: date) -> dict[date, OfficeHolidayName]:
    """Include closures on weekends without inventing shifts on those days."""
    return {
        day: name
        for calendar in (get_settings().extra_office_holidays, _CONFIRMED_HOLIDAYS)
        for day, name in calendar.items()
        if start <= day <= end
    }


def office_holiday_name(day: date, shift: str, crew: str | None) -> OfficeHolidayName | None:
    if shift != SHIFT_OFFICE or crew != OFFICE_CREW_CODE:
        return None
    return _CONFIRMED_HOLIDAYS.get(day) or get_settings().extra_office_holidays.get(day)


def is_office_holiday(day: date, shift: str, crew: str | None) -> bool:
    return office_holiday_name(day, shift, crew) is not None
