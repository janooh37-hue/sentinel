"""Give a department's shared correspondence its own capability.

``books.ledger`` used to open Books Ledger together with the shared correspondence
of the person's department. Every role that carried it now carries
``books.ledger_team`` too, so nobody's access changes. Per-user overrides of
``books.ledger`` are not copied: it still closes and opens the whole ledger, and a
copied denial would keep the shared part closed after the ledger is given back.

``restores_deny`` marks a temporary grant that replaced a denial. Supervisors have the
shared correspondence from their position, so without it the end of such a grant would
open what the administrator had closed.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0158_books_ledger_team"
down_revision: str | Sequence[str] | None = "0157_duty_supervisor_site"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "user_permissions",
        sa.Column("restores_deny", sa.Boolean(), nullable=False, server_default=sa.text("0")),
    )
    # Correspondents exist only after a downgrade, which keeps their ``books.ledger``.
    op.execute(
        sa.text(
            "INSERT OR IGNORE INTO role_permissions (role, capability) "
            "SELECT role, 'books.ledger_team' FROM role_permissions "
            "WHERE capability = 'books.ledger' AND role != 'correspondent'"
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
    op.drop_column("user_permissions", "restores_deny")
