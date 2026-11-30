"""Drop the obsolete per-employee Drivers statistics filler table.

Statistics now pack month totals below the post line (see
`docs/superpowers/specs/2026-11-30-timesheet-statistics-month-packing-design.md`).
Downgrade restores an empty table; the old choices are not recoverable.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0126_drop_timesheet_stat_fillers"
down_revision: str | Sequence[str] | None = "0125_employee_added_source"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.drop_table("timesheet_stat_fillers")


def downgrade() -> None:
    op.create_table(
        "timesheet_stat_fillers",
        sa.Column("id", sa.Integer(), primary_key=True, autoincrement=True),
        sa.Column("year", sa.Integer(), nullable=False),
        sa.Column("month", sa.Integer(), nullable=False),
        sa.Column("employee_id", sa.String(16), sa.ForeignKey("employees.id"), nullable=False),
        sa.Column("code", sa.String(4), nullable=False),
        sa.UniqueConstraint("year", "month", "employee_id", name="uq_timesheet_stat_filler"),
        sa.CheckConstraint("month BETWEEN 1 AND 12", name="ck_timesheet_stat_filler_month"),
    )
