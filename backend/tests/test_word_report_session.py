"""Report authored in Word — session persistence, create, finish."""

from __future__ import annotations

import struct
import zlib
from pathlib import Path

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import Session, sessionmaker

from app.db import session as session_mod
from app.db.models import Base, Book, BookCategory, BookEditSession, Employee, User, UserPermission
from app.db.session import attach_sqlite_pragmas
from app.services import perm_service


# File-based SQLite with check_same_thread=False so TestClient (runs in a
# worker thread) can reuse the same connection created in the test thread.
@pytest.fixture()
def api_db(monkeypatch, tmp_path: Path) -> Session:
    from app.config import Settings, get_settings
    from app.services import artifact_service, word_book_service

    current_settings = get_settings()
    isolated_settings = Settings(
        data_dir=tmp_path / "data",
        templates_dir=current_settings.templates_dir,
        public_base_url=current_settings.public_base_url,
    )
    monkeypatch.setattr(word_book_service, "get_settings", lambda: isolated_settings)
    monkeypatch.setattr(artifact_service, "get_settings", lambda: isolated_settings)
    db_file = tmp_path / "word_report_session.db"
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
    try:
        yield db
    finally:
        db.close()
        eng.dispose()


@pytest.fixture()
def db_session(api_db: Session) -> Session:
    return api_db


def _seed_gs(db) -> None:
    if db.get(BookCategory, "GS") is None:
        db.add(BookCategory(id="GS", prefix="GS"))
        db.flush()


def _user(db, employee_id=None):
    u = User(email="op@test.ae", password_hash="x", status="active")
    u.employee_id = employee_id
    db.add(u)
    db.flush()
    db.refresh(u)
    return u


def test_wordbookcreate_accepts_report_fields():
    from app.schemas.book import WordBookCreate

    m = WordBookCreate(subject="s", signer_employee_id="G3019", sign=False, date="2026-07-23")
    assert m.signer_employee_id == "G3019"
    assert m.sign is False
    assert m.date == "2026-07-23"
    # General Book payload unaffected — the new fields default cleanly.
    gb = WordBookCreate(subject="s", classification_code="1")
    assert gb.signer_employee_id is None
    assert gb.sign is True
    assert gb.date is None


def test_create_report_word_book(db_session):
    from app.services import word_book_service

    _seed_gs(db_session)
    db_session.add(Employee(id="G1042", name_en="Muhannad", name_ar="مهند", position="Head"))
    db_session.add(Employee(id="G3082", name_en="Operator", name_ar="مشغّل", position="Op"))
    op = _user(db_session, employee_id="G3082")
    db_session.commit()

    info = word_book_service.create_report_word_book(
        db_session,
        user=op,
        signer_employee_id="G1042",
        recipient_id=None,
        subject="تقرير",
        date="2026-07-23",
        sign=True,
    )
    assert info.ref_number.startswith("REPORT-")
    assert info.word_url.startswith("ms-word:ofe|u|")

    book = db_session.get(Book, info.book_id)
    assert book.classification_code is None
    assert book.approval_state == "approved"
    sess = db_session.query(BookEditSession).filter_by(book_id=book.id, state="active").one()
    assert sess.signer_employee_id == "G1042"
    assert sess.sign_on_finish is True
    assert Path(sess.working_path).is_file()  # working docx rendered


def test_create_word_session_dispatches_report(db_session):
    from fastapi.testclient import TestClient

    from app.api.deps import get_current_user, get_db  # mirror test_reports_api.py's imports
    from app.db.models import Employee, User
    from app.main import create_app

    _seed_gs(db_session)
    u = User(email="op2@test.ae", password_hash="x", role="admin", status="active")
    db_session.add(u)
    db_session.add(Employee(id="G1042", name_en="Muhannad", name_ar="مهند", position="Head"))
    db_session.flush()
    db_session.add(
        UserPermission(user_id=u.id, capability="books.servicerecords.other", effect="deny")
    )
    db_session.commit()
    db_session.refresh(u)

    app = create_app()
    app.dependency_overrides[get_db] = lambda: db_session
    app.dependency_overrides[get_current_user] = lambda: u
    client = TestClient(app, raise_server_exceptions=True)

    r = client.post(
        "/api/v1/books/word-sessions",
        json={
            "subject": "تقرير",
            "signer_employee_id": "G1042",
            "sign": True,
            "date": "2026-07-23",
        },
    )
    assert r.status_code == 201, r.text
    assert r.json()["ref_number"].startswith("REPORT-")
    detail = client.get(f"/api/v1/books/{r.json()['book_id']}")
    assert detail.status_code == 200, detail.text
    assert detail.json()["service_id"] == "Report"


