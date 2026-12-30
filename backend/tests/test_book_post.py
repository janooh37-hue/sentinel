"""Exercise the mailbox as different employees through real HTTP handlers."""

from collections.abc import Iterator
from datetime import timedelta
from pathlib import Path

import pymupdf
import pytest
from alembic import command
from fastapi.testclient import TestClient
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.deps import get_current_user
from app.core.clock import organization_today
from app.db.ld_flow import LedgerPostReference
from app.db.models import (
    Book,
    BookCategory,
    BookPost,
    BookRecipient,
    BookVersion,
    Document,
    Employee,
    PostDelivery,
    User,
    UserPermission,
)
from app.db.session import get_db
from app.main import create_app
from app.services import book_post_activity, book_post_common, book_send_service, ld_tasks
from tests.conftest import make_user
from tests.test_migration_record_confidentiality import _at_parent_with_a_book

URL = "/api/v1/book-post"


class Mail:
    def __init__(self, db: Session, client: TestClient, users: list[User]):
        self.db = db
        self.client = client
        self.users = users
        self.actor = users[0]

    def use(self, index):
        self.actor = self.users[index]
        return self

    def call(self, method, path="", status=200, **kwargs):
        response = self.client.request(method, URL + path, **kwargs)
        assert response.status_code == status, response.text[:800]
        if status != 204:
            return response.json()

    def draft(
        self,
        recipients,
        body="Please review",
        subject="Quarterly return",
        kind="new",
        parent=None,
        books=(),
        departments=(),
        level="general",
    ):
        return self.call(
            "POST",
            "/drafts",
            201,
            json={
                "recipient_ids": [self.users[i].id for i in recipients],
                "subject": subject,
                "body_html": body,
                "kind": kind,
                "parent_id": parent,
                "book_ids": list(books),
                "departments": list(departments),
                "level": level,
                "revision": 0,
            },
        )

    def send(self, draft, permits=(), status=200):
        return self.call(
            "POST",
            f"/drafts/{draft['id']}/send",
            status,
            json={"revision": draft["revision"], "permits": list(permits)},
        )


@pytest.fixture
def mail(api_db: Session) -> Iterator[Mail]:
    users = [
        make_user(
            api_db, email=f"{name}@example.test", role="admin" if name == "author" else "operator"
        )
        for name in ("author", "reader", "colleague", "third", "fourth")
    ]
    for index, user in enumerate(users):
        name = user.email.split("@")[0]
        user.display_name = name
        user.employee = Employee(
            id=f"G{8700 + index}", name_en=name, department=f"Desk {index}", position="Officer"
        )
    api_db.commit()
    app = create_app()
    app.dependency_overrides[get_db] = lambda: api_db
    with TestClient(app) as client:
        box = Mail(api_db, client, users)
        app.dependency_overrides[get_current_user] = lambda: box.actor
        yield box


def historical_mail(mail, recipients, *, kind="new", parent=None, body="Please review"):
    """Seed the exact pre-channel state, not a write-time compatibility mode."""
    db = mail.db
    post = BookPost(
        sender_id=mail.actor.id,
        kind=kind,
        parent_id=parent,
        subject="Earlier correspondence",
        body_html=body,
        body_text=body,
    )
    db.add(post)
    db.flush()
    book_post_common.stamp(post)
    prior = db.get(LedgerPostReference, parent) if parent is not None else None
    db.add(
        LedgerPostReference(
            post_id=post.id,
            root_id=prior.root_id if prior else post.id,
            ref=prior.ref if prior else f"COR-{post.ref[4:]}",
            previous=True,
            historical=True,
        )
    )
    db.add_all(PostDelivery(post_id=post.id, user_id=mail.users[i].id) for i in recipients)
    book_post_activity.sent(db, mail.actor, post)
    db.commit()
    return mail.call("GET", f"/{post.id}")


