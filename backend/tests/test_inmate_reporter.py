"""``inmate_reporter`` — fixed-scope role security contract.

Covers: role assignment + G-number binding + manager configuration; private
draft saving and its input boundary; submission routing to the configured
manager; shared pending/approved visibility vs. private draft/returned/
rejected; the route allowlist (deps.get_current_user); job/document access;
and legacy-record visibility. Generation/submission/signing go through the
service layer directly (mirrors test_inmate_violations_default_signing.py's
``gen_env`` pattern — deterministic, no Word-COM dependency); route-only
concerns (the allowlist guard, self-link block, settings guard, job/document
routes) go through a real ``TestClient`` with ``get_optional_user`` overridden
(NOT ``get_current_user``) so the new route guard actually executes.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import Session, sessionmaker

from app.api.deps import get_optional_user
from app.config import Settings
from app.core.roles import ADMIN_ROLE, INMATE_REPORTER_ROLE, MANAGER_ROLE, OPERATOR_ROLE
from app.db import session as session_mod
from app.db.models import Base, Book, BookCategory, Employee, Manager, User, VaultFile
from app.db.session import attach_sqlite_pragmas, get_db
from app.main import create_app
from app.schemas.settings import AppSettingsUpdate
from app.services import (
    auth_service,
    book_service,
    document_service,
    perm_service,
    settings_service,
)

TEMPLATE = "Inmate Conduct Violations"


# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------


@pytest.fixture()
def api_db(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Session:
    """File-backed SQLite shared by TestClient handlers and direct service
    calls — mirrors conftest.api_db, duplicated here so generate_document's
    ``get_settings``/``convert_docx_to_pdf`` patches apply against the exact
    same module this file calls directly."""
    engine = create_engine(
        f"sqlite:///{tmp_path / 'inmate_reporter.db'}",
        future=True,
        connect_args={"check_same_thread": False},
    )
    attach_sqlite_pragmas(engine, wal=False)
    Base.metadata.create_all(engine)
    test_session = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False, future=True)
    monkeypatch.setattr(session_mod, "engine", engine)
    monkeypatch.setattr(session_mod, "SessionLocal", test_session)
    db = test_session()
    perm_service.seed_role_defaults(db)
    db.add(
        BookCategory(id="INV", prefix="INV", name_en="Inmate violations", name_ar="مخالفات النزلاء")
    )
    db.commit()

    settings = Settings(data_dir=tmp_path / "data")
    monkeypatch.setattr(document_service, "get_settings", lambda: settings)
    monkeypatch.setattr(document_service, "convert_docx_to_pdf", lambda p: None)
    try:
        yield db
    finally:
        db.close()
        engine.dispose()


def _employee(db: Session, emp_id: str, name_en: str) -> Employee:
    row = Employee(id=emp_id, name_en=name_en, name_ar=name_en)
    db.add(row)
    db.commit()
    return row


def _user(
    db: Session,
    *,
    email: str,
    role: str,
    employee_id: str | None = None,
    status: str = "active",
) -> User:
    row = User(email=email, password_hash="x", role=role, status=status, employee_id=employee_id)
    db.add(row)
    db.commit()
    db.refresh(row)
    return row


def _configured_manager(
    db: Session, *, email: str, employee_id: str | None = None, configure: bool = True
) -> User:
    """An active manager-role User (books.approve by preset) with exactly one
    linked active Manager row — an eligible inmate-report approval target.
    ``configure=False`` creates the eligible account WITHOUT (re)pointing
    ``settings.inmate_reporter_manager_user_id`` at it — for an alternate
    manager that must stay un-configured."""
    user = _user(db, email=email, role=MANAGER_ROLE, employee_id=employee_id)
    db.add(Manager(name_en=email, active=True, user_id=user.id))
    db.commit()
    if configure:
        settings_service.update_settings(
            db, AppSettingsUpdate(inmate_reporter_manager_user_id=user.id)
        )
    return user


def _client(db: Session, user: User | None) -> TestClient:
    """Route-level harness. Overrides ``get_optional_user`` (not
    ``get_current_user``) so ``get_current_user``'s own body — including the
    inmate_reporter route allowlist — actually runs."""
    app = create_app()
    app.dependency_overrides[get_db] = lambda: db
    app.dependency_overrides[get_optional_user] = lambda: user
    return TestClient(app, raise_server_exceptions=True)


def _generate(
    db: Session,
    *,
    user: User,
    fields: dict[str, Any],
    commit: bool = True,
    revise_of_book_id: int | None = None,
    **kwargs: Any,
) -> document_service.GenerationResult:
    return document_service.generate_document(
        db,
        employee_id=kwargs.pop("employee_id", None),
        template_id=TEMPLATE,
        fields=fields,
        manager_id=kwargs.pop("manager_id", None),
        submitter_id=kwargs.pop("submitter_id", None),
        embed_signature=kwargs.pop("embed_signature", None),
        commit=commit,
        current_user=user,
        record_access_user=user,
        revise_of_book_id=revise_of_book_id,
        **kwargs,
    )


def _complete_fields(**overrides: Any) -> dict[str, Any]:
    fields: dict[str, Any] = {
        "report_date": "2026-09-22",
        "report_time": "09:30",
        "inmates": [
            {
                "name": "Test Inmate",
                "nationality": "مصر",
                "wing": "1A",
                "uid": "U1",
                "holding_no": "H1",
            }
        ],
        "violation_details": "<p>narrative</p>",
        "action_notified": True,
        "action_written": False,
        "action_transferred": False,
        "action_other": "",
    }
    fields.update(overrides)
    return fields


# ---------------------------------------------------------------------------
# 1. Role, G-number binding, manager configuration
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("role", [INMATE_REPORTER_ROLE, OPERATOR_ROLE])
def test_self_link_route_is_removed(api_db: Session, role: str) -> None:
    user = _user(api_db, email="a@x.ae", role=role)
    _employee(api_db, "G100", "A Reporter")
    response = _client(api_db, user).post("/api/v1/auth/me/link", json={"employee_id": "G100"})
    assert response.status_code == 405
    api_db.refresh(user)
    assert user.employee_id is None
    admin = _user(api_db, email="admin@x.ae", role=ADMIN_ROLE)
    assert (
        _client(api_db, admin)
        .patch(f"/api/v1/auth/users/{user.id}/link", json={"employee_id": "G100"})
        .status_code
        == 200
    )


def test_admin_link_route_binds_inmate_reporter_g_number(api_db: Session) -> None:
    admin = _user(api_db, email="admin@x.ae", role=ADMIN_ROLE)
    a = _user(api_db, email="a@x.ae", role=INMATE_REPORTER_ROLE)
    _employee(api_db, "G100", "A Reporter")
    client = _client(api_db, admin)
    resp = client.patch(f"/api/v1/auth/users/{a.id}/link", json={"employee_id": "G100"})
    assert resp.status_code == 200, resp.text
    assert resp.json()["employee_id"] == "G100"


@pytest.mark.parametrize(
    "capability",
    [
        "employees.view",
        "books.category.12/1",
        "books.service.General Book",
        "books.servicerecords.General Book",
        "books.servicerecords.other",
    ],
)
def test_grant_outside_inmate_reporter_ceiling_is_rejected(
    api_db: Session, capability: str
) -> None:
    admin = _user(api_db, email="admin@x.ae", role=ADMIN_ROLE)
    a = _user(api_db, email="a@x.ae", role=INMATE_REPORTER_ROLE)
    with pytest.raises(Exception) as exc:
        perm_service.set_user_override(api_db, a.id, capability, "grant", actor=admin)
    assert getattr(exc.value, "code", None) == "INMATE_REPORTER_SCOPE_FIXED"


def test_operator_grant_is_unaffected_by_the_new_ceiling(api_db: Session) -> None:
    admin = _user(api_db, email="admin@x.ae", role=ADMIN_ROLE)
    op = _user(api_db, email="op@x.ae", role=OPERATOR_ROLE)
    perm_service.set_user_override(api_db, op.id, "employees.edit", "grant", actor=admin)
    assert "employees.edit" in perm_service.effective_caps(api_db, op)


def test_inmate_reporter_manager_settings_field_is_admin_only(api_db: Session) -> None:
    m = _configured_manager(api_db, email="m@x.ae", employee_id=None)
    a = _user(api_db, email="a@x.ae", role=INMATE_REPORTER_ROLE)
    client = _client(api_db, a)
    resp = client.patch("/api/v1/settings", json={"inmate_reporter_manager_user_id": m.id})
    # Blocked before reaching the field guard: /settings is not on this
    # role's route allowlist at all.
    assert resp.status_code == 403


def test_resolve_inmate_report_manager_requires_linked_manager_row(api_db: Session) -> None:
    # A manager-role user with books.approve but NO linked Manager row.
    dangling = _user(api_db, email="dangling@x.ae", role=MANAGER_ROLE)
    settings_service.update_settings(
        api_db, AppSettingsUpdate(inmate_reporter_manager_user_id=dangling.id)
    )
    with pytest.raises(Exception) as exc:
        book_service.resolve_inmate_report_manager(api_db)
    assert getattr(exc.value, "code", None) == "INMATE_REPORTER_MANAGER_UNAVAILABLE"


def test_resolve_inmate_report_manager_ambiguous_rejects(api_db: Session) -> None:
    m = _configured_manager(api_db, email="m@x.ae")
    api_db.add(Manager(name_en="second", active=True, user_id=m.id))
    api_db.commit()
    with pytest.raises(Exception) as exc:
        book_service.resolve_inmate_report_manager(api_db)
    assert getattr(exc.value, "code", None) == "INMATE_REPORTER_MANAGER_UNAVAILABLE"


# ---------------------------------------------------------------------------
# 2. Private draft saving + input boundary
# ---------------------------------------------------------------------------


def test_unlinked_reporter_cannot_generate(api_db: Session) -> None:
    a = _user(api_db, email="a@x.ae", role=INMATE_REPORTER_ROLE)
    with pytest.raises(Exception) as exc:
        _generate(api_db, user=a, fields={"inmates": []})
    assert getattr(exc.value, "code", None) == "INMATE_REPORTER_EMPLOYEE_REQUIRED"


def test_reporter_can_save_a_blank_draft(api_db: Session) -> None:
    _employee(api_db, "G100", "A Reporter")
    a = _user(api_db, email="a@x.ae", role=INMATE_REPORTER_ROLE, employee_id="G100")
    result = _generate(api_db, user=a, fields={"inmates": [], "violation_details": ""})
    book = api_db.get(Book, result.book_id)
    assert book is not None
    assert book.approval_state == "none"
    assert book.doc_manager_id is None
    version = book.versions[-1]
    assert version.manager_sig_embedded is False
    assert version.fields["reporter_id"] == "G100"
    assert version.fields["submitter_g"] == "G100"


def test_commit_false_preview_is_rejected(api_db: Session) -> None:
    _employee(api_db, "G100", "A Reporter")
    a = _user(api_db, email="a@x.ae", role=INMATE_REPORTER_ROLE, employee_id="G100")
    with pytest.raises(Exception) as exc:
        _generate(api_db, user=a, fields={"inmates": []}, commit=False)
    assert getattr(exc.value, "code", None) == "INMATE_REPORTER_PREVIEW_UNSUPPORTED"


@pytest.mark.parametrize(
    "kwargs",
    [
        {"manager_id": 999},
        {"submitter_id": 1},
        {"employee_id": "G100"},
    ],
)
def test_forbidden_generation_inputs_are_rejected(api_db: Session, kwargs: dict) -> None:
    _employee(api_db, "G100", "A Reporter")
    a = _user(api_db, email="a@x.ae", role=INMATE_REPORTER_ROLE, employee_id="G100")
    with pytest.raises(Exception) as exc:
        _generate(api_db, user=a, fields={"inmates": []}, **kwargs)
    assert getattr(exc.value, "code", None) == "INMATE_REPORTER_INPUT_FORBIDDEN"


def test_requested_signature_embed_is_rejected(api_db: Session) -> None:
    _employee(api_db, "G100", "A Reporter")
    a = _user(api_db, email="a@x.ae", role=INMATE_REPORTER_ROLE, employee_id="G100")
    with pytest.raises(Exception) as exc:
        _generate(api_db, user=a, fields={"inmates": []}, embed_signature={"manager": True})
    assert getattr(exc.value, "code", None) == "INMATE_REPORTER_INPUT_FORBIDDEN"


def test_forged_reporter_id_is_rejected(api_db: Session) -> None:
    _employee(api_db, "G100", "A Reporter")
    _employee(api_db, "G200", "B Reporter")
    a = _user(api_db, email="a@x.ae", role=INMATE_REPORTER_ROLE, employee_id="G100")
    with pytest.raises(Exception) as exc:
        _generate(api_db, user=a, fields={"inmates": [], "reporter_id": "G200"})
    assert getattr(exc.value, "code", None) == "INMATE_REPORTER_INPUT_FORBIDDEN"


def test_malformed_draft_field_is_rejected(api_db: Session) -> None:
    _employee(api_db, "G100", "A Reporter")
    a = _user(api_db, email="a@x.ae", role=INMATE_REPORTER_ROLE, employee_id="G100")
    with pytest.raises(Exception) as exc:
        _generate(api_db, user=a, fields={"inmates": [], "report_date": "22-09-2026"})
    assert getattr(exc.value, "code", None) == "INMATE_REPORT_INVALID"


def test_b_cannot_list_or_read_as_own_draft(api_db: Session) -> None:
    _employee(api_db, "G100", "A Reporter")
    _employee(api_db, "G200", "B Reporter")
    a = _user(api_db, email="a@x.ae", role=INMATE_REPORTER_ROLE, employee_id="G100")
    b = _user(api_db, email="b@x.ae", role=INMATE_REPORTER_ROLE, employee_id="G200")
    result = _generate(api_db, user=a, fields={"inmates": []})

    client_b = _client(api_db, b)
    listed = client_b.get("/api/v1/books")
    assert listed.status_code == 200
    assert all(item["id"] != result.book_id for item in listed.json()["items"])

    detail = client_b.get(f"/api/v1/books/{result.book_id}")
    assert detail.status_code == 404


def test_a_can_read_and_reopen_own_draft(api_db: Session) -> None:
    _employee(api_db, "G100", "A Reporter")
    a = _user(api_db, email="a@x.ae", role=INMATE_REPORTER_ROLE, employee_id="G100")
    result = _generate(api_db, user=a, fields={"inmates": []})
    client_a = _client(api_db, a)
    detail = client_a.get(f"/api/v1/books/{result.book_id}")
    assert detail.status_code == 200, detail.text
    body = detail.json()
    assert body["can_sign"] is False
    assert body["can_review"] is False
    assert body["your_step_kind"] is None
    assert len(body["versions"]) == 1
    assert body["versions"][0]["docx_url"] is None


def test_saving_a_draft_does_not_purge_another_users_preview(
    api_db: Session, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Restricted generation must skip _purge_superseded_drafts entirely —
    it must never delete an unrelated commit=False preview Document."""
    from app.db.models import Document

    stray = Document(
        employee_id=None,
        template_id=TEMPLATE,
        ref_number="DRAFT",
        docx_path="unused.docx",
        pdf_path=None,
        submission_id="stray-preview",
        role="primary",
    )
    api_db.add(stray)
    api_db.commit()
    stray_id = stray.id

    _employee(api_db, "G100", "A Reporter")
    a = _user(api_db, email="a@x.ae", role=INMATE_REPORTER_ROLE, employee_id="G100")
    _generate(api_db, user=a, fields={"inmates": []})

    assert api_db.get(Document, stray_id) is not None


