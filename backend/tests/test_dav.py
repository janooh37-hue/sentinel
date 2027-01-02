"""WebDAV endpoint tests — simulates Word's verb sequence."""

from __future__ import annotations

from unittest.mock import patch
from urllib.parse import quote

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import Session, sessionmaker

from app.api import dav as dav_api
from app.db import session as session_mod
from app.db.models import Base, Book, BookCategory, BookEditSession, BookVersion, Employee, User
from app.db.session import attach_sqlite_pragmas, get_db
from app.main import create_app
from app.services import perm_service

# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------


@pytest.fixture()
def api_db(monkeypatch, tmp_path) -> Session:
    db_file = tmp_path / "dav.db"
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


@pytest.fixture()
def client(api_db: Session) -> TestClient:
    app = create_app()
    # Override get_db; DAV router has no auth, so no get_current_user override needed.
    app.dependency_overrides[get_db] = lambda: api_db
    return TestClient(app, raise_server_exceptions=True)


def _make_owner(
    db: Session, *, role: str, status: str = "active", password_change_required: bool = False
) -> User:
    """A real account eligible (or not) to authenticate — the WebDAV bearer
    token is only as good as its owner's ability to sign in."""
    owner = User(
        email=f"dav-owner-{id(object())}@test.ae",
        password_hash="x",
        status=status,
        password_change_required=password_change_required,
        role=role,
    )
    db.add(owner)
    db.commit()
    db.refresh(owner)
    return owner


def _make_session(
    db: Session,
    *,
    working_path: str,
    token: str,
    state: str = "active",
    owner: User | None = None,
) -> BookEditSession:
    """Seed a minimal Book + BookEditSession row, owned by a real user."""
    if owner is None:
        owner = _make_owner(db, role="manager")
    cat = BookCategory(id="GEN", name_en="General", name_ar="عام", prefix="GEN")
    db.add(cat)
    db.flush()
    book = Book(category_id="GEN", ref_number="B-001")
    db.add(book)
    db.flush()
    sess = BookEditSession(
        book_id=book.id,
        user_id=owner.id,
        token=token,
        working_path=working_path,
        state=state,
    )
    db.add(sess)
    db.commit()
    db.refresh(sess)
    return sess


# ---------------------------------------------------------------------------
# Tests
# ---------------------------------------------------------------------------


def test_word_dav_roundtrip(client: TestClient, api_db: Session, tmp_path):
    p = tmp_path / "letter.docx"
    p.write_bytes(b"PK-original")
    _make_session(api_db, working_path=str(p), token="tok123")

    r = client.options("/dav/tok123/letter.docx")
    assert r.status_code == 200
    assert r.headers["dav"] == "1,2"
    assert r.headers["ms-author-via"] == "DAV"

    r = client.request("LOCK", "/dav/tok123/letter.docx", content=b"<lockinfo/>")
    assert r.status_code == 200 and "opaquelocktoken" in r.headers["lock-token"]

    r = client.get("/dav/tok123/letter.docx")
    assert r.status_code == 200 and r.content == b"PK-original"

    r = client.put("/dav/tok123/letter.docx", content=b"PK-edited")
    assert r.status_code == 204
    assert p.read_bytes() == b"PK-edited"

    r = client.request("PROPFIND", "/dav/tok123/letter.docx")
    assert r.status_code == 207 and b"getcontentlength" in r.content

    r = client.request("UNLOCK", "/dav/tok123/letter.docx")
    assert r.status_code == 204


@pytest.mark.parametrize("state", ["finished", "discarded"])
@pytest.mark.parametrize("method", ["PUT", "LOCK"])
def test_dav_rejects_bad_or_closed_token(
    client: TestClient, api_db: Session, tmp_path, state: str, method: str
):
    assert client.get("/dav/nope/x.docx").status_code == 404
    p = tmp_path / "l.docx"
    p.write_bytes(b"PK")
    _make_session(api_db, working_path=str(p), token="tok9", state=state)

    response = client.request(method, "/dav/tok9/l.docx", content=b"X")

    assert response.status_code == 404
    assert p.read_bytes() == b"PK"


