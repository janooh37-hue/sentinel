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


def test_build_base_templates_check_flag_missing(tmp_path):
    """check_templates(dir) returns False when files are absent."""
    mod = _import_build_script()
    assert mod.check_templates(tmp_path) is False
