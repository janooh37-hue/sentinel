"""Internal Books correspondence, delivery-scoped permits and opening history."""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0135_book_post"
down_revision: str | Sequence[str] | None = "0134_document_owner_index"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def _post_id() -> sa.Column[int]:
    return sa.Column(
        "post_id", sa.Integer(), sa.ForeignKey("book_posts.id", ondelete="CASCADE"), nullable=False
    )


def upgrade() -> None:
    op.create_table(
        "book_posts",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("sender_id", sa.Integer(), sa.ForeignKey("users.id"), nullable=False),
        sa.Column("parent_id", sa.Integer(), sa.ForeignKey("book_posts.id")),
        sa.Column("source_book_id", sa.Integer()),
        sa.Column("ref", sa.String(32), unique=True),
        sa.Column("kind", sa.String(12), nullable=False),
        sa.Column("subject", sa.Text(), nullable=False),
        sa.Column("body_html", sa.Text(), nullable=False),
        sa.Column("body_text", sa.Text(), nullable=False),
        sa.Column("updated_at", sa.DateTime(), nullable=False),
        sa.Column("revision", sa.Integer(), nullable=False),
        sa.Column("draft_ids", sa.JSON(), nullable=False),
        sqlite_autoincrement=True,
    )
    op.create_index("ix_book_posts_sender_updated", "book_posts", ["sender_id", "updated_at"])
    op.create_index("ix_book_posts_parent", "book_posts", ["parent_id"])
    op.create_table(
        "post_deliveries",
        sa.Column("id", sa.Integer(), primary_key=True),
        _post_id(),
        sa.Column("user_id", sa.Integer(), sa.ForeignKey("users.id"), nullable=False),
        sa.Column("legacy_id", sa.Integer(), unique=True),
        sa.Column("read_at", sa.DateTime()),
        sa.Column("done_at", sa.DateTime()),
        sa.Column("revoked_at", sa.DateTime()),
        sa.Column("permits", sa.JSON(), nullable=False),
        sa.UniqueConstraint("post_id", "user_id"),
    )
    op.create_index("ix_post_deliveries_user_active", "post_deliveries", ["user_id", "revoked_at"])
    op.create_table(
        "post_notices",
        sa.Column("id", sa.Integer(), primary_key=True),
        _post_id(),
        sa.Column("user_id", sa.Integer(), sa.ForeignKey("users.id"), nullable=False),
        sa.Column("kind", sa.String(12), nullable=False),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("seen_at", sa.DateTime()),
        sqlite_autoincrement=True,
    )
    op.create_index("ix_post_notices_user_seen", "post_notices", ["user_id", "seen_at"])
    op.create_table(
        "post_views",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column(
            "delivery_id",
            sa.Integer(),
            sa.ForeignKey("post_deliveries.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("book_id", sa.Integer()),
        sa.Column("viewed_at", sa.DateTime(), nullable=False),
    )
    op.create_index("ix_post_views_delivery_id", "post_views", ["delivery_id"])
    op.create_table(
        "post_books",
        sa.Column("id", sa.Integer(), primary_key=True),
        _post_id(),
        sa.Column("book_id", sa.Integer(), nullable=False),
        sa.Column("version_id", sa.Integer(), nullable=False),
        sa.UniqueConstraint("post_id", "book_id"),
    )
    op.create_table(
        "post_attachments",
        sa.Column("id", sa.Integer(), primary_key=True),
        _post_id(),
        sa.Column("name", sa.String(255), nullable=False),
        sa.Column("size", sa.Integer(), nullable=False),
        sa.Column("data", sa.LargeBinary(), nullable=False),
        sqlite_autoincrement=True,
    )
    op.create_index("ix_post_attachments_post_id", "post_attachments", ["post_id"])
    # A direct send stamped all its recipients with the same instant. Keep the
    # existing read stamp, but don't invent views: marking done also set it.
    # Old rows have no batch ID. If one recipient was sent the same book twice
    # at the same instant, don't collapse those deliveries into one unique edge.
    op.execute("""
        CREATE TEMP TABLE post_backfill AS
        WITH ranked AS (
            SELECT r.*, row_number() OVER (
                PARTITION BY r.book_id,r.sent_by_user_id,r.created_at,r.purpose,coalesce(r.note,''),r.user_id
                ORDER BY r.id) AS occurrence
            FROM book_recipients r JOIN users s ON s.id=r.sent_by_user_id JOIN users u ON u.id=r.user_id
        )
        SELECT id, min(id) OVER (
            PARTITION BY book_id,sent_by_user_id,created_at,purpose,coalesce(note,''),occurrence
        ) AS batch FROM ranked
    """)
    op.execute("""
        INSERT INTO book_posts (id, sender_id, source_book_id, ref, kind, subject,
                                body_html, body_text, updated_at, revision, draft_ids)
        SELECT r.id, r.sent_by_user_id, r.book_id,
               printf('SND-%s-%05d', strftime('%Y',r.created_at,'+4 hours'),r.id),
               'new', coalesce(b.subject,b.ref_number), '', coalesce(r.note,''), r.created_at, 1, '[]'
        FROM post_backfill x JOIN book_recipients r ON r.id=x.id JOIN books b ON b.id=r.book_id
        WHERE x.id=x.batch
    """)
    op.execute("""
        INSERT INTO post_deliveries (post_id,user_id,legacy_id,read_at,done_at,revoked_at,permits)
        SELECT x.batch,r.user_id,r.id,r.read_at,r.done_at,r.revoked_at,'[]'
        FROM post_backfill x JOIN book_recipients r ON r.id=x.id JOIN book_posts p ON p.id=x.batch
    """)
    op.execute("DROP TABLE temp.post_backfill")
    # Only an incoming delivery active at the time can be a forward's parent.
    op.execute("""
        UPDATE book_posts AS p SET parent_id=(
            SELECT d.post_id FROM book_recipients r JOIN post_deliveries d ON d.legacy_id=r.id
            WHERE r.book_id=p.source_book_id AND r.user_id=p.sender_id AND r.created_at<p.updated_at
              AND (r.revoked_at IS NULL OR r.revoked_at>p.updated_at)
            ORDER BY r.created_at DESC LIMIT 1)
    """)
    op.execute("UPDATE book_posts SET kind='forward' WHERE parent_id IS NOT NULL")
    # Historical Records grants are not ours to rewrite. Never reopen a
    # recalled branch in the new mailbox, even when an older direct grant survives.
    op.execute("""
        WITH RECURSIVE recalled(post_id,user_id,at) AS (
            SELECT post_id,user_id,revoked_at FROM post_deliveries WHERE revoked_at IS NOT NULL
            UNION ALL
            SELECT p.id,d.user_id,r.at FROM recalled r
            JOIN book_posts p ON p.parent_id=r.post_id AND p.sender_id=r.user_id
            JOIN post_deliveries d ON d.post_id=p.id AND d.revoked_at IS NULL
        )
        UPDATE post_deliveries AS d SET revoked_at=r.at FROM recalled r
        WHERE d.post_id=r.post_id AND d.user_id=r.user_id AND d.revoked_at IS NULL
    """)


def downgrade() -> None:
    # Only an unused installation can be reconstructed from legacy rows.
    if op.get_bind().scalar(
        sa.text("""
        SELECT EXISTS(SELECT 1 FROM book_posts WHERE source_book_id IS NULL)
            OR EXISTS(SELECT 1 FROM post_views) OR EXISTS(SELECT 1 FROM post_notices)
            OR EXISTS(SELECT 1 FROM post_books)
    """)
    ):
        raise RuntimeError("Books correspondence is in use; restore a pre-upgrade backup instead.")
    for table in (
        "post_attachments",
        "post_books",
        "post_views",
        "post_notices",
        "post_deliveries",
        "book_posts",
    ):
        op.drop_table(table)
