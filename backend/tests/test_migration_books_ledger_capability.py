"""0154 copies every ``books.view`` decision to ``books.ledger``."""

from __future__ import annotations

from pathlib import Path

from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine, text

ROOT = Path(__file__).resolve().parents[2]
BASE = "0153_durable_notifications"
REVISION = "0154_books_ledger_capability"


def _config(database: Path) -> Config:
    config = Config(str(ROOT / "alembic.ini"))
    config.set_main_option("script_location", str(ROOT / "backend" / "app" / "db" / "migrations"))
    config.set_main_option("sqlalchemy.url", f"sqlite:///{database.as_posix()}")
    return config


def test_access_is_copied_and_removed_again(tmp_path: Path) -> None:
    config = _config(tmp_path / "ledger.db")
    command.upgrade(config, BASE)
    engine = create_engine(config.get_main_option("sqlalchemy.url"))
    expiry = "2027-03-04 05:06:07.000000"
    accounts = (
        ("denied", "operator", "deny", None),
        ("temporary", "operator", "grant", expiry),
        ("fleet", "fleet_reporter", "deny", None),
        ("fleet-granted", "fleet_reporter", "grant", None),
    )
    with engine.begin() as db:
        for name, role, effect, expires_at in accounts:
            db.execute(
                text(
                    "INSERT INTO users (email, password_hash, role, status) "
                    "VALUES (:email, 'x', :role, 'active')"
                ),
                {"email": name, "role": role},
            )
            db.execute(
                text(
                    "INSERT INTO user_permissions (user_id, capability, effect, expires_at) "
                    "SELECT id, 'books.view', :effect, :expires_at FROM users WHERE email = :email"
                ),
                {"email": name, "effect": effect, "expires_at": expires_at},
            )
        db.execute(
            text(
                "INSERT OR IGNORE INTO role_permissions (role, capability) "
                "VALUES ('fleet_reporter', 'books.view')"
            )
        )

    def rows(capability: str) -> dict[str, tuple[str, str | None]]:
        with engine.connect() as db:
            return {
                email: (effect, expires_at)
                for email, effect, expires_at in db.execute(
                    text(
                        "SELECT u.email, p.effect, p.expires_at FROM user_permissions p "
                        "JOIN users u ON u.id = p.user_id WHERE p.capability = :capability"
                    ),
                    {"capability": capability},
                )
            }

    def roles(capability: str) -> set[str]:
        with engine.connect() as db:
            return set(
                db.scalars(
                    text("SELECT role FROM role_permissions WHERE capability = :capability"),
                    {"capability": capability},
                )
            )

    def document_columns() -> set[str]:
        with engine.connect() as db:
            return {row.name for row in db.execute(text("PRAGMA table_info(documents)"))}

    before = rows("books.view")
    try:
        command.upgrade(config, REVISION)
        assert rows("books.ledger") == {
            "denied": ("deny", None),
            "temporary": ("grant", expiry),
            "fleet": ("deny", None),
        }
        assert roles("books.ledger") == roles("books.view") - {"fleet_reporter", "inmate_reporter"}
        assert "created_by_user_id" in document_columns()
        command.downgrade(config, BASE)
        assert "created_by_user_id" not in document_columns()
        assert rows("books.ledger") == {}
        assert roles("books.ledger") == set()
        assert rows("books.view") == before
        command.upgrade(config, REVISION)
        assert set(rows("books.ledger")) == {"denied", "temporary", "fleet"}
    finally:
        engine.dispose()
