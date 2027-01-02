"""TDD: Task 6 — classifications list + word-session route + BookRead additions.

RED → implement → GREEN.
"""

from __future__ import annotations

import secrets
from datetime import timedelta
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import Session, sessionmaker

from app.api.deps import get_current_user
from app.api.errors import AppError
from app.db import session as session_mod
from app.db.models import Base, Book, BookCategory, BookVersion, Document, User, UserPermission
from app.db.session import attach_sqlite_pragmas, get_db
from app.main import create_app
from app.services import perm_service

# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------


@pytest.fixture()
def api_db(monkeypatch, tmp_path) -> Session:
    db_file = tmp_path / "routes.db"
    eng = create_engine(
        f"sqlite:///{db_file}",
        future=True,
        connect_args={"check_same_thread": False},
    )
    attach_sqlite_pragmas(eng, wal=False)
    Base.metadata.create_all(eng)
    TestSession = sessionmaker(bind=eng, autoflush=False, expire_on_commit=False, future=True)
    monkeypatch.setattr(session_mod, "engine", eng)
    monkeypatch.setattr(session_mod, "SessionLocal", TestSession)
    db = TestSession()
    perm_service.seed_role_defaults(db)
    yield db
    db.close()
    eng.dispose()


def _make_user(db: Session, role: str = "operator", email: str | None = None) -> User:
    u = User(
        email=email or f"{secrets.token_hex(4)}@test.ae",
        password_hash="x",
        role=role,
        status="active",
    )
    db.add(u)
    db.commit()
    db.refresh(u)
    return u


def _client(db: Session, user: User, monkeypatch, tmp_path: Path) -> TestClient:
    """Build a test client wired to db + user, with settings pointing at tmp_path."""
    from app.config import Settings
    from app.services import word_book_service

    settings = Settings(
        data_dir=tmp_path / "data",
        templates_dir=tmp_path / "templates",
    )
    # One template for every General Book — classified or not
    (tmp_path / "templates").mkdir(parents=True, exist_ok=True)
    _write_minimal_docx(tmp_path / "templates" / "GSSG-GS_300-003_General_Book.docx")

    monkeypatch.setattr(word_book_service, "get_settings", lambda: settings)

    app = create_app()
    app.dependency_overrides[get_db] = lambda: db
    app.dependency_overrides[get_current_user] = lambda: user
    return TestClient(app, raise_server_exceptions=True)


def _write_minimal_docx(path: Path) -> None:
    import docx as _docx

    doc = _docx.Document()
    doc.add_paragraph("{{ subject }}")
    doc.add_paragraph("{{ body }}")
    doc.add_paragraph("{{ recipient_name }}")
    doc.add_paragraph("{{ cc }}")
    doc.add_paragraph("{{ manager_name }}")
    doc.add_paragraph("{{ manager_title }}")
    doc.add_paragraph("{{ submitter_g }}")
    doc.add_paragraph("{{ date }}")
    doc.save(str(path))


def _write_retokenizable_docx(path: Path) -> None:
    """Full token set accepted by retokenize_general_book (superset of _write_minimal_docx)."""
    import docx as _docx

    doc = _docx.Document()
    doc.add_paragraph("{%p if ref %}")
    doc.add_paragraph("الرقم: {{ ref }}")
    doc.add_paragraph("{%p endif %}")
    doc.add_paragraph("التاريخ: {{ date }}")
    doc.add_paragraph("السيد / {{ recipient_name }}")
    doc.add_paragraph("الموضوع: {{ subject }}")
    doc.add_paragraph("{{ body }}")
    doc.add_paragraph("{{ cc }}")
    doc.add_paragraph("{{ manager_name }}")
    doc.add_paragraph("{{ manager_title }}")
    doc.add_paragraph("{{ submitter_g }}")
    doc.save(str(path))


def _seed_gs(db: Session) -> None:
    if db.get(BookCategory, "GS") is None:
        db.add(BookCategory(id="GS", prefix="GS"))
        db.commit()


# ---------------------------------------------------------------------------
# GET /books/classifications
# ---------------------------------------------------------------------------


