"""A paper written in Word is signed under the signer's own name, never above another manager's."""

from __future__ import annotations

import zipfile
from pathlib import Path

import pytest
from docx import Document as DocxFile
from docx.oxml import OxmlElement
from docx.shared import Pt
from PIL import Image
from sqlalchemy.orm import Session

from app.api.errors import AppError
from app.config import Settings
from app.core._docx_helpers import wrap_paragraph_in_bookmark
from app.core.constants import DEFAULT_MANAGER_NAME, DEFAULT_MANAGER_TITLE
from app.db.models import (
    Book,
    BookApprovalStep,
    BookCategory,
    BookVersion,
    Document,
    Employee,
    Manager,
    User,
)
from app.services import (
    artifact_service,
    book_service,
    document_service,
    included_papers_service,
    signature_placement_service,
    user_signature_service,
)
from tests.conftest import make_user

ABSENT, ABSENT_TITLE = "خالد حسن المنصوري", "مدير فرع الخدمات العامة"
LETTER = "نرفق لكم كشف المناوبات الشهري لموظفي الفرع بعد مراجعته"
SIGNER, SIGNER_TITLE = "ناصر علي سالم الكعبي", "مدير فرع شؤون النزلاء"


class Desk:
    def __init__(self, db: Session, root: Path) -> None:
        self.db, self.root = db, root
        self.absent = Manager(name_ar=ABSENT, name_en="Khalid Almansoori", title=ABSENT_TITLE)
        db.add_all([BookCategory(id="GS", prefix="GS"), self.absent])
        self.user = make_user(db, role="admin", email="signer@x.ae")
        self.user.display_name = "Nasser"
        self.entry = Manager(name_ar=SIGNER, title=SIGNER_TITLE, user_id=self.user.id)
        db.add(self.entry)
        db.commit()

    def paper(
        self, *lines: str, slot: int | None = None, template_id: str = "General Book"
    ) -> tuple[Book, BookVersion]:
        """A pending Word-written book. *slot*: the line the template marked for the signature."""
        path = self.root / "paper.docx"
        doc = DocxFile()
        for index, line in enumerate(lines):
            paragraph = doc.add_paragraph()
            if line:
                run = paragraph.add_run(line)
                run.bold = True
                run.font.size = Pt(17)
            if index == slot:
                wrap_paragraph_in_bookmark(paragraph, "GSSG_ManagerSignature")
        doc.save(str(path))
        book = Book(
            category_id="GS",
            ref_number="1/15/1",
            approval_state="pending",
            # Sending moves this to the approver, so it never says whose name is typed.
            doc_manager_id=self.entry.id,
        )
        row = Document(
            template_id=template_id,
            ref_number="1/15/1",
            docx_path=str(path),
            submission_id="closing",
            role="primary",
        )
        self.db.add_all([book, row])
        self.db.flush()
        version = BookVersion(
            book_id=book.id,
            version_no=1,
            template_id=template_id,
            fields={},
            document_id=row.id,
            status="pending",
        )
        self.db.add(version)
        self.db.flush()
        self.db.add(
            BookApprovalStep(
                book_id=book.id,
                version_id=version.id,
                step_order=1,
                stage_label="Signature",
                assignee_user_id=self.user.id,
                kind="approver",
                state="pending",
            )
        )
        self.db.commit()
        return book, version

    def preview(self, book: Book, version: BookVersion) -> document_service.SignedClosing:
        return book_service.signing_closing(
            self.db, book.id, user_id=self.user.id, version_id=version.id
        )

    def sign(self, book: Book, version: BookVersion, *, confirmed: str | None = None) -> list[str]:
        """The signed copy's lines; the author's own file must not change."""
        source = self.root / "paper.docx"
        before = source.read_bytes()
        book_service.sign_book(
            self.db,
            book.id,
            user_id=self.user.id,
            version_id=version.id,
            confirmed_closing=confirmed,
        )
        assert source.read_bytes() == before
        assert version.signed_pdf_path is not None
        return self.lines(self.root / version.signed_pdf_path)

    @staticmethod
    def lines(path: Path) -> list[str]:
        return [paragraph.text for paragraph in DocxFile(str(path)).paragraphs]


