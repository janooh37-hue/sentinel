"""The canonical General Book template renders an Arabic ref line above the
date when ``ref`` is provided, and omits it (three guard paragraphs collapse)
when it is not. Asserts the ARABIC string per the i18n lesson."""

from pathlib import Path

import pytest

from app.core.docx_engine import DocxEngine, aztec_corner_for
from app.services.document_service import GENERAL_BOOK_BODY_SENTINEL

TEMPLATES_DIR = Path(__file__).resolve().parents[1] / "templates"

_BASE_DATA = {
    "subject": "اختبار",
    "body": GENERAL_BOOK_BODY_SENTINEL,
    "body_html": "<p>نص تجريبي</p>",
    "recipient_name": "السيد المدير",
    "cc": [],
    "submitter_g": "G-1234",
}


def _header_copies(docx_path):
    from docx import Document
    from docx.oxml.ns import qn
    from docx.text.paragraph import Paragraph

    header = Document(str(docx_path)).sections[0].first_page_header
    copies = {"Choice": [], "Fallback": []}
    for element in header.part.element.findall(".//" + qn("w:p")):
        if not any(t.text for t in element.findall("./" + qn("w:r") + "/" + qn("w:t"))):
            continue
        ancestor = element.getparent()
        branch = "Fallback"
        while ancestor is not None:
            local_name = ancestor.tag.rsplit("}", 1)[-1]
            if local_name in copies:
                branch = local_name
                break
            ancestor = ancestor.getparent()
        copies[branch].append(Paragraph(element, header))
    return copies


def _header_text(docx_path) -> str:
    return "\n".join(p.text for copy in _header_copies(docx_path).values() for p in copy)


def test_ref_line_and_barcode_render_in_both_header_copies(tmp_path):
    out = tmp_path / "out.docx"
    DocxEngine(TEMPLATES_DIR).fill(
        "General Book", {**_BASE_DATA, "ref": "1/5/141", "date": "21-09-2026"}, out
    )
    for paragraphs in _header_copies(out).values():
        text = "\n".join(p.text for p in paragraphs)
        assert "الرقم: 1/5/141" in text
        assert "التاريخ: 21-09-2026" in text
        assert "*GSSG+21/09/2026+1/5/141*" in text
        assert text.index("الرقم:") < text.index("التاريخ:")


def test_ref_line_absent_without_ref(tmp_path):
    out = tmp_path / "out.docx"
    DocxEngine(TEMPLATES_DIR).fill("General Book", {**_BASE_DATA, "date": "2026-09-30"}, out)
    text = _header_text(out)
    assert "الرقم:  " in text
    assert "*GSSG+30/09/2026+*" in text


@pytest.mark.parametrize(
    "template_id",
    ("General Book", "Resignation Declaration", "Resignation Letter", "Leave Undertaking"),
)
def test_letterhead_barcode_formula_for_every_template(template_id, tmp_path):
    from docx import Document
    from docx.oxml.ns import qn

    expected = "*GSSG+30/09/2026+1/12/351*"
    out = tmp_path / f"{template_id}.docx"
    DocxEngine(TEMPLATES_DIR).fill(
        template_id,
        {**_BASE_DATA, "date": "30-09-2026", "ref": "1/12/351"},
        out,
    )
    doc = Document(str(out))
    texts = []
    seen = set()
    for section in doc.sections:
        for reference in section._sectPr.headerReference_lst:
            part = doc.part.rels[reference.get(qn("r:id"))].target_part
            if id(part) in seen:
                continue
            seen.add(id(part))
            for run in part.element.findall(".//" + qn("w:r")):
                fonts = run.find("./" + qn("w:rPr") + "/" + qn("w:rFonts"))
                if fonts is not None and fonts.get(qn("w:ascii")) == "Libre Barcode 39":
                    texts.append("".join(t.text or "" for t in run.findall("./" + qn("w:t"))))
    assert texts and set(texts) == {expected}


