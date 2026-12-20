"""Read scope for temporary duty covers, independent of their lifecycle phase."""

from __future__ import annotations

from sqlalchemy import ColumnElement, and_, or_, true

from app.db.workforce_models import DutyCover
from app.services.workforce_scope_service import WorkforceScope

_HOME = (DutyCover.home_department, DutyCover.home_unit, DutyCover.home_post)
_RECEIVING = (DutyCover.to_department, DutyCover.to_unit, DutyCover.to_post)


def cover_scope_clause(scope: WorkforceScope, *, can_view: bool) -> ColumnElement[bool] | None:
    """Match a resolved scope against normalized cover snapshots; None denies all.

    Call only after the cover capability gate. People readers also match their
    own employee and the receiving hierarchy; manage-only readers must have a
    home hierarchy grant. The cover writer normalizes every snapshot value.
    """
    if scope.is_organization:
        return true()

    legs: list[ColumnElement[bool]] = []
    paths = (_HOME, _RECEIVING) if can_view else (_HOME,)
    for entry in scope.entries:
        if entry.scope_kind == "self":
            if can_view:
                legs.append(DutyCover.employee_id == entry.employee_id)
            continue
        values = (entry.department, entry.duty_unit, entry.duty_post)
        for path in paths:
            comparisons = (
                column == value
                for column, value in zip(path, values, strict=True)
                if value is not None
            )
            legs.append(and_(*comparisons))
    return or_(*legs) if legs else None
