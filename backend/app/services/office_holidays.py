"""Confirmed site closures, by local operational date, never by today's employee unit."""

from datetime import date

from app.config import get_settings
from app.services.workforce_seed_service import OFFICE_CREW_CODE, SHIFT_OFFICE

HOLIDAY_REASON = "OFFICE_PUBLIC_HOLIDAY"
# Confirmed UAE private-sector dates, not recurring rules. MoHRE announcements
# of 23 Feb (Ramadan completed 30 days), 18 May and 13 Nov 2026 respectively.
_CONFIRMED_HOLIDAYS = frozenset(
    {
        *(date(2026, 3, day) for day in range(19, 23)),  # Eid Al Fitr
        *(date(2026, 5, day) for day in range(26, 30)),  # Arafat and Eid Al Adha
        date(2026, 12, 2),  # Eid Al Etihad
        date(2026, 12, 3),
    }
)


def is_office_holiday(day: date, shift: str, crew: str | None) -> bool:
    return (
        shift == SHIFT_OFFICE
        and crew == OFFICE_CREW_CODE
        and (day in _CONFIRMED_HOLIDAYS or day in get_settings().extra_office_holidays)
    )