def test_ref_renders_ltr_segment_order_directly_after_label(tmp_path):
    out = tmp_path / "out.docx"
    DocxEngine(TEMPLATES_DIR).fill("General Book", {**_BASE_DATA, "ref": "1/15/141"}, out)
    for paragraphs in _header_copies(out).values():
        ref_para = next(p for p in paragraphs if "1/15/141" in p.text)
        non_empty = [r for r in ref_para.runs if r.text.strip()]
        label_idx = next(i for i, r in enumerate(non_empty) if "الرقم" in r.text)
        value_idx = next(i for i, r in enumerate(non_empty) if "1/15/141" in r.text)
        assert value_idx == label_idx + 1
        value_run = non_empty[value_idx]
        assert value_run.text == "1/15/141"
        assert value_run.font.rtl is False


def test_ref_line_preserves_canonical_template_size_with_rtl_label(tmp_path):
    from docx.oxml.ns import qn

    out = tmp_path / "formatted.docx"
    DocxEngine(TEMPLATES_DIR).fill("General Book", {**_BASE_DATA, "ref": "1/5/142"}, out)
    for paragraphs in _header_copies(out).values():
        paragraph = next(p for p in paragraphs if "1/5/142" in p.text)
        date_paragraph = next(p for p in paragraphs if "التاريخ:" in p.text)
        runs = [r for r in paragraph.runs if r.text]
        date_size = next(r.font.size for r in date_paragraph.runs if r.text)

        assert [r.text for r in runs] == ["الرقم: ", "1/5/142"]
        assert paragraph._p.pPr.find(qn("w:bidi")) is not None
        assert runs[0].font.rtl is True
        assert runs[1].font.rtl is False
        assert date_size is not None and date_size.pt == 10
        assert all(r.font.size == date_size for r in runs)
        assert all(not r.font.italic for r in runs)


def test_library_template_preserves_header_ref_run_format(tmp_path):
    from docx import Document
    from docx.shared import Pt

    template = tmp_path / "library.docx"
    doc = Document()
    header = doc.sections[0].first_page_header
    paragraph = header.add_paragraph()
    template_run = paragraph.add_run("الرقم: {{ ref }}")
    template_run.font.name = "Arial"
    template_run.font.size = Pt(9)
    template_run.font.bold = True
    doc.add_paragraph(GENERAL_BOOK_BODY_SENTINEL)
    doc.save(template)

    out = tmp_path / "out.docx"
    DocxEngine(TEMPLATES_DIR).fill_general_book_path(
        template, {**_BASE_DATA, "ref": "1/5/142"}, out
    )
    paragraph = next(p for p in _header_copies(out)["Fallback"] if "1/5/142" in p.text)
    runs = [r for r in paragraph.runs if r.text]

    assert [r.text for r in runs] == ["الرقم: ", "1/5/142"]
    assert runs[1].font.rtl is False
    assert all(r.font.name == "Arial" and r.font.size.pt == 9 and r.font.bold for r in runs)


def test_body_reference_follows_subject_with_rtl_arabic_and_ltr_values(tmp_path):
    from docx import Document
    from docx.oxml.ns import qn

    out = tmp_path / "reference.docx"
    reference_line = "المرجع: 1/5/141 في 21-09-2026"
    DocxEngine(TEMPLATES_DIR).fill(
        "General Book", {**_BASE_DATA, "reference_line": reference_line}, out
    )
    paragraphs = Document(out).paragraphs
    subject_idx = next(i for i, p in enumerate(paragraphs) if p.text.startswith("الموضوع:"))
    reference = paragraphs[subject_idx + 1]
    intro = next(p for p in paragraphs if p.text.startswith("يطيب لنا"))
    intro_run = next(r for r in intro.runs if r.text)
    runs = [r for r in reference.runs if r.text]

    assert reference.text == reference_line
    assert [r.text for r in runs] == ["المرجع: ", "1/5/141", " في ", "21-09-2026"]
    assert [r.font.rtl for r in runs] == [True, False, True, False]
    assert reference._p.pPr.find(qn("w:bidi")) is not None
    assert all(r.font.size == intro_run.font.size for r in runs)
    assert all(
        r._element.rPr.find(qn("w:rFonts")).attrib
        == intro_run._element.rPr.find(qn("w:rFonts")).attrib
        for r in runs
    )