def test_dav_missing_working_file_404(client: TestClient, api_db: Session, tmp_path):
    """Missing working_path should return 404 on GET, HEAD, and PROPFIND."""
    nonexistent = str(tmp_path / "missing.docx")
    _make_session(api_db, working_path=nonexistent, token="tok_missing")

    # GET on missing file → 404
    r = client.get("/dav/tok_missing/missing.docx")
    assert r.status_code == 404

    # HEAD on missing file → 404
    r = client.head("/dav/tok_missing/missing.docx")
    assert r.status_code == 404

    # PROPFIND on missing file → 404
    r = client.request("PROPFIND", "/dav/tok_missing/missing.docx")
    assert r.status_code == 404


def test_dav_empty_put_rejected(client: TestClient, api_db: Session, tmp_path):
    """Empty PUT body should return 400 and not truncate the file."""
    p = tmp_path / "data.docx"
    p.write_bytes(b"PK-original")
    _make_session(api_db, working_path=str(p), token="tok_empty")

    # PUT with empty body → 400
    r = client.put("/dav/tok_empty/data.docx", content=b"")
    assert r.status_code == 400

    # File should remain unchanged
    assert p.read_bytes() == b"PK-original"


# ---------------------------------------------------------------------------
# New tests: collection OPTIONS, collection PROPFIND, RFC-complete LOCK/PROPFIND
# ---------------------------------------------------------------------------


def test_dav_collection_options_advertises_dav(client: TestClient):
    """OPTIONS on the collection path (trailing slash, no filename) must return DAV headers.

    This is the root-cause regression test: the old /dav/{token}/{filename} route
    returned 404 for /dav/{token}/ because filename was empty and the converter
    didn't match.  The new :path converter fixes that.
    """
    # No session needed — OPTIONS skips token validation.
    r = client.options("/dav/any-token/")
    assert r.status_code == 200
    assert r.headers["dav"] == "1,2"
    assert r.headers["ms-author-via"] == "DAV"


def test_dav_collection_propfind(client: TestClient, api_db: Session, tmp_path):
    """PROPFIND on the collection path returns 207 with a <D:collection/> resourcetype."""
    p = tmp_path / "doc.docx"
    p.write_bytes(b"PK")
    _make_session(api_db, working_path=str(p), token="tok_col")

    r = client.request("PROPFIND", "/dav/tok_col/")
    assert r.status_code == 207
    assert b"<D:collection/>" in r.content


def test_dav_lock_body_is_rfc_complete(client: TestClient, api_db: Session, tmp_path):
    """LOCK response body must be a full RFC-4918 activelock and header must carry the token."""
    p = tmp_path / "doc.docx"
    p.write_bytes(b"PK")
    _make_session(api_db, working_path=str(p), token="tok_lock")

    r = client.request("LOCK", "/dav/tok_lock/doc.docx", content=b"<lockinfo/>")
    assert r.status_code == 200
    assert b"opaquelocktoken:tok_lock" in r.content
    assert b"<D:write/>" in r.content
    assert b"<D:exclusive/>" in r.content
    assert "opaquelocktoken" in r.headers["lock-token"]


def test_dav_file_propfind_has_supportedlock(client: TestClient, api_db: Session, tmp_path):
    """File PROPFIND must include <D:supportedlock> so Word knows it can lock."""
    p = tmp_path / "doc.docx"
    p.write_bytes(b"PK")
    _make_session(api_db, working_path=str(p), token="tok_pf")

    r = client.request("PROPFIND", "/dav/tok_pf/doc.docx")
    assert r.status_code == 207
    assert b"<D:supportedlock>" in r.content


