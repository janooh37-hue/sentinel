"""App feedback: Feedback submissions, their timeline, Related submissions, briefs.

Plan: ``mockups/plan/in-app-feedback.md``; vocabulary: CONTEXT.md "App
feedback"; storage: ADR 0012. Submitter functions (``*_mine``) only ever load
the caller's own rows and answer 404 for anything else. Owner functions assume
the route already required ``feedback.manage``.
"""

from __future__ import annotations

import hashlib
import json
import re
from collections.abc import Collection, Iterator
from contextlib import contextmanager
from datetime import datetime, timedelta
from secrets import randbits
from typing import Literal, cast

from fastapi import BackgroundTasks
from sqlalchemy import ColumnElement, and_, case, delete, func, or_, select, update
from sqlalchemy.orm import Session

from app.api.errors import AppError, ConflictError
from app.core import git_info
from app.core.clock import utcnow
from app.core.feedback import (
    FEEDBACK_MANAGE_CAP,
    FEEDBACK_SOLUTION_KINDS,
    OWNER_CLOSURE_REASONS,
    PATH_MAX,
    REOPEN_FROM,
    SUBMITTER_CLOSURE_REASON,
    SUBMITTER_PUSH_STATUSES,
    USER_AGENT_MAX,
    WITHDRAW_FROM,
    FeedbackCategory,
    FeedbackPriority,
    FeedbackQueue,
    feedback_ref,
    route_pattern,
)
from app.db.models import (
    FeedbackBrief,
    FeedbackEvent,
    FeedbackRelation,
    FeedbackSolution,
    FeedbackSubmission,
    User,
)
from app.db.repos._locking import begin_immediate_if_idle
from app.schemas.feedback import (
    FeedbackBriefCreate,
    FeedbackBriefRead,
    FeedbackContextRead,
    FeedbackCreate,
    FeedbackInboxDetail,
    FeedbackInboxEvent,
    FeedbackInboxItem,
    FeedbackInboxPage,
    FeedbackMessageCreate,
    FeedbackMineDetail,
    FeedbackMineEvent,
    FeedbackMineItem,
    FeedbackOverview,
    FeedbackOwnerMessageCreate,
    FeedbackRelatedRead,
    FeedbackSolutionOwnerRead,
    FeedbackSolutionPublish,
    FeedbackSolutionRead,
    FeedbackStatusChange,
    FeedbackTriage,
)
from app.services import book_service, feedback_notify, perm_service
from app.services.feedback_images import sanitize_images

_S = FeedbackSubmission
_REF = re.compile(r"(?:fb-?)?0*([0-9]{1,19})", re.IGNORECASE)


def _not_found() -> AppError:
    return AppError("FEEDBACK_NOT_FOUND", "Feedback submission not found.", http_status=404)


def _request_conflict() -> ConflictError:
    return ConflictError(
        "FEEDBACK_REQUEST_CONFLICT", "This request ID was already used with different feedback."
    )


@contextmanager
def _write(db: Session) -> Iterator[None]:
    """Serialize the read/validate/write decision, not just the eventual UPDATE."""
    owns_transaction = begin_immediate_if_idle(db)
    try:
        yield
        db.commit()
    except Exception:
        if owns_transaction:
            db.rollback()
        raise


def _require_version(row: FeedbackSubmission, version: int) -> None:
    if row.version != version:
        raise ConflictError("FEEDBACK_VERSION_CONFLICT", "Feedback changed. Refresh and try again.")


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
    row = _any(db, submission_id)
    if row.submitter_user_id != user.id:
        raise _not_found()
    return row


def _any(db: Session, submission_id: int) -> FeedbackSubmission:
    # Sessions keep loaded objects across commits; decisions need the current version.
    row = db.get(_S, submission_id, populate_existing=True)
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
    request_id: str | None = None,
    request_hash: str | None = None,
) -> None:
    db.add(
        FeedbackEvent(
            submission_id=row.id,
            kind=kind,
            actor_user_id=actor.id,
            body=body,
            link_path=link_path,
            request_id=request_id,
            request_hash=request_hash,
            created_at=now,
        )
    )


