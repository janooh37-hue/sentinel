"""Direct through real transport, policy, Record gates and audited opening."""

from collections.abc import Iterator
from datetime import timedelta

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.deps import get_current_user
from app.api.errors import install_handlers
from app.api.v1.ld_chat import router
from app.api.v1.ld_files import router as files_router
from app.config import get_settings
from app.core.clock import organization_today
from app.db import session as db_session
from app.db.models import (
    AuditLog,
    Book,
    BookCategory,
    BookPost,
    BookVersion,
    Document,
    Employee,
    User,
    UserPermission,
)
from app.services import ld_org  # noqa: F401 — registers organization tables for the fixture
from app.services.ld_chat_oversight import AUDIT_ACTION


class Direct:
    def __init__(self, db: Session, client: TestClient, people: list[int]):
        self.db = db
        self.client = client
        self.people = people
        self.actor = people[0]

    def use(self, index: int) -> None:
        self.actor = self.people[index]

    def call(self, method, path="", status=200, **kwargs):
        result = self.client.request(method, "/book-post/chat" + path, **kwargs)
        assert result.status_code == status, result.text
        if result.content and result.headers.get("content-type", "").startswith("application/json"):
            return result.json()
        return result.content

    def start(self, index: int, status: int = 200):
        return self.call("POST", "/start", status, json={"recipient_id": self.people[index]})

    def draft(self, thread, body="A message", *, books=(), previous=None, account=None, status=200):
        return self.call(
            "PUT",
            f"/{thread}/draft",
            status,
            json={
                "account_id": account if account is not None else self.actor,
                "draft_id": previous["id"] if previous else None,
                "revision": previous["revision"] if previous else 0,
                "body": body,
                "book_ids": list(books),
            },
        )

    def send(self, thread, draft, status=204):
        self.call(
            "POST",
            f"/{thread}/send",
            status,
            json={
                "draft_id": draft["id"],
                "revision": draft["revision"],
            },
        )


@pytest.fixture
def direct(api_db: Session, monkeypatch: pytest.MonkeyPatch) -> Iterator[Direct]:
    people = []
    for index, name in enumerate(("Nasser", "Salem", "Hamdan", "Administrator")):
        employee = Employee(
            id=f"G800{index}", name_en=name, name_ar=f"موظف {index}", position="Clerk"
        )
        user = User(
            email=f"u{index}@example.test",
            password_hash="unused",
            role="admin" if index == 3 else "operator",
            status="active",
            employee_id=employee.id,
        )
        api_db.add(employee)
        api_db.flush()
        api_db.add(user)
        api_db.flush()
        people.append(user.id)
    api_db.commit()
    app = FastAPI()
    install_handlers(app)
    app.include_router(router)
    app.include_router(files_router)
    owner = api_db.get(User, people[3])
    assert owner is not None
    monkeypatch.setattr(
        get_settings(), "ledger_direct_owner", f"{owner.id}:{owner.created_at.isoformat()}"
    )
    with TestClient(app) as client:
        chat = Direct(api_db, client, people)

        def actor() -> Iterator[User]:
            with db_session.SessionLocal() as session:
                user = session.get(User, chat.actor)
                assert user is not None
                yield user

        app.dependency_overrides[get_current_user] = actor
        yield chat


def test_private_drafts_send_order_and_bounded_read_cursor(direct):
    thread = direct.start(1)["id"]
    draft = direct.draft(thread, "Meet at eleven")
    assert direct.call("GET")["items"][0]["draft"]
    direct.use(1)
    direct.call("GET", f"/{thread}/messages", 404)
    assert direct.start(0)["id"] == thread
    assert direct.call("GET", f"/{thread}/draft") is None
    direct.draft(thread, "Wrong account", account=direct.people[0], status=403)
    assert direct.call("GET")["items"] == []
    reply = direct.draft(thread, "I am free")
    direct.send(thread, reply)
    direct.use(0)
    assert direct.call("GET", "/unread")["count"] == 1
    direct.call("GET", f"/{thread}/messages")
    assert direct.call("GET", "/unread")["count"] == 1
    direct.draft(thread, "Second tab", status=409)
    direct.send(thread, draft)
    direct.send(thread, draft)  # An acknowledged or ambiguous retry is idempotent.
    direct.use(1)
    history = direct.call("GET", f"/{thread}/messages")
    assert [message["body"] for message in history["items"]] == ["I am free", "Meet at eleven"]
    assert direct.call("GET", "?q=eleven&unread_only=true")["items"][0]["id"] == thread
    first, last = [message["sequence"] for message in history["items"]]
    direct.call("POST", f"/{thread}/read", 404, json={"through": last + 1})
    direct.call("POST", f"/{thread}/read", 204, json={"through": first})
    assert direct.call("GET", "/unread")["count"] == 1
    direct.call("POST", f"/{thread}/read", 204, json={"through": last})
    assert direct.call("GET", "/unread")["count"] == 0
    direct.use(2)
    direct.call("GET", f"/{thread}/messages", 404)
    assert direct.call("GET", "?q=eleven")["items"] == []
    assert direct.db.scalar(select(BookPost.id)) is None