def _png(path: Path) -> None:
    def ch(tag, data):
        c = struct.pack(">I", len(data)) + tag + data
        return c + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    path.write_bytes(
        b"\x89PNG\r\n\x1a\n"
        + ch(b"IHDR", struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0))
        + ch(b"IDAT", zlib.compress(b"\x00\xff\xff\xff"))
        + ch(b"IEND", b"")
    )


def test_resolve_signer_reads_employee_signature_store(db_session, tmp_path, monkeypatch):
    """The signer's signature must come from the SAME store the form preview and
    POST /employees/{id}/signature use (signature_core.vault_path) — NOT only the
    Submitter row. Reading Submitter alone left every roster signer without a
    Submitter record finishing UNSIGNED, so the sign toggle appeared to do
    nothing (the operator uploads to the employee store)."""
    from types import SimpleNamespace

    from app.core import signature as signature_core
    from app.core.vault_manager import Vault
    from app.services import report_service

    vault_dir = tmp_path / "vault"
    monkeypatch.setattr(
        report_service,
        "get_settings",
        lambda: SimpleNamespace(vault_dir=vault_dir, data_dir=tmp_path),
    )
    db_session.add(Employee(id="G1042", name_en="Muhannad", name_ar="مهند", position="Head"))
    db_session.commit()
    # No Submitter row. Signature ONLY in the employee store.
    emp_sig = signature_core.vault_path(Vault(vault_dir), "G1042")
    emp_sig.parent.mkdir(parents=True, exist_ok=True)
    _png(emp_sig)

    name, _title, sig = report_service._resolve_signer(db_session, "G1042")
    assert name == "مهند"
    assert sig == str(emp_sig), "signer signature must resolve from the employee store"


def test_finish_report_session_embeds_signature(db_session, tmp_path, monkeypatch):
    from datetime import datetime
    from types import SimpleNamespace

    from app.core import signature as signature_core
    from app.core.vault_manager import Vault
    from app.db.models import BookEditSession, BookVersion, Document, Employee
    from app.services import report_service, word_book_service

    _seed_gs(db_session)
    vault_dir = tmp_path / "vault"
    monkeypatch.setattr(
        report_service,
        "get_settings",
        lambda: SimpleNamespace(vault_dir=vault_dir, data_dir=tmp_path),
    )
    db_session.add(Employee(id="G1042", name_en="Muhannad", name_ar="مهند", position="Head"))
    from app.core.roles import INMATE_REPORTER_ROLE

    op = _user(db_session, employee_id="G1042")
    op.role = INMATE_REPORTER_ROLE
    # Signature lives in the employee's OWN profile store — no Submitter fallback
    # exists anymore (report_service._resolve_signer reads only the profile).
    emp_sig = signature_core.vault_path(Vault(vault_dir), "G1042")
    emp_sig.parent.mkdir(parents=True, exist_ok=True)
    _png(emp_sig)

    info = word_book_service.create_report_word_book(
        db_session,
        user=op,
        signer_employee_id="G1042",
        recipient_id=None,
        subject="تقرير",
        date="2026-07-23",
        sign=True,
    )
    # Simulate Word having PUT to the working file.
    sess = db_session.query(BookEditSession).filter_by(book_id=info.book_id, state="active").one()
    sess.last_put_at = datetime.now()
    db_session.commit()

    book = word_book_service.finish_word_session(db_session, user=op, book_id=info.book_id)
    assert book.approval_state == "none"
    ver = db_session.query(BookVersion).filter_by(book_id=book.id).one()
    assert ver.template_id == "Report"
    assert ver.manager_sig_embedded is True
    assert ver.signed_pdf_path is not None
    assert ver.fields["signed"] is True
    doc = db_session.get(Document, ver.document_id)
    assert doc.template_id == "Report"
    assert abs((datetime.now() - ver.created_at).total_seconds()) < 300  # local time

    # The embedded signature must actually be SERVED, not orphaned: every serve
    # gate reads version.status == "approved". Without it the signed PDF exists
    # on disk but the unsigned copy keeps serving, so the toggle looked dead.
    assert ver.status == "approved"
    from app.services import book_service

    assert book_service.is_document_signed_locked(db_session, ver) == (
        True,
        ver.signed_pdf_path,
    )


