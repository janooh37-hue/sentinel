"""Serve a throwaway backend with made-up data for the real-API browser journey.

Every run creates its own temporary data directory, migrates it from empty, seeds one account
and two synthetic employees, and serves them on 127.0.0.1 until stopped. No data directory is
taken from the caller, so it cannot be pointed at real data.

Started by ``frontend/playwright.config.ts`` when ``E2E_REAL_API=1``.
"""

from __future__ import annotations

import argparse
import os
import signal
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "backend"))

# The journey signs in with these; frontend/e2e/real-api-journey.spec.ts holds the same values.
# They open nothing but the temporary database seeded here.
EMAIL = "e2e.operator@example.com"
PASSWORD = "synthetic-e2e-password"


def seed() -> None:
    from app.core import security
    from app.db.models import Employee, User
    from app.db.session import SessionLocal

    with SessionLocal() as db:
        db.add_all(
            [
                Employee(id="G9001", name_en="Alex Test", name_ar="أحمد تجريبي"),
                Employee(id="G9002", name_en="Noor Sample", name_ar="نور تجريبي"),
                User(
                    email=EMAIL,
                    password_hash=security.hash_password(PASSWORD),
                    display_name="E2E Operator",
                    role="admin",
                    status="active",
                ),
            ]
        )
        db.commit()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, required=True)
    port = parser.parse_args().port

    # uvicorn re-raises the stop signal once it has shut down. Exiting through
    # SystemExit lets the temporary directory be removed.
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    with tempfile.TemporaryDirectory(prefix="gssg-e2e-") as data_dir:
        # Set before any app import. The environment wins over a .env file.
        os.environ.update(
            GSSG_DATA_DIR=data_dir,
            GSSG_HOST="127.0.0.1",
            GSSG_PORT=str(port),
            GSSG_DISABLE_SCHEDULER="1",
            GSSG_SECURE_COOKIES="0",  # plain HTTP: a Secure cookie would not come back
            GSSG_SMS_ENABLED="0",
            GSSG_OPENWA_ENABLED="0",
        )
        os.chdir(ROOT)  # alembic.ini names its paths relative to the project root

        from alembic import command
        from alembic.config import Config

        command.upgrade(Config("alembic.ini"), "head")
        seed()

        import serve

        return serve.main()


if __name__ == "__main__":
    raise SystemExit(main())
