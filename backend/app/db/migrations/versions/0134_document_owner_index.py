"""Index document-to-book lookups in employee activity."""

from collections.abc import Sequence

from alembic import op

revision: str = "0134_document_owner_index"
down_revision: str | Sequence[str] | None = "0133_feedback_solutions"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_index("ix_book_versions_document", "book_versions", ["document_id"])


def downgrade() -> None:
    op.drop_index("ix_book_versions_document", table_name="book_versions")
