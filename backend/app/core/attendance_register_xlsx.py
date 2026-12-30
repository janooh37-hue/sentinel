"""The BioTime register for a period as a workbook, one row per duty, grouped by status."""

from __future__ import annotations

from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from io import BytesIO
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

from openpyxl import Workbook
from openpyxl.drawing.image import Image
from openpyxl.drawing.spreadsheet_drawing import AnchorMarker, OneCellAnchor
from openpyxl.drawing.xdr import XDRPositiveSize2D
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils.units import pixels_to_EMU
from openpyxl.worksheet.page import PageMargins
from openpyxl.worksheet.worksheet import Worksheet

from app.core.attendance_verdict import RowState, parse_instant, shown_arrival
from app.core.duty import unit_label
from app.core.report_xlsx import WorkbookLanguage, add_sheet, append_row, make_view_only

_SITE = ZoneInfo("Asia/Dubai")

# Match attendance.* in frontend/src/locales/{en,ar}.json.
_COPY = {
    "title": ("Biometric attendance register", "سجل الحضور والانصراف بالبصمة"),
    "period": ("From {start} to {end}", "من {start} إلى {end}"),
    "created": ("Created", "تاريخ الإنشاء"),
    "register": ("Attendance", "الحضور"),
    "summary": ("Period summary", "ملخص الفترة"),
    "date": ("Date", "التاريخ"),
    "day": ("Day", "اليوم"),
    "company": ("Company", "السرية"),
    "shift": ("Shift", "الوردية"),
    "post": ("Post", "نقطة العمل"),
    "employee_id": ("Emp. No.", "الرقم"),
    "name": ("Employee name", "اسم الموظف"),
    "in": ("In", "دخول"),
    "out": ("Out", "خروج"),
    "total": ("Total", "المدة"),
    "late_minutes": ("Late (min)", "تأخير (د)"),
    "state": ("State", "الحالة"),
    "item": ("Item", "البيان"),
    "value": ("Value", "القيمة"),
    "from": ("From", "من"),
    "to": ("To", "إلى"),
    "row_status": ("Row status", "حالة الصف"),
    "search": ("Search", "بحث"),
    "selection": ("People", "الموظفون"),
    "selected": ("Selected on the page", "المحددون في الصفحة"),
    "rows": ("Rows", "عدد الصفوف"),
    "all_companies": ("All companies", "جميع السرايا"),
    "all_shifts": ("All shifts", "كل الورديات"),
    "all_rows": ("All rows", "كل الصفوف"),
    "corrected": ("Corrected", "مُصحَّح"),
}
_SHIFTS = {
    "morning": ("Morning", "الصباحية"),
    "noon": ("Noon", "الظهيرة"),
    "night": ("Night", "الليلية"),
    "office_day": ("Office", "الدوام الرسمي"),
    "friday_duty": ("Friday duty", "دوام الجمعة"),
    "duty_cover": ("Temporary duty", "التكليف المؤقت"),
}
_STATES: dict[RowState, tuple[str, str]] = {
    "verified": ("Present", "حاضر"),
    "late": ("Late", "متأخر"),
    "unpaired": ("Single punch", "بصمة واحدة"),
    "absent": ("Absent", "غائب"),
    "leave": ("On leave", "في إجازة"),
    "pending": ("No punch recorded", "لم تُسجَّل بصمة"),
    "national_service": ("National Service", "الخدمة الوطنية"),
}
_LEAVES = {
    "annual": ("Annual leave", "إجازة سنوية"),
    "sick": ("Sick leave", "إجازة مرضية"),
    "duty": ("Official mission", "مهمة رسمية"),
    "training": ("Course", "دورة"),
}
# Leave the evaluation files under "other", by the English stored label without "Leave".
_OTHER_LEAVES = {
    "administrative": ("Administrative leave", "إجازة إدارية"),
    "compassionate": ("Compassionate leave", "إجازة تعزية"),
    "emergency": ("Emergency leave", "إجازة طارئة"),
    "hajj": ("Hajj leave", "إجازة حج"),
    "maternity": ("Maternity leave", "إجازة أمومة"),
    "unpaid": ("Unpaid leave", "إجازة بدون راتب"),
}
_WEEKDAYS = (
    ("Monday", "الاثنين"),
    ("Tuesday", "الثلاثاء"),
    ("Wednesday", "الأربعاء"),
    ("Thursday", "الخميس"),
    ("Friday", "الجمعة"),
    ("Saturday", "السبت"),
    ("Sunday", "الأحد"),
)
_COLUMNS = (
    ("date", 13),
    ("day", 12),
    ("company", 20),
    ("shift", 14),
    ("post", 20),
    ("employee_id", 12),
    ("name", 32),
    ("in", 18),
    ("out", 18),
    ("total", 10),
    ("late_minutes", 13),
    ("state", 24),
)
_DATE_FORMAT = "dd/mm/yyyy"
_INSTANT_FORMAT = f"{_DATE_FORMAT} hh:mm"

