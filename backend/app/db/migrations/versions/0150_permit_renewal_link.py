"""Link a renewed permit to the permit it renews.

A renewal is now its own permit with its own 1/5 letter that cites the earlier one,
instead of moving the dates of the permit it renews.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0150_permit_renewal_link"
down_revision: str | Sequence[str] | None = "0149_armory_store"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    with op.batch_alter_table("permits") as batch:
        batch.add_column(sa.Column("renewed_from_id", sa.Integer(), nullable=True))
        batch.add_column(sa.Column("renewal_reason", sa.Text(), nullable=True))
        batch.create_index("ix_permits_renewed_from", ["renewed_from_id"])


def downgrade() -> None:
    with op.batch_alter_table("permits") as batch:
        batch.drop_index("ix_permits_renewed_from")
        batch.drop_column("renewal_reason")
        batch.drop_column("renewed_from_id")
