"""Addressed audiences and mandatory checkpoints never imply historical access."""

from dataclasses import dataclass

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.errors import ValidationFailedError
from app.db.ld_flow import LedgerPostReference, PostLevel
from app.db.ld_record_route import RecordRoute
from app.db.models import BookPost, PostBook, PostDelivery, User
from app.schemas.book_post import PostKind, PostReplyAudience
from app.services import ld_flow_policy as policy


@dataclass(frozen=True)
class Targets:
    named: list[int]
    departments: list[str]
    recipients: list[int]
    steps: list[int | None]


def origin(db: Session, user: User, requested: str | None) -> str:
    from app.services import ld_org

    memberships = ld_org.memberships(db, user)
    if not memberships or (requested is not None and requested not in memberships):
        raise ValidationFailedError(
            "POST_DEPARTMENT", "Choose a department you currently belong to."
        )
    return requested or memberships[0]


def _participants(db: Session, post: BookPost) -> set[int]:
    return set(
        db.scalars(
            select(PostDelivery.user_id).where(
                PostDelivery.post_id == post.id, PostDelivery.revoked_at.is_(None)
            )
        )
    )


def reply_audience(db: Session, user: User, post: BookPost) -> PostReplyAudience:
    from app.services import ld_org

    if not ld_org.memberships(db, user) or not policy.released(db, post):
        return PostReplyAudience()
    flow = policy.get_flow(db, post.id)
    ref = db.get(LedgerPostReference, post.id)
    participants = _participants(db, post)
    candidate_ids = ({post.sender_id} | participants) - {user.id}
    if not candidate_ids:
        return PostReplyAudience()
    legacy = flow is None or (ref is not None and ref.previous)
    allowed = policy.eligible_reviewers(db, candidate_ids, flow.level if flow else "general")
    if legacy:
        return PostReplyAudience(
            recipient_ids=sorted(allowed),
            can_reply=(
                post.sender_id in allowed
                if post.sender_id != user.id
                else len(participants) == 1 and allowed == participants
            ),
            can_reply_all=allowed == candidate_ids,
            can_forward=True,
        )
    assert flow is not None
    # A reply to shared work follows its actual active departmental audiences,
    # not a new copy addressed to every person who used to belong to them.
    departments = list(flow.departments)
    if (
        flow.level == "general"
        and flow.department is not None
        and flow.department not in departments
    ):
        departments.append(flow.department)
    named = ({post.sender_id} | set(flow.named_ids)) & allowed
    if flow.level == "general" and flow.reviewers and flow.department is not None:
        org = ld_org.Organization.load(db)
        if (
            user.id in flow.reviewers
            or org.rank(ld_org.role_title(db, org, user, flow.department)) > 0
        ):
            named.update(
                reviewer.id
                for uid in set(flow.reviewers) - named - {user.id}
                if (reviewer := org.users.get(uid)) is not None
                and policy.can_view(db, reviewer, post)
            )
    if post.sender_id == user.id and not departments:
        named = allowed
    return PostReplyAudience(
        recipient_ids=sorted(named),
        departments=departments,
        can_reply=bool(named or departments),
        can_reply_all=bool(named or departments),
        can_forward=flow.level != "personal",
    )


