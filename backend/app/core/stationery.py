"""Whose paper a form prints on.

Two sets of masters share file names and tokens: PROTECT in ``templates/`` and
GSSG in ``templates/gssg/``. The company is moving to PROTECT. Until then a new
paper takes the first of these that applies:

1. ``PaperRules.protect_only``: the move is complete, everything is PROTECT;
2. the choice made by hand on that document;
3. the choice made by hand for that form in Settings;
4. the letter of the employee number: ``G`` is GSSG, ``T`` is PROTECT.

A paper about nobody, or about ``G`` and ``T`` staff together, has no letter to
follow and is PROTECT, as are the company's own letters and registers.

A derived copy (signing, a corrected leave date) keeps the paper it was issued
on: see ``issued_stationery``. The browser prints mirror this in
``frontend/src/lib/stationery.ts``.
"""

from __future__ import annotations

import zipfile
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Final, Literal

from app.core.constants import CLASSIFIED_BOOK_FORMS, TEMPLATE_FILES, VEHICLE_LETTER_FORMS

Stationery = Literal["gssg", "protect"]

GSSG_DIR: Final = "gssg"

#: Where a document's hand-made choice is kept in ``BookVersion.fields``.
STATIONERY_KEY: Final = "_stationery"

#: Papers issued by the company, not about one employee: no letter to follow.
COMPANY_PAPERS: Final[frozenset[str]] = (
    CLASSIFIED_BOOK_FORMS | VEHICLE_LETTER_FORMS | {"Report", "Inmate Conduct Violations"}
)

#: Papers with a letterhead that are not Word forms.
TIME_SHEET: Final = "Monthly Time Sheet"
PRINTS: Final[tuple[str, ...]] = (
    TIME_SHEET,
    "Activity Statement",
    "Attendance Statement",
    "Leave Report",
    "Armory Paper",
)

#: Everything Settings can put on one paper by hand.
PAPERS: Final[frozenset[str]] = frozenset(TEMPLATE_FILES) | frozenset(PRINTS)

#: Lists of several employees, named in the ``items`` rows instead of the request.
_EMPLOYEE_LISTS: Final[frozenset[str]] = frozenset(
    {"Passport Release List", "Work ID Release List", "UAE ID Release List"}
)


@dataclass(frozen=True, slots=True)
class PaperRules:
    """The hand-made choices in Settings."""

    protect_only: bool = False
    forms: Mapping[str, Stationery] = field(default_factory=dict)


AUTOMATIC: Final = PaperRules()


def _is_g(employee_id: str | None) -> bool:
    # A number written without a letter is a G number (core/employee_number.py).
    number = (employee_id or "").strip().upper()
    return number.startswith("G") or number.isdecimal()


def stationery_for(employee_ids: Iterable[str | None]) -> Stationery:
    """GSSG when everyone on the paper is ``G`` staff, else PROTECT."""
    people = list(employee_ids)
    return "gssg" if people and all(map(_is_g, people)) else "protect"


def new_stationery(
    paper: str,
    employee_id: str | None = None,
    fields: Mapping[str, Any] | None = None,
    *,
    chosen: Stationery | None = None,
    rules: PaperRules = AUTOMATIC,
) -> Stationery:
    """The paper for a newly issued form. The module docstring gives the order."""
    if rules.protect_only:
        return "protect"
    if picked := chosen or rules.forms.get(paper):
        return picked
    if paper in COMPANY_PAPERS:
        return "protect"
    if employee_id is None and paper in _EMPLOYEE_LISTS:
        rows = [row for row in (fields or {}).get("items") or [] if isinstance(row, Mapping)]
        return stationery_for(str(row.get("employee_id") or "") for row in rows)
    return stationery_for([employee_id])


def issued_stationery(docx_path: Path | None) -> Stationery | None:
    """The paper an issued DOCX was printed on, read from its own artwork.

    None when the file is gone or unreadable.
    """
    if docx_path is None:
        return None
    try:
        with zipfile.ZipFile(docx_path) as package:
            protect = any(
                b'name="PROTECT logo"' in package.read(name)
                for name in package.namelist()
                if name.startswith("word/") and name.endswith(".xml")
            )
    except (OSError, zipfile.BadZipFile):
        return None
    return "protect" if protect else "gssg"


def masters_dir(templates_dir: Path, stationery: Stationery) -> Path:
    return templates_dir / GSSG_DIR if stationery == "gssg" else templates_dir