def test_inbox_includes_record_delivery_once_with_correspondence(mail):
    db = mail.db
    db.add(BookCategory(id="INB", prefix="INB"))
    db.flush()
    book = Book(
        category_id="INB",
        ref_number="INB-1",
        subject="Duty roster",
        created_by_user_id=mail.actor.id,
    )
    db.add(book)
    db.commit()
    mail.send(mail.draft([1]))
    sender = mail.actor
    book_send_service.send(
        db,
        sender,
        book,
        user_ids=[mail.users[1].id],
        purpose="info",
        note=None,
        make_directed=False,
    )
    inbox = "?workspace=department&scope=inbox"
    assert mail.call("GET", "?workspace=department&scope=sent")["total"] == 2
    assert mail.use(2).call("GET", inbox)["total"] == 0
    result = mail.use(1).call("GET", inbox)
    assert result["unread"] == result["total"] == 2
    primary = mail.call("GET", inbox + "&department=Desk%201")
    assert primary["unread"] == primary["total"] == 2
    assert {row["id"] for row in primary["items"]} == {row["id"] for row in result["items"]}
    assert {row["subject"] for row in result["items"]} == {"Duty roster", "Quarterly return"}
    entry = mail.call("GET", inbox + "&q=INB-1")["items"][0]
    post = db.get(BookPost, entry["id"])
    mail.call("POST", f"/source/{book.id}/open", 204)
    opened = mail.call("GET", inbox + "&q=INB-1")
    assert opened["unread"] == 1 and opened["items"][0]["read_at"]
    receipt = db.scalar(select(BookRecipient).where(BookRecipient.book_id == book.id))
    assert db.scalar(select(PostDelivery.read_at).where(PostDelivery.post_id == post.id)) is None
    for kind, item, action in [
        ("post", post.id, "unread"),
        ("record", book.id, "read"),
        ("record", book.id, "unread"),
    ]:
        changed = mail.call(
            "POST", "/tasks/bulk", json={"kind": kind, "ids": [item], "action": action}
        )
        assert changed["changed"] == [item]
        assert mail.call("GET", inbox)["unread"] == (1 if action == "read" else 2)
        assert bool(ld_tasks.record_read_times(db, [receipt])[receipt.id]) == (action == "read")
    assert mail.call("POST", f"/{post.id}/open")["links"][0]["book_id"] == book.id
    assert mail.call("GET", inbox)["unread"] == 1
    ld_tasks.archive_personally(db, mail.actor, post, True)
    db.commit()
    assert mail.call("GET", inbox)["total"] == 1
    assert mail.call("GET", "?workspace=archived&scope=all")["items"][0]["id"] == post.id
    assert db.scalar(select(BookRecipient).where(BookRecipient.book_id == book.id)).archived_at
    ld_tasks.archive_personally(db, mail.actor, post, False)
    db.commit()
    assert mail.call("GET", inbox)["total"] == 2
    book_send_service.set_inbox_state(db, mail.actor, book, field="archived_at", enabled=True)
    assert mail.call("GET", inbox)["total"] == 1
    assert mail.call("GET", "?workspace=archived&scope=all")["items"][0]["id"] == post.id
    book_send_service.set_inbox_state(db, mail.actor, book, field="archived_at", enabled=False)
    ref = db.get(LedgerPostReference, post.id)
    ref.previous = True
    db.commit()
    assert mail.call("GET", inbox)["total"] == 2
    ref.previous = False
    book.confidentiality = "secret"
    db.commit()
    assert mail.call("GET", inbox + "&q=INB-1")["total"] == 0


@pytest.mark.parametrize("previous", [False, True], ids=["new", "backfilled"])
def test_record_send_is_findable_in_every_box_of_the_primary_department(mail, previous):
    db = mail.db
    db.add(BookCategory(id="INB", prefix="INB"))
    book = Book(
        category_id="INB",
        ref_number="INB-2",
        subject="Gate proposal",
        priority="High",
        created_by_user_id=mail.actor.id,
    )
    db.add(book)
    db.commit()
    book_send_service.send(
        db,
        mail.actor,
        book,
        user_ids=[mail.users[1].id, mail.users[2].id],
        purpose="action",
        note="Please act",
        make_directed=False,
    )
    post = db.scalars(select(BookPost).where(BookPost.source_book_id == book.id)).one()
    db.get(LedgerPostReference, post.id).previous = previous
    db.commit()

    def ids(box, department):
        return [
            row["id"]
            for row in mail.call("GET", f"?{box}&department={department}".replace(" ", "%20"))[
                "items"
            ]
        ]

    sent, archived = "workspace=department&scope=sent", "workspace=archived&scope=all"
    assert ids(sent, "Desk 0") == [post.id]
    assert ids(archived, "Desk 0") == []
    assert mail.call("GET", f"/source/{book.id}") == {"post_id": post.id}

    mail.use(1)
    assert ids("workspace=department&scope=inbox", "Desk 1") == [post.id]
    assert mail.call("GET", f"/source/{book.id}") == {"post_id": post.id}
    received = mail.call("POST", f"/{post.id}/open")["record"]
    assert received == {
        "book_id": book.id,
        "ref": "INB-2",
        "confidentiality": "general",
        "urgent": True,
        "purpose": "action",
        "recipients": 0,
        "opened": 0,
        "done": 0,
    }
    # Before one shared status, an opening could leave the Record receipt unread.
    receipt = db.scalars(select(BookRecipient).where(BookRecipient.user_id == mail.actor.id)).one()
    receipt.read_at = None
    db.commit()
    mail.call("POST", f"/{post.id}/open")
    db.refresh(receipt)
    assert receipt.read_at is not None
    assert mail.call("GET", "?workspace=department&scope=inbox")["unread"] == 0
    mail.call("POST", f"/{post.id}/done", 204, json={"value": True})
    assert ids("workspace=department&scope=done", "Desk 1") == [post.id]
    # Completion once differed too: either side counts, and a change repairs both.
    delivery = db.scalars(select(PostDelivery).where(PostDelivery.user_id == mail.actor.id)).one()
    delivery.done_at = None
    db.commit()
    assert ids("workspace=department&scope=inbox", "Desk 1") == []
    done = mail.call("GET", "?workspace=department&scope=done&department=Desk%201")["items"]
    assert [row["done_at"] is not None for row in done] == [True]
    mail.call("POST", f"/{post.id}/done", 204, json={"value": False})
    db.refresh(receipt)
    assert receipt.done_at is None
    assert ids("workspace=department&scope=inbox", "Desk 1") == [post.id]
    delivery.done_at = book_post_common.now()
    db.commit()
    mail.call("POST", f"/{post.id}/done", 204, json={"value": True})
    db.refresh(receipt)
    assert receipt.done_at is not None
    ld_tasks.archive_personally(db, mail.actor, post, True)
    db.commit()
    assert ids(archived, "Desk 1") == [post.id]

    row = mail.use(0).call("GET", f"?{sent}")["items"][0]["record"]
    assert (row["recipients"], row["opened"], row["done"]) == (2, 1, 1)
    # Someone outside the send learns nothing from the lookup.
    assert mail.use(3).call("GET", f"/source/{book.id}") == {"post_id": None}


