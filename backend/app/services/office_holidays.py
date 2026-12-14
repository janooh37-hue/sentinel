"""Confirmed site closures, by local operational date, never by today's employee unit."""

from datetime import date

from app.config import get_settings
from app.services.workforce_seed_service import OFFICE_CREW_CODE, SHIFT_OFFICE

HOLIDAY_REASON = "OFFICE_PUBLIC_HOLIDAY"
# Organization-confirmed National Day closure. No annual or lunar extrapolation.
_NATIONAL_DAY_2026 = frozenset({date(2026, 12, 1), date(2026, 12, 2)})


def is_office_holiday(day: date, shift: str, crew: str | None) -> bool:
    return (
        shift == SHIFT_OFFICE
        and crew == OFFICE_CREW_CODE
        and (day in _NATIONAL_DAY_2026 or day in get_settings().extra_office_holidays)
    )
