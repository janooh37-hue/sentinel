"""Render the Arabic Friday duty sheet from the same rows for Excel and PDF."""

from collections import defaultdict
from collections.abc import Iterator
from dataclasses import dataclass
from datetime import date
from html import escape
from io import BytesIO
from itertools import accumulate, chain
from pathlib import Path
from typing import cast

import pymupdf
from openpyxl import Workbook
from openpyxl.cell.cell import ILLEGAL_CHARACTERS_RE
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils import get_column_letter
from openpyxl.worksheet.page import PageMargins
from openpyxl.worksheet.pagebreak import Break

from app.schemas.friday_duty import FridayPerson

_HEADINGS = ("م", "الرقم", "المسمى الوظيفي", "الاسم", "الوظيفة")
_BRANCH_ORDER = {
    "الإدارة وفرع الخدمات اللوجستية": 0,
    "فرع الأمن والحراسة": 1,
    "فرع الرعاية الشاملة": 2,
    "فرع العمليات والإسناد": 3,
}
_BLUE = "0070C0"
_RED = "C00000"
_BLACK = "000000"
_WHITE = "FFFFFF"
_WIDTHS = (22.4, 43.6, 74.9, 165.2, 137.0)  # Points, from the right edge.
_LEFT = 101.0
_TOP = 54.0
_PAGE = pymupdf.Rect(0, 0, 210 * 72 / 25.4, 297 * 72 / 25.4)
_RIGHT = _LEFT + sum(_WIDTHS)
_EDGES = tuple(accumulate((-width for width in _WIDTHS), initial=_RIGHT))


@dataclass(frozen=True)
class _Style:
    height: float
    size: int = 12
    fill: str | None = None
    ink: str = _BLACK
    bold: bool = False


_TITLE = _Style(24, size=14, fill=_WHITE, bold=True)
_HEADER = _Style(20, fill=_BLUE, ink=_WHITE, bold=True)
_BRANCH = _Style(18.25, fill=_RED, ink=_WHITE, bold=True)
_ANNUAL = _Style(18.25, fill=_BLUE, ink=_WHITE, bold=True)
_BODY = _Style(18.25)
_PRINT_BODY_HEIGHT = _PAGE.height - 2 * _TOP - _TITLE.height - _HEADER.height


@dataclass(frozen=True)
class _Row:
    style: _Style
    cells: tuple[str | int, ...]


def _headings(day: date) -> tuple[_Row, _Row]:
    return (
        _Row(_TITLE, (f"وظيفة دوام يوم الجمعة الموافق {day:%d/%m/%Y}",)),
        _Row(_HEADER, _HEADINGS),
    )


def _text(value: str) -> str:
    clean: str = ILLEGAL_CHARACTERS_RE.sub("", value)
    return clean.replace("\r", " ").replace("\n", " ")


def _section(style: _Style, label: str, people: list[FridayPerson]) -> Iterator[_Row]:
    yield _Row(style, (_text(label),))
    for index, person in enumerate(people, start=1):
        yield _Row(
            _BODY,
            (
                index,
                _text(person.employee_id),
                _text(person.position_ar),
                _text(person.name_ar),
                _text(person.post),
            ),
        )


def _body_rows(rows: list[FridayPerson]) -> Iterator[_Row]:
    branches: dict[str, list[FridayPerson]] = defaultdict(list)
    annual: list[FridayPerson] = []
    for person in rows:
        if person.status == "work":
            branches[person.branch].append(person)
        elif person.status == "annual":
            annual.append(person)
    for branch in sorted(branches, key=lambda name: _BRANCH_ORDER.get(name, len(_BRANCH_ORDER))):
        yield from _section(_BRANCH, branch, branches[branch])
    if annual:
        yield from _section(_ANNUAL, "إجازة سنوية", annual)


def _body_pages(rows: list[FridayPerson], *, repeat_band: bool) -> Iterator[list[_Row]]:
    """Keep each band with its first employee, and never split a row."""
    page: list[_Row] = []
    height = 0.0
    band: _Row | None = None
    for row in _body_rows(rows):
        is_band = row.style is not _BODY
        required = row.style.height + (_BODY.height if is_band else 0)
        if height + required > _PRINT_BODY_HEIGHT:
            yield page
            page = [band] if repeat_band and not is_band and band is not None else []
            height = sum(item.style.height for item in page)
        if is_band:
            band = row
        page.append(row)
        height += row.style.height
    yield page


