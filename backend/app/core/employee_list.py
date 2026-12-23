"""Read a list of employees from pasted cells or an ``.xlsx`` file.

Both sources become the same text rows, so one set of checks covers them
(``employee_bulk_service``). Nothing here touches the database.
"""

from __future__ import annotations

import csv
import io
import re
import zipfile
from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from datetime import date, datetime
from typing import Any, Final

from openpyxl import Workbook, load_workbook
from openpyxl.styles import Font, PatternFill
from openpyxl.utils import get_column_letter

from app.core.book_text import normalize_ar

MAX_FILE_BYTES: Final = 5 * 1024 * 1024
MAX_ROWS: Final = 500
MAX_CELL: Final = 512
_MAX_EXPANDED_BYTES: Final = 50 * 1024 * 1024
_MAX_COLUMNS: Final = 60
# Rows a sheet may hold, blank ones included, before it is refused.
_MAX_SHEET_ROWS: Final = 5_000
# Titles and logos sit above the headings in most office lists.
_HEADER_SEARCH_ROWS: Final = 15

#: Template order, also assumed for a list pasted without headings.
FIELDS: Final = (
    "id",
    "name_ar",
    "name_en",
    "department",
    "position",
    "contact",
    "nationality",
    "doj",
)
_TEMPLATE_HEADINGS: Final = (
    ("رقم الموظف", "Employee number"),
    ("الاسم بالعربية", "Arabic name"),
    ("الاسم بالإنجليزية", "English name"),
    ("القسم", "Department"),
    ("المسمى الوظيفي", "Job title"),
    ("رقم الهاتف", "Phone"),
    ("الجنسية", "Nationality"),
    ("تاريخ الالتحاق", "Joining date"),
)

_ALIASES: Final[dict[str, tuple[str, ...]]] = {
    "id": (
        "employee number", "employee no", "employee id", "employee code", "emp no", "emp id",
        "emp code", "emp number", "staff no", "staff number", "staff id", "id", "g", "t", "g no",
        "t no", "g number", "t number", "gt number", "رقم الموظف", "الرقم الوظيفي", "رقم وظيفي",
        "الرقم", "رقم g", "رقم t",
    ),
    "name_ar": (
        "arabic name", "name arabic", "name in arabic", "name ar", "الاسم بالعربيه",
        "الاسم بالعربي", "الاسم العربي", "الاسم باللغه العربيه", "الاسم عربي",
    ),
    "name_en": (
        "english name", "name english", "name in english", "name en", "الاسم بالانجليزيه",
        "الاسم بالانجليزي", "الاسم الانجليزي", "الاسم باللغه الانجليزيه", "الاسم انجليزي",
    ),
    "name": ("name", "full name", "employee name", "staff name", "الاسم", "اسم الموظف", "الاسم الكامل"),
    "department": ("department", "dept", "القسم", "الاداره", "الوثبه", "wathba", "al wathba"),
    "position": (
        "job title", "position", "title", "designation", "job", "المسمي الوظيفي", "الوظيفه",
        "المهنه", "المسمي",
    ),
    "contact": (
        "phone", "phone no", "phone number", "mobile", "mobile no", "mobile number", "contact",
        "contact no", "contact number", "الهاتف", "رقم الهاتف", "الهاتف المتحرك", "المتحرك",
        "رقم المتحرك", "الجوال", "رقم الجوال", "الموبايل", "رقم الموبايل",
    ),
    "nationality": ("nationality", "الجنسيه"),
    "doj": (
        "joining date", "date of joining", "join date", "doj", "start date", "hire date",
        "تاريخ الالتحاق", "تاريخ التعيين", "تاريخ المباشره", "تاريخ الانضمام", "تاريخ الالتحاق بالعمل",
    ),
}  # fmt: skip
_FIELD_BY_HEADING: Final = {alias: field for field, names in _ALIASES.items() for alias in names}

