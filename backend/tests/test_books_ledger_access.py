"""Books Ledger without the Records page (``books.ledger`` without ``books.view``).

The person sends and receives correspondence and writes books, but opens only
papers they wrote, received or were assigned, on every surface that leads to one.
"""

from __future__ import annotations

from datetime import date

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select

from app.api.deps import get_current_user
from app.api.errors import AppError
from app.core.clock import organization_today
from app.db.models import (
    Book,
    BookCategory,
    BookEditSession,
    BookRecipient,
    BookVersion,
    Document,
    LedgerEntry,
    User,
    UserPermission,
    Vehicle,
    VehicleMaintenanceRequest,
    VehicleSite,
)
from app.db.session import get_db
from app.main import create_app
from app.services import (
    book_service,
    document_service,
    ledger_service,
    perm_service,
    scan_inbox_service,
    vehicle_service,
)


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


def test_hidden_category_leaves_his_own_general_book_open(world):
    """The category limits what he reads of others, never what he wrote."""
    db, employee, _author, books = world
    perm_service.set_user_override(db, employee.id, "books.category.13/1", "deny")
    client = _client(db, employee)

    def visible() -> set[str]:
        return {item["subject"] for item in client.get("/api/v1/books").json()["items"]}

    def documents() -> set[int]:
        clause = book_service.document_visibility_clause(db, employee)
        return set(db.scalars(select(Document.id).where(clause)))

    assert visible() == {"own", "sent"}
    assert documents() == {books["own"][1].id, books["sent"][1].id}
    assert client.get(f"/api/v1/books/{books['own'][0].id}").status_code == 200
    book_service.require_full_book_access(db, employee, books["own"][0], write=True)
    document_service.authorize_interactive_generation(
        db, employee, "General Book", classification_code="13/1"
    )

    # The Records page adds other people's books only in the categories he may see.
    perm_service.set_user_override(db, employee.id, "books.view", "grant")
    assert visible() == {"own", "sent"}
    assert client.get(f"/api/v1/books/{books['other'][0].id}").status_code == 403
    # A book without a recorded creator is not his own.
    books["own"][0].created_by_user_id = None
    db.commit()
    assert visible() == {"sent"}
    assert documents() == {books["sent"][1].id}
    perm_service.set_user_override(db, employee.id, "books.category.13/1", None)
    assert visible() == {"own", "other", "sent"}


def test_hidden_category_still_hides_another_form_he_wrote(world):
    db, employee, _author, books = world
    book, document = books["own"]
    book.versions[0].template_id = document.template_id = "Leave Application Form"
    book.classification_code = "3/1"
    db.commit()
    perm_service.set_user_override(db, employee.id, "books.category.3/1", "deny")
    assert _client(db, employee).get(f"/api/v1/books/{book.id}").status_code == 403


def test_no_category_reaches_a_report(world):
    db, employee, _author, books = world
    for book, document in books.values():
        book.versions[0].template_id = document.template_id = "Report"
        book.classification_code = None
    db.commit()
    for code in range(1, 16):
        perm_service.set_user_override(db, employee.id, f"books.category.{code}/1", "deny")
        perm_service.set_user_override(db, employee.id, f"books.writecategory.{code}/1", "deny")
    client = _client(db, employee)

    def visible() -> set[str]:
        return {item["subject"] for item in client.get("/api/v1/books").json()["items"]}

    document_service.authorize_interactive_generation(db, employee, "Report")
    assert visible() == {"own", "sent"}
    assert client.get(f"/api/v1/books/{books['own'][0].id}").status_code == 200

    perm_service.set_user_override(db, employee.id, "books.view", "grant")
    assert visible() == {"own", "other", "sent"}
    perm_service.set_user_override(db, employee.id, "books.servicerecords.Report", "deny")
    assert visible() == {"sent"}
    perm_service.set_user_override(db, employee.id, "books.service.Report", "deny")
    with pytest.raises(AppError) as refused:
        document_service.authorize_interactive_generation(db, employee, "Report")
    assert refused.value.code == "RECORD_TYPE_FORBIDDEN"


def test_unfiled_general_book_preview_answers_to_its_reader(world):
    db, employee, author, _books = world
    perm_service.set_user_override(db, employee.id, "books.view", "grant")
    perm_service.set_user_override(db, employee.id, "books.category.15/1", "deny")
    previews = {}
    for creator in (employee, author):
        previews[creator.id] = Document(
            submission_id=f"p-{creator.id}",
            template_id="General Book",
            role="primary",
            ref_number="DRAFT",
            created_by_user_id=creator.id,
        )
    db.add_all(previews.values())
    db.commit()
    document_service.require_document_record_access(db, employee, previews[employee.id])
    with pytest.raises(AppError) as refused:
        document_service.require_document_record_access(db, employee, previews[author.id])
    assert refused.value.code == "RECORD_TYPE_FORBIDDEN"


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


