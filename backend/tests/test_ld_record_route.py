import pytest
from sqlalchemy import select, text

from app.api.errors import ConflictError, ValidationFailedError
from app.db.ld_flow import LedgerFlow
from app.db.models import (
    BookPost,
    BookRecipient,
    BookVersion,
    Employee,
    PostBook,
    PostDelivery,
    PostView,
)
from app.schemas.book_post import PostDraft, PostPermit, PostSend
from app.schemas.ld_flow import PostFlowAction
from app.schemas.ld_folders import FolderCondition, FolderRuleWrite
from app.schemas.ld_tasks import BulkAction, LedgerBulkRequest
from app.services import (
    book_post_legacy,
    book_post_read,
    book_post_service,
    book_send_service,
    ld_flow,
    ld_folders_rules,
    ld_tasks,
    ld_tasks_bulk,
)
from tests.conftest import make_user
from tests.test_book_confidentiality import API, ApiHarness, _error, _listing, _send
from tests.test_book_confidentiality import confidentiality_api as confidentiality_api
from tests.test_books_desk_list import _create_folder


def test_returned_record_requires_renewed_review_of_the_current_version(
    confidentiality_api: ApiHarness,
):
    api = confidentiality_api
    db = api.db
    sender, reviewer, target = (api.users[key] for key in ("A", "B", "C"))
    for actor, code, title in [
        (reviewer, "G3000", "Supervisor"),
        (sender, "G3001", "Accountant"),
        (target, "G3002", "Project Manager"),
    ]:
        actor.employee = Employee(
            id=code,
            name_en=title,
            position=title,
            status="Active",
            department="Operations" if actor == target else "Finance",
            supervisor_id="G3000" if actor == sender else None,
        )
        db.flush()
    db.commit()
    book = api.records["directed"]
    current = db.scalars(select(BookVersion).where(BookVersion.book_id == book.id)).one()
    permit = PostPermit(user_id=reviewer.id, book_id=book.id, version_id=current.id)
    response = _send(api, "directed", ["C"], review_permits=[permit.model_dump()])
    flow = db.scalars(select(LedgerFlow).where(LedgerFlow.ref == response["review_ref"])).one()
    post = db.get_one(BookPost, flow.post_id)
    newer = BookVersion(
        book_id=book.id,
        version_no=2,
        template_id=current.template_id,
        fields={},
        status="none",
        created_by_user_id=sender.id,
    )
    db.add(newer)
    db.commit()
    # Exercise the request boundary: retaining an exception traceback here also
    # retains the expired PostBook instance across the sender's next draft save.
    api.as_user("B")
    rejected = api.client.post(
        f"{API}/book-post/flow/{post.id}/actions",
        json={"revision": post.revision, "action": "approve"},
    )
    _error(rejected, 409, "POST_LINK_CHANGED")
    db.rollback()
    api.as_user("C")
    assert api.client.get(f"{API}/books/{book.id}").status_code == 404
    ld_flow.perform(
        db,
        reviewer,
        post.id,
        PostFlowAction(action="return", reason="Review new version", revision=post.revision),
    )
    draft = PostDraft(
        kind="new",
        parent_id=None,
        revision=post.revision,
        subject="Correction",
        body_html="Please review",
        book_ids=[book.id],
        recipient_ids=[target.id],
        level="directed",
    )
    assert book_post_read.source_post(db, sender, book.id) == post.id
    # Without its link, the correspondence no longer stands for the Record.
    book_post_service.save(db, sender, draft.model_copy(update={"book_ids": []}), post.id)
    db.commit()
    assert book_post_read.source_post(db, sender, book.id) is None
    draft.revision = post.revision
    book_post_service.save(db, sender, draft, post.id)
    db.commit()
    assert not flow.permits
    with pytest.raises(ConflictError) as stale:
        book_post_service.send(db, sender, post, PostSend(revision=post.revision, permits=[permit]))
    assert stale.value.code == "POST_PERMIT_INVALID"
    db.rollback()
    renewed = permit.model_copy(update={"version_id": newer.id})
    book_post_service.send(db, sender, post, PostSend(revision=post.revision, permits=[renewed]))
    db.commit()
    assert flow.state == "review" and flow.reviewer_id == reviewer.id
    assert db.scalar(select(PostDelivery.id).where(PostDelivery.post_id == post.id)) is None
    ld_flow.perform(db, reviewer, post.id, PostFlowAction(action="approve", revision=post.revision))
    db.commit()
    api.as_user("C")
    assert api.client.get(f"{API}/books/{book.id}").status_code == 200

    # One item: its state in the Ledger and in Records never disagree.
    opened = api.client.post(f"{API}/book-post/{post.id}/open").json()
    assert opened["record"]["book_id"] == book.id and opened["record"]["purpose"] == "info"
    assert book_send_service.unread_received_count(db, target) == 0
    _listing(api, {"directed"}, "received")
    assert (
        api.client.post(f"{API}/book-post/{post.id}/done", json={"value": True}).status_code == 204
    )
    _listing(api, {"directed"}, "done")
    assert api.client.delete(f"{API}/books/{book.id}/inbox/done").status_code == 200
    inbox = api.client.get(f"{API}/book-post?workspace=department&scope=inbox").json()
    assert [(row["id"], row["done_at"]) for row in inbox["items"]] == [(post.id, None)]


