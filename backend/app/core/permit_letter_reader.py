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
from typing import Any

from docx import Document as open_docx
from docx.oxml.ns import qn

from app.core.book_text import normalize_ar
from app.core.extraction.dates import parse_date
from app.core.extraction.vehicle_licence import normalize_arabic_digits, normalize_emirate
from app.core.permit_letter import PEOPLE_TITLE, VEHICLES_TITLE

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
_TBL, _TR, _TRPR, _TC, _T, _DEL, _DELETED_T, _HYPHEN = (
    qn(f"w:{name}") for name in ("tbl", "tr", "trPr", "tc", "t", "del", "delText", "noBreakHyphen")
)
_TEXT = (_T, _DELETED_T, _HYPHEN, qn("w:p"), qn("w:tab"), qn("w:br"), qn("w:cr"))
_REMOVED = (_DEL, qn("w:moveFrom"))
_YEAR_FIRST = re.compile(r"(\d{4})[/.\-](\d{1,2})[/.\-](\d{1,2})")

LetterRow = dict[str, str | date | None]


@dataclass(slots=True)
class LetterRoster:
    """What the letter's tables say. ``None`` means the table was not found, which is
    not the same as an empty one."""

    people: list[LetterRow] | None = None
    vehicles: list[LetterRow] | None = None
    # What the letter lists that could not be read as a person or a vehicle. Someone who
    # looks gone may be here, so nobody is removed while there is any.
    unread: list[str] = field(default_factory=list)


def _heading_key(text: str) -> str:
    return re.sub(r"\s", "", normalize_ar(text))


_TITLES = {_heading_key(title) for title in (PEOPLE_TITLE, VEHICLES_TITLE)}


def _columns(cells: Sequence[str], headings: Mapping[str, str]) -> dict[int, str]:
    names = {_heading_key(heading): name for heading, name in headings.items()}
    columns: dict[int, str] = {}
    for index, cell in enumerate(cells):
        name = names.get(_heading_key(cell))
        if name and name not in columns.values():
            columns[index] = name
    return columns


def _read_date(text: str) -> date | None:
    if match := _YEAR_FIRST.fullmatch(text):
        try:
            return date(*(int(part) for part in match.groups()))
        except ValueError:
            return None
    return parse_date(text)


def _person(row: dict[str, str]) -> LetterRow | None:
    if not row.get("name"):
        return None
    values: LetterRow = {name: value or None for name, value in row.items()}
    # Older permits list people without an ID, and so do their letters.
    number = normalize_arabic_digits(row["uae_id"])
    values["uae_id"] = number if re.search(r"\d", number) else None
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


@dataclass(slots=True)
class _Row:
    cells: list[str]
    struck: bool  # Deleted with Track Changes on, so still on the paper until accepted.


@dataclass(slots=True)
class _Table:
    """How to read a table's rows, known from its heading row."""

    headings: list[str]
    columns: dict[int, str]
    read: Callable[[dict[str, str]], LetterRow | None]
    entries: list[LetterRow]
    continues: Callable[[dict[str, str]], bool]

    def values(self, row: _Row) -> dict[str, str]:
        """By heading. A dash stands for nothing."""
        return {
            name: row.cells[index] if re.search(r"\w", row.cells[index]) else ""
            for index, name in self.columns.items()
        }


def _is_person(row: dict[str, str]) -> bool:
    return normalize_arabic_digits(row["uae_id"]).startswith("784")


def _is_vehicle(row: dict[str, str]) -> bool:
    emirate = row.get("plate_emirate", "")
    return bool(re.search(r"\d", row["plate_no"])) and bool(normalize_emirate(emirate))


def _cell_text(cell: Any, *, struck: bool) -> str:
    """The text as it reads with tracked changes accepted; all of it for a struck row."""
    words: list[str] = []
    for node in cell.iter(*_TEXT):
        if node.tag == _HYPHEN:
            words.append("-")
        elif node.tag not in (_T, _DELETED_T):
            words.append(" ")
        elif struck or not any(parent.tag in _REMOVED for parent in node.iterancestors()):
            words.append(node.text or "")
    return re.sub(r"\s+", " ", "".join(words)).strip()


def _table_rows(table: Any) -> list[_Row]:
    """Every row, however Word wraps it, with only the cells it really has: python-docx
    leaves some out and repeats a merged one in each column."""
    rows: list[_Row] = []
    for tr in table.iter(_TR):
        if next(tr.iterancestors(_TBL)) is not table:
            continue
        struck = tr.find(f"{_TRPR}/{_DEL}") is not None
        cells = [
            _cell_text(tc, struck=struck)
            for tc in tr.iter(_TC)
            if next(tc.iterancestors(_TR)) is tr
        ]
        rows.append(_Row(cells, struck))
    return rows


def read_permit_letter(path: Path) -> LetterRoster:
    roster = LetterRoster()
    known: _Table | None = None
    body = open_docx(str(path)).element.body
    for table in body.iter(_TBL):
        if next(table.iterancestors(_TBL), None) is not None:
            continue
        rows = _table_rows(table)
        found = _recognise(rows, roster)
        if found is not None:
            known = found
            # A renamed or repeated heading would lose what is under it, so the table is not
            # taken at all.
            other = [
                cell or "—"
                for index, cell in enumerate(found.headings)
                if index not in found.columns
                and (index > 0 or _heading_key(cell) != _heading_key("م"))
            ]
            if other:
                roster.unread.append(_line(other))
                known.entries = []
        elif known is None or not _continues(known, rows):
            # Not one of ours, nor the rest of one split in two. The facts above the tables
            # have two columns; anything wider may be a list with its headings changed.
            wide = [row.cells for row in rows if len(row.cells) > 2 and any(row.cells)]
            if wide:
                roster.unread.append(_line(wide[0]))
            continue
        for row in rows:
            _read_row(row, known, roster.unread)
    if not roster.people and not roster.unread:
        roster.unread.append(PEOPLE_TITLE)
    return roster


def _continues(table: _Table, rows: Sequence[_Row]) -> bool:
    """Whether every row of a table without headings is plainly more of the one before."""
    listed = [row for row in rows if any(row.cells)]
    return bool(listed) and all(
        len(row.cells) == len(table.headings) and table.continues(table.values(row))
        for row in listed
    )


def _recognise(rows: Sequence[_Row], roster: LetterRoster) -> _Table | None:
    for row in rows:
        columns = _columns(row.cells, _PEOPLE_HEADINGS)
        if len(columns) >= 3 and "uae_id" in columns.values():
            roster.people = roster.people or []
            return _Table(row.cells, columns, _person, roster.people, _is_person)
        columns = _columns(row.cells, _VEHICLE_HEADINGS)
        if len(columns) >= 3 and "plate_no" in columns.values():
            roster.vehicles = roster.vehicles or []
            return _Table(row.cells, columns, _vehicle, roster.vehicles, _is_vehicle)
    return None


def _line(cells: Sequence[str]) -> str:
    return " · ".join(cell for cell in cells if cell)


def _read_row(row: _Row, table: _Table, unread: list[str]) -> None:
    text = _line(row.cells)
    if not text or row.cells == table.headings or _heading_key(text) in _TITLES:
        return
    if row.struck or len(row.cells) != len(table.headings):
        unread.append(text)
        return
    values = table.values(row)
    if not any(values.values()):
        return  # Only its number.
    entry = table.read(values)
    if entry is None:
        unread.append(text)
    else:
        table.entries.append(entry)