# The printed register's title, rule and status colours (frontend/src/styles/print.css).
_CENTER = Alignment(horizontal="center", vertical="center")
# The reader cannot widen a locked column, so a long value shrinks instead of being cut.
_FIT = Alignment(horizontal="center", vertical="center", shrink_to_fit=True)
_RULE = Border(bottom=Side(style="thick", color="B92027"))
# Tahoma ships with Office and draws small Arabic more openly than Arial at the same size.
_FONT = "Tahoma"
_HEADER_FONT = Font(name=_FONT, size=11, bold=True, color="FFFFFF")
_BODY_FONT = Font(name=_FONT, size=11, color="000000")
_ROW_HEIGHT = 21
_LINE = Side(style="thin", color="C5CED9")
_ROW_LINE = Border(bottom=_LINE)
_GROUP_LINE = Border(top=Side(style="medium", color="0D2845"), bottom=_LINE)
_MAST = (
    (36, Font(name=_FONT, size=18, bold=True, color="0D2845")),
    (27, Font(name=_FONT, size=13, color="0D2845")),
    (24, Font(name=_FONT, size=10, color="425773")),
)
_HEADER_ROW = len(_MAST) + 1
_LOGO_SIZE = (82, 107)  # pixels, in the artwork's 556:726 ratio


def _mark(ink: str, wash: str) -> tuple[Font, PatternFill]:
    return Font(name=_FONT, size=11, bold=True, color=ink), PatternFill("solid", fgColor=wash)


_MARKS: dict[RowState, tuple[Font, PatternFill]] = {
    "absent": _mark("9F2937", "FDF0F1"),
    "late": _mark("875200", "FFF6E4"),
    "unpaired": _mark("984536", "FDF3EF"),
}

_SHIFT_FILLS = {
    "morning": PatternFill("solid", fgColor="BDD9F5"),
    "noon": PatternFill("solid", fgColor="FFE66D"),
    "night": PatternFill("solid", fgColor="D9C6F5"),
}

# What needs review comes first; the locked sheet cannot be sorted by its reader.
_STATE_ORDER: dict[RowState, int] = {
    "late": 0,
    "absent": 1,
    "unpaired": 2,
    "pending": 3,
    "verified": 4,
    "leave": 5,
    "national_service": 6,
}


@dataclass(frozen=True)
class RegisterFilters:
    """What was selected, declared on the workbook so a filtered file says so."""

    duty_unit: str | None = None
    shift_code: str | None = None
    states: Sequence[RowState] = ()
    corrected: bool = False
    search: str | None = None
    selected_cases: bool = False


def _site_time(value: datetime | None) -> datetime | None:
    instant = parse_instant(value)
    # Excel has no time zones: show the site's wall clock, as the register does.
    return None if instant is None else instant.astimezone(_SITE).replace(tzinfo=None, second=0)


