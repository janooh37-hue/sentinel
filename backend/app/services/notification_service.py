"""Per-user notification counts — the shared seam behind the SSE stream
(Phase 4) and Web Push (Phase 5). Pure, read-only over (db, user).

Future upgrade (NOT built): replace the stream's poll-and-diff with explicit
asyncio event hooks fired from book_service/scan_inbox_service/email_service so
the stream wakes in ≈0ms instead of on the next ~10s tick. Worth it only at
larger scale; for a handful of users the diff loop is correct + trivial.
"""

from __future__ import annotations

import re
from collections.abc import Collection
from dataclasses import dataclass
from datetime import UTC, date, datetime

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.core import leave_lifecycle
from app.core.scoped_roles import is_scoped_role
from app.db.models import Book, BookRecipient, Leave, User
from app.schemas.notifications import NotificationCounts
from app.services import (
    book_post_activity,
    book_send_service,
    book_service,
    feedback_service,
    inmate_statistics_service,
    ledger_service,
    notify_format,
    perm_service,
    portal_service,
    scan_inbox_service,
)


@dataclass(frozen=True)
class ActionableItem:
    """One owned, actionable item for Web Push — carries its own deep link."""

    kind: str  # Book, direct send, monthly report, scan, email or scan-back action.
    ref: str  # opaque, stable per-kind key, e.g. 'book:42'
    url: str  # frontend deep-link path the notification click navigates to
    label: str  # short human label (ref number / id) for the body text
    subject: str | None = None  # richer context for single-item bodies
    requester: str | None = None  # who submitted it / email sender
    preview: str | None = None  # short plain-text content preview (emails)
    attachments: int = 0  # attachment count, for the email body's "size" line
    confidential: bool = False
    requester_ar: str | None = None
    verdict: str | None = None
    is_report: bool = False


def inbox_item(
    book: Book,
    row: BookRecipient,
    sender_name: str | None,
    sender_name_ar: str | None = None,
) -> ActionableItem:
    """Direct-send push item, with record details only for general records."""
    confidential = book.confidentiality != "general"
    return ActionableItem(
        kind="inbox",
        ref=f"send:{row.id}",
        url=f"/books/{book.id}",
        label=book.ref_number,
        subject=None if confidential else book.subject,
        requester=None if confidential else sender_name,
        requester_ar=None if confidential else sender_name_ar,
        confidential=confidential,
    )


_TAG_RE = re.compile(r"<[^>]+>")
_WS_RE = re.compile(r"\s+")
_ADDR_RE = re.compile(r"\s*<[^>]*>\s*$")

MONTHLY_TASKS_URL = "/services/inmate_conduct_violations?mode=stats"


def _monthly_items(db: Session, user: User) -> list[ActionableItem]:
    """Monthly report stages selected for this user.

    Only an assignment pushes: an unowned preparation reminder belongs on the
    dashboard, not in everyone's notifications.
    """

    return [
        ActionableItem(
            kind="monthly_review" if stage == "review" else "monthly_approval",
            ref=f"inmate-month:{year}-{month:02d}:{stage}",
            url=f"{MONTHLY_TASKS_URL}&stats_month={year}-{month:02d}",
            label=f"{year}-{month:02d}",
        )
        for year, month, stage in inmate_statistics_service.assigned_stages(db, user)
    ]


def _phone_items(db: Session, user: User) -> list[ActionableItem]:
    """Employee phones the office must approve before their page opens.

    For everyone who may answer: the employee is locked out until one of them does.
    The number to compare is left out, so nobody approves without asking for it.
    """
    if not perm_service.has_capability(db, user, "portal.manage"):
        return []
    return [
        ActionableItem(
            kind="portal_phone",
            ref=f"portal-phone:{request_id}",
            url="/employee-requests",
            label=employee.id,
            requester=notify_format.employee_name(employee, "en"),
            requester_ar=notify_format.employee_name(employee, "ar"),
        )
        for request_id, employee in portal_service.waiting_phones(db)
    ]


def _email_preview(notes_html: str | None, limit: int = 140) -> str:
    """Flatten an email body's HTML to a single-line plain-text preview.

    Block tags become spaces so words don't run together; remaining tags are
    stripped and whitespace collapsed. Truncated on a word boundary with an
    ellipsis so the push body reads like a real mail preview.
    """
    if not notes_html:
        return ""
    text = re.sub(r"(?i)<\s*(br|/p|/div|/li|/tr|/h[1-6])\s*/?>", " ", notes_html)
    text = _WS_RE.sub(" ", _TAG_RE.sub("", text)).strip()
    if len(text) <= limit:
        return text
    cut = text[: limit + 1]
    sp = cut.rfind(" ")
    return (cut[:sp] if sp > limit * 0.6 else cut[:limit]).rstrip() + "…"


