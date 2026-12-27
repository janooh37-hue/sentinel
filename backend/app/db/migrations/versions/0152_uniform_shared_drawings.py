"""Let active uniform garments share a drawing.

The twelve drawings are pictures, not identities: a summer and a winter polo are
two garments. Only the active name stays unique.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0152_uniform_shared_drawings"
down_revision: str | Sequence[str] | None = "0151_armory_paper_stationery"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_INDEX = "uq_uniform_items_drawing_active"


def upgrade() -> None:
    op.drop_index(_INDEX, table_name="uniform_items")


def downgrade() -> None:
    # Refuse rather than archive someone's garment to make the old rule fit.
    shared: Sequence[str] = (
        op.get_bind()
        .execute(
            sa.text(
                "SELECT drawing FROM uniform_items WHERE archived_at IS NULL "
                "GROUP BY drawing HAVING count(*) > 1 ORDER BY drawing"
            )
        )
        .scalars()
        .all()
    )
    if shared:
        raise RuntimeError(
            "Cannot downgrade: active uniform items share a drawing "
            f"({', '.join(shared)}). Give them different drawings or archive them first."
        )
    op.create_index(
        _INDEX,
        "uniform_items",
        ["drawing"],
        unique=True,
        sqlite_where=sa.text("archived_at IS NULL"),
    )