def test_send_rechecks_contact_policy_without_removing_personal_history(direct):
    thread = direct.start(1)["id"]
    direct.send(thread, direct.draft(thread))
    pending = direct.draft(thread, "Unsent")
    employee = direct.db.get(Employee, "G8001")
    employee.position = "Director"
    direct.db.commit()
    direct.start(1, 404)
    direct.send(thread, pending, 404)
    assert not direct.call("GET", f"/{thread}/messages")["can_send"]
    direct.use(1)
    assert direct.call("GET", f"/{thread}/messages")["items"][0]["body"] == "A message"
    assert direct.call("GET", f"/{thread}/draft") is None


def test_file_visibility_and_audited_oversight_do_not_modify_participant_activity(direct):
    thread = direct.start(1)["id"]
    draft = direct.draft(thread, "First line")
    upload = f"/{thread}/draft/files?draft_id={draft['id']}&revision={draft['revision']}"
    direct.call("POST", upload, 422, files={"file": ("unsafe.svg", b"<svg/>")})
    draft = direct.call("POST", upload, 201, files={"file": ("meeting.txt", b"agenda")})
    path = f"/{thread}/files/{draft['files'][0]['id']}"
    direct.call("HEAD", path, 204)
    direct.use(1)
    direct.start(0)
    direct.call("GET", path, 404)
    direct.call("GET", "/oversight", 403)
    direct.use(3)
    assert direct.call("GET", "/oversight")["items"] == []
    direct.call("POST", "/oversight" + path, 404, json={"action": "download"})
    direct.call("POST", f"/oversight/{thread}/open", 404, json={})
    direct.use(0)
    direct.send(thread, draft)
    direct.draft(thread, "This draft must not appear in oversight")
    direct.use(3)
    direct.call("GET", f"/{thread}/messages", 404)
    direct.call("GET", path, 404)
    today = organization_today()
    result = direct.call(
        "GET",
        "/oversight",
        params={"sender": "Nasser", "recipient": "Salem", "start": today, "end": today},
    )
    assert result["items"][0]["id"] == thread
    reference = result["items"][0]["reference"]
    assert direct.call("GET", "/oversight", params={"q": reference})["items"][0]["id"] == thread
    assert (
        direct.call("GET", "/oversight", params={"sender": "Salem", "recipient": "Nasser"})["items"]
        == []
    )
    assert (
        direct.call("GET", "/oversight", params={"end": today - timedelta(days=1)})["items"] == []
    )
    assert direct.call("GET", "/oversight/audit")["items"] == []
    for _ in range(2):
        transcript = direct.call("POST", f"/oversight/{thread}/open", json={})
        assert [message["body"] for message in transcript["items"]] == ["First line"]
        assert transcript["items"][0]["files"] == draft["files"]
    entries = direct.call("GET", "/oversight/audit", params={"q": reference})["items"]
    assert len(entries) == 2 and all(entry["actor"] == "G8003" for entry in entries)
    assert (
        len(list(direct.db.scalars(select(AuditLog).where(AuditLog.action == AUDIT_ACTION)))) == 2
    )
    probe = f"/book-post/files/oversight/{thread}/{draft['files'][0]['id']}/preview"
    assert direct.client.head(probe).status_code == 204
    for action in ("preview", "download"):
        assert direct.call("POST", "/oversight" + path, json={"action": action}) == b"agenda"
    audit = direct.call("GET", "/oversight/audit")["items"]
    assert [event["action"] for event in audit] == [
        "download",
        "preview",
        "conversation",
        "conversation",
    ]
    assert audit[0]["item_id"] == draft["files"][0]["id"]
    direct.use(1)
    assert direct.call("GET", "/unread")["count"] == 1
    assert direct.call("GET", path) == b"agenda"
    direct.use(0)
    assert direct.call("GET", path + "/events")["items"] == []
    direct.use(1)
    direct.call("POST", path + "/event", 204, json={"action": "preview"})
    direct.call("POST", path + "/event", 204, json={"action": "download"})
    direct.call("GET", path + "/events", 404)
    direct.use(0)
    events = direct.call("GET", path + "/events")["items"]
    assert [(entry["actor"]["id"], entry["action"]) for entry in events] == [
        (direct.people[1], "download"),
        (direct.people[1], "preview"),
    ]