@pytest.fixture()
def desk(db_session: Session, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Desk:
    settings = Settings(data_dir=tmp_path)
    for module in (
        artifact_service,
        book_service,
        document_service,
        included_papers_service,
        signature_placement_service,
    ):
        monkeypatch.setattr(module, "get_settings", lambda: settings)
    monkeypatch.setattr(document_service, "convert_docx_to_pdf", lambda _: None)
    image = tmp_path / "signature.png"
    Image.new("RGBA", (60, 30), (0, 0, 200, 255)).save(image)
    monkeypatch.setattr(user_signature_service, "resolve_signature", lambda _user: image)
    return Desk(db_session, tmp_path)


@pytest.mark.parametrize("template_id", ["General Book", "Security Permit"])
@pytest.mark.parametrize("slot", [1, None], ids=["marked", "mark-lost"])
def test_another_managers_closing_becomes_the_signers(
    desk: Desk, slot: int | None, template_id: str
) -> None:
    body = f"حضر الاجتماع {ABSENT} ممثلا عن الفرع"
    book, version = desk.paper(
        body, "", ABSENT, ABSENT_TITLE, "", "نسخة إلى:", ABSENT, slot=slot, template_id=template_id
    )
    shown = desk.preview(book, version)
    assert (shown.action, shown.written_name) == ("replace", ABSENT)

    lines = desk.sign(book, version)

    assert lines == [body, "", SIGNER, SIGNER_TITLE, "", "نسخة إلى:", ABSENT]
    assert (shown.name, shown.title) == (SIGNER, SIGNER_TITLE)
    assert version.signed_pdf_path is not None
    signed = DocxFile(str(desk.root / version.signed_pdf_path))
    name = signed.paragraphs[2]
    assert name.runs[0].bold and name.runs[0].font.size == Pt(17)
    assert "w:drawing" in signed.paragraphs[1]._p.xml


def test_the_default_name_and_an_older_title_are_replaced_too(desk: Desk) -> None:
    older = DEFAULT_MANAGER_TITLE.replace("مشروع ", "")
    book, version = desk.paper(LETTER, "", "", DEFAULT_MANAGER_NAME, older, slot=1)
    shown = desk.preview(book, version)
    assert shown.requires_confirmation
    assert desk.sign(book, version, confirmed=shown.closing_digest) == [
        LETTER,
        "",
        "",
        SIGNER,
        SIGNER_TITLE,
    ]


@pytest.mark.parametrize(
    "typed",
    [
        SIGNER,
        "ناصر علي الكعبي",  # a middle name left out
        "نـــاصر علي سالم الكعبى",  # stretched letters, another final letter
        "ناصر علي سالم الكعبيي",  # one letter wrong
    ],
)
@pytest.mark.parametrize("slot", [5, None], ids=["marked", "mark-lost"])
def test_the_signers_own_closing_stays_as_the_author_wrote_it(
    desk: Desk, slot: int | None, typed: str
) -> None:
    paper = ["السيد/ مدير الفرع", ABSENT, ABSENT_TITLE, "", LETTER, "", typed, "مشرف المناوبات"]
    book, version = desk.paper(*paper, slot=slot)
    shown = desk.preview(book, version)
    assert shown.action == "keep" and shown.requires_confirmation
    assert desk.sign(book, version, confirmed=shown.closing_digest) == paper


@pytest.mark.parametrize(
    "paper",
    [
        pytest.param(
            [ABSENT, ABSENT_TITLE, "", LETTER, "", SIGNER], id="addressee-then-bare-signer"
        ),
        pytest.param(
            [ABSENT, ABSENT_TITLE, "", LETTER, "", SIGNER, "", SIGNER_TITLE], id="title-lower-down"
        ),
        pytest.param(
            [LETTER, "", SIGNER, SIGNER_TITLE, "", "نسخة إلى:", "", ABSENT, ABSENT_TITLE],
            id="cc-gap",
        ),
        pytest.param([LETTER, "", f"العقيد/ {SIGNER}", SIGNER_TITLE], id="rank"),
        pytest.param([LETTER, "", f"عقيد {SIGNER}", SIGNER_TITLE], id="bare-rank"),
        pytest.param([LETTER, "", f"العقيد الركن {SIGNER}", SIGNER_TITLE], id="two-ranks"),
        pytest.param([LETTER, "", f"ملازم أول {SIGNER}", SIGNER_TITLE], id="first-lieutenant"),
    ],
)
def test_a_name_that_does_not_close_the_letter_is_left_alone(desk: Desk, paper: list[str]) -> None:
    book, version = desk.paper(*paper)
    assert desk.preview(book, version).action == "keep"
    assert desk.sign(book, version) == paper


@pytest.mark.parametrize(
    ("typed", "action"),
    [
        (f"العقيد/ {ABSENT}", "replace"),
        (f"العقيد {ABSENT}", "replace"),
        (f"عقيد/ {ABSENT}", "replace"),
        (f"العقيد ركن/ {ABSENT}", "replace"),
        (f"الاسم/ {ABSENT}", "unclear"),
        (f"عن/ {ABSENT}", "unclear"),
        (f"{ABSENT}.", "replace"),
        (f"\u200f{ABSENT}", "replace"),
        (f"{ABSENT}\n{ABSENT_TITLE}", "unclear"),
        ("سيف محمد الظاهري", "unclear"),
    ],
    ids=[
        "rank-slash",
        "rank",
        "bare-rank",
        "two-ranks",
        "label",
        "for",
        "full-stop",
        "direction-mark",
        "one-paragraph",
        "unknown-bare",
    ],
)
@pytest.mark.parametrize("slot", [1, None], ids=["marked", "mark-lost"])
def test_another_name_is_seen_however_it_is_typed(
    desk: Desk, slot: int | None, typed: str, action: str
) -> None:
    lines = [LETTER, "", typed]
    if slot is None and typed == "سيف محمد الظاهري":
        lines.append("مدير إدارة العمليات")  # without the mark only a title makes it a closing
    if slot is None:
        action = "unclear"  # a bare name outside the marked slot proves nothing
    book, version = desk.paper(*lines, slot=slot)
    assert desk.preview(book, version).action == action
    if action == "replace":
        assert desk.sign(book, version) == [LETTER, "", SIGNER]


def test_the_default_managers_short_name_is_his_own(desk: Desk) -> None:
    first, second, last = DEFAULT_MANAGER_NAME.split()
    desk.entry.name_ar = f"{first} {second} سيف محمد {last}"
    desk.db.commit()
    paper = [LETTER, "", DEFAULT_MANAGER_NAME, DEFAULT_MANAGER_TITLE, "المرفقات: كشف بالأسماء"]
    book, version = desk.paper(*paper)
    shown = desk.preview(book, version)
    assert shown.action == "keep" and not shown.requires_confirmation
    assert desk.sign(book, version) == paper


@pytest.mark.parametrize(
    ("signer", "typed"),
    [
        ("محمد علي سالم الكعبي", "حمد علي سالم الكعبي"),
        ("ناصر علي الكعبي", "ناصر سالم علي الكعبي"),
        ("رائد خالد حسن المنصوري", "خالد حسن المنصوري"),
        ("خالد حسن المنصوري", "مساعد خالد حسن المنصوري"),
    ],
)
def test_a_manager_with_a_similar_name_is_another_person(
    desk: Desk, signer: str, typed: str
) -> None:
    desk.entry.name_ar, desk.absent.name_ar = signer, typed
    desk.db.commit()
    book, version = desk.paper(LETTER, "", typed, ABSENT_TITLE, slot=1)
    assert desk.sign(book, version) == [LETTER, "", signer, SIGNER_TITLE]


@pytest.mark.parametrize("gap", [[], [""]], ids=["no-title", "title-lower-down"])
def test_the_image_lands_over_the_new_name_not_in_the_copy_list(desk: Desk, gap: list[str]) -> None:
    title = [*gap, ABSENT_TITLE] if gap else []
    book, version = desk.paper(
        LETTER, "", ABSENT, *title, "", "نسخة إلى:", SIGNER, slot=None if title else 1
    )
    assert desk.sign(book, version)[2] == SIGNER
    assert version.signed_pdf_path is not None
    signed = DocxFile(str(desk.root / version.signed_pdf_path)).paragraphs
    assert [i for i, p in enumerate(signed) if "w:drawing" in p._p.xml] == [1]


def test_the_signer_as_addressee_does_not_hide_another_closing(desk: Desk) -> None:
    book, version = desk.paper(SIGNER, "", LETTER, "", ABSENT, ABSENT_TITLE)
    assert desk.sign(book, version) == [SIGNER, "", LETTER, "", SIGNER, SIGNER_TITLE]


@pytest.mark.parametrize(
    "closing",
    [
        pytest.param(["سيف محمد الظاهري", "مدير إدارة العمليات"], id="nobody-we-know"),
        pytest.param([ABSENT, ABSENT_TITLE, "", ABSENT, ABSENT_TITLE], id="two-closings"),
        pytest.param([ABSENT, "مدير فرع", "الخدمات العامة"], id="title-on-two-lines"),
    ],
)
def test_an_unclear_closing_is_refused_and_nothing_is_saved(desk: Desk, closing: list[str]) -> None:
    book, version = desk.paper(LETTER, "", *closing)
    assert desk.preview(book, version).action == "unclear"
    files = {path for path in desk.root.rglob("*") if path.is_file()}
    with pytest.raises(AppError) as refused:
        desk.sign(book, version)
    assert refused.value.code == "SIGNATURE_CLOSING_UNCLEAR"
    desk.db.refresh(book)
    assert book.approval_state == "pending" and version.signed_pdf_path is None
    assert {path for path in desk.root.rglob("*") if path.is_file()} == files


def test_a_signer_without_an_active_managers_entry_cannot_sign_over_another_name(
    desk: Desk,
) -> None:
    desk.entry.active = False
    desk.db.commit()
    book, version = desk.paper(LETTER, "", ABSENT, ABSENT_TITLE, slot=1)
    assert desk.preview(book, version).action == "unlisted"
    with pytest.raises(AppError) as refused:
        desk.sign(book, version)
    assert refused.value.code == "SIGNATURE_CLOSING_UNLISTED"


def test_the_signers_employee_name_counts_without_a_managers_entry(desk: Desk) -> None:
    desk.db.delete(desk.entry)
    desk.db.add(Employee(id="G7001", name_en="Nasser Alkaabi", name_ar=SIGNER))
    desk.user.employee_id = "G7001"
    desk.db.commit()
    book, version = desk.paper(LETTER, "", SIGNER, SIGNER_TITLE, slot=1)
    shown = desk.preview(book, version)
    assert shown.requires_confirmation
    assert desk.sign(book, version, confirmed=shown.closing_digest)[2:] == [SIGNER, SIGNER_TITLE]


def _table(desk: Desk, rows: list[list[str]], *after: str) -> None:
    """Append a table to the paper, then more lines; each cell's text may hold line breaks."""
    source = desk.root / "paper.docx"
    doc = DocxFile(str(source))
    table = doc.add_table(rows=len(rows), cols=len(rows[0]))
    for row, texts in zip(table.rows, rows, strict=True):
        for cell, text in zip(row.cells, texts, strict=True):
            first, *rest = text.split("|")
            cell.paragraphs[0].text = first
            for line in rest:
                cell.add_paragraph(line)
    for line in after:
        doc.add_paragraph(line)
    doc.save(str(source))


def _signed_table(desk: Desk, version: BookVersion) -> list[list[str]]:
    assert version.signed_pdf_path is not None
    signed = DocxFile(str(desk.root / version.signed_pdf_path))
    return [[cell.text for cell in row.cells] for row in signed.tables[0].rows]


@pytest.mark.parametrize("stacked", [True, False], ids=["one-cell", "title-in-the-row-below"])
def test_a_closing_inside_a_table_is_never_rewritten(desk: Desk, stacked: bool) -> None:
    book, version = desk.paper(LETTER)
    rows = [["", f"{ABSENT}|{ABSENT_TITLE}"]] if stacked else [["", ABSENT], ["", ABSENT_TITLE]]
    _table(desk, rows)
    assert desk.preview(book, version).action == "unclear"


@pytest.mark.parametrize("order", [(0, 1), (1, 0)])
def test_side_by_side_signatories_are_refused(desk: Desk, order: tuple[int, int]) -> None:
    people = [(SIGNER, SIGNER_TITLE), (ABSENT, ABSENT_TITLE)]
    book, version = desk.paper(LETTER)
    _table(desk, [[people[i][line] for i in order] for line in (0, 1)])
    assert desk.preview(book, version).action == "unclear"


def test_a_staff_table_is_never_the_closing(desk: Desk) -> None:
    book, version = desk.paper(LETTER)
    rows = [["الاسم", "الوظيفة"], [ABSENT, ABSENT_TITLE], ["سيف محمد الظاهري", "ضابط أمن"]]
    _table(desk, rows, "", SIGNER, SIGNER_TITLE)
    desk.sign(book, version)
    assert _signed_table(desk, version) == rows


def test_a_staff_table_naming_the_signer_does_not_hide_another_closing(desk: Desk) -> None:
    book, version = desk.paper(LETTER)
    _table(desk, [[SIGNER, SIGNER_TITLE]], "", ABSENT, ABSENT_TITLE)
    assert desk.preview(book, version).action == "replace"
    assert desk.sign(book, version)[-2:] == [SIGNER, SIGNER_TITLE]


@pytest.mark.parametrize("closing", [(SIGNER, SIGNER_TITLE), (ABSENT, ABSENT_TITLE)])
@pytest.mark.parametrize("heading", ["نسخة إلى:", "Copy to:", "CC:"])
@pytest.mark.parametrize("inside", [False, True])
def test_the_copy_list_can_name_managers_in_a_table(
    desk: Desk, closing: tuple[str, str], heading: str, inside: bool
) -> None:
    book, version = desk.paper(LETTER, "", *closing, *([] if inside else [heading]), slot=1)
    rows = ([[heading]] if inside else []) + [[ABSENT]]
    _table(desk, rows)
    assert desk.sign(book, version)[2:4] == [SIGNER, SIGNER_TITLE]
    assert _signed_table(desk, version) == rows
    assert _image_lines(desk, version) == [1]


@pytest.mark.parametrize("person", [ABSENT, "سيف محمد الظاهري"])
def test_an_explicit_signature_table_is_not_a_copy_list(desk: Desk, person: str) -> None:
    book, version = desk.paper(LETTER, "", SIGNER, SIGNER_TITLE, "نسخة إلى:", slot=1)
    _table(desk, [["الاسم", "التوقيع"], [person, ""]])
    assert desk.preview(book, version).action == "unclear"


@pytest.mark.parametrize(
    ("copy", "heading"), [("نسخة إلى:", "التوقيع:"), ("Copy to:", "Signature:")]
)
@pytest.mark.parametrize("table", [False, True])
def test_a_signature_heading_ends_the_copy_list(
    desk: Desk, copy: str, heading: str, table: bool
) -> None:
    body = [LETTER, "", SIGNER, SIGNER_TITLE, copy, "ملف الفرع", heading]
    book, version = desk.paper(*body, *([] if table else [ABSENT, ABSENT_TITLE]), slot=1)
    if table:
        _table(desk, [[ABSENT], [ABSENT_TITLE]])
    with pytest.raises(AppError) as refused:
        desk.sign(book, version)
    assert refused.value.code == "SIGNATURE_CLOSING_UNCLEAR"


@pytest.mark.parametrize("unit", ["قسم الاعتماد", "قسم الاعتمادات المالية"])
@pytest.mark.parametrize("table", [False, True])
def test_a_department_does_not_end_the_copy_list(desk: Desk, unit: str, table: bool) -> None:
    body = [LETTER, "", SIGNER, SIGNER_TITLE, "نسخة إلى:"]
    book, version = desk.paper(*body, *([] if table else [unit, ABSENT]), slot=1)
    if table:
        _table(desk, [[unit], [ABSENT]])
    assert desk.sign(book, version)[2:4] == [SIGNER, SIGNER_TITLE]


def test_a_body_signature_heading_also_governs_an_unlisted_name_in_a_table(desk: Desk) -> None:
    book, version = desk.paper(LETTER, "", SIGNER, SIGNER_TITLE, "نسخة إلى:", "التوقيع:", slot=1)
    _table(desk, [["سيف محمد الظاهري"]])
    assert desk.preview(book, version).action == "unclear"


@pytest.mark.parametrize(
    "heading", ["الاسم والتوقيع", "Name and Signature", "Authorized Signature"]
)
@pytest.mark.parametrize("person", [ABSENT, "سيف محمد الظاهري"])
@pytest.mark.parametrize("layout", ["table", "copy-table", "above-table", "body"])
def test_a_combined_signature_heading_still_identifies_a_second_signer(
    desk: Desk, heading: str, person: str, layout: str
) -> None:
    lines = [LETTER, "", SIGNER, SIGNER_TITLE]
    if layout != "table":
        lines.append("نسخة إلى:")
    if layout in {"above-table", "body"}:
        lines.append(heading)
    if layout == "body":
        lines.append(person)
    book, version = desk.paper(*lines, slot=1)
    if layout != "body":
        _table(desk, [[person]] if layout == "above-table" else [[heading], [person]])
    assert desk.preview(book, version).action == "unclear"


@pytest.mark.parametrize("label", ["المسمى الوظيفي", "Job title"])
def test_a_job_title_label_is_not_a_second_person(desk: Desk, label: str) -> None:
    title = f"{label}: {SIGNER_TITLE}"
    book, version = desk.paper(LETTER, "", SIGNER, title, slot=1)
    shown = desk.preview(book, version)
    assert shown.closing_lines == (SIGNER, title)
    assert desk.sign(book, version, confirmed=shown.closing_digest)[-1] == title


@pytest.mark.parametrize("slot", [1, None])
@pytest.mark.parametrize(
    ("heading", "notes"),
    [
        ("التوقيع:", ["التاريخ: 1/1/2027"]),
        ("الاعتماد:", ["ملاحظة: يرجى الرد", "", "التاريخ: 1/1/2027"]),
        ("Signature:", ["Date: 1/1/2027", "Ref: 1234"]),
    ],
)
def test_a_note_does_not_end_a_signature_section(
    desk: Desk, heading: str, notes: list[str], slot: int | None
) -> None:
    book, version = desk.paper(LETTER, "", SIGNER, SIGNER_TITLE, heading, *notes, slot=slot)
    _table(desk, [["سيف محمد الظاهري"]])
    assert desk.preview(book, version).action == "unclear"
    with pytest.raises(AppError) as refused:
        desk.sign(book, version)
    assert refused.value.code == "SIGNATURE_CLOSING_UNCLEAR"
    assert version.signed_pdf_path is None


@pytest.mark.parametrize("boundary", ["نسخة إلى:", "Copy to:"])
def test_a_new_copy_heading_ends_the_signature_section(desk: Desk, boundary: str) -> None:
    book, version = desk.paper(
        LETTER, "", SIGNER, SIGNER_TITLE, "التوقيع:", "التاريخ: 1/1/2027", boundary, slot=1
    )
    _table(desk, [[ABSENT]])
    assert desk.sign(book, version)[2:4] == [SIGNER, SIGNER_TITLE]
    assert _signed_table(desk, version) == [[ABSENT]]


@pytest.mark.parametrize("table", [False, True])
@pytest.mark.parametrize(
    "resumed",
    [
        "تقرير اللجنة يوضح ان جميع الموظفين في الفرع اكملوا التدريب المطلوب خلال الشهر",
        "ملاحظة: يرجى من جميع الموظفين الالتزام بمواعيد الدوام الرسمي المحددة",
    ],
)
def test_long_text_ends_a_copy_list_even_when_it_starts_like_a_note(
    desk: Desk, table: bool, resumed: str
) -> None:
    body = [LETTER, LETTER, LETTER, "", SIGNER, SIGNER_TITLE, "نسخة إلى: ملف الفرع", resumed]
    book, version = desk.paper(*body, *([] if table else [ABSENT, ABSENT_TITLE]), slot=3)
    if table:
        _table(desk, [[ABSENT]])
    assert desk.preview(book, version).action == "unclear"


@pytest.mark.parametrize("table", [False, True])
def test_an_enclosure_does_not_end_the_copy_list(desk: Desk, table: bool) -> None:
    body = [LETTER, "", SIGNER, SIGNER_TITLE, "نسخة إلى:", "المرفقات: كشف"]
    book, version = desk.paper(*body, *([] if table else [ABSENT]), slot=1)
    if table:
        _table(desk, [[ABSENT]])
    assert desk.sign(book, version)[2:4] == [SIGNER, SIGNER_TITLE]


@pytest.mark.parametrize("boundary", ["نسخة إلى:", "Copy to:"])
def test_a_copy_heading_in_a_table_supersedes_the_body_signature_heading(
    desk: Desk, boundary: str
) -> None:
    book, version = desk.paper(
        LETTER, "", SIGNER, SIGNER_TITLE, "التوقيع:", "التاريخ: 1/1/2027", slot=1
    )
    rows = [[boundary], [ABSENT]]
    _table(desk, rows)
    assert desk.sign(book, version)[2:4] == [SIGNER, SIGNER_TITLE]
    assert _signed_table(desk, version) == rows


def test_a_staff_table_after_the_signers_closing_needs_a_heading(desk: Desk) -> None:
    book, version = desk.paper(LETTER, "", SIGNER, SIGNER_TITLE)
    _table(desk, [[ABSENT, ABSENT_TITLE]])
    assert desk.preview(book, version).action == "unclear"


@pytest.mark.parametrize("line", ["صورة لجواز السفر", "نسخة لبطاقة الهوية", "• نسخة لبطاقة الهوية"])
def test_an_attachment_line_is_not_the_copy_list(desk: Desk, line: str) -> None:
    book, version = desk.paper(LETTER, line, "", ABSENT, ABSENT_TITLE)
    assert desk.sign(book, version)[-2:] == [SIGNER, SIGNER_TITLE]


@pytest.mark.parametrize(
    "label", ["نسخة/ إلى:", "نسخ إلى:", "Copy to:", "صورة إلى:", "نسخة لكل من:", "• نسخة", "نسخة /"]
)
def test_the_copy_list_is_known_by_every_usual_label(desk: Desk, label: str) -> None:
    book, version = desk.paper(LETTER, "", ABSENT, ABSENT_TITLE, "", label, SIGNER)
    assert desk.sign(book, version) == [LETTER, "", SIGNER, SIGNER_TITLE, "", label, SIGNER]


@pytest.mark.parametrize(
    ("paper", "slot"),
    [
        ([SIGNER, SIGNER_TITLE, "", LETTER, "", "سيف محمد الظاهري"], 4),
        ([LETTER, "", "سيف محمد الظاهري", "مدير إدارة العمليات", "", "المرفقات: كشف"], None),
        ([LETTER, "", "سيف محمد الظاهري", "مدير إدارة", "العمليات"], None),
    ],
    ids=["signer-addressed", "enclosures", "title-on-two-lines"],
)
def test_an_unlisted_person_closing_the_letter_is_refused(
    desk: Desk, paper: list[str], slot: int | None
) -> None:
    book, version = desk.paper(*paper, slot=slot)
    assert desk.preview(book, version).action == "unclear"


@pytest.mark.parametrize(
    "title", ["منسق العمليات", "أخصائي الموارد البشرية", "قسم العمليات", "Operations Manager"]
)
def test_an_unlisted_person_with_any_title_is_refused(desk: Desk, title: str) -> None:
    book, version = desk.paper(LETTER, "", "سيف محمد الظاهري", title, slot=1)
    assert desk.preview(book, version).action == "unclear"


@pytest.mark.parametrize("slot", [1, None], ids=["marked", "mark-lost"])
@pytest.mark.parametrize("gap", [[], [""]], ids=["together", "apart"])
def test_a_title_typed_over_the_name_is_replaced_with_it(
    desk: Desk, slot: int | None, gap: list[str]
) -> None:
    book, version = desk.paper(LETTER, "", ABSENT_TITLE, *gap, ABSENT, slot=slot)
    assert desk.sign(book, version) == [LETTER, "", SIGNER_TITLE, *gap, SIGNER]
    assert version.signed_pdf_path is not None
    signed = DocxFile(str(desk.root / version.signed_pdf_path)).paragraphs
    assert "w:drawing" in signed[1]._p.xml


@pytest.mark.parametrize("line", [f"{ABSENT} - {ABSENT_TITLE}", f"{ABSENT_TITLE}/ {ABSENT}"])
@pytest.mark.parametrize("slot", [1, None], ids=["marked", "mark-lost"])
def test_another_name_and_title_on_one_line_is_refused(
    desk: Desk, slot: int | None, line: str
) -> None:
    book, version = desk.paper(LETTER, "", line, slot=slot)
    assert desk.preview(book, version).action == "unclear"


@pytest.mark.parametrize(
    "typed",
    [
        "ناصر بن علي الكعبي",
        "ناصرعلي سالم الكعبي",
        f"{SIGNER} - مدير الفرع",
        f"مدير الفرع/ {SIGNER}",
    ],
)
def test_the_signers_name_is_known_in_every_usual_form(desk: Desk, typed: str) -> None:
    under = [] if "مدير" in typed else [SIGNER_TITLE]
    book, version = desk.paper(LETTER, "", typed, *under, slot=1)
    assert desk.preview(book, version).action == "keep"


def test_the_signers_own_entry_counts_before_it_is_linked(desk: Desk) -> None:
    desk.entry.user_id = None
    desk.db.add(Employee(id="G7002", name_en="Nasser", name_ar="ناصر علي سالم حمد الكعبي"))
    desk.user.employee_id = "G7002"
    desk.db.commit()
    book, version = desk.paper(LETTER, "", SIGNER, SIGNER_TITLE, slot=1)
    assert desk.preview(book, version).action == "keep"


def test_a_sentence_ending_with_a_name_is_never_overwritten(desk: Desk) -> None:
    paper = [LETTER, "", f"حضر الاجتماع: {ABSENT}"]
    book, version = desk.paper(*paper)
    assert desk.preview(book, version).action != "replace"


@pytest.mark.parametrize("second", [(ABSENT, ABSENT_TITLE), (SIGNER, SIGNER_TITLE)])
def test_a_second_closing_under_the_marked_one_is_refused(
    desk: Desk, second: tuple[str, str]
) -> None:
    book, version = desk.paper(LETTER, "", ABSENT, ABSENT_TITLE, "", *second, slot=1)
    assert desk.preview(book, version).action == "unclear"


@pytest.mark.parametrize("line", ["• نسخة ملف الفرع", "• مرفق كشف", "المرفقات: كشف"])
@pytest.mark.parametrize("slot", [1, None], ids=["marked", "mark-lost"])
def test_the_usual_lines_under_a_closing_do_not_stop_it(
    desk: Desk, slot: int | None, line: str
) -> None:
    book, version = desk.paper(LETTER, "", ABSENT, ABSENT_TITLE, "", line, slot=slot)
    assert desk.sign(book, version) == [LETTER, "", SIGNER, SIGNER_TITLE, "", line]


def test_an_addressee_pasted_under_the_mark_is_refused(desk: Desk) -> None:
    book, version = desk.paper("", ABSENT, ABSENT_TITLE, "", "نرفق لكم كشف المناوبات", slot=0)
    assert desk.preview(book, version).action == "unclear"


def test_bulleted_copies_in_the_letter_do_not_hide_the_closing(desk: Desk) -> None:
    body = ["يرجى تزويدنا بالآتي", "• نسخة من جواز السفر", "• نسخة الهوية", ""]
    book, version = desk.paper(*body, ABSENT, ABSENT_TITLE)
    assert desk.sign(book, version) == [*body, SIGNER, SIGNER_TITLE]


@pytest.mark.parametrize("label", ["للتواصل/", "إعداد:"])
@pytest.mark.parametrize("slot", [1, None], ids=["marked", "mark-lost"])
def test_a_contact_line_naming_the_signer_does_not_hide_another_closing(
    desk: Desk, slot: int | None, label: str
) -> None:
    book, version = desk.paper(LETTER, "", ABSENT, ABSENT_TITLE, "", f"{label} {SIGNER}", slot=slot)
    assert desk.preview(book, version).action == "unclear"


def test_a_signature_table_naming_another_manager_is_refused(desk: Desk) -> None:
    book, version = desk.paper(LETTER)
    _table(desk, [["الاسم", "التوقيع"], [f"{ABSENT}|{ABSENT_TITLE}", ""]])
    assert desk.preview(book, version).action == "unclear"


def test_a_sentence_over_a_bare_name_is_never_overwritten(desk: Desk) -> None:
    body = ["نرفق لكم كشف المناوبات لشهر ديسمبر 2026 للاطلاع.", "مدير الفرع على علم بالموضوع"]
    book, version = desk.paper(*body, "", ABSENT, slot=2)
    shown = desk.preview(book, version)
    assert shown.closing_lines == (body[-1], "", ABSENT)
    assert desk.sign(book, version, confirmed=shown.closing_digest) == [*body, "", SIGNER]


def test_a_bare_name_outside_the_slot_is_refused(desk: Desk) -> None:
    book, version = desk.paper(LETTER, "", ABSENT)
    assert desk.preview(book, version).action == "unclear"


@pytest.mark.parametrize(
    ("paper", "slot"),
    [
        (["", SIGNER, SIGNER_TITLE, "", LETTER, "", ABSENT, ABSENT_TITLE], 0),
        (["", f"السيد/ {SIGNER}", "", LETTER, "", ABSENT, ABSENT_TITLE], 0),
        ([LETTER, "", "وتفضلوا بقبول فائق الاحترام", "", "سيف محمد الظاهري"], 1),
        ([LETTER, "", ABSENT, ABSENT_TITLE, "", f"{SIGNER} - هاتف 0501234567"], None),
        ([LETTER, "", ABSENT, ABSENT_TITLE, "", "للتواصل:", SIGNER], None),
        ([LETTER, "", ABSENT, "منسق العمليات", f"للتواصل/ {SIGNER}"], None),
        ([LETTER, "", f"{ABSENT}    التاريخ: 1/1/2027", ABSENT_TITLE], None),
        ([LETTER, "", "سيف محمد الظاهري"], None),
        ([LETTER, "يرجى تسهيل مهمة السيد:", ABSENT, ABSENT_TITLE], None),
        ([LETTER, "يرجى تسهيل مهمة السيد:", ABSENT], 1),
        ([LETTER, "نسخة إلى الموارد البشرية", "", "سيف محمد الظاهري", "منسق العمليات"], None),
        ([LETTER, "", "د. سيف محمد الظاهري"], 1),
        ([LETTER, "", "Mr. Saif Al Dhaheri", "Operations Manager"], 1),
        ([LETTER, "", "سيف محمد الظاهري، مدير إدارة العمليات"], 1),
        ([LETTER, "", "العقيد الركن المهندس سيف محمد سعيد علي الظاهري", "مدير الإدارة"], 1),
        ([LETTER, "", ABSENT_TITLE], 1),
        ([LETTER, "", "سيف محمد الظاهري 12345"], 1),
        ([LETTER, "", "سيف محمد الظاهري", "منسق العمليات", "", f"للتواصل/ {SIGNER}"], 1),
        ([LETTER, "", "سيف محمد الظاهري", "منسق العمليات", "", f"للتواصل/ {SIGNER}"], None),
        ([LETTER, "", f"{ABSENT}    التاريخ: 1/1/2027", ABSENT_TITLE, f"للتواصل/ {SIGNER}"], 1),
        ([LETTER, "", f"{ABSENT} بالإنابة", ABSENT_TITLE, f"للتواصل/ {SIGNER}"], 1),
        (["", ABSENT, ABSENT_TITLE, "", "يرجى موافاتنا بالرد خلال أسبوع من تاريخه"], 0),
        ([LETTER, "", ABSENT, f"{ABSENT_TITLE} - هاتف 2233"], 1),
        ([LETTER, "يرجى تسهيل مهمة السيد", ABSENT, ABSENT_TITLE], None),
    ],
)
def test_a_closing_that_is_not_proven_is_refused(
    desk: Desk, paper: list[str], slot: int | None
) -> None:
    book, version = desk.paper(*paper, slot=slot)
    assert desk.preview(book, version).action == "unclear"


MEMO = "نسخة إلى: الموارد البشرية"


@pytest.mark.parametrize("to", [[f"إلى: {SIGNER}"], [SIGNER, SIGNER_TITLE], [f"السيد/ {SIGNER}"]])
def test_a_copy_line_in_a_memo_heading_does_not_hide_the_closing(desk: Desk, to: list[str]) -> None:
    head = [*to, MEMO, LETTER, ""]
    slot = len(head) - 1
    book, version = desk.paper(*head, ABSENT, ABSENT_TITLE, slot=slot)
    assert desk.sign(book, version) == [*head, SIGNER, SIGNER_TITLE]


def test_a_copy_line_in_a_memo_heading_does_not_hide_a_stranger(desk: Desk) -> None:
    paper = [f"إلى: {SIGNER}", MEMO, LETTER, "", "سيف محمد الظاهري", "مدير إدارة العمليات"]
    book, version = desk.paper(*paper, slot=3)
    assert desk.preview(book, version).action == "unclear"


@pytest.mark.parametrize("to", [[f"إلى: {ABSENT}"], [ABSENT, ABSENT_TITLE]])
@pytest.mark.parametrize("marked", [True, False], ids=["marked", "mark-lost"])
def test_the_addressee_of_a_memo_with_copies_is_left_alone(
    desk: Desk, marked: bool, to: list[str]
) -> None:
    paper = [*to, MEMO, LETTER, "", SIGNER, SIGNER_TITLE]
    book, version = desk.paper(*paper, slot=len(paper) - 3 if marked else None)
    assert desk.sign(book, version) == paper


def test_a_manager_in_the_copy_list_is_never_replaced(desk: Desk) -> None:
    copies = ["نسخة إلى:", "إدارة الموارد البشرية، قسم الشؤون", ABSENT, ABSENT_TITLE]
    paper = [LETTER, "", SIGNER, SIGNER_TITLE, "", *copies]
    book, version = desk.paper(*paper, slot=1)
    assert desk.sign(book, version) == paper


@pytest.mark.parametrize("name", [f"{ABSENT}|{ABSENT_TITLE}", "سيف محمد الظاهري"])
def test_a_contact_line_does_not_hide_a_table_somebody_signs_in(desk: Desk, name: str) -> None:
    book, version = desk.paper(LETTER)
    _table(desk, [["الاسم", "التوقيع"], [name, ""]], f"للتواصل/ {SIGNER}")
    assert desk.preview(book, version).action == "unclear"


@pytest.mark.parametrize(
    "paper",
    [
        [LETTER, ""],
        [LETTER, "", "للتفضل بالعلم وإجراءاتكم"],
        [LETTER, "", "Best regards"],
        [ABSENT, ABSENT_TITLE, "", LETTER, ""],
        ["", ABSENT, ABSENT_TITLE, "", "مرفق لكم كشف المناوبات للتفضل"],
        [LETTER, "", "سيف محمد الظاهري، مدير إدارة العمليات"],
        [LETTER, "", "د. سيف محمد الظاهري", "", f"للتواصل/ {SIGNER}"],
    ],
)
@pytest.mark.parametrize("slot", [1, None], ids=["marked", "mark-lost"])
def test_a_paper_that_does_not_end_with_the_signers_name_is_refused(
    desk: Desk, slot: int | None, paper: list[str]
) -> None:
    book, version = desk.paper(*paper, slot=slot)
    assert desk.preview(book, version).action == "unclear"


@pytest.mark.parametrize(
    "rows",
    [
        [["الوظيفة", "الاسم"], [ABSENT_TITLE, ABSENT]],
        [["الأسماء"], ["راشد سعيد الشامسي"], [ABSENT]],
        [["الاسم"], [f"{ABSENT}|{ABSENT_TITLE}"]],
        [["اسم الموظف", ABSENT], ["الوظيفة", ABSENT_TITLE]],
        [["م", "الاسم"], ["1", SIGNER], ["2", ABSENT]],
    ],
)
@pytest.mark.parametrize("closed", [True, False], ids=["closed-by-the-signer", "not-closed"])
def test_a_table_neither_closes_the_paper_nor_changes(
    desk: Desk, closed: bool, rows: list[list[str]]
) -> None:
    book, version = desk.paper(LETTER, "", slot=1)
    if not closed:
        _table(desk, rows)
        assert desk.preview(book, version).action == "unclear"
        return
    source = desk.root / "paper.docx"
    doc = DocxFile(str(source))
    doc.add_paragraph(SIGNER)
    doc.add_paragraph(SIGNER_TITLE)
    doc.save(str(source))
    _table(desk, rows)
    desk.sign(book, version)
    assert _signed_table(desk, version) == [[c.replace("|", "\n") for c in r] for r in rows]


@pytest.mark.parametrize("slot", [1, None], ids=["marked", "mark-lost"])
def test_a_manager_named_beside_the_copy_label_does_not_stop_the_signer(
    desk: Desk, slot: int | None
) -> None:
    paper = [LETTER, "", SIGNER, SIGNER_TITLE, "", f"نسخة إلى: {ABSENT}"]
    book, version = desk.paper(*paper, slot=slot)
    assert desk.sign(book, version) == paper


@pytest.mark.parametrize(
    "under",
    [
        ["المرفقات:", "1- كشف المناوبات", "2- صورة من جواز السفر"],
        ["ملاحظة: يرجى الرد خلال أسبوع من تاريخه"],
        ["هاتف 022233445، فاكس 022233446، بريد المكتب الإداري للفرع"],
        ["يرفق الكشف مع الأصل.", "", "نسخة إلى: ملف الفرع"],
        [f"نسخة إلى: {ABSENT}"],
    ],
)
def test_lines_under_the_signers_own_block_do_not_stop_him(desk: Desk, under: list[str]) -> None:
    paper = [LETTER, "", SIGNER, SIGNER_TITLE, "", *under]
    book, version = desk.paper(*paper, slot=1)
    assert desk.sign(book, version) == paper


@pytest.mark.parametrize(
    "closing",
    [[ABSENT, ABSENT_TITLE], [ABSENT], ["سيف محمد الظاهري", "مدير الإدارة"], ["سيف محمد الظاهري"]],
)
def test_the_signer_in_the_slot_is_the_addressee_when_somebody_else_closes(
    desk: Desk, closing: list[str]
) -> None:
    book, version = desk.paper("", SIGNER, SIGNER_TITLE, "", LETTER, "", *closing, slot=0)
    assert desk.preview(book, version).action == "unclear"


@pytest.mark.parametrize("slot", [1, None], ids=["marked", "mark-lost"])
def test_a_second_name_under_the_signer_is_refused(desk: Desk, slot: int | None) -> None:
    paper = [LETTER, "", SIGNER, SIGNER_TITLE, "", "سيف محمد الظاهري"]
    book, version = desk.paper(*paper, slot=slot)
    assert desk.preview(book, version).action == "unclear"


def test_the_signers_title_may_run_on_to_a_second_line(desk: Desk) -> None:
    desk.entry.title = "مدير مشروع مركز الإصلاح والتأهيل الوثبة 2"
    desk.db.commit()
    paper = [LETTER, "", SIGNER, "مدير مشروع مركز", "الإصلاح والتأهيل الوثبة 2"]
    book, version = desk.paper(*paper)
    assert desk.sign(book, version) == paper


def test_the_signer_over_the_letter_does_not_close_it(desk: Desk) -> None:
    book, version = desk.paper("", SIGNER, SIGNER_TITLE, "", LETTER, "", slot=0)
    assert desk.preview(book, version).action == "unclear"


@pytest.mark.parametrize("line", ["واقبلوا تحياتنا.", "وتفضلوا بقبول فائق الاحترام", "شاكرين لكم"])
@pytest.mark.parametrize("closing", [[SIGNER, SIGNER_TITLE], [ABSENT, ABSENT_TITLE]])
def test_a_staff_list_and_a_courtesy_line_over_the_closing_do_not_stop_it(
    desk: Desk, line: str, closing: list[str]
) -> None:
    book, version = desk.paper(LETTER)
    rows = [["الرقم الوظيفي", "المسمى الوظيفي", "الاسم"], ["12", "مشرف أمن", "راشد سعيد الشامسي"]]
    rows += [["13", "مدير المناوبة", ABSENT]]
    _table(desk, rows, line, "", *closing)
    assert desk.preview(book, version).action in {"keep", "replace"}
    assert desk.sign(book, version)[-2:] == [SIGNER, SIGNER_TITLE]
    assert _signed_table(desk, version) == rows


@pytest.mark.parametrize("slot", [1, None], ids=["marked", "mark-lost"])
def test_a_name_right_under_the_signers_is_not_his_title(desk: Desk, slot: int | None) -> None:
    book, version = desk.paper(LETTER, "", SIGNER, "سيف محمد الظاهري", slot=slot)
    assert desk.preview(book, version).action == "unclear"


@pytest.mark.parametrize(("name", "title"), [(SIGNER, SIGNER_TITLE), (ABSENT, ABSENT_TITLE)])
def test_a_table_between_the_name_and_its_title_is_refused(
    desk: Desk, name: str, title: str
) -> None:
    book, version = desk.paper(LETTER, "", name, slot=1)
    _table(desk, [["سيف محمد الظاهري|مدير إدارة العمليات"]], title)
    assert desk.preview(book, version).action == "unclear"
    book.ref_number = "1/15/2"
    book, version = desk.paper(LETTER, "", name, slot=1)
    _table(desk, [["خالد حسن المنصوري"]], title)
    assert desk.preview(book, version).action == "unclear"


@pytest.mark.parametrize(
    "line",
    [
        f"سيف محمد الظاهري - {SIGNER}",
        f"سيف محمد الظاهري / {SIGNER}",
        f"سيف محمد الظاهري: {SIGNER}",
        f"سيف محمد الظاهري\n{SIGNER}",
        f"د. سيف محمد الظاهري - {SIGNER}",
        f"{SIGNER}- سيف محمد الظاهري",
        f"{SIGNER} ({ABSENT})",
    ],
)
@pytest.mark.parametrize("slot", [1, None], ids=["marked", "mark-lost"])
def test_nobody_shares_the_signers_line(desk: Desk, slot: int | None, line: str) -> None:
    book, version = desk.paper(LETTER, "", line, SIGNER_TITLE, slot=slot)
    assert desk.preview(book, version).action == "unclear"


@pytest.mark.parametrize(
    "over",
    [
        ["سيف محمد الظاهري - مدير إدارة العمليات"],
        ["سيف محمد الظاهري\nمدير إدارة العمليات"],
        ["مدير إدارة العمليات/ سيف محمد الظاهري"],
        ["سيف محمد الظاهري، مدير إدارة العمليات"],
        ["مدير إدارة العمليات", "سيف محمد الظاهري"],
        [f"{ABSENT} 12345"],
    ],
)
@pytest.mark.parametrize("closing", [[SIGNER, SIGNER_TITLE], [ABSENT, ABSENT_TITLE]])
def test_a_closing_just_over_the_slot_is_refused(
    desk: Desk, over: list[str], closing: list[str]
) -> None:
    book, version = desk.paper(LETTER, "", *over, "", *closing, slot=2 + len(over))
    assert desk.preview(book, version).action == "unclear"


@pytest.mark.parametrize(
    "rows",
    [
        [["الاسم", "الوظيفة"], [ABSENT, "حارس"]],
        [["سيف محمد الظاهري - مدير إدارة العمليات"]],
        [["سيف محمد الظاهري", "مدير إدارة العمليات"]],
        [["المادة", "العدد"], ["كراسي مكتبية", "4"]],
    ],
)
@pytest.mark.parametrize("closing", [[SIGNER, SIGNER_TITLE], [ABSENT, ABSENT_TITLE]])
def test_any_table_inside_the_block_is_refused(
    desk: Desk, closing: list[str], rows: list[list[str]]
) -> None:
    book, version = desk.paper(LETTER, "", closing[0], slot=1)
    _table(desk, rows, closing[1])
    assert desk.preview(book, version).action == "unclear"


def test_a_materials_table_over_the_closing_does_not_stop_it(desk: Desk) -> None:
    book, version = desk.paper(LETTER)
    rows = [["المادة", "العدد"], ["كراسي مكتبية - لون أسود (مع مساند)", "4 قطع"]]
    _table(desk, rows, "", SIGNER, SIGNER_TITLE)
    assert desk.preview(book, version).action == "keep"


OTHER_NAME = "سيف محمد الظاهري"
LONG = "العقيد الركن المهندس سيف محمد سعيد علي الظاهري"


@pytest.mark.parametrize(
    ("paper", "slot"),
    [
        ([LETTER, "", LONG, "", SIGNER, SIGNER_TITLE], 1),
        ([LETTER, "", LONG, "", ABSENT, ABSENT_TITLE], None),
        ([LETTER, "", LONG, "", SIGNER, SIGNER_TITLE], 3),
        ([LETTER, "", SIGNER, SIGNER_TITLE, "", LONG], 1),
        ([LETTER, "", f"د. {OTHER_NAME}", "", SIGNER, SIGNER_TITLE], 3),
        ([LETTER, "", f"{SIGNER} - {SIGNER_TITLE}", "مدير إدارة العمليات"], 1),
        ([LETTER, "", SIGNER, f"{SIGNER_TITLE}\t{OTHER_NAME}"], 1),
        ([LETTER, "", SIGNER, f"{SIGNER_TITLE} {OTHER_NAME}"], None),
    ],
)
def test_a_decorated_or_joined_person_is_still_seen(
    desk: Desk, paper: list[str], slot: int | None
) -> None:
    book, version = desk.paper(*paper, slot=slot)
    assert desk.preview(book, version).action == "unclear"


def test_a_table_between_a_title_and_the_name_under_it_is_refused(desk: Desk) -> None:
    book, version = desk.paper(LETTER, "", SIGNER_TITLE, slot=1)
    _table(desk, [["المادة", "العدد"], ["كراسي مكتبية", "4"]], SIGNER)
    assert desk.preview(book, version).action == "unclear"


def _image_lines(desk: Desk, version: BookVersion) -> list[int]:
    assert version.signed_pdf_path is not None
    paragraphs = DocxFile(str(desk.root / version.signed_pdf_path)).paragraphs
    return [i for i, x in enumerate(paragraphs) if "w:drawing" in x._p.xml]


@pytest.mark.parametrize(
    ("paper", "slot", "image"),
    [
        # His full name in the copy list matches better than the short one he signs under.
        ([LETTER, "", "ناصر علي الكعبي", SIGNER_TITLE, "نسخة إلى:", SIGNER], None, 1),
        ([SIGNER, "", LETTER, "", "ناصر علي الكعبي", SIGNER_TITLE], None, 3),
        # The mark stayed over the letter while the author typed under it.
        (["", LETTER, "", SIGNER, SIGNER_TITLE], 0, 2),
        # The template's own slot keeps its place, with the gap the author left.
        ([LETTER, "", "", SIGNER, SIGNER_TITLE], 1, 1),
        *[([LETTER, *([""] * gap), SIGNER, SIGNER_TITLE], 1, 1) for gap in range(4, 13)],
        ([LETTER, "", "", "", "", SIGNER, SIGNER_TITLE], None, 4),
        # A mark that holds the letter's last line is not a slot.
        ([LETTER, "", SIGNER, SIGNER_TITLE], 0, 1),
    ],
)
def test_the_signature_goes_over_the_proven_closing(
    desk: Desk, paper: list[str], slot: int | None, image: int
) -> None:
    book, version = desk.paper(*paper, slot=slot)
    assert desk.sign(book, version) == paper
    assert _image_lines(desk, version) == [image]


def test_a_table_right_over_the_closing_does_not_move_the_signature(desk: Desk) -> None:
    book, version = desk.paper(LETTER)
    _table(desk, [["المادة", "العدد"], ["كراسي مكتبية", "4"]], "ناصر الكعبي", SIGNER_TITLE)
    source = desk.root / "paper.docx"
    doc = DocxFile(str(source))
    doc.add_paragraph("نسخة إلى:")
    doc.add_paragraph(SIGNER)
    doc.save(str(source))
    desk.sign(book, version)
    assert _image_lines(desk, version) == [1]


def test_only_the_mark_over_the_closing_survives(desk: Desk) -> None:
    book, version = desk.paper(LETTER, "", SIGNER, SIGNER_TITLE, slot=0)
    source = desk.root / "paper.docx"
    doc = DocxFile(str(source))
    wrap_paragraph_in_bookmark(doc.paragraphs[1], "GSSG_ManagerSignature", bookmark_id=9002)
    doc.save(str(source))
    desk.sign(book, version)
    assert _image_lines(desk, version) == [1]


@pytest.mark.parametrize(
    "paper",
    [
        [f"{ABSENT_TITLE} 2233", ABSENT],
        [ABSENT, f"{ABSENT_TITLE} سيف"],
        [ABSENT, f"{ABSENT_TITLE} أبوظبي"],
        [ABSENT, f"{ABSENT_TITLE} فرع الخدمات"],
        [f"التوقيع/ {ABSENT}", ABSENT_TITLE],
    ],
)
def test_nothing_but_the_other_managers_name_and_title_is_replaced(
    desk: Desk, paper: list[str]
) -> None:
    book, version = desk.paper(LETTER, "", *paper, slot=1)
    assert desk.preview(book, version).action == "unclear"


def test_a_name_under_the_signers_title_is_not_a_second_title_line(desk: Desk) -> None:
    title = "مدير مشروع مركز الإصلاح والتأهيل الوثبة 2"
    desk.absent.title = title
    desk.db.commit()
    book, version = desk.paper(LETTER, "", SIGNER, title, "", "Saif Al Dhaheri", slot=1)
    assert desk.preview(book, version).action == "unclear"


def test_nobody_shares_a_later_line_with_the_signer(desk: Desk) -> None:
    line = f"{SIGNER} - سيف محمد الظاهري"
    book, version = desk.paper(LETTER, "", SIGNER, SIGNER_TITLE, "", line, slot=1)
    assert desk.preview(book, version).action == "unclear"


@pytest.mark.parametrize(
    "title",
    [
        "مدير إدارة العمليات سيف محمد الظاهري",
        "منسق فريق الاستجابة سعيد أحمد العامري",
        "رئيس قسم المشتريات",
        "  مدير\tإدارة  العمليات  ",
        "Operations Manager",
        "مدير فرع شؤون سيف",
    ],
)
@pytest.mark.parametrize("slot", [1, None])
def test_unknown_title_requires_review_of_the_exact_lines(
    desk: Desk, title: str, slot: int | None
) -> None:
    paper = [LETTER, "", SIGNER, "", title, "نسخة إلى: ملف الفرع"]
    book, version = desk.paper(*paper, slot=slot)
    with pytest.raises(AppError) as refused:
        book_service.sign_book(desk.db, book.id, user_id=desk.user.id, version_id=version.id)
    assert refused.value.code == "SIGNATURE_CLOSING_CONFIRMATION"
    assert version.signed_pdf_path is None and book.approval_state == "pending"
    shown = desk.preview(book, version)
    assert shown.action == "keep" and shown.requires_confirmation
    assert shown.closing_lines == (SIGNER, "", title)
    assert shown.closing_digest
    assert desk.sign(book, version, confirmed=shown.closing_digest) == paper
    assert _image_lines(desk, version) == [1]


@pytest.mark.parametrize(
    "title",
    [SIGNER_TITLE, "مديرفرع شؤونالنزلاء", "مدير فرع شئون النزلاء", SIGNER_TITLE + " (بالإنابة)"],
)
def test_stored_title_needs_no_confirmation(desk: Desk, title: str) -> None:
    book, version = desk.paper(LETTER, "", SIGNER, title, slot=1)
    assert not desk.preview(book, version).requires_confirmation
    assert desk.sign(book, version)[-1] == title


@pytest.mark.parametrize(
    "title",
    [
        DEFAULT_MANAGER_TITLE,
        "مدير مشروع مركز الإصلاح والتأهيل",
        "مشروع مركز الإصلاح والتأهيل الوثبة 2",
        "فرع شؤون النزلاء",
        "مدير شؤون النزلاء",
        "مدير فرع شئون",
    ],
)
def test_the_default_or_shortened_title_needs_no_confirmation(desk: Desk, title: str) -> None:
    paper = [LETTER, "", SIGNER, title]
    book, version = desk.paper(*paper, slot=1)
    shown = desk.preview(book, version)
    assert shown.action == "keep" and not shown.requires_confirmation
    assert desk.sign(book, version) == paper
    assert _image_lines(desk, version) == [1]


def test_a_stored_title_can_omit_both_the_unit_and_location(desk: Desk) -> None:
    desk.entry.title = "مدير فرع شؤون النزلاء - الوثبة 2"
    desk.db.commit()
    paper = [LETTER, "", SIGNER, "مدير شؤون النزلاء"]
    book, version = desk.paper(*paper)
    assert not desk.preview(book, version).requires_confirmation
    assert desk.sign(book, version) == paper


@pytest.mark.parametrize(
    "title",
    [
        DEFAULT_MANAGER_TITLE.replace("مشروع", "سيف"),
        DEFAULT_MANAGER_TITLE.replace("مشروع مركز", "مركز مشروع"),
        "مدير مشروع شؤون النزلاء",
        "مدير مشروع",
        "مدير شؤون النزلاء سيف",
        "مدير سيف النزلاء",
        "مدير النزلاء شؤون",
        "مدير شؤون الخدمات",
        "مدير النزلاء",
        "مدير شؤون شؤون النزلاء",
    ],
)
def test_shortening_cannot_add_or_reorder_words_or_mix_titles(desk: Desk, title: str) -> None:
    book, version = desk.paper(LETTER, "", SIGNER, title, slot=1)
    shown = desk.preview(book, version)
    assert shown.closing_lines == (SIGNER, title)
    with pytest.raises(AppError) as refused:
        desk.sign(book, version)
    assert refused.value.code == "SIGNATURE_CLOSING_CONFIRMATION"


@pytest.mark.parametrize(
    ("manager", "title"),
    [
        (SIGNER, f"{DEFAULT_MANAGER_TITLE} سيف"),
        (SIGNER, "مشروع مركز الإصلاح"),
        (ABSENT, "مدير مشروع مركز"),
    ],
)
def test_a_shortened_title_cannot_prove_a_closing_or_allow_a_rewrite(
    desk: Desk, manager: str, title: str
) -> None:
    book, version = desk.paper(LETTER, "", manager, title, slot=1)
    assert desk.preview(book, version).action == "unclear"
    with pytest.raises(AppError) as refused:
        desk.sign(book, version)
    assert refused.value.code == "SIGNATURE_CLOSING_UNCLEAR"
    assert version.signed_pdf_path is None and book.approval_state == "pending"


UNFAMILIAR = "مدير إدارة العمليات سيف محمد الظاهري"


@pytest.mark.parametrize(
    ("above", "below", "row"),
    [
        ([UNFAMILIAR, "وتفضلوا بقبول فائق الاحترام", ""], [SIGNER_TITLE], []),
        (["Operations Manager - Saif", "Best regards", ""], [SIGNER_TITLE], []),
        ([], [SIGNER_TITLE], ["التوقيع", UNFAMILIAR]),
        ([], [SIGNER_TITLE], [UNFAMILIAR, ""]),
        ([UNFAMILIAR, "مدير قسم المشتريات"], [], []),
        ([], ["مدير إدارة العمليات", "سيف"], []),
        ([], ["مدير إدارة", "العمليات"], []),
        ([], [SIGNER_TITLE, "", f"{SIGNER} - {UNFAMILIAR}"], []),
        ([], [SIGNER_TITLE, "", f"{SIGNER} / {UNFAMILIAR}"], []),
        ([], [SIGNER_TITLE, "", "سيف محمد سعيد الظاهري."], []),
        ([], ["مدير إدارة العمليات", "", "سيف محمد سعيد الظاهري."], []),
    ],
)
def test_review_includes_unfamiliar_lines_around_the_slot(
    desk: Desk, above: list[str], below: list[str], row: list[str]
) -> None:
    book, version = desk.paper(LETTER, "", *above, SIGNER, *below, slot=None if above else 1)
    if row:
        _table(desk, [row])
    shown = desk.preview(book, version)
    assert shown.closing_lines == (*above, SIGNER, *below, *(cell for cell in row if cell))
    with pytest.raises(AppError) as refused:
        desk.sign(book, version)
    assert refused.value.code == "SIGNATURE_CLOSING_CONFIRMATION"
    assert desk.sign(book, version, confirmed=shown.closing_digest) == [
        LETTER,
        "",
        *above,
        SIGNER,
        *below,
    ]


def test_review_includes_an_unfamiliar_inline_title(desk: Desk) -> None:
    line = f"{SIGNER} - المكلف بإدارة العمليات والشؤون الإدارية العقيد سيف محمد الظاهري"
    book, version = desk.paper(LETTER, "", line, slot=1)
    shown = desk.preview(book, version)
    assert shown.closing_lines == (line,)
    with pytest.raises(AppError) as refused:
        desk.sign(book, version)
    assert refused.value.code == "SIGNATURE_CLOSING_CONFIRMATION"


@pytest.mark.parametrize("title", ["مدير شؤون النزلاء", DEFAULT_MANAGER_TITLE])
def test_one_inline_title_can_be_shortened_or_default(desk: Desk, title: str) -> None:
    line = f"{SIGNER}\n{title}"
    book, version = desk.paper(LETTER, "", line, slot=1)
    assert not desk.preview(book, version).requires_confirmation
    assert desk.sign(book, version)[-1] == line


@pytest.mark.parametrize("separator", [" - ", "\n"], ids=["dash", "line-break"])
@pytest.mark.parametrize(
    ("stored", "first", "second"),
    [
        (ABSENT_TITLE, "مدير شؤون النزلاء", "فرع الخدمات العامة"),
        ("مدير فرع الخدمات رئيس قسم العمليات", "رئيس قسم العمليات", "مدير فرع الخدمات"),
    ],
    ids=["mixed", "reversed"],
)
def test_inline_title_fragments_must_match_one_title_in_order(
    desk: Desk, separator: str, stored: str, first: str, second: str
) -> None:
    desk.absent.title = stored
    desk.db.commit()
    line = separator.join((SIGNER, first, second))
    book, version = desk.paper(LETTER, "", line, slot=1)
    shown = desk.preview(book, version)
    assert shown.closing_lines == (line,)
    with pytest.raises(AppError) as refused:
        desk.sign(book, version)
    assert refused.value.code == "SIGNATURE_CLOSING_CONFIRMATION"


def test_an_unknown_title_above_the_mark_is_part_of_the_review(desk: Desk) -> None:
    book, version = desk.paper(LETTER, UNFAMILIAR, "", SIGNER, SIGNER_TITLE, slot=2)
    shown = desk.preview(book, version)
    assert shown.closing_lines == (UNFAMILIAR, "", SIGNER, SIGNER_TITLE)
    assert desk.sign(book, version, confirmed=shown.closing_digest)[-1] == SIGNER_TITLE


@pytest.mark.parametrize("title", [DEFAULT_MANAGER_TITLE, "مدير شؤون النزلاء"])
@pytest.mark.parametrize("in_table", [False, True], ids=["above-mark", "table"])
@pytest.mark.parametrize("label", ["سيف", "التوقيع"])
def test_a_title_outside_the_signers_block_still_needs_review(
    desk: Desk, title: str, in_table: bool, label: str
) -> None:
    if in_table:
        book, version = desk.paper(LETTER, "", SIGNER, SIGNER_TITLE, slot=1)
        _table(desk, [[label, title]])
    else:
        book, version = desk.paper(LETTER, label, title, "", SIGNER, SIGNER_TITLE, slot=3)
    shown = desk.preview(book, version)
    assert shown.action == "keep" and title in shown.closing_lines
    with pytest.raises(AppError) as refused:
        desk.sign(book, version)
    assert refused.value.code == "SIGNATURE_CLOSING_CONFIRMATION"


def test_a_change_beyond_the_first_title_line_invalidates_the_review(desk: Desk) -> None:
    book, version = desk.paper(LETTER, "", SIGNER, "مدير إدارة", "سيف", slot=1)
    digest = desk.preview(book, version).closing_digest
    assert digest
    path = desk.root / "paper.docx"
    doc = DocxFile(str(path))
    doc.paragraphs[-1].text = "راشد"
    doc.save(str(path))
    with pytest.raises(AppError) as refused:
        desk.sign(book, version, confirmed=digest)
    assert refused.value.code == "SIGNATURE_CLOSING_CONFIRMATION"


@pytest.mark.parametrize("typed", ["منير فرع الخدمات العامة", "مدير فرع الخدمات العامر"])
def test_a_personal_name_is_not_a_one_letter_title_correction(desk: Desk, typed: str) -> None:
    book, version = desk.paper(LETTER, "", ABSENT, typed, slot=1)
    assert desk.preview(book, version).action == "unclear"
    with pytest.raises(AppError) as refused:
        desk.sign(book, version)
    assert refused.value.code == "SIGNATURE_CLOSING_UNCLEAR"


@pytest.mark.parametrize(
    "line",
    [
        "سيف فرع الخدمات العامة",
        "سيف محمد مركز الإصلاح والتأهيل الوثبة 2",
        "منير فرع الخدمات العامة",
    ],
)
@pytest.mark.parametrize("closing", [(SIGNER, SIGNER_TITLE), (ABSENT, ABSENT_TITLE)])
@pytest.mark.parametrize("in_table", [False, True], ids=["above", "signature-table"])
def test_a_person_with_a_unit_is_not_an_older_title(
    desk: Desk, line: str, closing: tuple[str, str], in_table: bool
) -> None:
    if in_table:
        book, version = desk.paper(LETTER, "", *closing, slot=1)
        _table(desk, [["الاسم", "التوقيع"], [line, ""]])
    else:
        book, version = desk.paper(LETTER, "", line, "", *closing)
    assert desk.preview(book, version).action == "unclear"
    with pytest.raises(AppError) as refused:
        desk.sign(book, version)
    assert refused.value.code == "SIGNATURE_CLOSING_UNCLEAR"


@pytest.mark.parametrize("place", ["السلام", "الرحب"])
@pytest.mark.parametrize("manager", [SIGNER, ABSENT])
def test_a_family_name_is_not_a_spelling_variant_of_a_title(
    desk: Desk, place: str, manager: str
) -> None:
    desk.absent.title = f"مدير إدارة {place}ة"
    desk.db.commit()
    book, version = desk.paper(LETTER, "", manager, f"مدير إدارة {place}ي", slot=1)
    shown = desk.preview(book, version)
    if manager == ABSENT:
        assert shown.action == "unclear"
    else:
        assert shown.action == "keep" and shown.requires_confirmation


@pytest.mark.parametrize(
    ("manager", "title"),
    [
        (SIGNER, "مدير فرع شؤون السجناء"),
        (SIGNER, "مدير مشروع مركز الإصلاح والتأهيل العين 2"),
        (ABSENT, DEFAULT_MANAGER_TITLE),
        (ABSENT, "مدير فرع الخدمات"),
        (ABSENT, "مدير مشروع مركز الإصلاح والتأهيل الوثبة"),
        (ABSENT, "مدير الإصلاح والتأهيل الوثبة 2"),
        (ABSENT, "مدير فروع الخذمات العامة"),
    ],
)
def test_an_older_title_can_still_be_confirmed(desk: Desk, manager: str, title: str) -> None:
    book, version = desk.paper(LETTER, "", manager, title, slot=1)
    shown = desk.preview(book, version)
    assert shown.closing_lines == (manager, title)
    with pytest.raises(AppError) as refused:
        desk.sign(book, version)
    assert refused.value.code == "SIGNATURE_CLOSING_CONFIRMATION"
    assert desk.sign(book, version, confirmed=shown.closing_digest)[2] == SIGNER


@pytest.mark.parametrize("slot", [1, None])
@pytest.mark.parametrize(
    "title",
    [
        "مدبر فرع شؤون النزلاء",
        "مدر فرع شؤون النزلاء",
        "مير فرع شؤون النزلاء",
        "دير فرع شؤون النزلاء",
        "فرع شوون النزلاء",
        "منير فرع الخدمات العامة",
    ],
)
def test_only_the_signers_own_title_can_start_with_an_unrecognized_word(
    desk: Desk, title: str, slot: int | None
) -> None:
    book, version = desk.paper(LETTER, "", SIGNER, title, slot=slot)
    shown = desk.preview(book, version)
    assert shown.action == "keep" and shown.closing_lines == (SIGNER, title)
    with pytest.raises(AppError) as refused:
        desk.sign(book, version)
    assert refused.value.code == "SIGNATURE_CLOSING_CONFIRMATION"
    assert desk.sign(book, version, confirmed=shown.closing_digest)[-1] == title


@pytest.mark.parametrize("aside", ["المرفقات: كشف بالأسماء", "التاريخ: 31/12/2026"])
def test_a_note_under_a_bare_name_is_not_an_unknown_title(desk: Desk, aside: str) -> None:
    book, version = desk.paper(LETTER, "", SIGNER, aside, slot=1)
    assert not desk.preview(book, version).requires_confirmation
    assert desk.sign(book, version)[-1] == aside


@pytest.mark.parametrize("change", ["version", "space", "name", "known", "blank"])
def test_a_confirmation_cannot_sign_different_lines_or_versions(desk: Desk, change: str) -> None:
    title = "مدير إدارة العمليات"
    book, version = desk.paper(LETTER, "", SIGNER, title, slot=1)
    digest = desk.preview(book, version).closing_digest
    assert digest
    if change == "version":
        version = BookVersion(
            book=book,
            version_no=2,
            document_id=version.document_id,
            template_id=version.template_id,
            fields={},
            status="pending",
        )
        desk.db.add(
            BookApprovalStep(
                book=book,
                version=version,
                step_order=1,
                stage_label="Signature",
                assignee_user_id=desk.user.id,
            )
        )
        desk.db.commit()
        assert desk.preview(book, version).closing_digest != digest
    else:
        path = desk.root / "paper.docx"
        doc = DocxFile(str(path))
        if change == "blank":
            doc.paragraphs[-1].insert_paragraph_before("")
        elif change == "name":
            doc.paragraphs[2].text = "ناصر علي الكعبي"
        else:
            doc.paragraphs[-1].text = SIGNER_TITLE if change == "known" else title + " "
        doc.save(str(path))
    with pytest.raises(AppError) as refused:
        desk.sign(book, version, confirmed=digest)
    assert refused.value.code == "SIGNATURE_CLOSING_CONFIRMATION"
    assert version.signed_pdf_path is None and book.approval_state == "pending"


def test_a_change_while_copying_cannot_stamp_other_lines(
    desk: Desk, monkeypatch: pytest.MonkeyPatch
) -> None:
    book, version = desk.paper(LETTER, "", SIGNER, "مدير إدارة العمليات", slot=1)
    digest = desk.preview(book, version).closing_digest
    copy = artifact_service.shutil.copy2

    def change(source: Path, target: Path) -> None:
        copy(source, target)
        doc = DocxFile(str(target))
        doc.paragraphs[-1].text += " سيف محمد الظاهري"
        doc.save(str(target))

    monkeypatch.setattr(artifact_service.shutil, "copy2", change)
    with pytest.raises(AppError) as refused:
        desk.sign(book, version, confirmed=digest)
    assert refused.value.code == "SIGNATURE_CLOSING_CONFIRMATION"
    assert version.signed_pdf_path is None and book.approval_state == "pending"


def test_a_distant_slot_is_preserved_when_replacing_a_manager(desk: Desk) -> None:
    book, version = desk.paper(LETTER, *([""] * 12), ABSENT, ABSENT_TITLE, slot=1)
    assert desk.sign(book, version)[-2:] == [SIGNER, SIGNER_TITLE]
    assert _image_lines(desk, version) == [1]


def test_a_name_in_place_of_a_missing_title_word_is_not_deleted(desk: Desk) -> None:
    title = "مدير مشروع مركز الإصلاح والتأهيل الوثبة 2"
    desk.absent.title = title
    desk.db.commit()
    typed = "مدير مشروع مركز الإصلاح والتأهيل الوثبة سيف"
    book, version = desk.paper(LETTER, "", ABSENT, typed, slot=1)
    assert desk.preview(book, version).action == "unclear"


def test_a_person_beside_the_replaced_title_is_never_deleted(desk: Desk) -> None:
    title = "مدير مشروع مركز الإصلاح والتأهيل الوثبة 2"
    desk.absent.title = title
    desk.db.commit()
    book, version = desk.paper(LETTER, "", ABSENT, f"{title} / سيف محمد الظاهري", slot=1)
    assert desk.preview(book, version).action == "unclear"


X, X_TITLE = "سيف محمد الظاهري", "مدير إدارة العمليات"
SOMEBODY_ELSE = [
    [X],
    [X, X_TITLE],
    [X, "منسق العمليات"],
    [f"{X}\n{X_TITLE}"],
    [f"د. {X}"],
    [f"د. {X}", X_TITLE],
    ["Mr. Saif Al Dhaheri", "Operations Manager"],
    [f"{X}، {X_TITLE}"],
    [f"{X}،", X_TITLE],
    ["العقيد الركن المهندس سيف محمد سعيد علي الظاهري", X_TITLE],
    [f"{X} 12345"],
    [f"{X} 12345", X_TITLE],
    [f"{X}:"],
    [f"1- {X}", X_TITLE],
    ["سيف", X_TITLE],
    [ABSENT],
    [ABSENT, ABSENT_TITLE],
    [f"{ABSENT} - {ABSENT_TITLE}"],
    [f"العقيد/ {ABSENT}"],
    [[[f"{ABSENT}|{ABSENT_TITLE}"]]],
    [[[f"{X}|{X_TITLE}"]]],
    [[["الاسم", "التوقيع"], [ABSENT, ""]]],
    [[["الاسم", "التوقيع"], [X, ""]]],
    [[["الاسم", "التوقيع"], [f"د. {X}", ""]]],
    [[["الاسم", ABSENT], ["الوظيفة", ABSENT_TITLE], ["التوقيع", ""]]],
    [[["إعداد", "اعتماد"], [X, ABSENT]]],
    [f"اعتماد: {X}"],
    [f"{X_TITLE}/ {X}"],
]
OWN_CLOSINGS = [
    pytest.param([LETTER, ""], [SIGNER, SIGNER_TITLE], 1, id="signer-marked"),
    pytest.param([LETTER, ""], [SIGNER, SIGNER_TITLE], None, id="signer-mark-lost"),
    pytest.param([LETTER, ""], [SIGNER], 1, id="signer-bare"),
    pytest.param([LETTER, ""], [ABSENT, ABSENT_TITLE], 1, id="another-marked"),
    pytest.param([LETTER, ""], [ABSENT, ABSENT_TITLE], None, id="another-mark-lost"),
]


@pytest.mark.parametrize(("over", "closing", "slot"), OWN_CLOSINGS)
@pytest.mark.parametrize("ending", SOMEBODY_ELSE, ids=range(len(SOMEBODY_ELSE)))
def test_nobody_else_may_close_the_paper_under_any_closing(
    desk: Desk, over: list[str], closing: list[str], slot: int | None, ending: list
) -> None:
    table = ending[0] if isinstance(ending[0], list) else None
    book, version = desk.paper(*over, *closing, "", *([] if table else ending), slot=slot)
    if table:
        _table(desk, table)
    assert desk.preview(book, version).action == "unclear"


@pytest.mark.parametrize("closing", [[SIGNER, SIGNER_TITLE], [ABSENT, ABSENT_TITLE]])
@pytest.mark.parametrize("copies", [[], ["نسخة إلى: ملف الفرع", ""]], ids=["letter", "copies"])
def test_a_block_over_the_letter_is_the_addressee(
    desk: Desk, closing: list[str], copies: list[str]
) -> None:
    book, version = desk.paper("", *closing, "", *copies, LETTER, slot=0)
    assert desk.preview(book, version).action == "unclear"


@pytest.mark.parametrize(
    "over",
    [[X], [f"د. {X}"], [f"{X} 12345"], [f"{X}، {X_TITLE}"], [X, X_TITLE], [ABSENT, ABSENT_TITLE]],
)
@pytest.mark.parametrize("closing", [[SIGNER, SIGNER_TITLE], [ABSENT, ABSENT_TITLE]])
@pytest.mark.parametrize("slot", [1, None], ids=["marked", "mark-lost"])
def test_somebody_else_between_the_letter_and_the_closing_is_refused(
    desk: Desk, slot: int | None, over: list[str], closing: list[str]
) -> None:
    book, version = desk.paper(LETTER, "", *over, "", *closing, slot=slot)
    assert desk.preview(book, version).action == "unclear"


@pytest.mark.parametrize("over", [[X, X_TITLE], [ABSENT, ABSENT_TITLE]])
@pytest.mark.parametrize("closing", [[SIGNER, SIGNER_TITLE], [ABSENT, ABSENT_TITLE]])
def test_a_closing_over_the_slot_and_one_in_it_are_refused(
    desk: Desk, over: list[str], closing: list[str]
) -> None:
    book, version = desk.paper(LETTER, "", *over, "", *closing, slot=4)
    assert desk.preview(book, version).action == "unclear"


@pytest.mark.parametrize(
    "pair", [f"{SIGNER} - {X}", f"{SIGNER} / {X}", f"{SIGNER} ({X})", f"{SIGNER}\n{X}"]
)
def test_two_people_on_the_signers_line_are_refused(desk: Desk, pair: str) -> None:
    book, version = desk.paper(LETTER, "", pair, SIGNER_TITLE, slot=1)
    assert desk.preview(book, version).action == "unclear"


@pytest.mark.parametrize("closing", [[SIGNER, SIGNER_TITLE], [ABSENT, ABSENT_TITLE]])
@pytest.mark.parametrize(
    "rows",
    [[[f"{ABSENT}|{ABSENT_TITLE}"]], [[f"{X}|{X_TITLE}"]], [["الاسم", "التوقيع"], [X, ""]]],
)
def test_a_signature_table_over_the_closing_is_refused(
    desk: Desk, rows: list[list[str]], closing: list[str]
) -> None:
    book, version = desk.paper(LETTER)
    _table(desk, rows, "", *closing)
    assert desk.preview(book, version).action == "unclear"


@pytest.mark.parametrize("closing", [[SIGNER, SIGNER_TITLE], [ABSENT, ABSENT_TITLE]])
def test_a_letter_that_goes_on_after_the_copies_is_read_to_its_end(
    desk: Desk, closing: list[str]
) -> None:
    paper = [
        LETTER,
        LETTER,
        "",
        *closing,
        "",
        "نسخة إلى: ملف الفرع",
        LETTER,
        "",
        ABSENT,
        ABSENT_TITLE,
    ]
    book, version = desk.paper(*paper, slot=2)
    assert desk.preview(book, version).action == "unclear"


@pytest.mark.parametrize("head", ["التوقيع والختم", "التاريخ: 1/1/2027"])
def test_a_table_people_sign_in_is_refused(desk: Desk, head: str) -> None:
    book, version = desk.paper(LETTER, "", slot=1)
    rows = [["الاسم", head], [ABSENT, ""]] if "ختم" in head else [[head, ABSENT]]
    _table(desk, rows)
    assert desk.preview(book, version).action == "unclear"


def test_an_unlisted_person_named_ali_is_still_a_person(desk: Desk) -> None:
    book, version = desk.paper(LETTER, "", "علي سيف محمد علي الظاهري", "مدير الفرع")
    assert desk.preview(book, version).action == "unclear"


@pytest.mark.parametrize("slot", [1, None], ids=["marked", "mark-lost"])
def test_a_sentence_under_the_name_is_never_overwritten(desk: Desk, slot: int | None) -> None:
    book, version = desk.paper(LETTER, "", ABSENT, "مدير الفرع على علم بالموضوع", slot=slot)
    assert desk.preview(book, version).action == "unclear"


def test_a_bare_name_under_a_bulleted_copy_is_refused(desk: Desk) -> None:
    book, version = desk.paper(LETTER, "• نسخة لبطاقة الهوية", "", ABSENT)
    assert desk.preview(book, version).action == "unclear"


def test_an_english_sentence_is_not_a_title(desk: Desk) -> None:
    body = ["We refer to your letter.", "Kindly inform the branch manager accordingly."]
    book, version = desk.paper(*body, "", "Khalid Almansoori", slot=2)
    assert desk.sign(book, version) == [*body, "", SIGNER]


@pytest.mark.parametrize("other", ["سيف محمد", "خالد المنصوري"])
@pytest.mark.parametrize("separator", ["/", ":"])
@pytest.mark.parametrize("above", [False, True])
@pytest.mark.parametrize("slot", [1, None])
def test_a_two_word_name_before_a_title_is_not_a_label(
    desk: Desk, other: str, separator: str, above: bool, slot: int | None
) -> None:
    shared = f"{other}{separator} مدير العمليات"
    closing = [SIGNER, SIGNER_TITLE]
    closing.insert(0 if above else 2, shared)
    book, version = desk.paper(LETTER, "", *closing, slot=slot)
    assert desk.preview(book, version).action == "unclear"


@pytest.mark.parametrize("separator", ["/", ":"])
@pytest.mark.parametrize("position", ["closing", "below"])
@pytest.mark.parametrize("slot", [1, None])
def test_a_two_word_name_before_the_signer_is_not_a_label(
    desk: Desk, separator: str, position: str, slot: int | None
) -> None:
    shared = f"سيف محمد {separator} {SIGNER}"
    closing = [shared, SIGNER_TITLE] if position == "closing" else [SIGNER, SIGNER_TITLE, shared]
    book, version = desk.paper(LETTER, "", *closing, slot=slot)
    assert desk.preview(book, version).action == "unclear"
    with pytest.raises(AppError) as refused:
        desk.sign(book, version)
    assert refused.value.code == "SIGNATURE_CLOSING_UNCLEAR"


@pytest.mark.parametrize(
    "label",
    [
        "اعتماد/",
        "المفوض بالتوقيع/",
        "الفاضل/",
        "Approved by:",
        "Prepared by:",
        "اسم الموظف/",
        "مقدم الطلب/",
        "معد التقرير/",
    ],
)
@pytest.mark.parametrize("slot", [1, None], ids=["marked", "mark-lost"])
def test_the_signer_after_any_short_label_is_himself(
    desk: Desk, slot: int | None, label: str
) -> None:
    book, version = desk.paper(LETTER, "", f"{label} {SIGNER}", SIGNER_TITLE, slot=slot)
    assert desk.preview(book, version).action == "keep"


@pytest.mark.parametrize("separator", ["/", ":"])
@pytest.mark.parametrize("stored", [False, True])
@pytest.mark.parametrize("below", [False, True])
def test_a_short_title_before_the_signer_is_reviewed_unless_stored(
    desk: Desk, separator: str, stored: bool, below: bool
) -> None:
    title = "مدير الفرع"
    if stored:
        desk.absent.title = title
        desk.db.commit()
    line = f"{title}{separator} {SIGNER}"
    book, version = desk.paper(LETTER, "", line, *([SIGNER_TITLE] if below else []))
    shown = desk.preview(book, version)
    assert shown.action == "keep" and shown.requires_confirmation is not stored
    assert desk.sign(book, version, confirmed=shown.closing_digest)[2] == line


@pytest.mark.parametrize("note", ["جوال العمل: 0501234567", "صندوق بريد: 1234"])
def test_a_numbered_contact_note_is_not_a_shared_name(desk: Desk, note: str) -> None:
    book, version = desk.paper(LETTER, "", SIGNER, SIGNER_TITLE, note, slot=1)
    assert desk.sign(book, version)[-1] == note


def test_a_title_between_a_short_sentence_and_the_name_is_refused(desk: Desk) -> None:
    book, version = desk.paper(LETTER, "آملين سرعة الرد على الموضوع", ABSENT_TITLE, ABSENT)
    assert desk.preview(book, version).action == "unclear"


@pytest.mark.parametrize("above", [["مدير فرع", "الخدمات العامة"], ["منسق العمليات"]])
@pytest.mark.parametrize("slot", [1, None], ids=["marked", "mark-lost"])
def test_an_unknown_title_over_the_name_is_refused(
    desk: Desk, slot: int | None, above: list[str]
) -> None:
    book, version = desk.paper(LETTER, "", *above, ABSENT, slot=slot)
    assert desk.preview(book, version).action == "unclear"


@pytest.mark.parametrize("title", [["", "منسق العمليات"], ["منسق مشروع الوثبة 2"]])
def test_an_unlisted_persons_title_may_stand_lower_or_hold_a_number(
    desk: Desk, title: list[str]
) -> None:
    book, version = desk.paper(LETTER, "", "سيف محمد الظاهري", *title, slot=1)
    assert desk.preview(book, version).action == "unclear"


@pytest.mark.parametrize(
    "rows",
    [
        [["التاريخ: 1/1/2027", ABSENT]],
        [["إعداد", f"{ABSENT}|منسق العمليات"]],
        [[LETTER], [""], [ABSENT]],
    ],
    ids=["date-beside", "prepared-by", "whole-letter"],
)
def test_another_name_ending_a_layout_table_is_refused(desk: Desk, rows: list[list[str]]) -> None:
    book, version = desk.paper("")
    _table(desk, rows)
    assert desk.preview(book, version).action == "unclear"


@pytest.mark.parametrize(
    "suffix", [" (بالإنابة)", " (مدير الفرع)", " / مدير الفرع", "- مدير الفرع"]
)
def test_the_signers_name_with_a_suffix_is_his_own(desk: Desk, suffix: str) -> None:
    under = [] if "مدير" in suffix else [SIGNER_TITLE]
    book, version = desk.paper(LETTER, "", SIGNER + suffix, *under, slot=1)
    assert desk.preview(book, version).action == "keep"


def test_a_layout_table_with_the_signer_as_addressee_is_refused(desk: Desk) -> None:
    book, version = desk.paper("")
    _table(desk, [[SIGNER], [SIGNER_TITLE], [LETTER], [ABSENT], [ABSENT_TITLE]])
    assert desk.preview(book, version).action == "unclear"


def test_a_name_written_with_one_or_two_words_is_the_same_name(desk: Desk) -> None:
    desk.entry.name_ar = "عبدالله علي سالم الكعبي"
    desk.db.commit()
    book, version = desk.paper(LETTER, "", "عبد الله علي الكعبي", SIGNER_TITLE, slot=1)
    assert desk.preview(book, version).action == "keep"


@pytest.mark.parametrize(
    ("wrap", "action"),
    [
        ("ins", "replace"),
        ("run-control", "replace"),
        ("block-control", "unclear"),
        ("nested", "unclear"),
    ],
)
def test_a_closing_python_docx_does_not_list_is_still_seen(
    desk: Desk, wrap: str, action: str
) -> None:
    book, version = desk.paper(LETTER, "", ABSENT, ABSENT_TITLE, slot=1)
    source = desk.root / "paper.docx"
    doc = DocxFile(str(source))
    name, title = doc.paragraphs[2:4]
    if wrap in {"ins", "run-control"}:
        for paragraph in (name, title):
            outer = OxmlElement("w:ins" if wrap == "ins" else "w:sdt")
            inner = outer if wrap == "ins" else OxmlElement("w:sdtContent")
            if inner is not outer:
                outer.append(inner)
            run = paragraph.runs[0]._r
            run.addprevious(outer)
            inner.append(run)
    elif wrap == "block-control":
        outer, inner = OxmlElement("w:sdt"), OxmlElement("w:sdtContent")
        outer.append(inner)
        name._p.addprevious(outer)
        inner.extend([name._p, title._p])
    else:
        cell = doc.add_table(rows=1, cols=1).rows[0].cells[0]
        inside = cell.add_table(rows=1, cols=1).rows[0].cells[0]
        inside._tc.extend([name._p, title._p])
    doc.save(str(source))
    assert desk.preview(book, version).action == action
    if action == "replace":
        book_service.sign_book(desk.db, book.id, user_id=desk.user.id, version_id=version.id)
        assert version.signed_pdf_path is not None
        with zipfile.ZipFile(desk.root / version.signed_pdf_path) as signed:
            xml = signed.read("word/document.xml").decode()
        assert SIGNER in xml and SIGNER_TITLE in xml and ABSENT not in xml


@pytest.mark.parametrize("active", [True, False], ids=["listed", "entry-since-removed"])
def test_a_lost_signed_copy_is_not_rebuilt_under_a_guessed_name(
    desk: Desk, tmp_path: Path, active: bool
) -> None:
    desk.entry.active = active
    desk.db.commit()
    _, version = desk.paper(LETTER, "", ABSENT, ABSENT_TITLE, slot=1)
    with pytest.raises(AppError) as refused:
        document_service.render_signed_artifact(
            desk.db,
            version=version,
            signer_signature_path=str(tmp_path / "signature.png"),
            signer_user_id=desk.user.id,
            new_signature=False,
        )
    assert refused.value.code == "SIGNATURE_CLOSING_UNKNOWN"


def test_only_the_pending_signer_may_read_the_closing(desk: Desk) -> None:
    book, version = desk.paper(LETTER, "", ABSENT, ABSENT_TITLE, slot=1)
    other: User = make_user(desk.db, role="admin", email="other@x.ae")
    with pytest.raises(AppError) as refused:
        book_service.signing_closing(desk.db, book.id, user_id=other.id, version_id=version.id)
    with pytest.raises(AppError) as missing:
        book_service.signing_closing(desk.db, 999, user_id=other.id, version_id=version.id)
    with pytest.raises(AppError) as stale:
        book_service.signing_closing(desk.db, book.id, user_id=other.id, version_id=999)
    answers = {(e.value.code, e.value.http_status) for e in (refused, missing, stale)}
    assert answers == {("BOOK_NOT_FOUND", 404)}
