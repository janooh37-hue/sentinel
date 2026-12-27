"""Opt-in real Microsoft Word acceptance for the Phase 6 artifact boundary."""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import shutil
import sys
import zipfile
from pathlib import Path

import pymupdf
import pytest
from docx import Document as DocxFile
from docx.enum.text import WD_BREAK
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from PIL import Image, ImageDraw
from sqlalchemy import select
from sqlalchemy.orm import Session
from starlette.requests import Request

from app.config import get_settings
from app.core.book_text import docx_to_text
from app.db.models import (
    Book,
    BookCategory,
    BookEditSession,
    BookVersion,
    Document,
    Employee,
    Manager,
    User,
)
from app.db.session import SessionLocal
from app.services import document_service, perm_service, word_book_service

_CONVERSION_SOURCES: list[str] = []


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _real_dispatch_ex_converter(source: Path) -> Path | None:
    """Delegate to the repository's actual production Word converter."""
    from app.core import word_pdf

    destination = word_pdf.convert(source)
    assert destination is not None
    _CONVERSION_SOURCES.append(str(source.resolve()))
    return destination


def _put_request(body: bytes) -> Request:
    sent = False

    async def receive() -> dict[str, object]:
        nonlocal sent
        if sent:
            return {"type": "http.disconnect"}
        sent = True
        return {"type": "http.request", "body": body, "more_body": False}

    return Request(
        {"type": "http", "method": "PUT", "path": "/dav", "headers": []},
        receive,
    )


def _dav_put(db, session: BookEditSession, body: bytes) -> None:
    from app.api.dav import dav_handler

    response = asyncio.run(
        dav_handler(
            token=session.token,
            filename=Path(session.working_path).name,
            request=_put_request(body),
            db=db,
        )
    )
    assert response.status_code == 204


def _word_save(path: Path) -> int:
    import pythoncom
    import win32com.client
    import win32process

    pythoncom.CoInitialize()
    word = None
    document = None
    try:
        word = win32com.client.DispatchEx("Word.Application")
        word.Visible = False
        word.DisplayAlerts = False
        _thread_id, process_id = win32process.GetWindowThreadProcessId(word.Hwnd)
        document = word.Documents.Open(str(path.resolve()), ReadOnly=False)
        document.Save()
        document.Close(False)
        document = None
        word.Quit()
        word = None
        return int(process_id)
    finally:
        if document is not None:
            document.Close(False)
        if word is not None:
            word.Quit()
        pythoncom.CoUninitialize()


def _manifest(path: Path) -> dict[str, object]:
    document = DocxFile(path)
    with zipfile.ZipFile(path) as archive:
        media = {
            name: hashlib.sha256(archive.read(name)).hexdigest()
            for name in archive.namelist()
            if name.startswith("word/media/")
        }
        names = sorted(archive.namelist())
        xml = archive.read("word/document.xml")
        relationships = sorted(
            (relationship.reltype, relationship.target_ref)
            for relationship in document.part.rels.values()
        )
    return {
        "sha256": _sha256(path),
        "paragraphs": [paragraph.text for paragraph in document.paragraphs],
        "tables": [
            [[cell.text for cell in row.cells] for row in table.rows] for table in document.tables
        ],
        "headers": [
            paragraph.text
            for section in document.sections
            for paragraph in section.header.paragraphs
        ],
        "footers": [
            paragraph.text
            for section in document.sections
            for paragraph in section.footer.paragraphs
        ],
        "zip_members": names,
        "media": media,
        "drawing_count": xml.count(b"<w:drawing"),
        "anchor_count": xml.count(b"<wp:anchor"),
        "runs": [
            [
                {
                    "text": run.text,
                    "bold": run.bold,
                    "italic": run.italic,
                    "font": run.font.name,
                    "cs_font": run._r.get_or_add_rPr().rFonts.get(qn("w:cs"))
                    if run._r.get_or_add_rPr().rFonts is not None
                    else None,
                    "rtl": run._r.get_or_add_rPr().find(qn("w:rtl")) is not None,
                }
                for run in paragraph.runs
            ]
            for paragraph in document.paragraphs
        ],
        "paragraph_bidi": [
            paragraph._p.get_or_add_pPr().find(qn("w:bidi")) is not None
            for paragraph in document.paragraphs
        ],
        "table_xml": [table._tbl.xml for table in document.tables],
        "section_xml": [section._sectPr.xml for section in document.sections],
        "relationships": relationships,
    }


