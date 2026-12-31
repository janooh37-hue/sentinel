"""Today: strictly private reminders and a failing source that shows as a retry."""

from __future__ import annotations

from datetime import date, timedelta
from urllib.parse import parse_qs, urlsplit

from fastapi.testclient import TestClient
from sqlalchemy.orm import Session

from app.api.deps import get_current_user
from app.core.clock import organization_today, utcnow
from app.db.ld_org import LedgerMembership
from app.db.models import Book, BookApprovalStep, BookCategory, BookVersion, Employee, User
from app.db.session import get_db
from app.main import create_app
from app.services import ld_flow, perm_service, today_service
from tests import test_ld_tasks as tasks


def _user(db: Session, email: str) -> User:
    row = User(email=email, password_hash="x", display_name=email, role="admin", status="active")
    db.add(row)
    db.commit()
    db.refresh(row)
    return row


def _client(db: Session, user: User) -> TestClient:
    app = create_app()
    app.dependency_overrides[get_db] = lambda: db
    app.dependency_overrides[get_current_user] = lambda: user
    return TestClient(app)


def test_reminders_are_private_and_snooze_and_done(api_db: Session) -> None:
    owner = _user(api_db, "owner@test.ae")
    other = _user(api_db, "other@test.ae")
    owner_client = _client(api_db, owner)
    other_client = _client(api_db, other)
    today = organization_today()

    created = owner_client.post(
        "/api/v1/today/reminders",
        json={"text": "Call the clinic", "due_date": today.isoformat()},
    )
    assert created.status_code == 201
    reminder_id = created.json()["id"]

    # Another account neither sees it nor can change it.
    other_list = other_client.get("/api/v1/today").json()["reminders"]
    assert all(r["id"] != reminder_id for r in other_list)
    assert (
        other_client.patch(
            f"/api/v1/today/reminders/{reminder_id}", json={"done": True}
        ).status_code
        == 404
    )
    assert other_client.delete(f"/api/v1/today/reminders/{reminder_id}").status_code == 404

    snoozed = owner_client.patch(f"/api/v1/today/reminders/{reminder_id}", json={"snooze_days": 3})
    assert snoozed.status_code == 200
    assert snoozed.json()["snoozed_until"] == (today + timedelta(days=3)).isoformat()
    assert snoozed.json()["effective_date"] == (today + timedelta(days=3)).isoformat()

    done = owner_client.patch(f"/api/v1/today/reminders/{reminder_id}", json={"done": True})
    assert done.status_code == 200
    active = owner_client.get("/api/v1/today").json()["reminders"]
    assert all(r["id"] != reminder_id for r in active)


def test_stale_reminder_actions_cannot_change_a_replacement(api_db: Session) -> None:
    client = _client(api_db, _user(api_db, "phone@test.ae"))
    url = "/api/v1/today/reminders"
    due = organization_today().isoformat()
    first = client.post(url, json={"text": "First", "due_date": due}).json()
    old = f"{url}/{first['id']}"
    assert client.delete(old).status_code == 204
    assert client.post(url, json={"text": "Second", "due_date": due}).status_code == 201
    assert client.patch(old, json={"done": True}).status_code == 404
    assert client.delete(old).status_code == 404
    assert [r["text"] for r in client.get("/api/v1/today").json()["reminders"]] == ["Second"]


def test_revoked_links_stay_private_on_list_and_snooze(api_db: Session) -> None:
    perm_service.seed_role_defaults(api_db)
    owner = _user(api_db, "reader@test.ae")
    owner.role = "operator"
    api_db.add(Employee(id="G100", name_en="Example"))
    api_db.add(BookCategory(id="HR", prefix="HR"))
    book = Book(category_id="HR", ref_number="HR-1")
    api_db.add(book)
    api_db.commit()
    for cap in ("app.access", "employees.view", "books.view"):
        perm_service.set_user_override(api_db, owner.id, cap, "grant")
    client = _client(api_db, owner)
    url = "/api/v1/today/reminders"
    targets = {"employee": "G100", "book": str(book.id)}
    for kind, link_id in targets.items():
        created = client.post(
            url,
            json={
                "text": kind,
                "due_date": organization_today().isoformat(),
                "link_kind": kind,
                "link_id": link_id,
            },
        )
        assert created.status_code == 201, created.text
        assert created.json()["link_id"] == link_id

    perm_service.set_user_override(api_db, owner.id, "employees.view", "deny")
    book.confidentiality = "personal"
    api_db.commit()
    reminders = client.get("/api/v1/today").json()["reminders"]
    assert {r["text"] for r in reminders} == targets.keys()
    for row in reminders:
        assert row["link_kind"] is None and row["link_id"] is None
        put_off = client.patch(f"{url}/{row['id']}", json={"snooze_days": 1}).json()
        assert put_off["link_kind"] is None and put_off["link_id"] is None

    perm_service.set_user_override(api_db, owner.id, "employees.view", "grant")
    book.confidentiality = "general"
    api_db.commit()
    restored = client.get("/api/v1/today").json()["reminders"]
    assert {r["link_kind"]: r["link_id"] for r in restored} == targets


def test_sign_and_review_open_their_own_pending_queues(api_db: Session) -> None:
    owner = _user(api_db, "signer@test.ae")
    api_db.add(BookCategory(id="HR", prefix="HR"))
    for i, kind in enumerate(("approver", "reviewer"), 1):
        book = Book(id=i, category_id="HR", ref_number=f"HR-{i}", approval_state="pending")
        version = BookVersion(version_no=1, trigger="initial", status="pending")
        version.approval_steps.append(
            BookApprovalStep(
                book_id=i,
                step_order=0,
                stage_label=kind,
                assignee_user_id=owner.id,
                kind=kind,
                state="pending",
            )
        )
        book.versions.append(version)
        api_db.add(book)
    api_db.commit()
    body = _client(api_db, owner).get("/api/v1/today").json()
    links = next(s for s in body["sources"] if s["key"] == "sign")["items"]
    assert {item["kind"] for item in links} == {"sign", "review"}
    for item in links:
        url = urlsplit(item["link"])
        assert url.path == "/books/approvals"
        params = parse_qs(url.query)
        assert params.get("tab") == ["received"]
        assert params.get("kind") == [item["kind"]]
        assert params.get("status") == ["pending"]


