"""TDD: M4-9 Part B — kind tagging on template list, Part A — build_base_templates script."""

from __future__ import annotations

import sys
from pathlib import Path


def test_list_word_templates_api_kind(tmp_path, monkeypatch):
    """GET /books/word-templates propagates kind to the JSON response."""
    import secrets

    from fastapi.testclient import TestClient
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker

    from app.api.deps import get_current_user
    from app.db import session as session_mod
    from app.db.models import Base, User
    from app.db.session import attach_sqlite_pragmas, get_db
    from app.main import create_app
    from app.services import book_template_service, perm_service

    # Minimal in-memory DB
    eng = create_engine("sqlite://", future=True)
    attach_sqlite_pragmas(eng, wal=False)
    Base.metadata.create_all(eng)
    TestSession = sessionmaker(bind=eng, autoflush=False, expire_on_commit=False, future=True)
    monkeypatch.setattr(session_mod, "engine", eng)
    monkeypatch.setattr(session_mod, "SessionLocal", TestSession)
    db = TestSession()
    perm_service.seed_role_defaults(db)

    user = User(
        email=f"{secrets.token_hex(4)}@test.ae",
        password_hash="x",
        role="admin",
        status="active",
    )
    db.add(user)
    db.commit()
    db.refresh(user)

    # Point templates_dir() at tmp_path
    tpl_dir = tmp_path / "book_templates"
    tpl_dir.mkdir()
    monkeypatch.setattr(book_template_service, "templates_dir", lambda: tpl_dir)

    (tpl_dir / "base_text.docx").write_bytes(b"x")
    (tpl_dir / "base_table.docx").write_bytes(b"x")
    (tpl_dir / "custom_foo.docx").write_bytes(b"x")

    app = create_app()
    app.dependency_overrides[get_db] = lambda: db
    app.dependency_overrides[get_current_user] = lambda: user
    client = TestClient(app, raise_server_exceptions=True)

    resp = client.get("/api/v1/books/word-templates")
    assert resp.status_code == 200, resp.text
    by_name = {item["name"]: item["kind"] for item in resp.json()}
    assert by_name["base_text.docx"] == "custom"
    assert by_name["base_table.docx"] == "base"
    assert by_name["custom_foo.docx"] == "custom"


# ---------------------------------------------------------------------------
# Part A tests: build_base_templates script
# ---------------------------------------------------------------------------


def _import_build_script():
    """Import build_base_templates, adding backend/ to sys.path first."""
    backend = Path(__file__).resolve().parents[1]
    if str(backend) not in sys.path:
        sys.path.insert(0, str(backend))
    import importlib

    return importlib.import_module("scripts.build_base_templates")


def test_build_base_templates_creates_valid_table_template(tmp_path):
    mod = _import_build_script()
    mod.build_templates(tmp_path)
    assert not (tmp_path / "base_text.docx").exists()
    assert mod.check_templates(tmp_path) is True


def test_only_the_legacy_builtin_is_refreshed_and_prints_current_stationery(tmp_path, monkeypatch):
    import hashlib

    from docx import Document
    from docx.oxml.ns import qn

    from app.config import Settings
    from app.core.docx_engine import DocxEngine
    from app.services import book_template_service as service

    settings = Settings(data_dir=tmp_path, templates_dir=Path(__file__).parents[1] / "templates")
    monkeypatch.setattr(service, "get_settings", lambda: settings)
    base = service.templates_dir() / "base_table.docx"
    legacy = Document()
    legacy.sections[0].footer.paragraphs[0].text = "{{ submitter_g }}"
    legacy.save(str(base))
    original = base.read_bytes()
    custom = base.with_name("custom.docx")
    custom.write_bytes(original)
    monkeypatch.setattr(service, "_LEGACY_TABLE_SHA256", hashlib.sha256(original).hexdigest())

    service.ensure_submitter_footers()
    assert custom.read_bytes() == original
    assert service.table_schema_for(base.name) == (
        True,
        ["الرقم الوظيفي", "المسمى الوظيفي", "الاسم"],
    )
    out = tmp_path / "letter.docx"
    DocxEngine(settings.templates_dir).fill_general_book_path(
        base,
        {
            "ref": "1/5/141",
            "date": "17-12-2026",
            "recipient_name": "المدير",
            "subject": "تجربة",
            "cc": ["الإدارة"],
            "submitter_g": "G-1234",
            "table_rows": [{"c0": "G-1000", "c1": "حارس", "c2": "موظف"}],
        },
        out,
        sandboxed=True,
    )
    doc = Document(str(out))
    assert doc.tables[0].rows[1].cells[0].text == "G-1000"
    body = "\n".join(p.text for p in doc.paragraphs)
    assert all(value in body for value in ("المدير", "تجربة", "الإدارة"))
    assert "القالب" not in body
    section = doc.sections[0]
    header = "".join(t.text or "" for t in section.first_page_header._element.iter(qn("w:t")))
    assert "*GSSG+17/12/2026+1/5/141*" in header
    for footer in (section.first_page_footer, section.footer):
        text = "".join(t.text or "" for t in footer._element.iter(qn("w:t")))
        assert text.count("G-1234") == 1
        assert "info@protectsecurity.ae" in {
            node.get("descr") for node in footer._element.iter(qn("wp:docPr"))
        }

    doc = Document(str(base))
    doc.add_paragraph("تعديل")
    doc.save(str(base))
    edited = base.read_bytes()
    service.ensure_submitter_footers()
    assert base.read_bytes() == edited


def test_build_base_templates_check_flag_missing(tmp_path):
    """check_templates(dir) returns False when files are absent."""
    mod = _import_build_script()
    assert mod.check_templates(tmp_path) is False