def test_private_draft_autosave_version_and_required_subject(mail):
    draft = mail.draft([], subject="   ", body="")
    key = draft["id"]
    mail.use(1).call("GET", f"/{key}", 404)
    mail.call("DELETE", f"/drafts/{key}?revision=1", 404)
    assert mail.call("GET", "?scope=all")["total"] == 0
    mail.use(0).send(draft, status=422)
    assert mail.call("GET", "?scope=drafts")["items"][0]["id"] == key
    data = {
        "revision": 1,
        "subject": "Required",
        "body_html": '<b>Memo</b><script>alert(1)</script><img src="//remote">',
        "recipient_ids": [mail.users[1].id],
        "book_ids": [],
        "kind": "new",
        "parent_id": None,
    }
    saved = mail.call("PUT", f"/drafts/{key}", json=data)
    assert saved["body_html"] == "<b>Memo</b>"
    mail.call("PUT", f"/drafts/{key}", 409, json=data)
    mail.send(draft, status=409)
    assert mail.send(saved)["ref"].startswith("COR-")
    mail.send(saved, status=404)
    assert mail.call("GET", "?scope=drafts")["total"] == 0
    assert mail.use(1).call("GET")["unread"] == 1


def test_history_views_private_reply_and_cascading_recall(mail):
    original = historical_mail(mail, [1, 2])
    root = original["id"]
    alias = mail.db.get(BookPost, root).ref
    assert mail.call("GET", f"?workspace=department&scope=sent&q={alias}")["total"] == 1
    assert {r["ref"] for r in original["tracking"]} == {original["ref"]}
    mail.use(1).call("GET", f"/{root}")
    assert mail.call("GET")["unread"] == 1
    mail.call("POST", f"/{root}/open")
    mail.call("POST", f"/{root}/open")
    mail.call("POST", f"/{root}/done", 204, json={"value": True})
    assert mail.call("GET", "?scope=done")["items"][0]["id"] == root
    first = historical_mail(mail, [3], kind="forward", body="Forward note", parent=root)
    middle = first["id"]
    assert first["parent_ref"] == first["ref"] == original["ref"]
    assert mail.use(3).call("GET", f"/{middle}")["history"][0]["ref"] == original["ref"]
    second = historical_mail(mail, [4], kind="forward", parent=middle)
    reply = historical_mail(mail, [1], kind="reply", body="Private text", parent=middle)
    mail.use(0).call("GET", f"/{reply['id']}", 404)
    path = mail.call("GET", f"/{root}")["tracking"]
    assert {item["ref"] for item in path} == {original["ref"]}
    assert {item["post_id"] for item in path} >= {root, middle, second["id"], reply["id"]}
    assert "Private text" not in str(path) and "Forward note" in str(path)
    viewed = next(
        item
        for item in path
        if item["post_id"] == root and item["recipient"]["id"] == mail.users[1].id
    )
    assert len(viewed["views"]) == 2 and viewed["done_at"] and viewed["read_at"]
    assert {"opened", "forward", "done"} <= {
        item["kind"] for item in mail.call("GET", "/notices")["items"]
    }
    mail.call("POST", "/notices/seen", 204, json={"ids": []})
    assert mail.call("GET", "/notices")["total"] == 0
    mail.call("POST", f"/{root}/recall", 204, json={"user_ids": [mail.users[1].id]})
    mail.use(1).call("GET", f"/{root}", 404)
    mail.use(3).call("GET", f"/{middle}", 404)
    mail.use(4).call("GET", f"/{second['id']}", 404)
    assert mail.use(2).call("GET", f"/{root}")["ref"] == original["ref"]
    mail.use(0).call("POST", f"/{root}/recall", 204, json={"user_ids": []})
    assert mail.call("GET", f"/{root}")["revoked"]
    mail.use(2).call("GET", f"/{root}", 404)


