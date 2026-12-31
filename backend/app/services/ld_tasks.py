"""Shared department work; one task per correspondence and addressed department."""

from collections.abc import Collection
from datetime import datetime

from sqlalchemy import and_, exists, select, update
from sqlalchemy.orm import Session

from app.api.errors import ConflictError, NotFoundError
from app.core.clock import utcnow
from app.db.ld_tasks import (
    LedgerDepartmentTask,
    LedgerPostPreference,
    LedgerTaskEnvelope,
    LedgerTaskEvent,
    LedgerTaskNamedRecipient,
    LedgerTaskRecipient,
    TaskState,
)
from app.db.models import BookPost, PostDelivery, PostNotice, User
from app.schemas.ld_tasks import LedgerDepartmentWork, LedgerWorkAction, LedgerWorkRead, TaskAction
from app.services import ld_tasks_visibility as visibility
from app.services.book_post_common import people
from app.services.ld_tasks_visibility import (
    delivery_ids,
    delivery_visible,
    filter_ids,
    has_department_delivery,
    opened_post,
    opened_record,
    personal_archive_clause,
    personal_done_times,
    personal_read_at,
    personal_read_times,
    post_read_at_expr,
    queue_ids,
    receipt_done,
    record_read_at_expr,
    record_read_times,
)

__all__ = [
    "act",
    "after_recall",
    "apply_action",
    "archive_personally",
    "authorized_post",
    "available_actions",
    "can_archive_personally",
    "current_handler",
    "delivery_ids",
    "delivery_visible",
    "departed",
    "filter_ids",
    "has_department_delivery",
    "opened_post",
    "opened_record",
    "personal_archive_clause",
    "personal_done_times",
    "personal_read_at",
    "personal_read_times",
    "post_read_at_expr",
    "queue_ids",
    "receipt_done",
    "reconcile_departures",
    "record_read_at_expr",
    "record_read_times",
    "release",
    "tasks_on_post",
    "work_read",
]


def _record_event(
    db: Session,
    task: LedgerDepartmentTask,
    post_id: int,
    action: str,
    *,
    actor_id: int | None,
    handler_id: int | None,
    at: datetime,
) -> None:
    db.add(
        LedgerTaskEvent(
            root_id=task.root_id,
            department=task.department,
            post_id=post_id,
            action=action,
            actor_id=actor_id,
            handler_id=handler_id,
            at=at,
        )
    )


def release(db: Session, post: BookPost, departments: list[str], named_ids: list[int]) -> None:
    """Capture the actual release audience, then reopen only the addressed work."""
    if not departments:
        return
    from app.services import ld_flow, ld_org

    db.flush()  # The shared SessionLocal does not autoflush newly staged deliveries.
    flow = ld_flow.get_flow(db, post.id)
    assert flow is not None and flow.root_id is not None, (
        "Release requires a submitted correspondence."
    )
    deliveries = {
        user_id: delivery_id
        for user_id, delivery_id in db.execute(
            select(PostDelivery.user_id, PostDelivery.id).where(
                PostDelivery.post_id == post.id, PostDelivery.revoked_at.is_(None)
            )
        )
    }
    db.add_all(
        LedgerTaskNamedRecipient(delivery_id=deliveries[user_id])
        for user_id in set(named_ids).intersection(deliveries)
    )
    at = flow.released_at or utcnow()
    for department in dict.fromkeys(departments):
        task = db.get(LedgerDepartmentTask, (flow.root_id, department))
        members = {user.id for user in ld_org.inbox_members(db, department)} & deliveries.keys()
        if task is None:
            task = LedgerDepartmentTask(
                root_id=flow.root_id,
                department=department,
                latest_post_id=post.id,
                state="unassigned",
            )
            db.add(task)
            # The envelope's foreign key references the shared task; there is no ORM relationship.
            db.flush()
        else:
            prior_handler = task.handler_id
            retains_handler = (
                prior_handler is not None
                and prior_handler in members
                and _eligible_handler(db, task, prior_handler)
            )
            task.latest_post_id = post.id
            task.revision += 1
            if post.kind in ("reply", "reply_all") and task.state == "completed":
                task.handler_id = prior_handler if retains_handler else None
                task.state = "assigned" if task.handler_id is not None else "unassigned"
                task.completed_by_id = None
                task.completed_at = None
                task.archived_by_id = None
                task.archived_at = None
                _record_event(
                    db,
                    task,
                    post.id,
                    "reply_reopened",
                    actor_id=post.sender_id,
                    handler_id=task.handler_id,
                    at=at,
                )
                # The ordinary release notice reaches the retained handler through this delivery.
            elif task.state != "completed" and prior_handler is not None and not retains_handler:
                task.handler_id = None
                task.state = "unassigned"
                _record_event(
                    db,
                    task,
                    post.id,
                    "unassigned",
                    actor_id=post.sender_id,
                    handler_id=prior_handler,
                    at=at,
                )
                # A new envelope already notifies the department, including its eligible managers.
        db.add(
            LedgerTaskEnvelope(
                post_id=post.id, department=department, root_id=flow.root_id, released_at=at
            )
        )
        db.add_all(
            LedgerTaskRecipient(delivery_id=deliveries[uid], department=department)
            for uid in members
        )
    db.flush()