# ---------------------------------------------------------------------------
# 3 & 4. Submission, manager routing, return/correct/resubmit, sign, terminal
#         state access, historical/original/DOCX denial, retained G number
# ---------------------------------------------------------------------------


def test_a_reporter_cannot_pick_the_company_form_but_keeps_the_operators_pick(
    api_db: Session,
) -> None:
    _employee(api_db, "G100", "A Reporter")
    a = _user(api_db, email="a@x.ae", role=INMATE_REPORTER_ROLE, employee_id="G100")
    asked = _generate(api_db, user=a, fields=_complete_fields(), stationery="gssg")
    version = api_db.get(Book, asked.book_id).versions[-1]
    assert "_stationery" not in version.fields

    version.fields = {**version.fields, "_stationery": "gssg"}  # Picked by an operator.
    api_db.commit()
    _generate(api_db, user=a, fields=_complete_fields(), revise_of_book_id=asked.book_id)
    book = api_db.get(Book, asked.book_id)
    api_db.refresh(book)
    assert book.versions[-1].fields["_stationery"] == "gssg"


@pytest.mark.parametrize("company_form", [None, "gssg"])
def test_submit_routes_to_the_configured_manager_only(
    api_db: Session, company_form: str | None
) -> None:
    _employee(api_db, "G100", "A Reporter")
    a = _user(api_db, email="a@x.ae", role=INMATE_REPORTER_ROLE, employee_id="G100")
    m = _configured_manager(api_db, email="m@x.ae")
    n = _configured_manager(api_db, email="n@x.ae", configure=False)  # noqa: F841 — alternate
    result = _generate(api_db, user=a, fields=_complete_fields(), stationery=company_form)

    client_a = _client(api_db, a)
    resp = client_a.post(
        f"/api/v1/books/{result.book_id}/submit",
        json={"priority": "Normal", "approver_user_id": None, "reviewer_user_ids": []},
    )
    assert resp.status_code == 200, resp.text
    book = api_db.get(Book, result.book_id)
    api_db.refresh(book)
    assert book.approval_state == "pending"
    assert len(book.versions[-1].approval_steps) == 1
    step = book.versions[-1].approval_steps[0]
    assert step.assignee_user_id == m.id
    assert step.kind == "approver"