def test_dav_diagnostic_event_is_structured_and_redacted(
    client: TestClient, api_db: Session, tmp_path
):
    p = tmp_path / "secret-name.docx"
    p.write_bytes(b"PK")
    sess = _make_session(api_db, working_path=str(p), token="secret-token")
    body = b'<D:propfind xmlns:D="DAV:"><D:prop><D:getetag/></D:prop></D:propfind>'

    with patch.object(dav_api.log, "info") as log_info:
        response = client.request(
            "PROPFIND",
            "/dav/secret-token/secret-name.docx",
            content=body,
            headers={"Depth": "0", "If": "secret-if-value", "Lock-Token": "secret-lock"},
        )

    assert response.status_code == 207
    log_info.assert_called_once()
    assert log_info.call_args.args == ("webdav_request",)
    event = log_info.call_args.kwargs["extra"]
    assert event["dav_session_id"] == sess.id
    assert event["dav_method"] == "PROPFIND"
    assert event["dav_path_shape"] == "file"
    assert event["dav_status"] == 207
    assert event["dav_depth"] == "0"
    assert event["dav_propfind_properties"] == ["getetag"]
    assert event["dav_body_length"] == len(body)
    assert event["dav_if_present"] is True
    assert event["dav_lock_token_present"] is True
    assert event["dav_response_content_type_present"] is True
    diagnostic = repr(log_info.call_args)
    assert "secret-token" not in diagnostic
    assert "secret-name" not in diagnostic
    assert "secret-if-value" not in diagnostic
    assert "secret-lock" not in diagnostic


# ---------------------------------------------------------------------------
# Owner account-state regression — the bearer token is only as good as the
# owning account's ability to sign in (admin account-control feature).
# ---------------------------------------------------------------------------


def test_dav_blocked_after_owner_disabled(client: TestClient, api_db: Session, tmp_path):
    p = tmp_path / "owned.docx"
    p.write_bytes(b"PK-original")
    owner = _make_owner(api_db, role="manager")
    _make_session(api_db, working_path=str(p), token="tok_disabled", owner=owner)

    assert client.get("/dav/tok_disabled/owned.docx").status_code == 200

    owner.status = "disabled"
    api_db.add(owner)
    api_db.commit()

    get_resp = client.get("/dav/tok_disabled/owned.docx")
    put_resp = client.put("/dav/tok_disabled/owned.docx", content=b"NEW-BYTES")

    assert get_resp.status_code == 404
    assert put_resp.status_code == 404
    assert p.read_bytes() == b"PK-original"
    # OPTIONS needs no owner check at all — capability advertising stays public.
    assert client.options("/dav/tok_disabled/owned.docx").status_code == 200


def test_dav_blocked_for_owner_awaiting_password_setup(
    client: TestClient, api_db: Session, tmp_path
):
    p = tmp_path / "pending-setup.docx"
    p.write_bytes(b"PK")
    owner = _make_owner(api_db, role="manager", password_change_required=True)
    _make_session(api_db, working_path=str(p), token="tok_setup", owner=owner)

    r = client.get("/dav/tok_setup/pending-setup.docx")

    assert r.status_code == 404


def test_dav_blocked_for_missing_owner(client: TestClient, api_db: Session, tmp_path):
    p = tmp_path / "orphan.docx"
    p.write_bytes(b"PK")
    cat = BookCategory(id="GEN", name_en="General", name_ar="عام", prefix="GEN")
    api_db.add(cat)
    api_db.flush()
    book = Book(category_id="GEN", ref_number="B-002")
    api_db.add(book)
    api_db.flush()
    api_db.add(
        BookEditSession(
            book_id=book.id,
            user_id=999999,
            token="tok_orphan",
            working_path=str(p),
            state="active",
        )
    )
    api_db.commit()

    r = client.get("/dav/tok_orphan/orphan.docx")

    assert r.status_code == 404


def test_dav_book_put_requires_operator_edit_grant(client: TestClient, api_db: Session, tmp_path):
    path = tmp_path / "operator.docx"
    path.write_bytes(b"PK-original")
    owner = _make_owner(api_db, role="operator")
    session = _make_session(api_db, working_path=str(path), token="operator", owner=owner)
    url = "/dav/operator/operator.docx"
    assert not perm_service.has_capability(api_db, owner, "books.edit")
    assert client.get(url).status_code == 200
    saved_at = session.last_put_at
    assert saved_at is None

    response = client.put(url, content=b"PK-denied")

    assert response.status_code == 404
    assert path.read_bytes() == b"PK-original"
    api_db.refresh(session)
    assert session.last_put_at == saved_at

    perm_service.set_user_override(
        api_db, user_id=owner.id, capability="books.edit", effect="grant"
    )
    assert client.put(url, content=b"PK-authorized").status_code == 204
    assert path.read_bytes() == b"PK-authorized"
    api_db.refresh(session)
    assert session.last_put_at is not None