@pytest.mark.parametrize(("picked", "legacy"), [(None, False), ("gssg", False), ("gssg", True)])
def test_a_finished_report_remembers_the_company_form_picked_by_hand(db_session, picked, legacy):
    from datetime import datetime

    from app.db.models import BookVersion
    from app.services import word_book_service

    _seed_gs(db_session)
    db_session.add(Employee(id="G1042", name_en="Muhannad", name_ar="مهند", position="Head"))
    op = _user(db_session, employee_id="G1042")
    db_session.commit()
    info = word_book_service.create_report_word_book(
        db_session,
        user=op,
        signer_employee_id="G1042",
        recipient_id=None,
        subject="تقرير",
        date="2026-07-23",
        sign=False,
        stationery=picked,
    )
    session = db_session.query(BookEditSession).filter_by(book_id=info.book_id).one()
    session.last_put_at = datetime.now()
    db_session.commit()

    word_book_service.finish_word_session(db_session, user=op, book_id=info.book_id)

    version = db_session.query(BookVersion).filter_by(book_id=info.book_id).one()
    assert version.fields.get("_stationery") == picked

    # Reopened on the same paper, it keeps what was picked, and only that: a Report
    # left from the GSSG days was not put on that paper by anybody.
    version.fields = {k: v for k, v in version.fields.items() if k != "_stationery" or not legacy}
    db_session.commit()
    reopened = word_book_service.reopen_word_session(db_session, user=op, book_id=info.book_id)
    session = db_session.query(BookEditSession).filter_by(token=reopened.token).one()
    session.last_put_at = datetime.now()
    db_session.commit()
    book = word_book_service.finish_word_session(db_session, user=op, book_id=info.book_id)
    latest = max(book.versions, key=lambda row: row.version_no)
    assert latest.version_no == 2
    assert latest.fields.get("_stationery") == (None if legacy else picked)


def test_inmate_report_finish_rechecks_saved_signature(db_session, monkeypatch):
    from datetime import datetime

    from app.core.roles import INMATE_REPORTER_ROLE
    from app.db.models import Employee
    from app.services import report_service, word_book_service

    _seed_gs(db_session)
    db_session.add(Employee(id="G1042", name_en="Reporter", name_ar="Reporter"))
    reporter = _user(db_session, employee_id="G1042")
    reporter.role = INMATE_REPORTER_ROLE
    db_session.commit()
    monkeypatch.setattr(report_service, "_resolve_signer", lambda _db, _emp: ("Reporter", "", None))
    info = word_book_service.create_report_word_book(
        db_session,
        user=reporter,
        signer_employee_id="G1042",
        recipient_id=None,
        subject="Report",
        date=None,
        sign=True,
    )
    session = (
        db_session.query(BookEditSession).filter_by(book_id=info.book_id, state="active").one()
    )
    session.last_put_at = datetime.now()
    db_session.commit()

    with pytest.raises(Exception) as exc:
        word_book_service.finish_word_session(db_session, user=reporter, book_id=info.book_id)
    assert getattr(exc.value, "code", None) == "SIGNATURE_REQUIRED"