def test_submit_rejects_explicit_approver_override(api_db: Session) -> None:
    _employee(api_db, "G100", "A Reporter")
    a = _user(api_db, email="a@x.ae", role=INMATE_REPORTER_ROLE, employee_id="G100")
    _configured_manager(api_db, email="m@x.ae")
    n = _configured_manager(api_db, email="n@x.ae", configure=False)
    result = _generate(api_db, user=a, fields=_complete_fields())
    with pytest.raises(Exception) as exc:
        book_service.submit_for_approval(
            api_db,
            result.book_id,
            priority="Normal",
            approver_user_id=n.id,
            reviewer_user_ids=[],
            submitted_by_user_id=a.id,
        )
    assert getattr(exc.value, "code", None) == "INMATE_REPORTER_INPUT_FORBIDDEN"


def test_submit_blocks_without_creating_steps_when_manager_unconfigured(api_db: Session) -> None:
    _employee(api_db, "G100", "A Reporter")
    a = _user(api_db, email="a@x.ae", role=INMATE_REPORTER_ROLE, employee_id="G100")
    result = _generate(api_db, user=a, fields=_complete_fields())
    with pytest.raises(Exception) as exc:
        book_service.submit_for_approval(
            api_db,
            result.book_id,
            priority="Normal",
            approver_user_id=None,
            reviewer_user_ids=[],
            submitted_by_user_id=a.id,
        )
    assert getattr(exc.value, "code", None) == "INMATE_REPORTER_MANAGER_UNAVAILABLE"
    book = api_db.get(Book, result.book_id)
    api_db.refresh(book)
    assert book.approval_state == "none"
    assert book.versions[-1].approval_steps == []


