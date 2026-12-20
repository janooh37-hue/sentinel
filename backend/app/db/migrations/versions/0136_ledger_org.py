"""Books Ledger departments, memberships and position-based routing policy."""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0136_ledger_org"
down_revision: str | Sequence[str] | None = "0135_book_post"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def _user(name: str, *, primary: bool = False, ondelete: str = "CASCADE") -> sa.Column[int]:
    return sa.Column(
        name,
        sa.Integer(),
        sa.ForeignKey("users.id", ondelete=ondelete),
        primary_key=primary,
        nullable=ondelete == "SET NULL",
    )


def upgrade() -> None:
    op.create_table(
        "ledger_departments",
        sa.Column("key", sa.String(128), primary_key=True),
        sa.Column("name_en", sa.String(128), nullable=False),
        sa.Column("name_ar", sa.String(128), nullable=True),
        sa.Column("active", sa.Boolean(), nullable=False),
        sa.Column("active_since", sa.DateTime(), nullable=True),
        sa.Column("supervisor_designation", sa.String(128), nullable=True),
        _user("primary_reviewer_id", ondelete="SET NULL"),
        _user("vacant_reviewer_id", ondelete="SET NULL"),
    )
    op.create_table(
        "ledger_duty_routes",
        sa.Column("unit", sa.String(128), primary_key=True),
        sa.Column("designation", sa.String(128), primary_key=True),
        sa.Column("department", sa.String(128), sa.ForeignKey("ledger_departments.key")),
        sa.Column("changed_at", sa.DateTime(), nullable=True),
    )
    op.create_table(
        "ledger_memberships",
        sa.Column("id", sa.Integer(), primary_key=True),
        _user("user_id"),
        sa.Column("department", sa.String(128), nullable=False),
        sa.Column("starts_at", sa.DateTime(), nullable=False),
        sa.Column("expires_on", sa.Date(), nullable=True),
        sa.Column("removed_at", sa.DateTime(), nullable=True),
    )
    op.create_index(
        "uq_ledger_membership_current",
        "ledger_memberships",
        ["user_id", "department"],
        unique=True,
        sqlite_where=sa.text("removed_at IS NULL"),
    )
    op.create_index(
        "ix_ledger_membership_user", "ledger_memberships", ["user_id", "department", "starts_at"]
    )
    op.create_index(
        "ix_ledger_membership_department", "ledger_memberships", ["department", "removed_at"]
    )
    op.create_table(
        "ledger_membership_fences",
        _user("user_id", primary=True),
        sa.Column("department", sa.String(128), primary_key=True),
        sa.Column("starts_at", sa.DateTime(), nullable=False),
        sa.Column("recorded_at", sa.DateTime(), nullable=False),
    )
    op.create_table(
        "ledger_member_roles",
        sa.Column("department", sa.String(128), primary_key=True),
        _user("user_id", primary=True),
        sa.Column("designation", sa.String(128), nullable=True),
        sa.Column("can_manage", sa.Boolean(), nullable=False),
        sa.Column("assigned_at", sa.DateTime(), nullable=False),
    )
    op.create_table(
        "ledger_designations",
        sa.Column("name", sa.String(128), primary_key=True),
        sa.Column("name_ar", sa.String(128), nullable=True),
        sa.Column("level", sa.String(16), nullable=False),
        _user("primary_user_id", ondelete="SET NULL"),
        _user("vacant_holder_id", ondelete="SET NULL"),
        sa.Column("requires_review", sa.Boolean(), nullable=False),
        sa.Column("review_via", sa.JSON(), nullable=False),
        sa.Column("direct_to", sa.JSON(none_as_null=True), nullable=True),
        sa.CheckConstraint(
            "level IN ('employee', 'supervisor', 'head', 'project', 'director')",
            name="ck_ledger_designation_level",
        ),
    )
    op.create_table(
        "ledger_reporting_lines",
        _user("user_id", primary=True),
        _user("supervisor_id"),
        sa.CheckConstraint("user_id <> supervisor_id", name="ck_ledger_reporting_not_self"),
    )


def downgrade() -> None:
    if op.get_bind().scalar(
        sa.text("""
        SELECT EXISTS (SELECT 1 FROM ledger_departments)
        OR EXISTS (SELECT 1 FROM ledger_duty_routes)
        OR EXISTS (SELECT 1 FROM ledger_memberships)
        OR EXISTS (SELECT 1 FROM ledger_membership_fences)
        OR EXISTS (SELECT 1 FROM ledger_member_roles)
        OR EXISTS (SELECT 1 FROM ledger_designations)
        OR EXISTS (SELECT 1 FROM ledger_reporting_lines)
    """)
    ):
        raise RuntimeError("Ledger data is in use; restore the pre-upgrade backup.")
    for table in (
        "ledger_reporting_lines",
        "ledger_designations",
        "ledger_member_roles",
        "ledger_membership_fences",
        "ledger_memberships",
        "ledger_duty_routes",
        "ledger_departments",
    ):
        op.drop_table(table)
