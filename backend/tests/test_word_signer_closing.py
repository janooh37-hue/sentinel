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

    def sign(self, book: Book, version: BookVersion) -> list[str]:
        """The signed copy's lines; the author's own file must not change."""
        source = self.root / "paper.docx"
        before = source.read_bytes()
        book_service.sign_book(self.db, book.id, user_id=self.user.id, version_id=version.id)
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
    assert desk.sign(book, version) == [LETTER, "", "", SIGNER, SIGNER_TITLE]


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
    paper = ["السيد/ مدير الفرع", ABSENT, ABSENT_TITLE, "", LETTER, "", typed, "مسمى قديم"]
    book, version = desk.paper(*paper, slot=slot)
    assert desk.preview(book, version).action == "keep"
    assert desk.sign(book, version) == paper


@pytest.mark.parametrize(
    "paper",
    [
        pytest.param(
            [ABSENT, ABSENT_TITLE, "", LETTER, "", SIGNER], id="addressee-then-bare-signer"
        ),
        pytest.param(
            [ABSENT, ABSENT_TITLE, "", LETTER, "", SIGNER, "", SIGNER_TITLE], id="title-lower-down"
        ),
        pytest.param(["السادة شركة الاتحاد", "مدير إدارة العمليات", "", LETTER], id="company"),
        pytest.param(
            [LETTER, "", SIGNER, SIGNER_TITLE, "", "نسخة إلى:", "", ABSENT, ABSENT_TITLE],
            id="cc-gap",
        ),
        pytest.param([f"العقيد/ {SIGNER}", SIGNER_TITLE], id="rank"),
        pytest.param([f"عقيد {SIGNER}", SIGNER_TITLE], id="bare-rank"),
        pytest.param([f"العقيد الركن {SIGNER}", SIGNER_TITLE], id="two-ranks"),
        pytest.param([f"ملازم أول {SIGNER}", SIGNER_TITLE], id="first-lieutenant"),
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
        (f"الاسم/ {ABSENT}", "replace"),
        (f"عن/ {ABSENT}", "replace"),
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
    assert desk.sign(book, version)[2:] == [SIGNER, SIGNER_TITLE]


def test_a_letter_with_no_closing_name_is_signed_as_before(desk: Desk) -> None:
    book, version = desk.paper(LETTER)
    assert desk.sign(book, version) == [LETTER]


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
def test_side_by_side_signatories_both_keep_their_names(desk: Desk, order: tuple[int, int]) -> None:
    people = [(SIGNER, SIGNER_TITLE), (ABSENT, ABSENT_TITLE)]
    rows = [[people[i][line] for i in order] for line in (0, 1)]
    book, version = desk.paper(LETTER)
    _table(desk, rows)
    desk.sign(book, version)
    assert _signed_table(desk, version) == rows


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


@pytest.mark.parametrize(
    "rows", [[["الوظيفة", "الاسم"], [ABSENT_TITLE, ABSENT]], [["م", "الاسم"], ["1", ABSENT]]]
)
@pytest.mark.parametrize("slot", [1, None], ids=["marked", "mark-lost"])
def test_a_staff_table_at_the_end_is_left_alone(
    desk: Desk, slot: int | None, rows: list[list[str]]
) -> None:
    book, version = desk.paper(LETTER, "", slot=slot)
    _table(desk, rows)
    desk.sign(book, version)
    assert _signed_table(desk, version) == rows


def test_a_staff_table_after_the_signers_closing_is_left_alone(desk: Desk) -> None:
    book, version = desk.paper(LETTER, "", SIGNER, SIGNER_TITLE)
    _table(desk, [[ABSENT, ABSENT_TITLE]])
    desk.sign(book, version)
    assert _signed_table(desk, version) == [[ABSENT, ABSENT_TITLE]]


def test_an_addressee_is_not_the_closing_of_a_letter_signed_without_a_name(desk: Desk) -> None:
    paper = [ABSENT, ABSENT_TITLE, "", LETTER, ""]
    book, version = desk.paper(*paper, slot=4)
    assert desk.sign(book, version) == paper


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
    "phrase",
    [
        "للتفضل بالعلم وإجراءاتكم",
        "ولكم جزيل الشكر والتقدير",
        "وتقبلوا فائق الاحترام والتقدير",
        "هذا للعلم والإحاطة",
    ],
)
@pytest.mark.parametrize("title", [[], ["مدير الفرع"]], ids=["alone", "over-a-title"])
def test_the_letters_closing_phrase_is_not_a_name(
    desk: Desk, phrase: str, title: list[str]
) -> None:
    paper = [LETTER, "", phrase, *title]
    book, version = desk.paper(*paper, slot=1)
    if title:
        assert desk.preview(book, version).action == "unclear"  # whose title is it?
    else:
        assert desk.sign(book, version) == paper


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


@pytest.mark.parametrize("before", [True, False], ids=["above-the-slot", "below-the-slot"])
def test_a_list_of_names_is_left_alone(desk: Desk, before: bool) -> None:
    rows = [["الأسماء"], ["راشد سعيد الشامسي"], [ABSENT]]
    book, version = desk.paper(LETTER, "", slot=1)
    _table(desk, rows)
    if before:
        source = desk.root / "paper.docx"
        doc = DocxFile(str(source))
        doc.paragraphs[0]._p.addnext(doc.tables[0]._tbl)
        doc.save(str(source))
    desk.sign(book, version)
    assert _signed_table(desk, version) == rows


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
    book, version = desk.paper(LETTER, "", typed, SIGNER_TITLE, slot=1)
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


@pytest.mark.parametrize(
    ("paper", "slot", "action"),
    [
        (["", ABSENT, ABSENT_TITLE, "", "مرفق لكم كشف المناوبات للتفضل"], 0, "unclear"),
        ([ABSENT, ABSENT_TITLE, "", "مرفق لكم كشف المناوبات للتفضل", ""], 4, "keep"),
        ([f"السيد/ {ABSENT}", "", "مرفق لكم كشف المناوبات", ""], 3, "keep"),
        ([ABSENT, ABSENT_TITLE, "", "مرفق لكم كشف المناوبات للتفضل"], None, "unclear"),
    ],
    ids=["under-the-mark", "over-the-mark", "bare-addressee", "no-mark"],
)
def test_a_letter_starting_with_an_attachment_is_not_an_enclosure_list(
    desk: Desk, paper: list[str], slot: int | None, action: str
) -> None:
    book, version = desk.paper(*paper, slot=slot)
    assert desk.preview(book, version).action == action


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


def test_a_headed_staff_table_with_titles_is_left_alone(desk: Desk) -> None:
    book, version = desk.paper(LETTER)
    _table(desk, [["الاسم"], [f"{ABSENT}|{ABSENT_TITLE}"]])
    assert desk.preview(book, version).action == "keep"


def test_a_sentence_over_a_bare_name_is_never_overwritten(desk: Desk) -> None:
    body = ["نرفق لكم كشف المناوبات لشهر ديسمبر 2026 للاطلاع.", "مدير الفرع على علم بالموضوع"]
    book, version = desk.paper(*body, "", ABSENT, slot=2)
    assert desk.sign(book, version) == [*body, "", SIGNER]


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


@pytest.mark.parametrize(
    "rows",
    [
        [["الموظف", "ملاحظات"], [f"{ABSENT}|{ABSENT_TITLE}", ""]],
        [["اسم الموظف", ABSENT], ["الوظيفة", ABSENT_TITLE]],
    ],
)
@pytest.mark.parametrize("slot", [1, None], ids=["marked", "mark-lost"])
def test_a_staff_form_is_never_rewritten(
    desk: Desk, slot: int | None, rows: list[list[str]]
) -> None:
    book, version = desk.paper(LETTER, "", slot=slot)
    _table(desk, rows)
    assert desk.preview(book, version).action == "keep"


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


@pytest.mark.parametrize("label", ["اعتماد/", "المفوض بالتوقيع/", "الفاضل/", "Approved by:"])
@pytest.mark.parametrize("slot", [1, None], ids=["marked", "mark-lost"])
def test_the_signer_after_any_short_label_is_himself(
    desk: Desk, slot: int | None, label: str
) -> None:
    book, version = desk.paper(LETTER, "", f"{label} {SIGNER}", SIGNER_TITLE, slot=slot)
    assert desk.preview(book, version).action == "keep"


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
    book, version = desk.paper(LETTER, "", SIGNER + suffix, SIGNER_TITLE, slot=1)
    assert desk.preview(book, version).action == "keep"


@pytest.mark.parametrize(
    "phrase", [["Best regards"], ["Yours sincerely"], ["يرجى الإيعاز لمن يلزم", "لاتخاذ اللازم"]]
)
def test_a_courtesy_line_is_not_a_person(desk: Desk, phrase: list[str]) -> None:
    book, version = desk.paper(LETTER, "", *phrase, slot=1)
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
