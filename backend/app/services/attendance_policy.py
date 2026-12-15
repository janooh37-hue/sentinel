"""Approved attendance policy resolution for materialized attendance cases."""

from __future__ import annotations

from datetime import date

from sqlalchemy import and_, func, or_, select
from sqlalchemy.orm import Session
from sqlalchemy.sql import Select
from sqlalchemy.sql.elements import ColumnElement

from app.db.workforce_models import (
    AttendanceCase,
    WorkAttendancePolicy,
    WorkShiftDefinition,
    WorkShiftOccurrence,
    WorkShiftOverride,
)
from app.services.friday_attendance import SHIFT_FRIDAY_DUTY
from app.services.workforce_seed_service import SHIFT_OFFICE


def _policy_statement(
    *,
    operational_date: date,
    shift_definition_id: int | ColumnElement[int] | None,
    fallback_shift_id: ColumnElement[int] | None = None,
) -> Select[WorkAttendancePolicy]:
    exact_shift = WorkAttendancePolicy.shift_definition_id == shift_definition_id
    shift_matches = or_(WorkAttendancePolicy.shift_definition_id.is_(None), exact_shift)
    statement = select(WorkAttendancePolicy)
    if fallback_shift_id is not None:
        shift_matches = or_(
            shift_matches, WorkAttendancePolicy.shift_definition_id == fallback_shift_id
        )
        statement = statement.order_by(
            and_(exact_shift, WorkAttendancePolicy.shift_definition_id.is_not(None)).desc()
        )
    return statement.where(
        WorkAttendancePolicy.approved_at.is_not(None),
        WorkAttendancePolicy.effective_from <= operational_date,
        or_(
            WorkAttendancePolicy.effective_to.is_(None),
            WorkAttendancePolicy.effective_to > operational_date,
        ),
        shift_matches,
    ).order_by(
        WorkAttendancePolicy.shift_definition_id.is_not(None).desc(),
        WorkAttendancePolicy.effective_from.desc(),
        WorkAttendancePolicy.id.desc(),
    )


def policy_for(
    db: Session,
    *,
    operational_date: date,
    shift_definition_id: int | None,
) -> WorkAttendancePolicy | None:
    """Return the most-specific approved policy in force on an operational date."""
    return db.scalars(
        _policy_statement(
            operational_date=operational_date,
            shift_definition_id=shift_definition_id,
        )
    ).first()


def policy_for_case(
    db: Session,
    case: AttendanceCase,
    *,
    override_shift_definition_id: int | None = None,
) -> WorkAttendancePolicy | None:
    """Resolve policy from the case's schedule source, then the approved default."""
    shift_definition_id: int | ColumnElement[int] | None = override_shift_definition_id
    if case.shift_occurrence_id is not None:
        occurrence_shift_definition_id = (
            select(WorkShiftOccurrence.shift_definition_id)
            .where(WorkShiftOccurrence.id == case.shift_occurrence_id)
            .scalar_subquery()
        )
        shift_definition_id = func.coalesce(
            occurrence_shift_definition_id,
            override_shift_definition_id,
        )
    elif (
        shift_definition_id is None
        and case.shift_override_id is not None
        and case.shift_code_snapshot == SHIFT_FRIDAY_DUTY
    ):
        shift_definition_id = (
            select(WorkShiftOverride.shift_definition_id)
            .where(WorkShiftOverride.id == case.shift_override_id)
            .scalar_subquery()
        )
    # Friday is an office assignment with a shorter window. A specific Friday
    # policy wins, then the approved office rules, then the site-wide default.
    fallback = (
        select(WorkShiftDefinition.id)
        .where(WorkShiftDefinition.code == SHIFT_OFFICE)
        .scalar_subquery()
        if case.shift_code_snapshot == SHIFT_FRIDAY_DUTY
        else None
    )
    return db.scalars(
        _policy_statement(
            operational_date=case.operational_date,
            shift_definition_id=shift_definition_id,
            fallback_shift_id=fallback,
        )
    ).first()


def max_approved_match_after_minutes(db: Session) -> int:
    """Bound checkout offsets even for historical and shift-specific policies."""
    return db.execute(
        select(func.coalesce(func.max(WorkAttendancePolicy.match_after_minutes), 0)).where(
            WorkAttendancePolicy.approved_at.is_not(None)
        )
    ).scalar_one()


__all__ = ["max_approved_match_after_minutes", "policy_for", "policy_for_case"]
