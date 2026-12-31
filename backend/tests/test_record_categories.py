from __future__ import annotations

import pytest
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.errors import AppError
from app.core.classifications import CLASSIFICATIONS
from app.core.form_kind import OTHER_SERVICE_ID, SERVICE_IDS, resolve_service
from app.core.permissions import SERVICE_RECORDS_CAPABILITY_IDS
from app.core.record_categories import (
    LEGACY_CATEGORY_RECORD_CATEGORY,
    SERVICE_RECORD_CATEGORY,
    UNCATEGORIZED_SERVICES,
    record_category,
    record_gate_categories,
    record_services,
    service_filing_category,
    services_filing_into_legacy_category,
)
from app.db.models import Book, BookCategory, BookVersion, Document, User, UserPermission
from app.services import book_service
from app.services.document_service import record_category_for_template

CATEGORIZED_SERVICES = tuple(SERVICE_RECORD_CATEGORY)


def test_service_map_is_total_and_uses_only_record_classifications() -> None:
    assert set(SERVICE_RECORD_CATEGORY) | UNCATEGORIZED_SERVICES == set(SERVICE_IDS)
    assert not UNCATEGORIZED_SERVICES & set(SERVICE_RECORD_CATEGORY)
    assert set(SERVICE_RECORD_CATEGORY.values()) <= {c.code for c in CLASSIFICATIONS}


@pytest.mark.parametrize("category_id", ["GS", "INV", "12", "13/1", "imported-unknown", None])
@pytest.mark.parametrize("classification_code", [None, "13/1"])
def test_a_report_answers_to_no_category(
    category_id: str | None, classification_code: str | None
) -> None:
    record = {
        "service_id": "Report",
        "classification_code": classification_code,
        "category_id": category_id,
    }
    assert record_category(**record) is None
    assert record_gate_categories(**record) == ()


@pytest.mark.parametrize("service_id", CATEGORIZED_SERVICES)
def test_classification_always_overrides_the_service_and_legacy_category(service_id: str) -> None:
    assert (
        record_category(service_id=service_id, classification_code="4/1", category_id="INV")
        == "4/1"
    )
    assert (
        record_category(service_id=service_id, classification_code=None, category_id="INV")
        == SERVICE_RECORD_CATEGORY[service_id]
    )


@pytest.mark.parametrize("service_id", CATEGORIZED_SERVICES)
def test_a_stray_record_also_answers_to_other(service_id: str) -> None:
    live = next(c for c in ("HR", "GS") if c != service_filing_category(service_id))
    listed = SERVICE_RECORD_CATEGORY[service_id]
    for stray in (live, "1"):
        assert record_services(service_id=service_id, category_id=stray) == (
            service_id,
            OTHER_SERVICE_ID,
        )
    # A live legacy category adds no category gate; the Other gate covers it.
    assert record_gate_categories(
        service_id=service_id, classification_code=None, category_id=live
    ) == (listed,)
    # Filed where its service files, or under a record category, it answers only to itself.
    for category_id in (service_filing_category(service_id), "5/1", None):
        assert record_services(service_id=service_id, category_id=category_id) == (service_id,)
        assert record_gate_categories(
            service_id=service_id, classification_code=None, category_id=category_id
        ) == (
            record_category(
                service_id=service_id, classification_code=None, category_id=category_id
            ),
        )


@pytest.mark.parametrize("category_id", ["1", "2", "12", "imported-unknown"])
def test_a_record_in_a_retired_category_also_answers_to_its_mapped_category(
    category_id: str,
) -> None:
    stored = LEGACY_CATEGORY_RECORD_CATEGORY.get(category_id, "15/1")
    for service_id in (*CATEGORIZED_SERVICES, OTHER_SERVICE_ID):
        for classification_code in (None, "5/1"):
            record = {
                "service_id": service_id,
                "classification_code": classification_code,
                "category_id": category_id,
            }
            expected = {record_category(**record), stored}
            assert set(record_gate_categories(**record)) == expected, record


