"""Release-list papers must keep every employee with a usable receipt on their page."""

from __future__ import annotations

import os
import re
import sys
from collections.abc import Callable
from itertools import pairwise
from pathlib import Path

import pymupdf
import pytest
from docx import Document
from docx.oxml.ns import qn

from app.core.docx_engine import DocxEngine

TEMPLATES = Path(__file__).resolve().parents[1] / "templates"
# Service-specific columns and receipt wording must survive onto continuation sheets.
LISTS = {
    "Passport Release List": (("nationality", "passport_no"), "تم إستلام جوازات السفر"),
    "Work ID Release List": (("nationality", "position"), "تم إستلام بطاقات العمل"),
    "UAE ID Release List": (
        ("nationality", "uae_id_no", "uae_id_expiry"),
        "تم إستلام بطاقات الهوية",
    ),
}
SAMPLE = {
    "nationality": "الهند",
    "passport_no": "P1234567",
    "position": "حارس أمن",
    "uae_id_no": "784-1990-1234567-1",
    "uae_id_expiry": "14/03/2028",
}


@pytest.mark.parametrize("template_id", list(LISTS))
@pytest.mark.parametrize("count", [0, 1, 15, 16, 47])
def test_paginated_roster_preserves_employees_and_receipts(
    tmp_path: Path, template_id: str, count: int
) -> None:
    keys, receipt = LISTS[template_id]
    items = [
        {"employee_id": f"G{3000 + i}", "name": f"موظف {i} & <أ>"}
        | {key: SAMPLE[key] for key in keys}
        for i in range(count)
    ]
    out = tmp_path / "release.docx"
    DocxEngine(TEMPLATES).fill(template_id, {"items": items}, out)
    document = Document(str(out))
    pages = document.tables
    assert pages
    if count == 47:
        assert len(pages) > 1
    elif count < 2:
        assert len(pages) == 1

    # Default physical-page parts repeat even when Word wraps an employee row.
    (section,) = document.sections
    assert not section.different_first_page_header_footer
    assert not document.settings.odd_and_even_pages_header_footer
    masthead = section.header._element
    assert masthead.xpath(".//w:drawing")
    assert "GLOBAL SECURITY SERVICES GROUP" in masthead.xpath(".//w:t/text()")
    assert "المجموعة العالمية للخدمات الأمنية" in masthead.xpath(".//w:t/text()")
    footer_labels = [
        [" ".join("".join(tc.xpath(".//w:t/text()")).split()) for tc in row._tr.tc_lst]
        for row in section.footer.tables[0].rows
    ]
    assert any(receipt in cell for row in footer_labels for cell in row)
    assert any("تسليم من قبل الموظف المذكور" in row for row in footer_labels)
    for label in ("الإسم", "ID", "التوقيع", "التاريخ"):
        assert any(row.count(label) == 2 for row in footer_labels)

    actual = []
    sizes = []
    for table in pages:
        assert table._tbl.tblPr.find(qn("w:bidiVisual")) is not None
        rows = table.rows
        # Locate the visible boundaries rather than assuming template row numbers.
        identity_heading = "ID" if template_id == "Passport Release List" else "الرقم الوظيفي"
        header_index = next(
            i for i, row in enumerate(rows) if row.cells[0].text.strip() == identity_heading
        )
        assert rows[header_index]._tr.xpath("./w:trPr/w:tblHeader")
        roster = rows[header_index + 1 :]
        assert roster or count == 0
        sizes.append(len(roster))
        for row in roster:
            cells = row.cells
            actual.append(tuple(cell.text.strip() for cell in cells[: 2 + len(keys)]))
            # A legacy defect left continuation rows borderless and uncentred.
            for cell in cells:
                for edge in ("left", "bottom"):
                    border = cell._tc.find(f"{qn('w:tcPr')}/{qn('w:tcBorders')}/{qn(f'w:{edge}')}")
                    assert border is not None and border.get(qn("w:val")) not in (
                        None,
                        "nil",
                        "none",
                    )
                assert cell.paragraphs[0]._p.xpath('./w:pPr/w:jc[@w:val="center"]')
    assert actual == [tuple(item[key] for key in ("employee_id", "name", *keys)) for item in items]
    assert max(sizes) - min(sizes) <= 1


@pytest.mark.parametrize(
    ("template_id", "title", "headers"),
    [
        (
            "Work ID Release List",
            "إستلام بطاقة العمل",
            (
                "الرقم الوظيفي",
                "الإسم",
                "الجنسية",
                "المسمى الوظيفي",
                "تاريخ الإستلام",
                "توقيع الموظف",
                "تاريخ تسليم البطاقة",
            ),
        ),
        (
            "UAE ID Release List",
            "إستلام الهوية الإماراتية",
            (
                "الرقم الوظيفي",
                "الإسم",
                "الجنسية",
                "رقم الهوية",
                "تاريخ انتهاء الهوية",
                "تاريخ الإستلام",
                "توقيع الموظف",
                "تاريخ تسليم الهوية",
            ),
        ),
    ],
)
def test_id_release_list_has_arabic_labels_and_correct_field_direction(
    tmp_path: Path, template_id: str, title: str, headers: tuple[str, ...]
) -> None:
    item = {"employee_id": "G3010", "name": "محمد عبدالله", **SAMPLE}
    out = tmp_path / "release.docx"
    DocxEngine(TEMPLATES).fill(template_id, {"items": [item]}, out)
    table = Document(str(out)).tables[0]
    assert any(" ".join(row.cells[0].text.split()) == title for row in table.rows)
    assert not any("جواز" in text for text in table._tbl.xpath(".//w:t/text()"))
    header = next(row for row in table.rows if row.cells[0].text.strip() == headers[0])
    assert tuple(cell.text.strip() for cell in header.cells) == headers
    row = next(row for row in table.rows if row.cells[0].text.strip() == item["employee_id"])
    work_id = template_id == "Work ID Release List"
    for cell in row.cells[3 : 4 if work_id else 5]:
        paragraph = cell.paragraphs[0]
        assert (paragraph._p.pPr.find(qn("w:bidi")) is not None) == work_id
        assert paragraph.runs[0].font.rtl is (True if work_id else None)


