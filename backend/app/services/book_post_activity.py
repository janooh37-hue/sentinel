"""Delivery history, recall and in-app notices for internal correspondence."""

from __future__ import annotations

from collections import defaultdict

from sqlalchemy import ColumnElement, and_, case, exists, func, literal, or_, select, update
from sqlalchemy.orm import Session

from app.api.errors import NotFoundError
from app.db.ld_flow import LedgerFlow, LedgerPostReference
from app.db.ld_tasks import LedgerTaskRecipient
from app.db.models import Book, BookPost, BookRecipient, PostDelivery, PostNotice, PostView, User
from app.schemas.book_post import (
    PostNoticeKind,
    PostNoticeRead,
    PostNotices,
    PostOpening,
    PostTrack,
)
from app.services import ld_flow_policy as policy
from app.services.book_post_access import visible_book_ids
from app.services.book_post_common import now, people

NoticeKind = PostNoticeKind
NOTICE_PREVIEW_LIMIT = 5


def _active_delivery(post_id: int, user_id: int) -> ColumnElement[bool]:
    return and_(
        PostDelivery.post_id == post_id,
        PostDelivery.user_id == user_id,
        PostDelivery.revoked_at.is_(None),
    )


def tracking(db: Session, user: User, post: BookPost) -> list[PostTrack]:
    """A sender sees the full tree; a recipient sees only their own branch."""
    from app.services import ld_tasks

    flow = policy.get_flow(db, post.id)
    recall_owner = flow is not None and policy.recall_holder(db, post, flow) == user.id
    owner = user.id == post.sender_id or recall_owner
    active = _active_delivery(post.id, user.id)
    if post.ref is None or (
        not owner
        and (
            db.scalar(select(PostDelivery.id).where(active)) is None
            or (flow is not None and not policy.can_view(db, user, post))
        )
    ):
        return []

    tree = select(BookPost.id).where(BookPost.id == post.id).cte("tracking_posts", recursive=True)
    children = (
        select(BookPost.id)
        .join(tree, BookPost.parent_id == tree.c.id)
        .where(BookPost.ref.is_not(None))
    )
    if not owner:
        children = children.where(or_(tree.c.id != post.id, BookPost.sender_id == user.id))
    tree = tree.union_all(children)
    scope: ColumnElement[bool] = PostDelivery.post_id.in_(select(tree.c.id))
    if not owner:
        scope = and_(scope, or_(PostDelivery.post_id != post.id, PostDelivery.user_id == user.id))
    new_flow = exists(select(1).where(LedgerFlow.post_id == BookPost.id).correlate(BookPost))
    scope = and_(scope, or_(~new_flow, policy.visibility_clause(db, user)))

    rows = db.execute(
        select(
            BookPost.id.label("post_id"),
            func.coalesce(LedgerPostReference.ref, BookPost.ref).label("ref"),
            BookPost.sender_id,
            BookPost.parent_id,
            BookPost.kind,
            BookPost.updated_at.label("sent_at"),
            case((BookPost.kind == "forward", BookPost.body_text)).label("note"),
            PostDelivery.id.label("delivery_id"),
            PostDelivery.user_id,
            PostDelivery.read_at,
            func.coalesce(
                PostDelivery.done_at, case((ld_tasks.receipt_done(), BookRecipient.done_at))
            ).label("done_at"),
            PostDelivery.revoked_at,
        )
        .join(PostDelivery, PostDelivery.post_id == BookPost.id)
        .outerjoin(BookRecipient, BookRecipient.id == PostDelivery.legacy_id)
        .outerjoin(LedgerPostReference, LedgerPostReference.post_id == BookPost.id)
        .where(scope)
        .order_by(BookPost.updated_at, BookPost.id, PostDelivery.id)
    ).all()
    if not rows:
        return []

    # A downstream document may belong to a private reply. Only name books
    # attached to this envelope and readable independently by the observer.
    views: defaultdict[int, list[PostOpening]] = defaultdict(list)
    for delivery_id, at, book_id, ref in db.execute(
        select(PostView.delivery_id, PostView.viewed_at, PostView.book_id, Book.ref_number)
        .join_from(PostView, PostDelivery, PostDelivery.id == PostView.delivery_id)
        .outerjoin(
            Book,
            and_(
                Book.id == PostView.book_id,
                PostDelivery.post_id == post.id,
                Book.id.in_(visible_book_ids(db, user)),
            ),
        )
        .join(BookPost, BookPost.id == PostDelivery.post_id)
        .where(scope)
        .order_by(PostView.viewed_at, PostView.id)
    ):
        views[delivery_id].append(
            PostOpening(viewed_at=at, document=book_id is not None, book_ref=ref)
        )

    names = people(db, {uid for row in rows for uid in (row.sender_id, row.user_id)})
    recall_ids: dict[int, int | None] = {}
    tracked = {row.post_id for row in rows}
    for item in db.scalars(select(LedgerFlow).where(LedgerFlow.post_id.in_(tracked))):
        target = db.get(BookPost, item.post_id)
        if target is not None:
            recall_ids[item.post_id] = policy.recall_holder(db, target, item)

    return [
        PostTrack(
            post_id=row.post_id,
            ref=row.ref,
            sender=names[row.sender_id],
            recipient=names[row.user_id],
            parent_id=row.parent_id if row.post_id != post.id else None,
            kind=row.kind,
            sent_at=row.sent_at,
            read_at=row.read_at,
            done_at=row.done_at,
            revoked_at=row.revoked_at,
            views=views[row.delivery_id],
            note=row.note or None,
            can_recall=recall_ids.get(row.post_id, row.sender_id) == user.id
            and row.revoked_at is None,
        )
        for row in rows
    ]


