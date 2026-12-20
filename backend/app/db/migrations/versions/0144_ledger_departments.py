"""Route absorbed sections to one active Ledger department."""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0144_ledger_departments"
down_revision: str | Sequence[str] | None = "0143_ledger_record_routes"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "ledger_department_merges",
        sa.Column(
            "source", sa.String(128), sa.ForeignKey("ledger_departments.key"), primary_key=True
        ),
        sa.Column(
            "target", sa.String(128), sa.ForeignKey("ledger_departments.key"), nullable=False
        ),
        sa.Column("merged_at", sa.DateTime(), nullable=False),
        sa.CheckConstraint("source <> target", name="ck_ledger_department_merge_distinct"),
    )


def downgrade() -> None:
    if op.get_bind().scalar(sa.text("SELECT EXISTS (SELECT 1 FROM ledger_department_merges)")):
        raise RuntimeError("Restore merged Ledger departments before downgrading.")
    op.drop_table("ledger_department_merges")
