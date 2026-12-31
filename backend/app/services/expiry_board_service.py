"""Renewals board: employee document follow-ups and stage changes.

A follow-up applies only while the employee's current expiry equals its
``expiry_date``. ``sync_followups`` runs with the daily reminder and on a board
read: it opens a row for each document due within 90 days and closes the rows
whose date has changed, so no employee edit path is hooked. ``closed_at`` uses
the employee's last update when it is after the follow-up was opened, otherwise
the moment the change was noticed.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from datetime import UTC, date, datetime
from typing import cast

from sqlalchemy import select
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session

from app.api.errors import ConflictError, NotFoundError
from app.config import get_settings
from app.core.clock import ORGANIZATION_TIMEZONE, organization_today, utcnow
from app.core.phone import normalize_phone
from app.db.models import AuditLog, Employee, ExpiryFollowup, User
from app.db.repos._locking import begin_immediate_if_idle
from app.schemas.employee import WORKING_STATUSES
from app.schemas.expiry import (
    ExpiryActiveStage,
    ExpiryBoardCardOut,
    ExpiryBoardOut,
    ExpiryBoardStage,
    ExpiryMissingDateOut,
    ExpiryStageOut,
)
from app.services import notify_format as nf
from app.services.expiry_service import DocType, compute_expiry

_NEEDS_ACTION: ExpiryActiveStage = "needs_action"
_TOLD: ExpiryActiveStage = "told"
_WITH_AUTHORITY: ExpiryActiveStage = "with_authority"
_RENEWED: ExpiryBoardStage = "renewed"
# As far ahead as the board looks by default.
_TRACK_DAYS = 90
_BOARD_DOCS: tuple[DocType, DocType] = ("uae_id", "passport")

_EXPIRY_FIELDS: dict[DocType, str] = {"uae_id": "uae_id_expiry", "passport": "passport_expiry"}
_MESSAGE_DOCS_AR: dict[DocType, tuple[str, str]] = {
    "uae_id": ("هويتك الإماراتية", "تجديدها"),
    "passport": ("جواز سفرك", "تجديده"),
}
_MESSAGE_DOCS_EN: dict[DocType, str] = {"uae_id": "Emirates ID", "passport": "passport"}


def _expiry_of(employee: Employee, doc_type: DocType) -> date | None:
    return employee.uae_id_expiry if doc_type == "uae_id" else employee.passport_expiry


def _local_date(stamp: datetime) -> date:
    return stamp.replace(tzinfo=UTC).astimezone(ORGANIZATION_TIMEZONE).date()


def _message_language(employee: Employee) -> str:
    return "ar" if (employee.msg_language or "ar") == "ar" else "en"


def _message_text(
    employee: Employee, doc_type: DocType, expiry_date: date, days_remaining: int, language: str
) -> str:
    """Signed like the other texts an employee gets, because this one goes out as it is."""
    name = nf.employee_name(employee, language)
    day = nf.fmt_date(expiry_date)
    expired = days_remaining < 0
    if language == "ar":
        doc, renew = _MESSAGE_DOCS_AR[doc_type]
        return (
            f"عزيزي {name}،\n"
            f"{'انتهت' if expired else 'تنتهي'} صلاحية {doc} بتاريخ {day}.\n"
            f"يرجى {renew if expired else 'البدء بالتجديد'} وإحضار النسخة الجديدة إلى "
            f"{nf.ADMIN_OFFICE_AR}.\n"
            "إدارة مركز الإصلاح والتأهيل بالوثبة"
        )
    doc = _MESSAGE_DOCS_EN[doc_type]
    return (
        f"Dear {name},\n"
        f"Your {doc} {'expired' if expired else 'expires'} on {day}.\n"
        f"Please {'renew it' if expired else 'start the renewal'} and bring the new copy "
        "to the administration office.\n"
        "Al Wathba Rehabilitation Centre"
    )


def _usable_phone(employee: Employee) -> bool:
    return normalize_phone(employee.contact, default_cc=get_settings().sms_country_code) is not None


def _due(employee: Employee, today: date) -> list[tuple[DocType, date]]:
    out: list[tuple[DocType, date]] = []
    for doc_type in _BOARD_DOCS:
        expiry = _expiry_of(employee, doc_type)
        if expiry is not None and (expiry - today).days <= _TRACK_DAYS:
            out.append((doc_type, expiry))
    return out


def _apply_followups(db: Session, *, today: date, now: datetime, dry_run: bool) -> bool:
    """Close rows whose date moved on and open one for each due document."""
    fresh = {"populate_existing": True}
    employees = {
        employee.id: employee for employee in db.scalars(select(Employee), execution_options=fresh)
    }
    rows = {
        (row.employee_id, row.doc_type, row.expiry_date): row
        for row in db.scalars(select(ExpiryFollowup), execution_options=fresh)
    }
    changed = False
    for row in rows.values():
        if row.closed_at is not None:
            continue
        employee = employees.get(row.employee_id)
        if employee is None:
            continue  # Its number was corrected between the two reads above.
        if _expiry_of(employee, cast(DocType, row.doc_type)) == row.expiry_date:
            continue
        changed = True
        if dry_run:
            return True
        # The employee's last save is the closest record of when the date changed.
        row.closed_at = employee.updated_at if employee.updated_at >= row.created_at else now
        row.updated_at = now
    for employee in employees.values():
        if employee.status not in WORKING_STATUSES:
            continue
        for doc_type, expiry in _due(employee, today):
            known = rows.get((employee.id, doc_type, expiry))
            if known is not None and known.closed_at is None:
                continue
            changed = True
            if dry_run:
                return True
            if known is None:
                known = ExpiryFollowup(
                    employee_id=employee.id, doc_type=doc_type, expiry_date=expiry, created_at=now
                )
                db.add(known)
            known.stage = _NEEDS_ACTION
            known.stage_since = now
            known.closed_at = None
            known.updated_at = now
    return changed


def sync_followups(db: Session, *, today: date, now: datetime | None = None) -> None:
    """Bring the follow-ups in line with the employees' current dates."""
    stamp = now or utcnow()
    if not _apply_followups(db, today=today, now=stamp, dry_run=True):
        return
    # Another viewer may be doing the same: decide again once the lock is held.
    try:
        begin_immediate_if_idle(db)
    except OperationalError:
        # Another writer is busy. The board does not need this: the next read catches up.
        db.rollback()
        return
    _apply_followups(db, today=today, now=stamp, dry_run=False)
    db.commit()


