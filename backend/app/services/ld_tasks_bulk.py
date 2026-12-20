"""Apply permitted inbox operations without manufacturing openings or granting access."""

from dataclasses import dataclass, field
from datetime import datetime

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.core.clock import utcnow
from app.db.ld_tasks import LedgerDepartmentTask, LedgerPostPreference, LedgerRecordPreference
from app.db.models import Book, BookPost, BookRecipient, PostDelivery, PostView, User
from app.schemas.ld_tasks import (
    BulkAction,
    BulkReason,
    LedgerBulkOptions,
    LedgerBulkRequest,
    LedgerBulkResult,
    LedgerBulkSelection,
    LedgerBulkSkip,
    TaskAction,
)
from app.services import book_service, ld_tasks
from app.services import ld_tasks_visibility as visibility

_ACTIONS: tuple[BulkAction, ...] = (
    "read",
    "unread",
    "archive",
    "restore",
    "complete",
    "archive_department",
    "restore_department",
)


@dataclass(slots=True)
class _SharedAction:
    task: LedgerDepartmentTask
    handler: int | None
    actions: list[TaskAction]


@dataclass(slots=True)
class _Target:
    records: tuple[BookRecipient, ...] = ()
    post: BookPost | None = None
    delivery: PostDelivery | None = None
    record_opened: bool = False
    independently_completable: bool = False
    read_at: datetime | None = None
    personal_archive_allowed: bool = False
    archived_at: datetime | None = None
    shared: list[_SharedAction] = field(default_factory=list)

    def actions(self) -> set[BulkAction]:
        actions: set[BulkAction] = set()
        if self.records or self.delivery is not None:
            actions.add("read" if self.read_at is None else "unread")
        if self.personal_archive_allowed:
            actions.add("archive" if self.archived_at is None else "restore")
        if self.independently_completable or any("complete" in row.actions for row in self.shared):
            actions.add("complete")
        if any("archive" in row.actions for row in self.shared):
            actions.add("archive_department")
        if any("restore" in row.actions for row in self.shared):
            actions.add("restore_department")
        return actions


def _record_target(db: Session, user: User, book_id: int) -> _Target | None:
    rows = db.execute(
        select(BookRecipient, visibility.record_read_at_expr(), LedgerRecordPreference.opened_at)
        .join(Book, Book.id == BookRecipient.book_id)
        .outerjoin(LedgerRecordPreference, LedgerRecordPreference.recipient_id == BookRecipient.id)
        .where(
            Book.id == book_id,
            Book.deleted_at.is_(None),
            BookRecipient.revoked_at.is_(None),
            BookRecipient.user_id == user.id,
            book_service.full_read_access_clause(db, user),
        )
    ).all()
    if not rows:
        return None
    # Pre-uniqueness sends can share a Record. One active reminder or
    # unarchived delivery keeps that Record in the corresponding queue.
    records = tuple(row for row, _, _ in rows)
    return _Target(
        records=records,
        record_opened=all(opened is not None for row, _, opened in rows if row.done_at is None),
        independently_completable=any(row.done_at is None for row in records),
        read_at=rows[0][1] if all(read is not None for _, read, _ in rows) else None,
        archived_at=records[0].archived_at
        if all(row.archived_at is not None for row in records)
        else None,
        personal_archive_allowed=True,
    )


def _post_target(
    db: Session,
    user: User,
    post_id: int,
    department: str | None,
    action: BulkAction | None,
) -> _Target | None:
    post = ld_tasks.authorized_post(db, user, post_id)
    if post is None:
        return None
    delivery = visibility.recipient(db, user, post_id)
    if not ld_tasks.can_archive_personally(db, user, post, delivery):
        return _Target(post=post)
    pref = db.get(LedgerPostPreference, (post.id, user.id))
    target = _Target(
        post=post,
        personal_archive_allowed=True,
        archived_at=visibility.archived_at(db, post, pref, delivery),
    )
    if delivery is None:
        return target

    target.delivery = delivery
    if post.source_book_id is not None and delivery.legacy_id is not None:
        target.read_at = visibility.personal_read_times(db, user, [delivery])[post.id]
    else:
        target.read_at = (
            pref.read_at if pref is not None and pref.read_overridden else delivery.read_at
        )
    if action in ("read", "unread", "archive", "restore"):
        return target
    mine = visibility.departments_for(db, user, post.id)
    target.independently_completable = not mine and delivery.done_at is None
    scope = mine if department is None else mine & {department}
    for task in ld_tasks.tasks_on_post(db, post.id, scope):
        if task.latest_post_id == post.id:
            handler = ld_tasks.current_handler(db, task)
            target.shared.append(
                _SharedAction(task, handler, ld_tasks.available_actions(db, user, task, handler))
            )
    return target


