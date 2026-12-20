"""Copy only usable, unsigned Office documents into the review history."""

from io import BytesIO
from zipfile import ZipFile

import pytest
from docx import Document
from PIL import Image

from app.api.errors import ConflictError, ValidationFailedError
from app.core.signature_layout import marker_descr
from app.services.ld_copies_docx import unsigned_source, uploaded_docx


def test_embedded_manager_signature_and_asset_do_not_leave_the_original():
    png = BytesIO()
    Image.new("RGBA", (6, 6), (0, 0, 0, 255)).save(png, "PNG")
    doc = Document()
    doc.add_paragraph("Keep the reviewed document body")
    picture = doc.add_picture(png)
    picture._inline.docPr.set("descr", marker_descr("manager", "1" * 32))
    original = BytesIO()
    doc.save(original)
    original.seek(0)

    copy = unsigned_source(original, manager_sig_embedded=True)
    assert len(Document(original).inline_shapes) == 1
    unsigned = Document(BytesIO(copy))
    assert unsigned.paragraphs[0].text == "Keep the reviewed document body"
    assert not unsigned.inline_shapes
    with ZipFile(BytesIO(copy)) as package:
        assert not any(part.startswith("word/media/") for part in package.namelist())
    assert uploaded_docx(BytesIO(copy), "edited.docx") == copy
    original.seek(0)
    with pytest.raises(ValidationFailedError, match="valid Word document"):
        uploaded_docx(original, "signed.docx")


@pytest.mark.parametrize("header_marked", [False, True])
def test_signature_image_shared_across_body_and_header(header_marked):
    image = BytesIO()
    Image.new("RGB", (9, 5), "navy").save(image, "PNG")
    doc = Document()
    body = doc.add_picture(image)
    body._inline.docPr.set("descr", marker_descr("manager", "1" * 32))
    header = doc.sections[0].header.paragraphs[0].add_run().add_picture(image)
    if header_marked:
        header._inline.docPr.set("descr", marker_descr("manager", "2" * 32))
    original = BytesIO()
    doc.save(original)
    original.seek(0)

    if not header_marked:
        with pytest.raises(ConflictError) as exc:
            unsigned_source(original, manager_sig_embedded=True)
        assert exc.value.code == "LEDGER_COPY_SOURCE_SIGNATURE_UNSAFE"
    else:
        copy = unsigned_source(original, manager_sig_embedded=True)
        with ZipFile(BytesIO(copy)) as package:
            assert not any(part.startswith("word/media/") for part in package.namelist())


def test_unmarked_auto_signatures_are_not_guessed():
    data = BytesIO()
    Document().save(data)
    data.seek(0)
    with pytest.raises(ConflictError, match="without exposing the existing signature"):
        unsigned_source(data, manager_sig_embedded=True)


def test_upload_rejects_external_document_template():
    doc = Document()
    doc.part.relate_to(
        "https://example.invalid/template.dotx",
        "http://schemas.openxmlformats.org/officeDocument/2006/relationships/attachedTemplate",
        is_external=True,
    )
    raw = BytesIO()
    doc.save(raw)
    raw.seek(0)
    with pytest.raises(ValidationFailedError) as exc:
        uploaded_docx(raw, "proposal.docx")
    assert exc.value.code == "LEDGER_COPY_BAD_DOCX"


def test_upload_rejects_non_word_bytes():
    with pytest.raises(ValidationFailedError) as exc:
        uploaded_docx(BytesIO(b"not an Office package"), "proposal.docx")
    assert exc.value.code == "LEDGER_COPY_BAD_DOCX"
