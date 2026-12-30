"""Read a list of employees from pasted cells or an ``.xlsx`` file.

Both sources become the same text rows, so one set of checks covers them
(``employee_bulk_service``). Nothing here touches the database.
"""

from __future__ import annotations

import csv
import io
import re
import zipfile
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass, replace
from datetime import date, datetime, time
from functools import lru_cache
from typing import Any, Final

from openpyxl import Workbook, load_workbook
from openpyxl.styles import Font, PatternFill
from openpyxl.utils import get_column_letter, range_boundaries
from openpyxl.worksheet.datavalidation import DataValidation

from app.core.book_text import normalize_ar
from app.core.employee_site import names_wathba_1, read_site

MAX_FILE_BYTES: Final = 5 * 1024 * 1024
MAX_ROWS: Final = 500
MAX_CELL: Final = 512
_MAX_EXPANDED_BYTES: Final = 50 * 1024 * 1024
_MAX_COLUMNS: Final = 200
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


def _names_in(english: tuple[str, ...], arabic: tuple[str, ...]) -> tuple[str, ...]:
    """Name headings for one language: "Employee Name (English)", "الاسم الكامل بالانجليزيه"."""
    bases_en = ("name", "full name", "employee name", "staff name")
    bases_ar = ("الاسم", "الاسم الكامل", "اسم الموظف")
    return (
        *(f"{base} {word}" for base in bases_en for word in english),
        *(f"{word} {base}" for base in bases_en for word in english),
        *(f"{base} {word}" for base in bases_ar for word in arabic),
    )


