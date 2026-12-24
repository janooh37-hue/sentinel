"""Training courses (دورة): enrolments, missed days and their attendance cover.

Users keep the access they have on leaves: a deny on viewing or creating leaves
is copied onto the matching training capability, and so is a permanent grant. A
temporary grant over a role that already has the access is a suspended deny (see
0124), so it is copied as a deny; any other temporary grant leaves nothing.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0147_training"
down_revision: str | Sequence[str] | None = "0146_friday_group_changes"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_CAPABILITIES = (("leaves.view", "training.view"), ("leaves.create", "training.manage"))


def upgrade() -> None:
    op.create_table(
        "training_courses",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("kind", sa.String(16), nullable=False),
        sa.Column("name", sa.String(200), nullable=False),
        sa.Column("start_date", sa.Date(), nullable=False),
        sa.Column("end_date", sa.Date(), nullable=False),
        sa.Column("certificate_expected", sa.Boolean(), nullable=False),
        sa.Column("created_by_id", sa.Integer(), sa.ForeignKey("users.id"), nullable=False),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("updated_at", sa.DateTime(), nullable=False),
        sa.Column("deleted_at", sa.DateTime()),
        sa.CheckConstraint(
            "kind IN ('weapons', 'new_guard', 'general')", name="ck_training_courses_kind"
        ),
        sa.CheckConstraint("end_date >= start_date", name="ck_training_courses_dates"),
        sa.CheckConstraint("length(trim(name)) > 0", name="ck_training_courses_name"),
    )
    op.create_index("ix_training_courses_start", "training_courses", ["start_date"])
    op.create_table(
        "training_enrolments",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("course_id", sa.Integer(), sa.ForeignKey("training_courses.id"), nullable=False),
        sa.Column("employee_id", sa.String(16), sa.ForeignKey("employees.id"), nullable=False),
        sa.Column("returned_on", sa.Date()),
        sa.Column("certificate_path", sa.Text()),
        sa.Column("certificate_name", sa.String(255)),
        sa.Column("certificate_expires_on", sa.Date()),
        sa.Column("passed_at", sa.DateTime()),
        sa.Column("passed_by_id", sa.Integer(), sa.ForeignKey("users.id")),
        sa.Column("removed_at", sa.DateTime()),
        sa.CheckConstraint(
            "(passed_at IS NULL) = (passed_by_id IS NULL)", name="ck_training_enrolments_passed"
        ),
    )
    op.create_index("ix_training_enrolments_employee", "training_enrolments", ["employee_id"])
    op.create_index(
        "uq_training_enrolments_live",
        "training_enrolments",
        ["course_id", "employee_id"],
        unique=True,
        sqlite_where=sa.text("removed_at IS NULL"),
    )
    op.create_table(
        "training_missed_days",
        sa.Column(
            "enrolment_id",
            sa.Integer(),
            sa.ForeignKey("training_enrolments.id"),
            primary_key=True,
        ),
        sa.Column("day", sa.Date(), primary_key=True),
        # Null until this day first had an absence. True: it needs none added, because
        # the mark added it or a person removed it. False: it had one, and a leave or course
        # replaced it, a person recorded their own, or attendance withdrew it.
        sa.Column("absence_added", sa.Boolean()),
    )
    op.add_column("leaves", sa.Column("training_enrolment_id", sa.Integer(), nullable=True))
    op.create_index("ix_leaves_training_enrolment", "leaves", ["training_enrolment_id"])

    copy = sa.text(
        "INSERT INTO user_permissions (user_id, capability, effect, expires_at) "
        "SELECT up.user_id, :target, "
        "CASE WHEN up.expires_at IS NULL THEN up.effect ELSE 'deny' END, "
        "CASE WHEN up.effect = 'deny' THEN up.expires_at END "
        "FROM user_permissions AS up WHERE up.capability = :source "
        "AND NOT EXISTS (SELECT 1 FROM user_permissions AS existing "
        "WHERE existing.user_id = up.user_id AND existing.capability = :target) "
        "AND (up.expires_at IS NULL OR up.effect = 'deny' OR EXISTS ("
        "SELECT 1 FROM users JOIN role_permissions AS rp ON rp.role = users.role "
        "WHERE users.id = up.user_id AND rp.capability = :source))"
    )
    for source, target in _CAPABILITIES:
        op.get_bind().execute(copy, {"source": source, "target": target})


def downgrade() -> None:
    conn = op.get_bind()
    # The earlier schema cannot hold a course, and its cover rows would be orphans.
    if conn.scalar(sa.text("SELECT EXISTS(SELECT 1 FROM training_courses)")):
        raise RuntimeError("Cannot downgrade: training records would be lost.")
    for _, target in _CAPABILITIES:
        for table in ("user_permissions", "role_permissions"):
            conn.execute(
                sa.text(f"DELETE FROM {table} WHERE capability = :target"), {"target": target}
            )
    op.drop_index("ix_leaves_training_enrolment", table_name="leaves")
    op.drop_column("leaves", "training_enrolment_id")
    op.drop_table("training_missed_days")
    op.drop_table("training_enrolments")
    op.drop_table("training_courses")
