"""Give a department's shared correspondence its own capability.

``books.ledger`` used to open Books Ledger together with the shared correspondence
of the person's department. Every role and every per-user override that carried it
now carries ``books.ledger_team`` too, with the same effect and expiry, so nobody's
access changes.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0157_books_ledger_team"
down_revision: str | Sequence[str] | None = "0156_employee_places"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.execute(
        sa.text(
            "INSERT OR IGNORE INTO role_permissions (role, capability) "
            "SELECT role, 'books.ledger_team' FROM role_permissions "
            "WHERE capability = 'books.ledger'"
        )
    )
    op.execute(
        sa.text(
            "INSERT OR IGNORE INTO user_permissions (user_id, capability, effect, expires_at) "
            "SELECT user_id, 'books.ledger_team', effect, expires_at "
            "FROM user_permissions WHERE capability = 'books.ledger'"
        )
    )


def downgrade() -> None:
    # The earlier catalog knows neither id. The other correspondent role rows stay, so
    # its accounts keep their preset instead of falling back to the operator one.
    for table in ("role_permissions", "user_permissions", "permission_requests"):
        op.execute(
            sa.text(
                f"DELETE FROM {table} WHERE capability IN ('books.ledger_team', 'books.author')"
            )
        )