def test_reply_all_and_file_only_search(mail):
    draft = mail.draft([1, 2], body="")
    key = draft["id"]
    attach = f"/drafts/{key}/files"
    mail.use(1).call("POST", attach + "?revision=1", 404, files={"file": ("memo.txt", b"secret")})
    mail.use(0).call(
        "POST", attach + "?revision=1", 422, files={"file": ("report.html", b"<b>no</b>")}
    )
    file = mail.call(
        "POST", attach + "?revision=1", 201, files={"file": ("schedule.csv", b"Day,Hours")}
    )
    mail.send(draft, status=409)
    second = mail.call("POST", attach + "?revision=2", 201, files={"file": ("memo.txt", b"Memo")})
    assert len(mail.call("GET", f"/{key}")["files"]) == 2
    mail.call("DELETE", f"{attach}/{second['id']}?revision=3", 204)
    sent = mail.send(mail.call("GET", f"/{key}"))
    mail.call("POST", attach + "?revision=4", 404, files={"file": ("memo.txt", b"Memo")})
    url = f"/{key}/files/{file['id']}"
    mail.use(3).call("GET", url, 404)
    assert mail.call("GET", "?scope=all&q=schedule")["total"] == 0
    for q in ("schedule", "quarterly", "author", "colleague", sent["ref"]):
        assert mail.use(1).call("GET", "?scope=all&q=" + q)["items"][0]["id"] == key
    assert (
        mail.call("GET", f"?scope=all&start={organization_today() + timedelta(days=1)}")["total"]
        == 0
    )
    assert mail.client.get(URL + url).content == b"Day,Hours"
    reply = mail.send(mail.draft([0, 2], kind="reply_all", parent=key, body="All staff"))
    assert mail.use(2).call("GET", f"/{reply['id']}")["history"][0]["ref"] == sent["ref"]
    forward = mail.use(1).draft([3], body="", parent=key, kind="forward")
    shared = mail.call(
        "POST",
        f"/flow/{forward['id']}/reshare?revision=1",
        201,
        json={"post_id": key, "file_id": file["id"]},
    )
    fwd = mail.send(mail.call("GET", f"/{forward['id']}"))
    shared_url = f"/{fwd['id']}/files/{shared['id']}"
    mail.use(3).call("GET", url + f"?via={fwd['id']}", 404)
    assert mail.client.get(URL + shared_url).content == b"Day,Hours"
    mail.use(0).call("POST", f"/{key}/recall", 204, json={"user_ids": []})
    mail.use(3).call("GET", shared_url, 404)
    mail.use(1).call("GET", url, 404)


def test_total_file_budget(mail):
    draft = mail.draft([1], body="")
    path = f"/drafts/{draft['id']}/files"
    mail.call(
        "POST", path + "?revision=1", 201, files={"file": ("limit.txt", b"a" * (20 * 1024 * 1024))}
    )
    mail.call("POST", path + "?revision=2", 422, files={"file": ("overflow.txt", b"x")})


