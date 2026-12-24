"""Whose paper a form prints on: the letter of the employee number decides.

``T`` staff get the PROTECT masters in ``templates/``, ``G`` staff the GSSG
masters in ``templates/gssg/``. Both sets share file names and tokens. A paper
about nobody, or about ``G`` and ``T`` staff together, has no letter to follow
and stays on PROTECT. So do the company's own letters and registers.

A derived copy (signing, a corrected leave date) keeps the paper it was issued
on: see ``issued_stationery``. The browser prints mirror this in
``frontend/src/lib/stationery.ts``.
"""

from __future__ import annotations

import zipfile
from collections.abc import Iterable, Mapping
from pathlib import Path
from typing import Any, Final, Literal

from app.core.constants import CLASSIFIED_BOOK_FORMS, VEHICLE_LETTER_FORMS

Stationery = Literal["gssg", "protect"]

GSSG_DIR: Final = "gssg"

#: Papers issued by the company, not about one employee. PROTECT only.
COMPANY_PAPERS: Final[frozenset[str]] = (
    CLASSIFIED_BOOK_FORMS | VEHICLE_LETTER_FORMS | {"Report", "Inmate Conduct Violations"}
)

#: Lists of several employees, named in the ``items`` rows instead of the request.
_EMPLOYEE_LISTS: Final[frozenset[str]] = frozenset(
    {"Passport Release List", "Work ID Release List", "UAE ID Release List"}
)


def _is_g(employee_id: str | None) -> bool:
    # A number written without a letter is a G number (core/employee_number.py).
    number = (employee_id or "").strip().upper()
    return number.startswith("G") or number.isdecimal()


def stationery_for(employee_ids: Iterable[str | None]) -> Stationery:
    """GSSG when everyone on the paper is ``G`` staff, else PROTECT."""
    people = list(employee_ids)
    return "gssg" if people and all(map(_is_g, people)) else "protect"


def form_stationery(
    template_id: str, employee_id: str | None, fields: Mapping[str, Any]
) -> Stationery:
    """The paper for a newly issued form."""
    if template_id in COMPANY_PAPERS:
        return "protect"
    if employee_id is None and template_id in _EMPLOYEE_LISTS:
        rows = [row for row in fields.get("items") or [] if isinstance(row, Mapping)]
        return stationery_for(str(row.get("employee_id") or "") for row in rows)
    return stationery_for([employee_id])


def issued_stationery(
    docx_path: Path | None, template_id: str, employee_id: str | None, fields: Mapping[str, Any]
) -> Stationery:
    """The paper an issued DOCX was printed on, read from its own artwork.

    Follows the letter when the file is gone or unreadable.
    """
    if template_id in COMPANY_PAPERS:
        return "protect"
    if docx_path is not None:
        try:
            with zipfile.ZipFile(docx_path) as package:
                protect = any(
                    b'name="PROTECT logo"' in package.read(name)
                    for name in package.namelist()
                    if name.startswith("word/") and name.endswith(".xml")
                )
            return "protect" if protect else "gssg"
        except (OSError, zipfile.BadZipFile):
            pass
    return form_stationery(template_id, employee_id, fields)


def masters_dir(templates_dir: Path, stationery: Stationery) -> Path:
    return templates_dir / GSSG_DIR if stationery == "gssg" else templates_dir