def test_incomplete_submit_rejects_without_creating_steps(api_db: Session) -> None:
    _employee(api_db, "G100", "A Reporter")
    a = _user(api_db, email="a@x.ae", role=INMATE_REPORTER_ROLE, employee_id="G100")
    _configured_manager(api_db, email="m@x.ae")
    result = _generate(api_db, user=a, fields={"inmates": [], "violation_details": "<p><br></p>"})
    with pytest.raises(Exception) as exc:
        book_service.submit_for_approval(
            api_db,
            result.book_id,
            priority="Normal",
            approver_user_id=None,
            reviewer_user_ids=[],
            submitted_by_user_id=a.id,
        )
    assert getattr(exc.value, "code", None) == "INMATE_REPORT_INCOMPLETE"
    fields = getattr(exc.value, "details", {}).get("fields", [])
    assert "report_date" in fields
    assert "inmates" in fields
    book = api_db.get(Book, result.book_id)
    api_db.refresh(book)
    assert book.approval_state == "none"


def _full_lifecycle_to_pending(api_db: Session) -> tuple[User, User, Book]:
    _employee(api_db, "G100", "A Reporter")
    a = _user(api_db, email="a@x.ae", role=INMATE_REPORTER_ROLE, employee_id="G100")
    m = _configured_manager(api_db, email="m@x.ae")
    result = _generate(api_db, user=a, fields=_complete_fields())
    book_service.submit_for_approval(
        api_db,
        result.book_id,
        priority="Normal",
        approver_user_id=None,
        reviewer_user_ids=[],
        submitted_by_user_id=a.id,
    )
    book = api_db.get(Book, result.book_id)
    api_db.refresh(book)
    return a, m, book


def test_b_can_read_pending_report_but_not_edit_or_submit(api_db: Session) -> None:
    a, _m, book = _full_lifecycle_to_pending(api_db)
    _employee(api_db, "G200", "B Reporter")
    b = _user(api_db, email="b@x.ae", role=INMATE_REPORTER_ROLE, employee_id="G200")

    client_b = _client(api_db, b)
    detail = client_b.get(f"/api/v1/books/{book.id}")
    assert detail.status_code == 200
    assert detail.json()["can_sign"] is False

    with pytest.raises(Exception) as exc:
        book_service.require_inmate_report_write_access(api_db, b, book, action="submit")
    assert getattr(exc.value, "code", None) == "INMATE_REPORTER_NOT_OWNER"

    resubmit = client_b.post(
        f"/api/v1/books/{book.id}/submit",
        json={"priority": "Normal", "approver_user_id": None, "reviewer_user_ids": []},
    )
    assert resubmit.status_code in (403, 409)
    assert a.id != b.id  # sanity: distinct accounts


