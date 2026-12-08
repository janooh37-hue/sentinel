"""Balance the printed roster without relying on the Word renderer to measure it."""

import re
from collections.abc import Iterator
from copy import deepcopy
from typing import Any
from unicodedata import category, east_asian_width

from docx.document import Document
from docx.enum.text import WD_LINE_SPACING
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.oxml.table import CT_Row, CT_Tc
from docx.shared import Pt

# The three fixed-width landscape templates share two leading rows (title and
# column headings), repeated by Word as a fallback if a table flows over.
_HEADING_ROWS = 2
# Points. Leave room for both title rows and wrapping differences between Word
# and LibreOffice, above the bottom margin reserved for the receipt/footer.
_ROSTER_BUDGET = 230
_ROW_HEIGHT = 23
_EXTRA_LINE = 17
_FONT_SIZE = 11
_MIN_FONT_SIZE = 8
_CELL_INSET = 12  # both cell margins, with a small allowance for wrapping
_TAB_STOP = 36  # Word's default half-inch tab stop; bound each tab's advance
_TEXT_PARTS = re.compile(r"\t|[^\S\t]+|\S+")


def _character_width(char: str) -> float:
    """Conservative 11-point advances, independent of the host's fonts."""
    if category(char) in {"Cf", "Me", "Mn"}:
        return 0
    if char.isspace() or char in "ilI.,'!:|-/":
        return 4
    if char in "MWmw@%&" or east_asian_width(char) in {"F", "W"}:
        return 11
    # Arabic letters join: treating each as an isolated glyph overestimates
    # ordinary three-part names enough to halve a UAE ID sheet's capacity.
    if "ء" <= char <= "ي":
        if char in "أإآالدرزوى":
            return 4
        return 8 if char in "سشصضغ" else 5.75
    if char.isascii():
        return 8 if char.isupper() else 6.5
    return 7


def _wrapped_lines(text: str, width: float, scale: float) -> int:
    lines = 0
    for hard_line in text.split("\n"):
        lines += 1
        used = 0.0
        for part in _TEXT_PARTS.finditer(hard_line):
            text_part = part.group()
            advance = (
                _TAB_STOP if text_part == "\t" else sum(map(_character_width, text_part)) * scale
            )
            if used and used + advance > width and not text_part.isspace():
                lines += 1
                used = 0
            if used + advance <= width:
                used += advance
                continue
            # Long tokens and pasted whitespace may span lines. Break between
            # glyphs, not at an arbitrary fraction of a wide glyph such as W.
            for char in text_part:
                advance = _TAB_STOP if char == "\t" else _character_width(char) * scale
                if used and used + advance > width:
                    lines += 1
                    used = 0
                used += advance
    return lines


def _cell_lines(cell: CT_Tc, width: float, font_size: int) -> int:
    return sum(_wrapped_lines(p.text, width, font_size / _FONT_SIZE) for p in cell.p_lst)


def _compact_cell(cell: CT_Tc, width: float) -> bool:
    """Shrink only an over-height cell, with an 8-point readability floor."""
    for size in range(_FONT_SIZE - 1, _MIN_FONT_SIZE - 1, -1):
        leading = size + 3.5
        fits = _cell_lines(cell, width, size) * leading + 6 <= _ROSTER_BUDGET
        if fits or size == _MIN_FONT_SIZE:
            break

    for paragraph in cell.p_lst:
        spacing = paragraph.get_or_add_pPr().get_or_add_spacing()
        spacing.line = Pt(leading)
        spacing.lineRule = WD_LINE_SPACING.EXACTLY
        # Size both the text and its paragraph mark, in Latin and Arabic.
        for style in paragraph.xpath("./w:pPr/w:rPr | ./w:r/w:rPr"):
            style.sz_val = Pt(size)
            font_size = style.find(qn("w:sz"))
            complex_size = style.find(qn("w:szCs"))
            if complex_size is None:
                complex_size = OxmlElement("w:szCs")
            # python-docx does not order w:sz against Office 2010 extensions.
            # Even a paragraph mark with only w14:ligatures needs both sizes
            # before that extension, with the complex-script size second.
            extension = style.find(qn("w14:ligatures"))
            if extension is not None and style.index(font_size) > style.index(extension):
                extension.addprevious(font_size)
            font_size.addnext(complex_size)
            complex_size.set(qn("w:val"), str(size * 2))
    return fits


def _row_height(row: CT_Row) -> int:
    height = _ROW_HEIGHT
    for cell in row.tc_lst:
        if cell.width is None:
            continue
        width = cell.width.pt - _CELL_INSET
        lines = _cell_lines(cell, width, _FONT_SIZE)
        cell_height = _ROW_HEIGHT + (lines - 1) * _EXTRA_LINE
        if cell_height > _ROSTER_BUDGET:
            # Keep a very long entry intact on a sheet of its own. If even
            # compact type cannot fit (e.g. many hard breaks), let the renderer
            # continue the row with the same headings and footer, not clip it.
            if not _compact_cell(cell, width):
                row.xpath("./w:trPr/w:cantSplit")[0].set(qn("w:val"), "0")
            cell_height = _ROSTER_BUDGET
        height = max(height, cell_height)
    return height


def _page_ranges(heights: list[int]) -> Iterator[tuple[int, int]]:
    if not heights:
        yield 0, 0
        return

    # Pack from the end to find the fewest sheets and how early each split can
    # be while still leaving a remainder that fits in the remaining sheets.
    earliest_ends = [len(heights)]
    used = 0
    for index in range(len(heights) - 1, -1, -1):
        height = heights[index]
        if used + height > _ROSTER_BUDGET:
            earliest_ends.append(index + 1)
            used = 0
        used += height

    start = 0
    remaining_height = sum(heights)
    pages_left = len(earliest_ends)
    for earliest_end in reversed(earliest_ends):
        end = max(start + 1, earliest_end)
        used = sum(heights[index] for index in range(start, end))
        # Move the split toward the average occupied height, keeping a row for
        # each later sheet. On a tie, give the extra row to the earlier sheet.
        latest_end = len(heights) - pages_left + 1
        while end < latest_end:
            next_height = used + heights[end]
            if (
                next_height > _ROSTER_BUDGET
                or (used + next_height) * pages_left > 2 * remaining_height
            ):
                break
            used = next_height
            end += 1
        yield start, end
        start = end
        remaining_height -= used
        pages_left -= 1


def paginate_release_list(doc: Document, _context: dict[str, Any]) -> None:
    """Split the roster into balanced, explicitly separated page tables.

    The true header/footer (including the receipt boxes) and the repeated table
    headings also cover any automatic continuation Word needs for unusual text.
    """
    table = doc.tables[0]._tbl
    rows = table.tr_lst
    roster = rows[_HEADING_ROWS:]
    pages = _page_ranges([_row_height(row) for row in roster])
    next(pages)  # the first sheet keeps the original table
    for start, end in pages:
        separator = doc.add_paragraph()
        separator.paragraph_format.space_before = Pt(0)
        separator.paragraph_format.space_after = Pt(0)
        separator.paragraph_format.line_spacing = Pt(1)
        separator.paragraph_format.page_break_before = True
        # Move the separator before the template's hairline final paragraph.
        trailing_paragraph = separator._p.getprevious()
        trailing_paragraph.addprevious(separator._p)

        page = OxmlElement("w:tbl")
        page.extend(deepcopy(node) for node in (table.tblPr, table.tblGrid))
        page.extend(deepcopy(row) for row in rows[:_HEADING_ROWS])
        page.extend(roster[start:end])  # moves these rows out of the original table
        separator._p.addnext(page)
