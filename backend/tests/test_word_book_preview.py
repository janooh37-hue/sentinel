"""Live preview of an active Word session's working docx."""

import io
from datetime import UTC, datetime
from pathlib import Path

import pymupdf
import pytest
from docx import Document as DocxFile
from docx.opc.constants import RELATIONSHIP_TYPE as RT
from sqlalchemy.orm import Session

from app.api.errors import AppError
from app.db.models import Book, BookCategory, BookEditSession, User
from app.services import book_template_service, word_book_service


def _pdf(path: Path) -> Path:
    with pymupdf.open() as document:
        document.new_page()
        document.save(path)
    return path


@pytest.fixture
def active_session(db_session: Session, tmp_path: Path) -> tuple[Book, Path]:
    if db_session.get(BookCategory, "GS") is None:
        db_session.add(BookCategory(id="GS", prefix="GS"))
        db_session.flush()
    book = Book(category_id="GS", ref_number="1/11/7", subject="معاينة")
    db_session.add(book)
    db_session.flush()
    working = tmp_path / "editing" / f"book-{book.id}" / "1-11-7.docx"
    working.parent.mkdir(parents=True)
    d = DocxFile()
    d.add_paragraph("معاينة حية")
    d.save(str(working))
    user = User(email="preview@test.ae", password_hash="x", role="admin", status="active")
    db_session.add(user)
    db_session.flush()
    sess = BookEditSession(
        book_id=book.id,
        user_id=user.id,
        token="tok-preview",
        working_path=str(working),
        state="active",
        last_put_at=datetime.now(UTC).replace(tzinfo=None),
    )
    db_session.add(sess)
    db_session.commit()
    return book, working


