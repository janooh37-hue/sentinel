"""Create the separate owner-authored Feedback solutions table.

Revision ID: 0133_feedback_solutions
Revises: 0132_feedback
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0133_feedback_solutions"
down_revision: str | Sequence[str] | None = "0132_feedback"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "feedback_solutions",
        sa.Column("id", sa.Integer(), primary_key=True, autoincrement=False),
        sa.Column(
            "submission_id",
            sa.Integer(),
            sa.ForeignKey("feedback_submissions.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("question_en", sa.String(180), nullable=False),
        sa.Column("question_ar", sa.String(180), nullable=False),
        sa.Column("answer_en", sa.String(2000), nullable=False),
        sa.Column("answer_ar", sa.String(2000), nullable=False),
        sa.Column("published", sa.Boolean(), nullable=False),
        sa.UniqueConstraint("submission_id", name="uq_feedback_solutions_submission"),
    )


def downgrade() -> None:
    op.drop_table("feedback_solutions")
