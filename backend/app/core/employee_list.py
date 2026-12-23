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
from dataclasses import dataclass, replace
from datetime import date, datetime
from typing import Any, Final

from openpyxl import Workbook, load_workbook
from openpyxl.styles import Font, PatternFill
from openpyxl.utils import get_column_letter
from openpyxl.worksheet.datavalidation import DataValidation

from app.core.book_text import normalize_ar

MAX_FILE_BYTES: Final = 5 * 1024 * 1024
MAX_ROWS: Final = 500
MAX_CELL: Final = 512
_MAX_EXPANDED_BYTES: Final = 50 * 1024 * 1024
_MAX_COLUMNS: Final = 60
# Filled rows read from one sheet: far more than a list can hold.
_MAX_SHEET_ROWS: Final = 5_000
# Formatting often reaches far below a list. After this many blank rows it has ended.
_MAX_BLANK_ROWS: Final = 10_000
# Titles and logos sit above the headings in most office lists.
_HEADER_SEARCH_ROWS: Final = 15

#: Template order, also assumed for a list pasted without headings.
FIELDS: Final = (
    "id",
    "name_ar",
    "name_en",
    "site",
    "department",
    "duty_unit",
    "duty_post",
    "position",
    "contact",
    "nationality",
    "doj",
    "uae_id_no",
    "uae_id_expiry",
    "passport_no",
    "passport_expiry",
    "dob",
)
_TEMPLATE_HEADINGS: Final = (
    ("رقم الموظف", "Employee number"),
    ("الاسم بالعربية", "Arabic name"),
    ("الاسم بالإنجليزية", "English name"),
    ("مقر العمل", "Work site"),
    ("القسم الأصلي", "Home department"),
    ("الوحدة الأصلية", "Home unit"),
    ("نقطة العمل الأصلية", "Home post"),
    ("المسمى الوظيفي", "Job title"),
    ("رقم الهاتف", "Phone"),
    ("الجنسية", "Nationality"),
    ("تاريخ الالتحاق", "Joining date"),
    ("رقم الهوية الإماراتية", "UAE ID"),
    ("انتهاء الهوية الإماراتية", "UAE ID expiry"),
    ("رقم الجواز", "Passport"),
    ("انتهاء الجواز", "Passport expiry"),
    ("تاريخ الميلاد", "Date of birth"),
)

_EXPIRY_EN: Final = (
    "expiry", "expiry date", "expire", "expire date", "expires", "exp", "exp date", "expiration",
    "expiration date", "date of expiry",
)  # fmt: skip
_EXPIRY_AR: Final = (
    "انتهاء", "تاريخ انتهاء", "صلاحيه", "تاريخ صلاحيه", "انتهاء صلاحيه", "تاريخ انتهاء صلاحيه",
)  # fmt: skip


def _expiry_of(english: tuple[str, ...], arabic: tuple[str, ...]) -> tuple[str, ...]:
    return tuple(f"{name} {word}" for name in english for word in _EXPIRY_EN) + tuple(
        f"{word} {name}" for name in arabic for word in _EXPIRY_AR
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
    "site": (
        "site", "work site", "wathba", "al wathba", "الوثبه", "المقر", "مقر العمل",
    ),
    "department": ("department", "dept", "home department", "القسم", "القسم الاصلي", "الاداره"),
    "duty_unit": (
        "unit", "duty unit", "home unit", "duty location", "home duty location", "الوحده",
        "الوحده الاصليه", "السريه", "مكان العمل", "موقع العمل",
    ),
    "duty_post": ("post", "duty post", "home post", "النقطه", "نقطه العمل", "نقطه العمل الاصليه"),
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
    "status": (
        "status", "employee status", "employment status", "الحاله", "الحاله الوظيفيه",
        "حاله الموظف",
    ),
    "doj": (
        "joining date", "date of joining", "join date", "doj", "start date", "hire date",
        "تاريخ الالتحاق", "تاريخ التعيين", "تاريخ المباشره", "تاريخ الانضمام", "تاريخ الالتحاق بالعمل",
    ),
    "uae_id_no": (
        "uae id", "uae id no", "uae id number", "emirates id", "emirates id no",
        "emirates id number", "eid", "eid no", "eid number", "الهويه", "رقم الهويه",
        "الهويه الاماراتيه", "رقم الهويه الاماراتيه", "هويه الامارات", "رقم هويه الامارات",
        "بطاقه الهويه", "رقم بطاقه الهويه",
    ),
    "uae_id_expiry": _expiry_of(
        ("uae id", "emirates id", "eid", "id"),
        ("الهويه", "الهويه الاماراتيه", "هويه الامارات", "بطاقه الهويه"),
    ),
    "passport_no": (
        "passport", "passport no", "passport number", "الجواز", "رقم الجواز", "جواز السفر",
        "رقم جواز السفر",
    ),
    "passport_expiry": _expiry_of(("passport",), ("الجواز", "جواز السفر")),
    # Which document it is for comes from the column before it.
    "expiry": (
        *_EXPIRY_EN, "الانتهاء", "تاريخ الانتهاء", "الصلاحيه", "انتهاء الصلاحيه",
        "تاريخ انتهاء الصلاحيه",
    ),
    "dob": (
        "dob", "d o b", "date of birth", "birth date", "birthdate", "birthday", "تاريخ الميلاد",
        "الميلاد", "تاريخ الولاده",
    ),
}  # fmt: skip
#: May stand between a document and its expiry; any other heading ends that document.
_ISSUE_HEADINGS: Final = frozenset({
    "issue date", "date of issue", "issued", "issue", "issue place", "place of issue",
    "تاريخ الاصدار", "الاصدار", "مكان الاصدار", "جهه الاصدار",
})  # fmt: skip
_FIELD_BY_HEADING: Final = {alias: field for field, names in _ALIASES.items() for alias in names}