def _sender_name(counterparty: str | None) -> str:
    """Display name for a "Name <addr@host>" counterparty — the name if present,
    otherwise the bare address. Never the raw "Name <addr>" pair (too long)."""
    cp = (counterparty or "").strip()
    if not cp:
        return "Unknown sender"
    name = _ADDR_RE.sub("", cp).strip().strip('"')
    return name or cp


def actionable_items(
    db: Session, user: User, *, announced_emails: Collection[str] = ()
) -> list[ActionableItem]:
    """Per-user OWNED actionable items for Web Push, each with a deep link.

    Mirrors the *owned* categories ``relevant_counts`` exposes (approvals,
    scans, emails) plus ``scanback``, which ``relevant_counts`` no longer
    tracks (its count was dropped — nothing read it, and it cost an
    ``awaiting_scan`` query per connected user per SSE tick; this push path
    and its ``books.edit`` gate are unaffected) — returns the actual items
    (with ids) so the notifier pushes each one exactly once and the click
    deep-links to it. Org-wide
    **leaves** are intentionally excluded here: they have no owner, so a
    per-user push would ping every user about every leave. Leaves stay in the
    in-app bell via ``relevant_counts``.

    Approval-chain items are split by the user's role on the pending step so
    the copy is correct: ``approval`` (the signing manager → "sign") vs
    ``review`` (an advisory reviewer → "review"). Assignment to the step IS the
    authorization to act, so — unlike the books.approve-gated bell count — we
    notify every assignee, including reviewers who don't hold books.approve.

    ``announced_emails`` are refs already pushed: they are still returned, but
    without the preview only a new push would show.
    """
    items: list[ActionableItem] = []

    # Approval chain — books whose current pending step is assigned to this user.
    awaiting = book_service.list_awaiting(db, user_id=user.id)
    received = book_send_service.unread_received(db, user)
    decisions = book_service.unseen_decisions(db, user)
    user_ids = {book.submitted_by_user_id for book in awaiting if book.submitted_by_user_id}
    user_ids.update(row.sent_by_user_id for row, _ in received)
    user_ids.update(step.assignee_user_id for _, _, step in decisions)
    sender_names = book_service.resolve_names_by_ids(db, user_ids)
    sender_names_ar = book_service.resolve_names_ar_by_ids(db, user_ids)
    for book in awaiting:
        role = book_service.your_step_kind(book, user.id)
        # A Report's manager only reviews it — never "Signature needed".
        kind = "review" if role == "reviewer" or book_service.is_report(book) else "approval"
        subject = book.subject if book.confidentiality == "general" else None
        label = book.ref_number or subject or f"#{book.id}"
        submitter_id = book.submitted_by_user_id
        items.append(
            ActionableItem(
                kind,
                f"book:{book.id}",
                f"/books/{book.id}",
                label,
                subject=subject,
                requester=sender_names.get(submitter_id) if submitter_id is not None else None,
                requester_ar=(
                    sender_names_ar.get(submitter_id) if submitter_id is not None else None
                ),
            )
        )

    for book, _, step in decisions:
        items.append(
            ActionableItem(
                kind="decision",
                # Reopening reuses the step row; the verdict time keeps a later
                # decision from matching the earlier one's push_sent entry.
                ref=f"decision:{step.id}:{step.decided_at:%Y%m%dT%H%M%S%f}",
                url=f"/books/{book.id}",
                label=book.ref_number,
                subject=book.subject if book.confidentiality == "general" else None,
                requester=sender_names.get(step.assignee_user_id),
                requester_ar=sender_names_ar.get(step.assignee_user_id),
                verdict=step.state,
                is_report=book_service.is_report(book),
            )
        )

    # Scans — owned inbox items needing action (matches counts()'s "total").
    for state in ("awaiting_confirmation", "unrouted"):
        for s in scan_inbox_service.list_items(db, owner_user_id=user.id, state=state):
            items.append(ActionableItem("scan", f"scan:{s.id}", "/scan-inbox", f"#{s.id}"))

    # Emails — unread received mail in this user's mailbox. Carry the sender,
    # subject, a content preview and attachment count so the push body says
    # what the mail actually is, not just "1 unread email". Someone without the
    # Email tab can keep an old mailbox, but never hears from it.
    can_read_email = perm_service.has_capability(db, user, "ledger.view")
    for e in ledger_service.unread_emails(db, owner_user_id=user.id) if can_read_email else ():
        items.append(
            ActionableItem(
                "email",
                f"email:{e.id}",
                f"/ledger/email?mail={e.id}",
                f"#{e.id}",
                subject=e.subject,
                requester=_sender_name(e.counterparty),
                preview=(
                    None if f"email:{e.id}" in announced_emails else _email_preview(e.notes_html)
                ),
                attachments=len(e.attachment_paths or []),
            )
        )

    # Stranded scan-backs — match the endpoint/navigation conjunction: only
    # users who can both reach Records and edit can act on this push.
    if perm_service.has_capability(db, user, "books.view") and perm_service.has_capability(
        db, user, "books.edit"
    ):
        for book in book_service.list_awaiting_scan(db, user_id=user.id, user=user):
            items.append(
                ActionableItem(
                    "scanback",
                    f"book:{book.id}",
                    f"/books/{book.id}",
                    book.ref_number or f"#{book.id}",
                    subject=book.subject if book.confidentiality == "general" else None,
                )
            )

    items.extend(
        inbox_item(
            book,
            row,
            sender_names.get(row.sent_by_user_id),
            sender_names_ar.get(row.sent_by_user_id),
        )
        for row, book in received
    )

    items.extend(_monthly_items(db, user))
    items.extend(_phone_items(db, user))
    return items


