"""Record outbound messages before they are sent.

Claim times, message keys and retry state on the existing message tables. Every
column is nullable, so rows written before this keep their meaning.
"""

from collections.abc import Sequence
from typing import Any

import sqlalchemy as sa
from alembic import op

revision: str = "0153_durable_notifications"
down_revision: str | Sequence[str] | None = "0152_uniform_shared_drawings"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_COLUMNS: tuple[tuple[str, str, sa.types.TypeEngine[Any]], ...] = (
    ("outbound_messages", "claimed_at", sa.DateTime()),
    ("outbound_messages", "idempotency_key", sa.String(36)),
    ("group_announcements", "idempotency_key", sa.String(64)),
    ("group_announcement_sends", "claimed_at", sa.DateTime()),
    ("group_announcement_sends", "attempts", sa.Integer()),
    ("group_announcement_sends", "next_retry_at", sa.DateTime()),
)
_UNIQUE_KEYS: tuple[tuple[str, str], ...] = (
    ("ux_outbound_messages_idempotency_key", "outbound_messages"),
    ("ux_group_announcements_idempotency_key", "group_announcements"),
)


def upgrade() -> None:
    for table, name, kind in _COLUMNS:
        op.add_column(table, sa.Column(name, kind, nullable=True))
    for index, table in _UNIQUE_KEYS:
        op.create_index(
            index,
            table,
            ["idempotency_key"],
            unique=True,
            sqlite_where=sa.text("idempotency_key IS NOT NULL"),
        )


def downgrade() -> None:
    for index, table in _UNIQUE_KEYS:
        op.drop_index(index, table_name=table)
    for table, name, _kind in reversed(_COLUMNS):
        with op.batch_alter_table(table) as batch:
            batch.drop_column(name)
