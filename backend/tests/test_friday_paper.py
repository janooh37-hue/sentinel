import re
from datetime import date
from io import BytesIO

import pymupdf
import pytest
from openpyxl import load_workbook

from app.core.friday_paper import render_pdf, render_xlsx
from app.schemas.friday_duty import FridayEdit, FridayPerson, Status

_DAY = date(2026, 12, 11)
_BRANCHES = (
    "الإدارة وفرع الخدمات اللوجستية",
    "فرع الأمن والحراسة",
    "فرع الرعاية الشاملة",
    "فرع العمليات والإسناد",
)


def _person(n: int, branch: str, status: Status = "work") -> FridayPerson:
    employee_id = f"SYN{n:03d}"
    return FridayPerson(
        employee_id=employee_id,
        name_ar=f"موظف تجريبي من القسم {n:02d}",
        name_en="Synthetic employee",
        position_ar="مشرف الأمن والحراسة",
        position_en="Test position",
        department="قسم الاختبار",
        duty_post="الموقع السابق",
        group="A",
        group_branch=None,
        branch=branch,
        post="بوابة الاختبار رقم 2",
        status=status,
        cover=False,
        recent_count=0,
        changes=[],
        edit=FridayEdit(employee_id=employee_id),
    )


def test_xlsx_keeps_ordered_sections_and_excludes_nonprinting_statuses() -> None:
    rows = [
        _person(1, "فرع زائد"),
        _person(2, _BRANCHES[3]),
        _person(3, _BRANCHES[2]),
        _person(4, _BRANCHES[0], "annual"),
        _person(5, _BRANCHES[1]),
        _person(6, _BRANCHES[0]),
        _person(7, "فرع آخر"),
        _person(8, _BRANCHES[0]),
        _person(9, _BRANCHES[0], "off"),
        _person(10, _BRANCHES[1], "leave"),
        _person(11, _BRANCHES[2], "rest"),
        _person(12, _BRANCHES[3], "unassigned"),
    ]
    with BytesIO(render_xlsx(_DAY, rows)) as content:
        workbook = load_workbook(content)
    sheet = workbook.active
    assert sheet.sheet_view.rightToLeft
    assert sheet.page_setup.orientation == "portrait"
    assert sheet.print_title_rows == "$1:$2"
    assert sheet["A1"].value == "وظيفة دوام يوم الجمعة الموافق 11/12/2026"
    assert tuple(cell.value for cell in sheet[2]) == (
        "م",
        "الرقم",
        "المسمى الوظيفي",
        "الاسم",
        "الوظيفة",
    )
    sections: list[str] = []
    members: list[tuple[int, str]] = []
    for index, employee_id, position, name, post in sheet.iter_rows(min_row=3, values_only=True):
        if employee_id is None:
            sections.append(index)
        else:
            members.append((index, employee_id))
            assert position == "مشرف الأمن والحراسة"
            assert name == f"موظف تجريبي من القسم {int(employee_id[3:]):02d}"
            assert post == "بوابة الاختبار رقم 2"
    assert sections == [*_BRANCHES, "فرع زائد", "فرع آخر", "إجازة سنوية"]
    assert members == [(1, "SYN006"), (2, "SYN008")] + [
        (1, f"SYN{n:03d}") for n in (5, 3, 2, 1, 7, 4)
    ]
    assert sheet["A3"].fill.fgColor.rgb[-6:] == "C00000"
    assert sheet["A16"].fill.fgColor.rgb[-6:] == "0070C0"


def test_xlsx_does_not_interpret_formula_like_roster_values() -> None:
    row = _person(1, "=1+1").model_copy(
        update={"employee_id": "=2+2", "position_ar": "=3+3", "name_ar": "=4+4", "post": "=5+5"}
    )
    with BytesIO(render_xlsx(_DAY, [row])) as content:
        workbook = load_workbook(content)
    for coordinate, value in zip(("A3", "B4", "C4", "D4", "E4"), range(1, 6), strict=True):
        cell = workbook.active[coordinate]
        assert (cell.data_type, cell.value) == ("s", f"={value}+{value}")


def test_pdf_fits_the_reference_roster_on_one_a4_page() -> None:
    branch_sizes = zip(_BRANCHES, (8, 6, 14, 1), strict=True)
    rows: list[FridayPerson] = []
    for branch, count in branch_sizes:
        rows.extend(_person(index, branch) for index in range(len(rows) + 1, len(rows) + count + 1))
    rows.extend((_person(30, _BRANCHES[0], "annual"), _person(31, _BRANCHES[0], "off")))
    with pymupdf.open(stream=render_pdf(_DAY, rows), filetype="pdf") as document:
        assert len(document) == 1
        page = document[0]
        assert (page.rect.width, page.rect.height) == pytest.approx((595.28, 841.89), abs=0.02)
        text = page.get_text()
        assert "11/12/2026" in text
        assert re.findall(r"SYN\d{3}", text) == [f"SYN{i:03d}" for i in range(1, 31)]
        fills = [(path["rect"], path["fill"]) for path in page.get_drawings() if path.get("fill")]
        assert tuple(fills[0][0]) == pytest.approx((101, 54, 544.1, 78), abs=0.05)
        assert fills[-1][1] == pytest.approx((0, 112 / 255, 192 / 255))
        employee_id = page.search_for("SYN030")[0]
        assert 478.1 < employee_id.x0 < employee_id.x1 < 521.7
        assert employee_id.y0 >= fills[-1][0].y1


def test_pdf_does_not_orphan_a_branch_and_fits_unbroken_text() -> None:
    first = [_person(i, _BRANCHES[0]) for i in range(1, 36)]
    next_branch = [_person(i, _BRANCHES[1]) for i in range(36, 75)]
    long_post = "DUTYPOST" * 10
    next_branch[-1].post = long_post
    with pymupdf.open(stream=render_pdf(_DAY, first + next_branch), filetype="pdf") as document:
        ids_by_page = [re.findall(r"SYN\d{3}", page.get_text()) for page in document]
        assert ids_by_page == [
            [f"SYN{i:03d}" for i in range(start, end)]
            for start, end in ((1, 36), (36, 72), (72, 75))
        ]
        for page in document:
            red_bands = [
                path["rect"]
                for path in page.get_drawings()
                if path.get("fill") == pytest.approx((192 / 255, 0, 0))
            ]
            assert len(red_bands) == 1
            assert red_bands[0].y0 == pytest.approx(98, abs=0.05)
        post = document[-1].search_for(long_post)[0]
        assert 101 < post.x0 < post.x1 < 238