def _message_request(
    db: Session,
    row: FeedbackSubmission,
    actor: User,
    request_id: str | None,
    operation: str,
    body: str,
    link_path: str | None = None,
) -> tuple[str | None, bool]:
    if request_id is None:
        return None, False
    # Expected version is a precondition, not part of the message payload.
    request_hash = hashlib.sha256(json.dumps([operation, body, link_path]).encode()).hexdigest()
    prior = db.execute(
        select(FeedbackEvent.request_hash).where(
            FeedbackEvent.submission_id == row.id,
            FeedbackEvent.actor_user_id == actor.id,
            FeedbackEvent.request_id == request_id,
        )
    ).one_or_none()
    if prior is not None and prior[0] != request_hash:
        raise _request_conflict()
    return request_hash, prior is not None


def _set_status(
    db: Session,
    rows: Collection[FeedbackSubmission],
    status: str,
    closure_reason: str | None,
    actor: User,
    now: datetime,
) -> None:
    # Update publication in the same transaction for both owner and submitter transitions.
    if status != "resolved" and (leaving := [row.id for row in rows if row.status == "resolved"]):
        db.execute(
            update(FeedbackSolution)
            .where(
                FeedbackSolution.submission_id.in_(leaving), FeedbackSolution.published.is_(True)
            )
            .values(published=False)
        )

    for row in rows:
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
        row.confirmed_at = None
        if status in REOPEN_FROM or status == "waiting_for_reply":
            row.waiting_since = None
        elif status == "received" and row.waiting_since is None:
            row.waiting_since = now


def _unread_activity(now: datetime, seen: datetime | None) -> datetime:
    # A coarse or backwards-moving clock must not hide a new unread event.
    return seen + timedelta(microseconds=1) if seen is not None and now <= seen else now


def _owner_update(row: FeedbackSubmission, actor: User, now: datetime) -> None:
    row.version += 1
    row.activity_at = now
    if row.submitter_user_id != actor.id:
        row.submitter_activity_at = _unread_activity(now, row.submitter_seen_at)


def mark_seen(db: Session, user: User, submission_id: int, version: int, *, owner: bool) -> None:
    """Acknowledge only the version shown; the owner route requires feedback.manage."""
    with _write(db):
        row = _any(db, submission_id) if owner else _own(db, user, submission_id)
        _require_version(row, version)
        if owner:
            if _owner_unread(row):
                row.owner_seen_at = row.owner_activity_at
        elif _mine_unread(row):
            row.submitter_seen_at = row.submitter_activity_at


def _images(row: FeedbackSubmission) -> list[str]:
    # Only sanitized JPEG URLs are stored. Avoid loading the deferred column for empty details.
    stored = row.images_json if row.image_count else None
    return [] if stored is None else cast(list[str], json.loads(stored))


# ─── Submitter ─────────────────────────────────────────────────────────────────


def _created_request(
    db: Session, user_id: int, request_id: str, request_hash: str | None
) -> FeedbackSubmission | None:
    row = db.scalar(
        select(_S)
        .where(_S.submitter_user_id == user_id, _S.request_id == request_id)
        .execution_options(populate_existing=True)
    )
    if row is not None and row.request_hash != request_hash:
        raise _request_conflict()
    return row