@dataclass(frozen=True)
class _Card:
    employee: Employee
    doc_type: DocType
    expiry_date: date
    days_remaining: int
    stage: ExpiryBoardStage
    stage_since: datetime | None
    no_news_days: int | None


def _card_out(card: _Card) -> ExpiryBoardCardOut:
    language = _message_language(card.employee)
    return ExpiryBoardCardOut(
        employee_id=card.employee.id,
        name_en=card.employee.name_en,
        name_ar=card.employee.name_ar,
        doc_type=card.doc_type,
        expiry_date=card.expiry_date,
        days_remaining=card.days_remaining,
        stage=card.stage,
        stage_since=card.stage_since,
        no_news_days=card.no_news_days,
        has_usable_phone=_usable_phone(card.employee),
        message_language=language,
        message_text=_message_text(
            card.employee, card.doc_type, card.expiry_date, card.days_remaining, language
        ),
    )


def board(db: Session, *, today: date | None = None, within: int = 90) -> ExpiryBoardOut:
    """Working employees' ID/passport board: active stages plus recent renewals."""
    today = today or organization_today()
    sync_followups(db, today=today)
    employees = list(
        db.scalars(
            select(Employee)
            .where(Employee.status.in_(WORKING_STATUSES))
            .order_by(Employee.name_en, Employee.id)
        )
    )
    by_id = {employee.id: employee for employee in employees}
    listed = (
        compute_expiry(employees, today=today, within=within, doc_type="all") if employees else []
    )
    followups = (
        list(db.scalars(select(ExpiryFollowup).where(ExpiryFollowup.employee_id.in_(by_id.keys()))))
        if by_id
        else []
    )

    active: dict[tuple[str, DocType], ExpiryFollowup] = {}
    renewed: dict[tuple[str, DocType], ExpiryFollowup] = {}
    for row in followups:
        doc_type = cast(DocType, row.doc_type)
        key = (row.employee_id, doc_type)
        employee = by_id.get(row.employee_id)
        if employee is None:
            continue
        current = _expiry_of(employee, doc_type)
        if row.closed_at is None and current == row.expiry_date:
            if row.stage != _NEEDS_ACTION:
                active[key] = row
        elif row.closed_at is not None:
            closed_at = row.closed_at
            closed_day = _local_date(closed_at)
            age = (today - closed_day).days
            # An earlier date is a correction of a typing error, not a renewal.
            if 0 <= age <= 30 and current is not None and current > row.expiry_date:
                previous = renewed.get(key)
                if previous is None or closed_at >= cast(datetime, previous.closed_at):
                    renewed[key] = row

    cards: list[_Card] = []
    seen: set[tuple[str, DocType]] = set()
    for item in listed:
        if item.doc_type not in ("uae_id", "passport"):
            continue
        doc_type = item.doc_type
        key = (item.employee_id, doc_type)
        # "All dates" includes years ahead. A recent renewal is not actionable
        # again until the replacement enters the tracking window.
        if key in renewed and item.days_remaining > _TRACK_DAYS and key not in active:
            continue
        employee = by_id.get(item.employee_id)
        if employee is None:
            continue
        seen.add(key)
        active_row = active.get(key)
        if active_row is not None:
            no_news = max(0, (today - _local_date(active_row.stage_since)).days)
            cards.append(
                _Card(
                    employee,
                    doc_type,
                    item.expiry_date,
                    item.days_remaining,
                    cast(ExpiryBoardStage, active_row.stage),
                    active_row.stage_since,
                    no_news,
                )
            )
        else:
            cards.append(
                _Card(
                    employee,
                    doc_type,
                    item.expiry_date,
                    item.days_remaining,
                    _NEEDS_ACTION,
                    None,
                    None,
                )
            )
    for key, row in active.items():
        if key in seen:
            continue
        employee = by_id.get(key[0])
        if employee is None:
            continue
        seen.add(key)
        days = (row.expiry_date - today).days
        no_news = max(0, (today - _local_date(row.stage_since)).days)
        cards.append(
            _Card(
                employee,
                key[1],
                row.expiry_date,
                days,
                cast(ExpiryBoardStage, row.stage),
                row.stage_since,
                no_news,
            )
        )
    for key, row in renewed.items():
        # Renewed to a date already due again: the card to act on is enough.
        if key in seen:
            continue
        employee = by_id.get(key[0])
        if employee is None:
            continue
        current = _expiry_of(employee, key[1])
        if current is None:
            continue
        cards.append(
            _Card(
                employee,
                key[1],
                current,
                (current - today).days,
                _RENEWED,
                row.closed_at,
                None,
            )
        )

    stage_order = {_NEEDS_ACTION: 0, _TOLD: 1, _WITH_AUTHORITY: 2, _RENEWED: 3}
    cards.sort(
        key=lambda card: (stage_order[card.stage], card.days_remaining, card.employee.name_en)
    )
    missing: list[ExpiryMissingDateOut] = []
    for employee in employees:
        for doc_type in _BOARD_DOCS:
            if _expiry_of(employee, doc_type) is None:
                missing.append(
                    ExpiryMissingDateOut(
                        employee_id=employee.id,
                        name_en=employee.name_en,
                        name_ar=employee.name_ar,
                        doc_type=doc_type,
                    )
                )
    return ExpiryBoardOut(items=[_card_out(card) for card in cards], missing=missing)


