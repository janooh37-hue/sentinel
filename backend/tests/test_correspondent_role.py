"""The correspondent role: guards and supervisors who write in Books Ledger.

They create General Books and Reports under their own name, open only what they
wrote, received or review, and never approve their own paper. A guard does not see
the department's shared correspondence; a supervisor does.
"""

from __future__ import annotations

from collections.abc import Callable
from datetime import datetime, timedelta
from pathlib import Path

import docx
import pymupdf
import pytest
from alembic import command
from fastapi.testclient import TestClient
from PIL import Image
from sqlalchemy import create_engine, select, text
from sqlalchemy.orm import Session, object_session, sessionmaker

from app.api.v1 import documents as documents_api
from app.core import signature as signature_core
from app.core.clock import utcnow
from app.core.roles import CORRESPONDENT_ROLE
from app.db.ld_org import LedgerDesignation, LedgerMemberRole
from app.db.models import (
    Book,
    BookCategory,
    BookEditSession,
    BookPost,
    Document,
    Employee,
    PostDelivery,
    User,
    UserPermission,
)
from app.services import (
    document_service,
    ld_flow,
    ld_folders_post,
    ld_org,
    ld_tasks,
    perm_service,
    report_service,
    word_book_service,
)
from tests.fleet_support import FleetEnv, _user, general_book
from tests.fleet_support import fleet_env as fleet_env
from tests.test_ld_tasks import _deliver
from tests.test_migration_books_ledger_capability import _config

API = "/api/v1"


@pytest.fixture()
def env(fleet_env: FleetEnv, monkeypatch: pytest.MonkeyPatch) -> FleetEnv:
    for module in (word_book_service, report_service):
        monkeypatch.setattr(module, "get_settings", lambda: fleet_env.settings)
    monkeypatch.setattr(word_book_service, "convert_docx_to_pdf", lambda _: None)
    monkeypatch.setattr(
        documents_api,
        "SessionLocal",
        sessionmaker(bind=fleet_env.db.get_bind(), expire_on_commit=False),
    )
    perm_service.seed_role_defaults(fleet_env.db)
    return fleet_env


def _person(
    db: Session, code: str, position: str, department: str = "Security", **employee: object
) -> User:
    db.add(
        Employee(
            id=code,
            name_en=f"{position} {code}",
            name_ar=code,
            position=position,
            department=department,
            status="Active",
            **employee,
        )
    )
    db.flush()
    return _user(db, email=f"{code.lower()}@post.test", role=CORRESPONDENT_ROLE, employee_id=code)


@pytest.fixture()
def guard(env: FleetEnv) -> User:
    row = _person(env.db, "G8001", "Security Guard")
    env.db.commit()
    return row


def _sign_up(env: FleetEnv, user: User) -> None:
    assert user.employee_id is not None
    path = signature_core.employee_signature_path(env.settings.vault_dir, user.employee_id)
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.new("RGBA", (100, 40), (0, 0, 0, 255)).save(path)


def _code(response: object) -> str:
    return response.json()["error"]["code"]  # type: ignore[attr-defined]


def _report(env: FleetEnv, client: TestClient, user: User) -> Book:
    response = client.post(
        f"{API}/books/word-sessions",
        json={"subject": "Night shift", "signer_employee_id": user.employee_id, "sign": False},
    )
    assert response.status_code == 201, response.text
    return env.book(response.json()["book_id"])


def _finish(env: FleetEnv, client: TestClient, book: Book) -> None:
    session = env.db.scalars(
        select(BookEditSession).where(
            BookEditSession.book_id == book.id, BookEditSession.state == "active"
        )
    ).one()
    session.last_put_at = datetime.now()
    env.db.commit()
    response = client.post(f"{API}/books/{book.id}/word-sessions/finish")
    assert response.status_code == 200, response.text


# ─── What the role may write ──────────────────────────────────────────────────


