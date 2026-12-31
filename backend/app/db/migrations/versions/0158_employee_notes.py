"""Notes staff leave on an employee's page (0158).

One new table; nothing existing is altered. Reversible by dropping it.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0158_employee_notes"
down_revision: str | Sequence[str] | None = "0157_duty_supervisor_site"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "employee_notes",
        sa.Column("id", sa.Integer(), autoincrement=True, nullable=False),
        sa.Column("employee_id", sa.String(length=16), nullable=False),
        sa.Column("author_user_id", sa.Integer(), nullable=True),
        sa.Column("body", sa.Text(), nullable=False),
        sa.Column("pinned", sa.Boolean(), nullable=False, server_default="0"),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("updated_at", sa.DateTime(), nullable=False),
        sa.ForeignKeyConstraint(["employee_id"], ["employees.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["author_user_id"], ["users.id"], ondelete="SET NULL"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(
        "ix_employee_notes_employee_created", "employee_notes", ["employee_id", "created_at"]
    )
    op.create_index("ix_employee_notes_author", "employee_notes", ["author_user_id"])


def downgrade() -> None:
    op.drop_index("ix_employee_notes_author", table_name="employee_notes")
    op.drop_index("ix_employee_notes_employee_created", table_name="employee_notes")
    op.drop_table("employee_notes")
