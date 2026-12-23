"""Which Al Wathba site an employee belongs to, read from the department.

A department that names Wathba 1 puts its people there. Everyone else, including
people with no department yet, counts as Wathba 2 until they are assigned.
"""

from __future__ import annotations

import re
from typing import Final, Literal

from app.core.book_text import normalize_ar

EmployeeSite = Literal["al_wathba_1", "al_wathba_2"]
EMPLOYEE_SITES: Final[tuple[EmployeeSite, ...]] = ("al_wathba_2", "al_wathba_1")

_ARABIC_DIGITS = str.maketrans("٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹", "01234567890123456789")
# normalize_ar folds the final ta marbuta to ha.
_WATHBA_1 = re.compile(r"(?:وثبه|wathba)\W*1(?!\d)")


def site_of(department: str | None) -> EmployeeSite:
    folded = normalize_ar(department or "").translate(_ARABIC_DIGITS).casefold()
    return "al_wathba_1" if _WATHBA_1.search(folded) else "al_wathba_2"
