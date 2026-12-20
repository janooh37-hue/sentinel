"""Project recorded temporary duty events and a cover's natural finish."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime

from sqlalchemy import func, literal, null, select, union_all
from sqlalchemy.orm import Session

from app.core.clock import utcnow
from app.db.models import Employee, User
from app.db.workforce_models import DutyCover, DutyCoverEvent
from app.schemas.employee_activity import DutyCoverActivityRead
from app.services import perm_service
from app.services.duty_cover_access_service import cover_scope_clause
from app.services.workforce_scope_service import resolve_workforce_scope


@dataclass(frozen=True, slots=True)
class DutyCoverActivityFact:
    source_id: int
    cover_id: int
    occurred_at: datetime
    employee_id: str
    employee_name_en: str
    employee_name_ar: str | None
    actor_name: str | None
    actor_employee_id: str | None
    cover: DutyCoverActivityRead


def list_events(
    db: Session,
    *,
    user: User | None,
    employee_id: str | None,
    limit: int,
    from_at: datetime | None = None,
    until_at: datetime | None = None,
    include_total: bool = False,
) -> tuple[list[DutyCoverActivityFact], int]:
    """Newest authorized facts in the UTC range, with an uncut total when requested."""
    if user is None:
        return [], 0
    caps = perm_service.effective_caps(db, user)
    can_view = "workforce.people.view" in caps
    if not can_view and "workforce.duty_cover.manage" not in caps:
        return [], 0
    visible = cover_scope_clause(resolve_workforce_scope(db, user), can_view=can_view)
    if visible is None:
        return [], 0

    recorded = (
        select(
            DutyCoverEvent.id.label("source_id"),
            DutyCoverEvent.cover_id,
            DutyCoverEvent.occurred_at,
            DutyCoverEvent.kind.label("event_kind"),
            DutyCoverEvent.effective_at,
            DutyCoverEvent.old_ends_at,
            DutyCoverEvent.new_ends_at,
            DutyCoverEvent.actor_user_id,
        )
        .join(DutyCover, DutyCover.id == DutyCoverEvent.cover_id)
        .where(visible)
    )
    closed_early = (
        select(DutyCoverEvent.id)
        .where(
            DutyCoverEvent.cover_id == DutyCover.id,
            DutyCoverEvent.kind.in_(("returned", "cancelled")),
        )
        .exists()
    )
    # A synthetic row has no recorded event ID. Reserve negative cover IDs for
    # these rows so a finish stays unique and stable next to recorded events.
    finished = select(
        (-DutyCover.id).label("source_id"),
        DutyCover.id.label("cover_id"),
        DutyCover.ends_at.label("occurred_at"),
        literal("finished").label("event_kind"),
        DutyCover.ends_at.label("effective_at"),
        null().label("old_ends_at"),
        DutyCover.ends_at.label("new_ends_at"),
        null().label("actor_user_id"),
    ).where(visible, DutyCover.ends_at <= utcnow(), DutyCover.cancelled_at.is_(None), ~closed_early)

    if employee_id is not None:
        recorded = recorded.where(DutyCover.employee_id == employee_id)
        finished = finished.where(DutyCover.employee_id == employee_id)
    if from_at is not None:
        recorded = recorded.where(DutyCoverEvent.occurred_at >= from_at)
        finished = finished.where(DutyCover.ends_at >= from_at)
    if until_at is not None:
        recorded = recorded.where(DutyCoverEvent.occurred_at < until_at)
        finished = finished.where(DutyCover.ends_at < until_at)

    event = union_all(recorded, finished).subquery()
    stmt = (
        select(
            event.c.source_id,
            event.c.cover_id,
            event.c.occurred_at,
            event.c.event_kind,
            event.c.effective_at,
            event.c.old_ends_at,
            event.c.new_ends_at,
            DutyCover.starts_at,
            DutyCover.home_department,
            DutyCover.home_unit,
            DutyCover.home_post,
            DutyCover.to_department,
            DutyCover.to_unit,
            DutyCover.to_post,
            Employee.id.label("employee_id"),
            Employee.name_en.label("employee_name_en"),
            Employee.name_ar.label("employee_name_ar"),
            func.coalesce(func.nullif(User.display_name, ""), User.email).label("actor_name"),
            User.employee_id.label("actor_employee_id"),
            (func.count().over() if include_total else literal(0)).label("source_total"),
        )
        .select_from(event)
        .join(DutyCover, DutyCover.id == event.c.cover_id)
        .join(Employee, Employee.id == DutyCover.employee_id)
        .outerjoin(User, User.id == event.c.actor_user_id)
        .order_by(event.c.occurred_at.desc(), event.c.source_id.desc())
        .limit(limit)
    )
    rows = db.execute(stmt).all()
    return [
        DutyCoverActivityFact(
            source_id=row.source_id,
            cover_id=row.cover_id,
            occurred_at=row.occurred_at,
            employee_id=row.employee_id,
            employee_name_en=row.employee_name_en,
            employee_name_ar=row.employee_name_ar,
            actor_name=row.actor_name,
            actor_employee_id=row.actor_employee_id,
            cover=DutyCoverActivityRead.model_validate(row),
        )
        for row in rows
    ], int(rows[0].source_total) if rows else 0