def _pdf_text(path: Path) -> str:
    with pymupdf.open(path) as pdf:
        assert pdf.page_count > 0
        return "\n".join(page.get_text() for page in pdf)


def _copy_pdf_pages(pdf_path: Path, pages_dir: Path, prefix: str) -> None:
    pages_dir.mkdir(parents=True, exist_ok=True)
    with pymupdf.open(pdf_path) as pdf:
        assert pdf.page_count > 0
        for index, page in enumerate(pdf):
            page.get_pixmap(matrix=pymupdf.Matrix(1.5, 1.5), alpha=False).save(
                pages_dir / f"{prefix}-{index + 1}.png"
            )


@pytest.mark.skipif(sys.platform != "win32", reason="requires Microsoft Word on Windows")
def test_phase6_windows_word_artifact_smoke() -> None:
    if os.environ.get("GSSG_RUN_WORD_ARTIFACT_SMOKE") != "1":
        pytest.skip("set GSSG_RUN_WORD_ARTIFACT_SMOKE=1 for the isolated Word gate")
    evidence_dir = Path(os.environ["GSSG_WORD_EVIDENCE_DIR"]).resolve(strict=True)
    settings = get_settings()
    assert settings.data_dir.resolve() != Path("C:/Users/Admin/sentinel/data").resolve()

    signature = evidence_dir / "synthetic-signature.png"
    image = Image.new("RGBA", (300, 100), (255, 255, 255, 0))
    draw = ImageDraw.Draw(image)
    draw.line([(20, 75), (80, 20), (145, 75), (220, 25), (280, 65)], fill="black", width=6)
    image.save(signature)
    embedded = evidence_dir / "synthetic-embedded.png"
    Image.new("RGB", (80, 40), "navy").save(embedded)

    word_pids: list[int] = []
    with SessionLocal() as db:
        perm_service.seed_role_defaults(db)
        for category in (BookCategory(id="GS", prefix="GS"), BookCategory(id="HR", prefix="HR")):
            if db.get(BookCategory, category.id) is None:
                db.add(category)
        employee = db.get(Employee, "P6-9001")
        if employee is None:
            employee = Employee(
                id="P6-9001", name_en="Phase Six Employee", name_ar="موظف المرحلة السادسة"
            )
            db.add(employee)
        user = db.scalar(select(User).where(User.email == "p6-word-smoke@example.invalid"))
        if user is None:
            user = User(
                email="p6-word-smoke@example.invalid",
                password_hash="synthetic",
                role="admin",
                status="active",
                display_name="Phase Six Operator",
                employee_id=employee.id,
            )
            db.add(user)
        manager = db.scalar(select(Manager).where(Manager.name_en == "Phase Six Manager"))
        if manager is None:
            manager = Manager(
                name_en="Phase Six Manager",
                name_ar="مدير المرحلة السادسة",
                title="مدير الاختبار / Test Manager",
                sig_path=str(signature),
            )
            db.add(manager)
        db.commit()

        leave = document_service.generate_document(
            db,
            employee_id=employee.id,
            template_id="Leave Application Form",
            fields={
                "leave_type": "Sick Leave",
                "start_date": "05/09/2026",
                "end_date": "05/09/2026",
                "total_days": 1,
            },
            manager_id=manager.id,
            embed_signature={"manager": True},
            commit=True,
            current_user=user,
            converter=_real_dispatch_ex_converter,
        )
        leave_book = db.get_one(Book, leave.book_id)
        leave_version = max(leave_book.versions, key=lambda item: item.version_no)
        assert leave_version.manager_sig_embedded is False
        assert leave_book.approval_state == "none"
        leave_artifact = document_service.render_signed_artifact(
            db,
            new_signature=True,
            version=leave_version,
            signer_signature_path=str(signature),
            signer_names=("Phase Six Manager", "مدير المرحلة السادسة"),
            converter=_real_dispatch_ex_converter,
        )
        leave_docx = leave_artifact.docx_path
        leave_pdf = leave_artifact.conversion.pdf_path
        assert leave_pdf is not None
        leave_manifest = _manifest(leave_docx)
        leave_text = docx_to_text(leave_docx)
        assert "موظف المرحلة السادسة" in leave_text
        assert "مدير المرحلة السادسة" in leave_text
        assert any(leave.ref_number in header for header in leave_manifest["headers"])
        assert int(leave_manifest["drawing_count"]) >= 2  # Aztec plus sign-time signature
        assert any(str(value).strip() for value in leave_manifest["footers"])
        assert leave.ref_number in _pdf_text(leave_pdf)

        info = word_book_service.create_word_book(
            db,
            user=user,
            classification_code="5/1",
            recipient_id=None,
            subject="P6-AUTHORED-CONTENT-20260905",
            cc=None,
            manager_id=None,
        )
        session = db.scalar(
            select(BookEditSession).where(
                BookEditSession.book_id == info.book_id, BookEditSession.state == "active"
            )
        )
        assert session is not None
        working = Path(session.working_path)
        authored = DocxFile(working)
        english = authored.add_paragraph().add_run("P6-AUTHORED-CONTENT-20260905")
        english.bold = True
        arabic_paragraph = authored.add_paragraph()
        arabic_paragraph._p.get_or_add_pPr().append(OxmlElement("w:bidi"))
        arabic = arabic_paragraph.add_run("نص مؤلف للمرحلة السادسة — المرجع P6/2026 والرقم ١٢٣ ABC")
        arabic.italic = True
        arabic.font.name = "Arial"
        arabic._r.get_or_add_rPr().get_or_add_rFonts().set(qn("w:cs"), "Arial")
        arabic._r.get_or_add_rPr().append(OxmlElement("w:rtl"))
        table = authored.add_table(rows=1, cols=2)
        table.cell(0, 0).text = "P6-TABLE-A"
        table.cell(0, 1).text = "P6-TABLE-B"
        shading = OxmlElement("w:shd")
        shading.set(qn("w:fill"), "D9EAF7")
        table.cell(0, 1)._tc.get_or_add_tcPr().append(shading)
        authored.add_picture(str(embedded))
        authored.sections[0].header.paragraphs[0].text += " P6-HEADER"
        authored.sections[0].footer.paragraphs[0].text += " P6-FOOTER"
        authored.add_paragraph().add_run().add_break(WD_BREAK.PAGE)
        authored.add_paragraph("P6-PREVIEW-OLD")
        authored.add_paragraph("")
        authored.add_paragraph("Phase Six Manager")
        authored.save(working)
        word_pids.append(_word_save(working))
        _dav_put(db, session, working.read_bytes())
        preview_old = word_book_service.render_session_preview(
            db, book_id=info.book_id, converter=_real_dispatch_ex_converter
        )
        shutil.copy2(preview_old, evidence_dir / "preview-old.pdf")
        preview_old_text = _pdf_text(preview_old)
        assert "P6-PREVIEW-OLD" in preview_old_text
        assert "P6-PREVIEW-NEW" not in preview_old_text

        changed = DocxFile(working)
        changed.add_paragraph("P6-PREVIEW-NEW")
        changed.save(working)
        word_pids.append(_word_save(working))
        _dav_put(db, session, working.read_bytes())
        source_manifest = _manifest(working)
        shutil.copy2(working, evidence_dir / "authored-source.docx")
        preview_new = word_book_service.render_session_preview(
            db, book_id=info.book_id, converter=_real_dispatch_ex_converter
        )
        shutil.copy2(preview_new, evidence_dir / "preview-new.pdf")
        preview_new_text = _pdf_text(preview_new)
        assert "P6-PREVIEW-NEW" in preview_new_text
        assert _sha256(evidence_dir / "preview-old.pdf") != _sha256(
            evidence_dir / "preview-new.pdf"
        )

        book = word_book_service.finish_word_session(
            db, user=user, book_id=info.book_id, converter=_real_dispatch_ex_converter
        )
        version = db.scalar(
            select(BookVersion)
            .where(BookVersion.book_id == book.id)
            .order_by(BookVersion.version_no.desc())
        )
        assert version is not None and version.document_id is not None and version.fields == {}
        row = db.get(Document, version.document_id)
        assert row is not None and row.docx_path
        finished = Path(row.docx_path)
        if not finished.is_absolute():
            finished = settings.data_dir / finished
        finished_manifest = _manifest(finished)
        assert finished_manifest["sha256"] == source_manifest["sha256"]
        for key in (
            "paragraphs",
            "runs",
            "paragraph_bidi",
            "tables",
            "table_xml",
            "headers",
            "footers",
            "media",
            "zip_members",
            "drawing_count",
            "anchor_count",
            "section_xml",
            "relationships",
        ):
            assert finished_manifest[key] == source_manifest[key]
        assert "P6-AUTHORED-CONTENT-20260905" in finished_manifest["paragraphs"]
        assert "P6-PREVIEW-OLD" in finished_manifest["paragraphs"]
        assert "P6-PREVIEW-NEW" in finished_manifest["paragraphs"]
        assert not working.exists()
        shutil.copy2(finished, evidence_dir / "authored-finished.docx")

        artifact = document_service.render_signed_artifact(
            db,
            new_signature=True,
            version=version,
            signer_signature_path=str(signature),
            signer_names=("Phase Six Manager", "مدير المرحلة السادسة"),
            converter=_real_dispatch_ex_converter,
        )
        signed = artifact.conversion.pdf_path
        assert signed is not None and signed.suffix.lower() == ".pdf"
        signed_docx = artifact.docx_path
        assert signed_docx.is_file()
        signed_manifest = _manifest(signed_docx)
        for key in ("tables", "table_xml", "headers", "footers", "section_xml"):
            assert signed_manifest[key] == source_manifest[key]
        for media_name, media_hash in dict(source_manifest["media"]).items():
            assert dict(signed_manifest["media"])[media_name] == media_hash
        assert signed_manifest["drawing_count"] == int(source_manifest["drawing_count"]) + 1
        assert signed_manifest["anchor_count"] == int(source_manifest["anchor_count"]) + 1
        assert "Phase Six Manager" in signed_manifest["paragraphs"]
        shutil.copy2(signed_docx, evidence_dir / "authored-signed.docx")

    shutil.copy2(leave_docx, evidence_dir / "leave.docx")
    shutil.copy2(leave_pdf, evidence_dir / "leave.pdf")
    shutil.copy2(signed, evidence_dir / "authored-signed.pdf")
    _copy_pdf_pages(leave_pdf, evidence_dir / "pages", "leave")
    _copy_pdf_pages(signed, evidence_dir / "pages", "signed")
    _copy_pdf_pages(evidence_dir / "preview-old.pdf", evidence_dir / "pages", "preview-old")
    _copy_pdf_pages(evidence_dir / "preview-new.pdf", evidence_dir / "pages", "preview-new")
    (evidence_dir / "word-smoke.json").write_text(
        json.dumps(
            {
                "converter_adapter": "word_pdf.convert",
                "converter_claim": "production DispatchEx Word, warm per process",
                "default_chain_verified": False,
                "process_pool_verified": False,
                "word_pids": word_pids,
                "dispatch_ex_conversion_sources": _CONVERSION_SOURCES,
                "leave_docx_sha256": _sha256(leave_docx),
                "leave_pdf_sha256": _sha256(leave_pdf),
                "leave_manifest": leave_manifest,
                "authored_source_manifest": source_manifest,
                "finished_manifest": finished_manifest,
                "signed_manifest": signed_manifest,
                "preview_old_sha256": _sha256(evidence_dir / "preview-old.pdf"),
                "preview_new_sha256": _sha256(evidence_dir / "preview-new.pdf"),
                "signed_pdf_sha256": _sha256(signed),
            },
            ensure_ascii=False,
            indent=2,
            sort_keys=True,
        ),
        encoding="utf-8",
    )


