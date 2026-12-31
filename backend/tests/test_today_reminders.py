"""Today: strictly private reminders and a failing source that shows as a retry."""

from __future__ import annotations

from datetime import date, timedelta

from fastapi.testclient import TestClient
from sqlalchemy.orm import Session

from app.api.deps import get_current_user
from app.db.models import Employee, User
from app.db.session import get_db
from app.main import create_app
from app.services import today_service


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
    today = date.today()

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
    today = date.today()
    reminder = client.post(
        "/api/v1/today/reminders",
        json={"text": "Later", "due_date": (today + timedelta(days=10)).isoformat()},
    ).json()
    put_off = client.patch(f"/api/v1/today/reminders/{reminder['id']}", json={"snooze_days": 1})
    assert put_off.json()["effective_date"] == (today + timedelta(days=1)).isoformat()


def test_long_expired_documents_do_not_hide_one_that_expires_tomorrow(api_db: Session) -> None:
    today = date.today()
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