@pytest.mark.parametrize("reference_data", ({}, {"reference_line": ""}))
def test_body_reference_omitted_without_adding_blank_paragraphs(reference_data, tmp_path):
    from docx import Document

    out = tmp_path / "no-reference.docx"
    DocxEngine(TEMPLATES_DIR).fill("General Book", {**_BASE_DATA, **reference_data}, out)
    paragraphs = Document(out).paragraphs
    subject_idx = next(i for i, p in enumerate(paragraphs) if p.text.startswith("الموضوع:"))
    intro_idx = next(i for i, p in enumerate(paragraphs) if p.text.startswith("يطيب لنا"))

    assert not any("المرجع:" in p.text for p in paragraphs)
    assert intro_idx - subject_idx == 2
    assert paragraphs[subject_idx + 1].text == ""


def test_word_template_keeps_intro_without_large_blank_gap(tmp_path):
    from docx import Document

    out = tmp_path / "word-book.docx"
    data = {**_BASE_DATA, "body_html": ""}
    DocxEngine(TEMPLATES_DIR).fill("General Book", {**data, "ref": "1/5/142"}, out)
    paragraphs = [p.text.strip() for p in Document(out).paragraphs]

    subject_idx = next(i for i, text in enumerate(paragraphs) if text.startswith("الموضوع:"))
    intro_idx = paragraphs.index(
        "يطيب لنا أن نتقدم لكم بأطيب التحيات والتقدير، ننوه على الموضوع أعلاه انه"
    )
    closing_idx = paragraphs.index("للتفضل بالعلم وإجراءاتكم")

    assert intro_idx - subject_idx <= 2
    assert closing_idx - intro_idx <= 2


def test_word_book_has_header_ref_barcode_and_no_header_stamp(
    db_session, admin_user, tmp_path, monkeypatch
):
    import shutil

    from app.config import Settings
    from app.services import artifact_service, word_book_service

    templates = tmp_path / "templates"
    templates.mkdir()
    shutil.copy2(
        TEMPLATES_DIR / "GSSG-GS_300-003_General_Book.docx",
        templates / "GSSG-GS_300-003_General_Book.docx",
    )
    settings = Settings(data_dir=tmp_path / "data", templates_dir=templates)
    monkeypatch.setattr(word_book_service, "get_settings", lambda: settings)
    monkeypatch.setattr(artifact_service, "get_settings", lambda: settings)
    info = word_book_service.create_word_book(
        db_session,
        user=admin_user,
        classification_code="5/1",
        recipient_id=None,
        subject="اختبار القالب",
        cc=[],
        manager_id=None,
    )
    from app.db.models import BookEditSession

    session = db_session.query(BookEditSession).filter_by(book_id=info.book_id).one()
    text = _header_text(session.working_path)
    assert f"الرقم: {info.ref_number}" in text
    import re

    assert re.search(
        rf"\*GSSG\+\d{{2}}/\d{{2}}/\d{{4}}\+{re.escape(info.ref_number)}\*",
        text,
    )


@pytest.mark.parametrize("template_id", ["General Book", "Security Permit"])
def test_classified_paper_footer_prints_submitter_g_number(tmp_path, template_id):
    from docx import Document
    from docx.oxml.ns import qn

    out = tmp_path / "submitter-footer.docx"
    DocxEngine(TEMPLATES_DIR).fill(template_id, _BASE_DATA, out)
    section = Document(str(out)).sections[0]
    footers = [section.first_page_footer]
    if template_id == "General Book":  # Security Permit's page 2+ footer is synced later
        footers.append(section.footer)
    for footer in footers:
        text = "".join(node.text or "" for node in footer.part.element.iter(qn("w:t")))
        assert text.count("G-1234") == 1