def create(
    db: Session,
    user: User,
    data: FeedbackCreate,
    *,
    user_agent: str | None,
    tasks: BackgroundTasks,
) -> FeedbackSubmission:
    user_id, request_id = user.id, data.request_id
    request_hash = (
        hashlib.sha256(data.model_dump_json(exclude={"request_id"}).encode()).hexdigest()
        if request_id is not None
        else None
    )
    # Exact image retries need neither decoding nor the SQLite write lock. A new
    # image is sanitized before taking the lock, then the request ID is checked again.
    if request_id is not None and data.images:
        prior = _created_request(db, user_id, request_id, request_hash)
        if prior is not None:
            return prior
    images = sanitize_images(data.images) if data.images else []
    images_json = json.dumps(images) if images else None
    app_commit = git_info.app_commit()

    with _write(db):
        if request_id is not None:
            prior = _created_request(db, user_id, request_id, request_hash)
            if prior is not None:
                return prior
        now = utcnow()
        row = FeedbackSubmission(
            submitter_user_id=user_id,
            kind=data.kind,
            summary=data.summary,
            body=data.body,
            # Only a Problem can stop someone's work.
            stops_work=data.stops_work and data.kind == "problem",
            status="received",
            category=data.category,
            priority="normal",
            version=1,
            request_id=request_id,
            request_hash=request_hash,
            image_count=len(images),
            images_json=images_json,
            route_pattern=route_pattern(data.route_pattern)[:PATH_MAX],
            ui_language=data.ui_language,
            viewport=data.viewport,
            crash_report_id=data.crash_report_id,
            error_message=data.error_message,
            app_commit=app_commit,
            user_agent=(user_agent or "")[:USER_AGENT_MAX] or None,
            created_at=now,
            activity_at=now,
            owner_activity_at=now,
            waiting_since=now,
        )
        db.add(row)
    feedback_notify.notify_owners(db, row, "new", actor=user, tasks=tasks)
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
    return mine_detail(db, _own(db, user, submission_id))


def reply_mine(
    db: Session,
    user: User,
    submission_id: int,
    data: FeedbackMessageCreate,
    *,
    tasks: BackgroundTasks,
) -> FeedbackMineDetail:
    return _message_mine(db, user, submission_id, data, operation="reply", tasks=tasks)


def reopen_mine(
    db: Session,
    user: User,
    submission_id: int,
    data: FeedbackMessageCreate,
    *,
    tasks: BackgroundTasks,
) -> FeedbackMineDetail:
    return _message_mine(db, user, submission_id, data, operation="reopen", tasks=tasks)


def _message_mine(
    db: Session,
    user: User,
    submission_id: int,
    data: FeedbackMessageCreate,
    *,
    operation: Literal["reply", "reopen"],
    tasks: BackgroundTasks,
) -> FeedbackMineDetail:
    with _write(db):
        row = _own(db, user, submission_id)
        request_hash, replay = _message_request(
            db, row, user, data.request_id, f"submitter_{operation}", data.body
        )
        if not replay:
            _require_version(row, data.version)
            now = utcnow()
            if operation == "reopen":
                if row.status not in REOPEN_FROM:
                    raise ConflictError(
                        "FEEDBACK_CANNOT_REOPEN",
                        "Only resolved or closed feedback can be reopened.",
                    )
                _set_status(db, (row,), "received", None, user, now)
            elif row.status in REOPEN_FROM:
                raise ConflictError(
                    "FEEDBACK_NOT_OPEN",
                    "This feedback is resolved or closed; reopen it to add a message.",
                )
            _event(
                db,
                row,
                "submitter",
                user,
                now,
                body=data.body,
                request_id=data.request_id,
                request_hash=request_hash,
            )
            if row.status == "waiting_for_reply":
                _set_status(db, (row,), "received", None, user, now)
            row.activity_at = now
            row.owner_activity_at = _unread_activity(now, row.owner_seen_at)
            if row.waiting_since is None:
                row.waiting_since = now
            row.version += 1
    if not replay:
        feedback_notify.notify_owners(db, row, operation, actor=user, tasks=tasks)
    return mine_detail(db, row)


def withdraw_mine(
    db: Session, user: User, submission_id: int, version: int, *, tasks: BackgroundTasks
) -> FeedbackMineDetail:
    with _write(db):
        row = _own(db, user, submission_id)
        _require_version(row, version)
        if row.status not in WITHDRAW_FROM:
            raise ConflictError(
                "FEEDBACK_CANNOT_WITHDRAW",
                "Only feedback that is received, waiting for your reply or planned can be withdrawn.",
            )
        now = utcnow()
        _set_status(db, (row,), "closed", SUBMITTER_CLOSURE_REASON, user, now)
        row.activity_at = now
        row.version += 1
    feedback_notify.notify_owners(db, row, "withdraw", actor=user, tasks=tasks)
    return mine_detail(db, row)