def test_restricted_secret_and_directed_permit_do_not_confer_record_access(
    mail, tmp_path, monkeypatch
):
    from types import SimpleNamespace

    from app.services import book_service

    monkeypatch.setattr(book_service, "get_settings", lambda: SimpleNamespace(data_dir=tmp_path))
    with pymupdf.open() as pdf:
        pdf.new_page().insert_text((30, 30), "Shared schedule")
        pdf.save(tmp_path / "schedule.pdf")
    db = mail.db
    db.add(BookCategory(id="HR", prefix="HR", requires_approval=False))
    db.flush()
    books = []
    for level in ("directed", "secret"):
        book = Book(
            category_id="HR",
            ref_number=f"HR-{level}",
            subject=f"Original {level}",
            confidentiality=level,
            created_by_user_id=mail.actor.id,
            classification_code="5/1",
        )
        doc = Document(
            template_id="General Book",
            ref_number=book.ref_number,
            submission_id=level,
            pdf_path="schedule.pdf",
        )
        db.add_all([book, doc])
        db.flush()
        db.add(
            BookVersion(
                book_id=book.id,
                version_no=1,
                template_id="General Book",
                document_id=doc.id,
                fields={},
                status="none",
                created_by_user_id=mail.actor.id,
            )
        )
        books.append(book.id)
    db.commit()
    draft = mail.draft([1], books=books, body="")
    key = draft["id"]
    warnings = mail.call("GET", f"/drafts/{key}/check")
    permit = next(w for w in warnings if w["book_id"] == books[0])
    assert permit.pop("eligible")
    blocked = next(w for w in warnings if w["book_id"] == books[1])
    assert not blocked.pop("eligible")
    mail.send(draft, [blocked], 409)
    mail.send(draft, [permit])
    received = mail.use(1).call("GET", f"/{key}")
    assert {item["access"] for item in received["links"]} == {"limited", "restricted"}
    assert "HR-secret" not in str(received) and "Original secret" not in str(received)
    assert not db.scalar(select(BookRecipient).where(BookRecipient.user_id == mail.actor.id))
    assert mail.client.get(f"/api/v1/books/{books[0]}").status_code in (403, 404)
    assert mail.call("GET", "?scope=all&q=HR-secret")["total"] == 0
    assert mail.call("GET", "?scope=all&q=HR-directed")["total"] == 1
    paper = f"/{key}/paper/{books[0]}/{permit['version_id']}"
    assert mail.call("POST", paper + "/open") == 1
    preview = mail.client.get(URL + paper + "/1")
    assert preview.headers["content-type"] == "image/png" and preview.content.startswith(b"\x89PNG")
    mail.call("GET", paper + "/2", 404)
    mail.call("POST", f"/{key}/records/{books[0]}/open", 404)
    events = mail.use(0).call("GET", f"/{key}")["tracking"][0]["views"]
    assert [v["book_ref"] for v in events if v["document"]] == ["HR-directed"]
    mail.use(0).call("POST", f"/{key}/recall", 204, json={"user_ids": []})
    mail.use(1).call("GET", paper + "/1", 404)


def test_denied_books_hides_mailbox(mail):
    mail.use(3)
    mail.db.add(UserPermission(user_id=mail.actor.id, capability="books.ledger", effect="deny"))
    mail.db.commit()
    mail.call("GET", status=403)
    assert mail.actor.id not in {person["id"] for person in mail.use(0).call("GET", "/people")}


def test_forward_never_discloses_private_reply_reference_or_content(mail):
    root = mail.send(mail.draft([1]))
    reply = mail.use(1).send(
        mail.draft(
            [0],
            kind="reply",
            parent=root["id"],
            subject="Confidential reply",
            body="Not for circulation",
        )
    )
    draft = mail.use(0).draft([2], kind="forward", parent=reply["id"], body="")
    mail.send(draft, status=422)
    fwd = mail.send(mail.draft([2], kind="forward", parent=reply["id"], body="Separate note"))
    received = mail.use(2).call("GET", f"/{fwd['id']}")
    assert (
        received["history"] == []
        and received["parent_id"] is None
        and received["parent_ref"] is None
    )
    hidden_alias = mail.db.get(BookPost, reply["id"]).ref
    assert received["ref"] == reply["ref"]
    assert hidden_alias not in str(received) and "Not for circulation" not in str(received)
    assert mail.call("GET", "?scope=all&q=" + hidden_alias)["total"] == 0


def _hierarchy(mail):
    author, supervisor, project, director, _ = mail.users
    supervisor.employee.department = author.employee.department
    author.employee.supervisor_id = supervisor.employee_id
    supervisor.employee.position = "Supervisor"
    project.employee.position = "Project Manager"
    director.employee.position = "Director"
    mail.db.commit()


def _route_action(mail, post, action, status=200, **data):
    return mail.call(
        "POST",
        f"/flow/{post['id']}/actions",
        status,
        json={"action": action, "revision": post["revision"], **data},
    )


