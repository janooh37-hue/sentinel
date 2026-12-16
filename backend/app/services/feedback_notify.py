"""Web Push for App feedback (in-app bell counts live in ``notification_service``).

Feedback is never sent by WhatsApp or SMS. A push names only the submission's
ref and kind (plus the new Feedback status for the Submitter): never its
summary, body or any message text, because a lock screen is not private.
Disabled users and the person who acted are never pushed.
"""

from __future__ import annotations

import logging
from typing import Final, Literal

from fastapi import BackgroundTasks
from sqlalchemy import Connection, Engine, select
from sqlalchemy.orm import Session

from app.core.feedback import FEEDBACK_MANAGE_CAP, feedback_ref
from app.db.models import FeedbackSubmission, User
from app.services import perm_service, push_service

OwnerEvent = Literal["new", "reply", "reopen", "withdraw"]
SubmitterEvent = Literal["reply", "status"]

log = logging.getLogger(__name__)

_TITLE: Final[str] = "GSSG Manager"
_FIRST_STRONG_ISOLATE = "\u2068"
_POP_DIRECTIONAL_ISOLATE = "\u2069"

#: (English, Arabic) labels, matching ``feedback.kind.*`` in the frontend locales.
KIND_LABELS: Final[dict[str, tuple[str, str]]] = {
    "problem": ("Problem", "مشكلة"),
    "improvement": ("Improvement", "تحسين"),
    "help_question": ("Help question", "استفسار"),
}
#: Matching ``feedback.status.*``.
STATUS_LABELS: Final[dict[str, tuple[str, str]]] = {
    "received": ("Received", "مستلمة"),
    "waiting_for_reply": ("Waiting for your reply", "بانتظار ردّك"),
    "planned": ("Planned", "مخطط لها"),
    "awaiting_rollout": ("Awaiting rollout", "بانتظار تحديث التطبيق"),
    "resolved": ("Resolved", "تم حلّها"),
    "closed": ("Closed", "مغلقة"),
}
#: Matching ``feedback.closure.*``.
CLOSURE_LABELS: Final[dict[str, tuple[str, str]]] = {
    "already_available": ("Already available", "الميزة متاحة حاليًا"),
    "not_planned": ("Not planned", "غير مخطط لها"),
    "not_about_the_app": ("Not about the app", "لا تتعلق بالتطبيق"),
    "withdrawn": ("Withdrawn", "مسحوبة"),
}
_OWNER_HEADLINES: Final[dict[OwnerEvent, tuple[str, str]]] = {
    "new": ("New feedback", "ملاحظة جديدة"),
    "reply": ("New message on feedback", "رسالة جديدة بخصوص ملاحظة"),
    "reopen": ("Feedback reopened", "أُعيد فتح ملاحظة"),
    "withdraw": ("Feedback withdrawn", "سُحبت ملاحظة"),
}


def _isolate(value: str) -> str:
    return f"{_FIRST_STRONG_ISOLATE}{value}{_POP_DIRECTIONAL_ISOLATE}"


def _ref_line(row: FeedbackSubmission) -> tuple[str, str]:
    ref = _isolate(feedback_ref(row.id))
    kind_en, kind_ar = KIND_LABELS[row.kind]
    return f"{ref} · {kind_en}", f"{ref} · {kind_ar}"


def owner_messages(row: FeedbackSubmission, event: OwnerEvent) -> dict[str, tuple[str, str]]:
    head_en, head_ar = _OWNER_HEADLINES[event]
    line_en, line_ar = _ref_line(row)
    return {"en": (_TITLE, f"{head_en}\n{line_en}"), "ar": (_TITLE, f"{head_ar}\n{line_ar}")}


def submitter_messages(
    row: FeedbackSubmission, event: SubmitterEvent
) -> dict[str, tuple[str, str]]:
    line_en, line_ar = _ref_line(row)
    if event == "reply":
        head_en, head_ar = "New reply to your feedback", "ردّ جديد على ملاحظتك"
    else:
        status_en, status_ar = STATUS_LABELS[row.status]
        if row.closure_reason is not None:
            reason_en, reason_ar = CLOSURE_LABELS[row.closure_reason]
            status_en, status_ar = f"{status_en} · {reason_en}", f"{status_ar} · {reason_ar}"
        head_en = f"Update on your feedback: {status_en}"
        head_ar = f"تحديث على ملاحظتك: {status_ar}"
    return {"en": (_TITLE, f"{head_en}\n{line_en}"), "ar": (_TITLE, f"{head_ar}\n{line_ar}")}


def active_owners(db: Session) -> list[User]:
    """Active users holding ``feedback.manage`` (disabled accounts never qualify)."""
    users = db.scalars(select(User).where(User.status == "active").order_by(User.id))
    return [user for user in users if perm_service.has_capability(db, user, FEEDBACK_MANAGE_CAP)]


def _send(db: Session, user_id: int, messages: dict[str, tuple[str, str]], url: str) -> None:
    # A push failure must not prevent delivery to the other recipients.
    try:
        push_service.send_to_user(db, user_id, messages, url, feedback=True)
    except Exception:
        db.rollback()
        log.warning("Feedback push failed for user %s", user_id)


def _deliver_to_owners(
    bind: Engine | Connection, actor_id: int, messages: dict[str, tuple[str, str]], url: str
) -> None:
    with Session(bind=bind, expire_on_commit=False) as db:
        for owner in active_owners(db):
            if owner.id != actor_id:
                _send(db, owner.id, messages, url)


def _deliver_to_submitter(
    bind: Engine | Connection, submitter_id: int, messages: dict[str, tuple[str, str]], url: str
) -> None:
    with Session(bind=bind) as db:
        submitter = db.get(User, submitter_id)
        if submitter is not None and submitter.status == "active":
            _send(db, submitter_id, messages, url)


def notify_owners(
    db: Session,
    row: FeedbackSubmission,
    event: OwnerEvent,
    *,
    actor: User,
    tasks: BackgroundTasks,
) -> None:
    tasks.add_task(
        _deliver_to_owners,
        db.get_bind(),
        actor.id,
        owner_messages(row, event),
        f"/feedback-inbox/{row.id}",
    )


def notify_submitter(
    db: Session,
    row: FeedbackSubmission,
    event: SubmitterEvent,
    *,
    actor: User,
    tasks: BackgroundTasks,
) -> None:
    if row.submitter_user_id != actor.id:
        tasks.add_task(
            _deliver_to_submitter,
            db.get_bind(),
            row.submitter_user_id,
            submitter_messages(row, event),
            f"/feedback/{row.id}",
        )
