"""Public employee projections inherit subsystem and exact-revision read policy."""

from datetime import date, datetime
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import event, select

from app.api.deps import get_current_user
from app.api.errors import AppError
from app.config import get_settings
from app.db.models import (
    Book,
    BookApprovalStep,
    BookCategory,
    BookRevisionAccess,
    BookVersion,
    Document,
    Employee,
    Leave,
    UserPermission,
    Violation,
)
from app.db.session import get_db
from app.main import create_app
from app.services import book_service, document_service
from tests.conftest import make_user


@pytest.fixture()
def records(api_db, monkeypatch, tmp_path):
    monkeypatch.setenv("GSSG_DATA_DIR", str(tmp_path))
    get_settings.cache_clear()
    reader = make_user(api_db, email="projection-reader@test.ae")
    admin = make_user(api_db, role="admin", email="projection-admin@test.ae")
    employee = Employee(
        id="G-PROJECTION", name_en="Projection Employee", status="Active", imported=True
    )
    leave = Leave(
        employee_id=employee.id,
        leave_type="Annual Leave",
        start_date=date(2026, 10, 1),
        end_date=date(2026, 10, 2),
        days=2,
        status="Approved",
    )
    violation = Violation(
        employee_id=employee.id,
        violation_type="Late Arrival",
        date=date(2026, 10, 20),
        description="PROTECTED-VIOLATION-MARKER",
        status="Open",
    )
    api_db.add_all([employee, leave, violation, BookCategory(id="HR", prefix="HR")])
    api_db.commit()
    actor = {"user": reader}
    app = create_app()
    app.dependency_overrides[get_db] = lambda: api_db
    app.dependency_overrides[get_current_user] = lambda: actor["user"]
    with TestClient(app) as client:
        yield SimpleNamespace(
            db=api_db,
            reader=reader,
            admin=admin,
            employee=employee,
            leave=leave,
            violation=violation,
            actor=actor,
            client=client,
            root=tmp_path,
        )
    get_settings.cache_clear()


def _state(records):
    tables = (Book, BookVersion, Document, Leave, Violation, BookRevisionAccess, BookApprovalStep)
    rows = tuple(
        (
            model.__tablename__,
            tuple(tuple(row) for row in records.db.execute(select(model.__table__))),
        )
        for model in tables
    )
    files = tuple((path.name, path.read_bytes()) for path in sorted(records.root.glob("*.docx")))
    return rows, files


def test_violation_deny_hides_detail_counts_and_both_activity_queries(records):
    records.db.add(
        UserPermission(
            user_id=records.reader.id,
            capability="violations.view",
            effect="deny",
        )
    )
    records.db.commit()
    before = _state(records)
    try:
        dedicated = records.client.get(f"/api/v1/employees/{records.employee.id}/violations")
        assert dedicated.status_code == 403
        detail = records.client.get(f"/api/v1/employees/{records.employee.id}/detail")
        assert detail.status_code == 200, detail.text
        body = detail.json()
        assert body["recent_violations"] == []
        assert body["stats"]["violations"] == 0
        assert all(row["kind"] != "violation" for row in body["recent_activity"])
        for extra in ({}, {"kind": "violation"}):
            response = records.client.get(
                "/api/v1/employees/activity",
                params={"employee_id": records.employee.id, **extra},
            )
            assert response.status_code == 200, response.text
            items = response.json()["items"]
            assert all(row["kind"] != "violation" for row in items)
            assert response.json()["total"] == (0 if extra else 1)
            assert [row["source_id"] for row in items] == ([] if extra else [records.leave.id])
        records.actor["user"] = records.admin
        detail = records.client.get(f"/api/v1/employees/{records.employee.id}/detail").json()
        assert detail["stats"]["violations"] == 1
        assert detail["recent_violations"][0]["description"] == "PROTECTED-VIOLATION-MARKER"
        response = records.client.get(
            "/api/v1/employees/activity",
            params={"employee_id": records.employee.id, "kind": "violation"},
        )
        assert response.status_code == 200, response.text
        assert response.json()["total"] == 1
        assert response.json()["items"][0]["detail"] == "PROTECTED-VIOLATION-MARKER"
    finally:
        assert _state(records) == before