def test_mixed_route_keeps_exact_versions_and_transfers_recall_only_on_open(mail):
    _hierarchy(mail)
    _, supervisor, project, director, recipient = mail.users
    preview = mail.call(
        "POST", "/flow/route", json={"recipient_ids": [project.id, director.id, recipient.id]}
    )
    assert [step["id"] for step in preview["steps"]] == [supervisor.id, project.id]
    submitted = mail.send(mail.draft([2, 3, 4]))
    post_id = submitted["id"]
    original_revision = submitted["routing"]["original_revision"]
    assert submitted["state"] == "review" and submitted["tracking"] == []
    assert submitted["permissions"]["recall"]
    for index in (2, 3, 4):
        mail.use(index).call("GET", f"/{post_id}", 404)
        assert mail.call("GET", "?workspace=department&q=Quarterly")["total"] == 0
    review = mail.use(1).call("GET", f"/{post_id}")
    assert not review["permissions"]["recall"]
    review = mail.call("POST", f"/{post_id}/open")
    assert review["permissions"]["recall"]
    assert not mail.use(0).call("GET", f"/{post_id}")["permissions"]["recall"]
    mail.use(0).call(
        "PUT",
        f"/flow/{post_id}/edit",
        404,
        json={
            "revision": review["revision"],
            "subject": "Unauthorized edit",
            "body_html": "Edited",
            "recipient_ids": [director.id],
            "book_ids": [],
            "kind": "new",
            "parent_id": None,
        },
    )
    _route_action(
        mail.use(1), review, "note", reviewer_id=project.id, reason="Private decision note"
    )
    edited = mail.call(
        "PUT",
        f"/flow/{post_id}/edit",
        json={
            "revision": review["revision"],
            "subject": "Edited by supervisor",
            "body_html": "Edited",
            "recipient_ids": [project.id, director.id, recipient.id],
            "book_ids": [],
            "kind": "new",
            "parent_id": None,
        },
    )
    _route_action(mail, review, "approve", 409)
    advanced = _route_action(mail, edited, "approve")
    assert advanced["reviewer_id"] == project.id and advanced["tracking"] == []
    assert not mail.use(4).call("GET", "?workspace=department")["items"]
    assert mail.use(3).call("GET", f"/{post_id}", 404)
    author = mail.use(0).call("GET", f"/{post_id}")
    assert author["routing"]["notes"] == []
    assert [v["subject"] for v in author["routing"]["versions"]] == [
        "Quarterly return",
        "Edited by supervisor",
    ]
    project_review = mail.use(2).call("GET", f"/{post_id}")
    assert [note["body"] for note in project_review["routing"]["notes"]] == [
        "Private decision note"
    ]
    assert project_review["routing"]["original_revision"] == original_revision
    assert project_review["routing"]["recall_holder"]["id"] == supervisor.id
    project_review = mail.call("POST", f"/{post_id}/open")
    released = _route_action(mail, project_review, "approve")
    assert released["state"] == "released" and released["ref"] == submitted["ref"]
    # The assigned reviewer had also been a final destination, but only gets
    # the review notice, not a second incoming notification on release.
    notices = mail.call("GET", "/notices")["items"]
    assert [n["kind"] for n in notices if n["kind"] in ("review", "new")] == ["review"]
    final = mail.use(3).call("POST", f"/{post_id}/open")
    assert not final["permissions"]["recall"]
    assert final["routing"]["recall_holder"]["id"] == project.id
    assert final["routing"]["versions"] == [] and final["routing"]["notes"] == []
    assert supervisor.id in final["reply"]["recipient_ids"]
    mail.call("POST", f"/{post_id}/recall", 404, json={"user_ids": []})
    mail.use(2).call("POST", f"/{post_id}/recall", 204, json={"user_ids": [recipient.id]})
    mail.use(4).call("GET", f"/{post_id}", 404)
    assert mail.use(3).call("GET", f"/{post_id}")["state"] == "released"


def test_return_resubmit_and_reject_never_deliver(mail):
    _hierarchy(mail)
    submitted = mail.send(mail.draft([2]))
    post_id = submitted["id"]
    review = mail.use(1).call("POST", f"/{post_id}/open")
    _route_action(mail, review, "return", 204, reason="Explain the requested action")
    returned = mail.use(0).call("GET", f"/{post_id}")
    assert returned["state"] == "returned" and returned["permissions"]["recall"]
    assert returned["routing"]["events"][-1]["reason"] == "Explain the requested action"
    corrected = mail.call(
        "PUT",
        f"/drafts/{post_id}",
        json={
            "revision": returned["revision"],
            "subject": "Corrected request",
            "body_html": "Details",
            "recipient_ids": [mail.users[2].id],
            "book_ids": [],
            "kind": "new",
            "parent_id": None,
        },
    )
    resubmission = mail.send(corrected)
    assert resubmission["ref"] == submitted["ref"] and resubmission["permissions"]["recall"]
    review = mail.use(1).call("GET", f"/{post_id}")
    _route_action(mail, review, "reject", 204, reason="Not approved")
    rejected = mail.use(0).call("GET", f"/{post_id}")
    assert rejected["state"] == "rejected" and rejected["tracking"] == []
    mail.send(rejected, status=404)
    mail.use(2).call("GET", f"/{post_id}", 404)


