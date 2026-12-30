"""Give each Al Wathba site its own unit supervisors.

Both sites hold the same units, so a designation for a unit reached both. The
existing ones were set up for Al Wathba 2, where every holder works, and stay there.
A transfer can now change the site, so its history event records both sites.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0157_duty_supervisor_site"
down_revision: str | Sequence[str] | None = "0156_employee_places"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TABLE = "duty_supervisors"
_INDEX = "ux_duty_supervisors_unit_post"
_SITE_INDEX = "ux_duty_supervisors_site_unit_post"
_EVENTS = "duty_assignment_events"


def upgrade() -> None:
    op.add_column(_EVENTS, sa.Column("from_site", sa.String(16), nullable=True))
    op.add_column(_EVENTS, sa.Column("to_site", sa.String(16), nullable=True))
    op.add_column(
        _TABLE, sa.Column("site", sa.String(16), nullable=False, server_default="al_wathba_2")
    )
    op.drop_index(_INDEX, table_name=_TABLE)
    op.create_index(_SITE_INDEX, _TABLE, ["site", "duty_unit", "recipient_duty_post"], unique=True)


def downgrade() -> None:
    op.drop_column(_EVENTS, "to_site")
    op.drop_column(_EVENTS, "from_site")
    # Without a site, another site's designation would message Al Wathba 2's unit.
    op.execute(sa.text("DELETE FROM duty_supervisors WHERE site != 'al_wathba_2'"))
    op.drop_index(_SITE_INDEX, table_name=_TABLE)
    with op.batch_alter_table(_TABLE) as batch:
        batch.drop_column("site")
    op.create_index(_INDEX, _TABLE, ["duty_unit", "recipient_duty_post"], unique=True)
