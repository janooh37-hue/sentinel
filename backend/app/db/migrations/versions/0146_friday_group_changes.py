"""Date every move between the two Friday duty groups."""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0146_friday_group_changes"
down_revision: str | Sequence[str] | None = "0145_duty_cover"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "friday_group_changes",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("employee_id", sa.String(16), sa.ForeignKey("employees.id"), nullable=False),
        sa.Column("day", sa.Date(), nullable=False),
        sa.Column("previous_group", sa.String(1), nullable=True),
        sa.Column("previous_branch", sa.String(128), nullable=True),
        sa.Column("group_code", sa.String(1), nullable=True),
        sa.Column("saved_at", sa.DateTime(), nullable=False),
        sa.Column("saved_by", sa.String(256), nullable=False),
        sa.UniqueConstraint("employee_id", "day", name="uq_friday_group_changes_employee_day"),
        sa.CheckConstraint(
            "(previous_group IS NULL OR previous_group IN ('A', 'B')) "
            "AND (group_code IS NULL OR group_code IN ('A', 'B'))",
            name="ck_friday_group_changes_groups",
        ),
    )


def downgrade() -> None:
    op.drop_table("friday_group_changes")