@pytest.mark.parametrize("method", ["PUT", "LOCK"])
@pytest.mark.parametrize("kind", ["book", "template"])
def test_dav_rechecks_current_mutation_capability(
    client: TestClient, api_db: Session, tmp_path, method: str, kind: str
):
    path = tmp_path / "editable.docx"
    path.write_bytes(b"PK-original")
    owner = _make_owner(api_db, role="manager")
    if kind == "book":
        session = _make_session(api_db, working_path=str(path), token="revoked", owner=owner)
        capability = "books.edit"
    else:
        session = BookEditSession(
            user_id=owner.id,
            token="revoked",
            working_path=str(path),
            template_name="Test",
            state="active",
        )
        api_db.add(session)
        api_db.commit()
        capability = "books.templates"
        perm_service.set_user_override(
            api_db, user_id=owner.id, capability=capability, effect="grant"
        )
    url = "/dav/revoked/editable.docx"
    assert client.put(url, content=b"PK-before-revocation").status_code == 204
    api_db.refresh(session)
    saved_at = session.last_put_at
    assert saved_at is not None
    perm_service.set_user_override(api_db, user_id=owner.id, capability=capability, effect="deny")

    response = client.request(method, url, content=b"PK-denied")

    assert response.status_code == 404
    assert path.read_bytes() == b"PK-before-revocation"
    api_db.refresh(session)
    assert session.last_put_at == saved_at
    perm_service.set_user_override(api_db, user_id=owner.id, capability=capability, effect="grant")
    assert client.request(method, url, content=b"PK-authorized").status_code == (
        204 if method == "PUT" else 200
    )
    assert path.read_bytes() == (b"PK-authorized" if method == "PUT" else b"PK-before-revocation")


def test_dav_arabic_spaced_and_percent_names_stay_editable(
    client: TestClient, api_db: Session, tmp_path
):
    name = "عقد الإيجار 50% .docx"
    p = tmp_path / name
    p.write_bytes(b"PK-original")
    _make_session(api_db, working_path=str(p), token="tok_names")
    url = f"/dav/tok_names/{quote(name, safe='')}"

    assert client.get(url).content == b"PK-original"
    assert client.put(url, content=b"PK-edited").status_code == 204
    assert p.read_bytes() == b"PK-edited"
    assert client.request("PROPFIND", url).status_code == 207


@pytest.mark.parametrize("state", ["none", "returned"])
def test_dav_preserves_reporter_own_report_authoring(
    client: TestClient, api_db: Session, tmp_path, state: str
):
    path = tmp_path / "report.docx"
    path.write_bytes(b"PK-report")
    owner = _make_owner(api_db, role="inmate_reporter")
    api_db.add(Employee(id="G-REPORTER", name_en="Reporter"))
    api_db.flush()
    owner.employee_id = "G-REPORTER"
    session = _make_session(api_db, working_path=str(path), token="reporter", owner=owner)
    book = api_db.get_one(Book, session.book_id)
    book.category_id = "GS"
    api_db.add(BookCategory(id="GS", prefix="GS"))
    book.ref_number = "REPORT-1"
    book.approval_state = state
    book.created_by_user_id = owner.id
    book.submitted_by_user_id = owner.id
    if state == "returned":
        book.versions.append(
            BookVersion(
                version_no=1,
                template_id="Report",
                fields={"signer_employee_id": owner.employee_id},
                created_by_user_id=owner.id,
                status="returned",
            )
        )
    api_db.commit()
    assert not perm_service.has_capability(api_db, owner, "books.edit")
    assert client.request("LOCK", "/dav/reporter/report.docx").status_code == 200
    assert client.put("/dav/reporter/report.docx", content=b"PK-report-edited").status_code == 204
    assert path.read_bytes() == b"PK-report-edited"
    api_db.refresh(session)
    assert session.last_put_at is not None