def render_xlsx(day: date, rows: list[FridayPerson]) -> bytes:
    """Return an editable RTL workbook with the office A4 print setup."""
    workbook = Workbook()
    sheet = workbook.active
    sheet.title = "دوام الجمعة"
    sheet.sheet_view.rightToLeft = True
    sheet.sheet_view.showGridLines = False
    sheet.page_setup.paperSize = sheet.PAPERSIZE_A4
    sheet.page_setup.orientation = "portrait"
    # Substituted fonts change the physical width in some spreadsheet readers.
    # Keep all five columns on the same printed page.
    sheet.sheet_properties.pageSetUpPr.fitToPage = True
    sheet.page_setup.fitToWidth = 1
    sheet.page_setup.fitToHeight = 0
    sheet.page_margins = PageMargins(
        left=_LEFT / 72,
        right=(_PAGE.width - _RIGHT) / 72,
        top=_TOP / 72,
        bottom=_TOP / 72,
        header=0,
        footer=0,
    )
    sheet.print_title_rows = "1:2"
    for column, width in enumerate(_WIDTHS, start=1):
        # OOXML widths count Calibri 11 digit advances (7 px at 96 dpi).
        sheet.column_dimensions[get_column_letter(column)].width = round(width / 0.75) / 7

    border_side = Side(style="thin", color=_BLACK)
    border = Border(left=border_side, right=border_side, top=border_side, bottom=border_side)
    rtl = Alignment(horizontal="center", vertical="center", shrinkToFit=True, readingOrder=2)
    ltr = Alignment(horizontal="center", vertical="center", shrinkToFit=True, readingOrder=1)
    fonts = {
        style: Font(name="Calibri", size=style.size, bold=style.bold, color=style.ink)
        for style in (_TITLE, _HEADER, _BRANCH, _ANNUAL, _BODY)
    }
    fills = {
        style: PatternFill(fill_type="solid", fgColor=style.fill)
        for style in (_TITLE, _HEADER, _BRANCH, _ANNUAL)
    }
    row_number = 0
    for page_index, page in enumerate(_body_pages(rows, repeat_band=False)):
        if page_index:
            sheet.row_breaks.append(Break(id=row_number))
        for row in page if page_index else chain(_headings(day), page):
            row_number += 1
            sheet.row_dimensions[row_number].height = row.style.height
            for column, value in enumerate(row.cells, start=1):
                cell = sheet.cell(row_number, column, value)
                if isinstance(value, str):
                    # An employee ID or an edited label must never become a formula.
                    cell.data_type = "s"
                cell.font = fonts[row.style]
                cell.alignment = ltr if row.style is _BODY and column <= 2 else rtl
                cell.border = border
                if row.style in fills:
                    cell.fill = fills[row.style]
            if len(row.cells) == 1:
                sheet.merge_cells(
                    start_row=row_number, start_column=1, end_row=row_number, end_column=5
                )
    sheet.print_area = f"A1:E{row_number}"
    output = BytesIO()
    workbook.save(output)
    return output.getvalue()


# Use the checked-in print fonts, not fonts from the PDF server's user profile.
_PDF_FONTS = Path(__file__).resolve().parents[3] / "docs" / "how-we-work" / "assets" / "fonts"
_PDF_CSS = """
@font-face { font-family: Roster; src: url(naskh-400.ttf); font-weight: normal; }
@font-face { font-family: Roster; src: url(naskh-700.ttf); font-weight: bold; }
body, p { margin: 0; padding: 0; }
p { font-family: Roster, sans-serif; text-align: center; line-height: 1.2; }
.latin { font-family: sans-serif; }
"""


def _cell_spans(row: _Row) -> Iterator[tuple[float, float]]:
    if len(row.cells) == 1:
        yield _LEFT, _RIGHT
    else:
        yield from zip(_EDGES[1:], _EDGES[:-1], strict=True)


def _draw_text(device: pymupdf.DeviceWrapper, page: list[_Row], archive: pymupdf.Archive) -> None:
    y = _TOP
    for row in page:
        style = row.style
        weight = "bold" if style.bold else "normal"
        for column, (value, (left, right)) in enumerate(
            zip(row.cells, _cell_spans(row), strict=True)
        ):
            if value == "":
                continue
            attrs = 'class="latin" dir="ltr"' if style is _BODY and column < 2 else 'dir="rtl"'
            story = pymupdf.Story(
                html=(
                    f'<p {attrs} style="font-size:{style.size}pt;font-weight:{weight};'
                    f'color:#{style.ink}">{escape(str(value))}</p>'
                ),
                user_css=_PDF_CSS,
                archive=archive,
            )
            # Let HarfBuzz shape mixed Arabic/Latin text before fitting it. The
            # no-overflow flag also fits words with no possible line breaks.
            fit = story.fit_scale(
                pymupdf.Rect(0, 0, right - left - 3, style.height),
                scale_min=1,
                flags=pymupdf.mupdf.FZ_PLACE_STORY_FLAG_NO_OVERFLOW,
            )
            scale = 1 / fit.parameter
            top = y + (style.height - fit.filled[3] * scale) / 2
            story.draw(device, pymupdf.Matrix(scale, 0, 0, scale, left + 1.5, top))
        y += style.height


def _draw_grid(page: pymupdf.Page, rows: list[_Row]) -> None:
    y = _TOP
    shape = page.new_shape()
    for row in rows:
        bottom = y + row.style.height
        fill = pymupdf.sRGB_to_pdf(int(row.style.fill, 16)) if row.style.fill else None
        shape.draw_rect(pymupdf.Rect(_LEFT, y, _RIGHT, bottom))
        shape.finish(width=0.5, color=(0, 0, 0), fill=fill)
        if len(row.cells) > 1:
            for x in _EDGES[1:-1]:
                shape.draw_line((x, y), (x, bottom))
            shape.finish(width=0.5, color=(0, 0, 0), closePath=False)
        y = bottom
    shape.commit(overlay=False)


def render_pdf(day: date, rows: list[FridayPerson]) -> bytes:
    """Return a shaped, selectable PDF without Word or a browser."""
    archive = pymupdf.Archive(str(_PDF_FONTS))
    headings = _headings(day)
    pages = [[*headings, *page] for page in _body_pages(rows, repeat_band=True)]
    output = BytesIO()
    with pymupdf.DocumentWriter(output) as writer:
        for page in pages:
            _draw_text(writer.begin_page(_PAGE), page, archive)
            writer.end_page()
    with pymupdf.open(stream=output.getvalue(), filetype="pdf") as doc:
        for page, paper_rows in zip(doc, pages, strict=True):
            _draw_grid(page, paper_rows)
        return cast(bytes, doc.tobytes(garbage=3, deflate=True))
