"""Leave service — CRUD, balance, and audit-log writes.

Phase 03 added :func:`list_for_employee` (read-only, for the Employees tab).
Phase 06 expands this module with full management operations.
"""

from __future__ import annotations

import base64
import html
import json
import logging
import re
import time
from collections.abc import Sequence
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

from sqlalchemy import and_, func, or_, select
from sqlalchemy.orm import Session, contains_eager, joinedload

from app.api.errors import ConflictError, NotFoundError, ValidationFailedError
from app.config import get_settings
from app.core import leave_lifecycle
from app.core.leave_calc import TOTAL_AVAILABLE_CAP, LeaveBalance
from app.db.models import AuditLog, Book, BookVersion, Document, Employee, Leave, Manager, User
from app.schemas.book import GenerateAttachmentSpec
from app.schemas.leave import LeaveBalanceRead, LeaveCreate, LeaveStatus, LeaveUpdate
from app.services import (
    book_service,
    document_service,
    leave_record_sync,
    training_absence,
    user_signature_service,
)

# ---------------------------------------------------------------------------
_WORKFORCE_TIMEZONE = ZoneInfo("Asia/Dubai")

# Simple TTL cache for balance results
# key → (value, expires_at_monotonic)
# ---------------------------------------------------------------------------

log = logging.getLogger(__name__)

_balance_cache: dict[tuple[str, date], tuple[LeaveBalanceRead, float]] = {}
_CACHE_TTL = 60.0  # seconds


def _cache_get(key: tuple[str, date]) -> LeaveBalanceRead | None:
    entry = _balance_cache.get(key)
    if entry is None:
        return None
    value, expires_at = entry
    if time.monotonic() > expires_at:
        del _balance_cache[key]
        return None
    return value


def _cache_set(key: tuple[str, date], value: LeaveBalanceRead) -> None:
    _balance_cache[key] = (value, time.monotonic() + _CACHE_TTL)


def _cache_invalidate_employee(employee_id: str) -> None:
    """Remove all cached balance entries for an employee."""
    keys = [k for k in _balance_cache if k[0] == employee_id]
    for k in keys:
        del _balance_cache[k]


# ---------------------------------------------------------------------------
# SQLAlchemy-backed LeaveHistory Protocol adapter
# ---------------------------------------------------------------------------


# Statuses whose days never consume a balance (matched on canonical/English half
# so bilingual free-text like "Rejected - مرفوض" is excluded too).
_NON_CONSUMING_STATUSES = frozenset({"Rejected", "Cancelled"})


def _type_matches(row_leave_type: str, requested: str) -> bool:
    """Does a stored (often bilingual, inconsistent) ``leave_type`` belong to the
    balance bucket the calculator asked for?

    ``leave_calc`` asks for the bare words ``"Annual"`` and ``"Sick"``; rows are
    stored as anything from ``"Annual"`` to ``"Annual Leave - إجازة سنوية"``. We
    classify both sides the same way the rest of the app does instead of an exact
    string compare (the old bug: nothing matched, so taken was always 0)."""
    requested_norm = requested.strip().lower()
    if requested_norm in ("annual", "annual leave"):
        return leave_lifecycle.is_annual(row_leave_type)
    if requested_norm in ("sick", "sick leave"):
        return leave_lifecycle.classify_group(row_leave_type) == "sick"
    # Any other bucket: compare lifecycle groups (robust to bilingual labels).
    return leave_lifecycle.classify_group(row_leave_type) == leave_lifecycle.classify_group(
        requested
    )


def _sum_live_deduped(rows: list[Leave], leave_type: str) -> float:
    """Total balance-consuming days for ``leave_type`` across ``rows``.

    Filters out non-matching types and Rejected/Cancelled rows, then counts each
    distinct ``(start_date, end_date)`` span once — a regenerated or double-entered
    leave (same span) must not deduct twice. Rows arrive id-ascending, so the
    earliest row of a duplicate span wins (mirrors ``leave_dedupe`` keep policy)."""
    seen: set[tuple[date, date]] = set()
    total = 0.0
    for row in rows:
        if not _type_matches(row.leave_type, leave_type):
            continue
        if leave_lifecycle.canonical_status(row.status) in _NON_CONSUMING_STATUSES:
            continue
        span = (row.start_date, row.end_date)
        if span in seen:
            continue
        seen.add(span)
        total += float(row.days or 0)
    return total


class _DbLeaveHistory:
    """Adapts the ``leaves`` table to the :class:`~app.core.leave_calc.LeaveHistory` Protocol.

    Type/status filtering, and same-span deduplication, happen in Python: both
    ``leave_type`` and ``status`` are stored as inconsistent bilingual free-text,
    so an ORM equality filter is unsafe (see ``list_annual_overlapping``)."""

    def __init__(self, db: Session) -> None:
        self._db = db

    def get_employee_leaves_in_year(self, g_number: str, year: int, leave_type: str) -> float:
        stmt = (
            select(Leave)
            .where(
                Leave.employee_id == g_number,
                func.strftime("%Y", Leave.start_date) == str(year),
                Leave.deleted_at.is_(None),
            )
            .order_by(Leave.id)
        )
        rows = list(self._db.execute(stmt).scalars().all())
        return _sum_live_deduped(rows, leave_type)

    def get_employee_leaves_in_period(
        self,
        g_number: str,
        start: datetime,
        end: datetime,
        leave_type: str,
    ) -> float:
        stmt = (
            select(Leave)
            .where(
                Leave.employee_id == g_number,
                Leave.start_date >= start.date(),
                Leave.start_date <= end.date(),
                Leave.deleted_at.is_(None),
            )
            .order_by(Leave.id)
        )
        rows = list(self._db.execute(stmt).scalars().all())
        return _sum_live_deduped(rows, leave_type)