def make_vehicle() -> Vehicle:
    return Vehicle(
        plate_number="1",
        traffic_code="1",
        type_ar="x",
        type_en="x",
        class_ar="x",
        class_en="x",
        site=VehicleSite(name_ar="x", name_en="x"),
        license_start=date(2026, 1, 1),
        license_expiry=date(2027, 1, 1),
    )


def _reload(user: User) -> None:
    user._effective_caps_cache = None


def test_received_paper_cannot_be_filed_over_through_the_scan_inbox(world):
    db, employee, _author, books = world
    for capability in ("books.edit", "documents.scan"):
        db.add(UserPermission(user_id=employee.id, capability=capability, effect="grant"))
    db.commit()
    _reload(employee)
    scan_inbox_service._require_target_access(db, employee, "book_attach", books["own"][0].id)
    with pytest.raises(AppError) as refused:
        scan_inbox_service._require_target_access(db, employee, "book_attach", books["sent"][0].id)
    assert refused.value.http_status == 403


def test_own_mail_survives_losing_records(world):
    """Mail is the person's own; only a denied type or level hides it."""
    db, employee, _author, books = world
    neither = _user(db, "mail@example.test", **{"books.view": "deny", "books.ledger": "deny"})
    db.query(UserPermission).filter_by(user_id=employee.id, capability="ledger.view").delete()
    for owner in (employee, neither):
        db.add_all(
            LedgerEntry(
                entry_date=organization_today(),
                direction="incoming",
                channel=channel,
                counterparty="a@b.ae",
                subject=f"{channel}-{owner.id}",
                owner_user_id=owner.id,
                related_book_id=books["other"][0].id,
            )
            for channel in ("email", "letter")
        )
    db.commit()
    for owner in (employee, neither):
        _reload(owner)
        visible = db.scalars(
            select(LedgerEntry.subject).where(
                LedgerEntry.owner_user_id == owner.id,
                ledger_service.related_book_visible(db, owner),
            )
        ).all()
        # Someone else's Record behind shared correspondence stays hidden from Books Ledger alone.
        assert f"email-{owner.id}" in visible
        assert (f"letter-{owner.id}" in visible) is (owner is neither)


def test_unfiled_previews_open_only_for_their_author(world):
    db, employee, author, _books = world
    previews = [
        Document(
            submission_id=f"p-{index}",
            template_id="General Book",
            role="primary",
            ref_number="DRAFT",
            created_by_user_id=creator,
        )
        for index, creator in enumerate((employee.id, author.id, None))
    ]
    db.add_all(previews)
    db.commit()
    document_service.require_document_record_access(db, employee, previews[0])
    for foreign in previews[1:]:
        with pytest.raises(AppError):
            document_service.require_document_record_access(db, employee, foreign)
        document_service.require_document_record_access(db, author, foreign)
    counted = db.scalars(
        select(Document.id).where(
            Document.ref_number == "DRAFT", book_service.document_visibility_clause(db, employee)
        )
    ).all()
    assert counted == [previews[0].id]


def test_record_without_a_creator_is_nobodys_own(world):
    db, employee, _author, books = world
    books["other"][0].created_by_user_id = None
    db.commit()
    visible = db.scalars(
        select(Document.id).where(book_service.document_visibility_clause(db, employee))
    ).all()
    assert books["other"][1].id not in visible


def test_category_limit_covers_rewriting_an_existing_book(world):
    db, employee, _author, books = world
    db.add_all(
        [
            UserPermission(user_id=employee.id, capability="books.edit", effect="grant"),
            UserPermission(
                user_id=employee.id, capability="books.writecategory.13/1", effect="deny"
            ),
        ]
    )
    db.commit()
    _reload(employee)
    client = _client(db, employee)
    own = books["own"][0]
    revision = {
        "template_id": "General Book",
        "fields": {"subject": "x"},
        "revise_of_book_id": own.id,
        "commit": True,
    }
    # An allowed category in the request must not open a book filed in a denied one.
    for code in (None, "12/1"):
        response = client.post(
            "/api/v1/documents/generate", json={**revision, "classification_code": code}
        )
        assert response.status_code == 403, response.text
    assert client.post(f"/api/v1/books/{own.id}/word-sessions").status_code == 403
    assert client.get(f"/api/v1/books/{own.id}").status_code == 200


