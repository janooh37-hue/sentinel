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
from app.db.models import Book, Employee, User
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


def selectable_among(db: Session, user: User, employee_ids: Collection[str]) -> set[str]:
    """The given employees without those outside the user's places."""
    clause = selectable_clause(user)
    if clause is None or not employee_ids:
        return set(employee_ids)
    return set(db.scalars(select(Employee.id).where(Employee.id.in_(employee_ids), clause)).all())


def require_selectable(
    db: Session, user: User, *employee_ids: str | None, keeping: Collection[str | None] = ()
) -> None:
    """Refuse an employee outside the user's places, exactly as one that does not exist.

    ``keeping`` holds the employees the record being changed already names, so it stays
    editable after they move."""
    chosen = [value for value in employee_ids if value is not None and value not in keeping]
    allowed = selectable_among(db, user, chosen)
    for employee_id in chosen:
        if employee_id not in allowed:
            raise NotFoundError(
                "EMPLOYEE_NOT_FOUND",
                f"Employee {employee_id!r} does not exist",
                id=employee_id,
            )


#: Every key a form or a stored Record names an employee under, at any depth: its own
#: person, the one a Report or an inmate form is about, and a release list's rows.
_EMPLOYEE_KEYS = frozenset({"employee_id", "signer_id", "signer_employee_id", "reporter_id"})


def chosen_employees(employee_id: str | None, fields: dict[str, Any]) -> set[str]:
    """Every employee ``fields`` names, wherever it is nested, and ``employee_id``.

    What is checked before saving and what a saved Record is trusted to name both come
    from here: a place only one of them read would let anyone in through the other."""
    found: list[Any] = [employee_id]
    pending: list[Any] = [fields]
    while pending:
        node = pending.pop()
        if isinstance(node, list):
            pending += node
        elif isinstance(node, dict):
            found += [value for key, value in node.items() if key in _EMPLOYEE_KEYS]
            pending += node.values()
    # The services read a number as text too.
    names = {str(value).strip() for value in found if isinstance(value, str | int)}
    return names - {""}


def named_by(book: Book | None) -> set[str]:
    """The employees a Record, as stored, already names in its newest version."""
    if book is None:
        return set()
    newest = max(book.versions, key=lambda version: version.version_no, default=None)
    return chosen_employees(book.employee_id, (newest.fields if newest else None) or {})


class PlaceOfWork(NamedTuple):
    site: str
    duty_unit: str | None
    duty_post: str | None


def places_of_work(db: Session) -> dict[PlaceOfWork, list[str]]:
    """Every place of work, with the numbers a limit to it lets an account choose.

    Departed staff count too, under their site: the lookups list them as well."""
    places: dict[PlaceOfWork, list[str]] = {}
    for employee_id, site, unit, post in db.execute(
        select(Employee.id, Employee.site, Employee.duty_unit, Employee.duty_post).order_by(
            Employee.id
        )
    ):
        duty_unit = normalize_scope_value(unit)
        # A location without its unit cannot be chosen; its people count under the site.
        duty_post = normalize_scope_value(post) if duty_unit is not None else None
        places.setdefault(PlaceOfWork(site, duty_unit, duty_post), []).append(employee_id)
    return places
