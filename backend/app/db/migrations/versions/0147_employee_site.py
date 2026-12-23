"""Store the Al Wathba site each employee is based at.

Al Wathba 1 and 2 hold the same departments, so the site cannot live in the
department. Everyone starts at Wathba 2; only people whose department already
names Wathba 1 start there. Departments are left as they are.
"""

import re
from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0147_employee_site"
down_revision: str | Sequence[str] | None = "0146_friday_group_changes"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

# Frozen here: later changes to the live rule must not change this backfill.
_MARKS = re.compile("[\u0640\u064b-\u065f\u0670]")
_WATHBA_1 = re.compile(
    r"(?:وثب[ةه]|wathba)\W*(?:(?:رقم|no|number)\W*)?(?:[1\u0661\u06f1](?!\d)|ال[أا]ول[ىي]\b|one\b)",
    re.IGNORECASE,
)


def _names_wathba_1(department: str) -> bool:
    return _WATHBA_1.search(_MARKS.sub("", department.replace("_", " "))) is not None


def upgrade() -> None:
    with op.batch_alter_table("employees") as batch:
        batch.add_column(
            sa.Column("site", sa.String(16), nullable=False, server_default="al_wathba_2")
        )
    employees = sa.table("employees", sa.column("department"), sa.column("site"))
    conn = op.get_bind()
    names: list[str | None] = list(conn.scalars(sa.select(employees.c.department).distinct()))
    first = [name for name in names if name and _names_wathba_1(name)]
    if first:
        conn.execute(
            employees.update().where(employees.c.department.in_(first)).values(site="al_wathba_1")
        )


def downgrade() -> None:
    with op.batch_alter_table("employees") as batch:
        batch.drop_column("site")