def authorized_post(db: Session, user: User, post_id: int) -> BookPost | None:
    from app.services import ld_flow

    post = db.get(BookPost, post_id)
    return post if post is not None and ld_flow.can_view(db, user, post) else None


def can_archive_personally(
    db: Session, user: User, post: BookPost, delivery: PostDelivery | None
) -> bool:
    from app.services import ld_flow

    if post.ref is None:
        return False
    if delivery is not None:
        return True
    if post.sender_id != user.id:
        return False
    flow = ld_flow.get_flow(db, post.id)
    return flow is None or flow.state in ("released", "recalled")


def archive_personally(db: Session, user: User, post: BookPost, value: bool) -> None:
    delivery = visibility.recipient(db, user, post.id)
    if not can_archive_personally(db, user, post, delivery):
        raise NotFoundError("POST_NOT_FOUND", "Correspondence not found.")
    visibility.set_post_archive(db, user.id, post, delivery, value)
    db.flush()


def tasks_on_post(
    db: Session, post_id: int, departments: Collection[str] | None
) -> list[LedgerDepartmentTask]:
    if departments is not None and not departments:
        return []
    query = (
        select(LedgerDepartmentTask)
        .join(
            LedgerTaskEnvelope,
            and_(
                LedgerTaskEnvelope.department == LedgerDepartmentTask.department,
                LedgerTaskEnvelope.root_id == LedgerDepartmentTask.root_id,
            ),
        )
        .where(LedgerTaskEnvelope.post_id == post_id)
        .order_by(LedgerDepartmentTask.department)
    )
    if departments is not None:
        query = query.where(LedgerDepartmentTask.department.in_(departments))
    return list(db.scalars(query))


def _eligible_handler(db: Session, task: LedgerDepartmentTask, handler_id: int) -> bool:
    handler = db.get(User, handler_id)
    return handler is not None and task.department in visibility.departments_for(
        db, handler, task.latest_post_id
    )


def current_handler(db: Session, task: LedgerDepartmentTask) -> int | None:
    handler = task.handler_id
    if (
        task.state != "completed"
        and handler is not None
        and not _eligible_handler(db, task, handler)
    ):
        return None
    return handler


def _candidate_ids(db: Session, task: LedgerDepartmentTask) -> set[int]:
    from app.services import ld_org

    envelope = db.get(LedgerTaskEnvelope, (task.latest_post_id, task.department))
    assert envelope is not None
    delivered = set(
        db.scalars(
            select(PostDelivery.user_id)
            .join(LedgerTaskRecipient, LedgerTaskRecipient.delivery_id == PostDelivery.id)
            .where(
                PostDelivery.post_id == task.latest_post_id,
                PostDelivery.revoked_at.is_(None),
                LedgerTaskRecipient.department == task.department,
            )
        )
    )
    return {
        user.id
        for user in ld_org.inbox_members(db, task.department)
        if user.id in delivered
        and (
            (start := ld_org.started_at(db, user, task.department)) is None
            or start <= envelope.released_at
        )
    }


def available_actions(
    db: Session, user: User, task: LedgerDepartmentTask, handler: int | None
) -> list[TaskAction]:
    """The caller has already authorized this department's latest delivery."""
    from app.services import ld_org

    manager = user.id in ld_org.managers(db, task.department)
    if task.archived_at is not None:
        return ["restore"] if manager else []
    if task.state == "completed":
        actions: list[TaskAction] = ["reopen"] if manager or handler == user.id else []
        if manager:
            actions.append("archive")
        return actions
    actions = ["claim", "assign"] if handler is None else ["assign"]
    if handler == user.id and task.state == "assigned":
        actions.append("start")
    if manager or handler == user.id:
        actions.append("complete")
    return actions