def test_writes_only_general_books_and_reports_in_three_categories(
    env: FleetEnv, guard: User
) -> None:
    caps = perm_service.effective_caps(env.db, guard)
    assert {cap for cap in caps if cap.startswith("books.service.")} == {
        "books.service.General Book",
        "books.service.Report",
    }
    assert {cap for cap in caps if cap.startswith("books.writecategory.")} == {
        "books.writecategory.12/1",
        "books.writecategory.13/1",
        "books.writecategory.15/1",
    }
    assert not caps & {"books.view", "books.edit", "books.approve", "ledger.view", "books.secret"}

    leave_form = "Leave Application Form"
    category = document_service.record_category_for_template(leave_form)
    env.db.add(BookCategory(id=category, prefix=category))
    env.db.commit()
    client = env.client(guard)
    book = {"subject": "s", "body": "<p>b</p>"}

    def generate(template: str, code: str | None) -> int:
        return client.post(
            f"{API}/documents/generate",
            json={
                "template_id": template,
                "employee_id": None,
                "fields": book,
                "classification_code": code,
                "commit": True,
            },
        ).status_code

    assert generate("General Book", "12/1") == 202
    assert generate("General Book", "7/1") == 403
    assert generate(leave_form, None) == 403
    # The raw Records create route files a paper no service covers.
    raw = client.post(f"{API}/books", json={"category_id": "GS", "subject": "s"})
    assert raw.status_code == 403, raw.text


def test_palette_offers_only_forms_the_author_can_write(env: FleetEnv, guard: User) -> None:
    client = env.client(guard)

    def forms(query: str) -> set[str]:
        result = client.get(f"{API}/search/palette", params={"q": query}).json()
        return {a["path"] for a in result["actions"] if a["path"].startswith("/services/")}

    assert "/services/leave_application" not in forms("")
    assert not forms("leave")
    assert forms("letter") == {"/services/general_book"}
    perm_service.set_user_override(env.db, guard.id, "books.author", "deny")
    assert not forms("letter")


def test_an_administrator_can_add_a_service_for_one_person(env: FleetEnv, guard: User) -> None:
    perm_service.set_user_override(
        env.db, guard.id, "books.service.Leave Application Form", "grant"
    )
    assert perm_service.has_capability(env.db, guard, "books.service.Leave Application Form")


# ─── Whose papers they open ───────────────────────────────────────────────────


def test_opens_only_their_own_papers(env: FleetEnv, guard: User) -> None:
    other = _person(env.db, "G8002", "Security Guard")
    env.db.commit()
    own = general_book(env, guard, "15/1")
    foreign = general_book(env, other, "15/1")
    client = env.client(guard)
    assert [row["id"] for row in client.get(f"{API}/books").json()["items"]] == [own.id]
    assert client.get(f"{API}/books/{own.id}").json()["can_author"] is True
    for path in (
        f"{API}/books/{foreign.id}",
        f"{API}/books/by-ref/{foreign.ref_number}",
        f"{API}/books/{foreign.id}/versions/{foreign.versions[-1].id}/fields",
        f"{API}/documents/{foreign.versions[-1].document_id}/download",
    ):
        assert client.get(path).status_code in (403, 404), path
    assert client.get(f"{API}/books", params={"q": foreign.ref_number}).json()["items"] == []
    # Both papers match the same subject. Search must apply the same access as opening them.
    matches = client.get(f"{API}/search/palette", params={"q": own.subject}).json()
    assert [r["path"] for r in matches["records"]] == [f"/books/{own.id}"]
    by_ref = client.get(f"{API}/search/palette", params={"q": foreign.ref_number}).json()
    assert by_ref["records"] == []


# ─── The name on a Report ─────────────────────────────────────────────────────