# _DbLeaveHistory satisfies the LeaveHistory Protocol — verified structurally.

# ---------------------------------------------------------------------------
# Phase 03 helper (preserved for backward compat — employees router still uses it)
# ---------------------------------------------------------------------------


def list_for_employee(db: Session, employee_id: str) -> list[Leave]:
    if db.get(Employee, employee_id) is None:
        raise NotFoundError(
            "EMPLOYEE_NOT_FOUND",
            f"Employee {employee_id!r} does not exist",
            id=employee_id,
        )
    stmt = (
        select(Leave)
        .where(
            Leave.employee_id == employee_id,
            Leave.deleted_at.is_(None),
            Leave.training_enrolment_id.is_(None),
        )
        .order_by(Leave.start_date.desc(), Leave.id.desc())
    )
    return list(db.execute(stmt).scalars().all())


# ---------------------------------------------------------------------------
# Phase 06 — full management surface
# ---------------------------------------------------------------------------


def list_leaves(
    db: Session,
    *,
    employee_id: str | None = None,
    status: str | None = None,
    leave_type: str | None = None,
    from_date: date | None = None,
    to_date: date | None = None,
    on_date: date | None = None,
    end_from: date | None = None,
    end_to: date | None = None,
    q: str | None = None,
    include_deleted: bool = False,
    limit: int = 50,
    offset: int = 0,
) -> tuple[list[Leave], int]:
    """Paginated list: from/to filter start day; on_date overlaps; end bounds inclusive.

    Training cover is left out: a course is read under Training, as one record.
    """
    base = select(Leave).where(Leave.training_enrolment_id.is_(None))
    if not include_deleted:
        base = base.where(Leave.deleted_at.is_(None))
    if employee_id is not None:
        base = base.where(Leave.employee_id == employee_id)
    if status is not None:
        base = base.where(Leave.status == status)
    if leave_type is not None:
        base = base.where(Leave.leave_type == leave_type)
    if from_date is not None:
        base = base.where(Leave.start_date >= from_date)
    if to_date is not None:
        base = base.where(Leave.start_date <= to_date)
    if on_date is not None:
        base = base.where(Leave.start_date <= on_date, Leave.end_date >= on_date)
    if end_from is not None:
        base = base.where(Leave.end_date >= end_from)
    if end_to is not None:
        base = base.where(Leave.end_date <= end_to)
    if q and q.strip():
        needle = f"%{q.strip()}%"
        base = base.where(
            or_(
                Leave.employee_id.ilike(needle),
                Leave.leave_type.ilike(needle),
            )
        )

    count_stmt = select(func.count()).select_from(base.subquery())
    total = db.execute(count_stmt).scalar_one()

    rows_stmt = (
        base.options(joinedload(Leave.employee))  # eager-load name (no N+1)
        .order_by(Leave.start_date.desc(), Leave.id.desc())
        .limit(limit)
        .offset(offset)
    )
    rows = list(db.execute(rows_stmt).scalars().all())
    return rows, total


def submitter_g_numbers(db: Session, leaves: Sequence[Leave]) -> dict[int, str | None]:
    """Original logged-in filer, never the employee or picked signature representative.

    Use the first primary generation's record creator, not a later revision,
    approval, or return-form actor. New manual leaves record a stable user id
    in their creation audit payload. Historical email text is not an identity.
    Resolve the whole page with batched queries.
    """
    if not leaves:
        return {}
    rows = db.execute(
        select(Document.leave_id, User.employee_id)
        .join(Leave, Leave.id == Document.leave_id)
        .outerjoin(BookVersion, BookVersion.document_id == Document.id)
        .outerjoin(Book, Book.id == BookVersion.book_id)
        .outerjoin(User, User.id == Book.created_by_user_id)
        .where(
            Document.leave_id.in_([leave.id for leave in leaves]),
            Document.role == "primary",
            or_(
                Document.template_id != "Duty Resumption Form",
                Leave.leave_type == "Duty Resumption",
            ),
        )
        .order_by(Document.id, BookVersion.id)
    )
    submitters: dict[int, str | None] = {}
    for leave_id, employee_id in rows:
        if leave_id is not None:
            submitters.setdefault(leave_id, employee_id)
    manual = [
        leave
        for leave in leaves
        if leave.id not in submitters
        and leave_lifecycle.classify_group(leave.leave_type) == "national_service"
    ]
    if not manual:
        return submitters
    actors: dict[int, int | None] = {}
    for entity_id, raw_payload in db.execute(
        select(AuditLog.entity_id, AuditLog.payload)
        .where(
            AuditLog.entity_type == "leave",
            AuditLog.action == "leave.created",
            AuditLog.entity_id.in_([str(leave.id) for leave in manual]),
            # Creation audits are appended after the leave is inserted. Bound
            # by the earliest candidate to use the existing timestamp index.
            AuditLog.ts >= min(leave.created_at for leave in manual),
        )
        .order_by(AuditLog.id)
    ):
        if entity_id is None:
            continue
        try:
            payload = json.loads(raw_payload or "{}")
        except (TypeError, ValueError):
            payload = {}
        user_id = payload.get("actor_user_id") if isinstance(payload, dict) else None
        actors.setdefault(int(entity_id), user_id if type(user_id) is int else None)
    user_ids = {user_id for user_id in actors.values() if user_id is not None}
    if user_ids:
        employees: dict[int, str | None] = {
            user_id: employee_id
            for user_id, employee_id in db.execute(
                select(User.id, User.employee_id).where(User.id.in_(user_ids))
            )
        }
        submitters.update(
            (leave_id, employees.get(user_id))
            for leave_id, user_id in actors.items()
            if user_id is not None
        )
    return submitters


