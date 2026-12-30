"""Duty-location seed vocabulary.

The seed **units** are offered as suggestions in the roster/transfer UI; they
are *not* a hard enum — ``Employee.duty_unit`` is a free-form string so new units
may appear. Stored as the Arabic string.
"""

from __future__ import annotations

from typing import Annotated, Final, Literal, get_args

from pydantic import AfterValidator

from app.core.employee_site import EmployeeSite

OFFICE_UNIT: Final = "الدوام الرسمي"

#: The units with a schedule of their own, in the order they are listed.
ScheduleUnit = Literal[
    "الدوام الرسمي",
    "السرية الأولى",
    "السرية الثانية",
    "السرية الثالثة",
    "السرية الرابعة",
    "السرية الخامسة",
]
SCHEDULE_UNITS: Final[tuple[str, ...]] = get_args(ScheduleUnit)

#: Female staff. The unit only sets them apart; ``Employee.works_with`` says whether they
#: keep Official Hours, and Fridays with the office, or work a company's shifts.
FEMALE_STAFF_UNIT: Final = "العنصر النسائي"
#: Its name on English screens. The Arabic name is the one stored.
FEMALE_STAFF_UNIT_EN: Final = "Female Staff"

# Order matters: the rail / dropdown renders them in this sequence.
SEED_UNITS: Final[tuple[str, ...]] = (*SCHEDULE_UNITS, FEMALE_STAFF_UNIT)


def unit_site(unit: str, site: EmployeeSite) -> EmployeeSite | None:
    """The site that tells ``unit`` from its namesake; female staff are one section for both."""
    return None if unit.strip() == FEMALE_STAFF_UNIT else site


def schedule_unit(unit: str | None, works_with: str | None) -> str:
    """The unit whose schedule someone follows: their own, except for female staff."""
    unit = (unit or "").strip()
    return (works_with or OFFICE_UNIT) if unit == FEMALE_STAFF_UNIT else unit


def works_with_after(
    old_unit: str | None, new_unit: str | None, works_with: str | None
) -> str | None:
    """The choice after a move: someone from a company goes on working its shifts."""
    old_unit, new_unit = (old_unit or "").strip(), (new_unit or "").strip()
    if new_unit and new_unit != FEMALE_STAFF_UNIT:
        return None
    if new_unit and old_unit in SCHEDULE_UNITS:
        return old_unit
    # Without a unit it is kept, for a return from another site.
    return works_with


def unit_label(unit: str, language: str) -> str:
    """A unit as shown: only female staff have an English name."""
    return FEMALE_STAFF_UNIT_EN if language == "en" and unit == FEMALE_STAFF_UNIT else unit


def _stored_unit(name: str) -> str:
    plain = " ".join(name.split())
    if plain == FEMALE_STAFF_UNIT or plain.casefold() == FEMALE_STAFF_UNIT_EN.casefold():
        return FEMALE_STAFF_UNIT
    return name


#: A unit as typed. Neither the English name nor extra spaces may start a second unit.
DutyUnitName = Annotated[str, AfterValidator(_stored_unit)]


def is_seed_unit(name: str | None) -> bool:
    """True when ``name`` is one of the seed units (exact match)."""
    return name in SEED_UNITS