def confirm_mine(
    db: Session, user: User, submission_id: int, version: int, *, tasks: BackgroundTasks
) -> FeedbackMineDetail:
    with _write(db):
        row = _own(db, user, submission_id)
        _require_version(row, version)
        if row.status != "resolved":
            raise ConflictError(
                "FEEDBACK_CANNOT_CONFIRM", "Only resolved feedback can be confirmed."
            )
        if row.confirmed_at is None:
            now = utcnow()
            row.confirmed_at = row.activity_at = now
            row.version += 1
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
        category=row.category,
        version=row.version,
        confirmed_at=row.confirmed_at,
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
        images=_images(row),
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


def list_solutions(db: Session) -> list[FeedbackSolutionRead]:
    """Project only the FAQ fields; never load the private submission text or metadata."""
    rows = db.execute(
        select(
            FeedbackSolution.id,
            _S.kind,
            FeedbackSolution.question_en,
            FeedbackSolution.question_ar,
            FeedbackSolution.answer_en,
            FeedbackSolution.answer_ar,
        )
        .join(_S, _S.id == FeedbackSolution.submission_id)
        .where(FeedbackSolution.published.is_(True), _S.status == "resolved")
        .order_by(FeedbackSolution.id)
    ).mappings()
    return [FeedbackSolutionRead.model_validate(row) for row in rows]


# ─── Owner (Feedback inbox) ────────────────────────────────────────────────────


def list_inbox(
    db: Session,
    *,
    status: str | None = None,
    kind: str | None = None,
    unread: bool | None = None,
    q: str | None = None,
    route: str | None = None,
    priority: FeedbackPriority | None = None,
    category: FeedbackCategory | None = None,
    queue: FeedbackQueue | None = None,
    limit: int = 200,
    offset: int = 0,
) -> FeedbackInboxPage:
    """Exact Ref first, then unread and newest. Overview counts ignore filters."""
    buckets = {
        "new": _S.status == "received",
        "awaiting_response": _S.waiting_since.is_not(None),
        "overdue": _S.waiting_since <= utcnow() - timedelta(hours=24),
        "resolved": _S.status == "resolved",
    }
    counts = (
        db.execute(
            select(
                *(func.count().filter(clause).label(name) for name, clause in buckets.items())
            ).select_from(_S)
        )
        .mappings()
        .one()
    )
    filters: list[ColumnElement[bool]] = []
    if status is not None:
        filters.append(_S.status == status)
    if kind is not None:
        filters.append(_S.kind == kind)
    if unread is not None:
        clause = owner_unread_clause()
        filters.append(clause if unread else ~clause)
    if route:
        filters.append(_S.route_pattern == route)
    if priority is not None:
        filters.append(_S.priority == priority)
    if category is not None:
        filters.append(_S.category == category)
    if queue is not None:
        filters.append(buckets[queue])
    exact = None
    text = (q or "").strip()
    if text:
        matches: list[ColumnElement[bool]] = [
            _S.summary.icontains(text, autoescape=True),
            _S.body.icontains(text, autoescape=True),
        ]
        ref = _REF.fullmatch(text)
        if ref is not None and (ref_id := int(ref.group(1))) <= 2**63 - 1:
            exact = _S.id == ref_id
            matches.append(exact)
        filters.append(or_(*matches))
    total = db.scalar(select(func.count()).select_from(_S).where(*filters)) or 0
    unread_first = case((owner_unread_clause(), 0), else_=1)
    stmt = select(_S).where(*filters)
    if exact is not None:
        stmt = stmt.order_by(case((exact, 0), else_=1))
    rows = db.scalars(
        stmt.order_by(unread_first, _S.activity_at.desc(), _S.id.desc()).limit(limit).offset(offset)
    ).all()
    user_ids = {row.submitter_user_id for row in rows}
    names = book_service.resolve_names_by_ids(db, user_ids)
    names_ar = book_service.resolve_names_ar_by_ids(db, user_ids)
    return FeedbackInboxPage(
        items=[_inbox_item(row, names, names_ar) for row in rows],
        total=total,
        overview=FeedbackOverview.model_validate(counts),
    )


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
        category=row.category,
        priority=row.priority,
        version=row.version,
        confirmed_at=row.confirmed_at,
        first_response_at=row.first_response_at,
        waiting_since=row.waiting_since,
    )


