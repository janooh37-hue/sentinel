"""Transactional Department correspondence: review precedes any final delivery."""

from collections import Counter, defaultdict

from sqlalchemy import and_, exists, func, or_, select
from sqlalchemy.orm import Session

from app.api.errors import ConflictError, NotFoundError, ValidationFailedError
from app.db.ld_flow import (
    LedgerFlow,
    LedgerFlowNote,
    LedgerPostReference,
    LedgerRestrictedAttempt,
    RestrictedOutcome,
)
from app.db.ld_record_route import RecordRoute
from app.db.models import Book, BookPost, PostDelivery, PostNotice, User
from app.schemas.book_post import PostDraft, PostNoticeKind, PostSend, PostWarning
from app.schemas.ld_flow import PostFlowAction, PostRoutePreview, PostRouteRequest
from app.services import book_post_access as access
from app.services import ld_flow_audience as audience
from app.services import ld_flow_history as history
from app.services import ld_flow_policy as policy
from app.services.book_post_common import now, people, stamp
from app.services.ld_flow_history import record_edit as record_edit
from app.services.ld_flow_policy import can_review as can_review
from app.services.ld_flow_policy import can_view as can_view
from app.services.ld_flow_policy import get_flow as get_flow
from app.services.ld_flow_policy import reference as reference

LEVEL_RANK = {"general": 0, "personal": 1, "directed": 2, "secret": 3}


def not_found() -> NotFoundError:
    return NotFoundError("POST_NOT_FOUND", "Correspondence not found.")


def revision_matches(post: BookPost, revision: int) -> None:
    if post.revision != revision:
        raise ConflictError("POST_CHANGED", "Correspondence changed. Reopen it before continuing.")


def attach_reference(db: Session, post: BookPost) -> LedgerPostReference:
    stored = db.get(LedgerPostReference, post.id)
    if stored is not None:
        return stored
    if post.ref is None:
        stamp(post)
    parent = db.get(LedgerPostReference, post.parent_id) if post.parent_id is not None else None
    assert post.ref is not None
    stored = LedgerPostReference(
        post_id=post.id,
        root_id=parent.root_id if parent else post.id,
        ref=parent.ref if parent else f"COR-{post.ref[4:8]}-{post.id:05d}",
        previous=parent.previous if parent else False,
        historical=False,
    )
    db.add(stored)
    return stored


def _required_uid(flow: LedgerFlow, uid: int | None) -> int | None:
    return flow.replacements.get(str(uid), uid) if uid is not None else None


def remaining(flow: LedgerFlow, steps: list[int | None]) -> list[int | None]:
    # Do not discard earlier approvals merely because the latest editor changed
    # content. An explicitly replaced checkpoint is still the same checkpoint.
    already = Counter(_required_uid(flow, uid) for uid in flow.approved)
    pending = []
    for uid in steps:
        required = _required_uid(flow, uid)
        if already[required]:
            already[required] -= 1
        else:
            pending.append(uid)
    return pending


def _deliver_notice(db: Session, post_id: int, recipient_id: int, kind: PostNoticeKind) -> None:
    db.add(PostNotice(post_id=post_id, user_id=recipient_id, kind=kind))


def _notify_vacancy(db: Session, post: BookPost) -> None:
    already_notified = select(PostNotice.user_id).where(
        PostNotice.post_id == post.id, PostNotice.kind == "vacancy", PostNotice.seen_at.is_(None)
    )
    for candidate in db.scalars(
        select(User).where(User.status == "active", User.id.not_in(already_notified))
    ):
        if policy.routing_admin(db, candidate):
            _deliver_notice(db, post.id, candidate.id, "vacancy")


def _assign_next(db: Session, post: BookPost, flow: LedgerFlow, steps: list[int | None]) -> None:
    flow.steps = steps
    flow.reviewer_id = _required_uid(flow, steps[0]) if steps else None
    if not steps:
        return
    flow.state = "review"
    flow.reviewer_override = False
    flow.review_requires_origin, flow.review_needs_membership = (
        policy.origin_binding(db, post, flow, flow.reviewer_id)
        if flow.reviewer_id is not None
        else (False, False)
    )
    db.flush()
    holder = policy.review_holder(db, flow)
    if holder is not None:
        _deliver_notice(db, post.id, holder, "review")
    else:
        _notify_vacancy(db, post)
    history.event(
        db,
        post,
        holder,
        "assigned" if holder is not None else "vacancy",
        revision=flow.content_revision,
    )


