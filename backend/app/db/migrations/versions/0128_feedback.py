"""Create the App feedback tables: submissions, timeline, related links, briefs.

Revision ID: 0128_feedback
Revises: 0127_drop_timesheet_stat_fillers

Plan: ``mockups/plan/in-app-feedback.md``; ADR 0012. New tables only, so the
downgrade drops them (and every Feedback submission with them).
"""

from __future__ import annotations

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0128_feedback"
down_revision: str | Sequence[str] | None = "0127_drop_timesheet_stat_fillers"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

KINDS = ("problem", "improvement", "help_question")
STATUSES = ("received", "waiting_for_reply", "planned", "awaiting_rollout", "resolved", "closed")
CLOSURE_REASONS = ("already_available", "not_planned", "not_about_the_app", "withdrawn")
EVENT_KINDS = ("submitter", "reply", "owner_note", "status_change")


def _in(column: str, values: tuple[str, ...], *, nullable: bool = False) -> str:
    listed = ", ".join(f"'{value}'" for value in values)
    check = f"{column} IN ({listed})"
    return f"{column} IS NULL OR {check}" if nullable else check


def upgrade() -> None:
    op.create_table(
        "feedback_submissions",
        sa.Column("id", sa.Integer(), primary_key=True, autoincrement=True),
        sa.Column(
            "submitter_user_id",
            sa.Integer(),
            sa.ForeignKey("users.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("kind", sa.String(16), nullable=False),
        sa.Column("summary", sa.String(120), nullable=False),
        sa.Column("body", sa.Text(), nullable=False),
        sa.Column("stops_work", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("status", sa.String(24), nullable=False, server_default="received"),
        sa.Column("closure_reason", sa.String(24), nullable=True),
        sa.Column("route_pattern", sa.String(300), nullable=False),
        sa.Column("ui_language", sa.String(2), nullable=False),
        sa.Column("viewport", sa.String(16), nullable=True),
        sa.Column("crash_report_id", sa.String(64), nullable=True),
        sa.Column("error_message", sa.String(500), nullable=True),
        sa.Column("app_commit", sa.String(40), nullable=True),
        sa.Column("user_agent", sa.String(300), nullable=True),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("activity_at", sa.DateTime(), nullable=False),
        sa.Column("submitter_activity_at", sa.DateTime(), nullable=True),
        sa.Column("submitter_seen_at", sa.DateTime(), nullable=True),
        sa.Column("owner_activity_at", sa.DateTime(), nullable=False),
        sa.Column("owner_seen_at", sa.DateTime(), nullable=True),
        sa.CheckConstraint(_in("kind", KINDS), name="ck_feedback_submissions_kind"),
        sa.CheckConstraint(_in("status", STATUSES), name="ck_feedback_submissions_status"),
        sa.CheckConstraint(
            "(status = 'closed') = (closure_reason IS NOT NULL) AND ("
            + _in("closure_reason", CLOSURE_REASONS, nullable=True)
            + ")",
            name="ck_feedback_submissions_closure",
        ),
        sa.CheckConstraint(
            "ui_language IN ('en', 'ar')", name="ck_feedback_submissions_ui_language"
        ),
        sqlite_autoincrement=True,
    )
    op.create_index(
        "ix_feedback_submissions_submitter",
        "feedback_submissions",
        ["submitter_user_id", "activity_at"],
    )
    op.create_index("ix_feedback_submissions_activity", "feedback_submissions", ["activity_at"])

    op.create_table(
        "feedback_events",
        sa.Column("id", sa.Integer(), primary_key=True, autoincrement=True),
        sa.Column(
            "submission_id",
            sa.Integer(),
            sa.ForeignKey("feedback_submissions.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("kind", sa.String(16), nullable=False),
        sa.Column(
            "actor_user_id",
            sa.Integer(),
            sa.ForeignKey("users.id", ondelete="SET NULL"),
            nullable=True,
        ),
        sa.Column("body", sa.Text(), nullable=True),
        sa.Column("link_path", sa.String(300), nullable=True),
        sa.Column("from_status", sa.String(24), nullable=True),
        sa.Column("to_status", sa.String(24), nullable=True),
        sa.Column("closure_reason", sa.String(24), nullable=True),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.CheckConstraint(_in("kind", EVENT_KINDS), name="ck_feedback_events_kind"),
        sa.CheckConstraint(
            "(kind = 'status_change') = (to_status IS NOT NULL)"
            " AND (kind = 'status_change') = (body IS NULL)",
            name="ck_feedback_events_shape",
        ),
        sa.CheckConstraint("link_path IS NULL OR kind = 'reply'", name="ck_feedback_events_link"),
        sqlite_autoincrement=True,
    )
    op.create_index("ix_feedback_events_submission", "feedback_events", ["submission_id", "id"])

    op.create_table(
        "feedback_relations",
        sa.Column("id", sa.Integer(), primary_key=True, autoincrement=True),
        sa.Column(
            "low_id",
            sa.Integer(),
            sa.ForeignKey("feedback_submissions.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column(
            "high_id",
            sa.Integer(),
            sa.ForeignKey("feedback_submissions.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column(
            "created_by_user_id",
            sa.Integer(),
            sa.ForeignKey("users.id", ondelete="SET NULL"),
            nullable=True,
        ),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.CheckConstraint("low_id < high_id", name="ck_feedback_relations_order"),
        sa.UniqueConstraint("low_id", "high_id", name="uq_feedback_relations_pair"),
    )
    op.create_index("ix_feedback_relations_high", "feedback_relations", ["high_id"])

    op.create_table(
        "feedback_briefs",
        sa.Column("id", sa.Integer(), primary_key=True, autoincrement=True),
        sa.Column(
            "submission_id",
            sa.Integer(),
            sa.ForeignKey("feedback_submissions.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("issue_number", sa.Integer(), nullable=False),
        sa.Column("url", sa.String(300), nullable=False),
        sa.Column(
            "created_by_user_id",
            sa.Integer(),
            sa.ForeignKey("users.id", ondelete="SET NULL"),
            nullable=True,
        ),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.CheckConstraint("issue_number > 0", name="ck_feedback_briefs_issue_number"),
        sa.UniqueConstraint("submission_id", "url", name="uq_feedback_briefs_submission_url"),
    )


def downgrade() -> None:
    op.drop_table("feedback_briefs")
    op.drop_index("ix_feedback_relations_high", table_name="feedback_relations")
    op.drop_table("feedback_relations")
    op.drop_index("ix_feedback_events_submission", table_name="feedback_events")
    op.drop_table("feedback_events")
    op.drop_index("ix_feedback_submissions_activity", table_name="feedback_submissions")
    op.drop_index("ix_feedback_submissions_submitter", table_name="feedback_submissions")
    op.drop_table("feedback_submissions")
