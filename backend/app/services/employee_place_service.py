"""Which employees an account may choose in Reports and the other services.

``users.employee_places`` is null for everyone, or a list of places of work: a
site, a unit there, or one duty location in that unit. The person's own employee
record is always included. This is separate from the workforce scope, which decides
whose attendance and absences are shown and knows nothing about sites.
"""

from __future__ import annotations

from collections.abc import Collection
from typing import Any, NamedTuple

from sqlalchemy import ColumnElement, and_, false, func, or_, select
from sqlalchemy.orm import Session

from app.api.errors import NotFoundError
from app.core.roles import ADMIN_ROLE
from app.db.models import Employee, User
from app.schemas.employee import WORKING_STATUSES
from app.services.workforce_scope_service import STRIP_CHARS, normalize_scope_value


def selectable_clause(user: User) -> ColumnElement[bool] | None:
    """SQL: the employees ``user`` may choose, or ``None`` when that is everyone."""
    places = user.employee_places
    if places is None or user.role == ADMIN_ROLE:
        return None
    legs = [
        and_(
            Employee.site == place["site"],
            *(
                func.trim(column, STRIP_CHARS) == place[key]
                for key, column in (
                    ("duty_unit", Employee.duty_unit),
                    ("duty_post", Employee.duty_post),
                )
                if place.get(key)
            ),
        )
        for place in places
    ]
    if user.employee_id is not None:
        legs.append(Employee.id == user.employee_id)
    return or_(false(), *legs)


def require_selectable(db: Session, user: User, employee_ids: Collection[str]) -> None:
    """Refuse an employee outside the user's places, exactly as one that does not exist."""
    clause = selectable_clause(user)
    if clause is None or not employee_ids:
        return
    allowed = set(
        db.scalars(select(Employee.id).where(Employee.id.in_(employee_ids), clause)).all()
    )
    for employee_id in employee_ids:
        if employee_id not in allowed:
            raise NotFoundError(
                "EMPLOYEE_NOT_FOUND",
                f"Employee {employee_id!r} does not exist",
                id=employee_id,
            )


def chosen_employees(employee_id: str | None, fields: dict[str, Any]) -> set[str]:
    """Every employee a service form names through a picker: its own, the person a
    Report or an inmate form is about, and the rows of a release list."""
    found = [employee_id, fields.get("signer_id"), fields.get("reporter_id")]
    for value in fields.values():
        if isinstance(value, list):
            found += [row.get("employee_id") for row in value if isinstance(row, dict)]
    return {value.strip() for value in found if isinstance(value, str) and value.strip()}


class PlaceOfWork(NamedTuple):
    site: str
    duty_unit: str | None
    duty_post: str | None


def places_of_work(db: Session) -> dict[PlaceOfWork, list[str]]:
    """Every place of work in use, with the numbers of the working staff there."""
    places: dict[PlaceOfWork, list[str]] = {}
    for employee_id, site, unit, post in db.execute(
        select(Employee.id, Employee.site, Employee.duty_unit, Employee.duty_post)
        .where(Employee.status.in_(WORKING_STATUSES))
        .order_by(Employee.id)
    ):
        duty_unit = normalize_scope_value(unit)
        # A location without its unit cannot be chosen; its people count under the site.
        duty_post = normalize_scope_value(post) if duty_unit is not None else None
        places.setdefault(PlaceOfWork(site, duty_unit, duty_post), []).append(employee_id)
    return places