def _find_solution(db: Session, submission_id: int) -> FeedbackSolution | None:
    return db.scalar(
        select(FeedbackSolution)
        .where(FeedbackSolution.submission_id == submission_id)
        .execution_options(populate_existing=True)
    )


def inbox_detail(
    db: Session, row: FeedbackSubmission, *, solution: FeedbackSolution | None = None
) -> FeedbackInboxDetail:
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
    if solution is None:
        solution = _find_solution(db, row.id)
    return FeedbackInboxDetail(
        **_inbox_item(row, names, names_ar).model_dump(),
        body=row.body,
        images=_images(row),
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
                version=other.version,
            )
            for other in related
        ],
        briefs=[FeedbackBriefRead.model_validate(brief) for brief in briefs],
        solution=FeedbackSolutionOwnerRead.model_validate(solution)
        if solution is not None
        else None,
    )


def get_inbox(db: Session, submission_id: int) -> FeedbackInboxDetail:
    return inbox_detail(db, _any(db, submission_id))


def _solution_id(db: Session) -> int:
    # Opaque, with no sequence shared with submissions, and exactly representable in JS.
    # The write transaction serializes checking the id and inserting the new row.
    while True:
        candidate = (1 << 52) | randbits(52)
        if db.get(FeedbackSolution, candidate) is None:
            return candidate


def publish_solution(
    db: Session, submission_id: int, data: FeedbackSolutionPublish
) -> FeedbackInboxDetail:
    with _write(db):
        row = _any(db, submission_id)
        _require_version(row, data.version)
        if row.status != "resolved" or row.kind not in FEEDBACK_SOLUTION_KINDS:
            raise ConflictError(
                "FEEDBACK_SOLUTION_INELIGIBLE",
                "Only resolved Problems and Help questions can be published.",
            )

        solution = _find_solution(db, submission_id)
        if solution is None:
            solution = FeedbackSolution(id=_solution_id(db), submission_id=submission_id)
            db.add(solution)
        solution.question_en = data.question_en
        solution.question_ar = data.question_ar
        solution.answer_en = data.answer_en
        solution.answer_ar = data.answer_ar
        solution.published = True
        row.version += 1
    return inbox_detail(db, row, solution=solution)


def unpublish_solution(db: Session, submission_id: int, version: int) -> FeedbackInboxDetail:
    with _write(db):
        row = _any(db, submission_id)
        _require_version(row, version)
        solution = _find_solution(db, submission_id)
        if solution is None or not solution.published:
            raise ConflictError(
                "FEEDBACK_SOLUTION_NOT_PUBLISHED", "This solution is not published."
            )

        solution.published = False
        row.version += 1
    return inbox_detail(db, row, solution=solution)


def owner_message(
    db: Session,
    actor: User,
    submission_id: int,
    data: FeedbackOwnerMessageCreate,
    *,
    tasks: BackgroundTasks,
) -> FeedbackInboxDetail:
    with _write(db):
        row = _any(db, submission_id)
        request_hash, replay = _message_request(
            db, row, actor, data.request_id, data.kind, data.body, data.link_path
        )
        if not replay:
            _require_version(row, data.version)
            now = utcnow()
            _event(
                db,
                row,
                data.kind,
                actor,
                now,
                body=data.body,
                link_path=data.link_path,
                request_id=data.request_id,
                request_hash=request_hash,
            )
            if data.kind == "reply":
                if row.first_response_at is None:
                    row.first_response_at = now
                row.waiting_since = None
                _owner_update(row, actor, now)
    if not replay and data.kind == "reply":
        feedback_notify.notify_submitter(db, row, "reply", actor=actor, tasks=tasks)
    return inbox_detail(db, row)