def test_return_then_correct_then_resubmit_retains_owner_and_ref(api_db: Session) -> None:
    a, m, book = _full_lifecycle_to_pending(api_db)
    original_ref = book.ref_number
    version = book.versions[-1]
    step = version.approval_steps[0]
    book_service.decide_step(
        api_db, book.id, user_id=m.id, version_id=version.id, decision="returned", note="fix it"
    )
    api_db.refresh(book)
    assert book.approval_state == "returned"

    # B loses access once returned.
    _employee(api_db, "G200", "B Reporter")
    b = _user(api_db, email="b@x.ae", role=INMATE_REPORTER_ROLE, employee_id="G200")
    client_b = _client(api_db, b)
    assert client_b.get(f"/api/v1/books/{book.id}").status_code == 404

    corrected = _generate(
        api_db,
        user=a,
        fields=_complete_fields(violation_details="<p>corrected narrative</p>"),
        revise_of_book_id=book.id,
    )
    api_db.refresh(book)
    assert book.ref_number == original_ref
    assert book.approval_state == "none"

    book_service.submit_for_approval(
        api_db,
        book.id,
        priority="Normal",
        approver_user_id=None,
        reviewer_user_ids=[],
        submitted_by_user_id=a.id,
    )
    api_db.refresh(book)
    assert book.approval_state == "pending"
    assert corrected.book_id == book.id
    assert step.id != book.versions[-1].approval_steps[0].id  # a fresh step, not reused


def _give_manager_a_signature(db: Session, manager_user: User) -> None:
    """Round-trips through the real save path so ``resolve_signature`` (used
    by ``sign_book``) finds it — it resolves against its own ``get_settings``
    binding, unpatched here, so a manually-assigned ``signature_path`` under
    an unrelated tmp dir would silently fail the containment check."""
    import io

    from PIL import Image

    from app.services import user_signature_service

    buf = io.BytesIO()
    Image.new("RGBA", (80, 40), (0, 0, 0, 255)).save(buf, format="PNG")
    user_signature_service.save_signature(db, manager_user, "mgr_sig.png", buf.getvalue())


def test_manager_approves_and_signed_pdf_retains_reporter_g_number(api_db: Session) -> None:
    a, m, book = _full_lifecycle_to_pending(api_db)
    _give_manager_a_signature(api_db, m)

    version = book.versions[-1]
    book_service.sign_book(api_db, book.id, user_id=m.id, version_id=version.id)
    api_db.refresh(book)
    assert book.approval_state == "approved"
    api_db.refresh(version)
    assert version.fields["submitter_g"] == "G100"

    _employee(api_db, "G200", "B Reporter")
    b = _user(api_db, email="b@x.ae", role=INMATE_REPORTER_ROLE, employee_id="G200")
    for user in (a, b):
        client = _client(api_db, user)
        detail = client.get(f"/api/v1/books/{book.id}")
        assert detail.status_code == 200


def test_signed_docx_fallback_never_served_as_pdf(api_db: Session) -> None:
    """When PDF conversion fails at sign time, the approval flow's existing
    DOCX fallback (``signed_primary = pdf_path or docx_path`` in
    ``book_service.sign_book``) stores a ``.docx`` path in
    ``version.signed_pdf_path`` despite the field's name. Both routes that
    can serve that column must treat it as "no PDF available", never leak
    the Word bytes under a ``format=pdf``/``application/pdf`` response —
    this was a real bug caught by E2E browser testing against the live app:
    the download route served real DOCX bytes with a DOCX content-type for
    a ``format=pdf`` request. Places the physical file directly (rather than
    driving the full sign flow, whose internal settings resolution in this
    suite writes outside the patched ``tmp_path`` data dir) so the resolver
    genuinely finds a file and reaches the fix under test."""
    a, m, book = _full_lifecycle_to_pending(api_db)
    _give_manager_a_signature(api_db, m)
    version = book.versions[-1]
    book_service.sign_book(api_db, book.id, user_id=m.id, version_id=version.id)
    api_db.refresh(book)
    api_db.refresh(version)
    assert book.approval_state == "approved"

    data_dir = document_service.get_settings().data_dir
    fake_signed_docx = data_dir / "book_attachments" / "regression-signed.docx"
    fake_signed_docx.parent.mkdir(parents=True, exist_ok=True)
    fake_signed_docx.write_bytes(b"PK\x03\x04fake-docx-bytes")
    version.signed_pdf_path = "book_attachments/regression-signed.docx"
    api_db.commit()

    client_a = _client(api_db, a)
    download = client_a.get(f"/api/v1/documents/{version.document_id}/download?format=pdf")
    assert download.status_code == 404
    assert download.json()["error"]["code"] == "PDF_NOT_AVAILABLE"

    signed_doc = client_a.get(f"/api/v1/books/{book.id}/versions/{version.id}/signed-document")
    assert signed_doc.status_code == 404


def test_approved_report_cannot_be_edited_or_resubmitted(api_db: Session) -> None:
    a, m, book = _full_lifecycle_to_pending(api_db)
    _give_manager_a_signature(api_db, m)
    version = book.versions[-1]
    book_service.sign_book(api_db, book.id, user_id=m.id, version_id=version.id)
    api_db.refresh(book)

    with pytest.raises(Exception) as exc:
        book_service.require_inmate_report_write_access(api_db, a, book, action="revise")
    assert getattr(exc.value, "code", None) == "INMATE_REPORTER_STATE_LOCKED"


def test_download_rejects_docx_and_original_for_reporter(api_db: Session) -> None:
    a, _m, book = _full_lifecycle_to_pending(api_db)
    document_id = book.versions[-1].document_id
    client_a = _client(api_db, a)
    docx = client_a.get(f"/api/v1/documents/{document_id}/download?format=docx")
    assert docx.status_code == 403
    original = client_a.get(f"/api/v1/documents/{document_id}/download?format=pdf&original=true")
    assert original.status_code == 403