def work_read(db: Session, user: User, post: BookPost) -> LedgerWorkRead:
    mine = visibility.departments_for(db, user, post.id)
    tasks = tasks_on_post(db, post.id, None if post.sender_id == user.id else mine)
    departments: list[LedgerDepartmentWork] = []
    for task in tasks:
        handler = current_handler(db, task)
        state: TaskState = (
            "unassigned" if handler is None and task.state != "completed" else task.state
        )
        can_work = task.department in mine and task.latest_post_id == post.id
        actions = available_actions(db, user, task, handler) if can_work else []
        latest = (
            task.latest_post_id
            if task.department in mine
            and not can_work
            and task.department in visibility.departments_for(db, user, task.latest_post_id)
            else None
        )
        candidates = _candidate_ids(db, task) if "assign" in actions else set()
        names = people(
            db, candidates | {uid for uid in (handler, task.completed_by_id) if uid is not None}
        )
        departments.append(
            LedgerDepartmentWork(
                department=task.department,
                state=state,
                revision=task.revision,
                handler=names[handler] if handler is not None else None,
                completed_by=names[task.completed_by_id]
                if task.completed_by_id is not None
                else None,
                completed_at=task.completed_at,
                archived_at=task.archived_at,
                latest_post_id=latest,
                actions=actions,
                candidates=[names[uid] for uid in sorted(candidates) if uid != handler],
            )
        )
    pref = db.get(LedgerPostPreference, (post.id, user.id))
    delivery = visibility.recipient(db, user, post.id)
    archive_allowed = can_archive_personally(db, user, post, delivery)
    return LedgerWorkRead(
        departments=departments,
        personal_archive_action=(
            "restore" if visibility.archived_at(db, post, pref, delivery) is not None else "archive"
        )
        if archive_allowed
        else None,
    )


def _changed_task(task: LedgerDepartmentTask, handler: int | None) -> ConflictError:
    return ConflictError(
        "LEDGER_WORK_CHANGED",
        "Department work has changed. Review the current handler and retry.",
        revision=task.revision,
        handler_id=handler,
    )


def apply_action(
    db: Session,
    user: User,
    task: LedgerDepartmentTask,
    action: TaskAction,
    *,
    handler: int | None,
    assign_to: int | None = None,
) -> None:
    """Apply an authorized transition, with a revision guard against a competing write."""
    now = utcnow()
    changes: dict[str, object]
    event_handler = handler
    match action:
        case "claim" | "assign":
            event_handler = user.id if action == "claim" else assign_to
            changes = {"handler_id": event_handler, "state": "assigned"}
            if handler is None and task.handler_id is not None:
                _record_event(
                    db,
                    task,
                    task.latest_post_id,
                    "unassigned",
                    actor_id=None,
                    handler_id=task.handler_id,
                    at=now,
                )
        case "start":
            changes = {"state": "in_progress"}
        case "complete":
            changes = {
                "state": "completed",
                "handler_id": handler,
                "completed_by_id": user.id,
                "completed_at": now,
            }
        case "archive":
            changes = {"archived_at": now, "archived_by_id": user.id}
        case "restore":
            changes = {"archived_at": None, "archived_by_id": None}
        case "reopen":
            event_handler = (
                handler if handler is not None and _eligible_handler(db, task, handler) else None
            )
            changes = {
                "handler_id": event_handler,
                "state": "assigned" if event_handler is not None else "unassigned",
                "completed_by_id": None,
                "completed_at": None,
            }
    revision = db.scalar(
        update(LedgerDepartmentTask)
        .where(
            LedgerDepartmentTask.root_id == task.root_id,
            LedgerDepartmentTask.department == task.department,
            LedgerDepartmentTask.revision == task.revision,
        )
        .values({**changes, "revision": LedgerDepartmentTask.revision + 1})
        .returning(LedgerDepartmentTask.revision)
    )
    if revision is None:
        raise _changed_task(task, handler)
    _record_event(
        db, task, task.latest_post_id, action, actor_id=user.id, handler_id=event_handler, at=now
    )