@pytest.mark.skipif(sys.platform != "win32", reason="requires Microsoft Word on Windows")
def test_signature_placement_word_smoke(monkeypatch: pytest.MonkeyPatch) -> None:
    """Isolated Word-COM proof of the measurement/movement engine
    (approval-signature-placement plan §6/verification item 1&4): a real
    generated signed document, measured and moved through the actual
    isolated worker (`_pdf_executor.measure_signature_position` /
    `move_signature_position`), landing within 1 point of the requested
    normalized position with fixed physical size and unchanged page count —
    never a build/typecheck-only stand-in for this proof."""
    if os.environ.get("GSSG_RUN_WORD_ARTIFACT_SMOKE") != "1":
        pytest.skip("set GSSG_RUN_WORD_ARTIFACT_SMOKE=1 for the isolated Word gate")
    evidence_dir = Path(os.environ["GSSG_WORD_EVIDENCE_DIR"]).resolve(strict=True)
    settings = get_settings()
    assert settings.data_dir.resolve() != Path("C:/Users/Admin/sentinel/data").resolve()
    assert settings.data_dir.resolve() != Path("C:/Users/GSSG/projects/sentinel/data").resolve()

    # Real Word conversion inside this single pytest call is fine (proven
    # empirically); the process-pool executor's own fork model is what is
    # fragile under pytest, per _pdf_executor's docstring — route through
    # the in-thread path instead.
    monkeypatch.setenv("GSSG_INLINE_PDF", "1")

    signature = evidence_dir / "sig-placement-signature.png"
    image = Image.new("RGBA", (300, 100), (255, 255, 255, 0))
    draw = ImageDraw.Draw(image)
    draw.line([(20, 75), (80, 20), (145, 75), (220, 25), (280, 65)], fill="black", width=6)
    image.save(signature)

    with SessionLocal() as db:
        perm_service.seed_role_defaults(db)
        if db.get(BookCategory, "GS") is None:
            db.add(BookCategory(id="GS", prefix="GS"))
        employee = db.get(Employee, "P6-SIGPLACE-9001")
        if employee is None:
            employee = Employee(
                id="P6-SIGPLACE-9001",
                name_en="Sig Placement Employee",
                name_ar="موظف اختبار الموضع",
            )
            db.add(employee)
        user = db.scalar(select(User).where(User.email == "sigplace-word-smoke@example.invalid"))
        if user is None:
            user = User(
                email="sigplace-word-smoke@example.invalid",
                password_hash="synthetic",
                role="admin",
                status="active",
                display_name="Sig Placement Operator",
                employee_id=employee.id,
            )
            db.add(user)
        manager = db.scalar(select(Manager).where(Manager.name_en == "Sig Placement Manager"))
        if manager is None:
            manager = Manager(
                name_en="Sig Placement Manager",
                name_ar="مدير اختبار الموضع",
                title="مدير الاختبار / Test Manager",
                sig_path=str(signature),
            )
            db.add(manager)
        db.commit()

        result = document_service.generate_document(
            db,
            employee_id=employee.id,
            template_id="Leave Application Form",
            fields={
                "leave_type": "Sick Leave",
                "start_date": "05/09/2026",
                "end_date": "05/09/2026",
                "total_days": 1,
            },
            manager_id=manager.id,
            embed_signature={"manager": True},
            commit=True,
            current_user=user,
            converter=_real_dispatch_ex_converter,
        )
        book = db.get_one(Book, result.book_id)
        version = max(book.versions, key=lambda item: item.version_no)
        assert version.manager_sig_embedded is False
        artifact = document_service.render_signed_artifact(
            db,
            new_signature=True,
            version=version,
            signer_signature_path=str(signature),
            signer_names=("Sig Placement Manager", "مدير اختبار الموضع"),
            converter=_real_dispatch_ex_converter,
        )
        docx_path = artifact.docx_path
        pdf_path = artifact.conversion.pdf_path
        assert pdf_path is not None

        from app.core.signature_layout import inspect_signature_drawings

        drawings = inspect_signature_drawings(docx_path)
        manager_drawings = [d for d in drawings if d.role == "manager"]
        assert len(manager_drawings) == 1
        signature_id = manager_drawings[0].signature_id

        from app.services import _pdf_executor

        layout = _pdf_executor.measure_signature_position(docx_path)
        assert signature_id in layout.drawings
        before = layout.drawings[signature_id]
        assert len(layout.pages) >= 1

        target_page = before.page
        target_x, target_y = 0.15, 0.55
        moved_dest = evidence_dir / "sig-placement-moved.docx"
        after_layout, after_pdf = _pdf_executor.move_signature_position(
            docx_path,
            moved_dest,
            signature_id=signature_id,
            page=target_page,
            x=target_x,
            y=target_y,
            layout=layout,
            before_pdf=pdf_path,
        )

        after_geo = after_layout.drawings[signature_id]
        assert after_geo.page == target_page
        page_info = next(p for p in after_layout.pages if p.page == target_page)
        assert abs(after_geo.x * page_info.width_pt - target_x * page_info.width_pt) <= 1.0
        assert abs(after_geo.y * page_info.height_pt - target_y * page_info.height_pt) <= 1.0
        assert after_geo.width_pt == pytest.approx(before.width_pt, abs=0.5)
        assert after_geo.height_pt == pytest.approx(before.height_pt, abs=0.5)
        # Page count unchanged after the move (validate_move already asserted
        # this internally — reconfirm from the raw PDFs as an outer check).
        with pymupdf.open(pdf_path) as before_pdf_doc, pymupdf.open(after_pdf) as after_pdf_doc:
            assert before_pdf_doc.page_count == after_pdf_doc.page_count
        # Source untouched.
        assert docx_path.is_file()

    shutil.copy2(docx_path, evidence_dir / "sig-placement-source.docx")
    shutil.copy2(pdf_path, evidence_dir / "sig-placement-source.pdf")
    if after_pdf.resolve() != (evidence_dir / "sig-placement-moved.pdf").resolve():
        shutil.copy2(after_pdf, evidence_dir / "sig-placement-moved.pdf")
    _copy_pdf_pages(pdf_path, evidence_dir / "pages", "sig-placement-source")
    _copy_pdf_pages(after_pdf, evidence_dir / "pages", "sig-placement-moved")
    (evidence_dir / "signature-placement-smoke.json").write_text(
        json.dumps(
            {
                "signature_id": signature_id,
                "before": {"page": before.page, "x": before.x, "y": before.y},
                "requested": {"page": target_page, "x": target_x, "y": target_y},
                "after": {"page": after_geo.page, "x": after_geo.x, "y": after_geo.y},
                "source_sha256": _sha256(docx_path),
                "moved_docx_sha256": _sha256(moved_dest),
                "source_pdf_sha256": _sha256(pdf_path),
                "moved_pdf_sha256": _sha256(after_pdf),
            },
            ensure_ascii=False,
            indent=2,
            sort_keys=True,
        ),
        encoding="utf-8",
    )


