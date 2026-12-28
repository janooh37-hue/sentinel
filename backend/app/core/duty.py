"""Duty-location seed vocabulary.

The seed **units** are offered as suggestions in the roster/transfer UI; they
are *not* a hard enum — ``Employee.duty_unit`` is a free-form string so new units
may appear. Stored as the Arabic string.
"""

from __future__ import annotations

from typing import Annotated, Final

from pydantic import AfterValidator

OFFICE_UNIT: Final = "الدوام الرسمي"

#: Female staff. The unit only sets them apart: they may keep Official Hours, work
#: Fridays with the office, or work a company's shifts.
FEMALE_STAFF_UNIT: Final = "العنصر النسائي"
#: Its name on English screens. The Arabic name is the one stored.
FEMALE_STAFF_UNIT_EN: Final = "Female Staff"

# Order matters: the rail / dropdown renders them in this sequence.
SEED_UNITS: Final[tuple[str, ...]] = (
    OFFICE_UNIT,
    "السرية الأولى",
    "السرية الثانية",
    "السرية الثالثة",
    "السرية الرابعة",
    "السرية الخامسة",
    FEMALE_STAFF_UNIT,
)


def _stored_unit(name: str) -> str:
    if " ".join(name.split()).casefold() == FEMALE_STAFF_UNIT_EN.casefold():
        return FEMALE_STAFF_UNIT
    return name


#: A unit as typed. The English name must not start a second unit.
DutyUnitName = Annotated[str, AfterValidator(_stored_unit)]


def is_seed_unit(name: str | None) -> bool:
    """True when ``name`` is one of the seed units (exact match)."""
    return name in SEED_UNITS
