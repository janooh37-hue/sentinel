"""Keep pre-channel audiences; assign stable conversation references and route state."""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0137_ledger_flow"
down_revision: str | Sequence[str] | None = "0136_ledger_org"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def _post_id(*, primary_key: bool = False) -> sa.Column[int]:
    return sa.Column(
        "post_id",
        sa.Integer(),
        sa.ForeignKey("book_posts.id", ondelete="CASCADE"),
        primary_key=primary_key,
        nullable=False,
    )


def upgrade() -> None:
    op.create_table(
        "ledger_post_references",
        _post_id(primary_key=True),
        sa.Column("root_id", sa.Integer(), nullable=False),
        sa.Column("ref", sa.String(32), nullable=False),
        sa.Column("previous", sa.Boolean(), nullable=False),
        sa.Column("historical", sa.Boolean(), nullable=False),
    )
    op.create_index("ix_ledger_post_references_ref", "ledger_post_references", ["ref"])
    op.create_table(
        "ledger_flows",
        _post_id(primary_key=True),
        sa.Column("department", sa.String(128)),
        sa.Column("departments", sa.JSON(), nullable=False),
        sa.Column("named_ids", sa.JSON(), nullable=False),
        sa.Column("level", sa.String(12), nullable=False),
        sa.Column("priority", sa.String(8), nullable=False),
        sa.Column("ref", sa.String(32)),
        sa.Column("root_id", sa.Integer()),
        sa.Column("state", sa.String(10), nullable=False),
        sa.Column("released_at", sa.DateTime()),
        sa.Column("reviewer_id", sa.Integer()),
        sa.Column("review_requires_origin", sa.Boolean(), nullable=False),
        sa.Column("review_needs_membership", sa.Boolean(), nullable=False),
        sa.Column("reviewer_override", sa.Boolean(), nullable=False),
        sa.Column("steps", sa.JSON(), nullable=False),
        sa.Column("approved", sa.JSON(), nullable=False),
        sa.Column("reviewers", sa.JSON(), nullable=False),
        sa.Column("replacements", sa.JSON(), nullable=False),
        sa.Column("recall_id", sa.Integer()),
        sa.Column("recall_suspended", sa.Boolean(), nullable=False),
        sa.Column("recall_requires_origin", sa.Boolean(), nullable=False),
        sa.Column("recall_needs_membership", sa.Boolean(), nullable=False),
        sa.Column("forward_depends_on_delivery", sa.Boolean(), nullable=False),
        sa.Column("original_revision", sa.Integer()),
        sa.Column("content_revision", sa.Integer()),
        sa.Column("removed_file_ids", sa.JSON(), nullable=False),
        sa.Column("permits", sa.JSON(), nullable=False),
    )
    op.create_index("ix_ledger_flows_review", "ledger_flows", ["state", "reviewer_id"])
    op.create_index("ix_ledger_flows_root", "ledger_flows", ["root_id"])
    op.create_index("ix_ledger_flows_recall", "ledger_flows", ["recall_id"])
    op.create_index(
        "ix_ledger_flows_origin", "ledger_flows", ["department", "state", "released_at"]
    )
    op.create_table(
        "ledger_flow_versions",
        _post_id(primary_key=True),
        sa.Column("revision", sa.Integer(), primary_key=True),
        sa.Column("actor_id", sa.Integer(), nullable=False),
        sa.Column("at", sa.DateTime(), nullable=False),
        sa.Column("subject", sa.Text(), nullable=False),
        sa.Column("body_html", sa.Text(), nullable=False),
        sa.Column("named_ids", sa.JSON(), nullable=False),
        sa.Column("departments", sa.JSON(), nullable=False),
        sa.Column("level", sa.String(12), nullable=False),
        sa.Column("priority", sa.String(8), nullable=False),
        sa.Column("file_ids", sa.JSON(), nullable=False),
        sa.Column("pins", sa.JSON(), nullable=False),
    )
    op.create_table(
        "ledger_flow_events",
        sa.Column("id", sa.Integer(), primary_key=True),
        _post_id(),
        sa.Column("actor_id", sa.Integer()),
        sa.Column("at", sa.DateTime(), nullable=False),
        sa.Column("revision", sa.Integer(), nullable=False),
        sa.Column("action", sa.String(24), nullable=False),
        sa.Column("reason", sa.Text()),
        sa.Column("audience", sa.JSON()),
        sa.Column("level", sa.String(12), nullable=False),
    )
    op.create_index("ix_ledger_flow_events_post", "ledger_flow_events", ["post_id", "id"])
    op.create_table(
        "ledger_flow_notes",
        sa.Column("id", sa.Integer(), primary_key=True),
        _post_id(),
        sa.Column("actor_id", sa.Integer(), nullable=False),
        sa.Column("at", sa.DateTime(), nullable=False),
        sa.Column("body", sa.Text(), nullable=False),
        sa.Column("audience", sa.JSON(), nullable=False),
        sa.Column("all_reviewers", sa.Boolean(), nullable=False),
        sa.Column("level", sa.String(12), nullable=False),
    )
    op.create_index("ix_ledger_flow_notes_post_id", "ledger_flow_notes", ["post_id"])
    op.create_table(
        "ledger_flow_shared_files",
        sa.Column(
            "file_id",
            sa.Integer(),
            sa.ForeignKey("post_attachments.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column("source_id", sa.Integer(), nullable=False),
        sa.Column("source_post_id", sa.Integer(), nullable=False),
        sa.Column("via_id", sa.Integer()),
        sa.Column("actor_id", sa.Integer(), nullable=False),
    )
    op.create_table(
        "ledger_restricted_attempts",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("post_id", sa.Integer()),
        sa.Column("actor_id", sa.Integer(), nullable=False),
        sa.Column("recipient_id", sa.Integer(), nullable=False),
        sa.Column("record_ref", sa.String(128), nullable=False),
        sa.Column("at", sa.DateTime(), nullable=False),
        sa.Column("outcome", sa.String(8), nullable=False),
    )
    op.execute("""
        WITH RECURSIVE tree(post_id, root_id, ref) AS (
            SELECT p.id, p.id, printf('COR-%s-%05d', substr(p.ref, 5, 4), p.id)
            FROM book_posts p
            WHERE p.ref IS NOT NULL AND NOT EXISTS (
                SELECT 1 FROM book_posts parent WHERE parent.id=p.parent_id AND parent.ref IS NOT NULL
            )
            UNION ALL
            SELECT p.id, tree.root_id, tree.ref
            FROM tree JOIN book_posts p ON p.parent_id=tree.post_id
            WHERE p.ref IS NOT NULL
        )
        INSERT INTO ledger_post_references (post_id, root_id, ref, previous, historical)
        SELECT p.id, coalesce(t.root_id,p.id),
               coalesce(t.ref,printf('COR-%s-%05d', substr(p.ref, 5, 4), p.id)), 1, 1
        FROM book_posts p LEFT JOIN tree t ON t.post_id=p.id WHERE p.ref IS NOT NULL
    """)


def downgrade() -> None:
    # Old code cannot enforce pending or department-only audience restrictions.
    # Derived pre-cutover references can always be rebuilt; new work cannot.
    if op.get_bind().scalar(
        sa.text("""
        SELECT EXISTS (SELECT 1 FROM ledger_flows)
            OR EXISTS (SELECT 1 FROM ledger_restricted_attempts)
            OR EXISTS (SELECT 1 FROM ledger_post_references WHERE historical=0)
    """)
    ):
        raise RuntimeError("Ledger routing is in use; restore the pre-upgrade backup instead.")
    for table in (
        "ledger_restricted_attempts",
        "ledger_flow_shared_files",
        "ledger_flow_notes",
        "ledger_flow_events",
        "ledger_flow_versions",
        "ledger_flows",
        "ledger_post_references",
    ):
        op.drop_table(table)
