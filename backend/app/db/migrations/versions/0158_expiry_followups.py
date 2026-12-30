"""Chase renewals by stage without hooking every employee edit.

One row per employee document expiry date; a changed expiry date leaves the
active stages and appears as Renewed for 30 days.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0158_expiry_followups"
down_revision: str | Sequence[str] | None = "0157_duty_supervisor_site"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TABLE = "expiry_followups"
_INDEX = "ix_expiry_followups_employee_doc"


def upgrade() -> None:
    op.create_table(
        _TABLE,
        sa.Column("id", sa.Integer(), autoincrement=True, nullable=False),
        sa.Column("employee_id", sa.String(length=16), nullable=False),
        sa.Column("doc_type", sa.String(length=16), nullable=False),
        sa.Column("expiry_date", sa.Date(), nullable=False),
        sa.Column("stage", sa.String(length=16), nullable=False),
        sa.Column("stage_since", sa.DateTime(), nullable=False),
        sa.Column("updated_by_user_id", sa.Integer(), nullable=True),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("updated_at", sa.DateTime(), nullable=False),
        sa.Column("closed_at", sa.DateTime(), nullable=True),
        sa.CheckConstraint(
            "doc_type IN ('uae_id', 'passport')", name="ck_expiry_followups_doc_type"
        ),
        sa.CheckConstraint(
            "stage IN ('needs_action', 'told', 'with_authority')",
            name="ck_expiry_followups_stage",
        ),
        sa.ForeignKeyConstraint(["employee_id"], ["employees.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["updated_by_user_id"], ["users.id"], ondelete="RESTRICT"),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint(
            "employee_id",
            "doc_type",
            "expiry_date",
            name="uq_expiry_followups_employee_doc_date",
        ),
    )
    op.create_index(_INDEX, _TABLE, ["employee_id", "doc_type"])


def downgrade() -> None:
    op.drop_index(_INDEX, table_name=_TABLE)
    op.drop_table(_TABLE)