def _revision(records, book, number):
    documents = []
    for role in ("primary", "companion"):
        path = records.root / f"{book.id}-{number}-{role}.docx"
        path.write_bytes(f"unchanged {number} {role}".encode())
        document = Document(
            employee_id=records.employee.id,
            leave_id=records.leave.id,
            violation_id=records.violation.id,
            template_id="Leave Application Form",
            ref_number=book.ref_number,
            submission_id=f"submission-{book.id}-{number}",
            role=role,
            docx_path=path.name,
            created_at=datetime(2026, 10, 20, number),
        )
        records.db.add(document)
        documents.append(document)
    records.db.flush()
    version = BookVersion(
        book_id=book.id,
        version_no=number,
        template_id="Leave Application Form",
        document_id=documents[0].id,
        status="approved",
        fields={},
        created_by_user_id=records.admin.id,
    )
    records.db.add(version)
    records.db.flush()
    return version, documents


@pytest.mark.parametrize("restriction", ["personal", "secret", "deleted", "revision"])
def test_document_metadata_uses_exact_owning_revision_on_every_employee_route(records, restriction):
    book = Book(
        category_id="HR",
        ref_number="HR-PROJECTION",
        subject="Protected Record",
        employee_id=records.employee.id,
        created_by_user_id=records.admin.id,
        confidentiality=restriction if restriction in ("personal", "secret") else "general",
        approval_state="approved",
    )
    records.db.add(book)
    records.db.flush()
    v1, readable = _revision(records, book, 1)
    _, protected = _revision(records, book, 2)
    if restriction == "revision":
        records.db.add_all(
            [
                UserPermission(user_id=records.reader.id, capability="books.view", effect="deny"),
                BookRevisionAccess(
                    version_id=v1.id,
                    user_id=records.reader.id,
                    kind="reviewer",
                    state="reviewed",
                    decided_at=datetime(2026, 10, 20),
                ),
            ]
        )
    else:
        protected = readable + protected
        readable = []
    if restriction == "deleted":
        book.deleted_at = datetime(2026, 10, 21)
    records.db.commit()
    all_documents = readable + protected
    before = _state(records)
    try:
        for user, expected in ((records.reader, readable), (records.admin, all_documents)):
            records.actor["user"] = user
            expected_ids = {document.id for document in expected}
            for document in all_documents:
                response = records.client.get(f"/api/v1/documents/{document.id}")
                assert (response.status_code == 200) == (document.id in expected_ids), response.text
            response = records.client.get(f"/api/v1/leaves/{records.leave.id}")
            assert response.status_code == 200, response.text
            assert {doc["id"] for doc in response.json()["linked_documents"]} == expected_ids
            for section in ("leaves", "violations"):
                response = records.client.get(f"/api/v1/employees/{records.employee.id}/{section}")
                assert response.status_code == 200, response.text
                assert {doc["id"] for doc in response.json()[0]["linked_documents"]} == expected_ids
            response = records.client.get(f"/api/v1/employees/{records.employee.id}/detail")
            assert response.status_code == 200, response.text
            detail = response.json()
            assert detail["stats"]["documents"] == len(expected_ids)
            assert {doc["id"] for doc in detail["recent_documents"]} == expected_ids
            # A deleted Record stays listed for readers, but is never a link target.
            deleted = restriction == "deleted"
            assert {
                (doc["book_id"], doc["approval_state"]) for doc in detail["recent_documents"]
            } <= {(None, None) if deleted else (book.id, "approved")}
            assert {
                doc["id"] for doc in detail["recent_leaves"][0]["linked_documents"]
            } == expected_ids
            assert {
                doc["id"] for doc in detail["recent_violations"][0]["linked_documents"]
            } == expected_ids
            assert {
                row["ref_id"] for row in detail["recent_activity"] if row["kind"] == "document"
            } == expected_ids
            # Activity rows link to their Record, so deleted Records are omitted.
            activity_ids = set() if restriction == "deleted" else expected_ids
            response = records.client.get(
                "/api/v1/employees/activity",
                params={"employee_id": records.employee.id, "kind": "document", "limit": 1},
            )
            assert response.status_code == 200, response.text
            body = response.json()
            assert body["total"] == len(activity_ids)
            assert len(body["items"]) == min(1, len(activity_ids))
            assert {row["source_id"] for row in body["items"]} <= activity_ids
            assert all(row["target_id"] == book.id for row in body["items"])
    finally:
        assert _state(records) == before