def awaiting_return_count(db: Session) -> int:
    """Live leaves in lifecycle.ts's ``AwaitingReturn`` display state.

    That state is "overdue AND a return form may be filed now". SQL narrows to
    overdue live rows and counts them per (type, status, has-certificate);
    ``can_file_return`` then judges each of the few distinct groups.
    """
    today = datetime.now(_WORKFORCE_TIMEZONE).date()
    has_cert = and_(Leave.certificate_path.is_not(None), Leave.certificate_path != "")
    groups = db.execute(
        select(Leave.leave_type, Leave.status, has_cert, func.count())
        .where(Leave.deleted_at.is_(None), Leave.end_date < today)
        .group_by(Leave.leave_type, Leave.status, has_cert)
    ).all()
    return sum(
        n
        for leave_type, status, cert, n in groups
        if leave_lifecycle.can_file_return(leave_type, status, has_certificate=bool(cert))
    )


def get_leave(db: Session, leave_id: int, *, include_deleted: bool = False) -> Leave:
    row = db.get(Leave, leave_id)
    if row is None:
        raise NotFoundError(
            "LEAVE_NOT_FOUND",
            f"Leave record {leave_id} does not exist",
            id=leave_id,
        )
    if not include_deleted and row.deleted_at is not None:
        raise NotFoundError(
            "LEAVE_NOT_FOUND",
            f"Leave record {leave_id} has been deleted",
            id=leave_id,
        )
    return row


def _refuse_sign_gated(db: Session, row: Leave) -> None:
    """A sign-gated leave's verdict is its record's (book_service._commit_approval_state)."""
    from app.core import form_policy
    from app.services import book_service

    owner = book_service.leave_owner(db, row.id)
    if (
        owner is not None
        and owner.versions
        and book_service.is_enrolled(owner)
        and form_policy.is_sign_gated_leave(owner.versions[-1].template_id, row.leave_type)
    ):
        raise ValidationFailedError(
            "LEAVE_SIGN_GATED",
            f"This leave is decided by the manager's signature on record {owner.ref_number}",
            ref_number=owner.ref_number,
            book_id=owner.id,
        )


def _refuse_duplicate_dates(db: Session, row: Leave, start: date, end: date) -> None:
    """Moving ``row`` onto another live leave's natural key (ux_leaves_natural_key)."""
    clash = db.execute(
        select(Leave.id).where(
            Leave.employee_id == row.employee_id,
            Leave.leave_type == row.leave_type,
            Leave.start_date == start,
            Leave.end_date == end,
            Leave.deleted_at.is_(None),
            Leave.id != row.id,
        )
    ).scalar()
    if clash is not None:
        raise ValidationFailedError(
            "LEAVE_DUPLICATE",
            f"Another {row.leave_type!r} leave already covers {start} to {end}",
            leave_id=clash,
        )


