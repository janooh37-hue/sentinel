"""Temporary internal duty placements and their lifecycle history."""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0145_duty_cover"
down_revision: str | Sequence[str] | None = "0144_ledger_departments"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "duty_covers",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("employee_id", sa.String(16), sa.ForeignKey("employees.id"), nullable=False),
        sa.Column("mode", sa.String(16), nullable=False),
        sa.Column("whole_days", sa.Boolean(), nullable=False),
        sa.Column("starts_at", sa.DateTime(), nullable=False),
        sa.Column("requested_end_at", sa.DateTime(), nullable=False),
        sa.Column("ends_at", sa.DateTime(), nullable=False),
        sa.Column("home_department", sa.String(128)),
        sa.Column("home_unit", sa.String(128)),
        sa.Column("home_post", sa.String(128)),
        sa.Column("to_department", sa.String(128)),
        sa.Column("to_unit", sa.String(128), nullable=False),
        sa.Column("to_post", sa.String(128)),
        sa.Column("crew_id", sa.Integer(), sa.ForeignKey("work_crews.id")),
        sa.Column("letter_book_id", sa.Integer(), sa.ForeignKey("books.id", ondelete="SET NULL")),
        sa.Column("cancelled_at", sa.DateTime()),
        sa.CheckConstraint("mode IN ('partial', 'replacement')", name="ck_duty_covers_mode"),
        sa.CheckConstraint("ends_at > starts_at", name="ck_duty_covers_window"),
        sa.CheckConstraint("requested_end_at > starts_at", name="ck_duty_covers_requested_window"),
    )
    op.create_index(
        "ix_duty_covers_employee_window", "duty_covers", ["employee_id", "starts_at", "ends_at"]
    )
    op.create_table(
        "duty_cover_events",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("cover_id", sa.Integer(), sa.ForeignKey("duty_covers.id"), nullable=False),
        sa.Column("kind", sa.String(16), nullable=False),
        sa.Column("occurred_at", sa.DateTime(), nullable=False),
        sa.Column("effective_at", sa.DateTime(), nullable=False),
        sa.Column("old_ends_at", sa.DateTime()),
        sa.Column("new_ends_at", sa.DateTime(), nullable=False),
        sa.Column("actor_user_id", sa.Integer(), sa.ForeignKey("users.id"), nullable=False),
        sa.CheckConstraint(
            "kind IN ('created', 'extended', 'returned', 'cancelled')",
            name="ck_duty_cover_events_kind",
        ),
    )
    op.create_index(
        "ix_duty_cover_events_cover_time", "duty_cover_events", ["cover_id", "occurred_at"]
    )
    with op.batch_alter_table("attendance_cases") as batch:
        batch.add_column(sa.Column("duty_cover_id", sa.Integer(), nullable=True))
        batch.add_column(
            sa.Column("cover_suppressed", sa.Boolean(), nullable=False, server_default="0")
        )
        batch.create_foreign_key(
            "fk_attendance_cases_duty_cover", "duty_covers", ["duty_cover_id"], ["id"]
        )
        batch.drop_constraint("uq_attendance_cases_employee_scheduled_start", type_="unique")
        batch.drop_constraint("ck_attendance_cases_schedule_source_required", type_="check")
        batch.create_check_constraint(
            "ck_attendance_cases_schedule_source_required",
            "(shift_override_id IS NULL AND (shift_occurrence_id IS NOT NULL OR duty_cover_id IS NOT NULL)) OR "
            "(shift_occurrence_id IS NULL AND duty_cover_id IS NULL AND shift_override_id IS NOT NULL)",
        )
        batch.create_index(
            "ix_attendance_cases_employee_start", ["employee_id", "scheduled_start_at"]
        )
        batch.create_index(
            "uq_attendance_cases_home_start",
            ["employee_id", "scheduled_start_at"],
            unique=True,
            sqlite_where=sa.text("duty_cover_id IS NULL"),
        )
        batch.create_index(
            "uq_attendance_cases_cover_start",
            ["duty_cover_id", "scheduled_start_at"],
            unique=True,
            sqlite_where=sa.text("duty_cover_id IS NOT NULL"),
        )


def downgrade() -> None:
    # Prior schemas cannot express a cover or restore its employee history.
    # Stop before any DDL, including when no attendance was recorded.
    if op.get_bind().scalar(
        sa.text(
            "SELECT EXISTS(SELECT 1 FROM duty_covers) OR EXISTS(SELECT 1 FROM duty_cover_events) "
            "OR EXISTS(SELECT 1 FROM attendance_cases WHERE duty_cover_id IS NOT NULL OR cover_suppressed)"
        )
    ):
        raise RuntimeError("Cannot downgrade: temporary duty records would be lost.")
    with op.batch_alter_table("attendance_cases") as batch:
        batch.drop_index("ix_attendance_cases_employee_start")
        batch.drop_index("uq_attendance_cases_cover_start")
        batch.drop_index("uq_attendance_cases_home_start")
        batch.drop_constraint("fk_attendance_cases_duty_cover", type_="foreignkey")
        batch.drop_constraint("ck_attendance_cases_schedule_source_required", type_="check")
        batch.drop_column("duty_cover_id")
        batch.drop_column("cover_suppressed")
        batch.create_check_constraint(
            "ck_attendance_cases_schedule_source_required",
            "(shift_occurrence_id IS NOT NULL AND shift_override_id IS NULL) OR "
            "(shift_occurrence_id IS NULL AND shift_override_id IS NOT NULL)",
        )
        batch.create_unique_constraint(
            "uq_attendance_cases_employee_scheduled_start", ["employee_id", "scheduled_start_at"]
        )
    op.drop_table("duty_cover_events")
    op.drop_table("duty_covers")
