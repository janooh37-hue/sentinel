"""Store whose schedule each female staff member follows.

Her unit sets her apart from the companies, so it cannot say whether she keeps
Official Hours or works a company's shifts. Empty means Official Hours, so anyone
already in the unit on a company's shifts is given that company.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0155_works_with"
down_revision: str | Sequence[str] | None = "0154_books_ledger_capability"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


# Frozen here: later changes to the live names must not change this backfill.
_COMPANIES = {
    "crew_1": "السرية الأولى",
    "crew_2": "السرية الثانية",
    "crew_3": "السرية الثالثة",
    "crew_4": "السرية الرابعة",
    "crew_5": "السرية الخامسة",
}


def upgrade() -> None:
    with op.batch_alter_table("employees") as batch:
        batch.add_column(sa.Column("works_with", sa.String(128), nullable=True))
    conn = op.get_bind()
    # The latest crew that has not ended, so a move waiting for its shift counts.
    crews = conn.execute(
        sa.text(
            "SELECT m.employee_id, c.code FROM work_crew_memberships m "
            "JOIN work_crews c ON c.id = m.crew_id "
            "JOIN employees e ON e.id = m.employee_id "
            "WHERE trim(e.duty_unit) = 'العنصر النسائي' "
            "AND (m.effective_to IS NULL OR m.effective_to > CURRENT_TIMESTAMP) "
            "ORDER BY m.effective_from"
        )
    ).all()
    latest = {row.employee_id: row.code for row in crews}
    for employee_id, code in latest.items():
        if code in _COMPANIES:
            conn.execute(
                sa.text("UPDATE employees SET works_with = :company WHERE id = :id"),
                {"company": _COMPANIES[code], "id": employee_id},
            )


def downgrade() -> None:
    with op.batch_alter_table("employees") as batch:
        batch.drop_column("works_with")
