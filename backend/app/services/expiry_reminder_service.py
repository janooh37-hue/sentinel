"""Daily Web Push reminders for document expiry milestones.

At most one push per user with ``expiry.view``, counts only (no names), and
only on days when a document reaches 30, 14, 7 or 0 days left or a follow-up
reaches exactly 14 days without news.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass
from datetime import UTC, date, datetime
from pathlib import Path

from sqlalchemy import delete, select
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session

from app.config import get_settings
from app.core.clock import ORGANIZATION_TIMEZONE
from app.db.models import Employee, ExpiryFollowup, PushSent, User
from app.schemas.employee import WORKING_STATUSES
from app.services import expiry_board_service, perm_service, push_service

log = logging.getLogger(__name__)

_TITLE = "GSSG Manager"
_URL = "/expiry?view=board"
_THRESHOLD_DAYS = frozenset({30, 14, 7, 0})
_FOLLOWUP_NEWS_DAYS = 14
_SENT_KIND = "expiry"


@dataclass(frozen=True)
class ExpiryReminderResult:
    sent: int
    failed: int
    documents: int
    followups: int


def recipients(db: Session) -> list[User]:
    """Return active users currently allowed to view expiry."""
    active_users = list(db.scalars(select(User).where(User.status == "active").order_by(User.id)))
    return [user for user in active_users if perm_service.has_capability(db, user, "expiry.view")]


def _local_date(stamp: datetime) -> date:
    return stamp.replace(tzinfo=UTC).astimezone(ORGANIZATION_TIMEZONE).date()


def _trigger_counts(db: Session, today: date) -> tuple[int, int]:
    employees = list(db.scalars(select(Employee).where(Employee.status.in_(WORKING_STATUSES))))
    by_id = {employee.id: employee for employee in employees}
    documents = 0
    for employee in employees:
        for expiry in (employee.uae_id_expiry, employee.passport_expiry):
            if expiry is not None and (expiry - today).days in _THRESHOLD_DAYS:
                documents += 1
    followups = 0
    for row in db.scalars(
        select(ExpiryFollowup).where(
            ExpiryFollowup.closed_at.is_(None), ExpiryFollowup.stage != "needs_action"
        )
    ):
        record_employee = by_id.get(row.employee_id)
        if record_employee is None:
            continue
        current = (
            record_employee.uae_id_expiry
            if row.doc_type == "uae_id"
            else record_employee.passport_expiry
        )
        if current != row.expiry_date:
            continue
        if (today - _local_date(row.stage_since)).days == _FOLLOWUP_NEWS_DAYS:
            followups += 1
    return documents, followups


def _messages(documents: int, followups: int) -> dict[str, tuple[str, str]]:
    en, ar = ["Document expiry"], ["انتهاء صلاحية الوثائق"]
    if documents:
        en.append(f"30, 14 or 7 days left, or expiring today: {documents}")
        ar.append(f"الباقي عليها 30 أو 14 أو 7 أيام أو تنتهي اليوم: {documents}")
    if followups:
        en.append(f"Follow-ups without news for 14 days: {followups}")
        ar.append(f"المتابعات بلا جديد منذ 14 يومًا: {followups}")
    return {"en": (_TITLE, "\n".join(en)), "ar": (_TITLE, "\n".join(ar))}


def _retry_marker(claim: PushSent) -> Path:
    # Empty file, no message data. A replacement claim (even with a reused
    # SQLite row id) must never inherit permission to resend.
    stamp = claim.created_at.strftime("%Y%m%d%H%M%S%f")
    return get_settings().data_dir / "expiry-retries" / f"{claim.id}-{stamp}"


def _claim_for(db: Session, user_id: int, ref: str) -> PushSent | None:
    return db.scalar(select(PushSent).filter_by(user_id=user_id, kind=_SENT_KIND, ref=ref))


def _allow_retry(db: Session, user_id: int, ref: str) -> None:
    """Only a confirmed non-delivery may release a daily claim."""
    for _ in range(2):
        try:
            push_service.prune_sent(db, user_id, _SENT_KIND, set())
            return
        except OperationalError:
            db.rollback()
    # SQLite is still busy. Carry the release across scheduler sessions and
    # restarts without holding a database write lock during a network call.
    claim = _claim_for(db, user_id, ref)
    if claim is not None:
        marker = _retry_marker(claim)
        marker.parent.mkdir(exist_ok=True)
        marker.touch()
        log.error("expiry reminders: deferred release of claim %s", claim.id)


def _already_sent(db: Session, user_id: int, ref: str) -> bool:
    claim = _claim_for(db, user_id, ref)
    if claim is None:
        return False
    marker = _retry_marker(claim)
    if not marker.is_file():
        return True
    db.execute(
        delete(PushSent).filter_by(
            id=claim.id, created_at=claim.created_at, user_id=user_id, kind=_SENT_KIND, ref=ref
        )
    )
    db.commit()
    marker.unlink(missing_ok=True)
    return False


def send_due_reminders(db: Session, *, today: date) -> ExpiryReminderResult:
    """Send one count-only push per expiry-viewer on a threshold day, once a day."""
    # Follow every due document from today, so that its renewal is noticed later.
    expiry_board_service.sync_followups(db, today=today)
    documents, followups = _trigger_counts(db, today)
    if documents == 0 and followups == 0:
        return ExpiryReminderResult(sent=0, failed=0, documents=0, followups=0)
    messages = _messages(documents, followups)
    ref = today.isoformat()
    sent = 0
    failed = 0
    # A rollback expires ORM objects, including the next recipient.
    for user_id in [user.id for user in recipients(db)]:
        outcome = push_service.PushOutcome()
        claimed = False
        try:
            if _already_sent(db, user_id, ref):
                continue
            # Written first: whatever goes wrong after the push is out, it is not sent twice.
            push_service.mark_sent(db, user_id, _SENT_KIND, [ref])
            claimed = True
            outcome = push_service.deliver_to_user(db, user_id, messages, _URL, outcome=outcome)
        except Exception:
            db.rollback()
            log.exception("expiry reminders: push failed for user %s", user_id)
            if not claimed or outcome.started:
                failed += 1
                continue
            missed = True
        else:
            if outcome.delivered:
                sent += 1
                continue
            if outcome.uncertain:
                continue
            missed = bool(outcome.rejected or outcome.unreachable)
        try:
            _allow_retry(db, user_id, ref)
        except (OperationalError, OSError):
            db.rollback()
            log.exception("expiry reminders: cannot release claim for user %s", user_id)
            missed = True
        if missed:
            failed += 1
    return ExpiryReminderResult(sent=sent, failed=failed, documents=documents, followups=followups)


__all__ = ["ExpiryReminderResult", "recipients", "send_due_reminders"]