def test_report_carries_the_authors_own_name_and_signature(env: FleetEnv, guard: User) -> None:
    client = env.client(guard)
    url = f"{API}/books/word-sessions"
    refused = client.post(url, json={"subject": "s", "signer_employee_id": "G7101"})
    assert (refused.status_code, _code(refused)) == (403, "REPORT_IDENTITY_MISMATCH")
    unsigned = client.post(url, json={"subject": "s", "signer_employee_id": guard.employee_id})
    assert (unsigned.status_code, _code(unsigned)) == (409, "REPORT_SIGNATURE_REQUIRED")
    # The rendered path takes any signer, so it is closed.
    rendered = client.post(
        f"{API}/documents/generate",
        json={
            "template_id": "Report",
            "employee_id": None,
            "fields": {"subject": "s", "signer_id": "G7101"},
            "commit": True,
        },
    )
    assert (rendered.status_code, _code(rendered)) == (403, "REPORT_WORD_ONLY")
    assert env.db.scalars(select(Book)).all() == []

    _sign_up(env, guard)
    report = _report(env, client, guard)  # Asked not to sign; signed all the same.
    _finish(env, client, report)
    env.db.refresh(report)
    version = report.versions[-1]
    assert version.fields["signer_employee_id"] == guard.employee_id
    assert version.fields["signed"] is True and version.signed_by_user_id == guard.id
    assert report.approval_state == "approved"

    # Neither a General Book written over it nor a lost permission drops the name.
    overwritten = client.post(
        f"{API}/documents/generate",
        json={
            "template_id": "General Book",
            "employee_id": None,
            "fields": {"subject": "s", "body": "<p>b</p>"},
            "revise_of_book_id": report.id,
            "commit": True,
        },
    )
    assert (overwritten.status_code, _code(overwritten)) == (403, "REPORT_WORD_ONLY")
    # Another author's Report does not say what it is.
    other = _person(env.db, "G8003", "Security Guard")
    env.db.commit()
    hidden = env.client(other).post(
        f"{API}/documents/generate",
        json={
            "template_id": "General Book",
            "employee_id": None,
            "fields": {"subject": "s", "body": "<p>b</p>"},
            "revise_of_book_id": report.id,
            "commit": True,
        },
    )
    assert (hidden.status_code, _code(hidden)) == (403, "FORBIDDEN")
    perm_service.set_user_override(env.db, guard.id, "books.author", "deny")
    renamed = client.post(url, json={"subject": "s", "signer_employee_id": "G7101"})
    assert (renamed.status_code, _code(renamed)) == (403, "REPORT_IDENTITY_MISMATCH")
    perm_service.set_user_override(env.db, guard.id, "books.author", None)

    # Reopened and corrected, it is approved again on finish, as for other staff.
    assert client.post(f"{API}/books/{report.id}/word-sessions").status_code == 201
    _finish(env, client, report)
    env.db.refresh(report)
    assert len(report.versions) == 2 and report.approval_state == "approved"


def test_finish_rechecks_the_signer(env: FleetEnv, guard: User) -> None:
    _sign_up(env, guard)
    client = env.client(guard)
    report = _report(env, client, guard)
    session = env.db.scalars(select(BookEditSession)).one()
    session.signer_employee_id, session.last_put_at = "G7101", datetime.now()
    env.db.commit()
    refused = client.post(f"{API}/books/{report.id}/word-sessions/finish")
    assert (refused.status_code, _code(refused)) == (403, "REPORT_IDENTITY_MISMATCH")


def test_account_without_an_employee_writes_no_report(env: FleetEnv) -> None:
    user = _user(env.db, email="nobody@post.test", role=CORRESPONDENT_ROLE)
    env.db.commit()
    refused = env.client(user).post(
        f"{API}/books/word-sessions", json={"subject": "s", "signer_employee_id": "G7101"}
    )
    assert (refused.status_code, _code(refused)) == (409, "REPORT_EMPLOYEE_REQUIRED")


# ─── Own papers, not records administration ───────────────────────────────────