def _owned(records, book, number, document):
    version = BookVersion(
        book_id=book.id,
        version_no=number,
        template_id="Leave Application Form",
        document_id=document.id,
        status="approved",
        fields={},
        created_by_user_id=records.admin.id,
    )
    records.db.add(version)
    records.db.flush()
    return version


def _book(records, ref, confidentiality):
    book = Book(
        category_id="HR",
        ref_number=ref,
        subject=ref,
        employee_id=records.employee.id,
        created_by_user_id=records.admin.id,
        confidentiality=confidentiality,
        approval_state="approved",
    )
    records.db.add(book)
    records.db.flush()
    return book


def _documents(records, submission, *roles):
    documents = [
        Document(
            employee_id=records.employee.id,
            template_id="Leave Application Form",
            ref_number=submission,
            submission_id=submission,
            role=role,
        )
        for role in roles
    ]
    records.db.add_all(documents)
    records.db.flush()
    return documents


def test_listing_resolves_each_owner_like_the_single_document_gate(records, monkeypatch):
    general = _book(records, "HR-GENERAL", "general")
    secret = _book(records, "HR-SECRET", "secret")
    primary, inherits = _documents(records, "owned", "primary", "companion")
    owned = _owned(records, general, 1, primary)
    # A companion's own revision outranks its submission primary's owner.
    other_primary, direct = _documents(records, "direct", "primary", "companion")
    _owned(records, general, 2, other_primary)
    direct_owner = _owned(records, secret, 1, direct)
    # Nothing makes book_versions.document_id unique: the lowest revision wins.
    (ambiguous,) = _documents(records, "ambiguous", "primary")
    first_claim = _owned(records, secret, 2, ambiguous)
    _owned(records, general, 3, ambiguous)
    standalone, orphan = _documents(records, "standalone", "primary", "companion")
    records.db.commit()
    listed = [direct, primary, inherits, ambiguous, primary, standalone, orphan]

    def readable(user):
        return [
            (document.id, version.id if version else None)
            for document, version in document_service.readable_documents(
                records.db, iter(listed), user=user
            )
        ]

    owners = [
        (direct.id, direct_owner.id),
        (primary.id, owned.id),
        (inherits.id, owned.id),
        (ambiguous.id, first_claim.id),
        (primary.id, owned.id),
        (standalone.id, None),
        (orphan.id, None),
    ]
    assert readable(None) == owners
    assert readable(records.admin) == owners
    # Inheriting the general primary's owner, or the later claim, would leak both.
    refused = {direct.id, ambiguous.id}
    assert readable(records.reader) == [row for row in owners if row[0] not in refused]

    def unexpected(*_args, **_kwargs):
        raise AppError("CONFLICT", "unexpected", http_status=409)

    monkeypatch.setattr(book_service, "resolve_book_read_access", unexpected)
    with pytest.raises(AppError):
        document_service.readable_documents(records.db, [primary], user=records.reader)


def test_listing_owner_reads_stay_constant_past_the_bind_chunk(records):
    book = _book(records, "HR-MANY", "general")
    expected = []
    for number in range(1, 906):
        primary, companion = _documents(records, f"many-{number}", "primary", "companion")
        version = _owned(records, book, number, primary)
        expected += [(primary.id, version.id), (companion.id, version.id)]
    records.db.commit()
    rows = records.db.scalars(select(Document).where(Document.ref_number.like("many-%"))).all()
    statements = []
    engine = records.db.get_bind()

    def count(_conn, _cursor, statement, *_):
        statements.append(statement)

    event.listen(engine, "before_cursor_execute", count)
    try:
        result = document_service.readable_documents(records.db, rows, user=None)
    finally:
        event.remove(engine, "before_cursor_execute", count)
    assert sorted((document.id, version.id) for document, version in result) == sorted(expected)
    assert len(statements) <= 10