@pytest.mark.parametrize("category_id, expected", LEGACY_CATEGORY_RECORD_CATEGORY.items())
def test_other_records_use_the_approved_legacy_fallback(category_id: str, expected: str) -> None:
    assert (
        record_category(
            service_id=OTHER_SERVICE_ID, classification_code=None, category_id=category_id
        )
        == expected
    )


@pytest.mark.parametrize("category_id", [None, "imported-unknown", ""])
def test_unmapped_other_records_are_miscellaneous(category_id: str | None) -> None:
    assert (
        record_category(
            service_id=OTHER_SERVICE_ID, classification_code=None, category_id=category_id
        )
        == "15/1"
    )


@pytest.mark.parametrize("classification", CLASSIFICATIONS)
def test_other_records_preserve_a_classification_category_id(classification) -> None:
    assert (
        record_category(
            service_id=OTHER_SERVICE_ID, classification_code=None, category_id=classification.code
        )
        == classification.code
    )


def test_legacy_service_filing_helper_reuses_document_generation_rules() -> None:
    for category_id in (*LEGACY_CATEGORY_RECORD_CATEGORY, "imported-unknown"):
        assert services_filing_into_legacy_category(category_id) == tuple(
            service_id
            for service_id in SERVICE_IDS
            if record_category_for_template(service_id) == category_id
        )


@pytest.fixture()
def categorized_records(db_session: Session) -> list[tuple[Book, str | None]]:
    # Named forms, including auto-tagged leaves/resignations, retain their old
    # persisted categories; only the permission category changes.
    cases = [
        (service_id, None, record_category_for_template(service_id), None, code)
        for service_id, code in SERVICE_RECORD_CATEGORY.items()
    ]
    cases += [
        # A Report has no category, wherever it is stored.
        ("Report", None, "GS", None, None),
        ("Report", None, "GS", "13/1", None),
        ("Report", None, "INV", None, None),
        ("Report", None, "1", None, None),
        ("General Book", None, "GS", "5/1", "5/1"),
        ("Security Permit", None, "GS", "5/1", "5/1"),
        ("Leave Application Form", None, "HR", "3/1", "3/1"),
        ("Leave Application Form", None, "HR", "4/1", "4/1"),
        ("Leave Application Form", None, "HR", "15/1", "15/1"),
        ("Resignation Letter", None, "HR", "12/1", "12/1"),
        ("Vehicle Mileage Log", None, "GS", "11/1", "11/1"),
        (None, "Leave Application Form - import", "HR", "4/1", "4/1"),
        (None, "Resignation Form - import", "HR", None, "12/1"),
        (None, None, "HR", None, "12/1"),
        (None, None, "1", None, "12/1"),
        (None, None, "imported-unknown", None, "15/1"),
        ("Unknown template", "Leave Application Form - ignored", "HR", None, "12/1"),
        # Stored outside its service's filing category (stray): listed by service.
        ("General Book", None, "HR", None, "15/1"),
        ("General Book", None, "INV", None, "15/1"),
        ("General Book", None, "HR", "5/1", "5/1"),
        ("Unknown template", None, "1", "5/1", "5/1"),
        (None, "Leave Application Form - imported", "1", None, "3/1"),
    ]
    cases += [
        (None, None, category_id, None, code)
        for category_id, code in LEGACY_CATEGORY_RECORD_CATEGORY.items()
    ]
    cases += [(None, None, c.code, None, c.code) for c in CLASSIFICATIONS]
    db_session.add_all(
        BookCategory(id=category_id, prefix=category_id)
        for category_id in {case[2] for case in cases}
    )
    db_session.flush()
    records = []
    for index, (template_id, subject, category_id, classification_code, expected) in enumerate(
        cases
    ):
        book = Book(
            category_id=category_id,
            ref_number=f"TEST-{index}",
            subject=subject,
            classification_code=classification_code,
        )
        db_session.add(book)
        db_session.flush()
        if template_id is not None:
            document = Document(
                template_id=template_id,
                ref_number=book.ref_number,
                submission_id=f"category-{index}",
            )
            db_session.add(document)
            db_session.flush()
            book.versions.append(
                BookVersion(version_no=1, template_id=template_id, document_id=document.id)
            )
        records.append((book, expected))
    db_session.commit()
    return records


