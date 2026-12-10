"""App feedback: Feedback submissions, their timeline, Related submissions, briefs.

Plan: ``mockups/plan/in-app-feedback.md``; vocabulary: CONTEXT.md "App
feedback"; storage: ADR 0012. Submitter functions (``*_mine``) only ever load
the caller's own rows and answer 404 for anything else. Owner functions assume
the route already required ``feedback.manage``.
"""

from __future__ import annotations

import re
from collections.abc import Collection
from datetime import datetime

from sqlalchemy import ColumnElement, and_, case, delete, func, or_, select
from sqlalchemy.orm import Session

from app.api.errors import AppError
from app.core import git_info
from app.core.clock import utcnow
from app.core.feedback import (
    FEEDBACK_MANAGE_CAP,
    OWNER_CLOSURE_REASONS,
    PATH_MAX,
    REOPEN_FROM,
    SUBMITTER_CLOSURE_REASON,
    SUBMITTER_PUSH_STATUSES,
    USER_AGENT_MAX,
    WITHDRAW_FROM,
    feedback_ref,
    route_pattern,
)
from app.db.models import (
    FeedbackBrief,
    FeedbackEvent,
    FeedbackRelation,
    FeedbackSubmission,
    User,
)
from app.schemas.feedback import (
    FeedbackBriefCreate,
    FeedbackBriefRead,
    FeedbackContextRead,
    FeedbackCreate,
    FeedbackInboxDetail,
    FeedbackInboxEvent,
    FeedbackInboxItem,
    FeedbackInboxPage,
    FeedbackMineDetail,
    FeedbackMineEvent,
    FeedbackMineItem,
    FeedbackOwnerMessageCreate,
    FeedbackRelatedRead,
    FeedbackStatusChange,
)
from app.services import book_service, feedback_notify, perm_service

_S = FeedbackSubmission
_REF = re.compile(r"^(?:fb-?)?0*(\d{1,9})$", re.IGNORECASE)


def _not_found() -> AppError:
    return AppError("FEEDBACK_NOT_FOUND", "Feedback submission not found.", http_status=404)


# ─── Unread ────────────────────────────────────────────────────────────────────


def mine_unread_clause() -> ColumnElement[bool]:
    """A Reply or status change the Submitter has not opened since."""
    return and_(
        _S.submitter_activity_at.is_not(None),
        or_(_S.submitter_seen_at.is_(None), _S.submitter_activity_at > _S.submitter_seen_at),
    )


def owner_unread_clause() -> ColumnElement[bool]:
    """New, or a Submitter message or reopen the owner has not opened since."""
    return or_(_S.owner_seen_at.is_(None), _S.owner_activity_at > _S.owner_seen_at)


def _mine_unread(row: FeedbackSubmission) -> bool:
    activity, seen = row.submitter_activity_at, row.submitter_seen_at
    return activity is not None and (seen is None or activity > seen)


def _owner_unread(row: FeedbackSubmission) -> bool:
    seen = row.owner_seen_at
    return seen is None or row.owner_activity_at > seen


def mine_unread_count(db: Session, user: User) -> int:
    return (
        db.scalar(select(func.count()).where(_S.submitter_user_id == user.id, mine_unread_clause()))
        or 0
    )


def inbox_unread_count(db: Session) -> int:
    return db.scalar(select(func.count()).where(owner_unread_clause())) or 0


def bell_counts(db: Session, user: User) -> tuple[int, int]:
    """``(feedback_mine, feedback_inbox)``; the inbox count is 0 without ``feedback.manage``."""
    inbox = (
        inbox_unread_count(db) if perm_service.has_capability(db, user, FEEDBACK_MANAGE_CAP) else 0
    )
    return mine_unread_count(db, user), inbox


# ─── Loading ───────────────────────────────────────────────────────────────────


def _own(db: Session, user: User, submission_id: int) -> FeedbackSubmission:
    row = db.get(_S, submission_id)
    if row is None or row.submitter_user_id != user.id:
        raise _not_found()
    return row


def _any(db: Session, submission_id: int) -> FeedbackSubmission:
    row = db.get(_S, submission_id)
    if row is None:
        raise _not_found()
    return row


