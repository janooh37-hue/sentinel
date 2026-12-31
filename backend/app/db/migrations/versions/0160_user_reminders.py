"""Private reminders on the Today page (0160).

One new table; nothing existing is altered. Reversible by dropping it.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0160_user_reminders"
down_revision: str | Sequence[str] | None = "0159_employee_notes"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "user_reminders",
        sa.Column("id", sa.Integer(), autoincrement=True, nullable=False),
        sa.Column("owner_user_id", sa.Integer(), nullable=False),
        sa.Column("text", sa.String(length=500), nullable=False),
        sa.Column("due_date", sa.Date(), nullable=False),
        sa.Column("snoozed_until", sa.Date(), nullable=True),
        sa.Column("done_at", sa.DateTime(), nullable=True),
        sa.Column("link_kind", sa.String(length=16), nullable=True),
        sa.Column("link_id", sa.String(length=64), nullable=True),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("updated_at", sa.DateTime(), nullable=False),
        sa.CheckConstraint(
            "link_kind IS NULL OR link_kind IN ('employee', 'book')",
            name="ck_user_reminders_link_kind",
        ),
        sa.ForeignKeyConstraint(["owner_user_id"], ["users.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
        sqlite_autoincrement=True,
    )
    op.create_index("ix_user_reminders_owner_due", "user_reminders", ["owner_user_id", "due_date"])


def downgrade() -> None:
    op.drop_index("ix_user_reminders_owner_due", table_name="user_reminders")
    op.drop_table("user_reminders")