def test_revises_own_paper_and_sends_it_to_the_signing_manager(env: FleetEnv, guard: User) -> None:
    book = general_book(env, guard, "15/1")
    client = env.client(guard)
    fields = client.get(f"{API}/books/{book.id}/versions/{book.versions[-1].id}/fields")
    assert fields.status_code == 200, fields.text
    revised = client.post(
        f"{API}/documents/generate",
        json={
            "template_id": "General Book",
            "employee_id": None,
            "fields": {"subject": "Corrected", "body": "<p>b</p>"},
            "classification_code": "15/1",
            "revise_of_book_id": book.id,
            "commit": True,
        },
    )
    assert revised.status_code == 202, revised.text
    job = client.get(f"{API}/jobs/{revised.json()['job_id']}").json()
    assert job["status"] == "done", job
    env.db.commit()  # The job wrote on its own connection; end this snapshot.
    env.db.expire_all()
    current = env.book(book.id).versions[-1]  # An unsent draft is replaced in place.
    assert (current.fields["subject"], current.trigger) == ("Corrected", "draft-edit")
    assert client.get(f"{API}/books/approvers").status_code == 200
    sent = client.post(f"{API}/books/{book.id}/submit", json={"approver_user_id": env.line.id})
    assert sent.status_code == 200, sent.text
    assert sent.json()["approval_state"] == "pending"


def test_cannot_approve_or_replace_a_signature_on_their_own_paper(
    env: FleetEnv, guard: User
) -> None:
    """``books.edit`` would let the author file any upload as the signed copy."""
    book = general_book(env, guard, "15/1")
    client = env.client(guard)
    upload = {"file": ("signed.pdf", b"%PDF-1.4", "application/pdf")}
    base = f"{API}/books/{book.id}"
    attempts = [
        client.post(f"{base}/attachments", files=upload, data={"as_signed": "true"}),
        client.post(f"{base}/attachments", files=upload),
        client.put(f"{base}/attachments/0", files=upload),
        client.delete(f"{base}/attachments/0"),
        client.put(f"{base}/signed-copy", files=upload),
        client.delete(f"{base}/signed-copy"),
        client.post(f"{base}/sign", json={"version_id": book.versions[-1].id}),
        client.post(f"{API}/general-book/recipients", json={"name": "x"}),
        client.post(f"{API}/notify/1/refresh-delivery"),
        client.delete(base),
    ]
    assert [response.status_code for response in attempts] == [403] * len(attempts)
    assert env.book(book.id).approval_state != "approved"


@pytest.mark.parametrize("signed", [False, True])
def test_attaches_files_only_while_writing(
    env: FleetEnv, guard: User, monkeypatch: pytest.MonkeyPatch, signed: bool
) -> None:
    def one_page(docx: Path) -> Path:  # Stands in for Word.
        with pymupdf.open() as pdf:
            pdf.new_page()
            pdf.save(docx.with_suffix(".pdf"))
        return docx.with_suffix(".pdf")

    monkeypatch.setattr(document_service, "convert_docx_to_pdf", one_page)
    client = env.client(guard)
    image = env.settings.data_dir.parent / "photo.png"
    Image.new("RGB", (40, 40), "white").save(image)

    def generate(name: str, **revision: int) -> list[str]:
        staged = client.post(
            f"{API}/documents/attachments/stage",
            files={"file": (name, image.read_bytes(), "image/png")},
        )
        assert staged.status_code == 200, staged.text
        response = client.post(
            f"{API}/documents/generate",
            json={
                "template_id": "General Book",
                "employee_id": None,
                "fields": {"subject": "s", "body": "<p>b</p>"},
                "classification_code": "15/1",
                "attachments": [
                    {
                        "source": "staged",
                        "staged_token": staged.json()["token"],
                        "original_name": name,
                    }
                ],
                "commit": True,
                **revision,
            },
        )
        assert response.status_code == 202, response.text
        job = client.get(f"{API}/jobs/{response.json()['job_id']}").json()
        assert job["status"] == "done", job
        env.db.commit()
        env.db.expire_all()
        book = env.book(job["book_id"])
        return [
            str(book.id),
            *(paper["original_name"] for paper in book.merged_attachment_paths or []),
        ]

    book_id, *created = generate("first.png")
    assert created == ["first.png"]
    assert generate("second.png", revise_of_book_id=int(book_id)) == [book_id, "second.png"]

    if signed:
        book = env.book(int(book_id))
        book.approval_state = book.versions[-1].status = "approved"
        env.db.commit()
    url, change = f"{API}/books/{book_id}/included-papers", {"revision": 0, "items": []}
    for response in (client.put(url, json=change), client.post(f"{url}/preview", json=change)):
        assert (response.status_code, _code(response)) == (403, "FORBIDDEN")
    assert len(env.book(int(book_id)).merged_attachment_paths or []) == 1