def _related_ids(db: Session, ids: Collection[int]) -> dict[int, list[int]]:
    if not ids:
        return {}
    out: dict[int, list[int]] = {}
    pairs = db.execute(
        select(FeedbackRelation.low_id, FeedbackRelation.high_id)
        .where(or_(FeedbackRelation.low_id.in_(ids), FeedbackRelation.high_id.in_(ids)))
        .order_by(FeedbackRelation.id)
    ).all()
    for low, high in pairs:
        out.setdefault(low, []).append(high)
        out.setdefault(high, []).append(low)
    return out


def _event(
    db: Session,
    row: FeedbackSubmission,
    kind: str,
    actor: User,
    now: datetime,
    *,
    body: str | None = None,
    link_path: str | None = None,
) -> None:
    db.add(
        FeedbackEvent(
            submission_id=row.id,
            kind=kind,
            actor_user_id=actor.id,
            body=body,
            link_path=link_path,
            created_at=now,
        )
    )


def _set_status(
    db: Session,
    row: FeedbackSubmission,
    status: str,
    closure_reason: str | None,
    actor: User,
    now: datetime,
) -> None:
    db.add(
        FeedbackEvent(
            submission_id=row.id,
            kind="status_change",
            actor_user_id=actor.id,
            from_status=row.status,
            to_status=status,
            closure_reason=closure_reason,
            created_at=now,
        )
    )
    row.status = status
    row.closure_reason = closure_reason


# ─── Submitter ─────────────────────────────────────────────────────────────────


def create(
    db: Session, user: User, data: FeedbackCreate, *, user_agent: str | None
) -> FeedbackSubmission:
    now = utcnow()
    row = FeedbackSubmission(
        submitter_user_id=user.id,
        kind=data.kind,
        summary=data.summary,
        body=data.body,
        # Only a Problem can stop someone's work.
        stops_work=data.stops_work and data.kind == "problem",
        status="received",
        route_pattern=route_pattern(data.route_pattern)[:PATH_MAX],
        ui_language=data.ui_language,
        viewport=data.viewport,
        crash_report_id=data.crash_report_id,
        error_message=data.error_message,
        app_commit=git_info.app_commit(),
        user_agent=(user_agent or "")[:USER_AGENT_MAX] or None,
        created_at=now,
        activity_at=now,
        submitter_seen_at=now,
        owner_activity_at=now,
    )
    db.add(row)
    db.commit()
    db.refresh(row)
    feedback_notify.notify_owners(db, row, "new", actor=user)
    return row


def list_mine(db: Session, user: User) -> list[FeedbackMineItem]:
    rows = db.scalars(
        select(_S)
        .where(_S.submitter_user_id == user.id)
        .order_by(_S.activity_at.desc(), _S.id.desc())
    ).all()
    related = _related_ids(db, [row.id for row in rows])
    return [_mine_item(row, tracked=row.id in related) for row in rows]


def get_mine(db: Session, user: User, submission_id: int) -> FeedbackMineDetail:
    row = _own(db, user, submission_id)
    row.submitter_seen_at = utcnow()
    db.commit()
    return mine_detail(db, row)


def reply_mine(db: Session, user: User, submission_id: int, body: str) -> FeedbackMineDetail:
    row = _own(db, user, submission_id)
    if row.status in REOPEN_FROM:
        raise AppError(
            "FEEDBACK_NOT_OPEN",
            "This feedback is resolved or closed; reopen it to add a message.",
            http_status=409,
        )
    now = utcnow()
    _event(db, row, "submitter", user, now, body=body)
    if row.status == "waiting_for_reply":
        _set_status(db, row, "received", None, user, now)
    row.activity_at = row.owner_activity_at = row.submitter_seen_at = now
    db.commit()
    feedback_notify.notify_owners(db, row, "reply", actor=user)
    return mine_detail(db, row)


