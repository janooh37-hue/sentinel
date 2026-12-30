"""Styled bilingual sheets shared by the attendance workbooks."""

from __future__ import annotations

import secrets
from base64 import b64encode
from datetime import date
from typing import Literal

from openpyxl import Workbook
from openpyxl.cell.cell import ILLEGAL_CHARACTERS_RE
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter
from openpyxl.workbook.protection import WorkbookProtection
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
    header_row: int = 1,
) -> Worksheet:
    sheet = workbook.create_sheet(title)
    sheet.sheet_view.rightToLeft = language == "ar"
    sheet.freeze_panes = freeze
    sheet.row_dimensions[header_row].height = 30
    for index, (header, width) in enumerate(zip(headers, widths, strict=True), start=1):
        cell = sheet.cell(header_row, index, header)
        cell.font, cell.fill, cell.alignment = _HEADER_FONT, _HEADER_FILL, _HEADER_ALIGNMENT
        sheet.column_dimensions[get_column_letter(index)].width = width
    return sheet


def make_view_only(workbook: Workbook) -> None:
    """Lock every sheet for viewing, copying and filtering.

    The stored hash is random, so no password matches it and none has to be kept.
    """

    def random_hash() -> tuple[str, str]:
        return b64encode(secrets.token_bytes(64)).decode(), b64encode(
            secrets.token_bytes(16)
        ).decode()

    for sheet in workbook.worksheets:
        lock = sheet.protection
        lock.algorithmName, lock.spinCount = "SHA-512", 100_000
        lock.hashValue, lock.saltValue = random_hash()
        lock.objects = lock.scenarios = True
        # False permits the action on a protected sheet.
        lock.autoFilter = False
        lock.enable()
    book_hash, book_salt = random_hash()
    workbook.security = WorkbookProtection(
        lockStructure=True,
        workbookAlgorithmName="SHA-512",
        workbookHashValue=book_hash,
        workbookSaltValue=book_salt,
        workbookSpinCount=100_000,
    )
