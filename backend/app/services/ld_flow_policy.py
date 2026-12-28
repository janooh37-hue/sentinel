"""The same current authority for mailbox SQL, detail, and dependent reads."""

from collections.abc import Collection

from sqlalchemy import ColumnElement, and_, exists, false, or_, select, true
from sqlalchemy.orm import Session

from app.core.scoped_roles import is_scoped_role
from app.db.ld_flow import LedgerFlow, LedgerPostReference, PostLevel
from app.db.models import BookPost, PostDelivery, User
from app.services import perm_service


def get_flow(db: Session, post_id: int) -> LedgerFlow | None:
    return db.get(LedgerFlow, post_id)


def reference(db: Session, post: BookPost) -> str | None:
    ref = db.get(LedgerPostReference, post.id)
    return ref.ref if ref else post.ref


def can_use(db: Session, user: User) -> bool:
    return (
        user.status == "active"
        and not is_scoped_role(user)
        and perm_service.has_capability(db, user, "books.ledger")
    )


def routing_admin(db: Session, user: User) -> bool:
    return can_use(db, user) and perm_service.has_capability(db, user, "books.routing_admin")


def cleared(db: Session, user: User, level: PostLevel) -> bool:
    return level != "secret" or perm_service.has_capability(db, user, "books.secret")


def eligible_reviewers(db: Session, ids: Collection[int], level: PostLevel) -> set[int]:
    from app.services import ld_org

    if not ids:
        return set()
    return {
        user.id
        for user in db.scalars(select(User).where(User.id.in_(ids), User.status == "active"))
        if ld_org.eligible(db, user) and cleared(db, user, level)
    }


def origin_binding(db: Session, post: BookPost, flow: LedgerFlow, uid: int) -> tuple[bool, bool]:
    from app.services import ld_org

    org = ld_org.Organization.load(db)
    sender = db.get(User, post.sender_id)
    matches = (
        flow.department is not None
        and sender is not None
        and ld_org.department_reviewer(db, org, flow.department, sender) == uid
    )
    return matches, matches and flow.department in org.departments.get(uid, [])


def invalid_origin_ids(
    db: Session,
    *,
    recall: bool = False,
    uid: int | None = None,
    post_ids: Collection[int] | None = None,
) -> set[int]:
    """Resolve live origin binding once for only the affected review or recall rows."""
    from app.services import ld_org

    actor = LedgerFlow.recall_id if recall else LedgerFlow.reviewer_id
    required = LedgerFlow.recall_requires_origin if recall else LedgerFlow.review_requires_origin
    membership = (
        LedgerFlow.recall_needs_membership if recall else LedgerFlow.review_needs_membership
    )
    query = (
        select(LedgerFlow.post_id, LedgerFlow.department, actor, membership, User)
        .select_from(LedgerFlow)
        .join(BookPost, BookPost.id == LedgerFlow.post_id)
        .join(User, User.id == BookPost.sender_id)
        .where(required.is_(True), actor.is_not(None))
    )
    if not recall:
        query = query.where(LedgerFlow.state == "review")
    if uid is not None:
        query = query.where(actor == uid)
    if post_ids is not None:
        query = query.where(LedgerFlow.post_id.in_(post_ids))
    rows = db.execute(query).all()
    if not rows:
        return set()
    org = ld_org.Organization.load(db)
    bindings: dict[tuple[str, int], int | None] = {}
    invalid: set[int] = set()
    for post_id, department, reviewer, needs_membership, sender in rows:
        if (
            department is None
            or reviewer is None
            or (needs_membership and department not in org.departments.get(reviewer, []))
        ):
            invalid.add(post_id)
            continue
        key = (department, sender.id)
        if key not in bindings:
            bindings[key] = ld_org.department_reviewer(db, org, department, sender)
        if bindings[key] != reviewer:
            invalid.add(post_id)
    return invalid


def review_holder(db: Session, flow: LedgerFlow) -> int | None:
    if flow.state != "review" or flow.reviewer_id is None:
        return None
    if not eligible_reviewers(db, {flow.reviewer_id}, flow.level):
        return None
    if flow.review_requires_origin and invalid_origin_ids(db, post_ids={flow.post_id}):
        return None
    return flow.reviewer_id


def can_review(db: Session, user: User, post: BookPost) -> bool:
    flow = get_flow(db, post.id)
    if (
        flow is None
        or flow.state != "review"
        or user.id == post.sender_id
        or not can_use(db, user)
        or not cleared(db, user, flow.level)
    ):
        return False
    holder = review_holder(db, flow)
    return holder == user.id or (holder is None and routing_admin(db, user))


def recall_holder(db: Session, post: BookPost, flow: LedgerFlow) -> int | None:
    if (
        flow.state not in ("review", "returned", "released")
        or flow.recall_suspended
        or flow.recall_id is None
        or (flow.state == "review" and review_holder(db, flow) is None)
    ):
        return None
    if flow.recall_requires_origin and invalid_origin_ids(db, recall=True, post_ids={post.id}):
        return None
    actor = db.get(User, flow.recall_id)
    if actor is None or not can_use(db, actor) or not cleared(db, actor, flow.level):
        return None
    if actor.id != post.sender_id:
        from app.services import ld_org

        if not ld_org.eligible(db, actor) and not routing_admin(db, actor):
            return None
    return actor.id