def update_leave(
    db: Session, leave_id: int, payload: LeaveUpdate, *, actor: str | None = None
) -> Leave:
    """Apply a PATCH payload with per-kind lifecycle enforcement."""
    row = get_leave(db, leave_id)
    old_start, old_end, old_days = row.start_date, row.end_date, row.days
    before = _workforce_leave_snapshot(row)
    status_changed = False
    if payload.status is not None:
        _refuse_sign_gated(db, row)
        old_status = row.status
        new_status: LeaveStatus = payload.status
        allowed = leave_lifecycle.allowed_transitions(row.leave_type, old_status)
        if new_status not in allowed:
            raise ValidationFailedError(
                "LEAVE_STATE_FORBIDDEN",
                f"Cannot transition from {old_status!r} to {new_status!r} for {row.leave_type!r}",
                current_status=old_status,
                requested_status=new_status,
            )
        row.status = new_status
        status_changed = True
        _audit(db, "leave.status_changed", leave_id, actor, {"from": old_status, "to": new_status})

    dates_changed = False
    if payload.start_date is not None or payload.end_date is not None:
        if not leave_lifecycle.can_edit_dates(row.leave_type, row.status):
            raise ValidationFailedError(
                "LEAVE_DATES_FORBIDDEN",
                f"Dates of a {row.leave_type!r} record in state {row.status!r} cannot be edited",
                current_status=row.status,
            )
        new_start = payload.start_date if payload.start_date is not None else row.start_date
        new_end = payload.end_date if payload.end_date is not None else row.end_date
        if new_end < new_start:
            raise ValidationFailedError(
                "LEAVE_DATES_INVALID",
                "end_date must be on or after start_date",
            )
        _refuse_duplicate_dates(db, row, new_start, new_end)
        old = {"start": str(row.start_date), "end": str(row.end_date), "days": row.days}
        row.start_date = new_start
        row.end_date = new_end
        row.days = (new_end - new_start).days + 1
        dates_changed = new_start != old_start or new_end != old_end
        _audit(
            db,
            "leave.dates_changed",
            leave_id,
            actor,
            {"from": old, "to": {"start": str(new_start), "end": str(new_end), "days": row.days}},
        )

    if payload.notes is not None:
        row.notes = payload.notes

    row.updated_at = _utcnow()
    if status_changed or dates_changed:
        _enqueue_leave_reevaluation(
            db,
            before=before,
            after=row,
            reason_code=(
                _leave_transition_reason(row.status)
                if status_changed and not dates_changed
                else "LEAVE_DATES_AMENDED"
            ),
        )
    if dates_changed:
        leave_record_sync.sync_leave_record(
            db, row, old_start=old_start, old_end=old_end, old_days=old_days, actor=actor
        )
    # Notify the employee of the new step (approved / rejected / cancelled).
    # Best-effort — a gateway hiccup must never fail the status change.
    # notify_employee: True/False is the operator's explicit choice; None follows
    # the event default. A suppressed send logs a skipped row.
    from app.services import notify_dispatch

    message = notify_dispatch.Outbox(
        db,
        lambda: (
            notify_dispatch.auto_send_leave_status(db, leave_id, choice=payload.notify_employee)
            if status_changed
            else None
        ),
    )
    message.save()
    db.commit()
    db.refresh(row)
    _cache_invalidate_employee(row.employee_id)
    message.deliver()
    return row


def amend_approved_leave(
    db: Session,
    leave_id: int,
    *,
    end_date: date,
    reason: str,
    start_date: date | None = None,
    actor: str | None = None,
) -> Leave:
    """Post-approval amendment: request kinds + Approved, start and/or end
    date (``start_date=None`` keeps the start), reason required. The approval
    chain stands; the signed record gets a date-corrected revision. Notifies
    the employee (best-effort) with the new dates, old vs new duration and the
    reason."""
    row = get_leave(db, leave_id)
    old_start, old_end = row.start_date, row.end_date
    before = _workforce_leave_snapshot(row)
    if not leave_lifecycle.can_amend(row.leave_type, row.status):
        raise ValidationFailedError(
            "LEAVE_AMEND_FORBIDDEN",
            f"A {row.leave_type!r} record in state {row.status!r} cannot be amended",
            current_status=row.status,
        )
    new_start = start_date if start_date is not None else row.start_date
    if end_date < new_start:
        raise ValidationFailedError(
            "LEAVE_DATES_INVALID", "end_date must be on or after start_date"
        )
    _refuse_duplicate_dates(db, row, new_start, end_date)
    old = {"start": str(row.start_date), "end": str(row.end_date), "days": row.days}
    old_days = row.days
    row.start_date = new_start
    row.end_date = end_date
    row.days = (end_date - new_start).days + 1
    row.notes = reason
    row.updated_at = _utcnow()
    _audit(
        db,
        "leave.amended",
        leave_id,
        actor,
        {
            "from": old,
            "to": {"start": str(new_start), "end": str(end_date), "days": row.days},
            "reason": reason,
        },
    )
    _enqueue_leave_reevaluation(
        db,
        before=before,
        after=row,
        reason_code="LEAVE_AMENDED",
    )
    if new_start != old_start or end_date != old_end:
        leave_record_sync.sync_leave_record(
            db, row, old_start=old_start, old_end=old_end, old_days=old_days, actor=actor
        )
    # Best-effort — a gateway hiccup must never fail the amendment.
    from app.services import notify_dispatch

    message = notify_dispatch.Outbox(
        db,
        lambda: notify_dispatch.auto_send_leave_amended(
            db, leave_id, old_days=old_days, reason=reason
        ),
    )
    message.save()
    db.commit()
    db.refresh(row)
    _cache_invalidate_employee(row.employee_id)
    message.deliver()
    return row


def create_leave(
    db: Session,
    payload: LeaveCreate,
    *,
    actor: str | None = None,
    actor_user_id: int | None = None,
) -> Leave:
    """Manual record creation. v1 is National-Service-only — every other kind
    is born from form generation (document_service)."""
    row = _add_national_service(db, payload, actor=actor, actor_user_id=actor_user_id)
    db.commit()
    db.refresh(row)
    _cache_invalidate_employee(row.employee_id)
    return row