def _submission_targets(
    db: Session,
    post: BookPost,
    flow: LedgerFlow,
    *,
    sending: bool,
    reviewer: User | None = None,
) -> audience.Targets:
    sender = db.get(User, post.sender_id)
    if sender is None or flow.department is None:
        raise not_found()
    return audience.targets(
        db,
        sender,
        flow.department,
        flow.named_ids,
        flow.departments,
        flow.level,
        post.kind,
        post.parent_id,
        sending=sending,
        clearance_actor=reviewer,
        post_id=post.id,
    )


def _permitted_targets(flow: LedgerFlow, targets: audience.Targets) -> set[int]:
    ids = set(targets.recipients)
    for uid in (*flow.steps, *targets.steps):
        reviewer = _required_uid(flow, uid)
        if reviewer is not None:
            ids.add(reviewer)
    if flow.reviewer_id is not None:
        ids.add(flow.reviewer_id)
    return ids


def review_target(db: Session, user: User, post_id: int, revision: int | None = None) -> BookPost:
    from app.services import book_post_read as read

    post = read.get(db, user, post_id)
    if not can_review(db, user, post):
        raise not_found()
    if revision is not None:
        revision_matches(post, revision)
    return post


def preview(db: Session, user: User, data: PostRouteRequest) -> PostRoutePreview:
    sender: User | None
    if data.post_id is None:
        sender, department = user, audience.origin(db, user, data.department)
        kind, parent_id = data.kind, data.parent_id
        flow = None
    else:
        post = review_target(db, user, data.post_id)
        flow = get_flow(db, post.id)
        sender = db.get(User, post.sender_id)
        if flow is None or sender is None or flow.department is None:
            raise not_found()
        department = flow.department
        kind, parent_id = post.kind, post.parent_id
    if (
        flow is not None
        and LEVEL_RANK[data.level] < LEVEL_RANK[flow.level]
        and not policy.routing_admin(db, user)
    ):
        raise ValidationFailedError(
            "POST_LEVEL", "Only an authorized reviewer can lower confidentiality."
        )
    targets = audience.targets(
        db,
        sender,
        department,
        data.recipient_ids,
        data.departments,
        data.level,
        kind,
        parent_id,
        sending=flow is not None and bool(data.recipient_ids or data.departments),
        clearance_actor=user,
        post_id=data.post_id,
    )
    route = remaining(flow, targets.steps) if flow is not None else targets.steps
    if flow is not None and flow.steps:
        # The current reviewer remains accountable for their own edit.
        current = flow.steps[0]
        if current in route:
            route.remove(current)
        steps = [flow.reviewer_id, *(_required_uid(flow, uid) for uid in route)]
    else:
        steps = route
    valid = policy.eligible_reviewers(db, {uid for uid in steps if uid is not None}, data.level)
    names = people(db, valid)
    return PostRoutePreview(
        department=department,
        departments=targets.departments,
        steps=[names.get(uid) if uid is not None else None for uid in steps],
    )


def check(db: Session, user: User, post: BookPost, *, reviewer: bool = False) -> list[PostWarning]:
    flow = get_flow(db, post.id)
    if flow is None:
        return access.warnings(db, user, post, post.draft_ids)
    targets = _submission_targets(
        db, post, flow, sending=False, reviewer=user if reviewer else None
    )
    ids = _permitted_targets(flow, targets) - {user.id}
    if reviewer or flow.state == "returned":
        readable = {
            link.book_id for link in access.links(db, user, post) if link.book_id is not None
        }
        pins = {
            book_id: vid for book_id, vid in access._pins(db, post).items() if book_id in readable
        }
        return access.warnings_for_pins(db, pins, sorted(ids))
    return access.warnings(db, user, post, sorted(ids))


def restricted_attempt(
    db: Session,
    actor: User,
    recipient_id: int,
    book: Book,
    outcome: RestrictedOutcome,
    *,
    post_id: int | None = None,
) -> None:
    if book.confidentiality != "general":
        db.add(
            LedgerRestrictedAttempt(
                post_id=post_id,
                actor_id=actor.id,
                recipient_id=recipient_id,
                record_ref=book.ref_number,
                outcome=outcome,
            )
        )


class RestrictedDenied(ValidationFailedError):
    def __init__(self, error: ValidationFailedError, rows: list[LedgerRestrictedAttempt]) -> None:
        super().__init__(error.code, error.message, **error.details)
        self.rows = rows


