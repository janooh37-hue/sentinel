"""Find or do: permission-aware, capped per group, Arabic variants."""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient
from sqlalchemy.orm import Session

from app.api.deps import get_optional_user
from app.core.permissions import WRITE_CATEGORY_CAPABILITY_IDS
from app.db.models import (
    Book,
    BookApprovalStep,
    BookCategory,
    BookVersion,
    Employee,
    User,
    UserPermission,
)
from app.db.session import get_db
from app.main import create_app


def _user(db: Session, email: str, role: str, deny: tuple[str, ...] = ()) -> User:
    row = User(email=email, password_hash="x", role=role, status="active")
    db.add(row)
    db.flush()
    for cap in deny:
        db.add(UserPermission(user_id=row.id, capability=cap, effect="deny"))
    db.commit()
    return row


def _client(db: Session, user: User) -> TestClient:
    app = create_app()
    app.dependency_overrides[get_db] = lambda: db
    app.dependency_overrides[get_optional_user] = lambda: user
    return TestClient(app)


def test_palette_respects_permissions_caps_and_arabic_variants(api_db: Session) -> None:
    api_db.add(BookCategory(id="HR", prefix="HR", name_en="HR", name_ar="الموارد البشرية"))
    api_db.add(Employee(id="G-AHMAD", name_en="Ahmad Ali", name_ar="أحمد علي", status="Active"))
    api_db.add(
        Book(category_id="HR", ref_number="HR-1001", subject="طلب إجازة", approval_state="none")
    )
    api_db.commit()
    manager = _user(api_db, "palette@test.ae", "manager")
    no_papers = _user(
        api_db, "palette-nopapers@test.ae", "manager", deny=("books.view", "books.ledger")
    )

    # Arabic alef variant matches the stored hamza form; records are found by ref.
    arabic = _client(api_db, manager).get("/api/v1/search/palette", params={"q": "احمد"}).json()
    assert any(p["id"] == "G-AHMAD" for p in arabic["people"])
    by_ref = _client(api_db, manager).get("/api/v1/search/palette", params={"q": "HR-1001"}).json()
    assert any(r["id"] for r in by_ref["records"])

    # A denied books.view removes records and the services action for that account.
    denied = (
        _client(api_db, no_papers).get("/api/v1/search/palette", params={"q": "HR-1001"}).json()
    )
    assert denied["records"] == []
    denied_actions = (
        _client(api_db, no_papers)
        .get("/api/v1/search/palette", params={"q": "letter"})
        .json()["actions"]
    )
    assert "new_letter" not in {a["key"] for a in denied_actions}
    scan_actions = (
        _client(api_db, no_papers)
        .get("/api/v1/search/palette", params={"q": "scan inbox"})
        .json()["actions"]
    )
    assert "open_scans" in {a["key"] for a in scan_actions}

    # People are capped per group.
    for index in range(8):
        api_db.add(Employee(id=f"G-CAP-{index}", name_en=f"CAP Person {index}", status="Active"))
    api_db.commit()
    capped = _client(api_db, manager).get("/api/v1/search/palette", params={"q": "CAP"}).json()
    assert len(capped["people"]) <= 5
    # A person carries only actions this account may perform.
    person = capped["people"][0]
    assert {"new_leave", "add_reminder"} <= {a["key"] for a in person["actions"]}


def _ask(db: Session, user: User, q: str) -> dict:
    return _client(db, user).get("/api/v1/search/palette", params={"q": q}).json()


def test_an_action_and_a_person_together_start_that_action_for_them(api_db: Session) -> None:
    api_db.add(Employee(id="G9004", name_en="Salem Ali", name_ar="سالم علي", status="Active"))
    api_db.commit()
    manager = _user(api_db, "both@test.ae", "manager")
    for query in ("leave 9004", "إجازة سالم", "الإجازة 9004", "salem leave"):
        actions = _ask(api_db, manager, query)["actions"]
        assert actions, query
        first = actions[0]
        assert (first["key"], first["params"]) == ("new_leave", {"employee_id": "G9004"}), query


def test_a_service_someone_may_not_use_is_not_offered(api_db: Session) -> None:
    api_db.add(Employee(id="G9004", name_en="Salem Ali", status="Active"))
    api_db.commit()
    user = _user(
        api_db, "noleave@test.ae", "manager", deny=("books.service.Leave Application Form",)
    )
    person = _ask(api_db, user, "salem")["people"][0]
    assert "new_leave" not in {a["key"] for a in person["actions"]}
    assert "add_reminder" in {a["key"] for a in person["actions"]}
    assert "new_letter" in {a["key"] for a in _ask(api_db, user, "letter")["actions"]}
    for query in ("", "leave", "leave 9004"):
        assert "new_leave" not in {a["key"] for a in _ask(api_db, user, query)["actions"]}, query