def test_classification_catalog_returns_unique_bilingual_entries(api_db, monkeypatch, tmp_path):
    user = _make_user(api_db)
    c = _client(api_db, user, monkeypatch, tmp_path)
    resp = c.get("/api/v1/books/classifications")
    assert resp.status_code == 200, resp.text
    items = resp.json()["items"]
    by_code = {item["code"]: item for item in items}
    assert len(items) == len(by_code) == 15
    assert "15/1" in by_code
    permit = by_code["5/1"]
    assert permit["tab"] == 5
    assert permit["name_ar"] == "التصاريح الأمنية"
    assert permit["name_en"] and "unit_ar" in permit


def test_classifications_requires_auth(api_db):
    """No session cookie → get_current_user raises 401."""
    app = create_app()
    app.dependency_overrides[get_db] = lambda: api_db
    # No get_current_user override — real dependency runs, no cookie → 401.
    c = TestClient(app, raise_server_exceptions=True)
    resp = c.get("/api/v1/books/classifications")
    assert resp.status_code == 401


# ---------------------------------------------------------------------------
# POST /books/word-sessions
# ---------------------------------------------------------------------------


def test_post_word_session_returns_201(api_db, monkeypatch, tmp_path):
    _seed_gs(api_db)
    user = _make_user(api_db, role="manager")
    c = _client(api_db, user, monkeypatch, tmp_path)
    resp = c.post(
        "/api/v1/books/word-sessions",
        json={"classification_code": "5/1", "subject": "Security permit test"},
    )
    assert resp.status_code == 201, resp.text
    body = resp.json()
    assert body["word_url"].startswith("ms-word:ofe|u|")
    assert body["book_id"] is not None
    assert body["ref_number"]
    assert body["token"]
    assert body["filename"].endswith(".docx")
    assert body["dav_url"]


def test_post_word_session_no_classification_rejected(api_db, monkeypatch, tmp_path):
    """Every book's ref comes from the classified register — no classification,
    no book (422 CLASSIFICATION_REQUIRED)."""
    _seed_gs(api_db)
    user = _make_user(api_db, role="manager")
    c = _client(api_db, user, monkeypatch, tmp_path)
    resp = c.post(
        "/api/v1/books/word-sessions",
        json={"classification_code": None, "subject": "Plain book"},
    )
    assert resp.status_code == 422, resp.text
    assert resp.json()["error"]["code"] == "CLASSIFICATION_REQUIRED"


def test_post_word_session_requires_books_create(api_db, monkeypatch, tmp_path):
    """Plain operator (no books.create) → 403 — creating a book is a create."""
    _seed_gs(api_db)
    user = _make_user(api_db, role="operator")
    c = _client(api_db, user, monkeypatch, tmp_path)
    resp = c.post(
        "/api/v1/books/word-sessions",
        json={"classification_code": "5/1", "subject": "Should fail"},
    )
    assert resp.status_code == 403, resp.text
    assert resp.json()["error"]["details"]["capability"] == "books.create"


def test_whoever_may_create_writes_only_the_papers_they_created(api_db, monkeypatch, tmp_path):
    _seed_gs(api_db)
    user = _make_user(api_db, role="operator")
    perm_service.set_user_override(api_db, user.id, "books.create", "grant")
    client = _client(api_db, user, monkeypatch, tmp_path)
    url = "/api/v1/books/word-sessions"
    body = {"classification_code": "5/1", "subject": "Mine"}
    created = client.post(url, json=body)
    assert created.status_code == 201, created.text
    own = created.json()["book_id"]
    assert client.get(f"/api/v1/books/{own}/word-sessions").status_code == 200
    assert not perm_service.has_capability(api_db, user, "books.edit")

    foreign = Book(
        category_id="GS",
        ref_number="1/5/1/GSSG/900",
        classification_code="5/1",
        created_by_user_id=_make_user(api_db, role="manager").id,
    )
    api_db.add(foreign)
    api_db.commit()
    refused = client.post(f"/api/v1/books/{foreign.id}/word-sessions")
    assert refused.status_code == 403, refused.text