def _restricted_rows(
    db: Session,
    actor: User,
    post: BookPost,
    ids: list[int],
    *,
    blocked: bool = False,
) -> list[LedgerRestrictedAttempt]:
    pins = access._pins(db, post)
    if not pins or not ids:
        return []
    books = list(
        db.scalars(select(Book).where(Book.id.in_(pins), Book.confidentiality != "general"))
    )
    if not books:
        return []
    recipients = access._recipients(db, ids)
    flow = get_flow(db, post.id)
    permitted = {(p["user_id"], p["book_id"]) for p in flow.permits} if flow else set()
    rows = []
    for uid in ids:
        target = recipients.get(uid)
        readable = access._book_access(db, target, {book.id for book in books}) if target else {}
        for book in books:
            outcome: RestrictedOutcome
            if not blocked and readable.get(book.id) == "full":
                outcome = "full"
            elif (
                not blocked and readable.get(book.id) == "eligible" and (uid, book.id) in permitted
            ):
                outcome = "limited"
            else:
                outcome = "blocked"
            rows.append(
                LedgerRestrictedAttempt(
                    post_id=post.id,
                    actor_id=actor.id,
                    recipient_id=uid,
                    record_ref=book.ref_number,
                    outcome=outcome,
                )
            )
    return rows


def submit(db: Session, user: User, post: BookPost, data: PostSend) -> None:
    from app.services import book_post_service as service

    flow = get_flow(db, post.id)
    if flow is None:
        # Drafts that predate the channel can still be completed, but their
        # submission follows exactly the same Department routing rules.
        flow = LedgerFlow(
            post_id=post.id, department=audience.origin(db, user, None), named_ids=post.draft_ids
        )
        db.add(flow)
        db.flush()
    audience.origin(db, user, flow.department)
    try:
        targets = _submission_targets(db, post, flow, sending=True)
    except ValidationFailedError as exc:
        if exc.code != "POST_CLEARANCE":
            raise
        uncleared = set(flow.named_ids) - policy.eligible_reviewers(
            db, set(flow.named_ids), flow.level
        )
        rows = _restricted_rows(db, user, post, sorted(uncleared), blocked=True)
        if rows:
            raise RestrictedDenied(exc, rows) from exc
        raise
    service.require_message(db, post)
    service.validate_reshares(db, post, flow, targets)
    if (
        flow.state == "returned"
        and not remaining(flow, targets.steps)
        and db.get(RecordRoute, post.id) is not None
    ):
        raise ConflictError("LEDGER_ROUTE_CHANGED", "The corrected Record requires renewed review.")
    if flow.original_revision is None:
        access._sendable_pins(db, user, post)
    flow.permits = access.routed_permits(
        db, user, post, _permitted_targets(flow, targets), flow.permits, data.permits
    )
    post.revision += 1
    post.updated_at = now()
    ref = attach_reference(db, post)
    flow.ref, flow.root_id = ref.ref, ref.root_id
    resubmission = flow.original_revision is not None
    if not resubmission:
        flow.original_revision = post.revision
    flow.recall_id = user.id
    flow.recall_suspended = flow.recall_requires_origin = flow.recall_needs_membership = False
    if post.kind == "forward" and post.parent_id is not None:
        # A recipient-created forward can depend on the sending edge; a
        # separate author/department grant survives that delivery's recall.
        parent = db.get(BookPost, post.parent_id)
        flow.forward_depends_on_delivery = (
            parent is not None
            and parent.sender_id != user.id
            and (
                db.scalar(
                    select(BookPost.id).where(
                        BookPost.id == parent.id, policy.active_received(db, user)
                    )
                )
                is not None
            )
            and db.scalar(
                select(BookPost.id).where(BookPost.id == parent.id, policy.origin_visible(db, user))
            )
            is None
        )
    history.snapshot(db, post, flow, user)
    history.event(db, post, user.id, "resubmit" if resubmission else "submit")
    steps = remaining(flow, targets.steps)
    if steps:
        _assign_next(db, post, flow, steps)
        db.add_all(_restricted_rows(db, user, post, targets.recipients))
        db.flush()
    else:
        _release(db, post, flow, user, targets)


