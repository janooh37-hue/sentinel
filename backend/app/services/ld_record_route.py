"""Route covered Record forwards without granting the destination early access."""

from html import escape

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.errors import ConflictError
from app.core.clock import utcnow
from app.db.ld_flow import LedgerFlow
from app.db.ld_record_route import RecordRoute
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
from app.schemas.book import SendPurpose
from app.schemas.book_post import PostDraft, PostPermit, PostSend
from app.services import (
    book_post_access,
    book_post_service,
    book_service,
    ld_folders,
    ld_org,
    perm_service,
)
from app.services.book_post_common import people


def submit(
    db: Session,
    sender: User,
    book: Book,
    recipients: list[int],
    purpose: SendPurpose,
    note: str | None,
    *,
    include_references: bool,
    review_permits: list[PostPermit] | None,
) -> str:
    origins = ld_org.memberships(db, sender)
    if not origins:
        raise ConflictError(
            "LEDGER_NO_DEPARTMENT", "An originating department is required for review."
        )
    ids = [book.id]
    if include_references:
        ids.extend(
            db.scalars(
                select(BookLink.target_book_id)
                .where(
                    BookLink.book_id == book.id,
                    BookLink.attached.is_(True),
                    BookLink.target_book_id.in_(book_post_access.visible_book_ids(db, sender)),
                )
                .order_by(BookLink.id)
                .distinct()
            )
        )
    if len(ids) > 20:
        raise ConflictError("LEDGER_LINK_LIMIT", "Choose at most 20 linked Records for review.")
    parent = db.scalar(
        select(PostDelivery.post_id)
        .join(BookRecipient, BookRecipient.id == PostDelivery.legacy_id)
        .where(
            BookRecipient.user_id == sender.id,
            BookRecipient.book_id == book.id,
            BookRecipient.revoked_at.is_(None),
            PostDelivery.revoked_at.is_(None),
        )
        .order_by(PostDelivery.id.desc())
        .limit(1)
    )
    draft = PostDraft(
        subject=(book.subject or "").strip() or book.ref_number,
        body_html=escape(note or "").replace("\n", "<br>"),
        recipient_ids=recipients,
        book_ids=ids,
        kind="forward" if parent else "new",
        parent_id=parent,
        revision=0,
        department=origins[0],
        level="secret"
        if book.confidentiality == "secret"
        else "directed"
        if book.confidentiality == "directed"
        else "general",
    )
    post = book_post_service.save(db, sender, draft)
    version_id = db.scalars(
        select(PostBook.version_id).where(PostBook.post_id == post.id, PostBook.book_id == book.id)
    ).one()
    db.add(
        RecordRoute(
            post_id=post.id,
            book_id=book.id,
            version_id=version_id,
            purpose=purpose,
            recipient_ids=recipients,
        )
    )
    db.flush()
    # A Record send authorizes its destinations, never a reviewer. Offer only
    # explicit version-bound permits and recheck against the route at submit.
    reviewers = {uid for uid in ld_org.route(db, sender, origins[0], recipients) if uid is not None}
    warnings = book_post_access.warnings(db, sender, post, sorted(reviewers))
    if warnings and review_permits is None:
        names = people(db, reviewers)
        refs = dict(
            db.execute(select(Book.id, Book.ref_number).where(Book.id.in_(ids))).tuples().all()
        )
        details = [
            {**w.model_dump(), "person": names[w.user_id].model_dump(), "ref": refs[w.book_id]}
            for w in warnings
        ]
        db.rollback()
        raise ConflictError("LEDGER_REVIEW_ACCESS", "Review document access.", warnings=details)
    available = {(w.user_id, w.book_id, w.version_id) for w in warnings if w.eligible}
    if any((p.user_id, p.book_id, p.version_id) not in available for p in review_permits or []):
        raise ConflictError("LEDGER_ROUTE_CHANGED", "The reviewer or Record changed.")
    book_post_service.send(
        db, sender, post, PostSend(revision=post.revision, permits=review_permits or [])
    )
    from app.services import ld_flow

    flow = ld_flow.get_flow(db, post.id)
    if flow is None or flow.state != "review" or not flow.ref:
        # Do not silently switch to direct delivery if a policy changed during submission.
        raise ConflictError(
            "LEDGER_ROUTE_CHANGED", "Review route changed. Select recipients again."
        )
    return flow.ref


def released(db: Session, post: BookPost) -> None:
    """Called in the final approval transaction. A changed link is not a grant."""
    route = db.get(RecordRoute, post.id)
    if route is None:
        return
    link = db.scalar(
        select(PostBook).where(PostBook.post_id == post.id, PostBook.book_id == route.book_id)
    )
    if link is None:
        return
    book = book_service.get_book(db, route.book_id)
    current = db.scalar(
        select(BookVersion.id)
        .where(BookVersion.book_id == book.id)
        .order_by(BookVersion.version_no.desc())
        .limit(1)
    )
    if (
        (current or 0) != route.version_id
        or link.version_id != route.version_id
        or book.voided_at is not None
    ):
        raise ConflictError(
            "POST_LINK_CHANGED", "The Record changed during review. Review it again."
        )
    sender = db.get(User, post.sender_id)
    if sender is None or not ld_org.eligible(db, sender):
        raise ConflictError("POST_RECIPIENT", "The Record sender is no longer eligible.")
    book_service.require_full_book_access(db, sender, book)
    # Only the sender's explicit Record grants that survived review remain valid.
    named = set(route.recipient_ids).intersection(
        db.scalars(select(LedgerFlow.named_ids).where(LedgerFlow.post_id == post.id)).one()
    )
    active = set(
        db.scalars(
            select(BookRecipient.user_id).where(
                BookRecipient.book_id == book.id, BookRecipient.revoked_at.is_(None)
            )
        )
    )
    pairs: list[tuple[PostDelivery, BookRecipient]] = []
    for delivery, target in db.execute(
        select(PostDelivery, User)
        .join(User, User.id == PostDelivery.user_id)
        .where(
            PostDelivery.post_id == post.id,
            PostDelivery.revoked_at.is_(None),
        )
    ):
        # Addressing a whole department on review must not confer new Record rights.
        if target.id in active or target.id not in named:
            continue
        if not ld_org.eligible(db, target) or (
            book.confidentiality == "secret"
            and not perm_service.has_capability(db, target, "books.secret")
        ):
            raise ConflictError("RECIPIENT_NOT_CLEARED", "Recheck Record recipient clearance.")
        book_service.assert_record_type_visible(db, target, book)
        row = BookRecipient(
            book_id=book.id,
            user_id=target.id,
            sent_by_user_id=post.sender_id,
            purpose=route.purpose,
            note=post.body_text[:500] or None,
            created_at=utcnow(),
        )
        db.add(row)
        pairs.append((delivery, row))
    db.flush()
    for delivery, row in pairs:
        delivery.legacy_id = row.id
    db.flush()
    ld_folders.apply_record(db, book)


def reviewed_ids(db: Session, recipients: list[BookRecipient]) -> set[int]:
    if not recipients:
        return set()
    return {
        i
        for i in db.scalars(
            select(PostDelivery.legacy_id)
            .join(
                RecordRoute,
                PostDelivery.post_id == RecordRoute.post_id,
            )
            .where(PostDelivery.legacy_id.in_([r.id for r in recipients]))
        )
        if i is not None
    }


def require_recall_path(db: Session, recipient: BookRecipient) -> None:
    if reviewed_ids(db, [recipient]):
        raise ConflictError(
            "LEDGER_RECALL_IN_REVIEW",
            "Recall this delivery from the correspondence routing history.",
        )