_ARABIC = re.compile(r"[\u0600-\u06ff]")
_LATIN = re.compile(r"[A-Za-z]")
_PUNCTUATION = re.compile(r"[^\w\s]|_")
_NUMBER_CELL = re.compile(r"[GT][\s_-]*\d{2,6}", re.IGNORECASE)


class EmployeeListError(ValueError):
    """The whole list is unusable; ``code`` is a stable API error code."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


@dataclass(frozen=True, slots=True)
class EmployeeList:
    #: ``(row number in the source, field -> text)``
    rows: list[tuple[int, dict[str, str]]]
    headings_found: bool
    unused_headings: list[str]


def has_arabic(text: str) -> bool:
    return _ARABIC.search(text) is not None


def has_latin(text: str) -> bool:
    return _LATIN.search(text) is not None


def _heading(cell: str) -> str:
    return " ".join(_PUNCTUATION.sub(" ", normalize_ar(cell)).casefold().split())


def _heading_field(cell: str) -> str | None:
    """The field a heading names; the template prints both languages in one cell."""
    whole = _FIELD_BY_HEADING.get(_heading(cell))
    if whole is not None or "\n" not in cell:
        return whole
    fields = {_FIELD_BY_HEADING.get(_heading(part)) for part in cell.splitlines() if part.strip()}
    return fields.pop() if len(fields) == 1 else None


def _find_headings(grid: Sequence[Sequence[str]]) -> tuple[int, dict[int, str]] | None:
    for index, row in enumerate(grid[:_HEADER_SEARCH_ROWS]):
        columns: dict[int, str] = {}
        for column, cell in enumerate(row):
            field = _heading_field(cell)
            if field is not None and field not in columns.values():
                columns[column] = field
        if len(columns) >= 2 and "id" in columns.values():
            return index, columns
    return None


def _positional_columns(grid: Sequence[Sequence[str]]) -> dict[int, str]:
    """Template order, starting at the column that holds the employee numbers."""
    hits: dict[int, int] = {}
    for row in grid:
        for column, cell in enumerate(row):
            if _NUMBER_CELL.fullmatch(cell):
                hits[column] = hits.get(column, 0) + 1
    start = max(hits, key=lambda column: (hits[column], -column)) if hits else 0
    return {start + offset: field for offset, field in enumerate(FIELDS)}


def _place_names(values: dict[str, str]) -> None:
    """Names go by their script: lists label and order the two columns freely."""
    names = [values.pop(key, "") for key in ("name_ar", "name_en", "name")]
    if has_arabic(names[1]) and not has_arabic(names[0]):
        names[0], names[1] = names[1], names[0]
    elif names[0] and not has_arabic(names[0]) and has_latin(names[0]) and not names[1]:
        names[0], names[1] = "", names[0]
    if names[2]:
        slot = 0 if has_arabic(names[2]) else 1
        names[slot] = names[slot] or names[2]
    values["name_ar"], values["name_en"] = names[0], names[1]


def _read_grid(grid: Sequence[Sequence[str]]) -> EmployeeList:
    found = _find_headings(grid)
    first, columns = (found[0] + 1, found[1]) if found else (0, _positional_columns(grid))
    rows: list[tuple[int, dict[str, str]]] = []
    for index, row in enumerate(grid[first:], start=first + 1):
        values = {
            field: row[column] if column < len(row) else "" for column, field in columns.items()
        }
        if not any(values.values()):
            continue
        if len(rows) == MAX_ROWS:
            raise EmployeeListError(
                "EMPLOYEE_LIST_TOO_LONG", f"A list can hold at most {MAX_ROWS} employees."
            )
        _place_names(values)
        rows.append((index, {field: values.get(field, "") for field in FIELDS}))
    if not rows:
        raise EmployeeListError("EMPLOYEE_LIST_EMPTY", "No employees were found in the list.")
    unused = (
        [
            " ".join(cell.split())
            for i, cell in enumerate(grid[found[0]])
            if cell and i not in columns
        ]
        if found
        else []
    )
    return EmployeeList(rows=rows, headings_found=found is not None, unused_headings=unused)


def _text(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, datetime):
        return value.date().isoformat()
    if isinstance(value, date):
        return value.isoformat()
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return str(value).strip()[:MAX_CELL]


def read_text(text: str) -> EmployeeList:
    """Cells copied from Excel arrive tab separated, with quotes around line breaks."""
    delimiter = "\t" if "\t" in text else ","
    try:
        grid = [
            [_text(cell) for cell in row[:_MAX_COLUMNS]]
            for row in csv.reader(io.StringIO(text), delimiter=delimiter)
        ]
    except csv.Error as exc:
        raise EmployeeListError("EMPLOYEE_LIST_UNREADABLE", "The list could not be read.") from exc
    return _read_grid(grid)


def _sheet_grid(rows: Iterable[tuple[Any, ...]]) -> list[list[str]]:
    grid: list[list[str]] = []
    for index, row in enumerate(rows):
        if index == _MAX_SHEET_ROWS:
            raise EmployeeListError(
                "EMPLOYEE_LIST_TOO_LONG", f"A list can hold at most {MAX_ROWS} employees."
            )
        grid.append([_text(cell) for cell in row[:_MAX_COLUMNS]])
    return grid


def read_workbook(data: bytes) -> EmployeeList:
    if len(data) > MAX_FILE_BYTES:
        raise EmployeeListError(
            "EMPLOYEE_LIST_FILE_TOO_LARGE",
            f"The file is larger than {MAX_FILE_BYTES // (1024 * 1024)} MB.",
        )
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            if sum(member.file_size for member in archive.infolist()) > _MAX_EXPANDED_BYTES:
                raise EmployeeListError(
                    "EMPLOYEE_LIST_FILE_TOO_LARGE", "The file is too large once opened."
                )
        workbook = load_workbook(io.BytesIO(data), read_only=True, data_only=True)
        try:
            # Read lazily: the first sheet with our headings wins, else the first sheet.
            fallback: list[list[str]] | None = None
            for sheet in workbook.worksheets:
                # Some exporters record a wrong used range; read what is there.
                sheet.reset_dimensions()
                grid = _sheet_grid(sheet.iter_rows(values_only=True))
                if _find_headings(grid) is not None:
                    return _read_grid(grid)
                fallback = grid if fallback is None else fallback
        finally:
            workbook.close()
    except EmployeeListError:
        raise
    except Exception as exc:  # openpyxl raises many types for a damaged file
        raise EmployeeListError(
            "EMPLOYEE_LIST_UNREADABLE", "This is not a readable Excel (.xlsx) file."
        ) from exc
    return _read_grid(fallback or [])


def build_template() -> bytes:
    workbook = Workbook()
    sheet = workbook.active
    assert sheet is not None
    sheet.title = "Employees"
    sheet.append([f"{ar}\n{en}" for ar, en in _TEMPLATE_HEADINGS])
    for index, width in enumerate((18, 32, 32, 38, 22, 18, 18, 18), start=1):
        letter = get_column_letter(index)
        sheet.column_dimensions[letter].width = width
        cell = sheet.cell(row=1, column=index)
        cell.font = Font(bold=True)
        cell.fill = PatternFill("solid", fgColor="DCE6F1")
        cell.alignment = cell.alignment.copy(wrap_text=True, vertical="center")
    # Text cells keep leading zeros in numbers and phones.
    for row in range(2, MAX_ROWS + 2):
        for column in (1, 6):
            sheet.cell(row=row, column=column).number_format = "@"
        sheet.cell(row=row, column=8).number_format = "dd/mm/yyyy"
    sheet.row_dimensions[1].height = 34
    sheet.freeze_panes = "A2"
    out = io.BytesIO()
    workbook.save(out)
    return out.getvalue()