#: Read when a list has it. Not in the template: new people are Active, or Loaned by site.
_EXTRA_FIELDS: Final = ("status",)

#: Also the usual heading of a serial column: a clearer number heading wins.
_WEAK_NUMBER_HEADINGS: Final = frozenset({"id", "g", "t", "الرقم"})

_ARABIC = re.compile(r"[\u0600-\u06ff]")
_LATIN = re.compile(r"[A-Za-z]")
_PUNCTUATION = re.compile(r"[^\w\s]|_")
_HEADING_PARTS = re.compile(r"[\n/\\|()\[\]\u2013\u2014-]+")
_SCRIPT_RUNS = re.compile(r"[\u0600-\u06ff\s]+|[^\u0600-\u06ff]+")
_NUMBER_CELL = re.compile(r"[GT][\s_-]*\d{2,6}", re.IGNORECASE)


class EmployeeListError(ValueError):
    """The whole list is unusable; ``code`` is a stable API error code."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


def _too_long() -> EmployeeListError:
    return EmployeeListError(
        "EMPLOYEE_LIST_TOO_LONG", f"A list can hold at most {MAX_ROWS} employees."
    )


@dataclass(frozen=True, slots=True)
class EmployeeList:
    #: ``(row number in the source, field -> text)``
    rows: list[tuple[int, dict[str, str]]]
    headings_found: bool
    unused_headings: list[str]
    #: The sheet that was read, and the others that also hold people.
    sheet: str | None = None
    other_sheets: tuple[str, ...] = ()


def has_arabic(text: str) -> bool:
    return _ARABIC.search(text) is not None


def has_latin(text: str) -> bool:
    return _LATIN.search(text) is not None


def _heading(cell: str) -> str:
    return " ".join(_PUNCTUATION.sub(" ", normalize_ar(cell)).casefold().split())


def _heading_field(cell: str) -> str | None:
    """The field a heading names. One cell may name it twice, in Arabic and English."""
    for parts in ([cell], _HEADING_PARTS.split(cell), _SCRIPT_RUNS.findall(cell)):
        fields = {_FIELD_BY_HEADING.get(_heading(part)) for part in parts if _heading(part)}
        if len(fields) == 1 and None not in fields:
            return fields.pop()
    return None


def _find_headings(grid: Sequence[Sequence[str]]) -> tuple[int, dict[int, str]] | None:
    for index, row in enumerate(grid[:_HEADER_SEARCH_ROWS]):
        columns: dict[int, str] = {}
        document = None
        for column, cell in enumerate(row):
            field = _heading_field(cell)
            if field in ("uae_id_no", "passport_no"):
                document = field
            elif field == "expiry":
                field = document and document.replace("_no", "_expiry")
                document = None
            elif cell and _heading(cell) not in _ISSUE_HEADINGS:
                document = None
            if field is None:
                continue
            if field == "name" and "name" in columns.values():
                field = "name_2"  # "الاسم" and "Name" side by side
            taken = next((at for at, name in columns.items() if name == field), None)
            if taken is None:
                columns[column] = field
            elif field == "id" and _heading(row[taken]) in _WEAK_NUMBER_HEADINGS:
                del columns[taken]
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
    names = [values.pop(key, "") for key in ("name_ar", "name_en", "name", "name_2")]
    if has_arabic(names[1]) and not has_arabic(names[0]):
        names[0], names[1] = names[1], names[0]
    elif names[0] and not has_arabic(names[0]) and has_latin(names[0]) and not names[1]:
        names[0], names[1] = "", names[0]
    for name in filter(None, names[2:]):
        slot = 0 if has_arabic(name) else 1
        names[slot] = names[slot] or name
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
            raise _too_long()
        _place_names(values)
        rows.append((index, {field: values.get(field, "") for field in (*FIELDS, *_EXTRA_FIELDS)}))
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
        cells = list(csv.reader(io.StringIO(text), delimiter=delimiter))
        # A stray opening quote would swallow the people after it into one cell.
        swallowed = "\t" if delimiter == "\t" else "\n"
        if any(swallowed in cell for row in cells for cell in row):
            cells = list(csv.reader(io.StringIO(text), delimiter=delimiter, quoting=csv.QUOTE_NONE))
    except csv.Error as exc:
        raise EmployeeListError("EMPLOYEE_LIST_UNREADABLE", "The list could not be read.") from exc
    return _read_grid([[_text(cell) for cell in row[:_MAX_COLUMNS]] for row in cells])


@dataclass(frozen=True, slots=True)
class _Sheet:
    name: str
    grid: list[list[str]]
    #: False when the sheet goes on after the last row read.
    complete: bool
    #: 2: headings with people under them. 1: employee numbers only. 0: something else.
    rank: int


def _read_sheet(name: str, rows: Iterable[tuple[Any, ...]]) -> _Sheet:
    grid: list[list[str]] = []
    blank: list[str] = []
    filled = blanks = 0
    complete = True
    for row in rows:
        cells = [_text(cell) for cell in row[:_MAX_COLUMNS]]
        if any(cells):
            if filled == _MAX_SHEET_ROWS:
                complete = False
                break
            filled, blanks = filled + 1, 0
            grid.append(cells)
        else:
            if blanks == _MAX_BLANK_ROWS:
                break
            blanks += 1
            grid.append(blank)
    del grid[len(grid) - blanks :]
    found = _find_headings(grid)
    if found and any(any(row) for row in grid[found[0] + 1 :]):
        rank = 2
    else:
        rank = int(any(_NUMBER_CELL.fullmatch(cell) for row in grid for cell in row))
    return _Sheet(name, grid, complete, rank)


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
            best: _Sheet | None = None
            with_people: list[str] = []
            for worksheet in workbook.worksheets:
                # Some exporters record a wrong used range; read what is there.
                worksheet.reset_dimensions()
                sheet = _read_sheet(worksheet.title, worksheet.iter_rows(values_only=True))
                if sheet.rank:
                    with_people.append(sheet.name)
                if best is None or sheet.rank > best.rank:
                    best = sheet
        finally:
            workbook.close()
    except EmployeeListError:
        raise
    except Exception as exc:  # openpyxl raises many types for a damaged file
        raise EmployeeListError(
            "EMPLOYEE_LIST_UNREADABLE", "This is not a readable Excel (.xlsx) file."
        ) from exc
    if best is None:
        return _read_grid([])
    if not best.complete:
        raise _too_long()
    return replace(
        _read_grid(best.grid),
        sheet=best.name,
        other_sheets=tuple(name for name in with_people if name != best.name),
    )


def build_template() -> bytes:
    workbook = Workbook()
    sheet = workbook.active
    assert sheet is not None
    sheet.title = "Employees"
    sheet.append([f"{ar}\n{en}" for ar, en in _TEMPLATE_HEADINGS])
    widths = (18, 32, 32, 26, 32, 22, 26, 22, 18, 18, 18, 24, 24, 18, 18, 18)
    for index, width in enumerate(widths, start=1):
        letter = get_column_letter(index)
        sheet.column_dimensions[letter].width = width
        cell = sheet.cell(row=1, column=index)
        cell.font = Font(bold=True)
        cell.fill = PatternFill("solid", fgColor="DCE6F1")
        cell.alignment = cell.alignment.copy(wrap_text=True, vertical="center")
    # Text cells keep leading zeros in numbers and phones, and every digit of an ID.
    text = [FIELDS.index(field) + 1 for field in ("id", "contact", "uae_id_no", "passport_no")]
    dates = [
        FIELDS.index(field) + 1 for field in ("doj", "uae_id_expiry", "passport_expiry", "dob")
    ]
    for row in range(2, MAX_ROWS + 2):
        for column in text:
            sheet.cell(row=row, column=column).number_format = "@"
        for column in dates:
            sheet.cell(row=row, column=column).number_format = "dd/mm/yyyy"
    site = get_column_letter(FIELDS.index("site") + 1)
    choices = DataValidation(type="list", formula1='"الوثبة 1,الوثبة 2,ملحق"', allow_blank=True)
    choices.add(f"{site}2:{site}{MAX_ROWS + 1}")
    sheet.add_data_validation(choices)
    sheet.row_dimensions[1].height = 34
    sheet.freeze_panes = "A2"
    out = io.BytesIO()
    workbook.save(out)
    return out.getvalue()