# ---------------------------------------------------------------------------
# 5. Race/identity edge cases
# ---------------------------------------------------------------------------


def test_identity_changed_blocks_stale_draft_write(api_db: Session) -> None:
    _employee(api_db, "G100", "A Reporter")
    _employee(api_db, "G300", "A Reporter Relinked")
    a = _user(api_db, email="a@x.ae", role=INMATE_REPORTER_ROLE, employee_id="G100")
    result = _generate(api_db, user=a, fields={"inmates": []})
    auth_service.set_user_employee_link(api_db, a.id, employee_id="G300", actor="admin@x.ae")
    api_db.refresh(a)
    book = api_db.get(Book, result.book_id)
    with pytest.raises(Exception) as exc:
        book_service.require_inmate_report_write_access(api_db, a, book, action="revise")
    assert getattr(exc.value, "code", None) == "INMATE_REPORTER_IDENTITY_CHANGED"


def test_duplicate_submit_cannot_reopen_pending_state(api_db: Session) -> None:
    a, _m, book = _full_lifecycle_to_pending(api_db)
    with pytest.raises(Exception) as exc:
        book_service.submit_for_approval(
            api_db,
            book.id,
            priority="Normal",
            approver_user_id=None,
            reviewer_user_ids=[],
            submitted_by_user_id=a.id,
        )
    # Pending already — the generic awaiting-signature/already-signed guards
    # (or the write-access state check) must refuse a second submission.
    assert exc.value is not None


# ---------------------------------------------------------------------------
# 6. Legacy records + unrelated services stay correctly gated
# ---------------------------------------------------------------------------


def test_legacy_versionless_pending_inmate_record_is_shared_readable(api_db: Session) -> None:
    """A pre-migration/imported record with no BookVersion still shares by
    state — original_creator_user_id is None, never claimed by the reader."""
    book = Book(
        category_id="INV",
        ref_number="NAT-9001",
        subject="Inmate Conduct Violations — legacy",
        approval_state="approved",
    )
    api_db.add(book)
    api_db.commit()
    _employee(api_db, "G200", "B Reporter")
    b = _user(api_db, email="b@x.ae", role=INMATE_REPORTER_ROLE, employee_id="G200")
    client_b = _client(api_db, b)
    resp = client_b.get(f"/api/v1/books/{book.id}")
    assert resp.status_code == 200
    assert resp.json()["original_creator_user_id"] is None


def test_other_service_and_deleted_voided_books_stay_hidden(api_db: Session) -> None:
    api_db.add(BookCategory(id="HR", prefix="HR", name_en="HR", name_ar="HR"))
    other = Book(
        category_id="HR",
        classification_code="13/1",
        ref_number="HR-0001",
        subject="General Book — unrelated",
    )
    deleted = Book(
        category_id="INV",
        ref_number="NAT-9002",
        subject="Inmate Conduct Violations — gone",
        approval_state="approved",
        deleted_at=__import__("datetime").datetime(2026, 1, 1),
    )
    voided = Book(
        category_id="INV",
        ref_number="NAT-9003",
        subject="Inmate Conduct Violations — voided",
        approval_state="approved",
        voided_at=__import__("datetime").datetime(2026, 1, 1),
    )
    api_db.add_all([other, deleted, voided])
    api_db.commit()
    _employee(api_db, "G200", "B Reporter")
    b = _user(api_db, email="b@x.ae", role=INMATE_REPORTER_ROLE, employee_id="G200")
    client_b = _client(api_db, b)
    for book in (other, deleted, voided):
        resp = client_b.get(f"/api/v1/books/{book.id}")
        assert resp.status_code == 404, f"{book.ref_number} leaked to inmate_reporter"


# ---------------------------------------------------------------------------
# Route allowlist (deps.get_current_user)
# ---------------------------------------------------------------------------


def test_route_allowlist_blocks_unrelated_authenticated_routes(api_db: Session) -> None:
    a = _user(api_db, email="a@x.ae", role=INMATE_REPORTER_ROLE)
    client = _client(api_db, a)
    for method, path in (
        ("GET", "/api/v1/dashboard/layout"),
        ("GET", "/api/v1/employees"),
        ("GET", "/api/v1/managers"),
        ("GET", "/api/v1/permits"),
    ):
        resp = client.request(method, path)
        assert resp.status_code == 403, f"{method} {path} leaked past the allowlist"


def test_route_allowlist_permits_the_named_surface(api_db: Session) -> None:
    a = _user(api_db, email="a@x.ae", role=INMATE_REPORTER_ROLE)
    client = _client(api_db, a)
    assert client.get("/api/v1/auth/me").status_code == 200
    assert client.get("/api/v1/identity/me").status_code == 200
    assert client.get("/api/v1/book-categories").status_code == 200
    assert client.get("/api/v1/books").status_code == 200
    assert client.get("/api/v1/inmate-violations/nationalities").status_code == 200