def _leaves_needing_action(db: Session, today_iso: str) -> int:
    """Count live leaves where ``leave_lifecycle.needs_action`` holds.

    needs_action reads the end date only as "overdue or not", so rows are
    counted per (type, status, overdue) and one end date judges each group.
    """
    overdue = Leave.end_date < date.fromisoformat(today_iso)
    groups = db.execute(
        select(Leave.leave_type, Leave.status, func.min(Leave.end_date), func.count())
        .where(Leave.deleted_at.is_(None))
        .group_by(Leave.leave_type, Leave.status, overdue)
    ).all()
    return sum(
        n
        for leave_type, status, end_date, n in groups
        if leave_lifecycle.needs_action(leave_type, status, str(end_date), today_iso)
    )


def leaves_needing_action(db: Session) -> int:
    """Return the org-wide leave-action count.

    Exposed so the scheduler can compute this ONCE per tick and share the
    result across all per-user ``relevant_counts`` calls, avoiding repeated
    full-table leave pages when there are many active users.
    """
    return _leaves_needing_action(db, datetime.now(UTC).date().isoformat())


def relevant_counts(
    db: Session,
    user: User,
    *,
    precomputed_leaves: int | None = None,
) -> NotificationCounts:
    """Compute per-user notification counts from existing queries.

    - approvals: books whose current pending step is assigned to this user.
    - leaves:    org-wide leave rows that need someone's action (pending requests,
                 overdue awaiting-return). No per-user filter — leaves have no owner.
                 Pass ``precomputed_leaves`` to reuse a value computed earlier in
                 the same tick (avoids repeating the org-wide paging per user).
    - scans:     scan-inbox items owned by this user (awaiting_confirmation + unrouted).
    - emails:    unread incoming email in this user's mailbox.
    - inbox:     unread active direct sends on records this user can open.
    - feedback_mine:  this user's Feedback submissions with an unread Reply or status change.
    - feedback_inbox: unread Feedback inbox submissions; 0 without ``feedback.manage``.
    - portal_phones:  employee phones awaiting approval; 0 without ``portal.manage``.

    This is the Phase 5 contract: Phase 5 Web Push calls the same function.
    Keep it pure (no side effects, no request objects).
    """
    today_iso = datetime.now(UTC).date().isoformat()
    # A reviewer's pending step is always actionable (late advisory feedback
    # included); a signer's pending step only counts with signing capability
    # — without it the bell row is hidden, so a non-zero count would be
    # misleading (SSE/push firing for an action the user can't take).
    can_sign = perm_service.has_capability(db, user, "books.approve")
    approvals = book_service.awaiting_count(db, user_id=user.id, reviewer_only=not can_sign)
    scans = scan_inbox_service.counts(db, owner_user_id=user.id)["total"]
    emails = (
        ledger_service.unread_email_count(db, owner_user_id=user.id)
        if perm_service.has_capability(db, user, "ledger.view")
        else 0
    )
    leaves = (
        precomputed_leaves
        if precomputed_leaves is not None
        else _leaves_needing_action(db, today_iso)
    )
    monthly = _monthly_items(db, user)
    feedback_mine, feedback_inbox = feedback_service.bell_counts(db, user)
    return NotificationCounts(
        approvals=approvals,
        decisions=book_service.unseen_decision_count(db, user),
        leaves=leaves,
        scans=scans,
        emails=emails,
        inbox=book_send_service.unread_received_count(db, user),
        book_post=(
            book_post_activity.unseen_notice_count(db, user)
            if not is_scoped_role(user) and perm_service.has_capability(db, user, "books.ledger")
            else 0
        ),
        monthly_reviews=sum(item.kind == "monthly_review" for item in monthly),
        monthly_approvals=sum(item.kind == "monthly_approval" for item in monthly),
        feedback_mine=feedback_mine,
        feedback_inbox=feedback_inbox,
        portal_phones=len(_phone_items(db, user)),
    )