def test_snooze_uses_the_organization_day(api_db: Session, monkeypatch) -> None:
    monkeypatch.setattr("app.core.clock.organization_today", lambda: date(2032, 1, 1))
    client = _client(api_db, _user(api_db, "midnight@test.ae"))
    url = "/api/v1/today/reminders"
    row = client.post(url, json={"text": "Call", "due_date": "2032-01-01"}).json()
    response = client.patch(f"{url}/{row['id']}", json={"snooze_days": 1})
    assert response.json()["effective_date"] == "2032-01-02"


def test_today_keeps_all_returned_papers_and_current_tasks(api_db: Session) -> None:
    db = api_db
    perm_service.seed_role_defaults(db)
    sender = tasks._user(db, "G110", "Operations")
    owner = tasks._user(db, "G111", "Finance")
    perm_service.set_user_override(db, owner.id, "books.ledger", "grant")
    db.add(BookCategory(id="HR", prefix="HR"))
    for i in range(21):
        book = Book(
            ref_number=f"HR-{i}",
            category_id="HR",
            created_by_user_id=owner.id,
            submitted_by_user_id=owner.id,
            approval_state="returned",
        )
        book.versions.append(BookVersion(version_no=1, trigger="initial", status="returned"))
        db.add(book)
    db.commit()
    posts = []
    for _ in range(21):
        post = tasks._deliver(db, sender, ["Finance"])
        tasks._act(db, owner, post, "Finance", "claim")
        posts.append(post.id)
    body = _client(db, owner).get("/api/v1/today").json()
    items = {s["key"]: s["items"] for s in body["sources"]}
    assert {r["ref"] for r in items["returned"]} == {f"HR-{i}" for i in range(21)}
    assert {r["id"] for r in items["tasks"]} == {f"task:{post}:Finance" for post in posts}


def test_named_delivery_does_not_keep_expired_assignment(api_db: Session) -> None:
    db = api_db
    perm_service.seed_role_defaults(db)
    sender = tasks._user(db, "G120", "Operations")
    owner = tasks._user(db, "G121", "Clinic")
    perm_service.set_user_override(db, owner.id, "books.ledger", "grant")
    grant = LedgerMembership(
        user_id=owner.id, department="Finance", starts_at=utcnow() - timedelta(days=2)
    )
    db.add(grant)
    db.flush()
    post = tasks._deliver(db, sender, ["Finance"], named=(owner,))
    tasks._act(db, owner, post, "Finance", "claim")
    client = _client(db, owner)

    def my_tasks():
        body = client.get("/api/v1/today").json()
        source = next(s for s in body["sources"] if s["key"] == "tasks")
        assert source["ok"]
        return source["items"]

    assert len(my_tasks()) == 1
    grant.expires_on = organization_today() - timedelta(days=1)
    db.commit()
    assert ld_flow.can_view(db, owner, post)
    assert my_tasks() == []


def test_a_failing_source_is_reported_without_hiding_the_others(
    api_db: Session, monkeypatch
) -> None:
    user = _user(api_db, "today@test.ae")

    def boom(*args, **kwargs):
        raise RuntimeError("source down")

    original = today_service._SOURCES
    monkeypatch.setattr(
        today_service,
        "_SOURCES",
        (("sign", boom), *(entry for entry in original if entry[0] != "sign")),
    )
    response = _client(api_db, user).get("/api/v1/today")
    assert response.status_code == 200
    sources = {s["key"]: s for s in response.json()["sources"]}
    assert sources["sign"]["ok"] is False
    assert sources["sign"]["error_code"] == "RuntimeError"
    assert sources["scans"]["ok"] is True
    assert sources["renewals"]["ok"] is True


def test_a_reminder_in_the_future_is_put_off_from_today(api_db: Session) -> None:
    client = _client(api_db, _user(api_db, "snooze@test.ae"))
    today = organization_today()
    reminder = client.post(
        "/api/v1/today/reminders",
        json={"text": "Later", "due_date": (today + timedelta(days=10)).isoformat()},
    ).json()
    put_off = client.patch(f"/api/v1/today/reminders/{reminder['id']}", json={"snooze_days": 1})
    assert put_off.json()["effective_date"] == (today + timedelta(days=1)).isoformat()


def test_long_expired_documents_do_not_hide_one_that_expires_tomorrow(api_db: Session) -> None:
    today = organization_today()
    for i in range(25):
        api_db.add(
            Employee(
                id=f"G-OLD-{i}",
                name_en="Old",
                status="Active",
                uae_id_expiry=today - timedelta(days=300),
            )
        )
    api_db.add(
        Employee(
            id="G-SOON",
            name_en="Soon",
            name_ar="قريب",
            status="Active",
            passport_expiry=today + timedelta(days=1),
        )
    )
    api_db.commit()
    body = _client(api_db, _user(api_db, "renewals@test.ae")).get("/api/v1/today").json()
    renewals = next(s for s in body["sources"] if s["key"] == "renewals")["items"]
    soon = [item for item in renewals if item["employee_id"] == "G-SOON"]
    assert [(item["count"], item["title_ar"]) for item in soon] == [(1, "قريب")]