def _flow_exists(*clauses: ColumnElement[bool]) -> ColumnElement[bool]:
    return exists(select(1).where(LedgerFlow.post_id == BookPost.id, *clauses).correlate(BookPost))


def source_visible(db: Session, user: User) -> ColumnElement[bool]:
    from app.services.book_post_access import visible_book_ids

    return or_(
        BookPost.source_book_id.is_(None), BookPost.source_book_id.in_(visible_book_ids(db, user))
    )


def active_received(db: Session, user: User) -> ColumnElement[bool]:
    from app.services import ld_tasks

    return BookPost.id.in_(ld_tasks.delivery_ids(db, user))


def origin_visible(db: Session, user: User, department: str | None = None) -> ColumnElement[bool]:
    from app.services.ld_tasks_visibility import cutoffs

    terms = []
    for name, cutoff in cutoffs(db, user, department).items():
        terms.append(
            and_(LedgerFlow.department == name, LedgerFlow.released_at >= cutoff)
            if cutoff is not None
            else LedgerFlow.department == name
        )
    if not terms:
        return false()
    return _flow_exists(
        LedgerFlow.state == "released",
        LedgerFlow.level == "general",
        or_(*terms),
        # Reply/forward branches of Previous correspondence are never published.
        ~exists(
            select(1)
            .where(
                LedgerPostReference.post_id == LedgerFlow.post_id,
                LedgerPostReference.previous.is_(True),
            )
            .correlate(LedgerFlow)
        ),
    )


def pending_vacancy(db: Session, invalid: set[int]) -> ColumnElement[bool]:
    candidate_ids = db.scalars(
        select(LedgerFlow.reviewer_id)
        .where(LedgerFlow.state == "review", LedgerFlow.reviewer_id.is_not(None))
        .distinct()
    )
    ordinary = eligible_reviewers(db, {uid for uid in candidate_ids if uid is not None}, "general")
    secret = eligible_reviewers(db, ordinary, "secret")
    return and_(
        LedgerFlow.state == "review",
        or_(
            LedgerFlow.reviewer_id.is_(None),
            LedgerFlow.post_id.in_(invalid),
            and_(LedgerFlow.level == "secret", LedgerFlow.reviewer_id.not_in(secret)),
            and_(LedgerFlow.level != "secret", LedgerFlow.reviewer_id.not_in(ordinary)),
        ),
    )


def exception_visible(db: Session, user: User) -> ColumnElement[bool]:
    if not routing_admin(db, user):
        return false()
    return _flow_exists(
        or_(
            pending_vacancy(db, invalid_origin_ids(db)),
            and_(LedgerFlow.state == "released", LedgerFlow.recall_suspended.is_(True)),
        )
    )


def review_visible(db: Session, user: User) -> ColumnElement[bool]:
    from app.services import ld_org

    admin = routing_admin(db, user)
    invalid = invalid_origin_ids(db, uid=None if admin else user.id)
    current = (
        and_(
            LedgerFlow.state == "review",
            LedgerFlow.reviewer_id == user.id,
            LedgerFlow.post_id.not_in(invalid),
        )
        if ld_org.eligible(db, user)
        else false()
    )
    if admin:
        current = or_(current, pending_vacancy(db, invalid))
    return and_(BookPost.sender_id != user.id, _flow_exists(current))


def clearance_clause(db: Session, user: User) -> ColumnElement[bool]:
    return true() if cleared(db, user, "secret") else ~_flow_exists(LedgerFlow.level == "secret")


def visibility_clause(db: Session, user: User) -> ColumnElement[bool]:
    from app.services import ld_org

    if not can_use(db, user):
        return false()
    recall = (
        _flow_exists(
            LedgerFlow.recall_id == user.id,
            LedgerFlow.recall_suspended.is_(False),
            LedgerFlow.post_id.not_in(invalid_origin_ids(db, recall=True, uid=user.id)),
            LedgerFlow.state.in_(("review", "released", "recalled")),
        )
        if ld_org.eligible(db, user) or routing_admin(db, user)
        else false()
    )
    return and_(
        source_visible(db, user),
        clearance_clause(db, user),
        or_(
            BookPost.sender_id == user.id,
            active_received(db, user),
            origin_visible(db, user),
            review_visible(db, user),
            recall,
        ),
    )


def can_view(db: Session, user: User, post: BookPost) -> bool:
    return (
        db.scalar(select(BookPost.id).where(BookPost.id == post.id, visibility_clause(db, user)))
        is not None
    )


def released(db: Session, post: BookPost) -> bool:
    flow = get_flow(db, post.id)
    if post.ref is None or (flow is not None and flow.state != "released"):
        return False
    return (
        db.scalar(
            select(PostDelivery.id)
            .where(PostDelivery.post_id == post.id, PostDelivery.revoked_at.is_(None))
            .limit(1)
        )
        is not None
    )


def can_see_versions(db: Session, user: User, post: BookPost) -> bool:
    from app.services import ld_org

    flow = get_flow(db, post.id)
    return (
        flow is not None
        and (
            user.id == post.sender_id
            or can_review(db, user, post)
            or (
                flow.recall_id == user.id
                and not flow.recall_suspended
                and ld_org.eligible(db, user)
                and not (
                    flow.recall_requires_origin
                    and invalid_origin_ids(db, recall=True, post_ids={post.id})
                )
            )
        )
        and can_view(db, user, post)
    )