def test_unclassified_general_book_is_written_under_miscellaneous(world):
    db, employee, _author, books = world
    book, document = books["own"]
    book.classification_code = None
    db.commit()
    _deny_writing(db, employee, "13/1")
    book_service.require_revise_access(db, employee, book, service_id="General Book")
    _deny_writing(db, employee, "15/1")
    with pytest.raises(AppError) as refused:
        book_service.require_revise_access(db, employee, book, service_id="General Book")
    assert refused.value.code == "RECORD_TYPE_FORBIDDEN"
    # Another form without a classification has no write category of its own.
    book.versions[0].template_id = document.template_id = "Leave Application Form"
    db.commit()
    book_service.require_revise_access(db, employee, book, service_id="Leave Application Form")
    with pytest.raises(AppError):
        book_service.require_revise_access(db, employee, book, service_id="General Book")


def _deny_writing(db, user: User, code: str) -> None:
    perm_service.set_user_override(db, user.id, "books.edit", "grant")
    perm_service.set_user_override(db, user.id, f"books.writecategory.{code}", "deny")


def test_category_limit_reaches_a_word_session_already_open(world, tmp_path):
    db, employee, _author, books = world
    own = books["own"][0]
    perm_service.set_user_override(db, employee.id, "books.edit", "grant")
    working = tmp_path / "book.docx"
    working.write_bytes(b"PK-before")
    db.add(
        BookEditSession(
            book_id=own.id,
            user_id=employee.id,
            token="open-session",
            working_path=str(working),
            state="active",
        )
    )
    db.commit()
    client = _client(db, employee)
    url = "/dav/open-session/book.docx"
    assert client.put(url, content=b"PK-allowed").status_code < 300

    _deny_writing(db, employee, "13/1")

    assert client.put(url, content=b"PK-denied").status_code == 404
    assert working.read_bytes() == b"PK-allowed"
    finished = client.post(f"/api/v1/books/{own.id}/word-sessions/finish")
    assert finished.json()["error"]["code"] == "RECORD_TYPE_FORBIDDEN", finished.text


def test_category_limit_covers_turning_a_form_into_a_general_book(world):
    db, employee, _author, books = world
    book, document = books["own"]
    book.versions[0].template_id = document.template_id = "Leave Application Form"
    book.classification_code = "3/1"
    db.commit()
    _deny_writing(db, employee, "3/1")

    book_service.require_revise_access(db, employee, book, service_id="Leave Application Form")
    with pytest.raises(AppError) as refused:
        book_service.require_revise_access(db, employee, book, service_id="General Book")
    assert refused.value.code == "RECORD_TYPE_FORBIDDEN"


def test_category_limit_covers_a_fleet_reporters_revision(world, monkeypatch):
    db, _employee, _author, books = world
    book = books["own"][0]
    book.classification_code = "11/1"
    reporter = _user(db, "fleet@example.test", role="fleet_reporter")
    monkeypatch.setattr(
        book_service, "require_fleet_write_access", lambda *args, **kwargs: book.versions[0]
    )
    assert book_service.require_revise_access(db, reporter, book) is book.versions[0]

    perm_service.set_user_override(db, reporter.id, "books.writecategory.11/1", "deny")
    with pytest.raises(AppError) as refused:
        book_service.require_revise_access(db, reporter, book)
    assert refused.value.code == "RECORD_TYPE_FORBIDDEN"


def test_losing_both_permissions_opens_no_preview(world):
    db, _employee, author, _books = world
    nobody = _user(db, "none@example.test", **{"books.view": "deny", "books.ledger": "deny"})
    preview = Document(
        submission_id="p",
        template_id="General Book",
        role="primary",
        ref_number="DRAFT",
        created_by_user_id=author.id,
    )
    db.add(preview)
    db.commit()
    with pytest.raises(AppError) as refused:
        document_service.require_document_record_access(db, nobody, preview)
    assert refused.value.http_status == 403


def test_vehicle_requests_hide_letters_he_cannot_open(world):
    db, employee, _author, books = world
    vehicle = make_vehicle()
    db.add(vehicle)
    db.flush()
    db.add_all(
        VehicleMaintenanceRequest(
            vehicle_id=vehicle.id, type="repair", description="x", book_id=books[name][0].id
        )
        for name in ("own", "other")
    )
    db.commit()
    rows = vehicle_service.list_maintenance_requests(db, vehicle.id, user=employee)
    assert {row.ref_number for row in rows} == {"GS-own", None}
    assert {row.book_id for row in rows} == {books["own"][0].id, None}