def test_other_admin_cannot_inspect_even_by_id_or_after_account_reuse(direct, monkeypatch):
    thread = direct.start(1)["id"]
    draft = direct.draft(thread)
    upload = f"/{thread}/draft/files?draft_id={draft['id']}&revision={draft['revision']}"
    draft = direct.call("POST", upload, 201, files={"file": ("sent.txt", b"sent")})
    direct.send(thread, draft)
    file_id = draft["files"][0]["id"]
    peer_admin = direct.db.get(User, direct.people[2])
    peer_admin.role = "admin"
    direct.db.commit()
    direct.use(2)
    direct.call("GET", "/oversight", 403)
    direct.call("GET", "/oversight/audit", 403)
    direct.call("POST", f"/oversight/{thread}/open", 403, json={})
    direct.call("POST", f"/oversight/{thread}/files/{file_id}", 403, json={"action": "preview"})
    direct.call("POST", f"/oversight/{thread}/messages/{draft['id']}/records/1", 403)
    url = f"/book-post/files/oversight/{thread}/{file_id}/preview"
    assert direct.client.head(url).status_code == 403
    assert direct.client.post(url).status_code == 403
    direct.use(3)
    other_thread = direct.start(1)["id"]
    direct.call(
        "POST", f"/oversight/{other_thread}/files/{file_id}", 404, json={"action": "download"}
    )
    assert direct.call("GET", "/oversight/audit")["items"] == []
    owner = direct.db.get(User, direct.actor)
    owner.created_at += timedelta(seconds=1)
    direct.db.commit()
    direct.call("GET", "/oversight", 403)
    monkeypatch.setattr(get_settings(), "ledger_direct_owner", "")
    direct.call("GET", "/oversight/audit", 403)


def test_pinned_record_reference_checks_both_participants_and_live_restrictions(direct):
    thread = direct.start(1)["id"]
    direct.db.add(BookCategory(id="HR", prefix="HR", requires_approval=False))
    direct.db.flush()
    general = Book(
        category_id="HR",
        ref_number="HR-general",
        subject="Shared handbook",
        classification_code="5/1",
    )
    secret = Book(
        category_id="HR",
        ref_number="HR-secret",
        confidentiality="secret",
        classification_code="5/1",
    )
    doc = Document(
        template_id="General Book", ref_number=general.ref_number, submission_id="shared-handbook"
    )
    direct.db.add_all([general, secret, doc])
    direct.db.flush()
    version = BookVersion(
        book_id=general.id,
        version_no=1,
        template_id="General Book",
        document_id=doc.id,
        fields={},
        status="none",
    )
    direct.db.add(version)
    direct.db.commit()
    assert [item["book_id"] for item in direct.call("GET", f"/{thread}/records")["items"]] == [
        general.id
    ]
    direct.draft(thread, books=[secret.id], status=422)
    pending = direct.draft(thread, "", books=[general.id])
    assert pending["records"][0]["version_id"] == version.id
    deny = UserPermission(
        user_id=direct.people[1], capability="books.servicerecords.General Book", effect="deny"
    )
    direct.db.add(deny)
    direct.db.commit()
    assert direct.call("GET", f"/{thread}/records")["items"] == []
    direct.send(thread, pending, 422)
    direct.db.delete(deny)
    direct.db.commit()
    direct.send(thread, pending)
    direct.use(1)
    path = f"/{thread}/messages/{pending['id']}/records/{general.id}"
    assert direct.call("GET", path)["version_id"] == version.id
    direct.use(3)
    direct.db.add(
        BookVersion(
            book_id=general.id,
            version_no=2,
            template_id="General Book",
            document_id=doc.id,
            fields={},
            status="none",
        )
    )
    direct.db.commit()
    opened = direct.call("POST", f"/oversight/{thread}/open", json={})
    assert opened["items"][0]["records"][0]["version_id"] == version.id
    assert direct.call("POST", "/oversight" + path)["version_id"] == version.id
    assert direct.call("GET", "/oversight/audit")["items"][0]["action"] == "record"
    general.confidentiality = "personal"
    direct.db.commit()
    direct.call("POST", "/oversight" + path, 404)
    hidden = direct.call("POST", f"/oversight/{thread}/open", json={})["items"][0]
    assert not hidden["records"] and hidden["hidden_records"] == 1
    direct.use(1)
    message = direct.call("GET", f"/{thread}/messages")["items"][0]
    assert message["records"] == [] and message["hidden_records"] == 1
    direct.call("GET", path, 404)
