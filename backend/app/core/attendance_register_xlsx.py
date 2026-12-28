"""The BioTime register for a period as a sortable workbook, one row per duty."""

from __future__ import annotations

from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from datetime import date, datetime
from io import BytesIO
from typing import Any
from zoneinfo import ZoneInfo

from openpyxl import Workbook

from app.core.attendance_verdict import RowState, parse_instant
from app.core.report_xlsx import WorkbookLanguage, add_sheet, append_row

_SITE = ZoneInfo("Asia/Dubai")

# Match attendance.* in frontend/src/locales/{en,ar}.json.
_COPY = {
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
_INSTANT_FORMAT = "dd/mm/yyyy hh:mm"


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


def build_attendance_register_workbook(
    rows: Iterable[tuple[dict[str, Any], RowState, int]],
    *,
    from_date: date,
    to_date: date,
    filters: RegisterFilters,
    language: WorkbookLanguage,
) -> bytes:
    """Write each register row with its verdict and minutes past grace."""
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
    )
    count = 0
    for row, state, late in rows:
        count += 1
        day: date = row["operational_date"]
        first, last = _site_time(row["first_in_at"]), _site_time(row["final_out_at"])
        status = _STATES[state][at]
        if state == "leave" and row["leave_kind"] in _LEAVES:
            status = _LEAVES[row["leave_kind"]][at]
        if row["corrected"]:
            status = f"{status} · {label('corrected')}"
        names = (row["name_ar"], row["name_en"]) if at else (row["name_en"], row["name_ar"])
        number = append_row(
            sheet,
            (
                day,
                _WEEKDAYS[day.weekday()][at],
                row["duty_unit"],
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
        worked = last - first if first and last and last > first else None
        for column, value, number_format in (
            (8, first, _INSTANT_FORMAT),
            (9, last, _INSTANT_FORMAT),
            (10, worked, "[h]:mm"),
        ):
            if value is not None:
                cell = sheet.cell(number, column, value)
                cell.number_format = number_format
    sheet.auto_filter.ref = sheet.dimensions
    sheet.print_title_rows = "1:1"
    sheet.page_setup.orientation = "landscape"
    sheet.page_setup.paperSize = sheet.PAPERSIZE_A4
    sheet.page_setup.fitToWidth = 1
    sheet.page_setup.fitToHeight = 0
    sheet.sheet_properties.pageSetUpPr.fitToPage = True

    states = [_STATES[state][at] for state in filters.states]
    if filters.corrected:
        states.append(label("corrected"))
    summary = add_sheet(
        workbook, label("summary"), (label("item"), label("value")), language, widths=(24, 44)
    )
    append_row(summary, (label("from"), from_date))
    append_row(summary, (label("to"), to_date))
    append_row(summary, (label("company"), filters.duty_unit or label("all_companies")))
    append_row(summary, (label("shift"), shift(filters.shift_code) or label("all_shifts")))
    append_row(
        summary, (label("row_status"), ("، " if at else ", ").join(states) or label("all_rows"))
    )
    if filters.search:
        append_row(summary, (label("search"), filters.search))
    if filters.selected_cases:
        append_row(summary, (label("selection"), label("selected")))
    append_row(summary, (label("rows"), count))
    with BytesIO() as buffer:
        workbook.save(buffer)
        return buffer.getvalue()
