"""Books Ledger without the Records page (``books.ledger`` without ``books.view``).

The person sends and receives correspondence and writes books, but opens only
papers they wrote, received or were assigned, on every surface that leads to one.
"""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select

from app.api.deps import get_current_user
from app.api.errors import AppError
from app.db.models import (
    Book,
    BookCategory,
    BookRecipient,
    BookVersion,
    Document,
    User,
    UserPermission,
)
from app.db.session import get_db
from app.main import create_app
from app.services import book_service, document_service, perm_service


def _user(db, email: str, role: str = "operator", **overrides: str) -> User:
    user = User(email=email, password_hash="x", role=role, status="active")
    db.add(user)
    db.flush()
    for capability, effect in overrides.items():
        db.add(UserPermission(user_id=user.id, capability=capability, effect=effect))
    db.commit()
    return user


def _client(db, user: User) -> TestClient:
    app = create_app()
    app.dependency_overrides[get_db] = lambda: db
    app.dependency_overrides[get_current_user] = lambda: user
    return TestClient(app)


@pytest.fixture()
def world(api_db):
    db = api_db
    perm_service.seed_role_defaults(db)
    if db.get(BookCategory, "GS") is None:
        db.add(BookCategory(id="GS", prefix="GS"))
    author = _user(db, "author@example.test")
    employee = _user(db, "employee@example.test", **{"books.view": "deny", "ledger.view": "deny"})
    books = {}
    for name, creator in (("own", employee), ("other", author), ("sent", author)):
        book = Book(
            category_id="GS",
            ref_number=f"GS-{name}",
            subject=name,
            classification_code="13/1",
            created_by_user_id=creator.id,
        )
        document = Document(
            submission_id=f"s-{name}",
            template_id="General Book",
            role="primary",
            ref_number=f"GS-{name}",
        )
        db.add_all([book, document])
        db.flush()
        db.add(
            BookVersion(
                book_id=book.id,
                version_no=1,
                document_id=document.id,
                template_id="General Book",
            )
        )
        books[name] = (book, document)
    db.add(
        BookRecipient(
            book_id=books["sent"][0].id,
            user_id=employee.id,
            sent_by_user_id=author.id,
            purpose="info",
        )
    )
    db.commit()
    return db, employee, author, books


def test_opens_only_written_and_received_papers(world):
    db, employee, _author, books = world
    client = _client(db, employee)

    listed = client.get("/api/v1/books").json()["items"]
    assert {item["subject"] for item in listed} == {"own", "sent"}
    codes = {
        name: client.get(f"/api/v1/books/{book.id}").status_code
        for name, (book, _) in books.items()
    }
    assert codes == {"own": 200, "sent": 200, "other": 403}
    facets = client.get("/api/v1/books/facets").json()
    assert facets["total"] == 2


def test_documents_lead_only_to_the_same_papers(world):
    db, employee, _author, books = world
    visible = db.scalars(
        select(Document.id).where(book_service.document_visibility_clause(db, employee))
    ).all()
    assert set(visible) == {books["own"][1].id, books["sent"][1].id}
    with pytest.raises(AppError) as refused:
        document_service.require_document_record_access(db, employee, books["other"][1])
    assert refused.value.http_status == 403


def test_received_paper_is_read_only_and_own_paper_is_writable(world):
    db, employee, _author, books = world
    book_service.require_full_book_access(db, employee, books["own"][0], write=True)
    with pytest.raises(AppError):
        book_service.require_full_book_access(db, employee, books["sent"][0], write=True)


def test_recalled_paper_closes(world):
    db, employee, _author, books = world
    row = db.scalar(select(BookRecipient).where(BookRecipient.user_id == employee.id))
    db.delete(row)
    db.commit()
    assert _client(db, employee).get(f"/api/v1/books/{books['sent'][0].id}").status_code == 403


def test_ledger_and_email_and_records_are_separate(world):
    db, employee, _author, _books = world
    client = _client(db, employee)
    assert client.get("/api/v1/book-post").status_code != 403
    assert client.get("/api/v1/ledger").status_code == 403

    reader = _user(db, "reader@example.test", **{"books.ledger": "deny"})
    client = _client(db, reader)
    assert client.get("/api/v1/books").status_code == 200
    assert client.get("/api/v1/book-post").status_code == 403
    assert client.get("/api/v1/ledger").status_code == 200


def test_neither_permission_opens_no_paper(world):
    db, _employee, _author, books = world
    nobody = _user(db, "none@example.test", **{"books.view": "deny", "books.ledger": "deny"})
    books["own"][0].created_by_user_id = nobody.id
    db.commit()
    client = _client(db, nobody)
    assert client.get("/api/v1/books").status_code == 403
    assert client.get(f"/api/v1/books/{books['own'][0].id}").status_code == 403
    with pytest.raises(AppError):
        document_service.authorize_interactive_generation(
            db, nobody, "General Book", classification_code="13/1"
        )


def test_category_limit_covers_writing_not_a_book_sent_to_him(world):
    db, employee, _author, books = world
    db.add(
        UserPermission(user_id=employee.id, capability="books.writecategory.13/1", effect="deny")
    )
    db.commit()
    db.refresh(employee)
    employee._effective_caps_cache = None

    with pytest.raises(AppError) as refused:
        document_service.authorize_interactive_generation(
            db, employee, "General Book", classification_code="13/1"
        )
    assert refused.value.code == "RECORD_TYPE_FORBIDDEN"
    document_service.authorize_interactive_generation(
        db, employee, "General Book", classification_code="12/1"
    )
    document_service.authorize_interactive_generation(db, employee, "Report")
    client = _client(db, employee)
    assert client.get(f"/api/v1/books/{books['sent'][0].id}").status_code == 200


def test_hidden_service_still_hides_his_own_paper(world):
    db, employee, _author, books = world
    db.add(
        UserPermission(
            user_id=employee.id, capability="books.servicerecords.General Book", effect="deny"
        )
    )
    db.commit()
    employee._effective_caps_cache = None
    assert _client(db, employee).get(f"/api/v1/books/{books['own'][0].id}").status_code == 403
