"""Persist Friday duty groups, weekly drafts and issued revisions."""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0128_friday_duty"
down_revision: str | Sequence[str] | None = "0127_drop_timesheet_stat_fillers"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "friday_members",
        sa.Column("employee_id", sa.String(16), sa.ForeignKey("employees.id"), primary_key=True),
        sa.Column("group_code", sa.String(1), nullable=False),
        sa.Column("branch", sa.String(128), nullable=True),
        sa.Column("ordinal", sa.Integer(), nullable=False),
        sa.CheckConstraint("group_code IN ('A', 'B')", name="ck_friday_members_group"),
    )
    op.create_table(
        "friday_rosters",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("day", sa.Date(), nullable=False),
        sa.Column("revision", sa.Integer(), nullable=False),
        sa.Column("finalized", sa.Boolean(), nullable=False),
        sa.Column("saved_at", sa.DateTime(), nullable=False),
        sa.Column("saved_by", sa.String(256), nullable=False),
        sa.UniqueConstraint("day", "revision", name="uq_friday_rosters_day_revision"),
        sa.CheckConstraint("revision >= 1", name="ck_friday_rosters_revision"),
    )
    op.create_index("ix_friday_rosters_day", "friday_rosters", ["day"])
    op.create_table(
        "friday_entries",
        sa.Column("roster_id", sa.Integer(), sa.ForeignKey("friday_rosters.id"), primary_key=True),
        sa.Column("employee_id", sa.String(16), sa.ForeignKey("employees.id"), primary_key=True),
        sa.Column("ordinal", sa.Integer(), nullable=False),
        sa.Column("status", sa.String(16), nullable=False),
        sa.Column("cover", sa.Boolean(), nullable=False),
        sa.Column("snapshot", sa.JSON(), nullable=False),
        sa.CheckConstraint(
            "status IN ('work', 'off', 'rest', 'annual', 'leave', 'unassigned')",
            name="ck_friday_entries_status",
        ),
    )


def downgrade() -> None:
    op.drop_table("friday_entries")
    op.drop_index("ix_friday_rosters_day", table_name="friday_rosters")
    op.drop_table("friday_rosters")
    op.drop_table("friday_members")