def test_departed_reviewer_loses_content_and_vacancy_can_be_reassigned(mail):
    _hierarchy(mail)
    submitted = mail.send(mail.draft([2]))
    post_id = submitted["id"]
    _ = mail.use(1).call("POST", f"/{post_id}/open")
    mail.users[1].employee.department = "Another duty"
    mail.db.commit()
    mail.call("GET", f"/{post_id}", 404)
    assert mail.call("GET", "?workspace=review")["total"] == 0
    mail.call("GET", "/flow/exceptions", 403)
    exception = mail.use(0).call("GET", "/flow/exceptions")[0]
    assert exception["id"] == post_id and "subject" not in exception
    mail.call("POST", f"/{post_id}/recall", 404, json={"user_ids": []})
    _route_action(
        mail, exception, "reassign", reviewer_id=mail.users[4].id, reason="Vacant position"
    )
    reassigned = mail.use(4).call("POST", f"/{post_id}/open")
    assert reassigned["permissions"]["approve"] and reassigned["permissions"]["recall"]
    released = _route_action(mail, reassigned, "approve")
    assert released["state"] == "released"
    assert mail.use(2).call("GET", f"/{post_id}")["ref"] == submitted["ref"]


def test_admin_can_cover_exactly_the_vacated_mandatory_checkpoint(mail):
    _hierarchy(mail)
    submitted = mail.send(mail.draft([2]))
    key = submitted["id"]
    mail.users[1].status = "disabled"
    mail.users[4].role = "admin"
    mail.db.commit()
    review = mail.use(4).call("GET", f"/{key}")
    assert review["permissions"]["approve"]
    _route_action(mail, review, "approve", 204)
    assert mail.use(2).call("GET", f"/{key}")["ref"] == submitted["ref"]
    assert mail.use(0).call("GET", f"/{key}")["permissions"]["recall"]


def test_new_department_member_can_read_later_reply_only(mail):
    from app.schemas.ld_org import OrgMembershipWrite
    from app.services import ld_org_admin

    initial = mail.draft([], departments=["Desk 1"])
    root = initial["id"]
    file = mail.call(
        "POST",
        f"/drafts/{root}/files?revision=1",
        201,
        files={"file": ("original.txt", b"Private before the membership")},
    )
    original = mail.send(mail.call("GET", f"/{root}"))
    author, _, _, new_member, _ = mail.users
    ld_org_admin.put_membership(
        mail.db,
        author,
        OrgMembershipWrite(
            user_id=new_member.id,
            department="Desk 1",
            expires_on=None,
        ),
    )
    mail.db.commit()
    mail.use(3).call("GET", f"/{root}", 404)
    reply = mail.use(0).send(
        mail.draft(
            [], departments=["Desk 1"], kind="reply_all", parent=root, subject="After you joined"
        )
    )
    received = mail.use(3).call("GET", f"/{reply['id']}")
    assert received["ref"] == original["ref"] and received["history"] == []
    mail.call("GET", f"/{root}/files/{file['id']}?via={reply['id']}", 404)
    assert mail.call("GET", "?scope=all&q=original.txt")["total"] == 0
    ld_org_admin.remove_membership(mail.db, author, "Desk 1", new_member.id)
    mail.db.commit()
    mail.call("GET", f"/{reply['id']}", 404)
    assert mail.call("GET", "?workspace=department&q=After%20you%20joined")["total"] == 0
    assert not mail.call("GET", "/notices")["items"]


def test_unreadable_required_record_survives_edit_and_blocks_review(mail):
    _hierarchy(mail)
    db = mail.db
    db.add(BookCategory(id="SEC", prefix="SEC"))
    db.flush()
    book = Book(
        category_id="SEC",
        ref_number="SEC-restricted",
        subject="Hidden Record",
        confidentiality="secret",
        created_by_user_id=mail.actor.id,
    )
    db.add(book)
    db.commit()
    submission = mail.send(mail.draft([2], books=[book.id]))
    post_id = submission["id"]
    review = mail.use(1).call("GET", f"/{post_id}")
    assert review["permissions"]["approval_blocked"]
    edited = mail.call(
        "PUT",
        f"/flow/{post_id}/edit",
        json={
            "revision": review["revision"],
            "subject": "Added context",
            "body_html": "Details",
            "recipient_ids": [mail.users[2].id],
            "book_ids": [],
            "kind": "new",
            "parent_id": None,
        },
    )
    assert edited["permissions"]["approval_blocked"]
    assert "SEC-restricted" not in str(edited) and "Hidden Record" not in str(edited)
    denied = _route_action(mail, edited, "approve", 422)
    assert denied["error"]["code"] == "POST_REVIEW_MATERIAL"
    audit = mail.use(0).call("GET", "/flow/audit")
    assert any(
        row["outcome"] == "blocked"
        and row["record_ref"] == "SEC-restricted"
        and row["recipient"]["id"] == mail.users[1].id
        for row in audit
    )
    assert mail.call("GET", f"/{post_id}")["state"] == "review"
    mail.use(2).call("GET", f"/{post_id}", 404)