def _approve(book: Book) -> None:
    book.approval_state = book.versions[-1].status = "approved"


def _save_draft(book: Book) -> None:
    """Another save of the same unsent draft: same version, new document."""
    db = object_session(book)
    assert db is not None
    document = Document(
        template_id="General Book",
        ref_number=book.ref_number,
        docx_path="other.docx",
        submission_id="other",
        role="primary",
    )
    db.add(document)
    db.flush()
    book.versions[-1].document_id = document.id
    book.versions[-1].fields = {"subject": "Saved first"}


def _restrict(book: Book) -> None:
    book.confidentiality = "secret"


def _discard_word(book: Book) -> None:
    db = object_session(book)
    assert db is not None
    db.query(BookEditSession).filter_by(book_id=book.id).update({"state": "discarded"})


@pytest.mark.parametrize(
    ("path", "change", "code"),
    [
        ("app", _approve, "BOOK_CHANGED"),
        ("app", _save_draft, "BOOK_CHANGED"),
        ("app", _restrict, "BOOK_CHANGED"),
        ("word", _approve, "BOOK_CHANGED"),
        ("word", _save_draft, "BOOK_CHANGED"),
        ("word", _discard_word, "NO_ACTIVE_SESSION"),
    ],
)
def test_a_change_made_during_a_revision_is_neither_lost_nor_moved_to_the_new_text(
    env: FleetEnv,
    guard: User,
    monkeypatch: pytest.MonkeyPatch,
    path: str,
    change: Callable[[Book], None],
    code: str,
) -> None:
    book = general_book(env, guard, "15/1")
    book_id = book.id
    client = env.client(guard)
    saved: list[tuple[object, ...]] = []

    def snapshot(row: Book) -> tuple[object, ...]:
        latest = row.versions[-1]
        return (
            row.approval_state,
            row.confidentiality,
            latest.id,
            latest.document_id,
            latest.fields,
        )

    def meanwhile(_: Path) -> None:
        with Session(env.db.get_bind()) as other:
            row = other.get(Book, book_id)
            assert row is not None
            change(row)
            other.commit()
            saved.append(snapshot(row))

    if path == "app":
        monkeypatch.setattr(document_service, "convert_docx_to_pdf", meanwhile)
        started = client.post(
            f"{API}/documents/generate",
            json={
                "template_id": "General Book",
                "employee_id": None,
                "fields": {"subject": "Changed", "body": "<p>b</p>"},
                "classification_code": "15/1",
                "revise_of_book_id": book_id,
                "commit": True,
            },
        )
        assert started.status_code == 202, started.text
        job = client.get(f"{API}/jobs/{started.json()['job_id']}").json()
        assert (job["status"], job["error_code"]) == ("failed", code)
    else:
        working = env.settings.data_dir / "working.docx"
        docx.Document().save(str(working))
        env.db.add(
            BookEditSession(
                book_id=book_id,
                user_id=guard.id,
                token="t",
                working_path=str(working),
                state="active",
                last_put_at=datetime.now(),
            )
        )
        env.db.commit()
        monkeypatch.setattr(word_book_service, "convert_docx_to_pdf", meanwhile)
        finished = client.post(f"{API}/books/{book_id}/word-sessions/finish")
        assert finished.status_code == 409, finished.text
        assert _code(finished) == code
        assert working.is_file()
    env.db.rollback()
    env.db.expire_all()
    assert [snapshot(env.book(book_id))] == saved


def test_word_session_of_another_author_stays_closed(env: FleetEnv, guard: User) -> None:
    other = _person(env.db, "G8003", "Security Guard")
    env.db.commit()
    _sign_up(env, other)
    report = _report(env, env.client(other), other)
    client = env.client(guard)
    base = f"{API}/books/{report.id}/word-sessions"
    assert client.get(f"{base}/status").status_code == 403
    assert client.post(f"{base}/finish").status_code == 403
    assert client.delete(base).status_code == 403
    # Records access alone does not widen it to other people's papers.
    perm_service.set_user_override(env.db, guard.id, "books.view", "grant")
    assert client.get(f"{API}/books/{report.id}").json()["can_author"] is False
    assert client.get(f"{base}/status").status_code == 403


