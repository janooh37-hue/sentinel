"""Versioned Ledger working copies alongside official Records."""

import sqlalchemy as sa
from alembic import op

revision: str = "0142_ledger_copies"
down_revision: str = "0141_ledger_previews"
branch_labels: str | None = None
depends_on: str | None = None


def upgrade() -> None:
    op.create_table(
        "ledger_working_copies",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column(
            "post_id",
            sa.Integer(),
            sa.ForeignKey("book_posts.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column(
            "book_id",
            sa.Integer(),
            sa.ForeignKey("books.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column(
            "base_version_id",
            sa.Integer(),
            sa.ForeignKey("book_versions.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("revision", sa.Integer(), nullable=False),
        sa.Column("released_revision", sa.Integer()),
        sa.Column("published_version_no", sa.Integer()),
        sa.UniqueConstraint("post_id", "book_id", "base_version_id", name="uq_ledger_working_copy"),
        sqlite_autoincrement=True,
    )
    op.create_table(
        "ledger_working_copy_versions",
        sa.Column(
            "copy_id",
            sa.Integer(),
            sa.ForeignKey("ledger_working_copies.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column("number", sa.Integer(), primary_key=True),
        sa.Column("editor_id", sa.Integer(), nullable=False),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("size", sa.Integer(), nullable=False),
        sa.Column("sha256", sa.String(64), nullable=False),
        sa.Column("data", sa.LargeBinary(), nullable=False),
    )
    op.create_table(
        "ledger_working_copy_reviews",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("copy_id", sa.Integer(), nullable=False),
        sa.Column("copy_revision", sa.Integer(), nullable=False),
        sa.Column("post_revision", sa.Integer(), nullable=False),
        sa.Column("actor_id", sa.Integer(), nullable=False),
        sa.Column("action", sa.String(8), nullable=False),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.ForeignKeyConstraint(
            ("copy_id", "copy_revision"),
            ("ledger_working_copy_versions.copy_id", "ledger_working_copy_versions.number"),
            ondelete="CASCADE",
        ),
        sa.CheckConstraint(
            "action IN ('approve', 'return', 'reject', 'release')",
            name="ck_ledger_working_copy_review_action",
        ),
    )
    op.create_index(
        "ix_ledger_working_copy_reviews_copy_id", "ledger_working_copy_reviews", ["copy_id"]
    )


def downgrade() -> None:
    if op.get_bind().scalar(
        sa.text("""
        SELECT EXISTS (SELECT 1 FROM ledger_working_copies)
    """)
    ):
        raise RuntimeError("Ledger data is in use; restore the pre-upgrade backup.")
    op.drop_index(
        "ix_ledger_working_copy_reviews_copy_id", table_name="ledger_working_copy_reviews"
    )
    op.drop_table("ledger_working_copy_reviews")
    op.drop_table("ledger_working_copy_versions")
    op.drop_table("ledger_working_copies")