def test_preview_renders_and_caches(
    db_session: Session,
    active_session: tuple[Book, Path],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    book, _working = active_session
    calls: list[Path] = []

    def fake_convert(src: Path) -> Path:
        calls.append(src)
        out = src.with_suffix(".pdf")
        return _pdf(out)

    monkeypatch.setattr(word_book_service, "convert_docx_to_pdf", fake_convert)
    p1 = word_book_service.render_session_preview(db_session, book_id=book.id)
    assert p1.name == "preview-src.pdf" and p1.read_bytes().startswith(b"%PDF")
    # Second call with unchanged working file: served from cache, no re-convert.
    p2 = word_book_service.render_session_preview(db_session, book_id=book.id)
    assert p2 == p1 and len(calls) == 1


def test_preview_accepts_public_pdf_converter(
    db_session: Session,
    active_session: tuple[Book, Path],
) -> None:
    """The Windows gate can inject its isolated converter through the public seam."""
    book, _working = active_session

    preview = word_book_service.render_session_preview(
        db_session,
        book_id=book.id,
        converter=lambda source: _pdf(source.with_suffix(".pdf")),
    )

    assert preview.name == "preview-src.pdf"
    with pymupdf.open(preview) as document:
        assert document.page_count == 1


def test_preview_regenerates_when_working_file_changes(
    db_session: Session,
    active_session: tuple[Book, Path],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The headline feature: a newer Word save must re-convert (review S6)."""
    import os

    book, working = active_session
    calls: list[Path] = []

    def fake_convert(src: Path) -> Path:
        calls.append(src)
        out = src.with_suffix(".pdf")
        return _pdf(out)

    monkeypatch.setattr(word_book_service, "convert_docx_to_pdf", fake_convert)
    word_book_service.render_session_preview(db_session, book_id=book.id)
    assert len(calls) == 1
    # Simulate a later Word PUT: bump the working file's mtime forward.
    later = working.stat().st_mtime + 10
    os.utime(working, (later, later))
    word_book_service.render_session_preview(db_session, book_id=book.id)
    assert len(calls) == 2


def test_preview_requires_a_save(db_session: Session, active_session: tuple[Book, Path]) -> None:
    book, _ = active_session
    sess = db_session.query(BookEditSession).filter_by(book_id=book.id).one()
    sess.last_put_at = None
    db_session.commit()
    with pytest.raises(AppError) as ei:
        word_book_service.render_session_preview(db_session, book_id=book.id)
    assert ei.value.code == "NO_SAVES_YET"


def test_preview_route_supports_base64(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The pdf.js canvas fetches ?encoding=base64 (text/plain) — the route must honor it."""
    import base64

    from fastapi.testclient import TestClient
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker

    from app.api.deps import get_current_user
    from app.db import session as session_mod
    from app.db.models import Base, User, UserPermission
    from app.db.session import attach_sqlite_pragmas, get_db
    from app.main import create_app
    from app.services import perm_service

    # File-backed DB: TestClient dispatches on a worker thread, so the shared
    # in-memory fixture engine can't be reused here (same pattern as
    # test_book_attachment_manage.api_db).
    monkeypatch.setenv("GSSG_DATA_DIR", str(tmp_path))
    from app.config import get_settings

    get_settings.cache_clear()
    eng = create_engine(
        f"sqlite:///{tmp_path / 't.db'}",
        future=True,
        connect_args={"check_same_thread": False},
    )
    attach_sqlite_pragmas(eng, wal=False)
    Base.metadata.create_all(eng)
    TS = sessionmaker(bind=eng, autoflush=False, expire_on_commit=False, future=True)
    monkeypatch.setattr(session_mod, "engine", eng)
    monkeypatch.setattr(session_mod, "SessionLocal", TS)
    db = TS()
    try:
        perm_service.seed_role_defaults(db)
        db.add(BookCategory(id="GS", prefix="GS"))
        book = Book(
            category_id="GS", ref_number="1/11/8", subject="معاينة", classification_code="GS"
        )
        db.add(book)
        db.flush()
        working = tmp_path / "editing" / f"book-{book.id}" / "1-11-8.docx"
        paper = _pdf(tmp_path / "included.pdf")
        book.merged_attachment_paths = [{"path": paper.name}]
        working.parent.mkdir(parents=True)
        DocxFile().save(str(working))
        db.add(
            BookEditSession(
                book_id=book.id,
                user_id=1,
                token="tok-route",
                working_path=str(working),
                state="active",
                last_put_at=datetime.now(UTC).replace(tzinfo=None),
            )
        )
        user = User(email="mgr@x.ae", password_hash="x", role="admin", status="active")
        db.add(user)
        db.flush()
        db.add(
            UserPermission(user_id=user.id, capability="books.servicerecords.other", effect="deny")
        )
        db.commit()

        def fake_convert(src: Path) -> Path:
            out = src.with_suffix(".pdf")
            return _pdf(out)

        monkeypatch.setattr(word_book_service, "convert_docx_to_pdf", fake_convert)

        app = create_app()
        app.dependency_overrides[get_db] = lambda: db
        app.dependency_overrides[get_current_user] = lambda: user
        client = TestClient(app, raise_server_exceptions=True)

        res = client.get(f"/api/v1/books/{book.id}/word-sessions/preview?encoding=base64")
        assert res.status_code == 200
        assert res.headers["content-type"].startswith("text/plain")
        preview_bytes = base64.b64decode(res.text)
        with pymupdf.open("pdf", preview_bytes) as preview:
            assert preview.page_count == 2
        with pymupdf.open(working.parent / "preview-src.pdf") as letter:
            assert letter.page_count == 1
    finally:
        db.close()
        eng.dispose()
        get_settings.cache_clear()


def test_list_rows_carry_is_word_book(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The Records pane gates the rich 'Continue Draft' on is_word_book — it
    must be correct on LIST rows (versions payload absent there) for BOTH a
    word-authored book (fields={} + document) and a rich one (review F1)."""
    from fastapi.testclient import TestClient
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker

    from app.api.deps import get_current_user
    from app.db import session as session_mod
    from app.db.models import Base, BookVersion, Document, User
    from app.db.session import attach_sqlite_pragmas, get_db
    from app.main import create_app
    from app.services import perm_service

    monkeypatch.setenv("GSSG_DATA_DIR", str(tmp_path))
    from app.config import get_settings

    get_settings.cache_clear()
    eng = create_engine(
        f"sqlite:///{tmp_path / 't.db'}",
        future=True,
        connect_args={"check_same_thread": False},
    )
    attach_sqlite_pragmas(eng, wal=False)
    Base.metadata.create_all(eng)
    TS = sessionmaker(bind=eng, autoflush=False, expire_on_commit=False, future=True)
    monkeypatch.setattr(session_mod, "engine", eng)
    monkeypatch.setattr(session_mod, "SessionLocal", TS)
    db = TS()
    try:
        perm_service.seed_role_defaults(db)
        db.add(BookCategory(id="GS", prefix="GS"))
        db.flush()

        word_book = Book(category_id="GS", ref_number="1/11/21", subject="وورد")
        rich_book = Book(category_id="GS", ref_number="1/11/22", subject="محرر")
        db.add_all([word_book, rich_book])
        db.flush()
        doc = Document(
            template_id="General Book",
            ref_number=word_book.ref_number,
            docx_path=str(tmp_path / "w.docx"),
            submission_id="t-flag",
            role="primary",
        )
        db.add(doc)
        db.flush()
        db.add(
            BookVersion(
                book_id=word_book.id,
                version_no=1,
                trigger="initial",
                status="none",
                template_id="General Book",
                fields={},
                document_id=doc.id,
            )
        )
        db.add(
            BookVersion(
                book_id=rich_book.id,
                version_no=1,
                trigger="initial",
                status="none",
                template_id="General Book",
                fields={"subject": "محرر", "body": "نص"},
            )
        )
        user = User(email="flag@x.ae", password_hash="x", role="admin", status="active")
        db.add(user)
        db.commit()

        app = create_app()
        app.dependency_overrides[get_db] = lambda: db
        app.dependency_overrides[get_current_user] = lambda: user
        client = TestClient(app, raise_server_exceptions=True)

        res = client.get("/api/v1/books")
        assert res.status_code == 200
        by_ref = {b["ref_number"]: b for b in res.json()["items"]}
        assert by_ref["1/11/21"]["is_word_book"] is True
        assert by_ref["1/11/22"]["is_word_book"] is False
    finally:
        db.close()
        eng.dispose()
        get_settings.cache_clear()


def test_preview_unavailable_when_conversion_fails(
    db_session: Session,
    active_session: tuple[Book, Path],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    book, _ = active_session
    monkeypatch.setattr(word_book_service, "convert_docx_to_pdf", lambda p: None)
    with pytest.raises(AppError) as ei:
        word_book_service.render_session_preview(db_session, book_id=book.id)
    assert ei.value.code == "PREVIEW_UNAVAILABLE"


def test_preview_locked_working_file_falls_back_to_last_good_pdf(
    db_session: Session,
    active_session: tuple[Book, Path],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A concurrent Word/DAV lock on the working file during the copy step
    (WinError 32) must degrade like a failed conversion, not propagate as an
    unhandled 500 - this is the actual bug: the copy2 preceding the convert
    call used to sit outside the try/except that guards it."""
    import os
    import shutil

    book, working = active_session
    preview = _pdf(working.parent / "preview-src.pdf")
    original = preview.read_bytes()
    old = working.stat().st_mtime - 10
    os.utime(preview, (old, old))

    def locked_copy2(src: Path, dst: Path) -> None:
        raise PermissionError(
            "[WinError 32] The process cannot access the file because it is "
            "being used by another process"
        )

    monkeypatch.setattr(shutil, "copy2", locked_copy2)

    result = word_book_service.render_session_preview(db_session, book_id=book.id)

    assert result == preview
    assert preview.read_bytes() == original


def test_preview_failed_refresh_preserves_last_complete_pdf(
    db_session: Session,
    active_session: tuple[Book, Path],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A converter that truncates its target cannot destroy the last good preview."""
    import os

    book, working = active_session
    preview = _pdf(working.parent / "preview-src.pdf")
    original = preview.read_bytes()
    old = working.stat().st_mtime - 10
    os.utime(preview, (old, old))

    def truncate(src: Path) -> Path:
        target = src.with_suffix(".pdf")
        target.write_bytes(b"%PDF truncated")
        return target

    monkeypatch.setattr(word_book_service, "convert_docx_to_pdf", truncate)

    result = word_book_service.render_session_preview(db_session, book_id=book.id)

    assert result == preview
    assert preview.read_bytes() == original


def test_preview_rejects_foreign_converter_output_without_mutating_it(
    db_session: Session,
    active_session: tuple[Book, Path],
    tmp_path: Path,
) -> None:
    """Preview accepts only its fixed cache path and never takes ownership elsewhere."""
    book, _working = active_session
    foreign = _pdf(tmp_path / "foreign.pdf")
    foreign_bytes = foreign.read_bytes()
    foreign_mtime = foreign.stat().st_mtime_ns

    with pytest.raises(AppError) as error:
        word_book_service.render_session_preview(
            db_session,
            book_id=book.id,
            converter=lambda _source: foreign,
        )

    assert error.value.code == "PREVIEW_UNAVAILABLE"
    assert foreign.read_bytes() == foreign_bytes
    assert foreign.stat().st_mtime_ns == foreign_mtime
    assert foreign.is_file()
    assert not (_working.parent / "preview-src.pdf").exists()


def test_a_word_save_with_linked_content_is_never_converted(
    db_session: Session,
    active_session: tuple[Book, Path],
) -> None:
    book, working = active_session
    linked = DocxFile()
    linked.part.relate_to(r"file:///\\host\share\x.png", RT.IMAGE, is_external=True)
    linked.save(str(working))
    user = db_session.query(User).filter_by(email="preview@test.ae").one()
    converted: list[Path] = []

    def convert(source: Path) -> Path:
        converted.append(source)
        return _pdf(source.with_suffix(".pdf"))

    with pytest.raises(AppError) as preview:
        word_book_service.render_session_preview(db_session, book_id=book.id, converter=convert)
    with pytest.raises(AppError) as finish:
        word_book_service.finish_word_session(
            db_session, user=user, book_id=book.id, converter=convert
        )
    with pytest.raises(AppError) as template:
        book_template_service._install_template(working, name="linked")

    assert {e.value.code for e in (preview, finish, template)} == {"WORD_EXTERNAL_CONTENT"}
    assert converted == []
    # The session stays open so the person can fix the file in Word.
    session = db_session.query(BookEditSession).filter_by(book_id=book.id).one()
    assert session.state == "active"
    assert working.is_file()


def test_dav_put_during_preview_conversion_leaves_snapshot_cache_stale(
    db_session: Session,
    active_session: tuple[Book, Path],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A real DAV PUT during conversion is visible on the next preview poll."""
    from starlette.requests import Request

    from app.api import dav

    book, working = active_session
    calls = 0
    edited = DocxFile()
    edited.add_paragraph("new Word save")
    buffer = io.BytesIO()
    edited.save(buffer)
    saved = buffer.getvalue()

    def put_saved_bytes() -> int:
        request = Request(
            {
                "type": "http",
                "method": "PUT",
                "path": "/dav/tok-preview/1-11-7.docx",
                "headers": [],
                "query_string": b"",
                "server": ("test", 80),
                "client": ("test", 1),
                "scheme": "http",
            }
        )
        return dav._handle("tok-preview", "1-11-7.docx", request, saved, db_session).status_code

    def convert_with_midflight_put(src: Path) -> Path:
        nonlocal calls
        calls += 1
        if calls == 1:
            assert put_saved_bytes() == 204
        return _pdf(src.with_suffix(".pdf"))

    monkeypatch.setattr(word_book_service, "convert_docx_to_pdf", convert_with_midflight_put)

    first = word_book_service.render_session_preview(db_session, book_id=book.id)
    assert working.read_bytes() == saved
    assert first.stat().st_mtime < working.stat().st_mtime

    word_book_service.render_session_preview(db_session, book_id=book.id)
    assert calls == 2