def act(db: Session, user: User, post: BookPost, payload: LedgerWorkAction) -> None:
    if payload.department not in visibility.departments_for(db, user, post.id):
        raise NotFoundError("LEDGER_WORK_NOT_FOUND", "Department work not found.")
    tasks = tasks_on_post(db, post.id, [payload.department])
    task = tasks[0]
    handler = current_handler(db, task)
    if task.latest_post_id != post.id or task.revision != payload.revision:
        raise _changed_task(task, handler)
    if payload.action not in available_actions(db, user, task, handler):
        # Includes stale competing claims on an item no longer unassigned.
        raise _changed_task(task, handler)
    if payload.handler_id is not None and (
        payload.handler_id == handler or not _eligible_handler(db, task, payload.handler_id)
    ):
        raise ConflictError(
            "LEDGER_HANDLER_INELIGIBLE", "Select a current recipient of this department."
        )
    apply_action(db, user, task, payload.action, handler=handler, assign_to=payload.handler_id)
    db.flush()


def _unassign(db: Session, task: LedgerDepartmentTask) -> None:
    from app.services import ld_org

    post = db.get(BookPost, task.latest_post_id)
    assert post is not None
    old_handler = task.handler_id
    task.handler_id = None
    task.state = "unassigned"
    task.revision += 1
    _record_event(
        db, task, post.id, "unassigned", actor_id=None, handler_id=old_handler, at=utcnow()
    )
    for user_id in ld_org.managers(db, task.department):
        manager = db.get(User, user_id)
        if manager is not None and task.department in visibility.departments_for(
            db, manager, post.id
        ):
            db.add(PostNotice(user_id=user_id, post_id=post.id, kind="unassigned"))


def after_recall(db: Session, root_id: int) -> None:
    """Keep still-delivered work actionable if its latest envelope was revoked."""
    active_delivery = exists().where(
        PostDelivery.post_id == LedgerTaskEnvelope.post_id,
        PostDelivery.revoked_at.is_(None),
        LedgerTaskRecipient.delivery_id == PostDelivery.id,
        LedgerTaskRecipient.department == LedgerTaskEnvelope.department,
    )
    for task in db.scalars(
        select(LedgerDepartmentTask).where(LedgerDepartmentTask.root_id == root_id)
    ):
        latest = db.scalar(
            select(LedgerTaskEnvelope.post_id)
            .where(
                LedgerTaskEnvelope.root_id == root_id,
                LedgerTaskEnvelope.department == task.department,
                active_delivery,
            )
            .order_by(LedgerTaskEnvelope.released_at.desc(), LedgerTaskEnvelope.post_id.desc())
            .limit(1)
        )
        if latest is None:
            continue
        if latest != task.latest_post_id:
            task.latest_post_id = latest
            task.revision += 1
        if (
            task.state != "completed"
            and task.handler_id is not None
            and current_handler(db, task) is None
        ):
            _unassign(db, task)


def departed(db: Session, user_id: int, department: str) -> None:
    """Called when effective membership ends; completed work keeps its attribution."""
    for task in db.scalars(
        select(LedgerDepartmentTask).where(
            LedgerDepartmentTask.handler_id == user_id,
            LedgerDepartmentTask.department == department,
            LedgerDepartmentTask.state != "completed",
        )
    ):
        _unassign(db, task)


def reconcile_departures(db: Session) -> None:
    """Persist departures due to duty changes, expiry or loss of account eligibility."""
    cache: dict[int, dict[str, datetime | None]] = {}
    for task, envelope in db.execute(
        select(LedgerDepartmentTask, LedgerTaskEnvelope)
        .join(
            LedgerTaskEnvelope,
            and_(
                LedgerTaskEnvelope.post_id == LedgerDepartmentTask.latest_post_id,
                LedgerTaskEnvelope.department == LedgerDepartmentTask.department,
            ),
        )
        .where(
            LedgerDepartmentTask.handler_id.is_not(None), LedgerDepartmentTask.state != "completed"
        )
    ):
        handler_id = task.handler_id
        assert handler_id is not None
        if handler_id not in cache:
            user = db.get(User, handler_id)
            cache[handler_id] = visibility.cutoffs(db, user) if user is not None else {}
        mine = cache[handler_id]
        since = mine.get(task.department)
        if task.department not in mine or (since is not None and since > envelope.released_at):
            _unassign(db, task)
