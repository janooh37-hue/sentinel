"""Private one-to-one Ledger chat with separate drafts and read state."""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0140_ledger_chat"
down_revision: str | Sequence[str] | None = "0139_ledger_folders"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "ledger_chat_threads",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("first_id", sa.Integer(), nullable=False),
        sa.Column("second_id", sa.Integer(), nullable=False),
        sa.Column("first_started", sa.Boolean(), nullable=False, server_default="0"),
        sa.Column("second_started", sa.Boolean(), nullable=False, server_default="0"),
        sa.Column("year", sa.Integer(), nullable=False),
        sa.Column("last_sequence", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("first_read", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("second_read", sa.Integer(), nullable=False, server_default="0"),
        sa.UniqueConstraint("first_id", "second_id", name="uq_ledger_chat_pair"),
        sa.CheckConstraint("first_id < second_id", name="ck_ledger_chat_pair_order"),
        sqlite_autoincrement=True,
    )
    op.create_index("ix_ledger_chat_second", "ledger_chat_threads", ["second_id"])
    op.create_table(
        "ledger_chat_entries",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column(
            "thread_id",
            sa.Integer(),
            sa.ForeignKey("ledger_chat_threads.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("sender_id", sa.Integer(), nullable=False),
        sa.Column("body", sa.Text(), nullable=False, server_default=""),
        sa.Column("book_versions", sa.JSON(), nullable=False, server_default="{}"),
        sa.Column("revision", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("saved_at", sa.DateTime(), nullable=False),
        sa.Column("sequence", sa.Integer(), nullable=True),
        sa.Column("sent_at", sa.DateTime(), nullable=True),
        sa.Column("sender_name", sa.String(256), nullable=True),
        sa.Column("sender_name_ar", sa.String(256), nullable=True),
        sa.UniqueConstraint("thread_id", "sequence", name="uq_ledger_chat_sequence"),
        sa.CheckConstraint("(sequence IS NULL) = (sent_at IS NULL)", name="ck_ledger_chat_sent"),
        sqlite_autoincrement=True,
    )
    op.create_index(
        "uq_ledger_chat_draft",
        "ledger_chat_entries",
        ["thread_id", "sender_id"],
        unique=True,
        sqlite_where=sa.text("sequence IS NULL"),
    )
    op.create_index(
        "ix_ledger_chat_received", "ledger_chat_entries", ["thread_id", "sender_id", "sequence"]
    )
    op.create_table(
        "ledger_chat_files",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column(
            "entry_id",
            sa.Integer(),
            sa.ForeignKey("ledger_chat_entries.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("name", sa.String(255), nullable=False),
        sa.Column("size", sa.Integer(), nullable=False),
        sa.Column("data", sa.LargeBinary(), nullable=False),
        sqlite_autoincrement=True,
    )
    op.create_index("ix_ledger_chat_files_entry", "ledger_chat_files", ["entry_id"])
    op.create_table(
        "ledger_chat_file_events",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column(
            "file_id",
            sa.Integer(),
            sa.ForeignKey("ledger_chat_files.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("user_id", sa.Integer(), nullable=False),
        sa.Column("action", sa.String(8), nullable=False),
        sa.Column("occurred_at", sa.DateTime(), nullable=False),
        sa.CheckConstraint("action IN ('preview', 'download')", name="ck_ledger_chat_file_action"),
    )
    op.create_index("ix_ledger_chat_file_events_file", "ledger_chat_file_events", ["file_id", "id"])


def downgrade() -> None:
    # Unlike conversation/search caches, a draft or transmitted message cannot
    # be reconstructed from any predecessor table.
    if op.get_bind().scalar(sa.text("SELECT 1 FROM ledger_chat_entries LIMIT 1")):
        raise RuntimeError("Back up Direct chat and remove chat data before downgrading.")
    for table in (
        "ledger_chat_file_events",
        "ledger_chat_files",
        "ledger_chat_entries",
        "ledger_chat_threads",
    ):
        op.drop_table(table)