def change_stage(
    db: Session,
    *,
    user: User,
    employee_id: str,
    doc_type: DocType,
    expiry_date: date,
    seen_stage: ExpiryActiveStage,
    stage: ExpiryActiveStage,
) -> ExpiryStageOut:
    """Apply a stage change after checking the date and seen stage still match."""
    # Two people can move the same card: read its stage only once the lock is held.
    begin_immediate_if_idle(db)
    employee = db.get(Employee, employee_id, populate_existing=True)
    if employee is None:
        raise NotFoundError("EMPLOYEE_NOT_FOUND", f"Employee {employee_id!r} does not exist")
    if employee.status not in WORKING_STATUSES:
        raise ConflictError("EXPIRY_CHANGED", "This employee is no longer active.")
    current_expiry = _expiry_of(employee, doc_type)
    if current_expiry is None or current_expiry != expiry_date:
        raise ConflictError("EXPIRY_CHANGED", "This expiry date is no longer current.")
    row = db.scalar(
        select(ExpiryFollowup).where(
            ExpiryFollowup.employee_id == employee_id,
            ExpiryFollowup.doc_type == doc_type,
            ExpiryFollowup.expiry_date == expiry_date,
        ),
        execution_options={"populate_existing": True},
    )
    current_stage: ExpiryActiveStage = (
        cast(ExpiryActiveStage, row.stage)
        if row is not None and row.closed_at is None
        else _NEEDS_ACTION
    )
    if current_stage != seen_stage:
        raise ConflictError("EXPIRY_STAGE_CHANGED", "The card moved since it was shown.")

    now = utcnow()
    if row is None:
        row = ExpiryFollowup(
            employee_id=employee_id, doc_type=doc_type, expiry_date=expiry_date, created_at=now
        )
        db.add(row)
    row.stage = stage
    row.stage_since = now
    row.closed_at = None
    row.updated_by_user_id = user.id
    row.updated_at = now
    db.add(
        AuditLog(
            actor=user.employee_id or user.email,
            action="expiry_followup_stage",
            entity_type="employee",
            entity_id=employee_id,
            payload=json.dumps(
                {
                    "doc_type": doc_type,
                    "expiry_date": expiry_date.isoformat(),
                    "from": current_stage,
                    "to": stage,
                },
                ensure_ascii=False,
            ),
        )
    )
    db.commit()
    return ExpiryStageOut(
        employee_id=employee_id,
        doc_type=doc_type,
        expiry_date=expiry_date,
        stage=stage,
        stage_since=now,
    )


__all__ = ["board", "change_stage", "sync_followups"]