@pytest.fixture(scope="module")
def word_converter(request: pytest.FixtureRequest) -> Callable[[Path], Path | None]:
    from app.core import word_pdf

    request.addfinalizer(word_pdf.quit_word)
    return word_pdf.convert


def _assert_printed_masthead(page: pymupdf.Page) -> None:
    """Check visible ink: Word can clip an image even when its PDF bbox is intact."""
    (logo,) = [
        pymupdf.Rect(image["bbox"])
        for image in page.get_image_info()
        if image["width"] > 4 * image["height"]
    ]
    # On the source artwork the red ribbon reaches the top and grey lettering
    # reaches the bottom. Check both edges on paper, not just the image metadata.
    for y, red in ((logo.y0 + 1, True), (logo.y1 - 1, False)):
        strip = page.get_pixmap(clip=pymupdf.Rect(logo.x0, y - 0.5, logo.x1, y + 0.5))
        pixels = iter(strip.samples)
        ink = sum(
            (r > 100 and g < r // 2 and b < r // 2) if red else (max(r, g, b) < 150)
            for r, g, b in zip(pixels, pixels, pixels, strict=True)
        )
        assert ink > strip.width // 4, "the GSSG logo was clipped"

    # Exclude the red title row: its top edge is not the masthead divider.
    red_rects = [
        path["rect"]
        for path in page.get_drawings()
        if path["fill"]
        and path["fill"][0] > 0.6
        and max(path["fill"][1:]) < 0.1
        and path["rect"].y0 > logo.y1
    ]
    title = min(
        (r for r in red_rects if r.width > page.rect.width * 0.8 and r.height > 8),
        key=lambda r: r.y0,
    )
    rules = sorted((r for r in red_rects if r.y1 < title.y0), key=lambda r: r.x0)
    assert rules and max(r.y0 for r in rules) - min(r.y0 for r in rules) < 0.5
    assert all(right.x0 <= left.x1 + 0.5 for left, right in pairwise(rules))
    assert rules[0].x0 <= title.x0 + 1 and rules[-1].x1 >= title.x1 - 1


@pytest.mark.skipif(
    sys.platform != "win32" or os.environ.get("GSSG_RUN_WORD_ARTIFACT_SMOKE") != "1",
    reason="opt-in physical page check; requires desktop Microsoft Word",
)
@pytest.mark.parametrize("template_id", list(LISTS))
@pytest.mark.parametrize(("count", "long_name"), [(10, False), (16, False), (16, True)])
def test_word_release_pages(
    tmp_path: Path,
    template_id: str,
    count: int,
    long_name: bool,
    word_converter: Callable[[Path], Path | None],
) -> None:
    from app.core.docx_engine import aztec_corner_for
    from app.services.artifact_service import StampPlan, produce_from_template

    items = [
        {"employee_id": f"G{71000 + i}", "name": "محمد عبدالله الهاشمي", **SAMPLE}
        for i in range(count)
    ]
    if long_name:
        items[8]["name"] = "W" * 256
    reference = "HR/2026/12345"
    result = produce_from_template(
        template_id=template_id,
        template_root=TEMPLATES,
        destination=tmp_path / "roster.docx",
        data={"items": items},
        stamps=StampPlan(
            reference=reference,
            header_reference=True,
            aztec_corner=aztec_corner_for(template_id),
        ),
        converter=word_converter,
    )
    assert result.conversion.pdf_path is not None
    printed = []
    with pymupdf.open(result.conversion.pdf_path) as pdf:
        for number, page in enumerate(pdf, 1):
            _assert_printed_masthead(page)
            text = page.get_text()
            employees = re.findall(r"G71\d{3}", text)
            assert employees, "a physical sheet contains no employee IDs"
            assert "GLOBAL SECURITY SERVICES GROUP" in text and reference in text
            assert re.search(rf"(?<!\d){number}\s*/\s*{len(pdf)}(?!\d)", text)
            assert text.count("المذكور") == 2
            assert text.count("التوقيع") >= 2
            if long_name and items[8]["employee_id"] in employees:
                assert text.count("W") == 256, "printed name was split or truncated"
            printed.append(employees)
    assert [gid for sheet in printed for gid in sheet] == [item["employee_id"] for item in items]
    if not long_name:
        assert len(printed) == (1 if count == 10 else 2)
        counts = [len(sheet) for sheet in printed]
        assert max(counts) - min(counts) <= 1