def _validate_parent(
    db: Session,
    actor: User,
    kind: PostKind,
    parent_id: int | None,
    level: PostLevel,
    named: list[int],
    destinations: list[str],
    *,
    sending: bool,
    post_id: int | None,
) -> None:
    from app.services import book_post_read as read
    from app.services import ld_tasks

    if (kind == "new") != (parent_id is None):
        raise ValidationFailedError("POST_SOURCE", "Choose a valid original message.")
    if parent_id is None:
        return
    parent = read.get(db, actor, parent_id)
    if not policy.released(db, parent):
        raise ValidationFailedError(
            "POST_SOURCE", "Only released correspondence can be forwarded or answered."
        )
    flow = policy.get_flow(db, parent_id)
    ref = db.get(LedgerPostReference, parent_id)
    previous = flow is None or (ref is not None and ref.previous)
    protected = flow.level if flow is not None else "general"
    if ref is not None and ref.previous and destinations:
        raise ValidationFailedError(
            "POST_AUDIENCE_CHANGED",
            "Previous correspondence may only be addressed to named recipients.",
        )
    if protected != "general" and level != protected:
        raise ValidationFailedError(
            "POST_LEVEL", "Keep the original confidentiality on this action."
        )
    if kind == "forward":
        if protected == "personal":
            raise ValidationFailedError(
                "POST_LEVEL", "Personal correspondence cannot be forwarded."
            )
        if protected == "directed" and sending:
            # A reviewed Record send grants only its originally named targets.
            # It is not permission to widen an ordinary Directed forward.
            if post_id is not None and not destinations:
                grant = db.scalar(
                    select(RecordRoute)
                    .join(PostBook, PostBook.post_id == RecordRoute.post_id)
                    .where(
                        RecordRoute.post_id == post_id,
                        PostBook.book_id == RecordRoute.book_id,
                        PostBook.version_id == RecordRoute.version_id,
                    )
                )
                if grant is not None and set(named).issubset(grant.recipient_ids):
                    return
            source = _participants(db, parent) | {parent.sender_id}
            users = db.scalars(select(User).where(User.id.in_(named))).all()
            if (
                destinations
                or not set(named).issubset(source)
                or any(
                    target.id != parent.sender_id
                    and not ld_tasks.delivery_visible(db, target, parent)
                    for target in users
                )
            ):
                raise ValidationFailedError(
                    "POST_AUDIENCE_CHANGED",
                    "Directed correspondence may go only to its authorized recipients.",
                )
        return
    if not sending:
        return
    if previous:
        active = _participants(db, parent)
        expected = (active | {parent.sender_id}) - {actor.id}
        if kind == "reply":
            expected = {parent.sender_id} if parent.sender_id != actor.id else active
            if len(expected) != 1:
                raise ValidationFailedError(
                    "POST_REPLY_ALL", "Use Reply all for this conversation."
                )
        if destinations or set(named) != expected:
            raise ValidationFailedError(
                "POST_AUDIENCE_CHANGED", "The recipients changed. Reopen the original message."
            )
        return
    choices = reply_audience(db, actor, parent)
    if not set(named).issubset(choices.recipient_ids) or not set(destinations).issubset(
        choices.departments
    ):
        raise ValidationFailedError(
            "POST_AUDIENCE_CHANGED",
            "Reply only to authorized people and departments in the conversation.",
        )


def targets(
    db: Session,
    actor: User,
    department: str,
    named_ids: list[int],
    departments: list[str],
    level: PostLevel,
    kind: PostKind,
    parent_id: int | None,
    *,
    sending: bool,
    resolve_route: bool = True,
    clearance_actor: User | None = None,
    post_id: int | None = None,
) -> Targets:
    from app.services import ld_org

    named = list(dict.fromkeys(named_ids))
    destinations = list(dict.fromkeys(departments))
    if actor.id in named:
        raise ValidationFailedError("POST_RECIPIENT", "Select other employees as recipients.")
    if level != "general" and destinations:
        raise ValidationFailedError("POST_LEVEL", "This confidentiality requires named recipients.")
    if not policy.cleared(db, clearance_actor or actor, level):
        raise ValidationFailedError("POST_CLEARANCE", "Secret clearance is required.")
    _validate_parent(
        db, actor, kind, parent_id, level, named, destinations, sending=sending, post_id=post_id
    )
    if named and policy.eligible_reviewers(db, set(named), "general") != set(named):
        raise ValidationFailedError(
            "POST_RECIPIENT", "Choose active employees with access to Books Ledger."
        )
    if (
        sending
        and level == "secret"
        and policy.eligible_reviewers(db, set(named), level) != set(named)
    ):
        raise ValidationFailedError("POST_CLEARANCE", "Every recipient needs Secret clearance.")
    recipients = dict.fromkeys(named)
    for destination in destinations:
        members = ld_org.inbox_members(db, destination)
        if not members:
            raise ValidationFailedError(
                "POST_DESTINATION", "Choose a department with eligible recipients."
            )
        recipients.update(dict.fromkeys(member.id for member in members))
    if sending and not recipients:
        raise ValidationFailedError(
            "POST_RECIPIENT", "Choose at least one recipient or department."
        )
    route_to = set(recipients) if resolve_route else set()
    route_to.discard(actor.id)
    steps = ld_org.route(db, actor, department, sorted(route_to)) if route_to else []
    return Targets(named, destinations, list(recipients), steps)