# ─── The shared inbox follows the position ────────────────────────────────────


def _shared(db: Session, user: User, post: BookPost) -> dict[str, bool]:
    db.expire_all()
    return {
        "open": ld_flow.can_view(db, user, post),
        "listed": post.id
        in (ld_tasks.filter_ids(db, user, "department", None, scope="inbox") or ()),
        "delivered": db.scalar(
            select(PostDelivery.id).where(
                PostDelivery.post_id == post.id, PostDelivery.user_id == user.id
            )
        )
        is not None,
        "folders": "Security" in ld_folders_post.scopes(db, user, None),
    }


def test_supervisor_shares_the_department_inbox_and_guard_does_not(
    env: FleetEnv, guard: User
) -> None:
    db = env.db
    supervisor = _person(db, "G8010", "Supervisor")
    outside = _person(db, "G8011", "Security Guard", "Operations")
    db.commit()
    assert ld_org.memberships(db, guard) == ld_org.memberships(db, supervisor) == ["Security"]
    shared = _deliver(db, outside, ["Security"])
    assert set(_shared(db, guard, shared).values()) == {False}
    assert set(_shared(db, supervisor, shared).values()) == {True}

    # Addressed by name as well as through the department, it reaches the guard.
    named = _deliver(db, outside, ["Security"], named=(guard,))
    assert _shared(db, guard, named) == {
        "open": True,
        "listed": True,
        "delivered": True,
        "folders": False,
    }

    directory = env.client(guard).get(f"{API}/book-post/org/directory").json()
    assert directory["mine"] == ["Security"] and directory["inbox"] == []
    mail = env.client(guard).get(f"{API}/book-post", params={"scope": "inbox"}).json()
    assert ([row["id"] for row in mail["items"]], mail["unread"]) == ([named.id], 1)


def test_department_post_opens_the_inbox_and_a_denial_closes_it(env: FleetEnv, guard: User) -> None:
    db = env.db
    supervisor = _person(db, "G8020", "Supervisor")
    assistant = _person(db, "G8021", "مساعد مشرف")
    db.commit()
    assert ld_org.inbox_departments(db, assistant) == []
    db.add(
        LedgerDesignation(
            name="مساعد مشرف", level="supervisor", requires_review=False, review_via=[]
        )
    )
    db.add(
        LedgerMemberRole(
            department="Security", user_id=guard.id, can_manage=True, assigned_at=utcnow()
        )
    )
    db.commit()
    assert ld_org.inbox_departments(db, assistant) == ["Security"]
    assert ld_org.inbox_departments(db, guard) == ["Security"]
    perm_service.set_user_override(db, supervisor.id, "books.ledger_team", "deny")
    assert ld_org.inbox_departments(db, supervisor) == []
    assert {user.id for user in ld_org.inbox_members(db, "Security")} == {assistant.id, guard.id}


# ─── The route follows the position ───────────────────────────────────────────


def test_routes_follow_the_position(env: FleetEnv, guard: User) -> None:
    db = env.db
    head = _person(db, "G8030", "Department Head")
    supervisor = _person(db, "G8031", "Supervisor", supervisor_id="G8030")
    clinic = _person(db, "G8032", "Supervisor", "Clinic")
    project = _person(db, "G8033", "Project Manager", "Management")
    director = _person(db, "G8034", "Director", "Management")
    guard.employee.supervisor_id = "G8031"
    db.commit()

    def route(sender: User, target: User) -> list[int | None]:
        return ld_org.route(db, sender, "Security", [target.id])

    assert route(guard, supervisor) == []
    assert route(guard, head) == [supervisor.id]
    assert route(guard, clinic) == [supervisor.id]
    assert route(guard, director) == [supervisor.id, project.id]
    assert route(supervisor, head) == []
    assert route(supervisor, director) == [head.id, project.id]
    supervisor.status = "disabled"
    db.commit()
    assert route(guard, head) == [None]  # Goes to administration, never around the vacancy.