def test_sql_predicate_agrees_with_python_for_every_category(
    db_session: Session, categorized_records: list[tuple[Book, str]]
) -> None:
    for book, expected in categorized_records:
        newest = book.versions[-1] if book.versions else None
        service_id = resolve_service(
            book.subject, newest.template_id if newest else None, versioned=newest is not None
        )
        assert (
            record_category(
                service_id=service_id,
                classification_code=book.classification_code,
                category_id=book.category_id,
            )
            == expected
        )
    code_groups = [set(), {"not-a-category"}, {"3/1", "4/1", "12/1"}]
    code_groups += [{c.code} for c in CLASSIFICATIONS]
    for codes in code_groups:
        actual = set(
            db_session.scalars(select(Book.id).where(book_service.record_category_in_clause(codes)))
        )
        assert actual == {book.id for book, expected in categorized_records if expected in codes}


def _gates(book: Book) -> tuple[tuple[str, ...], tuple[str, ...]]:
    newest = book.versions[-1] if book.versions else None
    service_id = resolve_service(
        book.subject, newest.template_id if newest else None, versioned=newest is not None
    )
    return (
        record_services(service_id=service_id, category_id=book.category_id),
        record_gate_categories(
            service_id=service_id,
            classification_code=book.classification_code,
            category_id=book.category_id,
        ),
    )


@pytest.mark.parametrize("denied_code", ["3/1", "4/1", "7/1", "12/1", "13/1", "15/1"])
def test_document_and_direct_gates_match_the_record_category(
    db_session: Session, categorized_records: list[tuple[Book, str]], denied_code: str
) -> None:
    user = User(email="categories@test.ae", password_hash="x", role="operator", status="active")
    db_session.add(user)
    db_session.flush()
    db_session.add_all(
        UserPermission(user_id=user.id, capability=capability, effect="grant")
        for capability in SERVICE_RECORDS_CAPABILITY_IDS
    )
    db_session.add(
        UserPermission(user_id=user.id, capability=f"books.category.{denied_code}", effect="deny")
    )
    db_session.commit()
    hidden = {book.id for book, _code in categorized_records if denied_code in _gates(book)[1]}
    visible = set(
        db_session.scalars(
            select(Document.id).where(book_service.document_visibility_clause(db_session, user))
        )
    )
    expected = {
        version.document_id
        for book, _code in categorized_records
        if book.id not in hidden
        for version in book.versions
    }
    assert visible == expected
    clause = book_service._record_type_clause(db_session, user)
    assert clause is not None
    assert (
        set(db_session.scalars(select(Book.id).where(clause)))
        == {book.id for book, _code in categorized_records} - hidden
    )
    for book, _code in categorized_records:
        if book.id in hidden:
            with pytest.raises(AppError) as exc:
                book_service.assert_record_type_visible(db_session, user, book)
            assert exc.value.code == "RECORD_TYPE_FORBIDDEN"
        else:
            book_service.assert_record_type_visible(db_session, user, book)