def edit(db: Session, user: User, post_id: int, data: PostDraft) -> BookPost:
    from app.services import book_post_service as service

    post = review_target(db, user, post_id, data.revision)
    flow = get_flow(db, post.id)
    assert flow is not None
    if data.department is not None and data.department != flow.department:
        raise ValidationFailedError(
            "POST_DEPARTMENT", "The originating department cannot change during review."
        )
    service.require_level_change(db, user, flow.level, data.level)
    service.apply_content(db, user, post, data, reviewer=True)
    targets = _submission_targets(db, post, flow, sending=True, reviewer=user)
    service.validate_reshares(db, post, flow, targets)
    route = remaining(flow, targets.steps)
    current = flow.steps[0]
    if current in route:
        route.remove(current)
    flow.steps = [current, *route]
    flow.permits = access.routed_permits(
        db, user, post, _permitted_targets(flow, targets), flow.permits, []
    )
    record_edit(db, post, user)
    return post


def _release(
    db: Session, post: BookPost, flow: LedgerFlow, actor: User, targets: audience.Targets
) -> None:
    from app.services import book_post_activity as activity
    from app.services import ld_copies, ld_folders, ld_record_route, ld_tasks

    flow.state, flow.released_at, flow.reviewer_id = "released", now(), None
    flow.steps = []
    post.draft_ids = []
    by_uid: dict[int, list[dict[str, int]]] = defaultdict(list)
    for permit in flow.permits:
        by_uid[permit["user_id"]].append(permit)
    db.add_all(
        PostDelivery(post_id=post.id, user_id=uid, permits=by_uid[uid])
        for uid in targets.recipients
    )
    history.event(db, post, actor.id, "release", revision=flow.content_revision)
    db.flush()
    ld_tasks.release(db, post, targets.departments, targets.named)
    ld_record_route.released(db, post)
    ld_copies.reviewed(db, post, actor, "release")
    ld_folders.apply_post(db, post)
    db.add_all(_restricted_rows(db, actor, post, targets.recipients))
    activity.sent(db, actor, post, omit_ids=set(flow.reviewers))
    db.flush()


def opened(db: Session, user: User, post: BookPost) -> None:
    flow = get_flow(db, post.id)
    if (
        flow is None
        or flow.reviewer_id != user.id
        or not can_review(db, user, post)
        or (flow.recall_id == user.id and not flow.recall_suspended)
    ):
        return
    flow.recall_id, flow.recall_suspended = user.id, False
    flow.recall_requires_origin = flow.review_requires_origin
    flow.recall_needs_membership = flow.review_needs_membership
    history.event(db, post, user.id, "open", revision=flow.content_revision)
    _deliver_notice(db, post.id, post.sender_id, "reviewed")


def recall(
    db: Session,
    user: User,
    post: BookPost,
    user_ids: list[int],
    *,
    emergency_reason: str | None = None,
) -> None:
    from app.services import book_post_activity as activity
    from app.services import ld_tasks

    flow = get_flow(db, post.id)
    if flow is None:
        activity.recall(db, user, post, user_ids)
        return
    holder = policy.recall_holder(db, post, flow)
    authorized = (
        policy.routing_admin(db, user) and holder is None
        if emergency_reason is not None
        else holder == user.id
    )
    if flow.state not in ("review", "returned", "released") or not authorized:
        raise not_found()
    if user_ids:
        if flow.state != "released":
            raise ValidationFailedError(
                "POST_RECALL_AUDIENCE", "Only delivered correspondence can be recalled selectively."
            )
        active = set(
            db.scalars(
                select(PostDelivery.user_id).where(
                    PostDelivery.post_id == post.id, PostDelivery.revoked_at.is_(None)
                )
            )
        )
        if not set(user_ids).issubset(active):
            raise ValidationFailedError(
                "POST_RECALL_AUDIENCE", "Choose active deliveries to recall."
            )
    was_released = flow.state == "released"
    if was_released:
        activity.revoke_deliveries(db, user, post, user_ids)
    if (
        not user_ids
        or db.scalar(
            select(PostDelivery.id)
            .where(PostDelivery.post_id == post.id, PostDelivery.revoked_at.is_(None))
            .limit(1)
        )
        is None
    ):
        flow.state, flow.reviewer_id, flow.steps = "recalled", None, []
    post.revision += 1
    post.updated_at = now()
    history.event(
        db,
        post,
        user.id,
        "emergency_recall" if emergency_reason is not None else "recall",
        emergency_reason,
        revision=flow.content_revision,
    )
    db.flush()
    if was_released and flow.root_id is not None:
        ld_tasks.after_recall(db, flow.root_id)


def note_targets(db: Session, post: BookPost, flow: LedgerFlow, user: User) -> set[int]:
    if not can_review(db, user, post):
        return set()
    candidates = set(flow.reviewers)
    for required in flow.steps:
        uid = _required_uid(flow, required)
        if uid is not None:
            candidates.add(uid)
    return policy.eligible_reviewers(db, candidates - {user.id, post.sender_id}, flow.level)


