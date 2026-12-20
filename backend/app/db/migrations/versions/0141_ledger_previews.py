"""Keep deliberate attachment activity separate from message opening history."""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0141_ledger_previews"
down_revision: str | Sequence[str] | None = "0140_ledger_chat"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "ledger_file_events",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column(
            "post_id",
            sa.Integer(),
            sa.ForeignKey("book_posts.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("file_id", sa.Integer(), nullable=False),
        sa.Column("file_name", sa.String(255), nullable=False),
        sa.Column("user_id", sa.Integer(), nullable=False),
        sa.Column("name", sa.String(256), nullable=False),
        sa.Column("name_ar", sa.String(256)),
        sa.Column("action", sa.String(8), nullable=False),
        sa.Column("at", sa.DateTime(), nullable=False),
        sa.CheckConstraint("action IN ('preview', 'download')", name="ck_ld_file_event_action"),
    )
    op.create_index("ix_ld_file_events_post_id", "ledger_file_events", ["post_id", "id"])


def downgrade() -> None:
    if op.get_bind().scalar(
        sa.text("""
        SELECT EXISTS (SELECT 1 FROM ledger_file_events)
    """)
    ):
        raise RuntimeError("Ledger data is in use; restore the pre-upgrade backup.")
    op.drop_index("ix_ld_file_events_post_id", table_name="ledger_file_events")
    op.drop_table("ledger_file_events")