def test_upgrade_mirrors_historical_branches_without_inventing_views(tmp_path: Path):
    engine, config = _at_parent_with_a_book(tmp_path)
    try:
        command.upgrade(config, "0134_document_owner_index")
        with Session(engine) as db:
            # Plain SQL: the model maps ``users`` columns that later revisions add.
            ids = [
                db.connection()
                .exec_driver_sql(
                    "INSERT INTO users(email,password_hash) VALUES(?,'x')",
                    (f"user{i}@example.test",),
                )
                .lastrowid
                for i in range(6)
            ]
            db.connection().exec_driver_sql(
                "INSERT INTO book_recipients(book_id,user_id,sent_by_user_id,purpose,created_at) VALUES(1,?,?, 'info', ?)",
                [
                    (ids[1], ids[0], "2026-11-01 12:00:00"),
                    (ids[2], ids[0], "2026-11-01 12:00:00"),
                    (ids[3], ids[1], "2026-11-01 14:00:00"),
                ],
            )
            c = db.connection()
            c.exec_driver_sql(
                "UPDATE book_recipients SET read_at='2026-11-01 13:00:00',done_at='2026-11-01 14:30:00',revoked_at='2026-11-01 15:00:00' WHERE id=1"
            )
            c.exec_driver_sql(
                "INSERT INTO book_recipients(book_id,user_id,sent_by_user_id,purpose,created_at,revoked_at) VALUES(1,?,?,'action','2026-11-01 12:00:00','2026-11-01 12:00:00'),(1,?,?,'action','2026-11-01 12:00:00',NULL)",
                (ids[4], ids[0], ids[4], ids[0]),
            )
            legacy = c.exec_driver_sql("SELECT * FROM book_recipients ORDER BY id").all()
            db.commit()
        command.upgrade(config, "0135_book_post")
        with engine.connect() as c:
            assert c.exec_driver_sql("SELECT kind,parent_id FROM book_posts ORDER BY id").all() == [
                ("new", None),
                ("forward", 1),
                ("new", None),
                ("new", None),
            ]
            selection = "SELECT legacy_id,post_id,user_id,read_at,done_at,revoked_at FROM post_deliveries ORDER BY legacy_id"
            mapped = c.exec_driver_sql(selection).all()
            assert mapped == [
                (1, 1, ids[1], "2026-11-01 13:00:00", "2026-11-01 14:30:00", "2026-11-01 15:00:00"),
                (2, 1, ids[2], None, None, None),
                (3, 3, ids[3], None, None, "2026-11-01 15:00:00"),
                (4, 4, ids[4], None, None, "2026-11-01 12:00:00"),
                (5, 5, ids[4], None, None, None),
            ]
            assert c.exec_driver_sql("SELECT count(*) FROM post_views").scalar() == 0
        command.downgrade(config, "0134_document_owner_index")
        with engine.connect() as c:
            assert c.exec_driver_sql("SELECT * FROM book_recipients ORDER BY id").all() == legacy
        command.upgrade(config, "0135_book_post")
        with engine.connect() as c:
            assert c.exec_driver_sql("PRAGMA foreign_key_check").all() == []
            assert c.exec_driver_sql(selection).all() == mapped
            c.exec_driver_sql(
                "INSERT INTO post_views(delivery_id,viewed_at) SELECT id,'2026-11-22' FROM post_deliveries LIMIT 1"
            )
            c.commit()
        with pytest.raises(RuntimeError, match="in use"):
            command.downgrade(config, "0134_document_owner_index")
    finally:
        engine.dispose()


def test_linked_general_book_opens_for_a_ledger_only_reader_once_permitted(mail):
    db = mail.db
    db.add(BookCategory(id="LNK", prefix="LNK"))
    db.flush()
    book = Book(
        category_id="LNK", ref_number="LNK-1", subject="Roster", created_by_user_id=mail.actor.id
    )
    db.add(book)
    db.flush()
    version = BookVersion(book_id=book.id, version_no=1, fields={"subject": "Roster"})
    db.add(version)
    db.add(UserPermission(user_id=mail.users[1].id, capability="books.view", effect="deny"))
    db.commit()

    draft = mail.draft([1, 2], books=[book.id])
    # The Records reader needs nothing; the ledger-only reader needs the sender's permission.
    warnings = mail.call("GET", f"/drafts/{draft['id']}/check")
    assert [(item["user_id"], item["eligible"]) for item in warnings] == [(mail.users[1].id, True)]
    permit = {key: warnings[0][key] for key in ("user_id", "book_id", "version_id")}
    allowed = mail.send(draft, [permit])
    restricted = mail.send(mail.draft([1], books=[book.id]))

    mail.use(1)
    assert mail.call("GET", f"/{allowed['id']}")["links"][0]["access"] == "limited"
    assert mail.call("GET", f"/{restricted['id']}")["links"][0]["access"] == "restricted"
    # The permit is for that message, never for the record itself.
    assert mail.client.get(f"/api/v1/books/{book.id}").status_code == 403
