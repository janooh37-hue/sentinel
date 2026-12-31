"""Shared SQL for the employee page's identity trigger.

The migration creates this trigger and the portal program checks it is still
present and unchanged before serving. Keeping one definition avoids the two
drifting apart.
"""

from __future__ import annotations

from sqlalchemy import text
from sqlalchemy.orm import Session

PORTAL_TRIGGER_NAME = "portal_revoke_identity"

PORTAL_TRIGGER_SQL = """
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


def _normalized(sql: str) -> str:
    return " ".join(sql.split())


def verify_portal_trigger(db: Session) -> None:
    """Refuse to serve when the identity trigger is missing or was altered."""
    row = db.execute(
        text("SELECT tbl_name, sql FROM sqlite_master WHERE type = 'trigger' AND name = :name"),
        {"name": PORTAL_TRIGGER_NAME},
    ).first()
    if row is None:
        raise RuntimeError(
            "The employee page identity trigger is missing. Run alembic upgrade head."
        )
    table, sql = row[0], row[1]
    if table != "employees" or _normalized(sql or "") != _normalized(PORTAL_TRIGGER_SQL):
        raise RuntimeError(
            "The employee page identity trigger differs from the expected version. "
            "Run alembic upgrade head."
        )


__all__ = ["PORTAL_TRIGGER_NAME", "PORTAL_TRIGGER_SQL", "verify_portal_trigger"]
