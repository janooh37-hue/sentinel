"""Record starting fuel level at vehicle check-out.

Revision ID: 0130_vehicle_checkout_fuel_level
Revises: 0129_vehicle_movements
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0130_vehicle_checkout_fuel_level"
down_revision: str | Sequence[str] | None = "0129_vehicle_movements"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    with op.batch_alter_table("vehicle_movements") as batch:
        batch.add_column(sa.Column("checkout_fuel_level", sa.String(length=20), nullable=True))
        batch.create_check_constraint(
            "ck_vehicle_movements_checkout_fuel_level",
            "checkout_fuel_level IS NULL OR checkout_fuel_level IN "
            "('empty', 'quarter', 'half', 'three_quarters', 'full')",
        )


def downgrade() -> None:
    with op.batch_alter_table("vehicle_movements") as batch:
        batch.drop_constraint("ck_vehicle_movements_checkout_fuel_level", type_="check")
        batch.drop_column("checkout_fuel_level")