def withdraw_mine(db: Session, user: User, submission_id: int) -> FeedbackMineDetail:
    row = _own(db, user, submission_id)
    if row.status not in WITHDRAW_FROM:
        raise AppError(
            "FEEDBACK_CANNOT_WITHDRAW",
            "Only feedback that is received, waiting for your reply or planned can be withdrawn.",
            http_status=409,
        )
    now = utcnow()
    _set_status(db, row, "closed", SUBMITTER_CLOSURE_REASON, user, now)
    row.activity_at = row.submitter_seen_at = now
    db.commit()
    feedback_notify.notify_owners(db, row, "withdraw", actor=user)
    return mine_detail(db, row)


def reopen_mine(db: Session, user: User, submission_id: int, body: str) -> FeedbackMineDetail:
    row = _own(db, user, submission_id)
    if row.status not in REOPEN_FROM:
        raise AppError(
            "FEEDBACK_CANNOT_REOPEN",
            "Only resolved or closed feedback can be reopened.",
            http_status=409,
        )
    now = utcnow()
    _set_status(db, row, "received", None, user, now)
    _event(db, row, "submitter", user, now, body=body)
    row.activity_at = row.owner_activity_at = row.submitter_seen_at = now
    db.commit()
    feedback_notify.notify_owners(db, row, "reopen", actor=user)
    return mine_detail(db, row)


def _mine_item(row: FeedbackSubmission, *, tracked: bool) -> FeedbackMineItem:
    return FeedbackMineItem(
        id=row.id,
        ref=feedback_ref(row.id),
        kind=row.kind,
        summary=row.summary,
        status=row.status,
        closure_reason=row.closure_reason,
        stops_work=row.stops_work,
        created_at=row.created_at,
        activity_at=row.activity_at,
        unread=_mine_unread(row),
        tracked_with_related=tracked,
    )


def mine_detail(db: Session, row: FeedbackSubmission) -> FeedbackMineDetail:
    """The Submitter's view: never Owner notes, briefs or which submission is related."""
    events = db.scalars(
        select(FeedbackEvent)
        .where(FeedbackEvent.submission_id == row.id, FeedbackEvent.kind != "owner_note")
        .order_by(FeedbackEvent.id)
    ).all()
    item = _mine_item(row, tracked=bool(_related_ids(db, [row.id])))
    return FeedbackMineDetail(
        **item.model_dump(),
        body=row.body,
        events=[
            FeedbackMineEvent(
                id=event.id,
                kind=event.kind,
                body=event.body,
                link_path=event.link_path,
                from_status=event.from_status,
                to_status=event.to_status,
                closure_reason=event.closure_reason,
                by_submitter=_by_submitter(row, event),
                created_at=event.created_at,
            )
            for event in events
        ],
        can_reply=row.status not in REOPEN_FROM,
        can_withdraw=row.status in WITHDRAW_FROM,
        can_reopen=row.status in REOPEN_FROM,
    )


def _by_submitter(row: FeedbackSubmission, event: FeedbackEvent) -> bool:
    if event.kind == "submitter":
        return True
    return event.kind == "status_change" and event.actor_user_id == row.submitter_user_id


# ─── Owner (Feedback inbox) ────────────────────────────────────────────────────


def list_inbox(
    db: Session,
    *,
    status: str | None = None,
    kind: str | None = None,
    unread: bool | None = None,
    q: str | None = None,
    route: str | None = None,
    limit: int = 200,
    offset: int = 0,
) -> FeedbackInboxPage:
    """Every submission, unread first, then newest activity."""
    stmt = select(_S)
    if status is not None:
        stmt = stmt.where(_S.status == status)
    if kind is not None:
        stmt = stmt.where(_S.kind == kind)
    if unread is not None:
        clause = owner_unread_clause()
        stmt = stmt.where(clause if unread else ~clause)
    if route:
        stmt = stmt.where(_S.route_pattern == route)
    text = (q or "").strip()
    if text:
        matches = [
            _S.summary.icontains(text, autoescape=True),
            _S.body.icontains(text, autoescape=True),
        ]
        ref = _REF.match(text)
        if ref is not None:
            matches.append(_S.id == int(ref.group(1)))
        stmt = stmt.where(or_(*matches))
    total = db.scalar(select(func.count()).select_from(stmt.subquery())) or 0
    rows = db.scalars(
        stmt.order_by(
            case((owner_unread_clause(), 0), else_=1), _S.activity_at.desc(), _S.id.desc()
        )
        .limit(limit)
        .offset(offset)
    ).all()
    user_ids = {row.submitter_user_id for row in rows}
    names = book_service.resolve_names_by_ids(db, user_ids)
    names_ar = book_service.resolve_names_ar_by_ids(db, user_ids)
    return FeedbackInboxPage(items=[_inbox_item(row, names, names_ar) for row in rows], total=total)