def test_creating_papers_brings_the_own_paper_rules(api_db, monkeypatch, tmp_path):
    from app.services import book_service

    _seed_gs(api_db)
    user = _make_user(api_db, role="operator")
    assert not book_service.may_author(api_db, user)
    assert not book_service.signs_only_own_reports(api_db, user)
    perm_service.set_user_override(api_db, user.id, "books.create", "grant")
    assert book_service.may_author(api_db, user)
    # The permissions page must show only what an administrator switched on.
    assert not perm_service.has_capability(api_db, user, "books.author")
    client = _client(api_db, user, monkeypatch, tmp_path)
    assert "books.author" in client.get("/api/v1/auth/me/capabilities").json()
    # Attaching later would alter a signed paper of their own without a new approval.
    with pytest.raises(AppError):
        book_service.require_included_papers_access(api_db, user)
    report = {"subject": "s", "signer_employee_id": "G1"}
    refused = client.post("/api/v1/books/word-sessions", json=report)
    assert refused.status_code in (403, 409), refused.text
    rendered = client.post(
        "/api/v1/documents/generate",
        json={"template_id": "Report", "employee_id": None, "fields": {}},
    )
    assert rendered.json()["error"]["code"] == "REPORT_WORD_ONLY"


def test_denied_author_is_refused_before_a_number_is_reserved(api_db, monkeypatch, tmp_path):
    _seed_gs(api_db)
    user = _make_user(api_db, role="operator")
    perm_service.set_user_override(api_db, user.id, "books.create", "grant")
    perm_service.set_user_override(api_db, user.id, "books.author", "deny")
    client = _client(api_db, user, monkeypatch, tmp_path)
    refused = client.post(
        "/api/v1/books/word-sessions", json={"classification_code": "5/1", "subject": "No"}
    )
    assert refused.status_code == 403, refused.text
    assert refused.json()["error"]["details"]["capability"] == "books.edit"
    assert api_db.query(Book).count() == 0
    # The UI hides what would be refused, and a Report cannot go round Word instead.
    assert "books.author" not in client.get("/api/v1/auth/me/capabilities").json()
    rendered = client.post(
        "/api/v1/documents/generate",
        json={"template_id": "Report", "employee_id": None, "fields": {}},
    )
    assert rendered.json()["error"]["code"] == "REPORT_WORD_ONLY"


def test_a_temporary_grant_does_not_erase_a_denied_author(api_db):
    from app.core.clock import utcnow
    from app.services import book_service

    user = _make_user(api_db, role="operator")
    perm_service.set_user_override(api_db, user.id, "books.create", "grant")
    perm_service.set_user_override(api_db, user.id, "books.author", "deny")
    until = utcnow() + timedelta(hours=1)
    perm_service.set_user_override(api_db, user.id, "books.author", "grant", expires_at=until)
    assert book_service.may_author(api_db, user)
    row = api_db.get(UserPermission, (user.id, "books.author"))
    row.expires_at = utcnow() - timedelta(minutes=1)
    perm_service.commit_overrides(api_db, user.id)
    assert not book_service.may_author(api_db, user)
    # The permissions page says so at once, not only after the sweep.
    assert perm_service.get_user_overrides(api_db, user.id)["books.author"] == "deny"
    perm_service.sweep_expired_grants(api_db)
    assert not book_service.may_author(api_db, user)


# ---------------------------------------------------------------------------
# BookRead additions: is_draft + classification_code + edit_session
# ---------------------------------------------------------------------------


def test_book_read_draft_fields(api_db, monkeypatch, tmp_path):
    """New word-session book has is_draft=True, classification_code set, edit_session set."""
    _seed_gs(api_db)
    user = _make_user(api_db, role="manager")
    c = _client(api_db, user, monkeypatch, tmp_path)

    # Create a word-session book
    create_resp = c.post(
        "/api/v1/books/word-sessions",
        json={"classification_code": "5/1", "subject": "Draft test"},
    )
    assert create_resp.status_code == 201, create_resp.text
    book_id = create_resp.json()["book_id"]

    # Fetch via GET /books/{id}
    # Need books.view permission — give user admin role which has all caps
    admin_user = _make_user(api_db, role="admin", email="admin@test.ae")
    c2 = _client(api_db, admin_user, monkeypatch, tmp_path)
    detail = c2.get(f"/api/v1/books/{book_id}").json()

    assert detail["is_draft"] is True
    assert detail["classification_code"] == "5/1"
    assert detail["voided_at"] is None
    assert detail["sms"] == []
    assert detail["edit_session"] is not None
    assert detail["edit_session"]["user_id"] == user.id
    assert detail["edit_session"]["state"] == "active"