def create_national_service(
    db: Session, payloads: Sequence[LeaveCreate], *, actor: str, actor_user_id: int
) -> list[int]:
    """One record per person, all or none."""
    clash = sorted(
        payload.employee_id
        for payload in payloads
        if db.scalar(
            select(Leave.id).where(
                Leave.employee_id == payload.employee_id,
                Leave.leave_type == payload.leave_type,
                Leave.start_date == payload.start_date,
                Leave.end_date == payload.end_date,
                Leave.deleted_at.is_(None),
            )
        )
        is not None
    )
    if clash:
        raise ConflictError(
            "LEAVE_DUPLICATE",
            f"These dates are already recorded for: {', '.join(clash)}.",
            employees=", ".join(clash),
        )
    rows = [
        _add_national_service(db, payload, actor=actor, actor_user_id=actor_user_id)
        for payload in payloads
    ]
    db.commit()
    for row in rows:
        _cache_invalidate_employee(row.employee_id)
    return [row.id for row in rows]


def _add_national_service(
    db: Session, payload: LeaveCreate, *, actor: str | None, actor_user_id: int | None
) -> Leave:
    if leave_lifecycle.classify_group(payload.leave_type) != "national_service":
        raise ValidationFailedError(
            "LEAVE_TYPE_UNSUPPORTED",
            "Manual records are National Service only; other kinds come from form generation",
            leave_type=payload.leave_type,
        )
    if db.get(Employee, payload.employee_id) is None:
        raise NotFoundError(
            "EMPLOYEE_NOT_FOUND",
            f"Employee {payload.employee_id!r} does not exist",
            id=payload.employee_id,
        )
    if payload.end_date < payload.start_date:
        raise ValidationFailedError(
            "LEAVE_DATES_INVALID", "end_date must be on or after start_date"
        )

    row = Leave(
        employee_id=payload.employee_id,
        leave_type=payload.leave_type,
        start_date=payload.start_date,
        end_date=payload.end_date,
        days=(payload.end_date - payload.start_date).days + 1,
        status=leave_lifecycle.birth_status(payload.leave_type),
        notes=payload.notes,
        request_date=_utcnow().date(),
    )
    db.add(row)
    db.flush()
    _audit(
        db,
        "leave.created",
        row.id,
        actor,
        {"leave_type": row.leave_type, "actor_user_id": actor_user_id},
    )
    _enqueue_leave_reevaluation(
        db,
        before=None,
        after=row,
        reason_code="LEAVE_CREATED",
    )
    return row


def set_training_cover(
    db: Session,
    *,
    enrolment_id: int,
    employee_id: str,
    leave_type: str,
    stretches: Sequence[tuple[date, date]],
) -> None:
    """Make an enrolment's cover exactly ``stretches``; flushes, never commits.

    A leave row is one unbroken range, so a missed middle day needs two rows.
    Every changed range, old and new, is queued for attendance.
    """
    wanted = dict.fromkeys(stretches)
    now = _utcnow()
    for row in db.scalars(
        select(Leave).where(Leave.training_enrolment_id == enrolment_id, Leave.deleted_at.is_(None))
    ).all():
        span = (row.start_date, row.end_date)
        if span in wanted and row.leave_type == leave_type:
            del wanted[span]
            continue
        before = _workforce_leave_snapshot(row)
        row.deleted_at = row.updated_at = now
        _enqueue_leave_reevaluation(
            db, before=before, after=row, reason_code="TRAINING_COVER_CHANGED"
        )
    db.flush()
    for start, end in wanted:
        row = Leave(
            employee_id=employee_id,
            leave_type=leave_type,
            start_date=start,
            end_date=end,
            days=(end - start).days + 1,
            status=leave_lifecycle.birth_status(leave_type),
            request_date=now.date(),
            training_enrolment_id=enrolment_id,
        )
        db.add(row)
        _enqueue_leave_reevaluation(
            db, before=None, after=row, reason_code="TRAINING_COVER_CHANGED"
        )
    db.flush()
    _cache_invalidate_employee(employee_id)


# Path separators / control chars PLUS unicode bidi-control, zero-width and BOM
# codepoints (U+200B-U+200F, U+202A-U+202E, U+2066-U+2069, U+FEFF) that pass
# isalnum but enable display-name spoofing (e.g. RIGHT-TO-LEFT OVERRIDE).
_UNSAFE_CHARS = re.compile(
    # Path separators / control chars PLUS unicode bidi-control, zero-width
    # and BOM codepoints that pass ``isalnum`` but enable display-name
    # spoofing (e.g. U+202E RIGHT-TO-LEFT OVERRIDE in a filename).
    '[\\/:*?"<>|\x00-\x1f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]'
)


def _safe_filename(filename: str) -> str:
    name = filename.replace("\\", "/").rsplit("/", 1)[-1]
    name = _UNSAFE_CHARS.sub("_", name).strip().strip(".")
    return name or "certificate"


