"""Keep the company an armory paper was issued for.

A paper is drawn again each time it is opened, and T staff and G staff no longer
share one letterhead. Papers made before this have no value: they were printed
for PROTECT.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0151_armory_paper_stationery"
down_revision: str | Sequence[str] | None = "0150_permit_renewal_link"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("armory_postings", sa.Column("stationery", sa.String(length=16), nullable=True))


def downgrade() -> None:
    # A plain DROP COLUMN, not a batch: a rebuild of this ledger table would lose its
    # AUTOINCREMENT, and no index, check or key uses the column.
    op.drop_column("armory_postings", "stationery")