def test_word_draft_save_visible_without_other_records_access(api_db, monkeypatch, tmp_path):
    _seed_gs(api_db)
    user = _make_user(api_db, role="manager")
    api_db.add(
        UserPermission(user_id=user.id, capability="books.servicerecords.other", effect="deny")
    )
    api_db.commit()
    client = _client(api_db, user, monkeypatch, tmp_path)
    created = client.post(
        "/api/v1/books/word-sessions",
        json={"classification_code": "5/1", "subject": "Disposable draft"},
    )
    assert created.status_code == 201, created.text
    session = created.json()
    status_url = f"/api/v1/books/{session['book_id']}/word-sessions/status"
    assert client.get(status_url).json() == {"last_put_at": None}
    saved = client.put(
        f"/dav/{session['token']}/{session['filename']}",
        content=b"PK-saved",
    )
    assert saved.status_code == 204
    status = client.get(status_url)
    assert status.status_code == 200
    assert status.json()["last_put_at"] is not None
    assert set(status.json()) == {"last_put_at"}

    detail = client.get(f"/api/v1/books/{session['book_id']}")
    assert detail.status_code == 200, detail.text
    assert detail.json()["edit_session"]["last_put_at"] is not None
    assert detail.json()["service_id"] == "General Book"
    listed = client.get("/api/v1/books", params={"service_id": "General Book"})
    assert listed.status_code == 200
    assert session["book_id"] in [book["id"] for book in listed.json()["items"]]
    facets = client.get("/api/v1/books/facets")
    assert facets.status_code == 200
    assert [(s["id"], s["count"]) for s in facets.json()["services"]] == [("General Book", 1)]


def test_book_version_omits_pdf_url_when_document_has_no_pdf(api_db, monkeypatch, tmp_path):
    _seed_gs(api_db)
    book = Book(category_id="GS", ref_number="GS-NO-PDF", subject="DOCX only")
    document = Document(
        template_id="general-book",
        ref_number=book.ref_number,
        docx_path="documents/only.docx",
        pdf_path=None,
        submission_id="no-pdf",
    )
    api_db.add_all([book, document])
    api_db.flush()
    book_version = BookVersion(
        book_id=book.id,
        version_no=1,
        document_id=document.id,
        template_id=document.template_id,
    )
    api_db.add(book_version)
    api_db.commit()

    admin_user = _make_user(api_db, role="admin", email="admin_no_pdf@test.ae")
    client = _client(api_db, admin_user, monkeypatch, tmp_path)
    response = client.get(f"/api/v1/books/{book.id}")

    assert response.status_code == 200, response.text
    version = response.json()["versions"][-1]
    assert version["docx_url"] is not None
    assert version["pdf_url"] is None

    book.approval_state = "approved"
    book_version.status = "approved"
    book_version.signed_pdf_path = "book_attachments/signed-v1.pdf"
    api_db.commit()
    signed_pdf_version = client.get(f"/api/v1/books/{book.id}").json()["versions"][-1]
    assert signed_pdf_version["pdf_url"] is None
    assert signed_pdf_version["signed_pdf_url"] is not None

    book_version.signed_pdf_path = "documents/signed-v1.docx"
    api_db.commit()
    signed_docx_version = client.get(f"/api/v1/books/{book.id}").json()["versions"][-1]
    assert signed_docx_version["pdf_url"] is None
    assert signed_docx_version["signed_pdf_url"] is None


def test_list_books_batches_edit_sessions(api_db, monkeypatch, tmp_path):
    """GET /books returns correct is_draft + edit_session for each row via batch load.

    Two word-session books created by the same user (both get active sessions).
    List must show edit_session populated for both, is_draft True for both.
    """
    _seed_gs(api_db)
    admin_user = _make_user(api_db, role="admin", email="admin_batch@test.ae")
    c = _client(api_db, admin_user, monkeypatch, tmp_path)

    ids = []
    for code, subject in (("3/1", "Batch book A"), ("5/1", "Batch book B")):
        r = c.post(
            "/api/v1/books/word-sessions",
            json={"classification_code": code, "subject": subject},
        )
        assert r.status_code == 201, r.text
        ids.append(r.json()["book_id"])

    resp = c.get("/api/v1/books")
    assert resp.status_code == 200, resp.text
    items = {item["id"]: item for item in resp.json()["items"]}

    for book_id in ids:
        assert book_id in items, f"book {book_id} missing from list"
        row = items[book_id]
        assert row["is_draft"] is True
        assert row["edit_session"] is not None
        assert row["edit_session"]["state"] == "active"


# ---------------------------------------------------------------------------
# Fixtures for template routes
# ---------------------------------------------------------------------------


