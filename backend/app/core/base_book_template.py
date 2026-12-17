"""The built-in table is a General Book with one reusable data grid."""

from pathlib import Path

from docx import Document
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.shared import Mm

from app.core.book_template_retokenize import retokenize_general_book, validate_book_template
from app.core.docx_engine import DocxEngine

BASE_TABLE = "base_table.docx"


def build_table_template(templates_dir: Path, path: Path) -> None:
    # Keep optional lines present so retokenization can recover their fields.
    from app.services.document_service import GENERAL_BOOK_BODY_SENTINEL

    DocxEngine(templates_dir).fill(
        "General Book",
        {
            "ref": "1/1/1",
            "date": "01-01-2026",
            "recipient_name": "مستلم القالب",
            "subject": "موضوع القالب",
            "body": GENERAL_BOOK_BODY_SENTINEL,
            "cc": ["نسخة القالب"],
            "submitter_g": "G-0000",
        },
        path,
    )
    doc = Document(str(path))
    # The red rule floats above the contact strip. Word's normal table flow
    # stops at the page margin, not at the floating shape.
    doc.sections[0].bottom_margin = Mm(37)  # rule starts 33 mm above the A4 bottom edge
    table = doc.add_table(rows=2, cols=3)
    table.style = "Table Grid"
    headers = ("الرقم الوظيفي", "المسمى الوظيفي", "الاسم")
    for cell, label in zip(table.rows[0].cells, headers, strict=True):
        cell.text = label
        cell.paragraphs[0].alignment = WD_ALIGN_PARAGRAPH.CENTER
        for run in cell.paragraphs[0].runs:
            run.bold = True
            run.font.rtl = True
    for cell in table.rows[1].cells:
        cell.text = "—"
        cell.paragraphs[0].alignment = WD_ALIGN_PARAGRAPH.CENTER
        for run in cell.paragraphs[0].runs:
            run.font.rtl = True

    closing = next(p for p in doc.paragraphs if "للتفضل بالعلم" in p.text)
    closing._p.addprevious(table._tbl)
    doc.save(str(path))
    retokenize_general_book(path)
    validate_book_template(path)