def test_returned_report_reopens_finishes_and_can_be_resubmitted(db_session, tmp_path, monkeypatch):
    from datetime import datetime
    from types import SimpleNamespace

    from app.core import signature as signature_core
    from app.core.roles import INMATE_REPORTER_ROLE
    from app.core.vault_manager import Vault
    from app.db.models import BookVersion, Employee, Manager
    from app.schemas.settings import AppSettingsUpdate
    from app.services import book_service, report_service, settings_service, word_book_service

    _seed_gs(db_session)
    vault_dir = tmp_path / "vault"
    monkeypatch.setattr(
        report_service,
        "get_settings",
        lambda: SimpleNamespace(vault_dir=vault_dir, data_dir=tmp_path),
    )
    db_session.add(Employee(id="G1042", name_en="Muhannad", name_ar="مهند", position="Head"))
    reporter = _user(db_session, employee_id="G1042")
    reporter.role = INMATE_REPORTER_ROLE
    db_session.commit()
    emp_sig = signature_core.vault_path(Vault(vault_dir), "G1042")
    emp_sig.parent.mkdir(parents=True, exist_ok=True)
    _png(emp_sig)

    info = word_book_service.create_report_word_book(
        db_session,
        user=reporter,
        signer_employee_id="G1042",
        recipient_id=None,
        subject="تقرير",
        date="2026-07-23",
        sign=True,
    )
    session = (
        db_session.query(BookEditSession).filter_by(book_id=info.book_id, state="active").one()
    )
    session.last_put_at = datetime.now()
    db_session.commit()
    book = word_book_service.finish_word_session(db_session, user=reporter, book_id=info.book_id)
    first_version = db_session.query(BookVersion).filter_by(book_id=book.id).one()
    assert first_version.manager_sig_embedded is True

    # A manager returns the report; its original author can revise it in Word.
    book.approval_state = "returned"
    first_version.status = "returned"
    db_session.commit()
    reopened = word_book_service.reopen_word_session(db_session, user=reporter, book_id=book.id)
    new_session = db_session.query(BookEditSession).filter_by(token=reopened.token).one()
    assert new_session.signer_employee_id == "G1042"
    assert new_session.sign_on_finish is True
    new_session.last_put_at = datetime.now()
    db_session.commit()
    book = word_book_service.finish_word_session(db_session, user=reporter, book_id=book.id)
    latest = max(book.versions, key=lambda version: version.version_no)
    assert latest.manager_sig_embedded is True
    assert latest.fields["signed"] is True
    assert book.approval_state == "none"

    manager_user = User(
        email="report-manager@test.ae", password_hash="x", role="manager", status="active"
    )
    db_session.add(manager_user)
    db_session.flush()
    manager = Manager(name_en="Report manager", active=True, user_id=manager_user.id)
    db_session.add(manager)
    db_session.commit()
    settings_service.update_settings(
        db_session, AppSettingsUpdate(inmate_reporter_manager_user_id=manager_user.id)
    )
    submitted = book_service.submit_for_approval(
        db_session,
        book.id,
        priority="Normal",
        approver_user_id=None,
        reviewer_user_ids=[],
        submitted_by_user_id=reporter.id,
    )
    assert submitted.approval_state == "pending"
    assert submitted.doc_manager_id == manager.id
    assert submitted.versions[-1].approval_steps[0].assignee_user_id == manager_user.id
    # Under review the author's signed paper keeps serving.
    current = submitted.versions[-1]
    signed_paper = current.signed_pdf_path
    assert current.status == "approved"

    # The manager reviews without a saved signature; the paper stays the author's.
    reviewed = book_service.sign_book(
        db_session, book.id, user_id=manager_user.id, version_id=current.id
    )
    current = reviewed.versions[-1]
    assert reviewed.approval_state == "approved"
    assert current.approval_steps[0].state == "approved"
    assert current.approval_steps[0].decided_at is not None
    assert current.signed_pdf_path == signed_paper
    assert current.signed_by_user_id == reporter.id
    assert current.status == "approved"

    with pytest.raises(Exception) as exc:
        book_service.submit_for_approval(
            db_session,
            book.id,
            priority="Normal",
            approver_user_id=manager_user.id,
            reviewer_user_ids=[],
            submitted_by_user_id=manager_user.id,
        )
    assert getattr(exc.value, "code", None) == "ALREADY_REVIEWED"


def test_report_display_date():
    from datetime import datetime

    from app.services.word_book_service import _report_display_date

    now = datetime(2026, 7, 24, 10, 0, 0)
    assert _report_display_date("2026-07-23", now) == "23/07/2026"
    assert _report_display_date(None, now) == "24/07/2026"
    # Already display-formatted → pass through untouched.
    assert _report_display_date("23/07/2026", now) == "23/07/2026"


def test_create_report_word_book_renders_display_date(db_session):
    from docx import Document as Docx
    from docx.oxml.ns import qn

    from app.services import word_book_service

    _seed_gs(db_session)
    db_session.add(Employee(id="G1042", name_en="Muhannad", name_ar="مهند", position="Head"))
    db_session.add(Employee(id="G3082", name_en="Operator", name_ar="مشغّل", position="Op"))
    op = _user(db_session, employee_id="G3082")
    db_session.commit()

    info = word_book_service.create_report_word_book(
        db_session,
        user=op,
        signer_employee_id="G1042",
        recipient_id=None,
        subject="تقرير",
        date="2026-07-23",
        sign=False,
    )
    sess = db_session.query(BookEditSession).filter_by(book_id=info.book_id).one()
    header = Docx(sess.working_path).sections[0].first_page_header
    text = "".join(t.text or "" for t in header._element.iter(qn("w:t")))
    assert "التاريخ: 23/07/2026" in text
    assert "2026-07-23" not in text
