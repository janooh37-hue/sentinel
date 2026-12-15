"""Link vehicle movement damage photos and accident reports.

Revision ID: 0131_vehicle_movement_evidence
Revises: 0130_vehicle_checkout_fuel_level
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0131_vehicle_movement_evidence"
down_revision: str | Sequence[str] | None = "0130_vehicle_checkout_fuel_level"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "vehicle_movement_photos",
        sa.Column("id", sa.Integer(), primary_key=True, autoincrement=True),
        sa.Column(
            "movement_id",
            sa.Integer(),
            sa.ForeignKey("vehicle_movements.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column(
            "file_id",
            sa.Integer(),
            sa.ForeignKey("vehicle_files.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("content_hash", sa.String(length=64), nullable=False),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.UniqueConstraint(
            "movement_id",
            "file_id",
            name="uq_vehicle_movement_photos_movement_file",
        ),
        sa.UniqueConstraint(
            "movement_id",
            "content_hash",
            name="uq_vehicle_movement_photos_movement_hash",
        ),
    )
    op.create_index(
        "ix_vehicle_movement_photos_movement",
        "vehicle_movement_photos",
        ["movement_id", "id"],
    )
    op.create_index(
        "ix_vehicle_movement_photos_file",
        "vehicle_movement_photos",
        ["file_id"],
    )

    with op.batch_alter_table("vehicle_accidents") as batch:
        batch.add_column(sa.Column("movement_id", sa.Integer(), nullable=True))

    op.create_index(
        "uq_vehicle_accidents_movement",
        "vehicle_accidents",
        ["movement_id"],
        unique=True,
        sqlite_where=sa.text("movement_id IS NOT NULL"),
    )


def downgrade() -> None:
    op.drop_index("uq_vehicle_accidents_movement", table_name="vehicle_accidents")
    with op.batch_alter_table("vehicle_accidents") as batch:
        batch.drop_column("movement_id")
    op.drop_index("ix_vehicle_movement_photos_file", table_name="vehicle_movement_photos")
    op.drop_index("ix_vehicle_movement_photos_movement", table_name="vehicle_movement_photos")
    op.drop_table("vehicle_movement_photos")