def add_certificate(
    db: Session, leave_id: int, filename: str, data: bytes, *, actor: str | None = None
) -> Leave:
    """Attach the National Service completion certificate; completes the record.

    Re-uploading on a Completed record replaces the file (status unchanged).
    """
    row = get_leave(db, leave_id)
    if not leave_lifecycle.accepts_certificate(row.leave_type):
        raise ValidationFailedError(
            "LEAVE_CERT_UNSUPPORTED",
            f"{row.leave_type!r} records do not take a completion certificate",
            leave_type=row.leave_type,
        )
    current = leave_lifecycle.canonical_status(row.status)
    if current not in ("Pending", "Completed"):
        raise ValidationFailedError(
            "LEAVE_STATE_FORBIDDEN",
            f"Cannot attach a certificate to a {row.status!r} record",
            current_status=row.status,
        )

    # Size guards — parity with book_service.add_attachment / MAX_ATTACHMENT_BYTES.
    MAX_CERTIFICATE_BYTES = 25 * 1024 * 1024  # 25 MiB
    if len(data) == 0:
        raise ValidationFailedError("LEAVE_CERT_EMPTY", "Uploaded certificate is empty")
    if len(data) > MAX_CERTIFICATE_BYTES:
        raise ValidationFailedError(
            "LEAVE_CERT_TOO_LARGE",
            f"Certificate exceeds {MAX_CERTIFICATE_BYTES // (1024 * 1024)} MiB",
            size=len(data),
        )

    data_dir = get_settings().data_dir
    dest_dir = data_dir / "leave_certificates" / str(leave_id)
    dest_dir.mkdir(parents=True, exist_ok=True)
    dest = dest_dir / _safe_filename(filename)
    dest.write_bytes(data)

    row.certificate_path = dest.relative_to(data_dir).as_posix()
    # The certificate no longer completes NS — it is the proof that GATES the
    # return form. file_return() is what sets Completed. Status stays Pending.
    _audit(db, "leave.certificate_added", leave_id, actor, {"filename": dest.name})
    row.updated_at = _utcnow()
    db.commit()
    db.refresh(row)
    _cache_invalidate_employee(row.employee_id)
    return row


def file_return(
    db: Session,
    leave_id: int,
    *,
    resumption_date: date,
    delay_reason: str | None = None,
    manager_id: int | None = None,
    submitter_id: int | None = None,
    actor: str | None = None,
    current_user: User | None = None,
) -> Leave:
    """File the Duty Resumption (return) form for a returnable leave.

    Generates the Duty Resumption document with the picked submitter's
    signature in the employee cell, else the employee's saved vault signature
    when present (an unknown submitter id raises ``SUBMITTER_NOT_FOUND``); the
    manager signs through the book approval chain.
    Attaches the result to THIS leave (no standalone register row), records
    the return date, and sets status -> Completed.
    NS requires a certificate already on file.
    """
    from app.services import document_service  # local import: avoid cycle

    row = get_leave(db, leave_id)
    has_cert = bool(row.certificate_path)
    if not leave_lifecycle.can_file_return(row.leave_type, row.status, has_certificate=has_cert):
        if leave_lifecycle.classify_group(row.leave_type) == "national_service" and not has_cert:
            raise ValidationFailedError(
                "LEAVE_RETURN_NEEDS_CERTIFICATE",
                "Upload the completion certificate before filing the return form",
                current_status=row.status,
            )
        raise ValidationFailedError(
            "LEAVE_RETURN_FORBIDDEN",
            f"A {row.leave_type!r} record in state {row.status!r} cannot file a return form",
            current_status=row.status,
        )
    if resumption_date < row.start_date:
        raise ValidationFailedError(
            "LEAVE_RETURN_DATE_INVALID",
            "resumption_date must be on or after the leave start date",
        )

    fields: dict[str, Any] = {
        "first_date_leave": row.start_date.strftime("%d/%m/%Y"),
        "last_date_leave": row.end_date.strftime("%d/%m/%Y"),
        "leave_type": row.leave_type,
        "resumption_date": resumption_date.strftime("%d/%m/%Y"),
        "delay_reason": delay_reason or "",
    }
    document_service.generate_document(
        db,
        employee_id=row.employee_id,
        template_id="Duty Resumption Form",
        fields=fields,
        manager_id=manager_id,
        submitter_id=submitter_id,
        embed_signature={"employee": True},
        current_user=current_user,
        return_for_leave_id=leave_id,
        # The return dialog never notified the employee; its approval doesn't either.
        notify_employee="silent",
    )

    # generate_document already linked the doc + committed. Now complete the leave.
    db.refresh(row)
    before = _workforce_leave_snapshot(row)
    old = row.status
    row.return_date = resumption_date
    last_doc = (
        db.execute(
            select(Document).where(Document.leave_id == leave_id).order_by(Document.id.desc())
        )
        .scalars()
        .first()
    )
    row.return_doc_path = (last_doc.pdf_path or last_doc.docx_path) if last_doc else None
    row.status = "Completed"
    row.updated_at = _utcnow()
    _audit(db, "leave.status_changed", leave_id, actor, {"from": old, "to": "Completed"})
    _audit(
        db,
        "leave.return_filed",
        leave_id,
        actor,
        {"resumption_date": str(resumption_date)},
    )
    _enqueue_leave_reevaluation(
        db,
        before=before,
        after=row,
        reason_code="LEAVE_COMPLETED",
    )
    db.commit()
    db.refresh(row)
    _cache_invalidate_employee(row.employee_id)
    return row