def test_a_page_with_several_ways_in_needs_only_one(api_db: Session) -> None:
    manager = _user(api_db, "stock@test.ae", "manager", deny=("armory.view", "ledger.view"))
    assert "holdings" in {p["key"] for p in _ask(api_db, manager, "store")["pages"]}
    assert "ledger" in {p["key"] for p in _ask(api_db, manager, "المراسلات")["pages"]}
    assert "records" in {p["key"] for p in _ask(api_db, manager, "المستندات")["pages"]}


@pytest.mark.parametrize("role", ["fleet_reporter", "inmate_reporter"])
def test_scoped_accounts_cannot_call_the_palette(api_db: Session, role: str) -> None:
    user = _user(api_db, "limited@test.ae", role)
    response = _client(api_db, user).get("/api/v1/search/palette", params={"q": "letter"})
    assert response.status_code == 403


def test_directory_and_form_selection_have_different_scopes(api_db: Session) -> None:
    user = _user(api_db, "limited-places@test.ae", "manager")
    user.employee_places = [{"site": "al_wathba_1"}]
    for number in (1, 2):
        api_db.add(
            Employee(
                id=f"G90{number}",
                name_en=f"Salem {number}",
                status="Active",
                site=f"al_wathba_{number}",
            )
        )
    api_db.commit()
    people = _ask(api_db, user, "Salem")["people"]
    actions = {p["id"]: {a["key"] for a in p["actions"]} for p in people}
    assert actions["G902"] == {"add_reminder"}
    assert "new_leave" in actions["G901"]
    match = _ask(api_db, user, "leave Salem")
    assert [a["params"]["employee_id"] for a in match["actions"]] == ["G901"]


def test_leave_search_applies_places_before_limiting_matches(api_db: Session) -> None:
    user = _user(api_db, "leave-places@test.ae", "manager")
    user.employee_places = [{"site": "al_wathba_1"}]
    for n in range(6):
        api_db.add(
            Employee(
                id=f"G9004{n}",
                name_en=f"Salem {n}",
                status="Active",
                site="al_wathba_1" if n == 5 else "al_wathba_2",
            )
        )
    api_db.commit()
    match = _ask(api_db, user, "leave 9004")
    assert [p["id"] for p in match["people"]] == [f"G9004{n}" for n in range(5)]
    assert [(a["key"], a["params"]) for a in match["actions"]] == [
        ("new_leave", {"employee_id": "G90045"})
    ]
    reminders = _ask(api_db, user, "remind 9004")["actions"]
    assert [a["params"]["employee_id"] for a in reminders] == [p["id"] for p in match["people"]]


def test_leave_does_not_substitute_a_similar_name_for_an_unselectable_match(
    api_db: Session,
) -> None:
    user = _user(api_db, "similar-names@test.ae", "manager")
    user.employee_places = [{"site": "al_wathba_1"}]
    api_db.add_all(
        [
            Employee(id="G1", name_en="Salem Ali", status="Active", site="al_wathba_2"),
            Employee(id="G2", name_en="Salim Ali", status="Active", site="al_wathba_1"),
        ]
    )
    api_db.commit()
    match = _ask(api_db, user, "leave Salem Ali")
    assert [p["id"] for p in match["people"]] == ["G1"]
    assert not match["actions"]
    typo = _ask(api_db, user, "leave Salom Ali")
    assert [a["params"]["employee_id"] for a in typo["actions"]] == ["G2"]


def test_general_book_never_claims_to_link_a_person(api_db: Session) -> None:
    user = _user(api_db, "paper@test.ae", "manager")
    api_db.add(Employee(id="G9004", name_en="Salem", status="Active"))
    api_db.commit()
    assert not _ask(api_db, user, "letter 9004")["actions"]
    actions = _ask(api_db, user, "9004")["people"][0]["actions"]
    assert {a["key"] for a in actions} == {"new_leave", "add_reminder"}
    letter = _ask(api_db, user, "letter")["actions"][0]
    assert (letter["path"], letter["params"]) == ("/services/general_book", {})