def test_general_book_body_stops_above_contacts_and_has_live_page_numbers(tmp_path):
    from docx import Document
    from docx.oxml.ns import qn
    from docx.shared import Mm

    engine = DocxEngine(TEMPLATES_DIR)
    out = tmp_path / "book.docx"
    engine.fill("General Book", _BASE_DATA, out)
    doc = Document(out)
    section = doc.sections[0]
    for footer in (section.first_page_footer, section.footer):
        instructions = {e.text.strip() for e in footer._element.iter(qn("w:instrText"))}
        assert {"PAGE", "NUMPAGES"} <= instructions
        contacts = list(footer._element.iter(qn("wp:anchor")))
        assert contacts
        for anchor in contacts:
            top = int(anchor.find(f"{qn('wp:positionV')}/{qn('wp:posOffset')}").text)
            assert section.page_height - section.bottom_margin + Mm(3) <= top

    # A saved copy retains its original page setup. Apply clearance only to
    # the new output, never to the operator's file or a larger chosen margin.
    saved = tmp_path / "saved.docx"
    master_margin = section.bottom_margin
    for margin in (Mm(25.4), Mm(45)):
        section.bottom_margin = margin
        doc.save(saved)
        engine.fill_general_book_path(saved, _BASE_DATA, out, sandboxed=True)
        printed = Document(out).sections[0]
        assert printed.bottom_margin.twips == max(margin, master_margin).twips
        assert Document(saved).sections[0].bottom_margin.twips == margin.twips

    # The next section has its own page setup but inherits the previous
    # section's footer. An explicit blank replacement ends that inheritance.
    doc.add_section().bottom_margin = Mm(25.4)
    plain = doc.add_section()
    plain.different_first_page_header_footer = False
    plain.footer.is_linked_to_previous = False
    doc.save(saved)
    engine.fill_general_book_path(saved, _BASE_DATA, out, sandboxed=True)
    original, linked, unlinked = Document(out).sections
    assert original.bottom_margin.twips == Mm(45).twips
    assert linked.bottom_margin == master_margin
    assert unlinked.bottom_margin.twips == Mm(25.4).twips


@pytest.mark.parametrize("token", ["{{ submitter_g }}", "{{submitter_g}}", "{{  submitter_g  }}"])
def test_legacy_library_stationery_is_updated_in_the_new_copy_only(tmp_path, token):
    from io import BytesIO

    from docx import Document
    from docx.oxml.ns import qn
    from docx.shared import Mm
    from PIL import Image

    original = tmp_path / "legacy.docx"
    doc = Document()
    doc.add_paragraph("Custom body: {{ subject }}")
    section = doc.sections[0]
    section.different_first_page_header_footer = True
    section.first_page_header.add_paragraph("الرقم: {{ ref }}")
    for footer in (section.first_page_footer, section.footer):
        line = footer.add_paragraph("info@gss-")
        line.add_run(f"group.net {token}")
        line.add_run("Approval 8472").bold = True
        footer.add_paragraph("موافقة الإدارة")
        table = footer.add_table(rows=1, cols=2, width=Mm(80))
        table.cell(0, 0).text = "PO 8472"
        table.cell(0, 1).text = "www.gss-group.net"
        png = BytesIO()
        Image.new("RGB", (12, 12), "blue").save(png, "PNG")
        footer.add_paragraph().add_run().add_picture(png, width=Mm(4))
    doc.save(original)
    before = original.read_bytes()
    out = tmp_path / "printed.docx"
    DocxEngine(TEMPLATES_DIR).fill_general_book_path(
        original, {**_BASE_DATA, "ref": "1/5/141"}, out, sandboxed=True
    )
    assert original.read_bytes() == before
    printed = Document(out)
    assert printed.paragraphs[0].text == "Custom body: اختبار"
    section = printed.sections[0]
    assert "1/5/141" in section.first_page_header._element.xml
    for footer in (section.first_page_footer, section.footer):
        assert any(p.text == "موافقة الإدارة" for p in footer.paragraphs)
        assert any(r.text == "Approval 8472" and r.bold for p in footer.paragraphs for r in p.runs)
        assert footer.tables[0].cell(0, 0).text == "PO 8472"
        assert footer._element.find(".//" + qn("wp:inline")) is not None
        text = "".join(t.text or "" for t in footer._element.iter(qn("w:t")))
        assert "gss-group.net" not in text
        assert "info@protectsecurity.ae" in footer._element.xml
        assert footer._element.xml.count("G-1234") == 1
        for image in footer._element.iter(qn("a:blip")):
            assert image.get(qn("r:embed")) in footer.part.related_parts