def test_supervisor_reviews_a_guards_item_without_approval_rights(
    env: FleetEnv, guard: User
) -> None:
    db = env.db
    supervisor = _person(db, "G8041", "Supervisor")
    head = _person(db, "G8042", "Department Head", "Operations")
    guard.employee.supervisor_id = "G8041"
    db.commit()
    book = general_book(env, guard, "15/1")
    author, reviewer = env.client(guard), env.client(supervisor)
    draft = author.post(
        f"{API}/book-post/drafts",
        json={
            "department": "Security",
            "kind": "new",
            "recipient_ids": [head.id],
            "subject": "Incident",
            "body_html": "<p>Please see</p>",
            "book_ids": [book.id],
            "parent_id": None,
            "revision": 0,
        },
    )
    assert draft.status_code == 201, draft.text
    post_id = draft.json()["id"]
    permits = [
        {"user_id": user.id, "book_id": book.id, "version_id": book.versions[-1].id}
        for user in (supervisor, head)
    ]
    sent = author.post(
        f"{API}/book-post/drafts/{post_id}/send",
        json={"revision": draft.json()["revision"], "permits": permits},
    )
    assert sent.status_code == 200, sent.text
    assert sent.json()["reviewer_id"] == supervisor.id
    assert env.client(head).get(f"{API}/book-post/{post_id}").status_code == 404
    assert not perm_service.has_capability(db, supervisor, "books.approve")
    opened = reviewer.post(f"{API}/book-post/{post_id}/open")
    assert opened.status_code == 200, opened.text
    done = reviewer.post(
        f"{API}/book-post/flow/{post_id}/actions",
        json={"revision": opened.json()["revision"], "action": "approve"},
    )
    assert done.status_code == 200, done.text
    assert env.client(head).get(f"{API}/book-post/{post_id}").status_code == 200
    # Reviewing the correspondence is not signing the official Record.
    assert env.book(book.id).approval_state != "approved"


# ─── Nobody else's access changes ─────────────────────────────────────────────


def test_migration_preserves_shared_correspondence(tmp_path: Path) -> None:
    before, revision = "0157_duty_supervisor_site", "0158_books_ledger_team"
    config = _config(tmp_path / "team.db")
    command.upgrade(config, before)
    engine = create_engine(config.get_main_option("sqlalchemy.url"))
    with engine.begin() as db:
        db.execute(text("DELETE FROM role_permissions"))
        db.execute(
            text(
                "INSERT INTO role_permissions (role, capability) VALUES "
                "('operator', 'books.ledger'), ('manager', 'books.ledger'), "
                "('fleet_reporter', 'books.view')"
            )
        )
        db.execute(
            text(
                "INSERT INTO users (id, email, password_hash, role, status) "
                "VALUES (1, 'a', 'x', 'operator', 'active')"
            )
        )
        db.execute(
            text(
                "INSERT INTO user_permissions (user_id, capability, effect) "
                "VALUES (1, 'books.ledger', 'deny')"
            )
        )

    def read(query: str) -> list[tuple[object, ...]]:
        with engine.connect() as db:
            return [tuple(row) for row in db.execute(text(query))]

    team = "SELECT role FROM role_permissions WHERE capability = 'books.ledger_team' ORDER BY 1"
    overrides = "SELECT capability, effect FROM user_permissions"
    for _ in range(2):
        command.upgrade(config, revision)
        assert read(team) == [("manager",), ("operator",)]
        # A copied denial would outlive the day the ledger is given back.
        assert read(overrides) == [("books.ledger", "deny")]
        assert read("SELECT restores_deny FROM user_permissions") == [(0,)]
        # The role's own rows survive a downgrade and must not gain the inbox after it.
        with engine.begin() as db:
            db.execute(
                text(
                    "INSERT OR IGNORE INTO role_permissions (role, capability) "
                    "VALUES ('correspondent', 'books.ledger')"
                )
            )
        command.downgrade(config, before)
        assert read(team) == []
    engine.dispose()