@pytest.mark.parametrize(
    "deny",
    [
        ("books.create",),
        ("books.edit", "books.author"),
        tuple(sorted(WRITE_CATEGORY_CAPABILITY_IDS)),
    ],
)
def test_letter_requires_word_creation_and_a_writable_category(
    api_db: Session, deny: tuple[str, ...]
) -> None:
    user = _user(api_db, "no-word@test.ae", "manager", deny=deny)
    api_db.add(Employee(id="G9004", name_en="Salem", status="Active"))
    api_db.commit()
    assert not _ask(api_db, user, "letter")["actions"]
    assert not _ask(api_db, user, "letter 9004")["actions"]
    actions = _ask(api_db, user, "9004")["people"][0]["actions"]
    assert {a["key"] for a in actions} == {"new_leave", "add_reminder"}


def test_letter_does_not_depend_on_what_is_shown_in_records(api_db: Session) -> None:
    hidden = tuple(f"books.category.{tab}/1" for tab in range(1, 16))
    user = _user(api_db, "writer@test.ae", "manager", deny=hidden)
    assert "new_letter" in {a["key"] for a in _ask(api_db, user, "letter")["actions"]}


def test_leave_needs_its_record_category(api_db: Session) -> None:
    user = _user(api_db, "no-leave@test.ae", "manager", deny=("books.category.3/1",))
    api_db.add(Employee(id="G9004", name_en="Salem", status="Active"))
    api_db.commit()
    for query in ("", "leave", "leave 9004", "9004"):
        result = _ask(api_db, user, query)
        actions = result["actions"] + [a for p in result["people"] for a in p["actions"]]
        assert "new_leave" not in {a["key"] for a in actions}, query


def test_hidden_people_and_papers_do_not_affect_the_visible_page(api_db: Session) -> None:
    user = _user(api_db, "own@test.ae", "operator", deny=("employees.view", "books.view"))
    api_db.add(Employee(id="G9004", name_en="Salem", status="Active"))
    api_db.add(BookCategory(id="HR", prefix="HR", name_en="HR", name_ar="الموارد البشرية"))
    api_db.flush()
    for n in range(7):
        api_db.add(
            Book(
                category_id="HR",
                ref_number=f"HR-9004-{n}",
                subject="Shared search term",
                created_by_user_id=user.id if n == 0 else None,
            )
        )
    api_db.commit()
    match = _ask(api_db, user, "9004")
    assert match["people"] == []
    assert [paper["ref"] for paper in match["records"]] == ["HR-9004-0"]
    assert not _ask(api_db, user, "leave 9004")["actions"]


def test_standalone_services_are_searchable(api_db: Session) -> None:
    user = _user(api_db, "sent@test.ae", "operator", deny=("documents.generate",))
    api_db.add(UserPermission(user_id=user.id, capability="friday_duty.view", effect="grant"))
    api_db.commit()
    assert "services" in {p["key"] for p in _ask(api_db, user, "services")["pages"]}


def test_assigned_reviewer_can_find_approvals_without_register_access(api_db: Session) -> None:
    user = _user(api_db, "review@test.ae", "operator", deny=("books.view", "books.ledger"))
    assert not _ask(api_db, user, "approvals")["actions"]
    api_db.add(BookCategory(id="HR", prefix="HR", name_en="HR", name_ar="الموارد البشرية"))
    book = Book(id=1, category_id="HR", ref_number="HR-1", approval_state="pending")
    version = BookVersion(version_no=1, trigger="initial", status="pending")
    version.approval_steps.append(
        BookApprovalStep(
            book_id=1,
            step_order=0,
            stage_label="Review",
            assignee_user_id=user.id,
            kind="reviewer",
            state="pending",
        )
    )
    book.versions.append(version)
    api_db.add(book)
    api_db.commit()
    for query in ("approvals", ""):
        assert "open_approvals" in {a["key"] for a in _ask(api_db, user, query)["actions"]}


def test_sent_approvals_are_searchable(api_db: Session) -> None:
    user = _user(api_db, "sent@test.ae", "operator")
    assert "open_approvals" in {a["key"] for a in _ask(api_db, user, "approvals")["actions"]}


@pytest.mark.parametrize(
    ("query", "group", "key"),
    [
        ("لوحة التحكم", "pages", "home"),
        ("انتهاء صلاحية الوثائق", "pages", "expiry"),
        ("فتح الاعتمادات", "actions", "open_approvals"),
        ("Open approvals", "actions", "open_approvals"),
        ("فتح صندوق المسح", "actions", "open_scans"),
        ("Open the scan inbox", "actions", "open_scans"),
    ],
)
def test_find_by_the_name_shown(api_db: Session, query: str, group: str, key: str) -> None:
    user = _user(api_db, "names@test.ae", "manager")
    assert key in {entry["key"] for entry in _ask(api_db, user, query)[group]}