def _notify(
    db: Session, actor_id: int, post: BookPost, kind: NoticeKind, targets: dict[int, int]
) -> None:
    if post.parent_id is not None:
        # Nearest authored ancestor gives non-participants a link they can open,
        # not a link to someone else's forward or private reply.
        path = (
            select(BookPost.id, BookPost.sender_id, BookPost.parent_id, literal(0).label("depth"))
            .where(BookPost.id == post.parent_id)
            .cte("notice_ancestors", recursive=True)
        )
        path = path.union_all(
            select(BookPost.id, BookPost.sender_id, BookPost.parent_id, path.c.depth + 1)
            .select_from(BookPost)
            .join(path, BookPost.id == path.c.parent_id)
        )
        for post_id, sender_id in db.execute(
            select(BookPost.id, BookPost.sender_id)
            .join(path, BookPost.id == path.c.id)
            .order_by(path.c.depth)
        ):
            if sender_id != actor_id:
                targets.setdefault(sender_id, post_id)
    for user_id, post_id in targets.items():
        if user_id != actor_id:
            db.add(PostNotice(user_id=user_id, post_id=post_id, kind=kind))


def sent(db: Session, user: User, post: BookPost, *, omit_ids: set[int] | None = None) -> None:
    """Queue notices in the same transaction as the send."""
    db.flush()
    targets = {
        user_id: post.id
        for user_id in db.scalars(
            select(PostDelivery.user_id).where(
                # Official direct sends already contribute to the Records inbox badge.
                PostDelivery.legacy_id.is_(None),
                PostDelivery.post_id == post.id,
                PostDelivery.revoked_at.is_(None),
            )
        )
    }
    kind: NoticeKind = (
        "new" if post.kind == "new" else "forward" if post.kind == "forward" else "reply"
    )
    flow = policy.get_flow(db, post.id)
    if flow is None:
        _notify(db, user.id, post, kind, targets)
    else:
        omitted = (omit_ids or set()) | {user.id, post.sender_id}
        for uid in targets.keys() - omitted:
            db.add(PostNotice(user_id=uid, post_id=post.id, kind=kind))


def settle_receipt(db: Session, delivery_id: int) -> None:
    """Complete a Record receipt whose own correspondence was completed earlier."""
    match = db.execute(
        select(BookRecipient, PostDelivery.done_at)
        .join(PostDelivery, PostDelivery.legacy_id == BookRecipient.id)
        .where(
            PostDelivery.id == delivery_id,
            PostDelivery.done_at.is_not(None),
            BookRecipient.done_at.is_(None),
            BookRecipient.revoked_at.is_(None),
            ~exists(select(1).where(LedgerTaskRecipient.delivery_id == delivery_id)),
        )
    ).one_or_none()
    if match is not None:
        receipt, done_at = match
        receipt.done_at = done_at
        receipt.read_at = receipt.read_at or done_at


