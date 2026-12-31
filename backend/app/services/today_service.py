"""Today: existing work for the signed-in person plus their private reminders."""

from __future__ import annotations

import logging
from collections.abc import Callable
from datetime import date, timedelta
from urllib.parse import quote

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.errors import AppError, NotFoundError, ValidationFailedError
from app.core.clock import utcnow
from app.db.ld_org import LedgerDepartment
from app.db.ld_tasks import LedgerDepartmentTask
from app.db.models import BookPost, Employee, User, UserReminder
from app.schemas.today import (
    ReminderCreate,
    ReminderRead,
    ReminderUpdate,
    TodayItem,
    TodayItemKind,
    TodayRead,
    TodaySource,
)
from app.services import (
    book_service,
    ld_tasks,
    perm_service,
    portal_service,
    scan_inbox_service,
)
from app.services.expiry_service import compute_expiry

log = logging.getLogger(__name__)


def _today() -> date:
    return date.today()


def _source_sign(db: Session, user: User, today: date) -> list[TodayItem]:
    summary = book_service.approval_summary(db, user)
    waiting: tuple[tuple[TodayItemKind, int], ...] = (
        ("sign", summary.signature.count),
        ("review", summary.review.count),
    )
    return [
        TodayItem(
            id=f"{kind}:pending",
            kind=kind,
            link="/books/approvals",
            due_date=today,
            sort_date=today,
            count=count,
        )
        for kind, count in waiting
        if count > 0
    ]


def _source_returned(db: Session, user: User, today: date) -> list[TodayItem]:
    if not perm_service.can_open_papers(db, user):
        return []
    rows, _total = book_service.approval_log_sent(
        db, user=user, status="returned", sort="newest", limit=20, offset=0
    )
    items: list[TodayItem] = []
    for row in rows:
        items.append(
            TodayItem(
                id=f"returned:{row.book_id}",
                kind="returned",
                title=row.subject or row.ref_number,
                link=f"/books/{row.book_id}",
                sort_date=today,
                book_id=row.book_id,
                ref=row.ref_number,
            )
        )
    return items


def _source_renewals(db: Session, user: User, today: date) -> list[TodayItem]:
    if not perm_service.has_capability(db, user, "expiry.view"):
        return []
    employees = db.execute(
        select(
            Employee.id,
            Employee.name_en,
            Employee.name_ar,
            Employee.status,
            Employee.uae_id_expiry,
            Employee.passport_expiry,
        )
    ).all()
    return [
        TodayItem(
            id=f"renewal:{row.employee_id}:{row.doc_type}",
            kind="renewal",
            title=row.name_en,
            title_ar=row.name_ar,
            subtitle=row.doc_type,
            link="/expiry",
            due_date=row.expiry_date,
            sort_date=row.expiry_date,
            employee_id=row.employee_id,
            count=row.days_remaining,
        )
        for row in compute_expiry(employees, today=today, within=30)
    ]


def _source_scans(db: Session, user: User, today: date) -> list[TodayItem]:
    if not perm_service.has_capability(db, user, "documents.scan"):
        return []
    counts = scan_inbox_service.counts(db, owner_user_id=user.id)
    total = counts["total"]
    if total <= 0:
        return []
    return [
        TodayItem(
            id="scan:waiting",
            kind="scan",
            link="/scan-inbox",
            due_date=today,
            sort_date=today,
            count=total,
        )
    ]


def _source_tasks(db: Session, user: User, today: date) -> list[TodayItem]:
    if not perm_service.has_capability(db, user, "books.ledger"):
        return []
    rows = db.execute(
        select(LedgerDepartmentTask, BookPost, LedgerDepartment)
        .join(BookPost, BookPost.id == LedgerDepartmentTask.latest_post_id)
        .outerjoin(LedgerDepartment, LedgerDepartment.key == LedgerDepartmentTask.department)
        .where(LedgerDepartmentTask.handler_id == user.id)
        .where(LedgerDepartmentTask.state.in_(("assigned", "in_progress")))
        .where(LedgerDepartmentTask.completed_at.is_(None))
        .where(LedgerDepartmentTask.archived_at.is_(None))
        .order_by(BookPost.updated_at.desc())
        .limit(20)
    ).all()
    items: list[TodayItem] = []
    for task, post, department in rows:
        if ld_tasks.authorized_post(db, user, post.id) is None:
            continue
        items.append(
            TodayItem(
                id=f"task:{task.root_id}:{task.department}",
                kind="task",
                title=post.subject,
                subtitle=department.name_en if department else task.department,
                subtitle_ar=department.name_ar if department else None,
                # Only the post itself has the buttons that finish the task.
                link=f"/ledger?tab=books&box=inbox&post={post.id}&department={quote(task.department)}",
                sort_date=today,
                book_id=post.source_book_id,
            )
        )
    return items