def _inbox_item(
    row: FeedbackSubmission, names: dict[int, str], names_ar: dict[int, str | None]
) -> FeedbackInboxItem:
    return FeedbackInboxItem(
        id=row.id,
        ref=feedback_ref(row.id),
        kind=row.kind,
        summary=row.summary,
        status=row.status,
        closure_reason=row.closure_reason,
        stops_work=row.stops_work,
        route_pattern=row.route_pattern,
        submitter_user_id=row.submitter_user_id,
        submitter_name=names.get(row.submitter_user_id),
        submitter_name_ar=names_ar.get(row.submitter_user_id),
        created_at=row.created_at,
        activity_at=row.activity_at,
        unread=_owner_unread(row),
    )


def inbox_detail(db: Session, row: FeedbackSubmission) -> FeedbackInboxDetail:
    events = db.scalars(
        select(FeedbackEvent)
        .where(FeedbackEvent.submission_id == row.id)
        .order_by(FeedbackEvent.id)
    ).all()
    user_ids = {row.submitter_user_id} | {
        event.actor_user_id for event in events if event.actor_user_id is not None
    }
    names = book_service.resolve_names_by_ids(db, user_ids)
    names_ar = book_service.resolve_names_ar_by_ids(db, user_ids)
    related_ids = _related_ids(db, [row.id]).get(row.id, [])
    related = (
        db.scalars(select(_S).where(_S.id.in_(related_ids)).order_by(_S.id)).all()
        if related_ids
        else []
    )
    briefs = db.scalars(
        select(FeedbackBrief)
        .where(FeedbackBrief.submission_id == row.id)
        .order_by(FeedbackBrief.id)
    ).all()
    return FeedbackInboxDetail(
        **_inbox_item(row, names, names_ar).model_dump(),
        body=row.body,
        context=FeedbackContextRead(
            route_pattern=row.route_pattern,
            ui_language=row.ui_language,
            viewport=row.viewport,
            crash_report_id=row.crash_report_id,
            error_message=row.error_message,
            app_commit=row.app_commit,
            user_agent=row.user_agent,
        ),
        events=[
            FeedbackInboxEvent(
                id=event.id,
                kind=event.kind,
                body=event.body,
                link_path=event.link_path,
                from_status=event.from_status,
                to_status=event.to_status,
                closure_reason=event.closure_reason,
                actor_user_id=event.actor_user_id,
                actor_name=names.get(event.actor_user_id) if event.actor_user_id else None,
                actor_name_ar=names_ar.get(event.actor_user_id) if event.actor_user_id else None,
                by_submitter=_by_submitter(row, event),
                created_at=event.created_at,
            )
            for event in events
        ],
        related=[
            FeedbackRelatedRead(
                id=other.id,
                ref=feedback_ref(other.id),
                summary=other.summary,
                status=other.status,
                closure_reason=other.closure_reason,
            )
            for other in related
        ],
        briefs=[FeedbackBriefRead.model_validate(brief) for brief in briefs],
    )


def get_inbox(db: Session, submission_id: int) -> FeedbackInboxDetail:
    row = _any(db, submission_id)
    row.owner_seen_at = utcnow()
    db.commit()
    return inbox_detail(db, row)


def owner_message(
    db: Session, actor: User, submission_id: int, data: FeedbackOwnerMessageCreate
) -> FeedbackInboxDetail:
    row = _any(db, submission_id)
    now = utcnow()
    _event(db, row, data.kind, actor, now, body=data.body, link_path=data.link_path)
    if data.kind == "reply":
        row.activity_at = row.submitter_activity_at = now
    row.owner_seen_at = now
    db.commit()
    if data.kind == "reply":
        feedback_notify.notify_submitter(db, row, "reply", actor=actor)
    return inbox_detail(db, row)


