"""0162 keeps every closed category closed once Reports and writing leave the categories."""

from __future__ import annotations

from pathlib import Path

from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine, text

ROOT = Path(__file__).resolve().parents[2]
BASE = "0161_expiry_followups"
REVISION = "0162_report_without_category"
PAST = "2026-01-02 03:04:05.000000"
SOON = "2027-03-04 05:06:07.000000"
LATER = "2027-06-04 05:06:07.000000"
DENY = ("deny", None)
CATEGORY = "books.category."
WRITE = "books.writecategory."
REPORTS = {"books.service.Report", "books.servicerecords.Report"}


def test_closed_categories_stay_closed_and_come_back_on_downgrade(tmp_path: Path) -> None:
    config = Config(str(ROOT / "alembic.ini"))
    config.set_main_option("script_location", str(ROOT / "backend" / "app" / "db" / "migrations"))
    config.set_main_option("sqlalchemy.url", f"sqlite:///{(tmp_path / 'x.db').as_posix()}")
    command.upgrade(config, BASE)
    engine = create_engine(config.get_main_option("sqlalchemy.url"))
    accounts: dict[str, tuple[str, dict[str, tuple[str, str | None]]]] = {
        "register": ("operator", {CATEGORY + "13/1": DENY, CATEGORY + "1/1": DENY}),
        "ledger-only": ("operator", {CATEGORY + "13/1": DENY, "books.view": DENY}),
        "expired-register": (
            "operator",
            {CATEGORY + "13/1": DENY, "books.view": ("grant", PAST)},
        ),
        "untouched": ("operator", {CATEGORY + "5/1": ("grant", None)}),
        "already-closed": ("operator", {CATEGORY + "2/1": DENY, WRITE + "2/1": DENY}),
        "granted-write": ("operator", {CATEGORY + "2/1": DENY, WRITE + "2/1": ("grant", None)}),
        "temporary": (
            "operator",
            {CATEGORY + "13/1": ("grant", LATER), WRITE + "13/1": ("grant", SOON)},
        ),
        "temporary-default": ("operator", {CATEGORY + "13/1": ("grant", LATER)}),
        "temporary-denied-write": (
            "operator",
            {CATEGORY + "2/1": ("grant", LATER), WRITE + "2/1": DENY},
        ),
        "correspondent": (
            "correspondent",
            {CATEGORY + "1/1": ("grant", LATER), CATEGORY + "12/1": ("grant", LATER)},
        ),
        "fleet": ("fleet_reporter", {CATEGORY + "13/1": DENY}),
    }
    with engine.begin() as db:
        db.execute(
            text(
                "INSERT OR IGNORE INTO role_permissions (role, capability) VALUES "
                "('operator', 'books.view'), ('fleet_reporter', 'books.view')"
            )
        )
        for name, (role, overrides) in accounts.items():
            db.execute(
                text(
                    "INSERT INTO users (email, password_hash, role, status) "
                    "VALUES (:email, 'x', :role, 'active')"
                ),
                {"email": name, "role": role},
            )
            for capability, (effect, expires_at) in overrides.items():
                db.execute(
                    text(
                        "INSERT INTO user_permissions (user_id, capability, effect, expires_at) "
                        "SELECT id, :capability, :effect, :expires_at FROM users "
                        "WHERE email = :email"
                    ),
                    {
                        "email": name,
                        "capability": capability,
                        "effect": effect,
                        "expires_at": expires_at,
                    },
                )

    def overrides() -> dict[str, dict[str, tuple[str, str | None]]]:
        found: dict[str, dict[str, tuple[str, str | None]]] = {name: {} for name in accounts}
        with engine.connect() as db:
            for email, capability, effect, expires_at in db.execute(
                text(
                    "SELECT u.email, p.capability, p.effect, p.expires_at FROM user_permissions p "
                    "JOIN users u ON u.id = p.user_id"
                )
            ):
                found[email][capability] = (effect, expires_at)
        return found

    before = overrides()
    try:
        command.upgrade(config, REVISION)
        after = overrides()
        written = {
            name: {
                capability: value
                for capability, value in rows.items()
                if before[name].get(capability) != value
            }
            for name, rows in after.items()
        }
        assert written == {
            "register": {
                WRITE + "13/1": DENY,
                WRITE + "1/1": DENY,
                **dict.fromkeys(REPORTS, DENY),
            },
            "ledger-only": {WRITE + "13/1": DENY},
            "expired-register": {WRITE + "13/1": DENY},
            "untouched": {},
            "already-closed": {},
            "granted-write": {WRITE + "2/1": DENY},
            # Already ending first; only the Reports follow the category.
            "temporary": dict.fromkeys(REPORTS, ("grant", LATER)),
            "temporary-default": {
                WRITE + "13/1": ("grant", LATER),
                **dict.fromkeys(REPORTS, ("grant", LATER)),
            },
            "temporary-denied-write": {},
            # 1/1 is not theirs to write, so the temporary category must not give it.
            "correspondent": {WRITE + "12/1": ("grant", LATER)},
            "fleet": {WRITE + "13/1": DENY},
        }
        command.downgrade(config, BASE)
        assert overrides() == before
        command.upgrade(config, REVISION)
        assert overrides() == after
    finally:
        engine.dispose()
