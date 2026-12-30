"""GET /books?category_id=… — repeated category values, composed with other filters."""

from __future__ import annotations

from collections.abc import Iterator
from datetime import date, datetime

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import Session, sessionmaker

from app.api.deps import get_current_user
from app.db import session as session_mod
from app.db.models import Base, Book, BookCategory, BookVersion, User
from app.db.session import attach_sqlite_pragmas, get_db
from app.main import create_app
from app.services import book_service, perm_service
from tests.conftest import make_user


def _book(
    db: Session,
    *,
    ref: str,
    category_id: str,
    classification_code: str | None = None,
    template_id: str = "General Book",
    approval_state: str = "none",
    created_at: datetime | None = None,
) -> Book:
    book = Book(
        ref_number=ref,
        category_id=category_id,
        subject="subject",
        direction="outgoing",
        classification_code=classification_code,
        approval_state=approval_state,
    )
    if created_at is not None:
        book.created_at = created_at
    db.add(book)
    db.flush()
    db.add(BookVersion(book_id=book.id, version_no=1, template_id=template_id))
    db.flush()
    return book


def _api(db: Session, user: User) -> TestClient:
    app = create_app()
    app.dependency_overrides[get_db] = lambda: db
    app.dependency_overrides[get_current_user] = lambda: user
    return TestClient(app)


@pytest.fixture()
def api(monkeypatch: pytest.MonkeyPatch, tmp_path) -> Iterator[tuple[TestClient, Session]]:
    eng = create_engine(
        f"sqlite:///{tmp_path / 'category_filter.db'}",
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
    admin = make_user(db, role="admin", email="category-filter@test.ae")
    db.add_all(
        [
            BookCategory(id="GS", prefix="GS"),
            BookCategory(id="HR", prefix="HR"),
            BookCategory(id="INV", prefix="INV"),
            BookCategory(id="3/1", prefix="3/1"),
        ]
    )
    db.commit()
    yield _api(db, admin), db
    db.close()
    eng.dispose()


def test_repeated_category_ids_match_any_including_general_book_classification(api) -> None:
    client, db = api
    general = _book(
        db, ref="GB-1", category_id="GS", classification_code="3/1", template_id="General Book"
    )
    leave = _book(
        db,
        ref="HR-1",
        category_id="HR",
        classification_code="3/1",
        template_id="Leave Application Form",
    )
    _book(db, ref="GS-1", category_id="GS", template_id="General Book")
    other = _book(db, ref="INV-1", category_id="INV", template_id="Report")
    db.commit()

    response = client.get(
        "/api/v1/books",
        params=[("category_id", "3/1"), ("category_id", "GS"), ("limit", "500")],
    )

    assert response.status_code == 200, response.text
    body = response.json()
    assert {item["ref_number"] for item in body["items"]} == {"GB-1", "HR-1", "GS-1"}
    assert body["total"] == 3
    assert other.id not in {item["id"] for item in body["items"]}
    assert general.id in {item["id"] for item in body["items"]}
    assert leave.id in {item["id"] for item in body["items"]}


def test_single_classification_category_keeps_its_existing_match(api) -> None:
    _client, db = api
    general = _book(
        db, ref="GB-1", category_id="GS", classification_code="3/1", template_id="General Book"
    )
    auto_leave = _book(
        db,
        ref="HR-1",
        category_id="HR",
        classification_code="3/1",
        template_id="Leave Application Form",
    )
    leave_service = _book(db, ref="HR-2", category_id="HR", template_id="Leave Application Form")
    pending = _book(
        db,
        ref="HR-3",
        category_id="HR",
        template_id="Leave Application Form",
        approval_state="pending",
    )
    db.commit()

    rows, total, _ = book_service.list_books(db, category_id="3/1", limit=500)
    assert {row.ref_number for row in rows} == {"GB-1", "HR-1", "HR-2", "HR-3"}
    assert total == 4
    assert {general.id, auto_leave.id, leave_service.id, pending.id} == {row.id for row in rows}


def test_multi_category_composes_with_status_and_inclusive_dates(api) -> None:
    _client, db = api
    hit = _book(
        db,
        ref="GB-1",
        category_id="GS",
        classification_code="3/1",
        template_id="General Book",
        approval_state="approved",
        created_at=datetime(2026, 10, 15, 23, 30),
    )
    _wrong_day = _book(
        db,
        ref="GB-2",
        category_id="GS",
        classification_code="3/1",
        template_id="General Book",
        approval_state="approved",
        created_at=datetime(2026, 11, 1, 0, 0),
    )
    _wrong_status = _book(
        db,
        ref="GB-3",
        category_id="GS",
        classification_code="3/1",
        template_id="General Book",
        approval_state="pending",
        created_at=datetime(2026, 10, 15, 10, 0),
    )
    _wrong_category = _book(
        db,
        ref="INV-1",
        category_id="INV",
        template_id="Report",
        approval_state="approved",
        created_at=datetime(2026, 10, 15, 10, 0),
    )
    db.commit()

    rows, total, _ = book_service.list_books(
        db,
        category_id=["3/1", "GS"],
        approval_state="approved",
        from_date=datetime(2026, 10, 1),
        to_date=date(2026, 10, 31),
        limit=500,
    )
    assert [row.ref_number for row in rows] == ["GB-1"]
    assert total == 1
    assert hit.id == rows[0].id
    assert _wrong_day.id != rows[0].id
    assert _wrong_status.id != rows[0].id
    assert _wrong_category.id != rows[0].id


def test_restricted_user_cannot_see_denied_records_through_multiple_categories(api) -> None:
    _client, db = api
    actor = make_user(db, role="admin", email="category-actor@test.ae")
    restricted = make_user(db, role="operator", email="category-restricted@test.ae")
    db.commit()
    perm_service.set_user_override(db, restricted.id, "books.category.3/1", "deny", actor=actor)
    denied = _book(
        db, ref="GB-HIDDEN", category_id="GS", classification_code="3/1", template_id="General Book"
    )
    allowed = _book(db, ref="GS-ALLOWED", category_id="GS", template_id="General Book")
    db.commit()

    response = _api(db, restricted).get(
        "/api/v1/books",
        params=[("category_id", "3/1"), ("category_id", "GS"), ("limit", "500")],
    )

    assert response.status_code == 200, response.text
    body = response.json()
    assert [item["ref_number"] for item in body["items"]] == ["GS-ALLOWED"]
    assert body["total"] == 1
    assert denied.id not in {item["id"] for item in body["items"]}
    assert allowed.id in {item["id"] for item in body["items"]}