@pytest.mark.skipif(sys.platform != "win32", reason="requires Microsoft Word on Windows")
def test_initial_approval_signature_word_smoke(
    db_session: Session, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Physical-placement acceptance gate for the signature-placement-repair
    plan §2 restoration: General Book/Security Permit's Word-authored
    approval (``docx_engine._stamp_manager_signing_block``) must FLOAT the
    manager signature in the SAME physical position the pre-feature/
    historical primitive — ``stamp_signature_above_name(...,
    keep_manager_block_together=False)`` — would have put it, not inline
    (the regression this restores). Uses an isolated in-memory DB and
    synthetic users/managers, never the production DB or the module's
    persistent ``SessionLocal`` pattern. Covers a short document and a
    page-boundary-length one."""
    if os.environ.get("GSSG_RUN_WORD_ARTIFACT_SMOKE") != "1":
        pytest.skip("set GSSG_RUN_WORD_ARTIFACT_SMOKE=1 for the isolated Word gate")
    evidence_dir = Path(os.environ["GSSG_WORD_EVIDENCE_DIR"]).resolve(strict=True)
    monkeypatch.setenv("GSSG_DATA_DIR", str(tmp_path))
    get_settings.cache_clear()
    monkeypatch.setenv("GSSG_INLINE_PDF", "1")

    from app.core._docx_helpers import wrap_paragraph_in_bookmark
    from app.core.constants import DEFAULT_MANAGER_NAME, DEFAULT_MANAGER_TITLE
    from app.core.docx_engine import stamp_signature_above_name
    from app.core.signature_layout import inspect_signature_drawings
    from app.services import _pdf_executor

    signature = tmp_path / "sig.png"
    image = Image.new("RGBA", (300, 100), (255, 255, 255, 0))
    draw = ImageDraw.Draw(image)
    draw.line([(20, 75), (80, 20), (145, 75), (220, 25), (280, 65)], fill="black", width=6)
    image.save(signature)

    BODY_LINE = "نرجو الموافقة على أعمال الصيانة العاجلة"

    def _make_source(path: Path, *, page_boundary: bool, with_bookmark: bool) -> None:
        d = DocxFile()
        n_body = 45 if page_boundary else 1
        for _ in range(n_body):
            d.add_paragraph(BODY_LINE)
        sig_gap = d.add_paragraph("")
        d.add_paragraph(DEFAULT_MANAGER_NAME)
        d.add_paragraph(DEFAULT_MANAGER_TITLE)
        if with_bookmark:
            wrap_paragraph_in_bookmark(sig_gap, "GSSG_ManagerSignature")
        d.save(str(path))

    summary: dict[str, object] = {}
    for label, page_boundary, with_bookmark in [
        ("short-fallback", False, False),
        ("short-bookmark", False, True),
        ("boundary-fallback", True, False),
    ]:
        actual_src = tmp_path / f"{label}-actual.docx"
        reference_src = tmp_path / f"{label}-reference.docx"
        _make_source(actual_src, page_boundary=page_boundary, with_bookmark=with_bookmark)
        _make_source(reference_src, page_boundary=page_boundary, with_bookmark=False)

        if db_session.get(BookCategory, "GS") is None:
            db_session.add(BookCategory(id="GS", prefix="GS"))
            db_session.flush()
        book = Book(category_id="GS", ref_number=f"9/9/{label}", subject="word smoke")
        db_session.add(book)
        db_session.flush()
        doc_row = Document(
            template_id="General Book",
            ref_number=book.ref_number,
            docx_path=str(actual_src),
            submission_id=f"word-smoke-{label}",
            role="primary",
        )
        db_session.add(doc_row)
        db_session.flush()
        version = BookVersion(
            book_id=book.id,
            version_no=1,
            trigger="initial",
            status="none",
            template_id="General Book",
            fields={},
            document_id=doc_row.id,
        )
        db_session.add(version)
        db_session.commit()

        artifact = document_service.render_signed_artifact(
            db_session,
            new_signature=True,
            version=version,
            signer_signature_path=str(signature),
            converter=_real_dispatch_ex_converter,
        )
        actual_docx = artifact.docx_path
        assert artifact.conversion.status == "success"
        actual_pdf = artifact.conversion.pdf_path
        assert actual_pdf is not None

        assert stamp_signature_above_name(
            reference_src,
            str(signature),
            [DEFAULT_MANAGER_NAME],
            size_mm=32.0,
            boldness=1,
            keep_manager_block_together=False,
        )
        reference_pdf = _real_dispatch_ex_converter(reference_src)
        assert reference_pdf is not None

        with pymupdf.open(actual_pdf) as ap, pymupdf.open(reference_pdf) as rp:
            assert ap.page_count == rp.page_count  # no new page pushed by insertion

        actual_drawings = [
            d for d in inspect_signature_drawings(actual_docx) if d.role == "manager"
        ]
        assert len(actual_drawings) == 1  # one marked manager signature, one slot
        reference_drawings = [
            d for d in inspect_signature_drawings(reference_src) if d.role == "manager"
        ]
        assert len(reference_drawings) == 1

        actual_layout = _pdf_executor.measure_signature_position(actual_docx)
        reference_layout = _pdf_executor.measure_signature_position(reference_src)
        actual_geo = actual_layout.drawings[actual_drawings[0].signature_id]
        reference_geo = reference_layout.drawings[reference_drawings[0].signature_id]

        assert actual_geo.page == reference_geo.page
        page_a = next(p for p in actual_layout.pages if p.page == actual_geo.page)
        page_r = next(p for p in reference_layout.pages if p.page == reference_geo.page)
        x_delta = abs(actual_geo.x * page_a.width_pt - reference_geo.x * page_r.width_pt)
        y_delta = abs(actual_geo.y * page_a.height_pt - reference_geo.y * page_r.height_pt)
        assert x_delta <= 1.0
        assert y_delta <= 1.0
        assert actual_geo.width_pt == pytest.approx(reference_geo.width_pt, abs=1.0)
        assert actual_geo.height_pt == pytest.approx(reference_geo.height_pt, abs=1.0)

        # Surrounding body text lands at the same physical position too —
        # proof the insertion caused no reflow (the inline-image regression).
        with pymupdf.open(actual_pdf) as ap, pymupdf.open(reference_pdf) as rp:
            a_page = ap[actual_geo.page - 1]
            r_page = rp[reference_geo.page - 1]
            for needle in (DEFAULT_MANAGER_NAME, DEFAULT_MANAGER_TITLE):
                a_rects = a_page.search_for(needle)
                r_rects = r_page.search_for(needle)
                assert a_rects and r_rects
                assert abs(a_rects[0].x0 - r_rects[0].x0) <= 1.0
                assert abs(a_rects[0].y0 - r_rects[0].y0) <= 1.0

        summary[label] = {
            "page_boundary": page_boundary,
            "with_bookmark": with_bookmark,
            "page": actual_geo.page,
            "actual": {"x": actual_geo.x, "y": actual_geo.y},
            "reference": {"x": reference_geo.x, "y": reference_geo.y},
            "x_delta_pt": x_delta,
            "y_delta_pt": y_delta,
        }
        shutil.copy2(actual_pdf, evidence_dir / f"initial-approval-{label}-actual.pdf")
        shutil.copy2(reference_pdf, evidence_dir / f"initial-approval-{label}-reference.pdf")

    (evidence_dir / "initial-approval-signature-smoke.json").write_text(
        json.dumps(summary, ensure_ascii=False, indent=2, sort_keys=True),
        encoding="utf-8",
    )


def test_pdf_executor_reaps_wedged_worker_on_timeout(monkeypatch: pytest.MonkeyPatch) -> None:
    """A conversion that times out must kill the wedged worker (its Word dies
    with the worker's job, see test_word_dies_with_its_worker) and rebuild the
    singleton pool — otherwise the one worker slot stays wedged forever and
    every later conversion, for every document, times out too. This is a
    pure mock: no real Word/subprocess involved, runs on any platform."""
    from concurrent.futures import Future

    from app.services import _pdf_executor

    monkeypatch.delenv("GSSG_INLINE_PDF", raising=False)
    monkeypatch.setattr(_pdf_executor, "_executor", None)
    monkeypatch.setattr(_pdf_executor.sys, "platform", "win32")

    killed: list[list[str]] = []
    monkeypatch.setattr(_pdf_executor.subprocess, "run", lambda cmd, **kwargs: killed.append(cmd))

    class _FakeExecutor:
        def __init__(self, pid: int) -> None:
            self._processes = {pid: object()}
            self.shutdown_calls: list[tuple[bool, bool]] = []

        def submit(self, fn: object, *args: object, **kwargs: object) -> Future[object]:
            fut: Future[object] = Future()
            fut.set_exception(TimeoutError())
            return fut

        def shutdown(self, *, wait: bool, cancel_futures: bool) -> None:
            self.shutdown_calls.append((wait, cancel_futures))

    pools = [_FakeExecutor(4242), _FakeExecutor(9999)]
    built = iter(pools)
    monkeypatch.setattr(_pdf_executor, "ProcessPoolExecutor", lambda max_workers: next(built))

    with pytest.raises(TimeoutError):
        _pdf_executor.convert_docx_to_pdf(Path("dummy.docx"))

    # the wedged worker was killed via taskkill
    assert killed == [["taskkill", "/T", "/F", "/PID", "4242"]]
    assert pools[0].shutdown_calls == [(False, True)]
    assert _pdf_executor._executor is None  # singleton dropped, not left wedged

    # the next call builds a fresh pool instead of reusing the wedged one
    second = _pdf_executor.get_executor()
    assert second is pools[1]
    assert second is not pools[0]


@pytest.mark.skipif(sys.platform != "win32", reason="requires Microsoft Word on Windows")
def test_word_dies_with_its_worker(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """DCOM starts WINWORD.EXE under svchost, so killing the worker process
    (the executor's timeout path) only kills Word because ``word_pdf`` binds
    it to the worker's kill-on-close job. Closing that job — exactly what a
    killed worker's exit does — must take the warm Word down with it; before
    the fix a reaped worker left a hidden Word running forever."""
    if os.environ.get("GSSG_RUN_WORD_ARTIFACT_SMOKE") != "1":
        pytest.skip("set GSSG_RUN_WORD_ARTIFACT_SMOKE=1 for the isolated Word gate")
    import win32event

    from app.core import word_pdf

    monkeypatch.setattr(word_pdf, "_warm", None)
    monkeypatch.setattr(word_pdf, "_job", None)
    src = tmp_path / "book.docx"
    shutil.copy2(Path(__file__).parents[1] / "templates" / "GSSG-GS_300-003_General_Book.docx", src)

    assert word_pdf.convert(src) is not None
    assert word_pdf._warm is not None
    _word, word_process = word_pdf._warm
    assert word_process is not None, "Word was not bound to the worker job"

    word_pdf._job.Close()
    assert win32event.WaitForSingleObject(word_process, 15_000) == win32event.WAIT_OBJECT_0
