"""Pure-function role derivation for identity-aware UI gates.

Role is **not stored** — it is computed every time from the employee row
and the singleton ``settings.admin_employee_id``. Changing an employee's
position changes their role on the next /identity/me fetch.

Hierarchy: admin > manager > operator.
"""

from __future__ import annotations

from typing import Final

from app.db.models import Employee

ADMIN_ROLE: Final[str] = "admin"
MANAGER_ROLE: Final[str] = "manager"
OPERATOR_ROLE: Final[str] = "operator"
# Stored-only roles (never derived): an administrator explicitly assigns them.
# These two are scoped roles with a fixed capability ceiling; see core.scoped_roles.
# inmate_reporter files/tracks Inmate Conduct Violations reports under a fixed,
# admin-bound G number (core.permissions.INMATE_REPORTER_CAPS).
INMATE_REPORTER_ROLE: Final[str] = "inmate_reporter"
# fleet_reporter runs the fleet hub and authors vehicle papers under their own
# name (core.permissions.FLEET_REPORTER_CAPS), routed to an admin-set line manager.
FLEET_REPORTER_ROLE: Final[str] = "fleet_reporter"
# correspondent (guards and supervisors) writes General Books and Reports under
# their own name and works in Books Ledger. Stored-only like the two above, but
# not scoped: scoped roles are closed out of Books Ledger. Their job position,
# not the role, decides the review route (services.ld_org).
CORRESPONDENT_ROLE: Final[str] = "correspondent"

# Substrings that mark an employee as a manager. Casefold comparison.
_MANAGER_TOKENS: Final[tuple[str, ...]] = (
    "manager",
    "director",
    "head",
    "chief",
    "supervisor",
)


def derive_role(employee: Employee, admin_employee_id: str | None) -> str:
    """Return one of ``admin`` / ``manager`` / ``operator``.

    - Admin: the employee whose id matches ``admin_employee_id`` (singleton).
    - Manager: position contains a manager-token (casefold).
    - Operator: everyone else, or null position.
    """
    if admin_employee_id and employee.id == admin_employee_id:
        return ADMIN_ROLE
    position = (employee.position or "").casefold()
    if any(token in position for token in _MANAGER_TOKENS):
        return MANAGER_ROLE
    return OPERATOR_ROLE


__all__ = [
    "ADMIN_ROLE",
    "CORRESPONDENT_ROLE",
    "FLEET_REPORTER_ROLE",
    "INMATE_REPORTER_ROLE",
    "MANAGER_ROLE",
    "OPERATOR_ROLE",
    "derive_role",
]
