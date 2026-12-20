import pytest
from sqlalchemy import select, text

from app.api.errors import ConflictError
from app.db.ld_flow import LedgerFlow
from app.db.models import BookPost, BookRecipient, BookVersion, Employee, PostDelivery
from app.schemas.book_post import PostDraft, PostPermit, PostSend
from app.schemas.ld_flow import PostFlowAction
from app.schemas.ld_tasks import BulkAction, LedgerBulkRequest
from app.services import book_post_service, book_send_service, ld_flow, ld_tasks, ld_tasks_bulk
from tests.test_book_confidentiality import API, ApiHarness, _listing, _send
from tests.test_book_confidentiality import confidentiality_api as confidentiality_api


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
    with pytest.raises(ConflictError) as error:
        ld_flow.perform(
            db, reviewer, post.id, PostFlowAction(action="approve", revision=post.revision)
        )
    assert error.value.code == "POST_LINK_CHANGED"
    db.rollback()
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
    book_post_service.save(db, sender, draft, post.id)
    db.commit()
    assert not flow.permits
    with pytest.raises(ConflictError):
        book_post_service.send(db, sender, post, PostSend(revision=post.revision, permits=[permit]))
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


def test_bulk_record_actions_cover_all_active_receipts(confidentiality_api: ApiHarness):
    api = confidentiality_api
    db = api.db
    _send(api, "directed", ["B", "C"])
    actor, book = api.users["B"], api.records["directed"]
    db.execute(text("DROP INDEX uq_book_recipients_active"))
    db.add(
        BookRecipient(
            book_id=book.id, user_id=actor.id, sent_by_user_id=api.users["A"].id, purpose="action"
        )
    )
    db.commit()
    api.as_user("B")

    def change(action: BulkAction):
        result = ld_tasks_bulk.bulk(
            db, actor, LedgerBulkRequest(kind="record", ids=[book.id], action=action)
        )
        db.commit()
        assert result.changed == [book.id]

    change("archive")
    _listing(api, set(), "received")
    _listing(api, {"directed"}, "archived")
    change("restore")
    change("read")
    assert book_send_service.unread_received_count(db, actor) == 0
    change("unread")
    assert book_send_service.unread_received_count(db, actor) == 2
    ld_tasks.opened_record(db, actor, book.id)
    db.commit()
    change("complete")
    _listing(api, set(), "received")
    _listing(api, {"directed"}, "done")
    api.as_user("C")
    _listing(api, {"directed"}, "received")