@pytest.mark.parametrize("approve_forward", [True, False], ids=["released", "in-review"])
def test_directed_record_grant_is_not_a_general_forward_permission(
    confidentiality_api: ApiHarness, approve_forward: bool
):
    api = confidentiality_api
    db = api.db
    sender, reviewer, recipient, final = (api.users[key] for key in ("A", "B", "C", "C2"))
    sibling = api.users["S"] = make_user(db, role="operator", email="sibling@test.ae")
    for actor, code, title, department in [
        (reviewer, "G3010", "Supervisor", "Finance"),
        (sender, "G3011", "Accountant", "Finance"),
        (recipient, "G3012", "Supervisor", "Operations"),
        (final, "G3013", "Project Manager", "Projects"),
        (sibling, "G3014", "Accountant", "Operations"),
    ]:
        actor.employee = Employee(
            id=code,
            name_en=code,
            position=title,
            department=department,
            status="Active",
            supervisor_id="G3010" if actor in (sender, recipient) else None,
        )
        db.flush()
    db.commit()
    book = api.records["directed"]
    version = db.scalars(select(BookVersion).where(BookVersion.book_id == book.id)).one()
    permit = PostPermit(user_id=reviewer.id, book_id=book.id, version_id=version.id)

    def route(*targets: str):
        response = _send(api, "directed", list(targets), review_permits=[permit.model_dump()])
        flow = db.scalars(
            select(LedgerFlow).where(
                LedgerFlow.ref == response["review_ref"], LedgerFlow.state == "review"
            )
        ).one()
        assert flow.reviewer_id == reviewer.id
        return db.get_one(BookPost, flow.post_id)

    first = route("C", "S")
    api.as_user("S")
    assert api.client.get(f"{API}/books/{book.id}").status_code == 404
    ld_flow.perform(
        db, reviewer, first.id, PostFlowAction(action="approve", revision=first.revision)
    )
    db.commit()
    current = BookVersion(
        book_id=book.id,
        version_no=2,
        template_id=version.template_id,
        fields={},
        status="none",
        created_by_user_id=sender.id,
    )
    db.add(current)
    db.commit()
    permit = permit.model_copy(update={"version_id": current.id})

    def pin(message: BookPost):
        return db.scalars(
            select(PostBook.version_id).where(
                PostBook.post_id == message.id, PostBook.book_id == book.id
            )
        ).one()

    api.as_user("C")
    ordinary = book_post_service.save(
        db,
        recipient,
        PostDraft(
            kind="forward",
            parent_id=first.id,
            revision=0,
            subject="Forward",
            body_html="Ordinary correspondence",
            recipient_ids=[final.id],
            book_ids=[book.id],
            level="directed",
        ),
    )
    assert pin(ordinary) == version.id
    with pytest.raises(ValidationFailedError) as denied:
        book_post_service.send(
            db, recipient, ordinary, PostSend(revision=ordinary.revision, permits=[])
        )
    assert denied.value.code == "POST_AUDIENCE_CHANGED"
    db.rollback()
    second = route("C2")
    assert pin(first) == version.id
    assert pin(second) == current.id
    assert second.parent_id == first.id
    assert db.get_one(LedgerFlow, second.id).forward_depends_on_delivery
    api.as_user("C2")
    assert api.client.get(f"{API}/books/{book.id}").status_code == 404
    if approve_forward:
        ld_flow.perform(
            db, reviewer, second.id, PostFlowAction(action="approve", revision=second.revision)
        )
        db.commit()
        assert api.client.get(f"{API}/books/{book.id}").status_code == 200

    # Both reviewed and direct onward sends depend on C's original receipt.
    api.as_user("C")
    assert _send(api, "directed", ["M"])["sent"]
    api.as_user("M")
    assert api.client.get(f"{API}/books/{book.id}").status_code == 200
    ld_flow.recall(db, sender, first, [recipient.id])
    db.commit()
    for key in ("C", "C2", "M"):
        api.as_user(key)
        assert api.client.get(f"{API}/books/{book.id}").status_code == 404
        _listing(api, set(), "received")
    recalled = db.get_one(LedgerFlow, second.id)
    assert recalled.state == "recalled" and recalled.reviewer_id is None
    assert db.get_one(LedgerFlow, first.id).state == "released"
    api.as_user("S")
    _listing(api, {"directed"}, "received")
    assert api.client.get(f"{API}/books/{book.id}").status_code == 200
    ld_flow.recall(db, sender, first, [sibling.id])
    db.commit()
    assert db.get_one(LedgerFlow, first.id).state == "recalled"
    assert api.client.get(f"{API}/books/{book.id}").status_code == 404


