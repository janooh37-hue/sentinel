"""Hierarchical Ledger folders and visibility-checked automatic filing."""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0139_ledger_folders"
down_revision: str | Sequence[str] | None = "0138_ledger_tasks"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "ld_book_folder_tree",
        sa.Column(
            "folder_id",
            sa.Integer(),
            sa.ForeignKey("book_folders.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column(
            "parent_id",
            sa.Integer(),
            sa.ForeignKey("book_folders.id", ondelete="RESTRICT"),
            nullable=True,
        ),
        sa.Column("retained_audience", sa.JSON(), nullable=False),
    )
    op.create_index("ix_ld_book_folder_tree_parent_id", "ld_book_folder_tree", ["parent_id"])
    op.create_table(
        "ld_post_folders",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("department", sa.String(128), nullable=False),
        sa.Column("name", sa.String(80), nullable=False),
        sa.Column(
            "parent_id",
            sa.Integer(),
            sa.ForeignKey("ld_post_folders.id", ondelete="RESTRICT"),
            nullable=True,
        ),
        sa.Column("audience_user_ids", sa.JSON(), nullable=True),
        sa.Column("retained_user_ids", sa.JSON(), nullable=True),
        sqlite_autoincrement=True,
    )
    op.create_index("ix_ld_post_folders_department", "ld_post_folders", ["department"])
    op.create_index("ix_ld_post_folders_parent_id", "ld_post_folders", ["parent_id"])
    op.create_table(
        "ld_post_folder_items",
        sa.Column(
            "folder_id",
            sa.Integer(),
            sa.ForeignKey("ld_post_folders.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column(
            "root_id",
            sa.Integer(),
            sa.ForeignKey("book_posts.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column("filed_by_user_id", sa.Integer(), nullable=False),
        sa.Column("filed_at", sa.DateTime(), nullable=False),
    )
    op.create_index("ix_ld_post_folder_items_root_id", "ld_post_folder_items", ["root_id"])
    op.create_table(
        "ld_folder_rules",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column(
            "owner_id",
            sa.Integer(),
            sa.ForeignKey("users.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("name", sa.String(80), nullable=False),
        sa.Column("kind", sa.String(8), nullable=False),
        sa.Column("department", sa.String(128), nullable=True),
        sa.Column("enabled", sa.Boolean(), nullable=False),
        sa.Column("mode", sa.String(3), nullable=False),
        sa.Column("conditions", sa.JSON(), nullable=False),
        sa.Column("folder_ids", sa.JSON(), nullable=False),
        sa.Column("invalidated_at", sa.DateTime(), nullable=True),
        sa.Column("notice_seen_at", sa.DateTime(), nullable=True),
        sa.CheckConstraint("kind IN ('record', 'post')", name="ck_ld_folder_rules_kind"),
        sa.CheckConstraint(
            "(kind = 'post' AND department IS NOT NULL) OR "
            "(kind = 'record' AND department IS NULL)",
            name="ck_ld_folder_rules_department",
        ),
        sa.CheckConstraint("mode IN ('all', 'any')", name="ck_ld_folder_rules_mode"),
        sqlite_autoincrement=True,
    )
    op.create_index("ix_ld_folder_rules_owner_kind", "ld_folder_rules", ["owner_id", "kind"])
    op.create_index(
        "ix_ld_folder_rules_release", "ld_folder_rules", ["kind", "enabled", "department"]
    )


def downgrade() -> None:
    if op.get_bind().scalar(
        sa.text("""
        SELECT EXISTS (SELECT 1 FROM ld_book_folder_tree)
        OR EXISTS (SELECT 1 FROM ld_post_folders)
        OR EXISTS (SELECT 1 FROM ld_folder_rules)
    """)
    ):
        raise RuntimeError("Ledger data is in use; restore the pre-upgrade backup.")
    op.drop_table("ld_folder_rules")
    op.drop_table("ld_post_folder_items")
    op.drop_table("ld_post_folders")
    op.drop_table("ld_book_folder_tree")
