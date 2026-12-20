"""Bridge direct record sends to Books Ledger correspondence without granting reference access."""

from __future__ import annotations

from collections.abc import Sequence
from datetime import datetime
from html import escape

from sqlalchemy import ColumnElement, and_, or_, select
from sqlalchemy.orm import Session

from app.db.models import (
    Book,
    BookLink,
    BookPost,
    BookRecipient,
    BookVersion,
    PostBook,
    PostDelivery,
    User,
)
from app.services import book_post_activity, book_post_common, book_service


def _attach_books(
    db: Session, user: User, post: BookPost, book: Book, *, include_references: bool
) -> None:
    version_id = (
        select(BookVersion.id)
        .where(BookVersion.book_id == Book.id)
        .order_by(BookVersion.version_no.desc())
        .limit(1)
        .scalar_subquery()
    )
    selected: ColumnElement[bool] = Book.id == book.id
    if include_references:
        attached = select(BookLink.target_book_id).where(
            BookLink.book_id == book.id, BookLink.attached.is_(True)
        )
        selected = or_(
            selected,
            and_(
                Book.id.in_(attached),
                Book.deleted_at.is_(None),
                book_service.full_read_access_clause(db, user),
            ),
        )
    snapshots = db.execute(
        select(Book.id, version_id)
        .where(selected)
        .order_by(Book.id != book.id, Book.created_at, Book.id)
    )
    db.add_all(
        PostBook(post_id=post.id, book_id=book_id, version_id=snapshot_id or 0)
        for book_id, snapshot_id in snapshots
    )


def received_parent(db: Session, user: User, book: Book) -> int | None:
    """Both direct and reviewed grants depend on the active Record receipt."""
    return db.scalar(
        select(PostDelivery.post_id)
        .join(BookRecipient, BookRecipient.id == PostDelivery.legacy_id)
        .where(
            BookRecipient.book_id == book.id,
            BookRecipient.user_id == user.id,
            BookRecipient.revoked_at.is_(None),
            PostDelivery.revoked_at.is_(None),
        )
        .order_by(BookRecipient.created_at.desc(), BookRecipient.id.desc())
        .limit(1)
    )


def mirror_send(
    db: Session,
    user: User,
    book: Book,
    recipients: Sequence[BookRecipient],
    *,
    include_references: bool,
) -> None:
    """Stage one sent post for a nonempty batch of newly added legacy recipients."""
    parent_id = received_parent(db, user, book)
    body_text = recipients[0].note or ""
    body_html = escape(body_text).replace("\n", "<br>")
    post = BookPost(
        sender_id=user.id,
        source_book_id=book.id,
        subject=book.subject or book.ref_number,
        body_text=body_text,
        body_html=f"<p>{body_html}</p>" if body_html else "",
        kind="forward" if parent_id is not None else "new",
        parent_id=parent_id,
        updated_at=recipients[0].created_at,
    )
    db.add(post)
    db.flush()
    from app.services import ld_flow

    ld_flow.attach_reference(db, post)
    db.add_all(
        PostDelivery(post_id=post.id, user_id=row.user_id, legacy_id=row.id) for row in recipients
    )
    _attach_books(db, user, post, book, include_references=include_references)
    book_post_activity.sent(db, user, post)


def _active_mirror(db: Session, recipient_id: int) -> tuple[BookPost, PostDelivery] | None:
    match = db.execute(
        select(BookPost, PostDelivery)
        .join_from(BookPost, PostDelivery, BookPost.id == PostDelivery.post_id)
        .where(PostDelivery.legacy_id == recipient_id, PostDelivery.revoked_at.is_(None))
    ).one_or_none()
    if match is None:
        return None
    post, delivery = match
    return post, delivery


def mirror_done(db: Session, user: User, recipient: BookRecipient, value: bool) -> datetime | None:
    match = _active_mirror(db, recipient.id)
    if match is None:
        return None
    post, delivery = match
    from app.services import ld_flow_policy as policy

    if policy.get_flow(db, post.id) is not None:
        return None  # Official Records completion is independent of routed work.
    book_post_activity.done(db, user, post, value)
    return delivery.done_at


def mirror_recall(db: Session, actor: User, recipient: BookRecipient) -> datetime | None:
    match = _active_mirror(db, recipient.id)
    if match is None:
        return None
    post, delivery = match
    # The legacy route has authorized the actor, who can also be a manager or admin.
    sender = (
        actor
        if actor.id == post.sender_id
        else db.scalars(select(User).where(User.id == post.sender_id)).one()
    )
    book_post_activity.recall(db, sender, post, [recipient.user_id])
    return delivery.revoked_at


def open_source(db: Session, user: User, book_id: int) -> None:
    """Stage an intentional dossier open after the caller has authorized the record."""
    from app.services import ld_flow_policy as policy

    matches = db.execute(
        select(BookRecipient, BookPost)
        .select_from(BookRecipient)
        .outerjoin(
            PostDelivery,
            and_(PostDelivery.legacy_id == BookRecipient.id, PostDelivery.revoked_at.is_(None)),
        )
        .outerjoin(BookPost, BookPost.id == PostDelivery.post_id)
        .where(
            BookRecipient.book_id == book_id,
            BookRecipient.user_id == user.id,
            BookRecipient.revoked_at.is_(None),
        )
    )
    for recipient, post in matches:
        if post is not None and policy.can_view(db, user, post):
            book_post_activity.opened(db, user, post, book_id=book_id, document_only=True)
        if recipient.read_at is None:
            recipient.read_at = book_post_common.now()
