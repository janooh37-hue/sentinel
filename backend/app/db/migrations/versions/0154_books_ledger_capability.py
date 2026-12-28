"""Give Books Ledger its own capability.

``books.view`` used to open the Records page and Books Ledger together. Every
role and every per-user override that carried ``books.view`` now carries
``books.ledger`` too, with the same effect and expiry, so nobody's access
changes. Scoped roles never used Books Ledger and are left out.

``documents.created_by_user_id`` lets a person without Records open the previews
they generated and nobody else's. Earlier rows stay NULL.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0154_books_ledger_capability"
down_revision: str | Sequence[str] | None = "0153_durable_notifications"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

# Frozen: a later scoped role must not change what this revision did.
_SCOPED_ROLES = "('inmate_reporter', 'fleet_reporter')"


def upgrade() -> None:
    op.add_column("documents", sa.Column("created_by_user_id", sa.Integer(), nullable=True))
    op.execute(
        sa.text(
            "INSERT OR IGNORE INTO role_permissions (role, capability) "
            "SELECT role, 'books.ledger' FROM role_permissions "
            f"WHERE capability = 'books.view' AND role NOT IN {_SCOPED_ROLES}"
        )
    )
    op.execute(
        sa.text(
            "INSERT OR IGNORE INTO user_permissions (user_id, capability, effect, expires_at) "
            "SELECT p.user_id, 'books.ledger', p.effect, p.expires_at "
            "FROM user_permissions p JOIN users u ON u.id = p.user_id "
            # A scoped user's deny is kept too: it still counts after a role change.
            "WHERE p.capability = 'books.view' "
            f"AND (p.effect = 'deny' OR u.role NOT IN {_SCOPED_ROLES})"
        )
    )


def downgrade() -> None:
    # The earlier catalog knows neither id. Books Ledger follows books.view again.
    for table in ("role_permissions", "user_permissions", "permission_requests"):
        op.execute(
            sa.text(
                f"DELETE FROM {table} WHERE capability = 'books.ledger' "
                "OR capability LIKE 'books.writecategory.%'"
            )
        )
    with op.batch_alter_table("documents") as batch:
        batch.drop_column("created_by_user_id")
