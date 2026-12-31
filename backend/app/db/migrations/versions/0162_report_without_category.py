"""Separate Reports and General Book writing from the Records categories.

A category hidden in Records (``books.category.<code>``) used to stop writing
General Books there too, and hiding ``13/1`` also closed Reports. The code now
reads ``books.writecategory.<code>`` alone for writing and the Report service
alone for Reports. This revision writes the old outcome into those permissions,
so no administrator's restriction opens by itself:

- a hidden category becomes a denied write category;
- for a person who browses the whole register, a hidden ``13/1`` becomes a denied
  Report service. Without the Records page a person sees only their own Reports
  and those someone sends them, which the old rule closed by mistake, so both open.

A temporary category grant narrows its target to the same end. A journal keeps the
prior rows; downgrade restores them, so later edits to those same rows are lost.
"""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any

import sqlalchemy as sa
from alembic import op

revision: str = "0162_report_without_category"
down_revision: str | Sequence[str] | None = "0161_expiry_followups"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_JOURNAL = "report_category_backup_0162"
_CATEGORY = "books.category."
_WRITE = "books.writecategory."
_REPORTS = ("books.service.Report", "books.servicerecords.Report")
_REPORT_CATEGORY = "13/1"

# Frozen: the write categories of the roles that do not start with all of them.
_WRITE_DEFAULTS = {
    "correspondent": {"12/1", "13/1", "15/1"},
    "fleet_reporter": {"7/1", "11/1"},
    "inmate_reporter": set(),
}
# Its Reports never answered to a category.
_REPORT_EXEMPT_ROLE = "fleet_reporter"


def _narrow(db: sa.Connection, source: Any, capability: str, *, default: bool) -> None:
    """Limit ``capability`` to what ``source``, a category override, allowed."""
    key = {"user_id": source.user_id, "capability": capability}
    prior = db.execute(
        sa.text(
            "SELECT effect, expires_at, restores_deny FROM user_permissions "
            "WHERE user_id = :user_id AND capability = :capability"
        ),
        key,
    ).one_or_none()
    if prior is not None and prior.effect == "deny":
        return
    effect, expires_at = "deny", None
    if source.effect == "grant":
        if prior is None and not default:
            return  # The person never held it; a temporary grant would open it.
        effect, expires_at = "grant", source.expires_at
        if prior is not None and prior.expires_at is not None:
            expires_at = min(expires_at, prior.expires_at)
    db.execute(
        sa.text(
            f"INSERT INTO {_JOURNAL} (user_id, capability, effect, expires_at, restores_deny) "
            "VALUES (:user_id, :capability, :effect, :expires_at, :restores_deny)"
        ),
        {
            **key,
            "effect": prior.effect if prior is not None else None,
            "expires_at": prior.expires_at if prior is not None else None,
            "restores_deny": prior.restores_deny if prior is not None else 0,
        },
    )
    db.execute(
        sa.text(
            "INSERT INTO user_permissions (user_id, capability, effect, expires_at) "
            "VALUES (:user_id, :capability, :effect, :expires_at) "
            "ON CONFLICT (user_id, capability) DO UPDATE "
            "SET effect = excluded.effect, expires_at = excluded.expires_at"
        ),
        {**key, "effect": effect, "expires_at": expires_at},
    )


def upgrade() -> None:
    op.create_table(
        _JOURNAL,
        sa.Column("user_id", sa.Integer(), primary_key=True),
        sa.Column("capability", sa.String(length=64), primary_key=True),
        sa.Column("effect", sa.String(length=8), nullable=True),
        sa.Column("expires_at", sa.DateTime(), nullable=True),
        sa.Column("restores_deny", sa.Boolean(), nullable=False, server_default=sa.text("0")),
    )
    db = op.get_bind()
    register_roles = set(
        db.scalars(sa.text("SELECT role FROM role_permissions WHERE capability = 'books.view'"))
    )
    # An expired grant gives nothing, even over a role default, until it is swept.
    register_overrides = {
        row.user_id: row.reads
        for row in db.execute(
            sa.text(
                "SELECT user_id, effect = 'grant' AND "
                "(expires_at IS NULL OR expires_at > CURRENT_TIMESTAMP) AS reads "
                "FROM user_permissions WHERE capability = 'books.view'"
            )
        )
    }
    sources = db.execute(
        sa.text(
            "SELECT p.user_id, p.capability, p.effect, p.expires_at, u.role "
            "FROM user_permissions p JOIN users u ON u.id = p.user_id "
            f"WHERE p.capability LIKE '{_CATEGORY}%' "
            # A permanent grant only repeats the default.
            "AND (p.effect = 'deny' OR p.expires_at IS NOT NULL)"
        )
    ).all()
    for source in sources:
        code = source.capability.removeprefix(_CATEGORY)
        defaults = _WRITE_DEFAULTS.get(source.role)
        _narrow(db, source, _WRITE + code, default=defaults is None or code in defaults)
        reads_register = register_overrides.get(source.user_id, source.role in register_roles)
        if code == _REPORT_CATEGORY and reads_register and source.role != _REPORT_EXEMPT_ROLE:
            for capability in _REPORTS:
                _narrow(db, source, capability, default=True)


def downgrade() -> None:
    op.execute(
        sa.text(
            "DELETE FROM user_permissions WHERE EXISTS ("
            f"SELECT 1 FROM {_JOURNAL} j WHERE j.user_id = user_permissions.user_id "
            "AND j.capability = user_permissions.capability)"
        )
    )
    op.execute(
        sa.text(
            "INSERT INTO user_permissions "
            "(user_id, capability, effect, expires_at, restores_deny) "
            "SELECT j.user_id, j.capability, j.effect, j.expires_at, j.restores_deny "
            f"FROM {_JOURNAL} j JOIN users u ON u.id = j.user_id WHERE j.effect IS NOT NULL"
        )
    )
    op.drop_table(_JOURNAL)