def test_bulk_record_actions_cover_all_active_receipts(confidentiality_api: ApiHarness):
    api = confidentiality_api
    db = api.db
    _send(api, "directed", ["B", "C"])
    actor, book = api.users["B"], api.records["directed"]
    db.execute(text("DROP INDEX uq_book_recipients_active"))
    other = BookRecipient(
        book_id=book.id, user_id=actor.id, sent_by_user_id=api.users["A"].id, purpose="action"
    )
    db.add(other)
    db.flush()
    book_post_legacy.mirror_send(db, api.users["A"], book, [other], include_references=False)
    db.commit()
    api.as_user("B")

    def change(action: BulkAction):
        result = ld_tasks_bulk.bulk(
            db, actor, LedgerBulkRequest(kind="record", ids=[book.id], action=action)
        )
        db.commit()
        assert result.changed == [book.id]

    folder = _create_folder(api, "Triage")["id"]
    rules = {
        value: ld_folders_rules.save_rule(
            db,
            actor,
            "record",
            FolderRuleWrite(
                name=value,
                folder_ids=[folder],
                conditions=[FolderCondition(field="status", value=value)],
            ),
        )
        for value in ("archived", "completed")
    }

    def matching_rules():
        return {
            status
            for status, rule in rules.items()
            if ld_folders_rules.preview_rule(db, actor, "record", rule.id).count
        }

    first = db.scalars(
        select(BookRecipient).where(BookRecipient.user_id == actor.id, BookRecipient.id != other.id)
    ).one()
    # The listing, facets and filing preview must agree regardless of receipt order.
    rules_by_queue = {"received": set(), "done": {"completed"}, "archived": {"archived"}}
    for left, right, expected in [
        ("pending", "archived", "received"),
        ("pending", "done", "received"),
        ("archived", "done", "done"),
        ("done+archived", "archived", "archived"),
        ("done+archived", "done", "done"),
        ("revoked", "done", "done"),
        ("revoked", "archived", "archived"),
    ]:
        for a, b in ((first, other), (other, first)):
            for row, state in ((a, left), (b, right)):
                row.archived_at = row.created_at if "archived" in state else None
                row.done_at = row.created_at if "done" in state else None
                row.revoked_at = row.created_at if state == "revoked" else None
            db.commit()
            for queue in ("received", "done", "archived"):
                _listing(api, {"directed"} if queue == expected else set(), queue)
            assert matching_rules() == rules_by_queue[expected], (left, right, a.id)

    for row in (first, other):
        row.revoked_at = row.archived_at = row.done_at = None
    first.done_at = first.created_at
    db.commit()
    change("archive")
    _listing(api, set(), "received")
    _listing(api, {"directed"}, "archived")
    assert matching_rules() == {"archived"}
    change("restore")
    assert api.client.delete(f"{API}/books/{book.id}/inbox/done").status_code == 200
    change("read")
    assert book_send_service.unread_received_count(db, actor) == 0
    change("unread")
    assert book_send_service.unread_received_count(db, actor) == 2
    book_post_legacy.open_source(db, actor, book.id)
    ld_tasks.opened_record(db, actor, book.id)
    db.commit()
    receipts = db.scalars(select(BookRecipient).where(BookRecipient.user_id == actor.id)).all()
    first_reads = [row.read_at for row in receipts]
    assert len(first_reads) == 2 and all(first_reads)
    book_post_legacy.open_source(db, actor, book.id)
    db.commit()
    assert [row.read_at for row in receipts] == first_reads
    for row in receipts:
        delivery = db.scalars(select(PostDelivery).where(PostDelivery.legacy_id == row.id)).one()
        assert delivery.read_at is None
        assert list(
            db.scalars(select(PostView.book_id).where(PostView.delivery_id == delivery.id))
        ) == [book.id, book.id]
    change("complete")
    _listing(api, set(), "received")
    _listing(api, {"directed"}, "done")
    assert matching_rules() == {"completed"}
    api.as_user("C")
    _listing(api, {"directed"}, "received")