_ALIASES: Final[dict[str, tuple[str, ...]]] = {
    "id": (
        "employee number", "employee no", "employee id", "employee code", "emp no", "emp id",
        "emp code", "emp number", "staff no", "staff number", "staff id", "id", "g", "t", "g no",
        "t no", "g number", "t number", "gt number", "id no", "id number", "رقم الموظف", "الرقم الوظيفي", "رقم وظيفي",
        "الرقم", "رقم g", "رقم t",
    ),
    "name_ar": _names_in(
        ("arabic", "in arabic", "ar"),
        ("بالعربيه", "بالعربي", "العربي", "باللغه العربيه", "عربي"),
    ),
    "name_en": _names_in(
        ("english", "in english", "en", "eng"),
        ("بالانجليزيه", "بالانجليزي", "الانجليزي", "باللغه الانجليزيه", "انجليزي"),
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
#: Other papers with an expiry of their own, which the next "Expiry" is about.
_OTHER_PAPERS: Final = re.compile(
    r"visa|labou?r|permit|card|insurance|licen[cs]e|contract|residen|medical|certificate"
    r"|تاشير|اقام|بطاق|رخص|عقد|تامين|تصريح|شهاد|فحص"
)
_FIELD_BY_HEADING: Final = {alias: field for field, names in _ALIASES.items() for alias in names}

#: Read when a list has it. Not in the template: new people are Active, or Loaned by site.
_EXTRA_FIELDS: Final = ("status",)

#: Also the usual heading of a serial column: a clearer number heading wins.
_WEAK_NUMBER_HEADINGS: Final = frozenset({"id", "id no", "id number", "g", "t", "الرقم"})

_MARKS = re.compile("[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]")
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


#: What lists write in a cell that has nothing to say.
_BLANKS: Final = frozenset({
    "0", "na", "n/a", "nil", "none", "null", "tba", "tbd", "unknown", "not available",
    "لا يوجد", "لايوجد", "غير متوفر", "غير معروف",
})  # fmt: skip


def is_blank(text: str) -> bool:
    return re.search(r"\w", text) is None or text.casefold() in _BLANKS


def _heading(cell: str) -> str:
    cell = normalize_ar(cell).replace("#", " no ")  # "Emp #"
    return " ".join(_PUNCTUATION.sub(" ", cell).casefold().split())


@lru_cache(maxsize=4096)
def _heading_field(cell: str) -> str | None:
    """The field a heading names. One cell may name it twice, in Arabic and English."""
    for parts in ([cell], _HEADING_PARTS.split(cell), _SCRIPT_RUNS.findall(cell)):
        fields = {_FIELD_BY_HEADING.get(_heading(part)) for part in parts if _heading(part)}
        if len(fields) == 1 and None not in fields:
            return fields.pop()
    return None


def _heading_columns(row: Sequence[str]) -> dict[int, str] | None:
    """The field of each column when this row is a heading row."""
    columns: dict[int, str] = {}
    document = None
    # "Expiry" ahead of the first document: here it comes before what it belongs to.
    expiry_first = False
    other = False  # the heading before this one is of another paper, such as a visa
    for column, cell in enumerate(row):
        field = _heading_field(cell) if cell else None
        if field in ("uae_id_no", "passport_no"):
            document = None if expiry_first else field
        elif field == "expiry":
            if not other and not {"uae_id_no", "passport_no"} & {*columns.values()}:
                expiry_first = True
            field = document and document.replace("_no", "_expiry")
            document = None
        elif cell and _heading(cell) not in _ISSUE_HEADINGS:
            document = None
            other = field is None and _OTHER_PAPERS.search(_heading(cell)) is not None
        if field is None:
            continue
        other = False
        if field == "name" and "name" in columns.values():
            field = "name_2"  # "الاسم" and "Name" side by side
        taken = next((at for at, name in columns.items() if name == field), None)
        if taken is None:
            columns[column] = field
        elif field == "id" and _heading(row[taken]) in _WEAK_NUMBER_HEADINGS:
            del columns[taken]
            columns[column] = field
    return columns if len(columns) >= 2 and "id" in columns.values() else None


def _has_number(row: Sequence[str]) -> bool:
    return any(_NUMBER_CELL.fullmatch(cell) for cell in row)


@dataclass(frozen=True, slots=True)
class _Headings:
    names: Sequence[str]
    columns: dict[int, str]
    #: The first and the last heading row.
    first: int
    last: int


def _find_headings(grid: Sequence[Sequence[str]]) -> _Headings | None:
    for index, row in enumerate(grid[:_HEADER_SEARCH_ROWS]):
        columns = _heading_columns(row)
        if columns is None:
            continue
        # "UAE ID" over "Number" and "Expiry": the two rows are one heading.
        below = grid[index + 1] if index + 1 < len(grid) else ()
        if any(below) and not _has_number(below):
            width = max(len(row), len(below))
            pairs = zip(_padded(row, width), _padded(below, width), strict=True)
            joined = [top if top == low else f"{top} {low}".strip() for top, low in pairs]
            both = _heading_columns(joined)
            if both and len(both) > len(columns):
                return _Headings(joined, both, index, index + 1)
        return _Headings(row, columns, index, index)
    return None


def _padded(row: Sequence[str], width: int) -> list[str]:
    return [*row, *[""] * (width - len(row))]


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
        names[slot] = max(names[slot], name, key=len)  # "Name" beside "Full name"
    values["name_ar"], values["name_en"] = names[0], names[1]


def _site_title(row: Sequence[str]) -> str:
    """A line such as "الوثبة 1" above a group of people, outside the columns read."""
    return next((cell for cell in row if read_site(cell, named=True) or names_wathba_1(cell)), "")


def _group_title(row: Sequence[str], columns: Mapping[int, str]) -> str:
    """The only text of a line that is about no single person, such as "السرية الأولى"."""
    # Without letters it is a headcount or a serial number beside the title.
    filled = [at for at, cell in enumerate(row) if has_arabic(cell) or has_latin(cell)]
    texts = {row[at] for at in filled}  # a merged title is repeated in every cell
    if len(texts) != 1 or [columns.get(at) for at in filled] == ["duty_unit"]:
        return ""
    text = texts.pop()
    return (
        text if (has_arabic(text) or has_latin(text)) and not _NUMBER_CELL.fullmatch(text) else ""
    )


def _unused(names: Sequence[str], columns: Mapping[int, str], filled: set[int]) -> list[str]:
    """Headings not read, and the letters of nameless columns that hold something."""
    width = max(len(names), max(filled, default=-1) + 1)
    return [
        " ".join(name.split()) or get_column_letter(at + 1)
        for at, name in enumerate(_padded(names, width))
        if at not in columns and (name or at in filled)
    ]


def _read_grid(grid: Sequence[Sequence[str]], is_unit: Callable[[str], bool]) -> EmployeeList:
    found = _find_headings(grid)
    names: Sequence[str] = found.names if found else ()
    columns = found.columns if found else _positional_columns(grid)
    start = found.last + 1 if found else 0
    rows: list[tuple[int, dict[str, str]]] = []
    # The unit named by the title above a group of people, and whether it has people yet.
    unit = ""
    unit_used = False
    unused: list[str] = []
    filled: set[int] = set()
    for index, row in enumerate(grid):
        if not any(row):
            continue
        if found and found.first <= index <= found.last:
            if unit_used:
                unit = ""
            continue
        title = _group_title(row, columns)
        if title and is_unit(title):
            unit, unit_used = title, False
            continue
        # People can stand above the headings, as when two lists are put together.
        if index < start and not _has_number(row):
            continue
        again = _heading_columns(row) if index >= start else None
        # A line about another unit that is not a plain title, such as "الوحدة | السرية الثانية".
        other_unit = not _has_number(row) and any(
            cell and columns.get(at) != "duty_unit" and is_unit(cell) for at, cell in enumerate(row)
        )
        if other_unit or (unit_used and (title or again)):  # another group begins
            unit = ""
        if again:
            # A second list below the first, perhaps in another order. Straight under the
            # headings it is their second line instead.
            if index > start:
                unused += _unused(names, columns, filled)
                names, columns, filled = row, again, set()
            continue
        values = {
            field: row[column] if column < len(row) else "" for column, field in columns.items()
        }
        if not any(values.values()):
            site = _site_title(row)
            if not site:
                continue
            values["name"] = site  # shown as a row to fix, so the site is not missed
        elif unit and not title:
            if is_blank(values.get("duty_unit", "")):
                values["duty_unit"] = unit
            unit_used = True
        filled.update(at for at, cell in enumerate(row) if cell and at not in columns)
        if len(rows) == MAX_ROWS:
            raise _too_long()
        _place_names(values)
        rows.append(
            (index + 1, {field: values.get(field, "") for field in (*FIELDS, *_EXTRA_FIELDS)})
        )
    if not rows:
        raise EmployeeListError("EMPLOYEE_LIST_EMPTY", "No employees were found in the list.")
    unused += _unused(names, columns, filled)
    return EmployeeList(
        rows=rows, headings_found=found is not None, unused_headings=list(dict.fromkeys(unused))
    )


def strip_marks(text: str) -> str:
    """Drop the invisible direction marks that come along when copying Arabic text."""
    return _MARKS.sub("", text).replace("\u00a0", " ")


def _text(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, datetime):
        return value.date().isoformat()
    if isinstance(value, date):
        return value.isoformat()
    if value == time():  # a date cell holding 0, as a link to an empty cell gives
        return ""
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return strip_marks(str(value)).strip()[:MAX_CELL]


def read_text(text: str, is_unit: Callable[[str], bool]) -> EmployeeList:
    """Cells copied from Excel arrive tab separated, with quotes around line breaks."""
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    delimiter = "\t" if "\t" in text else ","
    # A stray opening quote would swallow the people after it into one cell.
    swallowed = "\t" if delimiter == "\t" else "\n"
    try:
        try:
            cells = list(csv.reader(io.StringIO(text), delimiter=delimiter))
            whole = not any(swallowed in cell for row in cells for cell in row)
        except csv.Error:  # the swallowed cell grew past the limit
            whole = False
        if not whole:
            cells = list(csv.reader(io.StringIO(text), delimiter=delimiter, quoting=csv.QUOTE_NONE))
    except csv.Error as exc:
        raise EmployeeListError("EMPLOYEE_LIST_UNREADABLE", "The list could not be read.") from exc
    return _read_grid([[_text(cell) for cell in row[:_MAX_COLUMNS]] for row in cells], is_unit)


_MERGED: Final = re.compile(rb'<(?:\w+:)?mergeCell\b[^>]*?\bref="([A-Z]+\d+:[A-Z]+\d+)"')


def _fill_merged(grid: list[list[str]], sheet_xml: bytes) -> None:
    """Give every row of a merged cell its text: Excel keeps it in the first one only."""
    budget = len(grid) * _MAX_COLUMNS  # ranges cannot overlap in a sound file
    for match in _MERGED.finditer(sheet_xml):
        left, top, right, bottom = range_boundaries(match[1].decode())
        if not (left and top and right and bottom) or top > len(grid):
            continue
        text = grid[top - 1][left - 1] if left <= len(grid[top - 1]) else ""
        if not text:
            continue
        right = min(right, _MAX_COLUMNS)
        for row in grid[top - 1 : bottom]:
            if not any(row):
                continue
            row.extend([""] * (right - len(row)))
            for column in range(left - 1, right):
                row[column] = row[column] or text
            budget -= right - left + 1
        if budget < 0:
            return


@dataclass(frozen=True, slots=True)
class _Sheet:
    name: str
    grid: list[list[str]]
    #: False when the sheet goes on after the last row read.
    complete: bool
    #: 2: headings with people under them. 1: employee numbers only. 0: something else.
    rank: int


def _read_sheet(name: str, rows: Iterable[tuple[Any, ...]], sheet_xml: bytes) -> _Sheet:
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
    _fill_merged(grid, sheet_xml)
    found = _find_headings(grid)
    if found and any(any(row) for row in grid[found.last + 1 :]):
        rank = 2
    else:
        rank = int(any(map(_has_number, grid)))
    return _Sheet(name, grid, complete, rank)


def read_workbook(data: bytes, is_unit: Callable[[str], bool]) -> EmployeeList:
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
                    if worksheet.sheet_state != "visible":  # often last year's list
                        continue
                    # Some exporters record a wrong used range; read what is there.
                    worksheet.reset_dimensions()
                    sheet = _read_sheet(
                        worksheet.title,
                        worksheet.iter_rows(values_only=True),
                        # Reading row by row, openpyxl does not say which cells are merged.
                        archive.read(worksheet._worksheet_path),
                    )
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
        return _read_grid([], is_unit)
    if not best.complete:
        raise _too_long()
    return replace(
        _read_grid(best.grid, is_unit),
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