def _status_targets(
    db: Session, row: FeedbackSubmission, data: FeedbackStatusChange
) -> list[FeedbackSubmission]:
    _require_version(row, data.version)
    if not data.related:
        return [row]

    versions = {target.id: target.version for target in data.related}
    direct = _related_ids(db, [row.id]).get(row.id, [])
    if len(versions) != len(data.related) or not versions.keys() <= set(direct):
        raise ConflictError(
            "FEEDBACK_INVALID_RELATED_TARGETS", "Select distinct, directly related submissions."
        )
    related = db.scalars(
        select(_S)
        .where(_S.id.in_(versions))
        .order_by(_S.id)
        .execution_options(populate_existing=True)
    ).all()
    for other in related:
        _require_version(other, versions[other.id])
    return [row, *related]


def owner_status(
    db: Session,
    actor: User,
    submission_id: int,
    data: FeedbackStatusChange,
    *,
    tasks: BackgroundTasks,
) -> FeedbackInboxDetail:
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
    with _write(db):
        row = _any(db, submission_id)
        targets = _status_targets(db, row, data)
        changed = [
            target
            for target in targets
            if (target.status, target.closure_reason) != (data.status, reason)
        ]
        if not changed:
            raise ConflictError("FEEDBACK_STATUS_UNCHANGED", "The status is already set.")
        now = utcnow()
        _set_status(db, changed, data.status, reason, actor, now)
        for target in changed:
            _owner_update(target, actor, now)
    if data.status in SUBMITTER_PUSH_STATUSES:
        for target in changed:
            feedback_notify.notify_submitter(db, target, "status", actor=actor, tasks=tasks)
    return inbox_detail(db, row)


def triage(db: Session, submission_id: int, data: FeedbackTriage) -> FeedbackInboxDetail:
    with _write(db):
        row = _any(db, submission_id)
        _require_version(row, data.version)
        if (row.category, row.priority) != (data.category, data.priority):
            row.category, row.priority = data.category, data.priority
            row.version += 1
    return inbox_detail(db, row)


def link_related(
    db: Session, actor: User, submission_id: int, other_id: int
) -> FeedbackInboxDetail:
    with _write(db):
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
            raise ConflictError(
                "FEEDBACK_ALREADY_RELATED", "These submissions are already related."
            )
        db.add(FeedbackRelation(low_id=low, high_id=high, created_by_user_id=actor.id))
    return inbox_detail(db, row)


def unlink_related(db: Session, submission_id: int, other_id: int) -> FeedbackInboxDetail:
    with _write(db):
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
    return inbox_detail(db, row)


def add_brief(
    db: Session, actor: User, submission_id: int, data: FeedbackBriefCreate
) -> FeedbackInboxDetail:
    """Record an Engineering brief link; the Feedback status never changes here."""
    with _write(db):
        row = _any(db, submission_id)
        exists = db.scalar(
            select(FeedbackBrief.id).where(
                FeedbackBrief.submission_id == row.id, FeedbackBrief.url == data.url
            )
        )
        if exists is not None:
            raise ConflictError("FEEDBACK_BRIEF_EXISTS", "This brief link is already recorded.")
        db.add(
            FeedbackBrief(
                submission_id=row.id,
                issue_number=data.issue_number,
                url=data.url,
                created_by_user_id=actor.id,
            )
        )
    return inbox_detail(db, row)


def remove_brief(db: Session, submission_id: int, brief_id: int) -> FeedbackInboxDetail:
    with _write(db):
        row = _any(db, submission_id)
        brief = db.get(FeedbackBrief, brief_id, populate_existing=True)
        if brief is None or brief.submission_id != row.id:
            raise AppError("FEEDBACK_BRIEF_NOT_FOUND", "Brief link not found.", http_status=404)
        db.delete(brief)
    return inbox_detail(db, row)
