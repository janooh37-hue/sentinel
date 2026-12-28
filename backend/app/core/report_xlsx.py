"""Styled bilingual sheets shared by the attendance workbooks."""

from __future__ import annotations

from datetime import date
from typing import Literal

from openpyxl import Workbook
from openpyxl.cell.cell import ILLEGAL_CHARACTERS_RE
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter
from openpyxl.worksheet.worksheet import Worksheet

type WorkbookLanguage = Literal["ar", "en"]
type CellValue = date | str | int | float | None

_HEADER_FILL = PatternFill(fill_type="solid", fgColor="0D2845")
_HEADER_FONT = Font(name="Arial", size=11, bold=True, color="FFFFFF")
_BODY_FONT = Font(name="Arial", size=11)
_SUBTOTAL_FILL = PatternFill(fill_type="solid", fgColor="E8EDF3")
_SUBTOTAL_FONT = Font(name="Arial", size=11, bold=True, color="0D2845")
_HEADER_ALIGNMENT = Alignment(vertical="center", wrap_text=True)
_DATE_FORMAT = "yyyy-mm-dd"


def append_row(sheet: Worksheet, values: tuple[CellValue, ...], *, subtotal: bool = False) -> int:
    sheet.append(
        tuple(
            ILLEGAL_CHARACTERS_RE.sub("", value) if isinstance(value, str) else value
            for value in values
        )
    )
    row: int = sheet.max_row
    for index, value in enumerate(values, start=1):
        cell = sheet.cell(row, index)
        cell.font = _SUBTOTAL_FONT if subtotal else _BODY_FONT
        if subtotal:
            cell.fill = _SUBTOTAL_FILL
        if isinstance(value, str):
            # Treat employee names and snapshot labels as text, never formulas.
            cell.data_type = "s"
        elif isinstance(value, date):
            cell.number_format = _DATE_FORMAT
        elif isinstance(value, int):
            cell.number_format = "0"
        elif isinstance(value, float):
            cell.number_format = "0.00"
    return row


def add_sheet(
    workbook: Workbook,
    title: str,
    headers: tuple[str, ...],
    language: WorkbookLanguage,
    *,
    widths: tuple[int, ...],
    freeze: str = "A2",
) -> Worksheet:
    sheet = workbook.create_sheet(title)
    sheet.sheet_view.rightToLeft = language == "ar"
    sheet.freeze_panes = freeze
    sheet.row_dimensions[1].height = 30
    for index, (header, width) in enumerate(zip(headers, widths, strict=True), start=1):
        cell = sheet.cell(1, index, header)
        cell.font, cell.fill, cell.alignment = _HEADER_FONT, _HEADER_FILL, _HEADER_ALIGNMENT
        sheet.column_dimensions[get_column_letter(index)].width = width
    return sheet