@pytest.mark.parametrize("denied_service", ["General Book", "Leave Application Form", "other"])
def test_service_gates_hide_stray_records_with_other(
    db_session: Session, categorized_records: list[tuple[Book, str]], denied_service: str
) -> None:
    user = User(email="services@test.ae", password_hash="x", role="operator", status="active")
    db_session.add(user)
    db_session.flush()
    db_session.add_all(
        UserPermission(
            user_id=user.id,
            capability=capability,
            effect="deny" if capability == f"books.servicerecords.{denied_service}" else "grant",
        )
        for capability in SERVICE_RECORDS_CAPABILITY_IDS
    )
    db_session.commit()
    hidden = {book.id for book, _code in categorized_records if denied_service in _gates(book)[0]}
    for book, _code in categorized_records:
        if book.id in hidden:
            with pytest.raises(AppError) as exc:
                book_service.assert_record_type_visible(db_session, user, book)
            assert exc.value.code == "RECORD_TYPE_FORBIDDEN"
        else:
            book_service.assert_record_type_visible(db_session, user, book)
    clause = book_service._record_type_clause(db_session, user)
    assert clause is not None
    visible = set(db_session.scalars(select(Book.id).where(clause)))
    assert visible == {book.id for book, _code in categorized_records} - hidden
    documents = set(
        db_session.scalars(
            select(Document.id).where(book_service.document_visibility_clause(db_session, user))
        )
    )
    assert documents == {
        version.document_id
        for book, _code in categorized_records
        if book.id not in hidden
        for version in book.versions
    }
    general_books: dict[str, set[int]] = {}
    for book, _code in categorized_records:
        if book.versions and book.versions[-1].template_id in {"General Book", "Security Permit"}:
            general_books.setdefault(book.category_id, set()).add(book.id)
    if denied_service == "other":
        # Hand-filed General Books go with Other; filed ones, permit letters included, stay.
        assert general_books["GS"] <= visible
        assert not (general_books["HR"] | general_books["INV"]) & visible


def test_creating_a_stray_record_also_needs_other(
    db_session: Session, categorized_records: list[tuple[Book, str]]
) -> None:
    user = User(email="stray-create@test.ae", password_hash="x", role="operator", status="active")
    db_session.add(user)
    db_session.flush()
    db_session.add(UserPermission(user_id=user.id, capability="books.service.other", effect="deny"))
    db_session.commit()
    book_service.require_record_type_access(
        db_session, user, category_id="GS", service_id="General Book"
    )
    with pytest.raises(AppError) as exc:
        book_service.require_record_type_access(
            db_session, user, category_id="HR", service_id="General Book"
        )
    assert exc.value.code == "RECORD_TYPE_FORBIDDEN"


def test_newest_service_decides_unclassified_category_even_in_document_subqueries(
    db_session: Session, categorized_records: list[tuple[Book, str]]
) -> None:
    book = next(
        book
        for book, _ in categorized_records
        if book.versions and book.versions[0].template_id == "Report"
    )
    book.versions.append(BookVersion(version_no=2, template_id="Salary Deduction Form"))
    db_session.commit()
    assert (
        db_session.scalar(
            select(Book.id).where(
                Book.id == book.id, book_service.record_category_in_clause({"7/1"})
            )
        )
        == book.id
    )
    assert (
        db_session.scalar(
            select(Book.id).where(
                Book.id == book.id, book_service.record_category_in_clause({"13/1"})
            )
        )
        is None
    )
    user = User(
        email="newest-category@test.ae", password_hash="x", role="operator", status="active"
    )
    db_session.add(user)
    db_session.flush()
    db_session.add(UserPermission(user_id=user.id, capability="books.category.7/1", effect="deny"))
    db_session.commit()
    original_document_id = book.versions[0].document_id
    assert (
        db_session.scalar(
            select(Document.id).where(
                Document.id == original_document_id,
                book_service.document_visibility_clause(db_session, user),
            )
        )
        is None
    )


def test_combined_service_clause_is_the_union_and_stays_small(
    db_session: Session, categorized_records: list[tuple[Book, str]]
) -> None:
    """The visibility filter runs on every page and bell tick for restricted users.

    Repeating the newest-version lookup per denied service once grew it past a
    thousand subqueries, about two seconds a query.
    """

    def ids(clause) -> set[int]:
        return set(db_session.scalars(select(Book.id).where(clause)))

    everything = [*SERVICE_IDS, "other"]
    single = {service: ids(book_service.service_clause(service)) for service in everything}
    for services in ([], ["other"], everything[::2], everything[1::3], everything):
        assert ids(book_service.services_clause(services)) == set().union(
            *(single[service] for service in services)
        )
    sql = str(select(Book.id).where(book_service.record_services_clause(everything)))
    assert sql.count("SELECT") < 60