def test_reporter_can_read_own_photo_but_not_other_employees(
    api_db: Session, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from app.api.v1 import employees

    own = _employee(api_db, "G-REPORTER", "Reporter")
    other = _employee(api_db, "G-OTHER", "Other")
    reporter = _user(api_db, email="reporter@x.ae", role=INMATE_REPORTER_ROLE, employee_id=own.id)
    settings = Settings(data_dir=tmp_path / "data")
    monkeypatch.setattr(employees, "get_settings", lambda: settings)
    settings.vault_dir.mkdir(parents=True)
    (settings.vault_dir / "reporter.png").write_bytes(b"photo")
    api_db.add(
        VaultFile(employee_id=own.id, kind="photo", filename="reporter.png", path="reporter.png")
    )
    api_db.commit()

    client = _client(api_db, reporter)
    photo_url = client.get("/api/v1/identity/me").json()["photo_url"]
    photo = client.get(photo_url)
    assert photo.content == b"photo"
    # A cached copy is confirmed, not sent again; permission is still checked first.
    known = {"If-None-Match": photo.headers["etag"]}
    unchanged = client.get(photo_url, headers=known)
    assert (unchanged.status_code, unchanged.content) == (304, b"")
    assert client.get(photo_url, headers={"If-None-Match": '"other"'}).content == b"photo"
    assert client.get(f"/api/v1/employees/{other.id}/photo", headers=known).status_code == 403


def test_route_allowlist_does_not_affect_other_roles(api_db: Session) -> None:
    op = _user(api_db, email="op@x.ae", role=OPERATOR_ROLE)
    client = _client(api_db, op)
    assert client.get("/api/v1/books").status_code == 200


def test_unauthenticated_request_still_401s(api_db: Session) -> None:
    client = _client(api_db, None)
    resp = client.get("/api/v1/books")
    assert resp.status_code == 401


# ---------------------------------------------------------------------------
# Job ownership
# ---------------------------------------------------------------------------


def test_job_polling_is_owner_scoped(api_db: Session) -> None:
    from app.services import job_registry

    a = _user(api_db, email="a@x.ae", role=INMATE_REPORTER_ROLE)
    b = _user(api_db, email="b@x.ae", role=INMATE_REPORTER_ROLE)
    job_id = job_registry.submit_job(owner_user_id=a.id)
    job_registry.set_done(job_id, book_id=1, submission_id="s", documents=[])

    client_a = _client(api_db, a)
    ok = client_a.get(f"/api/v1/jobs/{job_id}")
    assert ok.status_code == 200

    client_b = _client(api_db, b)
    denied = client_b.get(f"/api/v1/jobs/{job_id}")
    assert denied.status_code == 404


def test_inmate_reporter_report_create_forces_linked_signer(
    api_db: Session, monkeypatch: pytest.MonkeyPatch
) -> None:
    from app.services import report_service, word_book_service

    reporter_employee = _employee(api_db, "G-REPORTER", "Reporter")
    reporter = _user(
        api_db,
        email="reporter-report@x.ae",
        role=INMATE_REPORTER_ROLE,
        employee_id=reporter_employee.id,
    )
    api_db.add(BookCategory(id="GS", prefix="GS"))
    api_db.commit()
    monkeypatch.setattr(
        report_service,
        "_resolve_signer",
        lambda _db, _emp: ("Reporter", "Officer", "signature.png"),
    )
    created: dict[str, Any] = {}

    def create_report(_db, **kwargs):
        created.update(kwargs)
        return word_book_service.WordSessionInfo(
            book_id=20,
            ref_number="REPORT-20",
            token="token",
            filename="REPORT-20.docx",
            word_url="ms-word:ofe|u|https://example.test/dav/token/REPORT-20.docx",
            dav_url="https://example.test/dav/token/REPORT-20.docx",
        )

    monkeypatch.setattr(word_book_service, "create_report_word_book", create_report)
    client = _client(api_db, reporter)

    mismatch = client.post(
        "/api/v1/books/word-sessions",
        json={"subject": "Report", "signer_employee_id": "G-OTHER"},
    )
    assert mismatch.status_code == 403
    assert mismatch.json()["error"]["code"] == "INMATE_REPORTER_IDENTITY_MISMATCH"

    created_report = client.post(
        "/api/v1/books/word-sessions", json={"subject": "Report", "sign": False}
    )
    assert created_report.status_code == 201, created_report.text
    assert created["signer_employee_id"] == reporter_employee.id
    assert created["sign"] is True
    assert created["recipient_id"] is None


def test_inmate_reporter_report_create_requires_linked_employee(api_db: Session) -> None:
    reporter = _user(api_db, email="reporter-unlinked@x.ae", role=INMATE_REPORTER_ROLE)
    response = _client(api_db, reporter).post(
        "/api/v1/books/word-sessions", json={"subject": "Report"}
    )
    assert response.status_code == 409
    assert response.json()["error"]["code"] == "INMATE_REPORTER_EMPLOYEE_REQUIRED"


def test_inmate_reporter_requires_signature_and_cannot_create_general_book(
    api_db: Session, monkeypatch: pytest.MonkeyPatch
) -> None:
    from app.services import report_service

    employee = _employee(api_db, "G-REPORTER", "Reporter")
    reporter = _user(
        api_db, email="reporter-no-sig@x.ae", role=INMATE_REPORTER_ROLE, employee_id=employee.id
    )
    api_db.add(BookCategory(id="GS", prefix="GS"))
    api_db.commit()
    monkeypatch.setattr(report_service, "_resolve_signer", lambda _db, _emp: ("Reporter", "", None))
    client = _client(api_db, reporter)

    missing_signature = client.post("/api/v1/books/word-sessions", json={"subject": "Report"})
    assert missing_signature.status_code == 409
    assert missing_signature.json()["error"]["code"] == "SIGNATURE_REQUIRED"

    general_book = client.post(
        "/api/v1/books/word-sessions",
        json={"subject": "General", "classification_code": "1"},
    )
    assert general_book.status_code == 422
    assert general_book.json()["error"]["code"] == "INMATE_REPORTER_INPUT_FORBIDDEN"
    assert not perm_service.has_capability(api_db, reporter, "books.create")
    assert not perm_service.has_capability(api_db, reporter, "books.edit")


def test_inmate_reporter_signature_routes_are_allowed(api_db: Session, monkeypatch) -> None:
    from app.services import user_signature_service

    reporter = _user(api_db, email="reporter-signature@x.ae", role=INMATE_REPORTER_ROLE)
    monkeypatch.setattr(user_signature_service, "resolve_signature", lambda _user: None)
    monkeypatch.setattr(
        user_signature_service, "save_signature", lambda _db, user, _name, _data: user
    )
    client = _client(api_db, reporter)

    missing = client.get("/api/v1/signatures/me")
    assert missing.status_code == 404
    assert missing.json()["error"]["code"] == "SIGNATURE_NOT_FOUND"

    saved = client.post(
        "/api/v1/auth/me/signature",
        files={"file": ("signature.png", b"signature", "image/png")},
    )
    assert saved.status_code == 200, saved.text


def test_signed_report_submit_routes_to_manager_pending_worklist(api_db: Session) -> None:
    from app.db.models import BookVersion

    employee = _employee(api_db, "G-REPORTER", "Reporter")
    reporter = _user(
        api_db, email="reporter-submit@x.ae", role=INMATE_REPORTER_ROLE, employee_id=employee.id
    )
    manager_user = _configured_manager(api_db, email="report-manager@x.ae")
    api_db.add(BookCategory(id="GS", prefix="GS"))
    api_db.flush()
    book = Book(
        category_id="GS",
        ref_number="REPORT-501",
        subject="A report",
        approval_state="none",
        submitted_by_user_id=reporter.id,
    )
    api_db.add(book)
    api_db.flush()
    version = BookVersion(
        book_id=book.id,
        version_no=1,
        trigger="initial",
        status="approved",
        template_id="Report",
        fields={"signer_employee_id": employee.id, "signed": True},
        created_by_user_id=reporter.id,
        signed_pdf_path="signed/report.pdf",
        signed_by_user_id=reporter.id,
        manager_sig_embedded=True,
    )
    api_db.add(version)
    api_db.commit()

    response = _client(api_db, reporter).post(
        f"/api/v1/books/{book.id}/submit",
        json={"priority": "Normal", "approver_user_id": None, "reviewer_user_ids": []},
    )
    assert response.status_code == 200, response.text
    api_db.refresh(book)
    assert book.approval_state == "pending"
    assert book.doc_manager_id is not None
    assert book.versions[-1].approval_steps[0].assignee_user_id == manager_user.id

    pending = _client(api_db, manager_user).get(
        "/api/v1/books/approval-log",
        params={"scope": "received", "kind": "reviewer", "status": "pending"},
    )
    assert pending.status_code == 200, pending.text
    assert book.id in {item["book_id"] for item in pending.json()["items"]}


def test_inmate_reporter_cannot_edit_another_report_or_general_book(api_db: Session) -> None:
    from app.db.models import BookVersion

    _employee(api_db, "G-REPORTER", "Reporter")
    owner = _user(
        api_db,
        email="report-owner@x.ae",
        role=INMATE_REPORTER_ROLE,
        employee_id="G-REPORTER",
    )
    other = _user(
        api_db,
        email="report-other@x.ae",
        role=INMATE_REPORTER_ROLE,
        employee_id="G-REPORTER",
    )
    api_db.add(BookCategory(id="GS", prefix="GS"))
    api_db.flush()
    report = Book(
        category_id="GS",
        ref_number="REPORT-502",
        approval_state="none",
        submitted_by_user_id=owner.id,
    )
    pending_report = Book(
        category_id="GS",
        ref_number="REPORT-503",
        approval_state="pending",
        submitted_by_user_id=owner.id,
    )
    general = Book(category_id="GS", ref_number="GS/1/2026", approval_state="none")
    api_db.add_all([report, pending_report, general])
    api_db.flush()
    api_db.add_all(
        [
            BookVersion(
                book_id=report.id,
                version_no=1,
                trigger="initial",
                status="none",
                template_id="Report",
                created_by_user_id=owner.id,
            ),
            BookVersion(
                book_id=pending_report.id,
                version_no=1,
                trigger="initial",
                status="pending",
                template_id="Report",
                created_by_user_id=owner.id,
            ),
            BookVersion(
                book_id=general.id,
                version_no=1,
                trigger="initial",
                status="none",
                template_id="General Book",
                created_by_user_id=owner.id,
            ),
        ]
    )
    api_db.commit()
    client = _client(api_db, other)
    assert client.get(f"/api/v1/books/{report.id}/word-sessions/status").status_code == 403
    assert client.get(f"/api/v1/books/{general.id}/word-sessions/status").status_code == 403
    assert client.get(f"/api/v1/books/{pending_report.id}").status_code == 404


def test_reporter_can_list_and_read_own_active_word_report(api_db: Session) -> None:
    from app.db.models import BookEditSession

    _employee(api_db, "G-REPORTER", "Reporter")
    reporter = _user(
        api_db, email="report-active@x.ae", role=INMATE_REPORTER_ROLE, employee_id="G-REPORTER"
    )
    api_db.add(BookCategory(id="GS", prefix="GS"))
    api_db.flush()
    book = Book(
        category_id="GS",
        ref_number="REPORT-700",
        subject="Active Report",
        approval_state="none",
        submitted_by_user_id=reporter.id,
    )
    api_db.add(book)
    api_db.flush()
    api_db.add(
        BookEditSession(
            book_id=book.id,
            user_id=reporter.id,
            token="active-report-token",
            working_path="working.docx",
            state="active",
        )
    )
    api_db.commit()
    client = _client(api_db, reporter)

    listed = client.get("/api/v1/books", params={"service_id": "Report"})
    assert listed.status_code == 200, listed.text
    item = next(entry for entry in listed.json()["items"] if entry["id"] == book.id)
    assert item["edit_session"] is not None

    detail = client.get(f"/api/v1/books/{book.id}")
    assert detail.status_code == 200, detail.text
    assert detail.json()["edit_session"] is not None
