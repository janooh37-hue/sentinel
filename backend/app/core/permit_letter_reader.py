"""Reads the people and vehicles tables back out of a permit letter edited in Word.

The tables are the ones ``core.permit_letter`` builds. Columns are found by their
heading, so a moved or missing column does not shift the others. Pure: no DB.
"""

from __future__ import annotations

import re
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import date
from pathlib import Path

from docx import Document as open_docx

from app.core.book_text import normalize_ar
from app.core.extraction.dates import parse_date
from app.core.extraction.vehicle_licence import normalize_arabic_digits, normalize_emirate

_PEOPLE_HEADINGS = {
    "الاسم": "name",
    "رقم الهوية": "uae_id",
    "الجنسية": "nationality",
    "المهنة": "role",
}
_VEHICLE_HEADINGS = {
    "اللوحة": "plate_no",
    "الإمارة": "plate_emirate",
    "الفئة": "plate_category",
    "رقم المرور": "traffic_no",
    "الطراز / النوع": "make_model",
    "اللون": "colour",
    "انتهاء الرخصة": "reg_expiry",
}
_YEAR_FIRST = re.compile(r"(\d{4})[/.\-](\d{1,2})[/.\-](\d{1,2})")

LetterRow = dict[str, str | date | None]


@dataclass(slots=True)
class LetterRoster:
    """What the letter's tables say. ``None`` means the table was not found, which is
    not the same as an empty one."""

    people: list[LetterRow] | None = None
    vehicles: list[LetterRow] | None = None
    # Rows with something in them that could not be read as a person or a vehicle.
    unread: list[str] = field(default_factory=list)


def _heading_key(text: str) -> str:
    return re.sub(r"\s", "", normalize_ar(text))


def _columns(cells: Sequence[str], headings: Mapping[str, str]) -> dict[int, str]:
    names = {_heading_key(heading): name for heading, name in headings.items()}
    return {
        index: names[key]
        for index, cell in enumerate(cells)
        if (key := _heading_key(cell)) in names
    }


def _rows(
    table: Sequence[Sequence[str]], headings: Mapping[str, str], required: str
) -> list[dict[str, str]] | None:
    """The rows under the heading row, blank ones left out; ``None`` for another table."""
    for at, cells in enumerate(table):
        columns = _columns(cells, headings)
        if len(columns) >= 3 and required in columns.values():
            rows = [{name: row[i] for i, name in columns.items()} for row in table[at + 1 :]]
            return [row for row in rows if any(row.values())]
    return None


def _read_date(text: str) -> date | None:
    if match := _YEAR_FIRST.fullmatch(text):
        try:
            return date(*(int(part) for part in match.groups()))
        except ValueError:
            return None
    return parse_date(text)


def _person(row: dict[str, str]) -> LetterRow | None:
    if not row.get("name") or not row.get("uae_id"):
        return None
    values: LetterRow = {name: value or None for name, value in row.items()}
    values["uae_id"] = normalize_arabic_digits(row["uae_id"])
    return values


def _vehicle(row: dict[str, str]) -> LetterRow | None:
    # A vehicle may be on a permit without its plate, so another detail will do.
    if not any(row.get(name) for name in ("plate_no", "traffic_no", "make_model")):
        return None
    values: LetterRow = {name: value or None for name, value in row.items()}
    for name in ("plate_no", "traffic_no"):
        if row.get(name):
            values[name] = normalize_arabic_digits(row[name])
    if row.get("plate_emirate"):
        values["plate_emirate"] = normalize_emirate(row["plate_emirate"]) or row["plate_emirate"]
    if row.get("reg_expiry"):
        expiry = _read_date(normalize_arabic_digits(row["reg_expiry"]))
        if expiry is None:
            return None
        values["reg_expiry"] = expiry
    return values


def read_permit_letter(path: Path) -> LetterRoster:
    roster = LetterRoster()
    for table in open_docx(str(path)).tables:
        text = [
            [re.sub(r"\s+", " ", cell.text).strip() for cell in row.cells] for row in table.rows
        ]
        if roster.people is None:
            rows = _rows(text, _PEOPLE_HEADINGS, "uae_id")
            if rows is not None:
                roster.people = _read_all(rows, _person, roster.unread)
                continue
        if roster.vehicles is None:
            rows = _rows(text, _VEHICLE_HEADINGS, "plate_no")
            if rows is not None:
                roster.vehicles = _read_all(rows, _vehicle, roster.unread)
    return roster


def _read_all(
    rows: Sequence[dict[str, str]],
    read: Callable[[dict[str, str]], LetterRow | None],
    unread: list[str],
) -> list[LetterRow]:
    entries: list[LetterRow] = []
    for row in rows:
        entry = read(row)
        if entry is None:
            unread.append(" · ".join(value for value in row.values() if value))
        else:
            entries.append(entry)
    return entries