def opened(
    db: Session,
    user: User,
    post: BookPost,
    *,
    book_id: int | None = None,
    document_only: bool = False,
) -> None:
    """Record an intentional recipient view, without making previews message opens."""
    if post.ref is None:
        return
    from app.services import ld_tasks

    flow = policy.get_flow(db, post.id)
    if flow is not None and not ld_tasks.delivery_visible(db, user, post):
        return
    if post.sender_id == user.id and (
        flow is None or not ld_tasks.has_department_delivery(db, user, post)
    ):
        return
    active = _active_delivery(post.id, user.id)
    viewed_at = now()
    if document_only:
        delivery_id = db.scalar(select(PostDelivery.id).where(active))
        if delivery_id is not None:
            db.add(PostView(delivery_id=delivery_id, viewed_at=viewed_at, book_id=book_id))
            settle_receipt(db, delivery_id)
        return
    # Claim the first open atomically; two tabs can poll the same unread delivery.
    first = db.execute(
        update(PostDelivery)
        .where(active, PostDelivery.read_at.is_(None))
        .values(read_at=viewed_at)
        .returning(PostDelivery.id, PostDelivery.legacy_id)
    ).one_or_none()
    delivery = (
        first
        if first is not None
        else db.execute(select(PostDelivery.id, PostDelivery.legacy_id).where(active)).one_or_none()
    )
    if delivery is None:
        return
    db.add(PostView(delivery_id=delivery.id, viewed_at=viewed_at, book_id=book_id))
    if delivery.legacy_id is not None:
        # Not only on the first open: reviewed sends opened before the Ledger
        # and Records shared one status still have an unread Record receipt.
        db.execute(
            update(BookRecipient)
            .where(
                BookRecipient.id == delivery.legacy_id,
                BookRecipient.revoked_at.is_(None),
                BookRecipient.read_at.is_(None),
            )
            .values(read_at=viewed_at)
        )
        settle_receipt(db, delivery.id)
    if first is not None:
        if flow is None:
            _notify(db, user.id, post, "opened", {post.sender_id: post.id})
        elif user.id != post.sender_id:
            db.add(PostNotice(user_id=post.sender_id, post_id=post.id, kind="opened"))
    db.flush()  # The response can render tracking before the caller commits.


def done(db: Session, user: User, post: BookPost, value: bool) -> None:
    """Toggle individual completion without manufacturing a view."""
    from app.services import ld_tasks

    flow = policy.get_flow(db, post.id)
    if flow is not None and (
        not ld_tasks.delivery_visible(db, user, post)
        or ld_tasks.has_department_delivery(db, user, post)
    ):
        raise NotFoundError("POST_NOT_FOUND", "Correspondence not found")
    active = _active_delivery(post.id, user.id)
    timestamp = now() if value else None
    changed = db.execute(
        update(PostDelivery)
        .where(
            active, PostDelivery.done_at.is_(None) if value else PostDelivery.done_at.is_not(None)
        )
        .values(done_at=timestamp)
        .returning(PostDelivery.id)
    ).one_or_none()
    delivery = db.execute(
        select(PostDelivery.legacy_id, PostDelivery.done_at).where(active)
    ).one_or_none()
    if delivery is None:
        raise NotFoundError("POST_NOT_FOUND", "Correspondence not found")
    if delivery.legacy_id is not None:
        # Also when the delivery already agreed: the Record may still differ.
        db.execute(
            update(BookRecipient)
            .where(BookRecipient.id == delivery.legacy_id, BookRecipient.revoked_at.is_(None))
            .values(done_at=delivery.done_at)
        )
    if changed is None:
        return
    if value and user.id != post.sender_id:
        if flow is None:
            _notify(db, user.id, post, "done", {post.sender_id: post.id})
        else:
            db.add(PostNotice(user_id=post.sender_id, post_id=post.id, kind="done"))


def recall(db: Session, user: User, post: BookPost, user_ids: list[int]) -> None:
    """Revoke the selected deliveries and the forwards that depend on them."""
    if post.ref is None or post.sender_id != user.id or policy.get_flow(db, post.id) is not None:
        raise NotFoundError("POST_NOT_FOUND", "Correspondence not found")
    revoke_deliveries(db, user, post, user_ids)