def reminder_targets(db: Session, user: User, post: BookPost, flow: LedgerFlow) -> set[int]:
    if user.id not in (post.sender_id, policy.recall_holder(db, post, flow)):
        return set()
    if flow.state == "review":
        holder = policy.review_holder(db, flow)
        return {holder} if holder is not None and holder != user.id else set()
    if flow.state != "released":
        return set()
    from app.services import ld_tasks

    targets = db.scalars(
        select(User)
        .join(PostDelivery, PostDelivery.user_id == User.id)
        .where(
            PostDelivery.post_id == post.id,
            PostDelivery.revoked_at.is_(None),
            User.status == "active",
        )
    )
    return {
        target.id
        for target in targets
        if target.id != user.id
        and policy.can_use(db, target)
        and policy.cleared(db, target, flow.level)
        and ld_tasks.delivery_visible(db, target, post)
    }


def _reassign(
    db: Session, user: User, post: BookPost, flow: LedgerFlow, uid: int | None, reason: str
) -> None:
    if (
        not policy.routing_admin(db, user)
        or flow.state != "review"
        or policy.review_holder(db, flow) is not None
    ):
        raise not_found()
    if uid is None or uid == post.sender_id or not policy.eligible_reviewers(db, {uid}, flow.level):
        raise ValidationFailedError(
            "POST_REVIEWER", "Choose an eligible reviewer with the required clearance."
        )
    prior = flow.steps[0]
    if prior is not None:
        flow.replacements = {**flow.replacements, str(prior): uid}
    flow.reviewer_id = uid
    flow.reviewer_override = True
    flow.review_requires_origin = flow.review_needs_membership = False
    post.revision += 1
    post.updated_at = now()
    history.event(db, post, user.id, "reassign", reason, revision=flow.content_revision)
    _deliver_notice(db, post.id, uid, "review")


def perform(db: Session, user: User, post_id: int, data: PostFlowAction) -> BookPost | None:
    from app.services import book_post_read as read
    from app.services import book_post_service as service
    from app.services import ld_copies

    flow = get_flow(db, post_id)
    if flow is None:
        raise not_found()
    action, reason = data.action, data.reason.strip()
    if action in ("reassign", "emergency_recall") and policy.routing_admin(db, user):
        post = db.get(BookPost, post_id)
        if post is None:
            raise not_found()
    else:
        post = read.get(db, user, post_id)
    if action in ("approve", "return", "reject", "note") and not can_review(db, user, post):
        raise not_found()
    revision_matches(post, data.revision)
    if action in ("return", "reject", "reassign", "note", "emergency_recall") and not reason:
        raise ValidationFailedError("POST_REASON", "Enter a reason or note before continuing.")
    if action == "reassign":
        _reassign(db, user, post, flow, data.reviewer_id, reason)
    elif action == "emergency_recall":
        recall(db, user, post, data.user_ids, emergency_reason=reason)
    elif action == "note":
        allowed = note_targets(db, post, flow, user)
        uid = data.reviewer_id
        note_readers = (
            allowed
            if data.all_reviewers
            else ({uid} if uid in allowed and uid is not None else set())
        )
        if not note_readers:
            raise ValidationFailedError(
                "POST_NOTE_AUDIENCE", "Choose a manager in the current route."
            )
        db.add(
            LedgerFlowNote(
                post_id=post.id,
                actor_id=user.id,
                body=reason,
                audience=sorted(note_readers),
                all_reviewers=data.all_reviewers,
                level=flow.level,
            )
        )
    elif action == "remind":
        allowed = reminder_targets(db, user, post, flow)
        selected = set(data.user_ids) if data.user_ids else allowed
        if not selected or not selected.issubset(allowed):
            raise ValidationFailedError(
                "POST_REMINDER_AUDIENCE", "Choose a current recipient or reviewer."
            )
        history.event(
            db,
            post,
            user.id,
            "remind",
            reason,
            audience=sorted(selected),
            revision=flow.content_revision,
        )
        for uid in selected:
            _deliver_notice(db, post.id, uid, "reminder")
    elif action == "return" or action == "reject":
        ld_copies.reviewed(db, post, user, action)
        flow.state = "returned" if action == "return" else "rejected"
        flow.reviewer_id, flow.steps = None, []
        flow.recall_id = post.sender_id if action == "return" else None
        flow.recall_suspended = flow.recall_requires_origin = flow.recall_needs_membership = False
        history.event(db, post, user.id, action, reason, revision=flow.content_revision)
        post.revision += 1
        post.updated_at = now()
        _deliver_notice(
            db, post.id, post.sender_id, "returned" if action == "return" else "rejected"
        )
    else:
        targets = _submission_targets(db, post, flow, sending=True, reviewer=user)
        service.require_message(db, post)
        service.validate_reshares(db, post, flow, targets)
        flow.permits = access.routed_permits(
            db, user, post, _permitted_targets(flow, targets), flow.permits, data.permits
        )
        if any(link.access == "restricted" for link in access.links(db, user, post)):
            error = ValidationFailedError(
                "POST_REVIEW_MATERIAL", "Approved review requires access to all linked material."
            )
            raise RestrictedDenied(
                error,
                [
                    row
                    for row in _restricted_rows(db, user, post, [user.id])
                    if row.outcome == "blocked"
                ],
            )
        ld_copies.reviewed(db, post, user, "approve")
        history.event(db, post, user.id, "approve", reason, revision=flow.content_revision)
        checkpoint = flow.steps[0]
        outstanding = remaining(flow, targets.steps)
        if (
            checkpoint is not None
            and None in outstanding
            and (flow.reviewer_override or policy.review_holder(db, flow) is None)
            and all(
                _required_uid(flow, uid) != _required_uid(flow, checkpoint) for uid in outstanding
            )
        ):
            # A once-valid appointment can become a vacancy after submission.
            # Cover precisely that vacant step, not any newly appointed reviewer.
            checkpoint = None
        flow.approved = [*flow.approved, checkpoint]
        flow.reviewers = [*flow.reviewers, user.id]
        post.revision += 1
        post.updated_at = now()
        steps = remaining(flow, targets.steps)
        if steps:
            _assign_next(db, post, flow, steps)
        else:
            _release(db, post, flow, user, targets)
    db.flush()
    return post if can_view(db, user, post) else None


