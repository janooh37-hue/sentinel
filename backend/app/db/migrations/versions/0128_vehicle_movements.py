"""Vehicle check-out and return movements register.

Revision ID: 0128_vehicle_movements
Revises: 0127_drop_timesheet_stat_fillers
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0128_vehicle_movements"
down_revision: str | Sequence[str] | None = "0127_drop_timesheet_stat_fillers"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "vehicle_movements",
        sa.Column("id", sa.Integer(), primary_key=True, autoincrement=True),
        sa.Column(
            "vehicle_id",
            sa.Integer(),
            sa.ForeignKey("vehicles.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column(
            "employee_id",
            sa.String(length=16),
            sa.ForeignKey("employees.id"),
            nullable=False,
        ),
        sa.Column(
            "status",
            sa.String(length=16),
            nullable=False,
            server_default="out",
        ),
        sa.Column("checked_out_at", sa.DateTime(), nullable=False),
        sa.Column("checkout_odometer_km", sa.Integer(), nullable=False),
        sa.Column("checkout_notes", sa.Text(), nullable=True),
        sa.Column("checked_out_by_user_id", sa.Integer(), nullable=True),
        sa.Column("checked_out_by_actor", sa.String(length=255), nullable=True),
        sa.Column("returned_at", sa.DateTime(), nullable=True),
        sa.Column("return_odometer_km", sa.Integer(), nullable=True),
        sa.Column("distance_km", sa.Integer(), nullable=True),
        sa.Column("fuel_level", sa.String(length=20), nullable=True),
        sa.Column("cleanliness", sa.String(length=16), nullable=True),
        sa.Column("condition_status", sa.String(length=16), nullable=True),
        sa.Column(
            "damage_zones",
            sa.JSON(),
            nullable=False,
            server_default="[]",
        ),
        sa.Column("return_notes", sa.Text(), nullable=True),
        sa.Column("returned_by_user_id", sa.Integer(), nullable=True),
        sa.Column("returned_by_actor", sa.String(length=255), nullable=True),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("updated_at", sa.DateTime(), nullable=True),
        sa.CheckConstraint(
            "status IN ('out', 'returned')",
            name="ck_vehicle_movements_status",
        ),
        sa.CheckConstraint(
            "checkout_odometer_km >= 0",
            name="ck_vehicle_movements_checkout_km",
        ),
        sa.CheckConstraint(
            "return_odometer_km IS NULL OR return_odometer_km >= checkout_odometer_km",
            name="ck_vehicle_movements_return_km",
        ),
        sa.CheckConstraint(
            "distance_km IS NULL OR distance_km = return_odometer_km - checkout_odometer_km",
            name="ck_vehicle_movements_distance_km",
        ),
        sa.CheckConstraint(
            "returned_at IS NULL OR returned_at >= checked_out_at",
            name="ck_vehicle_movements_return_time",
        ),
        sa.CheckConstraint(
            "fuel_level IS NULL OR fuel_level IN "
            "('empty', 'quarter', 'half', 'three_quarters', 'full')",
            name="ck_vehicle_movements_fuel_level",
        ),
        sa.CheckConstraint(
            "cleanliness IS NULL OR cleanliness IN ('clean', 'acceptable', 'dirty')",
            name="ck_vehicle_movements_cleanliness",
        ),
        sa.CheckConstraint(
            "condition_status IS NULL OR condition_status IN ('no_damage', 'damaged')",
            name="ck_vehicle_movements_condition",
        ),
        sa.CheckConstraint(
            "(status = 'out' AND returned_at IS NULL AND return_odometer_km IS NULL "
            "AND distance_km IS NULL AND fuel_level IS NULL AND cleanliness IS NULL "
            "AND condition_status IS NULL) OR "
            "(status = 'returned' AND returned_at IS NOT NULL AND return_odometer_km IS NOT NULL "
            "AND distance_km IS NOT NULL AND fuel_level IS NOT NULL AND cleanliness IS NOT NULL "
            "AND condition_status IS NOT NULL)",
            name="ck_vehicle_movements_state_fields",
        ),
    )
    op.create_index(
        "uq_vehicle_movements_open_vehicle",
        "vehicle_movements",
        ["vehicle_id"],
        unique=True,
        sqlite_where=sa.text("status = 'out'"),
    )
    op.create_index(
        "ix_vehicle_movements_vehicle_checked_out",
        "vehicle_movements",
        ["vehicle_id", "checked_out_at"],
    )
    op.create_index(
        "ix_vehicle_movements_status_checked_out",
        "vehicle_movements",
        ["status", "checked_out_at"],
    )
    op.create_index(
        "ix_vehicle_movements_employee",
        "vehicle_movements",
        ["employee_id"],
    )


def downgrade() -> None:
    op.drop_index("ix_vehicle_movements_employee", table_name="vehicle_movements")
    op.drop_index("ix_vehicle_movements_status_checked_out", table_name="vehicle_movements")
    op.drop_index("ix_vehicle_movements_vehicle_checked_out", table_name="vehicle_movements")
    op.drop_index("uq_vehicle_movements_open_vehicle", table_name="vehicle_movements")
    op.drop_table("vehicle_movements")