def revoke_deliveries(db: Session, user: User, post: BookPost, user_ids: list[int]) -> None:
    from app.services import ld_tasks
    from app.services.ld_flow_history import event

    revoked_at = now()
    roots = select(PostDelivery.post_id, PostDelivery.user_id).where(
        PostDelivery.post_id == post.id
    )
    if user_ids:
        roots = roots.where(PostDelivery.user_id.in_(user_ids))
    # Keep the CTE inside UPDATE's IN clause so sqlite3 begins a write transaction.
    branch = roots.cte("recall_deliveries", recursive=True, nesting=True)
    branch = branch.union_all(
        # A dependent forward now needs a whole-post recall (NULL recipient),
        # including further forwards made by its own author.
        select(BookPost.id, literal(None))
        .join(branch, BookPost.parent_id == branch.c.post_id)
        .where(
            BookPost.kind == "forward",
            BookPost.ref.is_not(None),
            ~exists(
                select(1)
                .where(
                    LedgerFlow.post_id == BookPost.id,
                    LedgerFlow.forward_depends_on_delivery.is_(False),
                )
                .correlate(BookPost)
            ),
            or_(branch.c.user_id.is_(None), BookPost.sender_id == branch.c.user_id),
        )
    )
    affected = select(PostDelivery.id).join(
        branch,
        and_(
            PostDelivery.post_id == branch.c.post_id,
            or_(branch.c.user_id.is_(None), PostDelivery.user_id == branch.c.user_id),
        ),
    )
    legacy_ids = [
        legacy_id
        for legacy_id in db.scalars(
            update(PostDelivery)
            .where(PostDelivery.revoked_at.is_(None), PostDelivery.id.in_(affected))
            .values(revoked_at=revoked_at)
            .returning(PostDelivery.legacy_id)
        )
        if legacy_id is not None
    ]
    if legacy_ids:
        db.execute(
            update(BookRecipient)
            .where(BookRecipient.id.in_(legacy_ids), BookRecipient.revoked_at.is_(None))
            .values(revoked_at=revoked_at, revoked_by_user_id=user.id)
        )
    dependent_ids: set[int] = set(
        db.scalars(select(branch.c.post_id).where(branch.c.post_id != post.id).distinct())
    )
    affected_roots: set[int] = set()
    for flow in (
        db.scalars(
            select(LedgerFlow).where(
                LedgerFlow.post_id.in_(dependent_ids),
                LedgerFlow.state.in_(("review", "released", "returned")),
                ~exists(
                    select(1).where(
                        PostDelivery.post_id == LedgerFlow.post_id,
                        PostDelivery.revoked_at.is_(None),
                    )
                ),
            )
        )
        if dependent_ids
        else ()
    ):
        child = db.get(BookPost, flow.post_id)
        if child is not None:
            flow.state, flow.reviewer_id, flow.steps = "recalled", None, []
            child.revision += 1
            child.updated_at = revoked_at
            event(db, child, None, "dependent_recall", revision=flow.content_revision)
            if flow.root_id is not None:
                affected_roots.add(flow.root_id)
    if affected_roots:
        db.flush()
        for root_id in affected_roots:
            ld_tasks.after_recall(db, root_id)


def _visible_unseen(db: Session, user: User) -> ColumnElement[bool]:
    return and_(
        PostNotice.user_id == user.id,
        PostNotice.seen_at.is_(None),
        exists(
            select(1)
            .where(
                BookPost.id == PostNotice.post_id,
                or_(
                    and_(PostNotice.kind != "vacancy", policy.visibility_clause(db, user)),
                    and_(PostNotice.kind == "vacancy", policy.exception_visible(db, user)),
                ),
            )
            .correlate(PostNotice)
        ),
    )


def unseen_notice_count(db: Session, user: User) -> int:
    # A quiet bell must not load reviewer history or rebuild the organization.
    if not db.scalar(
        select(exists().where(PostNotice.user_id == user.id, PostNotice.seen_at.is_(None)))
    ):
        return 0
    return (
        db.scalar(select(func.count()).select_from(PostNotice).where(_visible_unseen(db, user)))
        or 0
    )


def notices(db: Session, user: User, *, after_id: int | None = None) -> PostNotices:
    visible = _visible_unseen(db, user)
    # Clear is local to the bell, not an acknowledgement. Filter before limiting
    # so older acknowledgements and new arrivals cannot cancel each other out.
    arrivals = visible if after_id is None else and_(visible, PostNotice.id > after_id)
    rows = db.scalars(
        select(PostNotice)
        .where(arrivals)
        .order_by(PostNotice.id.desc())
        .limit(NOTICE_PREVIEW_LIMIT)
    )
    items = [
        PostNoticeRead(
            id=row.id,
            kind=row.kind,
            url="/ledger?tab=books&workspace=admin&panel=exceptions"
            if row.kind == "vacancy"
            else f"/ledger?tab=books&box=inbox&post={row.post_id}",
            created_at=row.created_at,
        )
        for row in rows
    ]
    total = len(items)
    if total == NOTICE_PREVIEW_LIMIT:
        total = db.execute(
            select(func.count()).select_from(PostNotice).where(arrivals)
        ).scalar_one()
    has_earlier = after_id is not None and bool(
        db.scalar(select(exists().where(visible, PostNotice.id <= after_id)))
    )
    return PostNotices(items=items, total=total, has_earlier=has_earlier)


def seen(db: Session, user: User, ids: list[int]) -> None:
    stmt = update(PostNotice).where(_visible_unseen(db, user))
    if ids:
        stmt = stmt.where(PostNotice.id.in_(ids))
    db.execute(stmt.values(seen_at=now()))