def _target(
    db: Session,
    user: User,
    selection: LedgerBulkSelection,
    item_id: int,
    *,
    action: BulkAction | None = None,
) -> _Target | None:
    if selection.kind == "record":
        return _record_target(db, user, item_id)
    return _post_target(db, user, item_id, selection.department, action)


def bulk_options(db: Session, user: User, payload: LedgerBulkSelection) -> LedgerBulkOptions:
    allowed: set[BulkAction] = set()
    for item_id in dict.fromkeys(payload.ids):
        target = _target(db, user, payload, item_id)
        if target is not None:
            allowed.update(target.actions())
    return LedgerBulkOptions(actions=[action for action in _ACTIONS if action in allowed])


def _skip_reason(db: Session, target: _Target, action: BulkAction) -> BulkReason | None:
    if action in target.actions():
        if action == "complete":
            if target.records:
                opened = target.record_opened
            else:
                assert target.delivery is not None
                opened = (
                    db.scalar(
                        select(PostView.id)
                        .where(
                            PostView.delivery_id == target.delivery.id, PostView.book_id.is_(None)
                        )
                        .limit(1)
                    )
                    is not None
                )
            if not opened:
                return "open_required"
        return None
    if (
        (action in ("read", "unread") and (target.records or target.delivery is not None))
        or (action in ("archive", "restore") and target.personal_archive_allowed)
        or (action == "complete" and target.records)
        or (
            action == "complete"
            and target.delivery is not None
            and target.delivery.done_at is not None
        )
    ):
        return "no_change"
    return "not_permitted"


def _apply(db: Session, user: User, target: _Target, action: BulkAction) -> None:
    records, post = target.records, target.post
    match action:
        case "read" | "unread":
            if (
                post is not None
                and post.source_book_id is not None
                and target.delivery is not None
                and target.delivery.legacy_id is not None
            ):
                records = (db.get_one(BookRecipient, target.delivery.legacy_id),)
            if records:
                read_at = utcnow() if action == "read" else None
                for record in records:
                    visibility.clear_mirror_read_override(db, record)
                    record_pref = visibility.record_preference(db, record.id)
                    record_pref.read_overridden = True
                    record_pref.read_at = read_at
            else:
                assert post is not None
                post_pref = visibility.post_preference(db, user.id, post.id)
                post_pref.read_overridden = True
                post_pref.read_at = utcnow() if action == "read" else None
        case "archive" | "restore":
            if records:
                for record in records:
                    visibility.set_record_archive(db, record, action == "archive")
            else:
                assert post is not None
                visibility.set_post_archive(db, user.id, post, target.delivery, action == "archive")
        case "complete" | "archive_department" | "restore_department":
            if records:
                from app.services import book_post_legacy

                for record in records:
                    if record.done_at is None:
                        record.done_at = (
                            book_post_legacy.mirror_done(db, user, record, True) or utcnow()
                        )
            elif action == "complete" and target.independently_completable:
                from app.services import book_post_activity

                assert post is not None
                book_post_activity.done(db, user, post, True)
            else:
                transition: TaskAction = (
                    "archive"
                    if action == "archive_department"
                    else "restore"
                    if action == "restore_department"
                    else "complete"
                )
                for entry in target.shared:
                    if transition in entry.actions:
                        ld_tasks.apply_action(
                            db, user, entry.task, transition, handler=entry.handler
                        )


def bulk(db: Session, user: User, payload: LedgerBulkRequest) -> LedgerBulkResult:
    changed: list[int] = []
    skipped: list[LedgerBulkSkip] = []
    for item_id in dict.fromkeys(payload.ids):
        target = _target(db, user, payload, item_id, action=payload.action)
        reason: BulkReason | None = (
            "unavailable" if target is None else _skip_reason(db, target, payload.action)
        )
        if reason is not None:
            skipped.append(LedgerBulkSkip(id=item_id, reason=reason))
        else:
            assert target is not None
            _apply(db, user, target, payload.action)
            changed.append(item_id)
    return LedgerBulkResult(changed=changed, skipped=skipped)