def _worked(first: datetime | None, last: datetime | None) -> timedelta | None:
    """Time on duty, to the nearest minute like the register's ``workedTime``."""
    start, end = parse_instant(first), parse_instant(last)
    if start is None or end is None or end <= start:
        return None
    return timedelta(minutes=(end - start + timedelta(seconds=30)) // timedelta(minutes=1))


def _add_mast(sheet: Worksheet, lines: Sequence[str], logo: Path, *, rtl: bool) -> None:
    """The printed register's heading: PROTECT at the left edge, the title centred."""
    for row, (text, (height, font)) in enumerate(zip(lines, _MAST, strict=True), start=1):
        sheet.row_dimensions[row].height = height
        cell = sheet.cell(row, 2, text)
        cell.font, cell.alignment = font, _CENTER
        sheet.merge_cells(start_row=row, end_row=row, start_column=2, end_column=len(_COLUMNS) - 1)
    for column in range(1, len(_COLUMNS) + 1):
        sheet.cell(_HEADER_ROW - 1, column).border = _RULE
    # The frontend build supplies the artwork; a checkout without one still exports.
    if not logo.is_file():
        return
    image = Image(logo)
    width, height = _LOGO_SIZE
    # Columns run right to left in Arabic, so the left edge is the last column.
    column = len(_COLUMNS) - 1 if rtl else 0
    column_width = _COLUMNS[column][1] * 7 + 5
    image.anchor = OneCellAnchor(
        _from=AnchorMarker(
            col=column,
            colOff=pixels_to_EMU((column_width - width) // 2),
            row=0,
            rowOff=pixels_to_EMU(3),
        ),
        ext=XDRPositiveSize2D(pixels_to_EMU(width), pixels_to_EMU(height)),
    )
    sheet.add_image(image)


def build_attendance_register_workbook(
    rows: Iterable[tuple[dict[str, Any], RowState, int]],
    *,
    from_date: date,
    to_date: date,
    filters: RegisterFilters,
    language: WorkbookLanguage,
    created_at: datetime,
    logo: Path,
) -> bytes:
    """Write each register row with its verdict and minutes past grace, for viewing only."""
    at = 1 if language == "ar" else 0

    def label(key: str) -> str:
        return _COPY[key][at]

    def shift(code: str | None) -> str | None:
        return _SHIFTS[code][at] if code in _SHIFTS else code

    workbook = Workbook()
    workbook.remove(workbook.active)
    sheet = add_sheet(
        workbook,
        label("register"),
        tuple(label(key) for key, _ in _COLUMNS),
        language,
        widths=tuple(width for _, width in _COLUMNS),
        freeze=f"A{_HEADER_ROW + 1}",
        header_row=_HEADER_ROW,
    )
    created = _site_time(created_at)
    assert created is not None
    _add_mast(
        sheet,
        (
            label("title"),
            label("period").format(start=f"{from_date:%d/%m/%Y}", end=f"{to_date:%d/%m/%Y}"),
            f"{label('created')}: {created:%d/%m/%Y %H:%M}",
        ),
        logo,
        rtl=language == "ar",
    )
    count = 0
    previous: RowState | None = None
    # A stable sort keeps the company, day and shift order inside each status.
    for row, state, late in sorted(rows, key=lambda entry: _STATE_ORDER[entry[1]]):
        count += 1
        day: date = row["operational_date"]
        arrival, departure = shown_arrival(row), row["final_out_at"]
        first, last = _site_time(arrival), _site_time(departure)
        status = _STATES[state][at]
        if state == "leave":
            other = (row["leave_label"] or "").strip().lower().removesuffix(" leave")
            leave = _LEAVES.get(row["leave_kind"]) or _OTHER_LEAVES.get(other)
            status = leave[at] if leave else status
        if row["corrected"]:
            status = f"{status} · {label('corrected')}"
        names = (row["name_ar"], row["name_en"]) if at else (row["name_en"], row["name_ar"])
        number = append_row(
            sheet,
            (
                day,
                _WEEKDAYS[day.weekday()][at],
                unit_label(row["duty_unit"], language),
                shift(row["shift_code"]),
                row["duty_post"],
                row["employee_id"],
                names[0] or names[1],
                None,
                None,
                None,
                late or None,
                status,
            ),
        )
        sheet.cell(number, 1).number_format = _DATE_FORMAT
        line = _GROUP_LINE if previous not in (None, state) else _ROW_LINE
        previous = state
        for column in range(1, len(_COLUMNS) + 1):
            sheet.cell(number, column).border = line
        for column, value, number_format in (
            (8, first, _INSTANT_FORMAT),
            (9, last, _INSTANT_FORMAT),
            (10, _worked(arrival, departure), "[h]:mm"),
        ):
            if value is not None:
                cell = sheet.cell(number, column, value)
                cell.number_format = number_format
        if fill := _SHIFT_FILLS.get(row["shift_code"]):
            sheet.cell(number, 4).fill = fill
        if mark := _MARKS.get(state):
            columns = (len(_COLUMNS) - 1, len(_COLUMNS)) if state == "late" else (len(_COLUMNS),)
            for column in columns:
                cell = sheet.cell(number, column)
                cell.font, cell.fill = mark
    sheet.auto_filter.ref = f"A{_HEADER_ROW}:L{sheet.max_row}"
    sheet.print_title_rows = f"1:{_HEADER_ROW}"
    sheet.print_options.horizontalCentered = True
    # The page scales to its width, so narrow margins print larger text.
    sheet.page_margins = PageMargins(left=0.25, right=0.25, top=0.4, bottom=0.4)
    sheet.page_setup.orientation = "landscape"
    sheet.page_setup.paperSize = sheet.PAPERSIZE_A4
    sheet.page_setup.fitToWidth = 1
    sheet.page_setup.fitToHeight = 0
    sheet.sheet_properties.pageSetUpPr.fitToPage = True

    states = [_STATES[state][at] for state in filters.states]
    if filters.corrected:
        states.append(label("corrected"))
    summary = add_sheet(
        workbook, label("summary"), (label("item"), label("value")), language, widths=(24, 58)
    )
    for key, day in (("from", from_date), ("to", to_date)):
        summary.cell(append_row(summary, (label(key), day)), 2).number_format = _DATE_FORMAT
    company = (
        unit_label(filters.duty_unit, language) if filters.duty_unit else label("all_companies")
    )
    append_row(summary, (label("company"), company))
    append_row(summary, (label("shift"), shift(filters.shift_code) or label("all_shifts")))
    append_row(
        summary, (label("row_status"), ("، " if at else ", ").join(states) or label("all_rows"))
    )
    if filters.search:
        append_row(summary, (label("search"), filters.search))
    if filters.selected_cases:
        append_row(summary, (label("selection"), label("selected")))
    append_row(summary, (label("rows"), count))
    created_row = append_row(summary, (label("created"), None))
    summary.cell(created_row, 2, created).number_format = _INSTANT_FORMAT
    for table, first_row in ((sheet, _HEADER_ROW), (summary, 1)):
        for number, cells in enumerate(table.iter_rows(min_row=first_row), start=first_row):
            if number > first_row:
                table.row_dimensions[number].height = _ROW_HEIGHT
            for cell in cells:
                cell.alignment = _FIT
                if cell.font.name != _FONT:
                    cell.font = _HEADER_FONT if number == first_row else _BODY_FONT
    make_view_only(workbook)
    with BytesIO() as buffer:
        workbook.save(buffer)
        return buffer.getvalue()