def replace_reviewer(
    db: Session, old_id: int, new_id: int | None, *, department: str | None = None
) -> None:
    steps = func.json_each(LedgerFlow.steps).table_valued("value")
    replacements = func.json_each(LedgerFlow.replacements).table_valued("value")
    stmt = select(LedgerFlow).where(
        or_(
            and_(
                LedgerFlow.state == "review",
                or_(
                    LedgerFlow.reviewer_id == old_id,
                    exists(
                        select(1)
                        .select_from(steps)
                        .where(steps.c.value == old_id)
                        .correlate(LedgerFlow)
                    ),
                    exists(
                        select(1)
                        .select_from(replacements)
                        .where(replacements.c.value == old_id)
                        .correlate(LedgerFlow)
                    ),
                ),
            ),
            and_(LedgerFlow.state.in_(("review", "released")), LedgerFlow.recall_id == old_id),
        )
    )
    if department is not None:
        stmt = stmt.where(LedgerFlow.department == department)
    for flow in db.scalars(stmt):
        vacant = (
            flow.reviewer_id is None
            and str(old_id) in flow.replacements
            and flow.replacements[str(old_id)] is None
        )
        if (
            old_id == new_id
            and not vacant
            and not (flow.recall_id == old_id and flow.recall_suspended)
        ):
            continue
        post = db.get(BookPost, flow.post_id)
        if post is None:
            continue
        replacement = {
            key: new_id if uid == old_id else uid for key, uid in flow.replacements.items()
        }
        replacement[str(old_id)] = new_id
        previous = flow.replacements.get(str(flow.steps[0])) if flow.steps else None
        was_assigned = flow.reviewer_id == old_id or (
            bool(flow.steps)
            and flow.reviewer_id is None
            and (flow.steps[0] == old_id or previous == old_id)
        )
        flow.replacements = replacement
        if was_assigned:
            flow.reviewer_id = new_id
            db.flush()
            if new_id is not None and policy.review_holder(db, flow) is not None:
                _deliver_notice(db, post.id, new_id, "review")
        if flow.recall_id == old_id and post.sender_id != old_id:
            flow.recall_id = old_id if new_id is None else new_id
            flow.recall_suspended = new_id is None
        if new_id is None and (was_assigned or flow.recall_suspended):
            _notify_vacancy(db, post)
        post.revision += 1
        post.updated_at = now()
        history.event(
            db,
            post,
            None,
            "replacement" if new_id is not None else "vacancy",
            revision=flow.content_revision,
        )