def get_certificate_file(db: Session, leave_id: int) -> Path:
    row = get_leave(db, leave_id)
    if not row.certificate_path:
        raise NotFoundError(
            "LEAVE_CERT_NOT_FOUND", f"Leave {leave_id} has no certificate", id=leave_id
        )
    data_dir = get_settings().data_dir
    data_dir_resolved = data_dir.resolve()
    path = (data_dir / row.certificate_path).resolve()
    if data_dir_resolved not in path.parents or not path.is_file():
        raise NotFoundError(
            "LEAVE_CERT_NOT_FOUND", f"Certificate file for leave {leave_id} is missing", id=leave_id
        )
    return path


def soft_delete_leave(db: Session, leave_id: int, *, actor: str | None = None) -> None:
    row = get_leave(db, leave_id)
    if row.training_enrolment_id is not None:
        raise ValidationFailedError(
            "LEAVE_BELONGS_TO_TRAINING", "Change this record from its training course."
        )
    before = _workforce_leave_snapshot(row)
    row.deleted_at = _utcnow()
    row.updated_at = _utcnow()
    _audit(db, "leave.deleted", leave_id, actor, {})
    _enqueue_leave_reevaluation(
        db,
        before=before,
        after=row,
        reason_code="LEAVE_DELETED",
    )
    db.commit()
    _cache_invalidate_employee(row.employee_id)


def compute_balance(
    db: Session,
    employee_id: str,
    *,
    as_of: date,
) -> LeaveBalanceRead:
    cached = _cache_get((employee_id, as_of))
    if cached is not None:
        return cached

    emp = db.get(Employee, employee_id)
    if emp is None:
        raise NotFoundError(
            "EMPLOYEE_NOT_FOUND",
            f"Employee {employee_id!r} does not exist",
            id=employee_id,
        )

    history = _DbLeaveHistory(db)
    as_of_dt = datetime(as_of.year, as_of.month, as_of.day)
    doj_dt = datetime(emp.doj.year, emp.doj.month, emp.doj.day) if emp.doj is not None else None
    result = LeaveBalance(history).compute(employee_id, doj_dt, as_of=as_of_dt)

    # Available annual days = accrual + carry-over, capped (mirrors the
    # ``total_available`` clamp inside LeaveBalance._annual). Equivalent to
    # annual_remaining + annual_taken pre-clamp; computed here so the API
    # exposes the progress-meter denominator without recomputing the cap.
    annual_total = round(min(result.annual_accrued + result.carry_over, TOTAL_AVAILABLE_CAP), 1)

    balance_read = LeaveBalanceRead(
        employee_id=employee_id,
        as_of=as_of,
        annual_accrued=result.annual_accrued,
        annual_total=annual_total,
        annual_taken=result.annual_taken,
        annual_remaining=result.annual,
        sick_taken=result.sick_taken,
        sick_remaining=result.sick_remaining,
        carry_over=result.carry_over,
        eligible=result.eligible,
        message=result.message,
    )

    _cache_set((employee_id, as_of), balance_read)
    return balance_read


# ---------------------------------------------------------------------------
# Internal helpers
# ---------------------------------------------------------------------------


def _utcnow() -> datetime:
    from datetime import UTC

    return datetime.now(UTC).replace(tzinfo=None)


def _workforce_leave_snapshot(row: Leave) -> Leave:
    """Capture the fields that determine an attendance leave decision pre-mutation."""
    return Leave(
        id=row.id,
        employee_id=row.employee_id,
        leave_type=row.leave_type,
        start_date=row.start_date,
        end_date=row.end_date,
        return_date=row.return_date,
        status=row.status,
        days=row.days,
        deleted_at=row.deleted_at,
    )


def _leave_transition_reason(status: str) -> str:
    canonical = leave_lifecycle.canonical_status(status).upper()
    return f"LEAVE_{canonical}"


def _enqueue_leave_reevaluation(
    db: Session,
    *,
    before: Leave | None,
    after: Leave | None,
    reason_code: str,
) -> None:
    """Enqueue every affected attendance date before the caller commits."""
    from app.services.attendance_queue_service import enqueue_evaluation
    from app.services.workforce_leave import affected_reevaluation_windows

    # Training cover is settled by its own course.
    if before is not None and not leave_lifecycle.is_training(before.leave_type):
        training_absence.settle_days(db, before.employee_id, before.start_date, before.end_date)
    now = datetime.now(UTC)
    for window in affected_reevaluation_windows(before=before, after=after):
        enqueue_evaluation(
            db,
            employee_id=window.employee_id,
            window_start_at=datetime.combine(
                window.start_date, datetime.min.time(), tzinfo=_WORKFORCE_TIMEZONE
            ).astimezone(UTC),
            window_end_at=datetime.combine(
                window.end_date + timedelta(days=1),
                datetime.min.time(),
                tzinfo=_WORKFORCE_TIMEZONE,
            ).astimezone(UTC),
            reason_code=reason_code,
            now=now,
        )


def _audit(
    db: Session,
    action: str,
    leave_id: int,
    actor: str | None,
    payload: dict[str, Any],
) -> None:
    log = AuditLog(
        actor=actor,
        action=action,
        entity_type="leave",
        entity_id=str(leave_id),
        payload=json.dumps(payload),
    )
    db.add(log)