@pytest.mark.parametrize("landscape_first", [False, True])
@pytest.mark.parametrize("legacy", [False, True])
def test_linked_contact_strip_follows_each_page_height(tmp_path, landscape_first, legacy):
    from docx import Document
    from docx.enum.section import WD_ORIENT
    from docx.oxml.ns import qn
    from docx.shared import Mm

    master = Document(TEMPLATES_DIR / "GSSG-GS_300-003_General_Book.docx")
    doc = Document() if legacy else master
    section = doc.sections[0]
    section.different_first_page_header_footer = False
    if legacy:
        section.footer.add_paragraph("info@gss-group.net {{ submitter_g }}")
    else:
        section.footer.add_paragraph("Operator note")
    for i in range(3):
        if i:
            section = doc.add_section()
        landscape = landscape_first != bool(i % 2)
        section.orientation = WD_ORIENT.LANDSCAPE if landscape else WD_ORIENT.PORTRAIT
        section.page_width = Mm(297 if landscape else 210)
        section.page_height = Mm(210 if landscape else 297)
        doc.add_paragraph(f"Page {i + 1}")
    blank = doc.add_section()
    blank.footer.is_linked_to_previous = False
    saved, out = tmp_path / "mixed.docx", tmp_path / "printed.docx"
    doc.save(saved)
    DocxEngine(TEMPLATES_DIR).fill_general_book_path(saved, _BASE_DATA, out, sandboxed=True)
    printed = Document(out)
    for section in printed.sections[:3]:
        footer = section.footer
        anchors = list(footer._element.iter(qn("wp:anchor")))
        assert len(anchors) == 3
        for anchor in anchors:
            top = int(anchor.find(f"{qn('wp:positionV')}/{qn('wp:posOffset')}").text)
            assert Mm(18) < section.page_height - top < Mm(20)
            if anchor.find(qn("wp:docPr")).get("name") == "PROTECT site":
                left = int(anchor.find(f"{qn('wp:positionH')}/{qn('wp:posOffset')}").text)
                assert left > section.page_width / 2 + Mm(20)
                assert left + Mm(36) <= section.page_width
            for image in anchor.iter(qn("a:blip")):
                assert image.get(qn("r:embed")) in footer.part.related_parts
        assert "G-1234" in footer._element.xml
        if not legacy:
            assert "Operator note" in footer._element.xml
    assert "PROTECT email" not in printed.sections[-1].footer._element.xml


