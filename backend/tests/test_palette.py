"""Find or do: permission-aware, capped per group, Arabic variants."""

from __future__ import annotations

from fastapi.testclient import TestClient
from sqlalchemy.orm import Session

from app.api.deps import get_current_user
from app.db.models import Book, BookCategory, Employee, User, UserPermission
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
    app.dependency_overrides[get_current_user] = lambda: user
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
    for query in ("leave 9004", "إجازة سالم", "salem leave"):
        first = _ask(api_db, manager, query)["actions"][0]
        assert (first["key"], first["params"]) == ("new_leave", {"employee_id": "G9004"}), query


def test_a_service_someone_may_not_use_is_not_offered(api_db: Session) -> None:
    api_db.add(Employee(id="G9004", name_en="Salem Ali", status="Active"))
    api_db.commit()
    user = _user(
        api_db, "noleave@test.ae", "manager", deny=("books.service.Leave Application Form",)
    )
    person = _ask(api_db, user, "salem")["people"][0]
    assert "new_leave" not in {a["key"] for a in person["actions"]}
    assert "new_paper" in {a["key"] for a in person["actions"]}
    for query in ("", "leave", "leave 9004"):
        assert "new_leave" not in {a["key"] for a in _ask(api_db, user, query)["actions"]}, query


def test_a_page_with_several_ways_in_needs_only_one(api_db: Session) -> None:
    manager = _user(api_db, "stock@test.ae", "manager", deny=("armory.view", "ledger.view"))
    assert "holdings" in {p["key"] for p in _ask(api_db, manager, "store")["pages"]}
    assert "ledger" in {p["key"] for p in _ask(api_db, manager, "المراسلات")["pages"]}
    assert "records" in {p["key"] for p in _ask(api_db, manager, "المستندات")["pages"]}
