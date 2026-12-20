"""Shared correspondence work and separate private inbox flags."""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0138_ledger_tasks"
down_revision: str | Sequence[str] | None = "0137_ledger_flow"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "ledger_department_tasks",
        sa.Column(
            "root_id",
            sa.Integer(),
            sa.ForeignKey("book_posts.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column("department", sa.String(128), primary_key=True),
        sa.Column("latest_post_id", sa.Integer(), sa.ForeignKey("book_posts.id"), nullable=False),
        sa.Column("state", sa.String(16), nullable=False),
        sa.Column("revision", sa.Integer(), nullable=False),
        sa.Column("handler_id", sa.Integer(), sa.ForeignKey("users.id")),
        sa.Column("completed_by_id", sa.Integer(), sa.ForeignKey("users.id")),
        sa.Column("completed_at", sa.DateTime()),
        sa.Column("archived_by_id", sa.Integer(), sa.ForeignKey("users.id")),
        sa.Column("archived_at", sa.DateTime()),
        sa.CheckConstraint(
            "state IN ('unassigned','assigned','in_progress','completed')",
            name="ck_ledger_department_tasks_state",
        ),
    )
    op.create_index(
        "ix_ledger_department_tasks_handler",
        "ledger_department_tasks",
        ["handler_id", "department"],
    )
    op.create_table(
        "ledger_task_envelopes",
        sa.Column(
            "post_id",
            sa.Integer(),
            sa.ForeignKey("book_posts.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column("department", sa.String(128), primary_key=True),
        sa.Column("root_id", sa.Integer(), nullable=False),
        sa.Column("released_at", sa.DateTime(), nullable=False),
        sa.ForeignKeyConstraint(
            ["root_id", "department"],
            ["ledger_department_tasks.root_id", "ledger_department_tasks.department"],
            ondelete="CASCADE",
        ),
    )
    op.create_index(
        "ix_ledger_task_envelopes_thread_department",
        "ledger_task_envelopes",
        ["root_id", "department", "released_at"],
    )
    op.create_table(
        "ledger_task_recipients",
        sa.Column(
            "delivery_id",
            sa.Integer(),
            sa.ForeignKey("post_deliveries.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column("department", sa.String(128), primary_key=True),
    )
    op.create_table(
        "ledger_task_named_recipients",
        sa.Column(
            "delivery_id",
            sa.Integer(),
            sa.ForeignKey("post_deliveries.id", ondelete="CASCADE"),
            primary_key=True,
        ),
    )
    op.create_table(
        "ledger_task_events",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("root_id", sa.Integer(), nullable=False),
        sa.Column("department", sa.String(128), nullable=False),
        sa.Column("post_id", sa.Integer(), sa.ForeignKey("book_posts.id"), nullable=False),
        sa.Column("action", sa.String(16), nullable=False),
        sa.Column("actor_id", sa.Integer(), sa.ForeignKey("users.id")),
        sa.Column("handler_id", sa.Integer(), sa.ForeignKey("users.id")),
        sa.Column("at", sa.DateTime(), nullable=False),
        sa.ForeignKeyConstraint(
            ["root_id", "department"],
            ["ledger_department_tasks.root_id", "ledger_department_tasks.department"],
            ondelete="CASCADE",
        ),
    )
    op.create_index(
        "ix_ledger_task_events_task", "ledger_task_events", ["root_id", "department", "id"]
    )
    op.create_table(
        "ledger_post_preferences",
        sa.Column(
            "post_id",
            sa.Integer(),
            sa.ForeignKey("book_posts.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column(
            "user_id", sa.Integer(), sa.ForeignKey("users.id", ondelete="CASCADE"), primary_key=True
        ),
        sa.Column("read_overridden", sa.Boolean(), nullable=False),
        sa.Column("read_at", sa.DateTime()),
        sa.Column("archived_at", sa.DateTime()),
    )
    op.create_table(
        "ledger_record_preferences",
        sa.Column(
            "recipient_id",
            sa.Integer(),
            sa.ForeignKey("book_recipients.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column("read_overridden", sa.Boolean(), nullable=False),
        sa.Column("read_at", sa.DateTime()),
        sa.Column("opened_at", sa.DateTime()),
    )


def downgrade() -> None:
    if op.get_bind().scalar(
        sa.text("""
        SELECT EXISTS (SELECT 1 FROM ledger_department_tasks)
        OR EXISTS (SELECT 1 FROM ledger_task_named_recipients)
        OR EXISTS (SELECT 1 FROM ledger_task_envelopes)
        OR EXISTS (SELECT 1 FROM ledger_post_preferences)
        OR EXISTS (SELECT 1 FROM ledger_record_preferences)
    """)
    ):
        raise RuntimeError("Ledger data is in use; restore the pre-upgrade backup.")
    for table in (
        "ledger_record_preferences",
        "ledger_post_preferences",
        "ledger_task_events",
        "ledger_task_named_recipients",
        "ledger_task_recipients",
        "ledger_task_envelopes",
        "ledger_department_tasks",
    ):
        op.drop_table(table)