def test_saved_letter_with_only_a_legacy_header_keeps_custom_art_and_footer(tmp_path, monkeypatch):
    from io import BytesIO

    from docx import Document
    from docx.oxml.ns import qn
    from docx.shared import Mm
    from PIL import Image

    from app.core import book_stationery

    saved = tmp_path / "header.docx"
    doc = Document()
    section = doc.sections[0]
    header = section.header
    for color, width in (("red", 80), ("blue", 12)):
        png = BytesIO()
        Image.new("RGB", (80, 14), color).save(png, "PNG")
        header.paragraphs[0].add_run().add_picture(png, width=Mm(width))
    old_logo, custom = [p.sha1 for p in header.part.related_parts.values()]
    monkeypatch.setattr(book_stationery, "_OLD_WORDMARK", old_logo)
    section.footer.paragraphs[0].text = "Custom footer"
    section.top_margin = Mm(48)
    doc.add_section().top_margin = Mm(16)
    doc.add_paragraph("Continuation")
    plain = doc.add_section()
    plain.header.is_linked_to_previous = False
    doc.add_paragraph("Plain paper")
    doc.save(saved)
    out = tmp_path / "updated.docx"
    DocxEngine(TEMPLATES_DIR).fill_general_book_path(saved, _BASE_DATA, out, sandboxed=True)
    updated, linked, plain = Document(out).sections
    master = Document(TEMPLATES_DIR / "GSSG-GS_300-003_General_Book.docx").sections[0]
    assert linked.top_margin == master.top_margin
    assert updated.top_margin.twips == Mm(48).twips
    assert plain.top_margin.twips == Mm(16).twips
    assert Document(saved).sections[1].top_margin.twips == Mm(16).twips
    images = {
        updated.header.part.related_parts[blip.get(qn("r:embed"))].sha1
        for blip in updated.header._element.iter(qn("a:blip"))
    }
    assert old_logo not in images and custom in images
    assert "PROTECT logo" in updated.header._element.xml
    assert updated.footer.paragraphs[0].text == "Custom footer"


@pytest.mark.parametrize("kind", ["header", "first_page_header", "even_page_header"])
def test_already_branded_header_reserves_space_only_where_used(tmp_path, kind):
    from docx import Document
    from docx.shared import Mm

    doc = Document(TEMPLATES_DIR / "GSSG-GS_300-003_General_Book.docx")
    section = doc.sections[0]
    minimum = section.top_margin
    section.top_margin = Mm(16)
    section.different_first_page_header_footer = kind == "first_page_header"
    doc.settings.odd_and_even_pages_header_footer = kind == "even_page_header"
    if kind != "header":
        # Use the real logo on only the chosen header type.
        from docx.oxml.ns import qn

        for ref in list(section._sectPr.headerReference_lst):
            if ref.get(qn("w:type")) == "default":
                ref.set(qn("w:type"), "first" if kind == "first_page_header" else "even")
            else:
                section._sectPr.remove(ref)
    doc.add_section()
    plain = doc.add_section()
    getattr(plain, kind).is_linked_to_previous = False
    saved, out = tmp_path / "current.docx", tmp_path / "printed.docx"
    doc.save(saved)
    DocxEngine(TEMPLATES_DIR).fill_general_book_path(saved, _BASE_DATA, out, sandboxed=True)
    initial, linked, blank = Document(out).sections
    assert initial.top_margin == linked.top_margin == minimum
    assert blank.top_margin.twips == Mm(16).twips


@pytest.mark.parametrize(("body_html", "lost"), [("<p>نص تجريبي</p>", True), ("", False)])
def test_a_template_without_a_body_place_warns_only_when_text_is_lost(
    tmp_path, caplog, body_html, lost
) -> None:
    from docx import Document

    saved = tmp_path / "saved.docx"
    doc = Document()
    doc.add_paragraph("نص محفوظ في القالب")
    doc.save(saved)
    DocxEngine(TEMPLATES_DIR).fill_general_book_path(
        saved, {**_BASE_DATA, "body_html": body_html}, tmp_path / "out.docx", sandboxed=True
    )
    assert ("body not rendered" in caplog.text) is lost


def test_general_book_is_the_only_top_right_form_without_aztec() -> None:
    assert aztec_corner_for("General Book") is None
    assert aztec_corner_for("Security Permit") == "top-right"


def test_letter_forms_use_footer_corner_for_aztec() -> None:
    for template_id in ("Resignation Letter", "Resignation Declaration", "Leave Undertaking"):
        assert aztec_corner_for(template_id) == "bottom-right"