def owner_status(
    db: Session, actor: User, submission_id: int, data: FeedbackStatusChange
) -> FeedbackInboxDetail:
    row = _any(db, submission_id)
    reason = data.closure_reason
    if data.status == "closed":
        if reason is None:
            raise AppError("FEEDBACK_CLOSURE_REASON_REQUIRED", "Closing needs a closure reason.")
        if reason not in OWNER_CLOSURE_REASONS:
            raise AppError(
                "FEEDBACK_CLOSURE_REASON_RESERVED", "Only the submitter can withdraw feedback."
            )
    elif reason is not None:
        raise AppError(
            "FEEDBACK_CLOSURE_REASON_NOT_ALLOWED", "Only a closed status takes a closure reason."
        )
    if data.status == row.status and reason == row.closure_reason:
        raise AppError("FEEDBACK_STATUS_UNCHANGED", "The status is already set.", http_status=409)
    now = utcnow()
    _set_status(db, row, data.status, reason, actor, now)
    row.activity_at = row.submitter_activity_at = row.owner_seen_at = now
    db.commit()
    if data.status in SUBMITTER_PUSH_STATUSES:
        feedback_notify.notify_submitter(db, row, "status", actor=actor)
    return inbox_detail(db, row)


def link_related(
    db: Session, actor: User, submission_id: int, other_id: int
) -> FeedbackInboxDetail:
    row = _any(db, submission_id)
    if other_id == row.id:
        raise AppError("FEEDBACK_SELF_LINK", "A submission cannot be related to itself.")
    _any(db, other_id)
    low, high = sorted((row.id, other_id))
    exists = db.scalar(
        select(FeedbackRelation.id).where(
            FeedbackRelation.low_id == low, FeedbackRelation.high_id == high
        )
    )
    if exists is not None:
        raise AppError(
            "FEEDBACK_ALREADY_RELATED", "These submissions are already related.", http_status=409
        )
    db.add(FeedbackRelation(low_id=low, high_id=high, created_by_user_id=actor.id))
    db.commit()
    return inbox_detail(db, row)


def unlink_related(db: Session, submission_id: int, other_id: int) -> FeedbackInboxDetail:
    row = _any(db, submission_id)
    low, high = sorted((row.id, other_id))
    removed = db.execute(
        delete(FeedbackRelation).where(
            FeedbackRelation.low_id == low, FeedbackRelation.high_id == high
        )
    )
    if not getattr(removed, "rowcount", 0):
        raise AppError(
            "FEEDBACK_RELATION_NOT_FOUND", "These submissions are not related.", http_status=404
        )
    db.commit()
    return inbox_detail(db, row)


def add_brief(
    db: Session, actor: User, submission_id: int, data: FeedbackBriefCreate
) -> FeedbackInboxDetail:
    """Record an Engineering brief link; the Feedback status never changes here."""
    row = _any(db, submission_id)
    exists = db.scalar(
        select(FeedbackBrief.id).where(
            FeedbackBrief.submission_id == row.id, FeedbackBrief.url == data.url
        )
    )
    if exists is not None:
        raise AppError(
            "FEEDBACK_BRIEF_EXISTS", "This brief link is already recorded.", http_status=409
        )
    db.add(
        FeedbackBrief(
            submission_id=row.id,
            issue_number=data.issue_number,
            url=data.url,
            created_by_user_id=actor.id,
        )
    )
    db.commit()
    return inbox_detail(db, row)


def remove_brief(db: Session, submission_id: int, brief_id: int) -> FeedbackInboxDetail:
    row = _any(db, submission_id)
    brief = db.get(FeedbackBrief, brief_id)
    if brief is None or brief.submission_id != row.id:
        raise AppError("FEEDBACK_BRIEF_NOT_FOUND", "Brief link not found.", http_status=404)
    db.delete(brief)
    db.commit()
    return inbox_detail(db, row)
