"""Preserve a forwarded Record's purpose and revision until review finishes."""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0143_ledger_record_routes"
down_revision: str | Sequence[str] | None = "0142_ledger_copies"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "ledger_record_routes",
        sa.Column(
            "post_id",
            sa.Integer(),
            sa.ForeignKey("book_posts.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column("book_id", sa.Integer(), nullable=False),
        sa.Column("version_id", sa.Integer(), nullable=False),
        sa.Column("purpose", sa.String(16), nullable=False),
        sa.Column("recipient_ids", sa.JSON(), nullable=False),
    )


def downgrade() -> None:
    # SQLite may commit each revision separately. Reject a lossy rollback
    # before dropping any workspace table, not halfway through the chain.
    if op.get_bind().scalar(
        sa.text("""
        SELECT EXISTS (SELECT 1 FROM ledger_departments)
        OR EXISTS (SELECT 1 FROM ledger_duty_routes)
        OR EXISTS (SELECT 1 FROM ledger_memberships)
        OR EXISTS (SELECT 1 FROM ledger_membership_fences)
        OR EXISTS (SELECT 1 FROM ledger_member_roles)
        OR EXISTS (SELECT 1 FROM ledger_designations)
        OR EXISTS (SELECT 1 FROM ledger_reporting_lines)
        OR EXISTS (SELECT 1 FROM ledger_department_tasks)
        OR EXISTS (SELECT 1 FROM ledger_task_named_recipients)
        OR EXISTS (SELECT 1 FROM ledger_task_envelopes)
        OR EXISTS (SELECT 1 FROM ledger_post_preferences)
        OR EXISTS (SELECT 1 FROM ledger_record_preferences)
        OR EXISTS (SELECT 1 FROM ld_book_folder_tree)
        OR EXISTS (SELECT 1 FROM ld_post_folders)
        OR EXISTS (SELECT 1 FROM ld_folder_rules)
        OR EXISTS (SELECT 1 FROM ledger_file_events)
        OR EXISTS (SELECT 1 FROM ledger_working_copies)
        OR EXISTS (SELECT 1 FROM ledger_flows)
        OR EXISTS (SELECT 1 FROM ledger_restricted_attempts)
        OR EXISTS (SELECT 1 FROM ledger_chat_threads)
        OR EXISTS (SELECT 1 FROM ledger_record_routes)
        OR EXISTS (SELECT 1 FROM ledger_post_references WHERE historical=0)
    """)
    ):
        raise RuntimeError("Ledger data is in use; restore the pre-upgrade backup.")
    op.drop_table("ledger_record_routes")