def _source_requests(db: Session, user: User, today: date) -> list[TodayItem]:
    if not perm_service.has_capability(db, user, "portal.manage"):
        return []
    count = portal_service.pending_count(db)
    if count <= 0:
        return []
    return [
        TodayItem(
            id="request:pending",
            kind="request",
            link="/employee-requests",
            due_date=today,
            sort_date=today,
            count=count,
        )
    ]


_SOURCES: tuple[tuple[str, Callable[[Session, User, date], list[TodayItem]]], ...] = (
    ("sign", _source_sign),
    ("returned", _source_returned),
    ("renewals", _source_renewals),
    ("scans", _source_scans),
    ("tasks", _source_tasks),
    ("requests", _source_requests),
)


def _reminder_read(row: UserReminder) -> ReminderRead:
    effective = row.snoozed_until or row.due_date
    return ReminderRead(
        id=row.id,
        text=row.text,
        due_date=row.due_date,
        snoozed_until=row.snoozed_until,
        effective_date=effective,
        done_at=row.done_at,
        link_kind=row.link_kind,
        link_id=row.link_id,
        created_at=row.created_at,
    )


def _list_reminders(db: Session, user: User) -> list[ReminderRead]:
    rows = db.scalars(
        select(UserReminder)
        .where(UserReminder.owner_user_id == user.id)
        .where(UserReminder.done_at.is_(None))
        .order_by(UserReminder.due_date, UserReminder.id)
    ).all()
    out = [_reminder_read(row) for row in rows]
    out.sort(key=lambda r: (r.effective_date, r.id))
    return out


def today(db: Session, user: User) -> TodayRead:
    today_date = _today()
    sources: list[TodaySource] = []
    for key, fn in _SOURCES:
        try:
            items = fn(db, user, today_date)
        except Exception as exc:  # one source failing must not hide the others
            db.rollback()
            log.exception("Today source %s failed", key)
            code = str(getattr(exc, "code", None) or type(exc).__name__)
            sources.append(TodaySource(key=key, ok=False, error_code=code, items=[]))
            continue
        items.sort(key=lambda item: (item.sort_date, item.id))
        sources.append(TodaySource(key=key, ok=True, items=items))
    return TodayRead(sources=sources, reminders=_list_reminders(db, user))


def _check_link(db: Session, user: User, link_kind: str, link_id: str) -> None:
    if link_kind == "employee":
        if not perm_service.has_capability(db, user, "employees.view"):
            raise NotFoundError("LINK_NOT_FOUND", "Linked item not found")
        if db.get(Employee, link_id) is None:
            raise NotFoundError("LINK_NOT_FOUND", "Linked item not found")
        return
    if link_kind == "book":
        if not perm_service.can_open_papers(db, user):
            raise NotFoundError("LINK_NOT_FOUND", "Linked item not found")
        try:
            book_id = int(link_id)
            book = book_service.get_book(db, book_id)
            book_service.resolve_book_read_access(db, user, book)
        except (AppError, ValueError):
            raise NotFoundError("LINK_NOT_FOUND", "Linked item not found") from None
        return
    raise ValidationFailedError("LINK_KIND", "Unknown link type")


def create_reminder(db: Session, user: User, body: ReminderCreate) -> ReminderRead:
    text = body.text.strip()
    if not text:
        raise ValidationFailedError("REMINDER_TEXT", "Write the reminder first.")
    if body.link_kind is not None and body.link_id is not None:
        _check_link(db, user, body.link_kind, body.link_id)
    now = utcnow()
    row = UserReminder(
        owner_user_id=user.id,
        text=text,
        due_date=body.due_date,
        link_kind=body.link_kind,
        link_id=body.link_id,
        created_at=now,
        updated_at=now,
    )
    db.add(row)
    db.commit()
    db.refresh(row)
    return _reminder_read(row)


def _owned_reminder(db: Session, user: User, reminder_id: int) -> UserReminder:
    row = db.get(UserReminder, reminder_id)
    if row is None or row.owner_user_id != user.id:
        raise NotFoundError("REMINDER_NOT_FOUND", "Reminder not found")
    return row


def update_reminder(
    db: Session, user: User, reminder_id: int, body: ReminderUpdate
) -> ReminderRead:
    row = _owned_reminder(db, user, reminder_id)
    now = utcnow()
    if body.done is not None:
        row.done_at = now if body.done else None
    if body.snooze_until is not None:
        row.snoozed_until = body.snooze_until
    elif body.snooze_days is not None:
        row.snoozed_until = _today() + timedelta(days=body.snooze_days)
    row.updated_at = now
    db.commit()
    db.refresh(row)
    return _reminder_read(row)


def delete_reminder(db: Session, user: User, reminder_id: int) -> None:
    row = _owned_reminder(db, user, reminder_id)
    db.delete(row)
    db.commit()


__all__ = [
    "create_reminder",
    "delete_reminder",
    "today",
    "update_reminder",
]