def test_an_expired_inbox_grant_closes_before_it_is_swept(env: FleetEnv) -> None:
    supervisor = _person(env.db, "G8051", "Supervisor")
    supervisor.role = "operator"
    env.db.commit()
    perm_service.set_user_override(env.db, supervisor.id, "books.ledger_team", "deny")
    perm_service.set_user_override(
        env.db,
        supervisor.id,
        "books.ledger_team",
        "grant",
        expires_at=utcnow() + timedelta(hours=1),
    )
    assert ld_org.inbox_departments(env.db, supervisor) == ["Security"]
    row = env.db.scalars(
        select(UserPermission).where(UserPermission.user_id == supervisor.id)
    ).one()
    row.expires_at = utcnow() - timedelta(minutes=1)
    env.db.commit()
    perm_service._invalidate_caps_cache(env.db, supervisor.id)
    assert ld_org.inbox_departments(env.db, supervisor) == []
    perm_service.sweep_expired_grants(env.db)
    assert ld_org.inbox_departments(env.db, supervisor) == []


@pytest.mark.parametrize(
    ("position", "denied", "extended", "after"),
    [
        ("Supervisor", True, False, []),
        ("Supervisor", True, True, []),
        ("Supervisor", False, False, ["Security"]),  # From the position, never closed.
        ("Security Guard", False, False, []),
    ],
)
def test_the_end_of_a_temporary_grant_restores_what_was_there_before(
    env: FleetEnv, position: str, denied: bool, extended: bool, after: list[str]
) -> None:
    db, cap = env.db, "books.ledger_team"
    person = _person(db, "G8052", position)
    db.commit()
    if denied:
        perm_service.set_user_override(db, person.id, cap, "deny")
    until = utcnow() + timedelta(hours=1)
    perm_service.set_user_override(db, person.id, cap, "grant", expires_at=until)
    if extended:
        perm_service.set_user_overrides(db, person.id, [(cap, "grant", until + timedelta(hours=1))])
    assert ld_org.inbox_departments(db, person) == ["Security"]
    row = db.get(UserPermission, (person.id, cap))
    assert row is not None
    row.expires_at = utcnow() - timedelta(minutes=1)
    perm_service.commit_overrides(db, person.id)
    assert ld_org.inbox_departments(db, person) == after
    perm_service.sweep_expired_grants(db)
    assert ld_org.inbox_departments(db, person) == after
    # A person promoted later is closed out only by a real denial.
    assert (perm_service.get_user_overrides(db, person.id).get(cap) == "deny") is denied


def test_a_grant_swept_during_a_request_does_not_break_it(env: FleetEnv) -> None:
    db, cap = env.db, "books.ledger_team"
    supervisor = _person(db, "G8053", "Supervisor")
    db.commit()
    perm_service.set_user_override(
        db, supervisor.id, cap, "grant", expires_at=utcnow() - timedelta(minutes=1)
    )
    loaded = db.scalars(select(UserPermission)).all()  # As resolving capabilities does.
    assert [row.capability for row in loaded] == [cap]
    db.rollback()
    loaded = db.scalars(select(UserPermission)).all()
    with Session(db.get_bind()) as sweep:
        assert perm_service.sweep_expired_grants(sweep) == 1
    assert loaded and not perm_service.is_denied(db, supervisor, cap)


def test_giving_the_ledger_back_restores_the_shared_inbox(env: FleetEnv) -> None:
    clerk = _person(env.db, "G8050", "Clerk")
    clerk.role = "operator"
    env.db.commit()
    assert ld_org.inbox_departments(env.db, clerk) == ["Security"]
    perm_service.set_user_override(env.db, clerk.id, "books.ledger", "deny")
    assert ld_org.inbox_departments(env.db, clerk) == []
    perm_service.set_user_override(env.db, clerk.id, "books.ledger", None)
    assert ld_org.inbox_departments(env.db, clerk) == ["Security"]
