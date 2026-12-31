"""The employee page: sign-in, phones and requests (0163).

New tables and an employee identity-change trigger. Drop the trigger first,
then the tables in reverse dependency order.
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0163_employee_page"
down_revision: str | Sequence[str] | None = "0162_report_without_category"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "portal_codes",
        sa.Column("id", sa.Integer(), autoincrement=True, nullable=False),
        sa.Column("employee_id", sa.String(length=16), nullable=False),
        sa.Column("code_hash", sa.String(length=64), nullable=False),
        sa.Column("phone_hash", sa.String(length=64), nullable=False),
        sa.Column("browser_hash", sa.String(length=64), nullable=False),
        sa.Column("tries", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("expires_at", sa.DateTime(), nullable=False),
        sa.Column("used_at", sa.DateTime(), nullable=True),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.ForeignKeyConstraint(["employee_id"], ["employees.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(
        "ix_portal_codes_employee_created", "portal_codes", ["employee_id", "created_at"]
    )

    op.create_table(
        "portal_id_tries",
        sa.Column("id", sa.Integer(), autoincrement=True, nullable=False),
        sa.Column("employee_id", sa.String(length=16), nullable=False),
        sa.Column("approved", sa.Boolean(), nullable=False),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.ForeignKeyConstraint(["employee_id"], ["employees.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(
        "ix_portal_id_tries_employee_scope_created",
        "portal_id_tries",
        ["employee_id", "approved", "created_at"],
    )

    op.create_table(
        "portal_code_tries",
        sa.Column("id", sa.Integer(), autoincrement=True, nullable=False),
        sa.Column("employee_id", sa.String(length=16), nullable=False),
        sa.Column("browser_hash", sa.String(length=64), nullable=False),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.ForeignKeyConstraint(["employee_id"], ["employees.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(
        "ix_portal_code_tries_employee_created", "portal_code_tries", ["employee_id", "created_at"]
    )
    op.create_index(
        "ix_portal_code_tries_employee_browser_created",
        "portal_code_tries",
        ["employee_id", "browser_hash", "created_at"],
    )

    op.create_table(
        "portal_passkeys",
        sa.Column("id", sa.Integer(), autoincrement=True, nullable=False),
        sa.Column("employee_id", sa.String(length=16), nullable=False),
        sa.Column("credential_id", sa.String(length=1400), nullable=False),
        sa.Column("public_key", sa.LargeBinary(), nullable=False),
        sa.Column("sign_count", sa.Integer(), nullable=False),
        sa.Column("phone_hash", sa.String(length=64), nullable=False),
        sa.Column("label", sa.String(length=32), nullable=False),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("last_used_at", sa.DateTime(), nullable=False),
        sa.Column("revoked_at", sa.DateTime(), nullable=True),
        sa.ForeignKeyConstraint(["employee_id"], ["employees.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("credential_id", name="uq_portal_passkeys_credential_id"),
    )
    op.create_index("ix_portal_passkeys_employee", "portal_passkeys", ["employee_id"])

    op.create_table(
        "portal_sessions",
        sa.Column("id", sa.Integer(), autoincrement=True, nullable=False),
        sa.Column("employee_id", sa.String(length=16), nullable=False),
        sa.Column("passkey_id", sa.Integer(), nullable=True),
        sa.Column("token_hash", sa.String(length=64), nullable=False),
        sa.Column("phone_hash", sa.String(length=64), nullable=False),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("last_seen_at", sa.DateTime(), nullable=False),
        sa.Column("revoked_at", sa.DateTime(), nullable=True),
        sa.ForeignKeyConstraint(["employee_id"], ["employees.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["passkey_id"], ["portal_passkeys.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("token_hash", name="uq_portal_sessions_token_hash"),
    )
    op.create_index("ix_portal_sessions_employee", "portal_sessions", ["employee_id"])

    op.create_table(
        "portal_requests",
        sa.Column("id", sa.Integer(), autoincrement=True, nullable=False),
        sa.Column("employee_id", sa.String(length=16), nullable=False),
        sa.Column("kind", sa.String(length=32), nullable=False),
        sa.Column("details", sa.JSON(), nullable=False),
        sa.Column("files", sa.JSON(), nullable=False, server_default="{}"),
        sa.Column("status", sa.String(length=16), nullable=False, server_default="pending"),
        sa.Column("decline_reason", sa.String(length=500), nullable=True),
        sa.Column("handled_by_user_id", sa.Integer(), nullable=True),
        sa.Column("handled_at", sa.DateTime(), nullable=True),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("updated_at", sa.DateTime(), nullable=False),
        sa.CheckConstraint(
            "status IN ('pending', 'accepted', 'declined')", name="ck_portal_requests_status"
        ),
        sa.ForeignKeyConstraint(["employee_id"], ["employees.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["handled_by_user_id"], ["users.id"], ondelete="SET NULL"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(
        "ix_portal_requests_employee_created", "portal_requests", ["employee_id", "created_at"]
    )
    op.create_index(
        "ix_portal_requests_status_created", "portal_requests", ["status", "created_at"]
    )

    op.create_table(
        "portal_devices",
        sa.Column("id", sa.Integer(), autoincrement=True, nullable=False),
        sa.Column("employee_id", sa.String(length=16), nullable=False),
        sa.Column("request_id", sa.Integer(), nullable=False),
        sa.Column("token_hash", sa.String(length=64), nullable=False),
        sa.Column("phone_hash", sa.String(length=64), nullable=False),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("revoked_at", sa.DateTime(), nullable=True),
        sa.ForeignKeyConstraint(["employee_id"], ["employees.id"], ondelete="CASCADE"),
        sa.ForeignKeyConstraint(["request_id"], ["portal_requests.id"], ondelete="CASCADE"),
        sa.PrimaryKeyConstraint("id"),
    )
    op.create_index(
        "ix_portal_devices_employee_created", "portal_devices", ["employee_id", "created_at"]
    )
    # Every writer, including bulk imports, must retire credentials in the same
    # transaction. Restoring yesterday's details must not restore yesterday's access.
    op.execute(
        """
        CREATE TRIGGER portal_revoke_identity
        AFTER UPDATE OF contact, uae_id_no, status ON employees
        WHEN OLD.contact IS NOT NEW.contact
          OR OLD.uae_id_no IS NOT NEW.uae_id_no
          OR (OLD.status IN ('Active', 'Loaned') AND NEW.status NOT IN ('Active', 'Loaned'))
        BEGIN
          UPDATE portal_codes SET used_at = CURRENT_TIMESTAMP
            WHERE employee_id = NEW.id AND used_at IS NULL;
          UPDATE portal_sessions SET revoked_at = CURRENT_TIMESTAMP
            WHERE employee_id = NEW.id AND revoked_at IS NULL;
          UPDATE portal_passkeys SET revoked_at = CURRENT_TIMESTAMP
            WHERE employee_id = NEW.id AND revoked_at IS NULL;
          UPDATE portal_devices SET revoked_at = CURRENT_TIMESTAMP
            WHERE employee_id = NEW.id AND revoked_at IS NULL;
          UPDATE portal_requests
            SET status = 'declined', handled_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
            WHERE employee_id = NEW.id AND kind = 'sign_in' AND status = 'pending';
        END
        """
    )


def downgrade() -> None:
    op.execute("DROP TRIGGER IF EXISTS portal_revoke_identity")
    op.drop_table("portal_devices")
    op.drop_table("portal_requests")
    op.drop_table("portal_sessions")
    op.drop_table("portal_passkeys")
    op.drop_table("portal_id_tries")
    op.drop_table("portal_code_tries")
    op.drop_table("portal_codes")
