from __future__ import annotations

from datetime import UTC
from typing import Literal

import pytest
from sqlalchemy.orm import Session

from app.api.errors import NotFoundError
from app.db.models import Book, BookCategory, BookPost, BookRecipient, PostDelivery, User
from app.services import book_post_activity as activity
from app.services import book_post_common
from tests.conftest import make_user


def _send(
    db: Session,
    sender: User,
    *recipients: User,
    kind: Literal["new", "forward", "reply"] = "new",
    parent: BookPost | None = None,
    text: str = "",
    legacy: BookRecipient | None = None,
) -> BookPost:
    post = BookPost(
        sender_id=sender.id,
        parent_id=parent.id if parent else None,
        kind=kind,
        subject="Correspondence",
        body_html=f"<p>{text}</p>",
        body_text=text,
        source_book_id=legacy.book_id if legacy else None,
    )
    db.add(post)
    db.flush()
    book_post_common.stamp(post)
    db.add_all(
        PostDelivery(
            post_id=post.id,
            user_id=person.id,
            legacy_id=legacy.id if legacy and legacy.user_id == person.id else None,
        )
        for person in recipients
    )
    activity.sent(db, sender, post)
    db.commit()
    return post


def _legacy_delivery(db: Session, sender: User, recipient: User) -> BookRecipient:
    db.add(BookCategory(id="ACT", prefix="ACT", name_en="Activity", name_ar="النشاط"))
    db.flush()
    book = Book(category_id="ACT", ref_number="ACT-1")
    db.add(book)
    db.flush()
    row = BookRecipient(
        book_id=book.id, user_id=recipient.id, sent_by_user_id=sender.id, purpose="info"
    )
    db.add(row)
    db.flush()
    return row


def test_open_keeps_every_view_and_notifies_once_even_after_done(db_session: Session) -> None:
    db = db_session
    sender = make_user(db, email="sender@test.ae")
    recipient = make_user(db, email="recipient@test.ae")
    legacy = _legacy_delivery(db, sender, recipient)
    post = _send(db, sender, recipient, legacy=legacy)

    activity.done(db, recipient, post, True)
    activity.done(db, recipient, post, True)
    db.commit()
    db.refresh(legacy)
    before = activity.tracking(db, sender, post)[0]
    assert before.done_at is not None
    assert before.read_at is None and not before.views
    assert legacy.read_at is None
    assert legacy.done_at is not None and legacy.done_at.replace(tzinfo=UTC) == before.done_at

    activity.opened(db, sender, post)
    activity.opened(db, recipient, post)
    activity.opened(db, recipient, post)
    activity.done(db, recipient, post, False)
    db.commit()
    db.refresh(legacy)
    after = activity.tracking(db, sender, post)[0]
    assert after.done_at is None and legacy.done_at is None
    assert len(after.views) == 2 and after.read_at == after.views[0].viewed_at
    assert not any(view.document for view in after.views)
    assert legacy.read_at is not None and legacy.read_at.replace(tzinfo=UTC) == after.read_at
    assert after.can_recall

    sender_notices = activity.notices(db, sender)
    assert sorted(notice.kind for notice in sender_notices.items) == ["done", "opened"]
    assert {notice.url for notice in sender_notices.items} == {
        f"/ledger?tab=books&box=inbox&post={post.id}"
    }
    assert activity.notices(db, recipient).total == 0  # Only the legacy inbox badge.
    _send(db, sender, recipient)
    recipient_notices = activity.notices(db, recipient)
    assert [notice.kind for notice in recipient_notices.items] == ["new"]
    activity.seen(db, sender, [recipient_notices.items[0].id])
    activity.seen(db, sender, [sender_notices.items[0].id])
    db.commit()
    assert activity.notices(db, recipient).total == 1
    cutoff = recipient_notices.items[0].id
    for _ in range(6):
        _send(db, sender, recipient)
    arrivals = activity.notices(db, recipient, after_id=cutoff)
    assert arrivals.has_earlier and arrivals.total == 6
    assert len(arrivals.items) == 5 and all(item.id > cutoff for item in arrivals.items)
    activity.seen(db, recipient, [cutoff])
    db.commit()
    remaining = activity.notices(db, recipient, after_id=cutoff)
    assert not remaining.has_earlier and remaining.total == 6
    assert activity.notices(db, sender).items == sender_notices.items[1:]
    activity.seen(db, sender, [])
    db.commit()
    assert activity.notices(db, sender).total == 0


def test_recall_follows_forward_branches_not_people_or_private_replies(db_session: Session) -> None:
    db = db_session
    sender, first, sibling, shared, downstream = (
        make_user(db, email=f"staff{i}@test.ae") for i in range(5)
    )
    legacy = _legacy_delivery(db, sender, first)
    root = _send(db, sender, first, sibling, legacy=legacy)
    forward = _send(db, first, shared, kind="forward", parent=root, text="First note")
    independent = _send(db, sibling, shared, kind="forward", parent=root, text="Sibling note")
    same_author = _send(db, first, downstream, kind="forward", parent=forward)
    nested = _send(db, shared, downstream, kind="forward", parent=forward)
    reply = _send(db, shared, first, kind="reply", parent=forward, text="Private reply body")
    activity.opened(db, shared, forward)
    db.commit()

    traffic = activity.tracking(db, sender, root)
    assert {line.post_id for line in traffic} == {
        root.id,
        forward.id,
        independent.id,
        same_author.id,
        nested.id,
        reply.id,
    }
    assert next(line for line in traffic if line.post_id == reply.id).note is None
    first_rows = activity.tracking(db, first, root)
    assert {(line.post_id, line.recipient.id) for line in first_rows} == {
        (root.id, first.id),
        (forward.id, shared.id),
        (same_author.id, downstream.id),
        (nested.id, downstream.id),
        (reply.id, first.id),
    }
    own_forward = next(line for line in first_rows if line.post_id == forward.id)
    assert own_forward.can_recall and own_forward.note == "First note"
    assert activity.tracking(db, downstream, root) == []
    with pytest.raises(NotFoundError):
        activity.recall(db, first, root, [])

    activity.recall(db, sender, root, [first.id])
    db.rollback()
    assert not any(line.revoked_at for line in activity.tracking(db, sender, root))
    assert legacy.revoked_at is None

    activity.recall(db, sender, root, [first.id])
    db.commit()
    traffic = activity.tracking(db, sender, root)
    assert {(line.post_id, line.recipient.id) for line in traffic if line.revoked_at} == {
        (root.id, first.id),
        (forward.id, shared.id),
        (same_author.id, downstream.id),
        (nested.id, downstream.id),
    }
    assert next(line for line in traffic if line.post_id == forward.id).read_at is not None
    assert legacy.revoked_at is not None and legacy.revoked_by_user_id == sender.id
    assert not activity.tracking(db, first, root)
    assert {notice.url for notice in activity.notices(db, shared).items} == {
        f"/ledger?tab=books&box=inbox&post={independent.id}",
    }
    sender_notices = activity.notices(db, sender).items
    assert any(notice.kind == "reply" for notice in sender_notices)
    assert {notice.url for notice in sender_notices} == {
        f"/ledger?tab=books&box=inbox&post={root.id}"
    }

    activity.recall(db, sender, root, [])
    db.commit()
    assert not activity.notices(db, shared).items
    assert any(
        notice.kind == "reply" and notice.url == f"/ledger?tab=books&box=inbox&post={reply.id}"
        for notice in activity.notices(db, first).items
    )
