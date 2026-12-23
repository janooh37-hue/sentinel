"""Employee numbers: ``G`` or ``T`` followed by 3 or 4 digits.

The letter is part of the number. ``G0123`` and ``T0123`` are two people, so no
comparison may drop it. The frontend mirror is ``frontend/src/lib/gnumber.ts``.
"""

from __future__ import annotations

import re
from typing import Final

EMPLOYEE_LETTERS: Final = ("G", "T")
EMPLOYEE_NUMBER_PATTERN: Final = r"[GT]\d{3,4}"

_NUMBER = re.compile(EMPLOYEE_NUMBER_PATTERN, re.ASCII)


def is_employee_number(value: str) -> bool:
    return _NUMBER.fullmatch(value) is not None


def with_letter(value: str) -> str:
    """Upper-case and strip; a number written without a letter is a ``G`` number."""
    number = (value or "").strip().upper()
    if not number:
        raise ValueError("employee number must be non-empty")
    return number if number.startswith(EMPLOYEE_LETTERS) else "G" + number


def sort_key(employee_id: str) -> tuple[int, int, str]:
    """``G`` before ``T``, each in numeric order; anything else last."""
    letter, digits = employee_id[:1].upper(), employee_id[1:]
    if letter in EMPLOYEE_LETTERS and digits.isdecimal():
        return EMPLOYEE_LETTERS.index(letter), int(digits), ""
    if employee_id.isdecimal():
        return 0, int(employee_id), ""
    return len(EMPLOYEE_LETTERS), 0, employee_id