def list_annual_overlapping(
    db: Session,
    *,
    month_start: date,
    month_end: date,
    duty_unit: str | None = None,
    site: str | None = None,
) -> list[Leave]:
    """Approved, non-deleted annual leaves overlapping [month_start, month_end].

    Overlap = start_date <= month_end AND end_date >= month_start. Annual-type
    and canonical-Approved filtering happen in Python (both are stored as
    inconsistent bilingual free-text, so an ORM equality filter is unsafe).
    A unit-scoped read also loads each leave's employee from the unit join;
    ``site`` narrows it to that unit at one site.
    """
    stmt = select(Leave).where(
        Leave.deleted_at.is_(None),
        Leave.start_date <= month_end,
        Leave.end_date >= month_start,
    )
    if duty_unit is not None:
        stmt = (
            stmt.join(Leave.employee)
            .where(Employee.duty_unit == duty_unit)
            .options(contains_eager(Leave.employee))
        )
        if site is not None:
            stmt = stmt.where(Employee.site == site)
    stmt = stmt.order_by(Leave.employee_id, Leave.start_date)
    return [
        lv
        for lv in db.scalars(stmt)
        if leave_lifecycle.is_annual(lv.leave_type)
        and leave_lifecycle.canonical_status(lv.status) == "Approved"
    ]


# The leave report files under الإحصائيات والتقارير الشهرية (Statistics & monthly
# reports) in the General Book classification index.
REPORT_CLASSIFICATION = "6/1"


def _prepared_by_html(db: Session, user: User, signature: Path) -> str:
    """«إعداد»: the preparer's name, job title, saved signature and today's
    date, centred like the Report paper's signature block. Each line keeps with
    the next, so the block never splits across pages."""
    emp = db.get(Employee, user.employee_id) if user.employee_id else None
    name = (emp.name_ar or emp.name_en or "") if emp is not None else ""
    name = name or user.display_name or user.email
    title = (emp.position_ar or emp.position or "").strip() if emp is not None else ""
    image = base64.b64encode(signature.read_bytes()).decode("ascii")
    today = datetime.now(_WORKFORCE_TIMEZONE).strftime("%d/%m/%Y")
    keep = 'dir="rtl" style="text-align:center;page-break-after:avoid"'
    lines = [
        "&nbsp;",
        "<b>إعداد</b>",
        f"الإسم: {html.escape(name)}",
        *([f"المسمى الوظيفي: {html.escape(title)}"] if title else []),
        f'التوقيع: <img src="data:image/png;base64,{image}" width="120">',
    ]
    return "".join(f"<p {keep}>{line}</p>" for line in lines) + (
        f'<p dir="rtl" style="text-align:center">التاريخ: {today}</p>'
    )


def send_report_for_approval(
    db: Session,
    user: User,
    *,
    subject: str,
    body_html: str,
    approver_user_id: int,
    attachments: Sequence[GenerateAttachmentSpec] = (),
) -> tuple[int, str]:
    """File the leave report as a General Book signed by its preparer and send
    it to *approver_user_id*, whose approval embeds the manager signature.

    Everything that can refuse runs before the book is minted, so a refusal
    never leaves an orphan draft. Returns ``(book_id, ref)``.
    """
    book_service.require_record_type_access(
        db,
        user,
        category_id=document_service.record_category_for_template("General Book"),
        service_id="General Book",
        classification_code=REPORT_CLASSIFICATION,
    )
    approver = db.get(User, approver_user_id)
    if approver is None or approver.status != "active":
        raise ValidationFailedError(
            "APPROVER_NOT_ELIGIBLE", "The chosen signing manager is not an active user account."
        )
    signature = user_signature_service.resolve_signature(user)
    if signature is None:
        raise ValidationFailedError(
            "SIGNATURE_REQUIRED", "Save your signature in Settings before sending a report."
        )
    # The printed manager block names the approver when they are a linked
    # manager; the addressee line («السيد \ … المحترم») names them either way.
    manager = db.scalar(select(Manager).where(Manager.user_id == approver.id, Manager.active))
    addressee = (
        (manager.title or manager.name_ar or manager.name_en) if manager is not None else None
    ) or (approver.display_name or approver.email)
    result = document_service.generate_document(
        db,
        employee_id=None,
        template_id="General Book",
        fields={
            "subject": subject,
            "recipient_name": addressee,
            "body": body_html + _prepared_by_html(db, user, signature),
        },
        manager_id=manager.id if manager is not None else None,
        current_user=user,
        commit=True,
        classification_code=REPORT_CLASSIFICATION,
        attachments=attachments,
        record_access_user=user,
    )
    assert result.book_id is not None  # commit=True always files a book
    book_service.submit_for_approval(
        db,
        result.book_id,
        priority="Normal",
        approver_user_id=approver.id,
        reviewer_user_ids=[],
        submitted_by_user_id=user.id,
    )
    return result.book_id, result.ref_number


__all__ = [
    "add_certificate",
    "compute_balance",
    "create_leave",
    "file_return",
    "get_certificate_file",
    "get_leave",
    "list_annual_overlapping",
    "list_for_employee",
    "list_leaves",
    "send_report_for_approval",
    "soft_delete_leave",
    "update_leave",
]
