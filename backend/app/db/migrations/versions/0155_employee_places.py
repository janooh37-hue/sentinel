"""Let an account choose only the employees of given places of work.

``users.employee_places`` starts null for every account, which means everyone, so
nobody's employee lists change.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0155_employee_places"
down_revision: str | Sequence[str] | None = "0154_books_ledger_capability"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("users", sa.Column("employee_places", sa.JSON(), nullable=True))


def downgrade() -> None:
    op.drop_column("users", "employee_places")
