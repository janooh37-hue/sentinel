from __future__ import annotations

import imaplib
import logging
import threading
from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from email.message import EmailMessage
from io import BytesIO
from pathlib import Path

import pytest
from apscheduler.events import EVENT_JOB_EXECUTED, JobExecutionEvent
from sqlalchemy.orm import Session, sessionmaker

from app.config import get_settings
from app.core import crypto
from app.db.models import AppSetting, EmailAccount, LedgerEntry, User
from app.services import email_service, scheduler_service
from tests.fakes.imap import FakeImapConnection, FakeImapServer


@pytest.fixture(autouse=True)
def _forbid_external_imap(monkeypatch: pytest.MonkeyPatch) -> None:
    def blocked(*_args: object, **_kwargs: object) -> None:
        raise AssertionError("tests must inject FakeImapServer.connector")

    monkeypatch.setattr(imaplib, "IMAP4", blocked)
    monkeypatch.setattr(imaplib, "IMAP4_SSL", blocked)


@pytest.fixture()
def isolated_data_dir(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Iterator[Path]:
    monkeypatch.setenv("GSSG_DATA_DIR", str(tmp_path))
    get_settings.cache_clear()
    crypto._load_or_create_key.cache_clear()
    yield tmp_path
    get_settings.cache_clear()
    crypto._load_or_create_key.cache_clear()


class _TrackingSession(Session):
    was_closed = False

    def close(self) -> None:
        self.was_closed = True
        super().close()


def _mailbox(db: Session, name: str) -> EmailAccount:
    user = User(
        email=f"{name}@test.ae",
        password_hash="x",
        role="operator",
        status="active",
    )
    db.add(user)
    db.flush()
    account = EmailAccount(
        email=f"{name}@gssg.ae",
        imap_host="imap.ionos.com",
        imap_port=993,
        use_ssl=True,
        username=f"{name}@gssg.ae",
        password_encrypted="unused-by-fake-imap",
        smtp_host="smtp.ionos.com",
        smtp_port=587,
        smtp_use_tls=True,
        sent_folder="Sent",
        drafts_folder="Drafts",
        inbox_folder="INBOX",
        enabled=True,
        sync_interval_minutes=5,
        owner_user_id=user.id,
    )
    db.add(account)
    db.commit()
    return account


def _track_scheduler_sessions(
    db: Session, monkeypatch: pytest.MonkeyPatch
) -> list[_TrackingSession]:
    sessions: list[_TrackingSession] = []
    make_session = sessionmaker(
        bind=db.get_bind(),
        class_=_TrackingSession,
        autoflush=False,
        expire_on_commit=False,
        future=True,
    )

    def session_factory() -> _TrackingSession:
        session = make_session()
        sessions.append(session)
        return session

    monkeypatch.setattr(scheduler_service, "SessionLocal", session_factory)
    return sessions


def test_scheduler_syncs_real_enabled_mailbox_and_closes_its_session(
    api_db: Session,
    isolated_data_dir: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    account = _mailbox(api_db, "scheduler-mailbox")
    incoming = EmailMessage()
    incoming["From"] = "Scheduler Vendor <vendor@example.com>"
    incoming["To"] = account.email
    incoming["Subject"] = "Scheduled mailbox import"
    incoming["Message-ID"] = "<scheduler-sync@example.com>"
    incoming["Date"] = "Fri, 05 Sep 2026 09:00:00 +0400"
    incoming.set_content("Scheduled mailbox body")
    server = FakeImapServer()
    server.add_folder(account.inbox_folder)
    server.add_folder(account.sent_folder)
    server.add_message(
        account.inbox_folder,
        incoming.as_bytes(),
        internal_date=datetime.now(UTC),
    )
    monkeypatch.setattr(email_service, "connect_imap", server.connector)

    sessions = _track_scheduler_sessions(api_db, monkeypatch)
    caplog.set_level(logging.INFO, logger=scheduler_service.__name__)

    assert scheduler_service._run_email_sync()

    assert len(sessions) == 1
    assert sessions[0].was_closed is True
    assert len(server.connections) == 1
    assert server.connections[0].logged_out is True
    assert server.connection_accounts[0].id == account.id
    api_db.expire_all()
    imported = api_db.query(LedgerEntry).one()
    assert imported.owner_user_id == account.owner_user_id
    assert imported.direction == "incoming"
    assert imported.subject == "Scheduled mailbox import"
    assert imported.message_id == "<scheduler-sync@example.com>"
    refreshed_account = api_db.get(EmailAccount, account.id)
    assert refreshed_account is not None
    assert refreshed_account.last_sync_count == 1
    assert refreshed_account.last_sync_error is None
    assert refreshed_account.last_synced_at is not None
    assert "scheduler: synced 1 account(s)" in caplog.text
    assert "imported=1" in caplog.text
    assert not (isolated_data_dir / "ledger_attachments").exists()


class _EmptyImapGreeting(imaplib.IMAP4):
    """Use imaplib's real greeting parser without opening a socket."""

    def open(self, _host: str, _port: int, _timeout: float | None) -> None:
        self.file = BytesIO()

    def shutdown(self) -> None:
        self.file.close()


def test_scheduler_bounds_greeting_retries_and_recovers_mailbox_without_reimporting(
    api_db: Session,
    isolated_data_dir: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    troubled = _mailbox(api_db, "synthetic-greeting")
    healthy = _mailbox(api_db, "synthetic-unaffected")
    previous = datetime.now(UTC).replace(tzinfo=None) - timedelta(hours=1)
    troubled.last_synced_at = previous
    api_db.commit()

    mail = EmailMessage()
    mail["From"] = "notify@example.test"
    mail["To"] = troubled.email
    mail["Subject"] = "Greeting recovery fixture"
    mail["Message-ID"] = "<greeting-recovery@example.test>"
    mail.set_content("Synthetic body")
    server = FakeImapServer()
    server.add_message("INBOX", mail.as_bytes(), internal_date=datetime.now(UTC))
    server.add_folder("Sent")

    actual_connect = email_service.connect_imap
    opens = 0
    logins = 0

    def login(_username: str, _password: str) -> tuple[str, list[bytes]]:
        nonlocal logins
        logins += 1
        return "OK", [b"LOGIN completed"]

    def open_imap(*_args: object, **_kwargs: object) -> FakeImapConnection | _EmptyImapGreeting:
        nonlocal opens
        opens += 1
        if opens <= 5 or opens == 8:
            return _EmptyImapGreeting()
        conn = server.connector(troubled)
        monkeypatch.setattr(conn, "login", login, raising=False)
        return conn

    def connect(account: EmailAccount) -> email_service.ImapConnection:
        if account.owner_user_id == troubled.owner_user_id:
            return actual_connect(account)
        return server.connector(account)

    monkeypatch.setattr(imaplib, "IMAP4_SSL", open_imap)
    monkeypatch.setattr(crypto, "decrypt", lambda _token: "synthetic-password")
    monkeypatch.setattr(email_service, "connect_imap", connect)
    monkeypatch.setattr(email_service, "_SCHEDULED_CONNECT_BACKOFF_SECONDS", 0.0)
    sessions = _track_scheduler_sessions(api_db, monkeypatch)
    caplog.set_level(logging.INFO)

    assert not scheduler_service._run_email_sync()
    assert (opens, logins) == (2, 0)
    api_db.expire_all()
    assert api_db.query(LedgerEntry).one().owner_user_id == healthy.owner_user_id
    assert troubled.last_synced_at == previous
    assert troubled.last_sync_error is not None
    assert "clean=1 partial=0 failed=1 repeated=0 stale=1" in caplog.text
    assert any(r.levelno == logging.ERROR and "stale=1" in r.getMessage() for r in caplog.records)
    assert "scheduler: synced" not in caplog.text

    caplog.clear()
    assert not scheduler_service._run_email_sync()
    assert (opens, logins) == (4, 0)
    assert "clean=1 partial=0 failed=1 repeated=1 stale=1" in caplog.text
    assert "scheduler: synced" not in caplog.text
    assert "socket error: EOF" not in caplog.text
    assert troubled.email not in caplog.text
    assert all(record.exc_info is None for record in caplog.records)

    caplog.clear()
    assert scheduler_service._run_email_sync()
    assert (opens, logins) == (6, 1)
    api_db.expire_all()
    assert troubled.last_sync_error is None
    assert troubled.last_synced_at is not None and troubled.last_synced_at > previous
    assert "clean recovery" in caplog.text
    assert "pre_login_retry=True previous_failure=True" in caplog.text

    caplog.clear()
    assert scheduler_service._run_email_sync()
    assert (opens, logins) == (7, 2)
    assert {row.owner_user_id for row in api_db.query(LedgerEntry).all()} == {
        healthy.owner_user_id,
        troubled.owner_user_id,
    }
    assert api_db.query(LedgerEntry).count() == 2
    assert "imported=0" in caplog.text
    assert "clean recovery" not in caplog.text

    caplog.clear()
    assert scheduler_service._run_email_sync()
    assert (opens, logins) == (9, 3)
    assert "pre_login_retry=True previous_failure=False" in caplog.text
    assert not any(record.levelno >= logging.WARNING for record in caplog.records)
    assert all(session.was_closed for session in sessions)


def test_scheduler_does_not_report_a_partial_mailbox_as_synced(
    api_db: Session,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    account = _mailbox(api_db, "synthetic-partial")
    server = FakeImapServer()
    server.add_folder("INBOX")
    server.add_folder("Sent")
    private_detail = "synthetic-server-detail@example.test"
    server.queue_response("list", RuntimeError(private_detail))
    monkeypatch.setattr(email_service, "connect_imap", server.connector)
    _track_scheduler_sessions(api_db, monkeypatch)
    caplog.set_level(logging.INFO)

    success = scheduler_service._run_email_sync()
    scheduler_service._log_job_timing(
        JobExecutionEvent(
            EVENT_JOB_EXECUTED, "email-sync", "default", datetime.now(UTC), retval=success
        )
    )

    assert not success
    assert (
        next(record for record in caplog.records if record.msg == "scheduler_job_timing").ok
        is False
    )
    api_db.refresh(account)
    assert len(server.connections) == 1
    assert server.connections[0].logged_out
    assert account.last_synced_at is None
    assert account.last_sync_error
    assert private_detail not in account.last_sync_error
    assert private_detail not in caplog.text
    assert "clean=0 partial=1 failed=0" in caplog.text
    assert "scheduler: synced" not in caplog.text
    assert "clean recovery" not in caplog.text
    assert any(
        r.levelno == logging.WARNING and "repeated=0 stale=0" in r.getMessage()
        for r in caplog.records
    )
    key = f"email.initial_sync_since.{account.id}"
    anchor = api_db.get(AppSetting, key)
    assert anchor is not None
    first_window = anchor.value

    caplog.clear()
    server.queue_connect_failure(TimeoutError(private_detail))
    assert not scheduler_service._run_email_sync()
    assert any(
        r.levelno == logging.ERROR and "repeated=1 stale=0" in r.getMessage()
        for r in caplog.records
    )
    api_db.refresh(anchor)
    assert anchor.value == first_window

    assert scheduler_service._run_email_sync()
    api_db.expire_all()
    assert api_db.get(AppSetting, key) is None
    assert account.last_synced_at is not None and account.last_sync_error is None


def test_scheduler_sanitizes_an_exception_opening_its_database_session(
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    private_detail = "synthetic-local-detail@example.test"

    def fail_session() -> Session:
        raise RuntimeError(private_detail)

    monkeypatch.setattr(scheduler_service, "SessionLocal", fail_session)

    assert not scheduler_service._run_email_sync()
    assert "scheduler: email sync job failed" in caplog.text
    assert private_detail not in caplog.text
    assert all(record.exc_info is None for record in caplog.records)


def test_scheduler_skips_busy_mailbox_sync_and_closes_its_session(
    api_db: Session,
    isolated_data_dir: Path,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    account = _mailbox(api_db, "scheduler-busy")

    server = FakeImapServer()
    server.add_folder(account.inbox_folder)
    server.add_folder(account.sent_folder)
    started = threading.Event()
    release = threading.Event()
    worker_errors: list[BaseException] = []

    def blocking_connector(fake_account: EmailAccount) -> FakeImapConnection:
        started.set()
        if not release.wait(timeout=10):
            raise TimeoutError("test did not release the mailbox connector")
        return server.connector(fake_account)

    worker_session_factory = sessionmaker(
        bind=api_db.get_bind(),
        autoflush=False,
        expire_on_commit=False,
        future=True,
    )

    def run_manual_sync() -> None:
        worker_db = worker_session_factory()
        try:
            email_service.sync_now(
                worker_db,
                owner_user_id=account.owner_user_id,
                connector=blocking_connector,
            )
        except BaseException as exc:  # pragma: no cover - asserted below
            worker_errors.append(exc)
        finally:
            worker_db.close()

    worker = threading.Thread(target=run_manual_sync)
    worker.start()
    assert started.wait(timeout=10), "manual sync never reached the mailbox boundary"

    monkeypatch.setattr(email_service, "connect_imap", server.connector)
    sessions = _track_scheduler_sessions(api_db, monkeypatch)
    caplog.set_level(logging.INFO, logger=scheduler_service.__name__)
    try:
        assert scheduler_service._run_email_sync()
    finally:
        release.set()
        worker.join(timeout=10)

    assert len(sessions) == 1
    assert sessions[0].was_closed is True
    assert "scheduler: email sync skipped (a sync is already running)" in caplog.text
    assert worker.is_alive() is False
    assert worker_errors == []
    assert len(server.connections) == 1
    assert server.connections[0].logged_out is True
    assert api_db.query(LedgerEntry).count() == 0
    assert not (isolated_data_dir / "ledger_attachments").exists()
