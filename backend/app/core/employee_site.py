"""The Al Wathba site an employee is based at.

Both sites hold the same departments, units and posts, so the site is stored on
its own (``Employee.site``) and never worked out from the department. Everyone is
at Wathba 2 until assigned to Wathba 1.
"""

from __future__ import annotations

import re
from typing import Final, Literal

from app.core.book_text import normalize_ar

EmployeeSite = Literal["al_wathba_1", "al_wathba_2"]
#: The third choice in a list of new employees: on our roster, working outside both
#: sites. It is stored as the Loaned status, never as a site.
LOANED: Final = "loaned"
DEFAULT_SITE: Final[EmployeeSite] = "al_wathba_2"
EMPLOYEE_SITES: Final[tuple[EmployeeSite, ...]] = ("al_wathba_2", "al_wathba_1")
#: The sites as named in letters and messages.
SITE_NAMES_AR: Final[dict[str, str]] = {"al_wathba_1": "الوثبة 1", "al_wathba_2": "الوثبة 2"}
SITE_NAMES_EN: Final[dict[str, str]] = {
    "al_wathba_1": "Al Wathba 1",
    "al_wathba_2": "Al Wathba 2",
}

_ARABIC_DIGITS = str.maketrans("٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹", "01234567890123456789")
# normalize_ar folds the final ta marbuta to ha and alef maqsura to ya.
_NAME = r"(?:(?:al\W*)?wathba|(?:ال)?وثبه)\W*(?:(?:رقم|no|number)\W*)?"
_FIRST = r"(?:1(?!\d)|الاولي\b|one\b)"
_SECOND = r"(?:2(?!\d)|الثانيه\b|two\b)"
_WHOLE = re.compile(rf"(?P<name>{_NAME})?(?:(?P<first>{_FIRST})|{_SECOND})")
_LOANED_WORDS: Final = frozenset(
    {"on", "loan", "loaned", "ملحق", "ملحقه", "الملحق", "معار", "معاره", "المعار"}
)
_NAMES_FIRST = re.compile(_NAME + _FIRST)


def _fold(text: str) -> str:
    return normalize_ar(text.replace("_", " ")).translate(_ARABIC_DIGITS).casefold()


def read_site(text: str, *, named: bool = False) -> EmployeeSite | None:
    """The site a list cell stands for: ``1``, ``الوثبة 2``, ``Wathba 1``. Else ``None``.

    ``named`` accepts only text that says Wathba: in a unit or post cell a bare
    ``1`` or ``الأولى`` is that unit or post, not a site.
    """
    match = _WHOLE.fullmatch(_fold(text))
    if match is None or (named and match["name"] is None):
        return None
    return "al_wathba_1" if match["first"] else "al_wathba_2"


def is_loaned(text: str) -> bool:
    """True for a work site cell that says loaned: ``Loaned``, ``ملحق``, ``Loaned - ملحق``."""
    words = set(re.findall(r"\w+", _fold(text)))
    return words <= _LOANED_WORDS and bool(words - {"on"})


def names_wathba_1(department: str) -> bool:
    """True when a longer department name says Wathba 1, for lists without a site column."""
    return _NAMES_FIRST.search(_fold(department)) is not None