@pytest.fixture()
def finished_word_book(api_db, monkeypatch, tmp_path):
    """A finished General Book (BookVersion + Document on disk) via api_db."""
    # Fixture user != request user: save-as-template deliberately does not check book ownership (books.templates is the gate).
    from datetime import UTC, datetime

    from app.config import Settings
    from app.db.models import BookEditSession, User
    from app.services import book_template_service, word_book_service

    _seed_gs(api_db)

    settings = Settings(
        data_dir=tmp_path / "data",
        templates_dir=tmp_path / "templates",
    )
    (tmp_path / "templates").mkdir(parents=True, exist_ok=True)
    # Use the full token set required by retokenize_general_book (needs {{ date }})
    _write_retokenizable_docx(tmp_path / "templates" / "GSSG-GS_300-003_General_Book.docx")
    monkeypatch.setattr(word_book_service, "get_settings", lambda: settings)

    # Point template library at an isolated tmp dir
    tpl_lib = tmp_path / "tpl_lib"
    tpl_lib.mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr(book_template_service, "templates_dir", lambda: tpl_lib)

    user = User(email="tpl_route@test.ae", password_hash="x", status="active")
    api_db.add(user)
    api_db.commit()
    api_db.refresh(user)

    info = word_book_service.create_word_book(
        api_db,
        user=user,
        classification_code="5/1",
        recipient_id=None,
        subject="Template route test book",
        cc=None,
        manager_id=None,
    )
    edit_session = api_db.query(BookEditSession).filter_by(book_id=info.book_id).one()
    edit_session.last_put_at = datetime.now(UTC).replace(tzinfo=None)
    api_db.commit()
    return word_book_service.finish_word_session(api_db, user=user, book_id=info.book_id)


def _admin_client(api_db, monkeypatch, tmp_path):
    """books.write-capable client (admin role)."""
    user = _make_user(api_db, role="admin", email=f"adm_{id(tmp_path)}@test.ae")
    return _client(api_db, user, monkeypatch, tmp_path), user


def _plain_client(api_db, monkeypatch, tmp_path):
    """No books write caps (operator role)."""
    user = _make_user(api_db, role="operator", email=f"op_{id(tmp_path)}@test.ae")
    return _client(api_db, user, monkeypatch, tmp_path), user


# ---------------------------------------------------------------------------
# GET /books/word-templates
# ---------------------------------------------------------------------------


def test_list_word_templates_empty(api_db, monkeypatch, tmp_path):
    from app.services import book_template_service

    tpl_lib = tmp_path / "tpl_lib"
    tpl_lib.mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr(book_template_service, "templates_dir", lambda: tpl_lib)

    c, _ = _admin_client(api_db, monkeypatch, tmp_path)
    r = c.get("/api/v1/books/word-templates")
    assert r.status_code == 200
    assert r.json() == []


def test_list_word_templates_requires_books_edit(api_db, monkeypatch, tmp_path):
    """Template reads are composer-level (books.edit); operator lacks it."""
    from app.services import book_template_service

    tpl_lib = tmp_path / "tpl_lib"
    tpl_lib.mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr(book_template_service, "templates_dir", lambda: tpl_lib)

    c, _ = _plain_client(api_db, monkeypatch, tmp_path)
    r = c.get("/api/v1/books/word-templates")
    assert r.status_code == 403


# ---------------------------------------------------------------------------
# POST /books/{book_id}/save-as-template
# ---------------------------------------------------------------------------


def test_save_as_template_bad_name_422(api_db, monkeypatch, tmp_path, finished_word_book):
    c, _ = _admin_client(api_db, monkeypatch, tmp_path)
    r = c.post(
        f"/api/v1/books/{finished_word_book.id}/save-as-template",
        json={"name": "../evil"},
    )
    assert r.status_code == 422
    assert r.json()["error"]["code"] == "TEMPLATE_BAD_NAME"


def test_save_as_template_and_list(api_db, monkeypatch, tmp_path, finished_word_book):
    c, _ = _admin_client(api_db, monkeypatch, tmp_path)
    r = c.post(
        f"/api/v1/books/{finished_word_book.id}/save-as-template",
        json={"name": "قالب المسار"},
    )
    assert r.status_code == 201
    assert r.json()["name"] == "قالب المسار.docx"
    listed = c.get("/api/v1/books/word-templates").json()
    assert [t["name"] for t in listed] == ["قالب المسار.docx"]
