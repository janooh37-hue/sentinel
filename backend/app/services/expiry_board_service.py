"""Renewals board: employee document follow-ups and stage changes.

A follow-up applies only while the employee's current expiry equals its
``expiry_date``. Changed dates close the row lazily on the next board read and
appear as Renewed for 30 days — no employee edit path is hooked. ``closed_at``
uses the employee's last update when it is after the follow-up was created,
otherwise the moment the mismatch was observed.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from datetime import UTC, date, datetime
from typing import cast

from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.api.errors import ConflictError, NotFoundError
from app.config import get_settings
from app.core.clock import ORGANIZATION_TIMEZONE, organization_today, utcnow
from app.core.phone import normalize_phone
from app.db.models import AuditLog, Employee, ExpiryFollowup, User
from app.schemas.employee import WORKING_STATUSES
from app.schemas.expiry import (
    ExpiryActiveStage,
    ExpiryBoardCardOut,
    ExpiryBoardOut,
    ExpiryBoardStage,
    ExpiryMissingDateOut,
    ExpiryStageOut,
)
from app.services.expiry_service import DocType, compute_expiry

_NEEDS_ACTION: ExpiryActiveStage = "needs_action"
_TOLD: ExpiryActiveStage = "told"
_WITH_AUTHORITY: ExpiryActiveStage = "with_authority"
_RENEWED: ExpiryBoardStage = "renewed"
_BOARD_DOCS: tuple[DocType, DocType] = ("uae_id", "passport")

_EXPIRY_FIELDS: dict[DocType, str] = {"uae_id": "uae_id_expiry", "passport": "passport_expiry"}
_DOC_NAMES: dict[DocType, tuple[str, str]] = {
    "uae_id": ("الهوية الإماراتية", "Emirates ID"),
    "passport": ("جواز السفر", "Passport"),
}


def _expiry_of(employee: Employee, doc_type: DocType) -> date | None:
    return employee.uae_id_expiry if doc_type == "uae_id" else employee.passport_expiry


def _local_date(stamp: datetime) -> date:
    return stamp.replace(tzinfo=UTC).astimezone(ORGANIZATION_TIMEZONE).date()


def _message_language(employee: Employee) -> str:
    return "ar" if (employee.msg_language or "ar") == "ar" else "en"


def _message_text(doc_type: DocType, expiry_date: date, days_remaining: int, language: str) -> str:
    name_ar, name_en = _DOC_NAMES[doc_type]
    date_text = expiry_date.strftime("%d/%m/%Y")
    if language == "ar":
        if days_remaining < 0:
            return f"انتهت صلاحية {name_ar}. يرجى تجديدها وإحضار النسخة الجديدة إلى المكتب."
        return (
            f"تنتهي صلاحية {name_ar} في {date_text}. "
            "يرجى البدء بالتجديد وإحضار النسخة الجديدة إلى المكتب."
        )
    if days_remaining < 0:
        return f"Your {name_en} has expired. Please renew it and bring the new copy to the office."
    return (
        f"Your {name_en} expires on {date_text}. "
        "Please start the renewal and bring the new copy to the office."
    )


def _usable_phone(employee: Employee) -> bool:
    return normalize_phone(employee.contact, default_cc=get_settings().sms_country_code) is not None


def reconcile_renewed(db: Session, *, now: datetime | None = None) -> int:
    """Close open follow-ups whose employee expiry date has moved on."""
    stamp = now or utcnow()
    rows = list(db.scalars(select(ExpiryFollowup).where(ExpiryFollowup.closed_at.is_(None))))
    if not rows:
        return 0
    employee_ids = {row.employee_id for row in rows}
    employees = {
        employee.id: employee
        for employee in db.scalars(select(Employee).where(Employee.id.in_(employee_ids)))
    }
    closed = 0
    for row in rows:
        employee = employees.get(row.employee_id)
        if employee is None or _expiry_of(employee, cast(DocType, row.doc_type)) == row.expiry_date:
            continue
        changed_at = employee.updated_at if employee.updated_at is not None else None
        row.closed_at = changed_at if changed_at and changed_at >= row.created_at else stamp
        row.updated_at = stamp
        closed += 1
    return closed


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
        message_text=_message_text(card.doc_type, card.expiry_date, card.days_remaining, language),
    )


def board(db: Session, *, today: date | None = None, within: int = 90) -> ExpiryBoardOut:
    """Working employees' ID/passport board: active stages plus recent renewals."""
    today = today or organization_today()
    if reconcile_renewed(db):
        db.commit()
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
    employee = db.get(Employee, employee_id)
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
        )
    )
    current_stage: ExpiryActiveStage = (
        cast(ExpiryActiveStage, row.stage)
        if row is not None and row.closed_at is None
        else _NEEDS_ACTION
    )
    if current_stage != seen_stage:
        raise ConflictError("EXPIRY_STAGE_CHANGED", "The card moved since it was shown.")

    now = utcnow()
    stage_since: datetime | None = None
    if stage == _NEEDS_ACTION:
        if row is not None and row.closed_at is None:
            db.delete(row)
    else:
        if row is None:
            row = ExpiryFollowup(
                employee_id=employee_id,
                doc_type=doc_type,
                expiry_date=expiry_date,
                stage=stage,
                stage_since=now,
                updated_by_user_id=user.id,
                created_at=now,
                updated_at=now,
            )
            db.add(row)
        else:
            row.stage = stage
            row.stage_since = now
            row.closed_at = None
            row.updated_by_user_id = user.id
            row.updated_at = now
        stage_since = now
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
    try:
        db.commit()
    except IntegrityError:
        # Two people moved the same card out of Needs action at once.
        db.rollback()
        raise ConflictError("EXPIRY_STAGE_CHANGED", "The card moved since it was shown.") from None
    return ExpiryStageOut(
        employee_id=employee_id,
        doc_type=doc_type,
        expiry_date=expiry_date,
        stage=stage,
        stage_since=stage_since,
    )


__all__ = ["board", "change_stage", "reconcile_renewed"]
