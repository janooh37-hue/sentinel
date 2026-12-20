"""Review actions and history projected only for the current reader."""

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.db.ld_flow import LedgerFlow, LedgerFlowEvent, LedgerFlowNote
from app.db.models import BookPost, PostDelivery, User
from app.schemas.book_post import (
    PostLink,
    PostPermissions,
    PostRoute,
    PostRouteEvent,
    PostRouteNote,
)
from app.services import ld_flow
from app.services import ld_flow_history as history
from app.services import ld_flow_policy as policy
from app.services.book_post_common import people


def project(
    db: Session,
    user: User,
    post: BookPost,
    flow: LedgerFlow | None,
    links: list[PostLink],
) -> tuple[PostRoute | None, PostPermissions]:
    from app.services import ld_tasks

    mine = (
        db.scalar(
            select(PostDelivery.id).where(
                PostDelivery.post_id == post.id,
                PostDelivery.user_id == user.id,
                PostDelivery.revoked_at.is_(None),
            )
        )
        is not None
    )
    individual = (
        mine
        and ld_tasks.delivery_visible(db, user, post)
        and not ld_tasks.has_department_delivery(db, user, post)
    )
    if flow is None:
        return None, PostPermissions(
            recall=post.sender_id == user.id and policy.released(db, post),
            mark_done=individual,
        )
    if flow.state == "draft":
        return None, PostPermissions()
    reviewer = policy.can_review(db, user, post)
    holder = policy.review_holder(db, flow)
    recall = policy.recall_holder(db, post, flow)
    admin = policy.routing_admin(db, user)
    blocked = reviewer and any(link.access == "restricted" for link in links)
    note_ids = ld_flow.note_targets(db, post, flow, user) if reviewer else set()
    reminder_ids = ld_flow.reminder_targets(db, user, post, flow)
    permissions = PostPermissions(
        edit=reviewer,
        approve=reviewer and not blocked,
        approval_blocked=blocked,
        lower_level=reviewer and admin,
        return_for_correction=reviewer,
        reject=reviewer,
        recall=recall == user.id,
        remind=bool(reminder_ids),
        note=bool(note_ids),
        reassign=admin and flow.state == "review" and holder is None,
        emergency_recall=admin
        and flow.state in ("review", "released", "returned")
        and recall is None,
        mark_done=individual,
    )
    privileged = policy.can_see_versions(db, user, post)
    versions = history.project_versions(db, user, post) if privileged else []
    events = [
        event
        for event in db.scalars(
            select(LedgerFlowEvent)
            .where(LedgerFlowEvent.post_id == post.id)
            .order_by(LedgerFlowEvent.id)
        )
        if event.audience is None or (user.id == event.actor_id or user.id in event.audience)
    ]
    actual_reviewers = set(flow.reviewers)
    notes = []
    if (
        user.id != post.sender_id
        and (reviewer or user.id in actual_reviewers)
        and (reviewer or policy.eligible_reviewers(db, {user.id}, flow.level))
    ):
        notes = [
            note
            for note in db.scalars(
                select(LedgerFlowNote)
                .where(LedgerFlowNote.post_id == post.id)
                .order_by(LedgerFlowNote.id)
            )
            if policy.cleared(db, user, note.level)
            and (user.id == note.actor_id or user.id in note.audience or note.all_reviewers)
        ]
    pending = [ld_flow._required_uid(flow, uid) for uid in flow.steps]
    if pending:
        pending[0] = holder
    active_pending = policy.eligible_reviewers(
        db, {uid for uid in pending if uid is not None}, flow.level
    )
    steps = [*flow.reviewers, *(uid if uid in active_pending else None for uid in pending)]
    ids = {uid for uid in (*steps, holder, recall) if uid is not None}
    ids.update(event.actor_id for event in events if event.actor_id is not None)
    ids.update(note.actor_id for note in notes)
    names = people(db, ids | note_ids | reminder_ids)
    return PostRoute(
        steps=[names[uid] if uid is not None else None for uid in steps],
        holder=names[holder] if holder is not None else None,
        recall_holder=names[recall] if recall is not None else None,
        events=[
            PostRouteEvent(
                action=e.action,
                actor=names.get(e.actor_id) if e.actor_id is not None else None,
                at=e.at,
                revision=e.revision,
                reason=e.reason
                if (e.audience is not None or privileged) and policy.cleared(db, user, e.level)
                else None,
            )
            for e in events
        ],
        versions=versions,
        original_revision=flow.original_revision
        if any(version.revision == flow.original_revision for version in versions)
        else None,
        notes=[
            PostRouteNote(actor=names[note.actor_id], at=note.at, body=note.body) for note in notes
        ],
        note_targets=[names[uid] for uid in sorted(note_ids)],
        reminder_targets=[names[uid] for uid in sorted(reminder_ids)],
    ), permissions
