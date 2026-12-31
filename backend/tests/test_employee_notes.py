"""Notes on an employee's page: who may read, write, pin and delete them."""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import event, text
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session

from app.api.deps import get_current_user
from app.core.roles import CORRESPONDENT_ROLE
from app.db.models import Employee, User
from app.db.session import get_db
from app.main import create_app
from app.schemas.employee_notes import EmployeeNotePatch
from app.services import employee_note_service, perm_service


def _user(db: Session, email: str, role: str) -> User:
    row = User(
        email=email, password_hash="x", display_name=email.split("@")[0], role=role, status="active"
    )
    db.add(row)
    db.commit()
    db.refresh(row)
    return row


def _client(db: Session, user: User) -> TestClient:
    app = create_app()
    app.dependency_overrides[get_db] = lambda: db
    app.dependency_overrides[get_current_user] = lambda: user
    return TestClient(app)


def _employee(db: Session, gid: str = "G-PAGE-1", **kw: object) -> Employee:
    row = Employee(
        id=gid,
        name_en="PAGE PERSON",
        status=kw.pop("status", "Active"),
        **kw,
    )
    db.add(row)
    db.commit()
    return row


def test_correspondent_cannot_access_notes_even_on_their_own_page(api_db: Session) -> None:
    employee = _employee(api_db)
    author = _user(api_db, "author@test.ae", CORRESPONDENT_ROLE)
    author.employee_id = employee.id
    api_db.commit()
    manager = _client(api_db, _user(api_db, "manager@test.ae", "manager"))
    client = _client(api_db, author)
    notes = f"/api/v1/employees/{employee.id}/notes"
    saved = manager.post(notes, json={"body": "For staff"})
    assert saved.status_code == 201
    note = f"{notes}/{saved.json()['id']}"

    assert client.get(notes).status_code == 403
    assert client.post(notes, json={"body": "New note"}).status_code == 403
    assert client.patch(note, json={"pinned": True}).status_code == 403
    assert client.delete(note).status_code == 403
    assert manager.get(notes).json()["items"] == [saved.json()]


def test_losing_view_blocks_writes_even_for_the_note_author(api_db: Session) -> None:
    _employee(api_db)
    user = _user(api_db, "manager@test.ae", "manager")
    client = _client(api_db, user)
    notes = "/api/v1/employees/G-PAGE-1/notes"
    saved = client.post(notes, json={"body": "For staff"})
    assert saved.status_code == 201
    note = f"{notes}/{saved.json()['id']}"
    perm_service.set_user_override(api_db, user.id, "employees.view", "deny")
    assert perm_service.has_capability(api_db, user, "employees.edit")

    assert client.get(notes).status_code == 403
    assert client.patch(note, json={"pinned": True}).status_code == 403
    assert client.post(notes, json={"body": "Not allowed"}).status_code == 403
    assert client.delete(note).status_code == 403


@pytest.mark.parametrize("create", [True, False])
def test_overlapping_pins_leave_only_one_pinned_note(api_db: Session, create: bool) -> None:
    employee = _employee(api_db)
    user = _user(api_db, "manager@test.ae", "manager")
    client = _client(api_db, user)
    notes = f"/api/v1/employees/{employee.id}/notes"
    other_id = client.post(notes, json={"body": "Other"}).json()["id"]
    if not create:
        target_id = client.post(notes, json={"body": "Target"}).json()["id"]

    # Interleave a second writer after the first has selected the old pin but
    # before its flush. Don't wait for a lock held by the suspended request.
    def pin_other(*_args: object) -> None:
        with Session(api_db.get_bind()) as other:
            other.execute(text("PRAGMA busy_timeout=0"))
            writer = other.get_one(User, user.id)
            try:
                employee_note_service.patch_note(
                    other, writer, employee.id, other_id, EmployeeNotePatch(pinned=True)
                )
            except OperationalError as exc:
                if "database is locked" not in str(exc):
                    raise

    event.listen(api_db, "before_flush", pin_other, once=True)
    if create:
        assert client.post(notes, json={"body": "Target", "pinned": True}).status_code == 201
    else:
        assert client.patch(f"{notes}/{target_id}", json={"pinned": True}).status_code == 200
    api_db.expire_all()
    items = client.get(notes).json()["items"]
    assert [row["body"] for row in items if row["pinned"]] == ["Target"]


def test_notes_permissions_one_pinned_and_delete_own_or_admin(api_db: Session) -> None:
    manager = _user(api_db, "manager@test.ae", "manager")
    other_manager = _user(api_db, "other-manager@test.ae", "manager")
    operator = _user(api_db, "operator@test.ae", "operator")
    admin = _user(api_db, "admin@test.ae", "admin")
    _employee(api_db)
    _employee(api_db, "G-PAGE-2", name_ar="كاتب الملاحظة")
    other_manager.employee_id = "G-PAGE-2"
    api_db.commit()
    manager_client = _client(api_db, manager)
    other_client = _client(api_db, other_manager)
    admin_client = _client(api_db, admin)

    # Reading notes needs employees.view plus employees.edit.
    assert _client(api_db, operator).get("/api/v1/employees/G-PAGE-1/notes").status_code == 403
    assert manager_client.get("/api/v1/employees/G-PAGE-1/notes").status_code == 200

    first = manager_client.post(
        "/api/v1/employees/G-PAGE-1/notes", json={"body": "First note", "pinned": True}
    )
    assert first.status_code == 201
    second = other_client.post(
        "/api/v1/employees/G-PAGE-1/notes", json={"body": "Second note", "pinned": True}
    )
    assert second.status_code == 201
    listed = manager_client.get("/api/v1/employees/G-PAGE-1/notes").json()["items"]
    assert [n["pinned"] for n in listed] == [True, False]
    assert listed[0]["body"] == "Second note"
    assert listed[0]["author_name"] == "PAGE PERSON"
    assert listed[0]["author_name_ar"] == "كاتب الملاحظة"
    assert listed[1]["author_name"] == "manager"

    first_id = first.json()["id"]
    second_id = second.json()["id"]
    # Another author cannot delete this note; the author can; an admin can delete any.
    assert other_client.delete(f"/api/v1/employees/G-PAGE-1/notes/{first_id}").status_code == 403
    assert manager_client.delete(f"/api/v1/employees/G-PAGE-1/notes/{first_id}").status_code == 204
    assert admin_client.delete(f"/api/v1/employees/G-PAGE-1/notes/{second_id}").status_code == 204
