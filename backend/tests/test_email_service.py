from __future__ import annotations

import imaplib
import json
import ssl
import threading
from collections.abc import Callable, Iterator
from datetime import UTC, date, datetime, timedelta, tzinfo
from email import policy
from email.message import EmailMessage
from email.parser import BytesParser
from email.utils import getaddresses
from pathlib import Path
from typing import Literal

import pytest
from sqlalchemy import create_engine, event, select
from sqlalchemy.orm import Session, sessionmaker

from app.config import get_settings
from app.core import crypto
from app.db.models import (
    AppSetting,
    Book,
    BookCategory,
    CorrespondenceCategory,
    EmailAccount,
    Employee,
    LedgerEntry,
    LedgerFlag,
    ScanInbox,
    User,
)
from app.db.session import attach_sqlite_pragmas
from app.services import correspondence_service, email_service, ledger_service
from tests.fakes.imap import FakeImapConnection, FakeImapServer, ImapResponse


@pytest.fixture(autouse=True)
def _isolate_mailbox_boundaries(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> Iterator[None]:
    def refuse(*_args: object, **_kwargs: object) -> None:
        raise AssertionError("live IMAP transport is blocked in mailbox tests")

    monkeypatch.setattr(imaplib, "IMAP4", refuse)
    monkeypatch.setattr(imaplib, "IMAP4_SSL", refuse)
    monkeypatch.setenv("GSSG_DATA_DIR", str(tmp_path))
    monkeypatch.setattr(email_service, "_SYNC_MEMORY", {})
    get_settings.cache_clear()
    crypto._load_or_create_key.cache_clear()
    yield
    get_settings.cache_clear()
    crypto._load_or_create_key.cache_clear()


def _user(db: Session, *, email: str) -> User:
    user = User(email=email, password_hash="x", role="operator", status="active")
    db.add(user)
    db.commit()
    db.refresh(user)
    return user


def _account(
    db: Session,
    user: User,
    *,
    drafts_folder: str = "Outlook Drafts",
) -> EmailAccount:
    account = EmailAccount(
        email="sender@gssg.ae",
        imap_host="imap.ionos.com",
        imap_port=993,
        use_ssl=True,
        username="sender@gssg.ae",
        password_encrypted="unused-by-fake-imap",
        smtp_host="smtp.ionos.com",
        smtp_port=587,
        smtp_use_tls=True,
        sent_folder="Sent",
        drafts_folder=drafts_folder,
        inbox_folder="INBOX",
        enabled=True,
        sync_interval_minutes=5,
        owner_user_id=user.id,
    )
    db.add(account)
    db.commit()
    db.refresh(account)
    return account


def _book(db: Session, *, employee_id: str | None = None) -> Book:
    db.add(BookCategory(id="GS", name_en="General", prefix="GS"))
    book = Book(
        category_id="GS",
        ref_number="GS-0048",
        subject="Transfer",
        employee_id=employee_id,
    )
    db.add(book)
    db.commit()
    db.refresh(book)
    return book


def _email_entry(
    db: Session,
    *,
    owner_user_id: int,
    subject: str,
    to: str = "recipient@example.com",
    entry_date: date | None = None,
    tags: list[str] | None = None,
    related_book_id: int | None = None,
    related_employee_id: str | None = None,
    created_at: datetime | None = None,
    deleted_at: datetime | None = None,
    message_id: str | None = None,
) -> LedgerEntry:
    now = datetime.now(UTC).replace(tzinfo=None)
    entry = LedgerEntry(
        entry_date=entry_date or date.today(),
        direction="outgoing",
        channel="email",
        counterparty=to,
        subject=subject,
        attachment_paths=[],
        tags=list(tags) if tags is not None else ["email"],
        owner_user_id=owner_user_id,
        to_recipients=[{"name": "", "address": to}],
        cc_recipients=[],
        bcc_recipients=[],
        related_book_id=related_book_id,
        related_employee_id=related_employee_id,
        created_at=created_at or now,
        deleted_at=deleted_at,
        message_id=message_id,
        read_at=now,
    )
    db.add(entry)
    db.flush()
    return entry


def _required_entry(db: Session, entry_id: int) -> LedgerEntry:
    entry = db.get(LedgerEntry, entry_id)
    assert entry is not None
    return entry


def _body_fetches(connection: FakeImapConnection) -> list[str]:
    """UID sets of every full-message download in one session."""
    return [
        str(operation.args[1])
        for operation in connection.operations
        if operation.name == "uid" and operation.args[::2] == ("FETCH", "(UID BODY.PEEK[])")
    ]


def _draft(
    db: Session,
    *,
    user: User,
    server: FakeImapServer,
    attachment: bytes = b"%PDF-1.4 attachment",
    related_book_id: int | None = None,
    related_employee_id: str | None = None,
) -> LedgerEntry:
    return email_service.draft_outgoing(
        db,
        owner_user_id=user.id,
        to=["recipient@example.com"],
        cc=[],
        subject="Draft delivery",
        html="<p>Body</p>",
        mode="draft",
        related_book_id=related_book_id,
        related_employee_id=related_employee_id,
        in_reply_to=None,
        references=None,
        use_signature=False,
        attachments=[("record.pdf", "application/pdf", attachment)],
        connector=server.connector,
    )


def _message(
    *,
    sender: str,
    to: str,
    subject: str,
    message_id: str,
    handoff_id: int | None = None,
    unsafe_html: bool = False,
    with_attachments: bool = False,
) -> bytes:
    message = EmailMessage()
    message["From"] = sender
    message["To"] = to
    message["Subject"] = subject
    message["Date"] = "Fri, 05 Sep 2026 08:00:00 +0000"
    message["Message-ID"] = message_id
    if handoff_id is not None:
        message[email_service.HANDOFF_HEADER] = str(handoff_id)
    message.set_content("Plain mailbox body")
    html = "<p>Mailbox <strong>body</strong></p>"
    if unsafe_html:
        html = '<p onclick="steal()">Mailbox <strong>body</strong></p><script>steal()</script>'
    message.add_alternative(html, subtype="html")
    if with_attachments:
        message.add_attachment(
            b"inline-image",
            maintype="image",
            subtype="png",
            cid="<logo-1>",
            filename="logo.png",
            disposition="inline",
        )
        message.add_attachment(
            b"%PDF-1.4 incoming",
            maintype="application",
            subtype="pdf",
            filename="incoming.pdf",
        )
    return message.as_bytes()


def test_draft_outgoing_appends_complete_mime_and_returns_pending_entry(
    db_session: Session,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    user = _user(db_session, email="draft-service@test.ae")
    account = _account(db_session, user)
    signature = "<p>Kind regards,<br>GSSG</p>"
    db_session.add(AppSetting(key="settings.email_signature", value=json.dumps(signature)))
    db_session.commit()
    server = FakeImapServer()
    server.add_folder(account.drafts_folder)

    entry = email_service.draft_outgoing(
        db_session,
        owner_user_id=user.id,
        to=["primary@example.com", "second@example.com"],
        cc=["copy@example.com"],
        subject="GS-0048 draft handoff",
        html='<p onclick="steal()">Hello <strong>Outlook</strong></p><script>steal()</script>',
        mode="draft",
        related_book_id=None,
        related_employee_id=None,
        in_reply_to="<prior@example.com>",
        references="<first@example.com> <prior@example.com>",
        use_signature=True,
        attachments=[("record.pdf", "application/pdf", b"%PDF-1.4 attachment")],
        connector=server.connector,
    )

    assert isinstance(entry, LedgerEntry)
    assert entry.id is not None
    assert entry.owner_user_id == user.id
    assert entry.message_id
    assert entry.in_reply_to == "<prior@example.com>"
    assert entry.email_references == "<first@example.com> <prior@example.com>"
    assert {"email", "outlook-pending"}.issubset(entry.tags)
    assert entry.attachment_paths
    assert (tmp_path / entry.attachment_paths[0]).read_bytes() == b"%PDF-1.4 attachment"

    stored = server.folders[account.drafts_folder].messages
    assert len(stored) == 1
    message = BytesParser(policy=policy.default).parsebytes(stored[0].raw)
    assert message["From"] == account.email
    assert [address for _name, address in getaddresses(message.get_all("To", []))] == [
        "primary@example.com",
        "second@example.com",
    ]
    assert [address for _name, address in getaddresses(message.get_all("Cc", []))] == [
        "copy@example.com"
    ]
    assert message["Subject"] == "GS-0048 draft handoff"
    assert message["Message-ID"] == entry.message_id
    assert message["X-GSSG-Handoff"] == str(entry.id)
    assert message["In-Reply-To"] == "<prior@example.com>"
    assert message["References"] == "<first@example.com> <prior@example.com>"

    plain_parts = [
        part.get_content()
        for part in message.walk()
        if part.get_content_type() == "text/plain"
        and part.get_content_disposition() != "attachment"
    ]
    assert len(plain_parts) == 1
    assert "Hello Outlook" in plain_parts[0]
    assert "Kind regards," in plain_parts[0]
    assert "GSSG" in plain_parts[0]
    html_parts = [
        part.get_content() for part in message.walk() if part.get_content_type() == "text/html"
    ]
    assert len(html_parts) == 1
    assert "Hello <strong>Outlook</strong>" in html_parts[0]
    assert signature in html_parts[0]
    assert "<!-- gssg-signature -->" in html_parts[0]
    assert "onclick" not in html_parts[0]
    assert "<script" not in html_parts[0]
    attachment = next(
        part for part in message.iter_attachments() if part.get_filename() == "record.pdf"
    )
    assert attachment.get_content_type() == "application/pdf"
    assert attachment.get_payload(decode=True) == b"%PDF-1.4 attachment"
    assert server.connections[0].logged_out is True


def test_mailto_outgoing_sanitizes_and_persists_without_email_account(
    db_session: Session,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    user = _user(db_session, email="mailto-service@test.ae")

    entry = email_service.draft_outgoing(
        db_session,
        owner_user_id=user.id,
        to=["first@example.com", "second@example.com"],
        cc=["copy@example.com"],
        subject="Mailto handoff",
        html='<p onclick="steal()">Approved <strong>body</strong></p><script>steal()</script>',
        mode="mailto",
        related_book_id=None,
        related_employee_id=None,
        in_reply_to=None,
        references=None,
        use_signature=True,
        attachments=[],
    )

    assert entry.owner_user_id == user.id
    assert entry.direction == "outgoing"
    assert entry.message_id is None
    assert entry.counterparty == "first@example.com"
    assert entry.to_recipients == [
        {"name": "", "address": "first@example.com"},
        {"name": "", "address": "second@example.com"},
    ]
    assert entry.cc_recipients == [{"name": "", "address": "copy@example.com"}]
    assert {"email", email_service.HANDOFF_TAG}.issubset(entry.tags)
    assert "Approved <strong>body</strong>" in (entry.notes_html or "")
    assert "onclick" not in (entry.notes_html or "")
    assert "<script" not in (entry.notes_html or "")
    assert db_session.execute(select(EmailAccount)).scalar_one_or_none() is None


def test_draft_outgoing_creates_missing_folder_and_retries_once(
    db_session: Session,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    user = _user(db_session, email="missing-folder@test.ae")
    account = _account(db_session, user, drafts_folder="Custom Drafts")
    server = FakeImapServer()

    entry = _draft(db_session, user=user, server=server)

    assert db_session.get(LedgerEntry, entry.id) is entry
    assert len(server.folders[account.drafts_folder].messages) == 1
    assert [operation.name for operation in server.connections[0].operations] == [
        "append",
        "create",
        "append",
        "logout",
    ]
    assert server.connections[0].logged_out is True


@pytest.mark.parametrize("failed_stage", ["create", "retry_append", "connect"])
def test_draft_outgoing_failure_rolls_back_row_file_and_logs_out_acquired_session(
    failed_stage: str,
    db_session: Session,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    user = _user(db_session, email=f"{failed_stage}@test.ae")
    account = _account(db_session, user, drafts_folder="Unavailable Drafts")
    server = FakeImapServer()
    if failed_stage == "create":
        server.queue_response("create", ("NO", [b"create refused"]))
    elif failed_stage == "retry_append":
        server.queue_response("append", ("NO", [b"[TRYCREATE] missing folder"]))
        server.queue_response("append", ("NO", [b"retry refused"]))
    else:
        server.queue_connect_failure(RuntimeError("authentication rejected"))

    with pytest.raises(email_service.HandoffDeliveryError):
        _draft(db_session, user=user, server=server)

    db_session.expire_all()
    assert db_session.execute(select(LedgerEntry)).scalars().all() == []
    attachment_root = tmp_path / "ledger_attachments"
    assert not attachment_root.exists() or not any(
        path.is_file() for path in attachment_root.rglob("*")
    )
    assert server.connection_accounts == [account]
    if server.connections:
        assert server.connections[0].logged_out is True


def test_local_commit_failure_never_uploads_a_draft(
    db_session: Session,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    user = _user(db_session, email="commit-failure@test.ae")
    account = _account(db_session, user)
    server = FakeImapServer()
    server.add_folder(account.drafts_folder)

    def fail_commit(_session: Session) -> None:
        raise RuntimeError("synthetic commit failure")

    event.listen(db_session, "before_commit", fail_commit)
    try:
        with pytest.raises(email_service.HandoffDeliveryError) as exc_info:
            _draft(db_session, user=user, server=server, attachment=b"accepted externally")
    finally:
        event.remove(db_session, "before_commit", fail_commit)

    assert exc_info.value.code == email_service.HANDOFF_ERR_LOCAL_SAVE_FAILED
    assert exc_info.value.http_status == 500
    assert exc_info.value.uncertain is False
    assert "synthetic commit failure" not in exc_info.value.message

    db_session.expire_all()
    assert (
        db_session.execute(select(LedgerEntry).where(LedgerEntry.deleted_at.is_(None)))
        .scalars()
        .all()
        == []
    )
    assert server.connections == []
    assert not server.folders[account.drafts_folder].messages
    attachment_root = tmp_path / "ledger_attachments"
    assert not attachment_root.exists() or not any(
        path.is_file() for path in attachment_root.rglob("*")
    )


def test_draft_outgoing_releases_sqlite_writer_lock_during_imap(
    tmp_path: Path,
) -> None:
    db_file = tmp_path / "handoff_concurrency.db"
    engine = create_engine(
        f"sqlite:///{db_file}",
        future=True,
        connect_args={"check_same_thread": False},
    )
    attach_sqlite_pragmas(engine, wal=True)
    User.metadata.create_all(engine)
    session_factory = sessionmaker(
        bind=engine, autoflush=False, expire_on_commit=False, future=True
    )
    try:
        setup_db = session_factory()
        try:
            user = _user(setup_db, email="writer-free@test.ae")
            account = _account(setup_db, user)
            user_id = user.id
            drafts_folder = account.drafts_folder
        finally:
            setup_db.close()

        server = FakeImapServer()
        server.add_folder(drafts_folder)
        imap_started = threading.Event()
        release_imap = threading.Event()
        worker_result: list[LedgerEntry] = []
        worker_errors: list[BaseException] = []

        def slow_connector(fake_account: EmailAccount) -> FakeImapConnection:
            imap_started.set()
            if not release_imap.wait(timeout=10):
                raise TimeoutError("test did not release IMAP connector")
            return server.connector(fake_account)

        def run_draft() -> None:
            worker_db = session_factory()
            try:
                worker_result.append(
                    email_service.draft_outgoing(
                        worker_db,
                        owner_user_id=user_id,
                        to=["recipient@example.com"],
                        cc=[],
                        subject="Slow IMAP draft",
                        html="<p>Body</p>",
                        mode="draft",
                        related_book_id=None,
                        related_employee_id=None,
                        in_reply_to=None,
                        references=None,
                        use_signature=False,
                        attachments=[],
                        connector=slow_connector,
                    )
                )
            except BaseException as exc:  # pragma: no cover - asserted below
                worker_errors.append(exc)
            finally:
                worker_db.close()

        worker = threading.Thread(target=run_draft)
        worker.start()
        try:
            assert imap_started.wait(timeout=10), "draft_outgoing never reached IMAP"
            # The sender can see the pending intent; unrelated writes remain free.
            other_db = session_factory()
            try:
                rows, total = ledger_service.list_entries(other_db, owner_user_id=user_id)
                assert total == 1
                assert email_service.HANDOFF_TAG in rows[0].tags
                concurrent_row = _email_entry(
                    other_db,
                    owner_user_id=user_id,
                    subject="Concurrent writer during IMAP",
                )
                other_db.commit()
                concurrent_id = concurrent_row.id
            finally:
                other_db.close()
        finally:
            release_imap.set()
            worker.join(timeout=10)

        assert worker_errors == []
        assert len(worker_result) == 1
        draft_entry = worker_result[0]
        assert draft_entry.id != concurrent_id
        stored = server.folders[drafts_folder].messages
        assert len(stored) == 1
        parsed = BytesParser(policy=policy.default).parsebytes(stored[0].raw)
        assert parsed[email_service.HANDOFF_HEADER] == str(draft_entry.id)
        assert parsed["Message-ID"] == draft_entry.message_id
    finally:
        engine.dispose()


@pytest.mark.parametrize(
    ("response", "expected_code", "raw_fragment"),
    [
        (
            ("NO", [b"[OVERQUOTA] Mailbox quota exceeded for sender@gssg.ae"]),
            email_service.HANDOFF_ERR_QUOTA_EXCEEDED,
            "OVERQUOTA",
        ),
        (
            ("NO", [b"[TOOBIG] Message exceeds maximum size 26214400"]),
            email_service.HANDOFF_ERR_MESSAGE_TOO_LARGE,
            "26214400",
        ),
        (
            ("NO", [b"[APPENDLIMIT] Message too large"]),
            email_service.HANDOFF_ERR_MESSAGE_TOO_LARGE,
            "APPENDLIMIT",
        ),
        (
            ("NO", [b"[NOPERM] Permission denied on Drafts"]),
            email_service.HANDOFF_ERR_FOLDER_UNAVAILABLE,
            "NOPERM",
        ),
        (
            ("BAD", [b"invalid command syntax near APPEND"]),
            email_service.HANDOFF_ERR_REJECTED,
            "invalid command syntax",
        ),
        (
            ("NO", [b"temporary backend failure 0x42"]),
            email_service.HANDOFF_ERR_REJECTED,
            "0x42",
        ),
    ],
)
def test_draft_outgoing_does_not_create_on_non_missing_folder_refusals(
    response: tuple[str, list[bytes | None]],
    expected_code: str,
    raw_fragment: str,
    db_session: Session,
    tmp_path: Path,
) -> None:
    user = _user(db_session, email=f"refusal-{expected_code.lower()}@test.ae")
    account = _account(db_session, user)
    server = FakeImapServer()
    server.add_folder(account.drafts_folder)
    server.queue_response("append", response)

    with pytest.raises(email_service.HandoffDeliveryError) as exc_info:
        _draft(db_session, user=user, server=server)

    assert exc_info.value.code == expected_code
    assert exc_info.value.http_status == 502
    assert exc_info.value.uncertain is False
    assert raw_fragment not in exc_info.value.message
    assert [op.name for op in server.connections[0].operations] == ["append", "logout"]
    assert server.connections[0].logged_out is True
    db_session.expire_all()
    assert db_session.execute(select(LedgerEntry)).scalars().all() == []
    attachment_root = tmp_path / "ledger_attachments"
    assert not attachment_root.exists() or not any(
        path.is_file() for path in attachment_root.rglob("*")
    )


@pytest.mark.parametrize(
    "append_exc",
    [
        TimeoutError("read timed out waiting for APPEND tag"),
        ConnectionResetError("connection reset by imap.ionos.com"),
        email_service._IMAP_ABORT("socket error: EOF"),
    ],
)
def test_draft_outgoing_ambiguous_append_does_not_retry_and_reserves_id(
    append_exc: Exception,
    db_session: Session,
    tmp_path: Path,
) -> None:
    user = _user(db_session, email=f"ambiguous-{type(append_exc).__name__.lower()}@test.ae")
    account = _account(db_session, user)
    server = FakeImapServer()
    server.add_folder(account.drafts_folder)
    server.queue_response("append", append_exc)

    with pytest.raises(email_service.HandoffDeliveryError) as exc_info:
        _draft(db_session, user=user, server=server)

    assert exc_info.value.code == email_service.HANDOFF_ERR_UNCERTAIN
    assert exc_info.value.http_status == 502
    assert exc_info.value.uncertain is True
    assert str(append_exc) not in exc_info.value.message
    assert [op.name for op in server.connections[0].operations] == ["append", "logout"]
    assert server.connections[0].logged_out is True

    db_session.expire_all()
    reserved_rows = db_session.execute(select(LedgerEntry)).scalars().all()
    assert len(reserved_rows) == 1
    assert reserved_rows[0].deleted_at is None
    assert email_service.HANDOFF_TAG in reserved_rows[0].tags
    assert reserved_rows[0].attachment_paths
    # The live pending row retains links for a later Sent-folder reconciliation.
    next_entry = _draft(db_session, user=user, server=server)
    assert next_entry.id > reserved_rows[0].id


def test_draft_outgoing_formats_quoted_and_non_ascii_drafts_folders(
    db_session: Session,
) -> None:
    assert email_service._format_imap_mailbox("Drafts") == "Drafts"
    assert email_service._format_imap_mailbox("Outlook Drafts") == '"Outlook Drafts"'
    assert email_service._format_imap_mailbox('"Outlook Drafts"') == '"Outlook Drafts"'
    assert email_service._format_imap_mailbox('Team "Drafts"') == '"Team \\"Drafts\\""'
    assert email_service._format_imap_mailbox("Entwürfe") == "Entw&APw-rfe"
    assert email_service._format_imap_mailbox("Entw&APw-rfe") == "Entw&APw-rfe"
    assert email_service._format_imap_mailbox("Entwürfe", utf8_enabled=True) == '"Entwürfe"'
    arabic_encoded = email_service._format_imap_mailbox("المسودات")
    assert arabic_encoded.isascii()

    user = _user(db_session, email="folder-format@test.ae")
    account = _account(db_session, user, drafts_folder="Entwürfe")
    server = FakeImapServer()
    server.add_folder("Entw&APw-rfe")

    entry = _draft(db_session, user=user, server=server)
    assert entry.id is not None
    append_op = next(op for op in server.operations if op.name == "append")
    assert append_op.args[0] == "Entw&APw-rfe"

    # Control characters or blank folder names are rejected before touching IMAP.
    for invalid_folder in ("", "   ", "Drafts\r\nLOGOUT"):
        account.drafts_folder = invalid_folder
        db_session.commit()
        blocked_server = FakeImapServer()
        with pytest.raises(email_service.HandoffDeliveryError) as exc_info:
            _draft(db_session, user=user, server=blocked_server)
        assert exc_info.value.code == email_service.HANDOFF_ERR_FOLDER_UNAVAILABLE
        assert blocked_server.connections == []


@pytest.mark.parametrize(
    ("connect_exc", "expected_code"),
    [
        (
            ValueError("encrypted blob is invalid or wrong key"),
            email_service.HANDOFF_ERR_AUTH_FAILED,
        ),
        (
            email_service._IMAP_ERROR("b'[AUTHENTICATIONFAILED] secret failure'"),
            email_service.HANDOFF_ERR_AUTH_FAILED,
        ),
        (TimeoutError("connect timed out"), email_service.HANDOFF_ERR_CONNECT_FAILED),
        (
            email_service._TransientImapOpenError("IMAP greeting interrupted"),
            email_service.HANDOFF_ERR_CONNECT_FAILED,
        ),
    ],
)
def test_draft_outgoing_connect_errors_are_typed_safe_and_cleaned_up(
    connect_exc: Exception,
    expected_code: str,
    db_session: Session,
) -> None:
    user = _user(db_session, email=f"connect-{type(connect_exc).__name__.lower()}@test.ae")
    account = _account(db_session, user)
    server = FakeImapServer()
    server.queue_connect_failure(connect_exc)

    with pytest.raises(email_service.HandoffDeliveryError) as exc_info:
        _draft(db_session, user=user, server=server)

    assert exc_info.value.code == expected_code
    assert exc_info.value.http_status == 502
    assert exc_info.value.uncertain is False
    assert str(connect_exc) not in exc_info.value.message
    assert server.connection_accounts == [account]
    db_session.expire_all()
    assert db_session.execute(select(LedgerEntry)).scalars().all() == []


def test_unacked_draft_blocks_fallback_during_imap_and_allows_fallback_after_ack(
    db_session: Session,
    tmp_path: Path,
) -> None:
    user = _user(db_session, email="unacked-guard@test.ae")
    account = _account(db_session, user)
    server = FakeImapServer()
    server.add_folder(account.drafts_folder)

    def sync_older_sent_then_reject(fake_account: EmailAccount) -> FakeImapConnection:
        older_sent = _email_entry(
            db_session,
            owner_user_id=user.id,
            subject="Draft delivery",
            to="recipient@example.com",
            message_id="<older-sent@gssg.ae>",
        )
        db_session.commit()
        older_msg = EmailMessage()
        older_msg["Message-ID"] = "<older-sent@gssg.ae>"
        email_service.reconcile_sent_entry(
            db_session,
            entry=older_sent,
            msg=older_msg,
            account=fake_account,
        )
        server.queue_response("append", ("NO", [b"[OVERQUOTA] Mailbox full"]))
        return server.connector(fake_account)

    with pytest.raises(email_service.HandoffDeliveryError) as exc_info:
        email_service.draft_outgoing(
            db_session,
            owner_user_id=user.id,
            to=["recipient@example.com"],
            cc=[],
            subject="Draft delivery",
            html="<p>Body</p>",
            mode="draft",
            related_book_id=None,
            related_employee_id=None,
            in_reply_to=None,
            references=None,
            use_signature=False,
            attachments=[("record.pdf", "application/pdf", b"%PDF-1.4")],
            connector=sync_older_sent_then_reject,
        )

    assert exc_info.value.code == email_service.HANDOFF_ERR_QUOTA_EXCEEDED
    db_session.expire_all()
    remaining = db_session.execute(select(LedgerEntry)).scalars().all()
    # The older Sent mail was kept; the rejected in-flight draft was never consumed
    # by fallback and was cleanly deleted.
    assert [row.message_id for row in remaining] == ["<older-sent@gssg.ae>"]
    assert remaining[0].deleted_at is None

    # After a positively acknowledged APPEND, concurrent tag edits survive,
    # HANDOFF_UNACKED_TAG is removed, and normal subject+recipient fallback works.
    def star_during_imap(fake_account: EmailAccount) -> FakeImapConnection:
        live = (
            db_session.execute(
                select(LedgerEntry).where(
                    LedgerEntry.owner_user_id == user.id,
                    LedgerEntry.deleted_at.is_(None),
                    LedgerEntry.message_id != "<older-sent@gssg.ae>",
                )
            )
            .scalars()
            .one()
        )
        assert email_service.HANDOFF_UNACKED_TAG in live.tags
        live.tags = [*live.tags, "starred"]
        db_session.commit()
        return server.connector(fake_account)

    acked = email_service.draft_outgoing(
        db_session,
        owner_user_id=user.id,
        to=["recipient@example.com"],
        cc=[],
        subject="Confirmed draft",
        html="<p>Body</p>",
        mode="draft",
        related_book_id=None,
        related_employee_id=None,
        in_reply_to=None,
        references=None,
        use_signature=False,
        attachments=[],
        connector=star_during_imap,
    )
    assert email_service.HANDOFF_UNACKED_TAG not in acked.tags
    assert "starred" in acked.tags

    sent_fallback = _email_entry(
        db_session,
        owner_user_id=user.id,
        subject="Confirmed draft",
        to="recipient@example.com",
        message_id="<rewritten-after-ack@gssg.ae>",
    )
    db_session.commit()
    fallback_msg = EmailMessage()
    fallback_msg["Message-ID"] = "<rewritten-after-ack@gssg.ae>"
    email_service.reconcile_sent_entry(
        db_session,
        entry=sent_fallback,
        msg=fallback_msg,
        account=account,
    )
    db_session.expire_all()
    assert _required_entry(db_session, acked.id).deleted_at is not None


def test_ack_bookkeeping_does_not_undelete_reconciled_row_or_raise_on_failure(
    db_session: Session,
    tmp_path: Path,
) -> None:
    user = _user(db_session, email="ack-safety@test.ae")
    account = _account(db_session, user)
    server = FakeImapServer()
    server.add_folder(account.drafts_folder)

    # 1. Exact X-GSSG-Handoff reconciliation during IMAP must stay reconciled after ACK.
    reconciled_ids: list[int] = []

    def reconcile_exact_during_imap(fake_account: EmailAccount) -> FakeImapConnection:
        pending = (
            db_session.execute(
                select(LedgerEntry).where(
                    LedgerEntry.owner_user_id == user.id,
                    LedgerEntry.deleted_at.is_(None),
                )
            )
            .scalars()
            .one()
        )
        reconciled_ids.append(pending.id)
        sent = _email_entry(
            db_session,
            owner_user_id=user.id,
            subject="Reconciled during IMAP",
            to="recipient@example.com",
            message_id="<sent-fast@gssg.ae>",
        )
        db_session.commit()
        sent_msg = EmailMessage()
        sent_msg[email_service.HANDOFF_HEADER] = str(pending.id)
        sent_msg["Message-ID"] = "<sent-fast@gssg.ae>"
        email_service.reconcile_sent_entry(
            db_session,
            entry=sent,
            msg=sent_msg,
            account=fake_account,
        )
        return server.connector(fake_account)

    entry = email_service.draft_outgoing(
        db_session,
        owner_user_id=user.id,
        to=["recipient@example.com"],
        cc=[],
        subject="Reconciled during IMAP",
        html="<p>Body</p>",
        mode="draft",
        related_book_id=None,
        related_employee_id=None,
        in_reply_to=None,
        references=None,
        use_signature=False,
        attachments=[],
        connector=reconcile_exact_during_imap,
    )
    db_session.expire_all()
    assert _required_entry(db_session, entry.id).deleted_at is not None

    # 2. If post-ACK bookkeeping fails, do not fail the request or instruct a retry:
    # the draft, local row, attachments, and exact reconciliation are all intact.
    commits = 0

    def fail_ack_commit(_session: Session) -> None:
        nonlocal commits
        commits += 1
        if commits == 2:
            raise RuntimeError("post-ack commit busy")

    event.listen(db_session, "before_commit", fail_ack_commit)
    try:
        kept = _draft(db_session, user=user, server=server, attachment=b"%PDF-1.4 ack-fail")
    finally:
        event.remove(db_session, "before_commit", fail_ack_commit)

    db_session.expire_all()
    stored_row = _required_entry(db_session, kept.id)
    assert stored_row.deleted_at is None
    assert stored_row.attachment_paths
    assert (tmp_path / stored_row.attachment_paths[0]).read_bytes() == b"%PDF-1.4 ack-fail"
    assert email_service.HANDOFF_UNACKED_TAG in stored_row.tags

    # Exact Message-ID reconciliation still works on the unacked row, while fallback does not.
    fallback_sent = _email_entry(
        db_session,
        owner_user_id=user.id,
        subject=stored_row.subject,
        to="recipient@example.com",
        message_id="<unrelated-fallback@gssg.ae>",
    )
    db_session.commit()
    unrelated_msg = EmailMessage()
    unrelated_msg["Message-ID"] = "<unrelated-fallback@gssg.ae>"
    email_service.reconcile_sent_entry(
        db_session,
        entry=fallback_sent,
        msg=unrelated_msg,
        account=account,
    )
    db_session.expire_all()
    assert _required_entry(db_session, kept.id).deleted_at is None

    exact_sent = _email_entry(
        db_session,
        owner_user_id=user.id,
        subject="Edited subject in Outlook",
        to="recipient@example.com",
        message_id=stored_row.message_id,
    )
    db_session.commit()
    exact_msg = EmailMessage()
    assert stored_row.message_id is not None
    exact_msg["Message-ID"] = stored_row.message_id
    email_service.reconcile_sent_entry(
        db_session,
        entry=exact_sent,
        msg=exact_msg,
        account=account,
    )
    db_session.expire_all()
    assert _required_entry(db_session, kept.id).deleted_at is not None


def test_definitive_rejection_cleanup_failure_preserves_files_and_surfaces_rejection(
    db_session: Session,
    tmp_path: Path,
) -> None:
    user = _user(db_session, email="cleanup-fail@test.ae")
    account = _account(db_session, user)
    server = FakeImapServer()
    server.add_folder(account.drafts_folder)
    server.queue_response("append", ("NO", [b"[OVERQUOTA] Mailbox full"]))

    commits = 0

    def fail_cleanup_commit(_session: Session) -> None:
        nonlocal commits
        commits += 1
        # Commit 1 saves the pending row; Commit 2 tries to delete it on rejection.
        if commits == 2:
            raise RuntimeError("cleanup commit failed")

    event.listen(db_session, "before_commit", fail_cleanup_commit)
    try:
        with pytest.raises(email_service.HandoffDeliveryError) as exc_info:
            _draft(db_session, user=user, server=server, attachment=b"%PDF-1.4 keep-file")
    finally:
        event.remove(db_session, "before_commit", fail_cleanup_commit)

    # Cleanup failure must not mask the actionable quota rejection.
    assert exc_info.value.code == email_service.HANDOFF_ERR_QUOTA_EXCEEDED
    db_session.expire_all()
    rows = db_session.execute(select(LedgerEntry)).scalars().all()
    assert len(rows) == 1
    assert rows[0].attachment_paths
    assert (tmp_path / rows[0].attachment_paths[0]).read_bytes() == b"%PDF-1.4 keep-file"


def test_create_alreadyexists_after_trycreate_retries_once_and_nonterminal_append_is_uncertain(
    db_session: Session,
) -> None:
    user = _user(db_session, email="create-race@test.ae")
    account = _account(db_session, user, drafts_folder="Raced Drafts")

    # 1. TRYCREATE -> CREATE NO [ALREADYEXISTS] -> single APPEND retry succeeds.
    raced_server = FakeImapServer()
    raced_server.queue_response("append", ("NO", [b"[TRYCREATE] Folder missing"]))
    raced_server.queue_response("create", ("NO", [b"[ALREADYEXISTS] Already created"]))
    raced_server.queue_response("append", ("OK", [b"APPEND completed"]))

    entry = _draft(db_session, user=user, server=raced_server)
    assert entry.id is not None
    assert [op.name for op in raced_server.connections[0].operations] == [
        "append",
        "create",
        "append",
        "logout",
    ]
    assert len(raced_server.folders[account.drafts_folder].messages) == 1

    # 2. [NONEXISTENT] (not explicit TRYCREATE) + [ALREADYEXISTS] must NOT retry APPEND.
    nonexistent_server = FakeImapServer()
    nonexistent_server.queue_response("append", ("NO", [b"[NONEXISTENT] Folder missing"]))
    nonexistent_server.queue_response("create", ("NO", [b"[ALREADYEXISTS] Already created"]))
    with pytest.raises(email_service.HandoffDeliveryError) as exc_info:
        _draft(db_session, user=user, server=nonexistent_server)
    assert exc_info.value.code == email_service.HANDOFF_ERR_FOLDER_UNAVAILABLE
    assert [op.name for op in nonexistent_server.connections[0].operations] == [
        "append",
        "create",
        "logout",
    ]

    # 3. BYE / nonterminal APPEND response is uncertain and never retried.
    for status_token in ("BYE", "PREAUTH"):
        bye_server = FakeImapServer()
        bye_server.add_folder(account.drafts_folder)
        bye_server.queue_response("append", (status_token, [b"Server closing"]))
        with pytest.raises(email_service.HandoffDeliveryError) as bye_exc:
            _draft(db_session, user=user, server=bye_server)
        assert bye_exc.value.code == email_service.HANDOFF_ERR_UNCERTAIN
        assert bye_exc.value.uncertain is True
        assert [op.name for op in bye_server.connections[0].operations] == [
            "append",
            "logout",
        ]


def test_global_appendlimit_preflight_checks_crlf_wire_size_without_uploading(
    db_session: Session,
    tmp_path: Path,
) -> None:
    user = _user(db_session, email="appendlimit@test.ae")
    account = _account(db_session, user)

    # Probe exact LF raw size vs CRLF wire size of the deterministic draft payload.
    probe_server = FakeImapServer()
    probe_server.add_folder(account.drafts_folder)
    _draft(db_session, user=user, server=probe_server, attachment=b"line1\nline2\nline3\n")
    probe_raw = probe_server.folders[account.drafts_folder].messages[0].raw
    wire_size = email_service._imap_wire_size(probe_raw)
    assert wire_size > len(probe_raw)

    # Limit between raw LF length and CRLF wire length must reject before APPEND.
    strict_limit = len(probe_raw)
    reject_server = FakeImapServer(capabilities=("IMAP4REV1", f"APPENDLIMIT={strict_limit}"))
    reject_server.add_folder(account.drafts_folder)
    with pytest.raises(email_service.HandoffDeliveryError) as exc_info:
        _draft(db_session, user=user, server=reject_server, attachment=b"line1\nline2\nline3\n")
    assert exc_info.value.code == email_service.HANDOFF_ERR_MESSAGE_TOO_LARGE
    assert exc_info.value.uncertain is False
    assert [op.name for op in reject_server.connections[0].operations] == ["logout"]
    assert not reject_server.folders[account.drafts_folder].messages

    # Absent, per-mailbox-only (bare APPENDLIMIT), and malformed tokens must not reject.
    for caps in (
        (),
        ("IMAP4REV1", "APPENDLIMIT"),
        ("IMAP4REV1", "APPENDLIMIT="),
        ("IMAP4REV1", "APPENDLIMIT=-1"),
        ("IMAP4REV1", "APPENDLIMIT=notanumber"),
        ("IMAP4REV1", f"APPENDLIMIT={wire_size + 64}"),
    ):
        ok_server = FakeImapServer(capabilities=caps)
        ok_server.add_folder(account.drafts_folder)
        entry = _draft(db_session, user=user, server=ok_server, attachment=b"line1\nline2\nline3\n")
        assert entry.id is not None
        assert [op.name for op in ok_server.connections[0].operations] == ["append", "logout"]


def test_sync_now_imports_stateful_mailbox_reconciles_once_and_repeats_idempotently(
    db_session: Session,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    user = _user(db_session, email="sync-owner@test.ae")
    account = _account(db_session, user)
    server = FakeImapServer()
    server.add_folder("INBOX")
    server.add_folder("Sent")
    server.add_folder(account.drafts_folder)
    employee = Employee(id="G9001", name_en="Mailbox Employee")
    db_session.add(employee)
    book = _book(db_session, employee_id=employee.id)
    correspondence_service.seed_defaults(db_session)
    pending = _draft(
        db_session,
        user=user,
        server=server,
        attachment=b"pending file",
        related_book_id=book.id,
        related_employee_id=employee.id,
    )
    unmatched = email_service.draft_outgoing(
        db_session,
        owner_user_id=user.id,
        to=["unmatched@example.com"],
        cc=[],
        subject="Unmatched pending",
        html="<p>Keep pending</p>",
        mode="mailto",
        related_book_id=None,
        related_employee_id=None,
        in_reply_to=None,
        references=None,
        use_signature=False,
        attachments=[],
    )
    now = datetime.now(UTC)
    server.add_message(
        "INBOX",
        _message(
            sender="outsider@example.com",
            to=account.email,
            subject="Incoming record",
            message_id="<incoming-1@example.com>",
            unsafe_html=True,
            with_attachments=True,
        ),
        internal_date=now,
        uid=7,
    )
    server.add_message(
        "Sent",
        _message(
            sender=account.email,
            to="recipient@example.com",
            subject=pending.subject,
            message_id="<sent-1@gssg.ae>",
            handoff_id=pending.id,
        ),
        internal_date=now,
        uid=31,
    )

    first = email_service.sync_now(
        db_session,
        user.id,
        connector=server.connector,
    )

    assert first.imported == 2
    assert first.skipped_duplicate == 0
    assert first.errors == []
    assert account.last_synced_at is not None
    assert account.last_synced_at.replace(tzinfo=UTC) == first.last_synced_at
    rows = (
        db_session.execute(select(LedgerEntry).where(LedgerEntry.channel == "email"))
        .scalars()
        .all()
    )
    incoming = next(row for row in rows if row.message_id == "<incoming-1@example.com>")
    sent = next(row for row in rows if row.message_id == "<sent-1@gssg.ae>")
    assert incoming.owner_user_id == user.id
    assert incoming.direction == "incoming"
    assert incoming.counterparty == "outsider@example.com"
    assert incoming.to_recipients == [{"name": "", "address": account.email}]
    assert "Mailbox <strong>body</strong>" in (incoming.notes_html or "")
    assert "onclick" not in (incoming.notes_html or "")
    assert "<script" not in (incoming.notes_html or "")
    assert len(incoming.attachment_paths) == 2
    assert incoming.inline_images == {"logo-1": incoming.attachment_paths[0]}
    assert {
        (tmp_path / relative_path).read_bytes() for relative_path in incoming.attachment_paths
    } == {b"inline-image", b"%PDF-1.4 incoming"}
    assert sent.direction == "outgoing"
    assert sent.owner_user_id == user.id
    assert sent.related_book_id == book.id
    assert sent.related_employee_id == employee.id
    assert pending.deleted_at is not None
    assert unmatched.deleted_at is None
    scan_rows = db_session.execute(select(ScanInbox)).scalars().all()
    assert len(scan_rows) == 1
    assert scan_rows[0].filename == "incoming.pdf"
    assert scan_rows[0].file_path in incoming.attachment_paths
    assert (tmp_path / scan_rows[0].file_path).read_bytes() == b"%PDF-1.4 incoming"
    scan_snapshot = [(row.id, row.file_path) for row in scan_rows]
    first_file_snapshot = list(incoming.attachment_paths)
    assert _body_fetches(server.connections[-1]) == ["7", "31"]
    first_row_count = len(rows)
    assert (
        len(
            db_session.execute(select(LedgerEntry).where(LedgerEntry.source_kind == "sent_email"))
            .scalars()
            .all()
        )
        == 1
    )

    second = email_service.sync_now(
        db_session,
        user.id,
        connector=server.connector,
    )

    assert second.imported == 0
    assert second.skipped_duplicate == 2
    assert second.errors == []
    db_session.expire_all()
    rows_after_repeat = (
        db_session.execute(select(LedgerEntry).where(LedgerEntry.channel == "email"))
        .scalars()
        .all()
    )
    assert len(rows_after_repeat) == first_row_count
    repeated_incoming = next(
        row for row in rows_after_repeat if row.message_id == "<incoming-1@example.com>"
    )
    assert repeated_incoming.attachment_paths == first_file_snapshot
    assert [
        (row.id, row.file_path) for row in db_session.execute(select(ScanInbox)).scalars().all()
    ] == scan_snapshot
    assert _required_entry(db_session, pending.id).deleted_at == pending.deleted_at
    assert _required_entry(db_session, unmatched.id).deleted_at is None
    assert (
        len(
            db_session.execute(select(LedgerEntry).where(LedgerEntry.source_kind == "sent_email"))
            .scalars()
            .all()
        )
        == 1
    )


@pytest.mark.parametrize(
    "response",
    [
        RuntimeError("LIST transport failed"),
        ("NO", [b"LIST refused"]),
        ("OK", [None]),
        ("OK", []),
        ("OK", [b'() "/" "INBOX"', b"malformed mailbox list item"]),
    ],
    ids=["transport", "refused", "missing", "empty", "partly malformed"],
)
def test_sync_failed_discovery_imports_root_and_recovers_its_subfolder(
    response: ImapResponse | Exception,
    db_session: Session,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user = _user(db_session, email="list-recovery@test.ae")
    account = _account(db_session, user)
    now = datetime.now(UTC)
    prior = (now - timedelta(days=3)).replace(tzinfo=None)
    account.last_synced_at = prior
    db_session.commit()
    server = FakeImapServer()
    server.add_folder("Sent")
    subjects = select(LedgerEntry.subject)
    for folder in ("INBOX", "INBOX/Archive", "Sent/Archive"):
        server.add_message(
            folder,
            _message(
                sender="vendor@example.com",
                to=account.email,
                subject=folder,
                message_id=f"<{folder}@example.com>",
            ),
            internal_date=now - timedelta(days=2),
        )
    server.queue_response("list", response)

    first = email_service.sync_now(db_session, user.id, connector=server.connector)

    assert first.imported == 2
    assert set(db_session.scalars(subjects)) == {"INBOX", "Sent/Archive"}
    assert len(first.errors) == 1
    assert first.errors[0].startswith("list inbox tree:")
    assert account.last_sync_error == first.errors[0]
    assert account.last_synced_at == prior
    assert server.connections[0].logged_out is True

    def literal_list_connector(fake_account: EmailAccount) -> FakeImapConnection:
        connection = server.connector(fake_account)
        list_folders = connection.list

        def list_with_literal() -> object:
            status, data = list_folders()
            return status, [
                *(item for item in data if item != b'() "/" "INBOX/Archive"'),
                (b'() "/" {13}', b"INBOX/Archive"),
                b"",
            ]

        monkeypatch.setattr(connection, "list", list_with_literal)
        return connection

    retry = email_service.sync_now(db_session, user.id, connector=literal_list_connector)

    assert (retry.imported, retry.errors) == (1, [])
    assert set(db_session.scalars(subjects)) == {"INBOX", "INBOX/Archive", "Sent/Archive"}
    assert account.last_synced_at is not None
    assert account.last_synced_at > prior
    assert account.last_sync_error is None


@pytest.mark.parametrize("operation", ["select", "search", "fetch"])
def test_sync_status_no_is_reported_and_retains_watermark(
    operation: Literal["select", "search", "fetch"],
    db_session: Session,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    user = _user(db_session, email=f"{operation}-no@test.ae")
    account = _account(db_session, user)
    prior = datetime(2026, 8, 2, 10, 0)
    account.last_synced_at = prior
    db_session.commit()
    server = FakeImapServer()
    server.add_folder("INBOX")
    server.add_folder("Sent")
    server.add_message(
        "INBOX",
        _message(
            sender="sender@example.com",
            to=account.email,
            subject="Silently unavailable",
            message_id=f"<{operation}-no@example.com>",
        ),
        internal_date=datetime.now(UTC),
    )
    if operation == "fetch":
        server.queue_fetch_response(("NO", [b"fetch refused"]))
    else:
        server.queue_response(operation, ("NO", [f"{operation} refused".encode()]))

    result = email_service.sync_now(
        db_session,
        user.id,
        connector=server.connector,
    )

    refused = f"INBOX: {operation.upper()} NO: {operation} refused"
    assert result.imported == 0
    assert result.errors == [refused]
    assert account.last_synced_at == prior
    assert account.last_sync_error == refused
    assert server.connections[0].logged_out is True

    retry = email_service.sync_now(
        db_session,
        user.id,
        connector=server.connector,
    )

    assert retry.imported == 1
    assert retry.errors == []
    assert account.last_synced_at is not None
    assert account.last_synced_at > prior


def test_sync_fetch_exception_is_reported_and_retains_watermark(
    db_session: Session,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    user = _user(db_session, email="fetch-error@test.ae")
    account = _account(db_session, user)
    prior = datetime(2026, 8, 2, 10, 0)
    account.last_synced_at = prior
    db_session.commit()
    server = FakeImapServer()
    server.add_folder("INBOX")
    server.add_folder("Sent")
    server.add_message(
        "INBOX",
        _message(
            sender="sender@example.com",
            to=account.email,
            subject="Fetch transport exception",
            message_id="<fetch-error@example.com>",
        ),
        internal_date=datetime.now(UTC),
    )
    server.queue_fetch_response(RuntimeError("FETCH transport failed"))

    result = email_service.sync_now(
        db_session,
        user.id,
        connector=server.connector,
    )

    assert result.imported == 0
    assert result.errors == ["INBOX: FETCH transport failed"]
    assert account.last_synced_at == prior
    assert account.last_sync_error == "INBOX: FETCH transport failed"
    assert server.connections[0].logged_out is True


def test_sync_attachment_processing_failure_rolls_back_row_and_retains_watermark(
    db_session: Session,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    blocked_data_path = tmp_path / "not-a-directory"
    blocked_data_path.write_text("blocks attachment directory creation")
    monkeypatch.setenv("GSSG_DATA_DIR", str(blocked_data_path))
    get_settings.cache_clear()
    crypto._load_or_create_key.cache_clear()
    user = _user(db_session, email="processing-error@test.ae")
    account = _account(db_session, user)
    prior = datetime(2026, 8, 2, 10, 0)
    account.last_synced_at = prior
    db_session.commit()
    server = FakeImapServer()
    server.add_folder("INBOX")
    server.add_folder("Sent")
    server.add_message(
        "INBOX",
        _message(
            sender="sender@example.com",
            to=account.email,
            subject="Attachment processing failure",
            message_id="<processing-error@example.com>",
            with_attachments=True,
        ),
        internal_date=datetime.now(UTC),
    )

    result = email_service.sync_now(
        db_session,
        user.id,
        connector=server.connector,
    )

    assert result.imported == 0
    assert len(result.errors) == 1
    assert result.errors[0].startswith("parse <processing-error@example.com>:")
    assert account.last_synced_at == prior
    assert account.last_sync_error == result.errors[0]
    assert db_session.execute(select(LedgerEntry)).scalars().all() == []
    assert db_session.execute(select(ScanInbox)).scalars().all() == []
    assert server.connections[0].logged_out is True


def test_sync_stale_tag_database_failure_is_reported_and_retains_watermark(
    db_session: Session,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    user = _user(db_session, email="stale-sync-error@test.ae")
    account = _account(db_session, user)
    prior = datetime(2026, 8, 2, 10, 0)
    account.last_synced_at = prior
    stale = _email_entry(
        db_session,
        owner_user_id=user.id,
        subject="Stale row whose flag query fails",
        tags=["email", email_service.HANDOFF_TAG],
        created_at=datetime.now(UTC).replace(tzinfo=None) - timedelta(hours=72),
    )
    db_session.commit()
    server = FakeImapServer()
    server.add_folder("INBOX")
    server.add_folder("Sent")
    engine = db_session.get_bind()

    def fail_stale_query(
        _connection: object,
        _cursor: object,
        statement: str,
        _parameters: object,
        _context: object,
        _executemany: object,
    ) -> None:
        if "ledger_entries.created_at <" in statement and "json_each" in statement:
            raise RuntimeError("stale query unavailable")

    event.listen(engine, "before_cursor_execute", fail_stale_query)
    try:
        result = email_service.sync_now(
            db_session,
            user.id,
            connector=server.connector,
        )
    finally:
        event.remove(engine, "before_cursor_execute", fail_stale_query)

    assert result.errors == ["stale Outlook handoffs: stale query unavailable"]
    assert account.last_synced_at == prior
    assert account.last_sync_error == "stale Outlook handoffs: stale query unavailable"
    assert email_service.STALE_TAG not in _required_entry(db_session, stale.id).tags
    assert db_session.execute(select(LedgerFlag)).scalars().all() == []
    assert server.connections[0].logged_out is True


def test_reconciliation_commit_failure_is_not_retried_after_sent_import_dedup(
    db_session: Session,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    user = _user(db_session, email="reconcile-commit-error@test.ae")
    account = _account(db_session, user)
    prior = datetime(2026, 8, 2, 10, 0)
    account.last_synced_at = prior
    db_session.commit()
    server = FakeImapServer()
    server.add_folder("INBOX")
    server.add_folder("Sent")
    server.add_folder(account.drafts_folder)
    pending = _draft(db_session, user=user, server=server)
    sent_message_id = "<reconcile-commit-error@gssg.ae>"
    server.add_message(
        "Sent",
        _message(
            sender=account.email,
            to="recipient@example.com",
            subject=pending.subject,
            message_id=sent_message_id,
            handoff_id=pending.id,
        ),
        internal_date=datetime.now(UTC),
    )
    commits = 0

    def fail_reconciliation_commit(_session: Session) -> None:
        nonlocal commits
        commits += 1
        if commits == 2:
            raise RuntimeError("reconciliation commit unavailable")

    event.listen(db_session, "before_commit", fail_reconciliation_commit)
    try:
        first = email_service.sync_now(
            db_session,
            user.id,
            connector=server.connector,
        )
    finally:
        event.remove(db_session, "before_commit", fail_reconciliation_commit)

    assert first.imported == 1
    assert first.skipped_duplicate == 0
    assert len(first.errors) == 1
    assert first.errors[0].startswith(f"parse {sent_message_id}: reconciliation commit unavailable")
    assert account.last_synced_at == prior
    assert _required_entry(db_session, pending.id).deleted_at is None
    sent_rows = (
        db_session.execute(select(LedgerEntry).where(LedgerEntry.message_id == sent_message_id))
        .scalars()
        .all()
    )
    assert len(sent_rows) == 1
    assert sent_rows[0].deleted_at is None

    second = email_service.sync_now(
        db_session,
        user.id,
        connector=server.connector,
    )

    assert second.imported == 0
    assert second.skipped_duplicate == 1
    assert second.errors == []
    assert _required_entry(db_session, pending.id).deleted_at is None
    assert (
        len(
            db_session.execute(select(LedgerEntry).where(LedgerEntry.message_id == sent_message_id))
            .scalars()
            .all()
        )
        == 1
    )


@pytest.mark.parametrize(
    ("fails_at_login", "failure"),
    [
        (True, email_service._IMAP_ERROR("synthetic-auth-refusal@example.test")),
        (True, email_service._IMAP_ABORT("socket error: EOF")),
        (False, email_service._IMAP_ABORT("synthetic-malformed-greeting@example.test")),
        (False, ssl.SSLCertVerificationError("synthetic-certificate-detail@example.test")),
        (False, ssl.SSLError("synthetic-tls-protocol-detail@example.test")),
        (False, TimeoutError("synthetic-timeout")),
        (False, ConnectionRefusedError("synthetic-refused")),
        (False, email_service._IMAP_ABORT("command: CAPABILITY => socket error: EOF")),
    ],
    ids=[
        "credentials",
        "eof-at-login",
        "protocol",
        "certificate",
        "tls-protocol",
        "timeout",
        "refused",
        "capability",
    ],
)
def test_scheduled_sync_does_not_retry_nontransient_or_ambiguous_connect_failures(
    fails_at_login: bool,
    failure: Exception,
    db_session: Session,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    account = _account(db_session, _user(db_session, email="nonretryable@test.ae"))
    opens = 0
    logged_out = False

    class LoginFailure:
        def login(self, _username: str, _password: str) -> None:
            raise failure

        def logout(self) -> None:
            nonlocal logged_out
            logged_out = True

    def open_imap(*_args: object, **_kwargs: object) -> LoginFailure:
        nonlocal opens
        opens += 1
        if not fails_at_login:
            raise failure
        return LoginFailure()

    monkeypatch.setattr(imaplib, "IMAP4_SSL", open_imap)
    monkeypatch.setattr(crypto, "decrypt", lambda _token: "synthetic-password")
    summary = email_service.sync_all_accounts(db_session)

    assert opens == 1
    assert logged_out == fails_at_login
    assert (summary.clean, summary.partial, summary.failed) == (0, 0, 1)
    assert account.last_synced_at is None
    assert account.last_sync_error is not None
    assert str(failure) not in account.last_sync_error
    assert str(failure) not in caplog.text
    assert all(record.exc_info is None for record in caplog.records)


def test_never_synced_partial_result_reports_run_time_without_storing_watermark(
    db_session: Session,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    user = _user(db_session, email="first-partial@test.ae")
    account = _account(db_session, user)
    server = FakeImapServer()
    server.add_folder("INBOX")
    server.add_folder("Sent")
    server.queue_response("list", RuntimeError("temporary LIST failure"))
    before = datetime.now(UTC)

    result = email_service.sync_now(
        db_session,
        user.id,
        connector=server.connector,
    )

    after = datetime.now(UTC)
    assert result.errors == ["list inbox tree: temporary LIST failure"]
    assert before <= result.last_synced_at <= after
    assert account.last_synced_at is None
    assert account.last_sync_error == "list inbox tree: temporary LIST failure"


@pytest.mark.parametrize(
    ("restart", "correct_sent_root"),
    [(False, False), (True, False), (True, True)],
    ids=["same-process", "restarted", "sent-folder-corrected-after-restart"],
)
def test_initial_sync_drains_its_oldest_day_after_midnight(
    restart: bool,
    correct_sent_root: bool,
    db_session: Session,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    now = datetime(2026, 8, 17, 23, 55, tzinfo=UTC)

    class Clock(datetime):
        @classmethod
        def now(cls, tz: tzinfo | None = None) -> Clock:
            return cls.fromtimestamp(now.timestamp(), tz)

    monkeypatch.setattr(email_service, "datetime", Clock)
    user = _user(db_session, email="first-midnight@test.ae")
    account = _account(db_session, user)
    if correct_sent_root:
        account.sent_folder = "Unavailable Sent"
        db_session.commit()
    account_id, owner_id = account.id, user.id
    server = FakeImapServer()
    server.add_folder("INBOX")
    server.add_folder("Sent")
    limit = email_service.PER_SYNC_FETCH_LIMIT
    for uid in range(1, limit + 2):
        server.add_message(
            "INBOX/Archive",
            _message(
                sender="vendor@example.com",
                to=account.email,
                subject=f"Oldest day {uid}",
                message_id=f"<oldest-{uid}@example.com>",
            ),
            internal_date=now - timedelta(days=14),
        )

    first = email_service.sync_now(db_session, owner_id, connector=server.connector)

    assert first.imported == limit
    assert first.errors
    assert account.last_synced_at is None

    now += timedelta(minutes=10)
    if restart:
        monkeypatch.setattr(email_service, "_SYNC_MEMORY", {})
    db_session.close()
    with Session(db_session.get_bind()) as retry_db:
        other = _user(retry_db, email="new-at-midnight@test.ae")
        _account(retry_db, other)
        fresh = email_service.sync_now(retry_db, other.id, connector=server.connector)
        assert (fresh.imported, fresh.errors) == (0, [])

        if correct_sent_root:
            changed = retry_db.get(EmailAccount, account_id)
            assert changed is not None
            changed.sent_folder = "Sent"
            retry_db.commit()
        retry = email_service.sync_now(retry_db, owner_id, connector=server.connector)

        assert (retry.imported, retry.errors) == (1, [])
        assert set(retry_db.scalars(select(LedgerEntry.subject))) == {
            f"Oldest day {uid}" for uid in range(1, limit + 2)
        }
        stored = retry_db.get(EmailAccount, account_id)
        assert stored is not None
        assert stored.last_synced_at == now.replace(tzinfo=None)


@pytest.mark.parametrize("status_write_fails", [False, True], ids=["connect", "status-write"])
def test_sync_all_accounts_continues_after_failure_under_one_global_lock(
    status_write_fails: bool,
    db_session: Session,
    caplog: pytest.LogCaptureFixture,
) -> None:
    failed_user = _user(db_session, email="batch-failed@test.ae")
    failed_account = _account(db_session, failed_user)
    successful_user = _user(db_session, email="batch-success@test.ae")
    successful_account = _account(db_session, successful_user)
    server = FakeImapServer()
    server.add_folder("INBOX")
    server.add_folder("Sent")
    server.queue_connect_failure(RuntimeError("first account rejected"))
    lock_states: list[bool] = []

    def connector(account: EmailAccount) -> FakeImapConnection:
        lock_states.append(
            email_service.get_sync_status(
                db_session,
                owner_user_id=account.owner_user_id,
            ).syncing
        )
        return server.connector(account)

    def fail_status_write(session: Session, *_args: object) -> None:
        if failed_account in session.dirty:
            raise RuntimeError("synthetic-status-detail@example.test")

    if status_write_fails:
        failed_account.last_sync_error = "previous problem"
        failed_account.created_at = datetime.now(UTC).replace(tzinfo=None) - timedelta(hours=1)
        db_session.commit()
        event.listen(db_session, "before_flush", fail_status_write)
    try:
        summary = email_service.sync_all_accounts(db_session, connector=connector)
    finally:
        if status_write_fails:
            event.remove(db_session, "before_flush", fail_status_write)

    assert (summary.clean, summary.partial, summary.failed) == (1, 0, 1)
    assert server.connection_accounts == [failed_account, successful_account]
    assert lock_states == [True, True]
    if status_write_fails:
        assert failed_account.last_sync_error == "previous problem"
        assert (summary.repeated, summary.stale) == (1, 1)
    else:
        assert failed_account.last_sync_error is not None
        assert "first account rejected" not in failed_account.last_sync_error
    assert "synthetic-status-detail@example.test" not in caplog.text
    assert all(record.exc_info is None for record in caplog.records)
    assert failed_account.last_synced_at is None
    assert successful_account.last_sync_error is None
    assert successful_account.last_synced_at is not None
    assert server.connections[0].account is successful_account
    assert server.connections[0].logged_out is True
    assert (
        email_service.get_sync_status(
            db_session,
            owner_user_id=successful_user.id,
        ).syncing
        is False
    )


def test_sync_discovers_space_folder_batches_uids_and_drains_backlog(
    db_session: Session,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    user = _user(db_session, email="batching@test.ae")
    account = _account(db_session, user)
    account.sent_folder = "Sent Items"
    prior = datetime.now(UTC).replace(tzinfo=None) - timedelta(days=1)
    account.last_synced_at = prior
    db_session.commit()
    server = FakeImapServer()
    server.add_folder("INBOX")
    server.add_folder("Sent Items")
    server.add_folder("Sent Items/Archive")
    server.add_folder("Sent Items/Groups", flags=[r"\Noselect"])
    for uid in range(1, 52):
        server.add_message(
            "Sent Items/Archive",
            _message(
                sender=account.email,
                to="recipient@example.com",
                subject=f"Archived message {uid}",
                message_id=f"<archived-{uid}@gssg.ae>",
            ),
            internal_date=datetime.now(UTC),
            uid=uid,
        )

    result = email_service.sync_now(
        db_session,
        user.id,
        connector=server.connector,
    )

    assert result.imported == 50
    assert result.errors == ["Sent Items/Archive: fetch limit hit (1 pending)"]
    assert account.last_synced_at == prior
    connection = server.connections[0]
    selected = [
        operation.args[0] for operation in connection.operations if operation.name == "select"
    ]
    assert selected == ["INBOX", '"Sent Items"', '"Sent Items/Archive"']
    # The oldest ten and the newest forty, two bounded downloads.
    assert _body_fetches(connection) == ["1:10,12:26", "27:51"]
    assert connection.logged_out is True

    second = email_service.sync_now(db_session, user.id, connector=server.connector)

    assert (second.imported, second.skipped_duplicate, second.errors) == (1, 50, [])
    assert _body_fetches(server.connections[1]) == ["11"]
    assert account.last_synced_at is not None
    assert account.last_synced_at > prior

    third = email_service.sync_now(db_session, user.id, connector=server.connector)

    assert (third.imported, third.skipped_duplicate, third.errors) == (0, 51, [])
    assert _body_fetches(server.connections[2]) == []
    subjects = db_session.execute(select(LedgerEntry.subject)).scalars().all()
    assert sorted(subjects) == sorted(f"Archived message {uid}" for uid in range(1, 52))


def test_reconcile_direct_header_merges_links_and_logs_email_sent(
    db_session: Session,
) -> None:
    user = _user(db_session, email="header-reconcile@test.ae")
    account = _account(db_session, user)
    employee = Employee(id="G0048", name_en="Linked Employee")
    db_session.add(employee)
    book = _book(db_session, employee_id=employee.id)
    correspondence_service.seed_defaults(db_session)
    pending = _email_entry(
        db_session,
        owner_user_id=user.id,
        subject="Benefit paperwork",
        tags=["email", email_service.HANDOFF_TAG],
        related_book_id=book.id,
        related_employee_id=employee.id,
    )
    sent = _email_entry(
        db_session,
        owner_user_id=user.id,
        subject="RE: Benefit paperwork",
    )
    db_session.commit()
    pending_id = pending.id
    sent_id = sent.id
    message = EmailMessage()
    message[email_service.HANDOFF_HEADER] = str(pending_id)
    message["Message-ID"] = "<sent-header@example.com>"

    email_service.reconcile_sent_entry(
        db_session,
        entry=sent,
        msg=message,
        account=account,
    )

    db_session.expire_all()
    merged_pending = db_session.get(LedgerEntry, pending_id)
    confirmed = db_session.get(LedgerEntry, sent_id)
    assert merged_pending is not None
    assert merged_pending.deleted_at is not None
    assert confirmed is not None
    assert confirmed.related_book_id == book.id
    assert confirmed.related_employee_id == employee.id
    log_row = db_session.execute(
        select(LedgerEntry).where(
            LedgerEntry.source_kind == "sent_email",
            LedgerEntry.related_book_id == book.id,
            LedgerEntry.owner_user_id.is_(None),
        )
    ).scalar_one()
    category = db_session.get(CorrespondenceCategory, log_row.category_id)
    assert category is not None
    assert category.key == "hr_letters"
    assert log_row.subject == sent.subject
    assert log_row.related_employee_id == employee.id
    assert log_row.created_by == account.email


def test_reconcile_normalized_fallback_deletes_oldest_matching_pending_only(
    db_session: Session,
) -> None:
    user = _user(db_session, email="fallback-reconcile@test.ae")
    account = _account(db_session, user)
    sent_date = date.today()
    now = datetime.now(UTC).replace(tzinfo=None)
    oldest = _email_entry(
        db_session,
        owner_user_id=user.id,
        subject="Quarterly   Transfer",
        to="Recipient@Example.COM",
        entry_date=sent_date - timedelta(days=4),
        tags=[
            "email",
            email_service.HANDOFF_TAG,
            "msgid:original-oldest@example.com",
        ],
        created_at=now - timedelta(days=4),
    )
    newer = _email_entry(
        db_session,
        owner_user_id=user.id,
        subject="RE: quarterly transfer",
        to="recipient@example.com",
        entry_date=sent_date - timedelta(days=2),
        tags=[
            "email",
            email_service.HANDOFF_TAG,
            "msgid:original-newer@example.com",
        ],
        created_at=now - timedelta(days=2),
    )
    unrelated = _email_entry(
        db_session,
        owner_user_id=user.id,
        subject="Different subject",
        to="recipient@example.com",
        entry_date=sent_date - timedelta(days=3),
        tags=["email", email_service.HANDOFF_TAG],
        created_at=now - timedelta(days=3),
    )
    sent = _email_entry(
        db_session,
        owner_user_id=user.id,
        subject="FW: RE:   QUARTERLY transfer",
        to="recipient@example.com",
        entry_date=sent_date,
        tags=["email", "msgid:rewritten@example.com"],
        message_id="<rewritten@example.com>",
    )
    db_session.commit()
    oldest_id, newer_id, unrelated_id = oldest.id, newer.id, unrelated.id
    message = EmailMessage()
    message["Message-ID"] = "<rewritten@example.com>"

    email_service.reconcile_sent_entry(
        db_session,
        entry=sent,
        msg=message,
        account=account,
    )

    db_session.expire_all()
    assert _required_entry(db_session, oldest_id).deleted_at is not None
    assert _required_entry(db_session, newer_id).deleted_at is None
    assert _required_entry(db_session, unrelated_id).deleted_at is None


def test_reconcile_message_id_matches_same_owner_and_rejects_foreign_header(
    db_session: Session,
) -> None:
    user = _user(db_session, email="message-id-owner@test.ae")
    account = _account(db_session, user)
    foreign_user = _user(db_session, email="message-id-foreign@test.ae")
    exact_id = "<exact-match@example.com>"
    exact = _email_entry(
        db_session,
        owner_user_id=user.id,
        subject="Original subject",
        tags=["email", email_service.HANDOFF_TAG, "msgid:exact-match@example.com"],
    )
    exact_sent = _email_entry(
        db_session,
        owner_user_id=user.id,
        subject="Different sent subject",
        message_id=exact_id,
    )
    foreign = _email_entry(
        db_session,
        owner_user_id=foreign_user.id,
        subject="Foreign pending",
        tags=["email", email_service.HANDOFF_TAG],
    )
    foreign_sent = _email_entry(
        db_session,
        owner_user_id=user.id,
        subject="No fallback candidate",
    )
    db_session.commit()

    exact_message = EmailMessage()
    exact_message["Message-ID"] = exact_id
    email_service.reconcile_sent_entry(
        db_session,
        entry=exact_sent,
        msg=exact_message,
        account=account,
    )
    foreign_message = EmailMessage()
    foreign_message[email_service.HANDOFF_HEADER] = str(foreign.id)
    email_service.reconcile_sent_entry(
        db_session,
        entry=foreign_sent,
        msg=foreign_message,
        account=account,
    )

    db_session.expire_all()
    assert _required_entry(db_session, exact.id).deleted_at is not None
    assert _required_entry(db_session, foreign.id).deleted_at is None


def test_reconcile_direct_outlook_links_mixed_case_ref_but_ignores_no_ref_subject(
    db_session: Session,
) -> None:
    user = _user(db_session, email="direct-outlook@test.ae")
    account = _account(db_session, user)
    employee = Employee(id="G1048", name_en="Direct Outlook Employee")
    db_session.add(employee)
    book = _book(db_session, employee_id=employee.id)
    correspondence_service.seed_defaults(db_session)
    linked_sent = _email_entry(
        db_session,
        owner_user_id=user.id,
        subject="Direct Outlook update for gS-0048",
    )
    db_session.commit()
    linked_message = EmailMessage()
    linked_message["Message-ID"] = "<direct-linked@example.com>"

    email_service.reconcile_sent_entry(
        db_session,
        entry=linked_sent,
        msg=linked_message,
        account=account,
    )

    db_session.expire_all()
    linked = db_session.get(LedgerEntry, linked_sent.id)
    assert linked is not None
    assert linked.related_book_id == book.id
    assert linked.related_employee_id == employee.id
    initial_logs = (
        db_session.execute(select(LedgerEntry).where(LedgerEntry.source_kind == "sent_email"))
        .scalars()
        .all()
    )
    assert len(initial_logs) == 1
    assert initial_logs[0].related_book_id == book.id
    assert initial_logs[0].subject == linked_sent.subject

    foreign_sent = _email_entry(
        db_session,
        owner_user_id=user.id,
        subject="Direct Outlook update without a book reference",
    )
    db_session.commit()
    foreign_id = foreign_sent.id
    foreign_message = EmailMessage()
    foreign_message["Message-ID"] = "<direct-foreign@example.com>"

    email_service.reconcile_sent_entry(
        db_session,
        entry=foreign_sent,
        msg=foreign_message,
        account=account,
    )

    db_session.expire_all()
    foreign = db_session.get(LedgerEntry, foreign_id)
    assert foreign is not None
    assert foreign.related_book_id is None
    assert foreign.related_employee_id is None
    all_logs = (
        db_session.execute(select(LedgerEntry).where(LedgerEntry.source_kind == "sent_email"))
        .scalars()
        .all()
    )
    assert len(all_logs) == 1


def test_flag_stale_handoffs_is_idempotent_and_scoped_to_live_pending_rows(
    db_session: Session,
) -> None:
    user = _user(db_session, email="stale-handoff@test.ae")
    account = _account(db_session, user)
    foreign_user = _user(db_session, email="foreign-stale@test.ae")
    now = datetime.now(UTC).replace(tzinfo=None)
    stale = _email_entry(
        db_session,
        owner_user_id=user.id,
        subject="Stale pending handoff",
        tags=["email", email_service.HANDOFF_TAG],
        created_at=now - timedelta(hours=49),
    )
    fresh = _email_entry(
        db_session,
        owner_user_id=user.id,
        subject="Fresh pending handoff",
        tags=["email", email_service.HANDOFF_TAG],
        created_at=now - timedelta(hours=47),
    )
    deleted = _email_entry(
        db_session,
        owner_user_id=user.id,
        subject="Deleted pending handoff",
        tags=["email", email_service.HANDOFF_TAG],
        created_at=now - timedelta(hours=72),
        deleted_at=now - timedelta(hours=1),
    )
    already_stale = _email_entry(
        db_session,
        owner_user_id=user.id,
        subject="Already stale pending handoff",
        tags=["email", email_service.HANDOFF_TAG, email_service.STALE_TAG],
        created_at=now - timedelta(hours=72),
    )
    foreign = _email_entry(
        db_session,
        owner_user_id=foreign_user.id,
        subject="Foreign stale pending handoff",
        tags=["email", email_service.HANDOFF_TAG],
        created_at=now - timedelta(hours=72),
    )
    db_session.commit()

    email_service.flag_stale_handoffs(db_session, account=account)
    email_service.flag_stale_handoffs(db_session, account=account)

    db_session.expire_all()
    assert _required_entry(db_session, stale.id).tags.count(email_service.STALE_TAG) == 1
    assert email_service.STALE_TAG not in _required_entry(db_session, fresh.id).tags
    assert email_service.STALE_TAG not in _required_entry(db_session, deleted.id).tags
    assert _required_entry(db_session, already_stale.id).tags.count(email_service.STALE_TAG) == 1
    assert email_service.STALE_TAG not in _required_entry(db_session, foreign.id).tags
    flags = (
        db_session.execute(select(LedgerFlag).where(LedgerFlag.user_id == user.id)).scalars().all()
    )
    assert len(flags) == 1
    assert flags[0].entry_id == stale.id
    assert flags[0].followup_due == date.today()


def test_sync_excludes_pending_message_id_from_dedup_but_skips_confirmed_mail(
    db_session: Session,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    user = _user(db_session, email="dedupe-handoff@test.ae")
    account = _account(db_session, user)
    pending_message_id = "<pending-draft@example.com>"
    confirmed_message_id = "<confirmed-sent@example.com>"
    pending = _email_entry(
        db_session,
        owner_user_id=user.id,
        subject="Pending draft",
        tags=["email", email_service.HANDOFF_TAG, "msgid:pending-draft@example.com"],
        message_id=pending_message_id,
    )
    confirmed = _email_entry(
        db_session,
        owner_user_id=user.id,
        subject="Confirmed sent mail",
        tags=["email", "msgid:confirmed-sent@example.com"],
        message_id=confirmed_message_id,
    )
    db_session.commit()
    server = FakeImapServer()
    server.add_folder("INBOX")
    server.add_folder("Sent")
    now = datetime.now(UTC)
    server.add_message(
        "Sent",
        _message(
            sender=account.email,
            to="recipient@example.com",
            subject=pending.subject,
            message_id=pending_message_id,
            handoff_id=pending.id,
        ),
        internal_date=now,
        uid=4,
    )
    server.add_message(
        "Sent",
        _message(
            sender=account.email,
            to="recipient@example.com",
            subject=confirmed.subject,
            message_id=confirmed_message_id,
        ),
        internal_date=now,
        uid=9,
    )

    first = email_service.sync_now(
        db_session,
        user.id,
        connector=server.connector,
    )

    assert first.imported == 1
    assert first.skipped_duplicate == 1
    db_session.expire_all()
    assert _required_entry(db_session, pending.id).deleted_at is not None
    pending_id_rows = (
        db_session.execute(select(LedgerEntry).where(LedgerEntry.message_id == pending_message_id))
        .scalars()
        .all()
    )
    assert len(pending_id_rows) == 2
    assert sum(row.deleted_at is None for row in pending_id_rows) == 1
    confirmed_id_rows = (
        db_session.execute(
            select(LedgerEntry).where(LedgerEntry.message_id == confirmed_message_id)
        )
        .scalars()
        .all()
    )
    assert [row.id for row in confirmed_id_rows] == [confirmed.id]

    second = email_service.sync_now(
        db_session,
        user.id,
        connector=server.connector,
    )

    assert second.imported == 0
    assert second.skipped_duplicate == 2


def _plain_backlog(server: FakeImapServer, folder: str, uids: range, *, sender: str) -> None:
    for uid in uids:
        server.add_message(
            folder,
            _message(
                sender=sender,
                to="recipient@example.com",
                subject=f"Backlog {uid}",
                message_id=f"<backlog-{uid}@gssg.ae>",
            ),
            internal_date=datetime.now(UTC),
            uid=uid,
        )


def _downloaded_uids(connection: FakeImapConnection) -> list[int]:
    uids: list[int] = []
    for uid_set in _body_fetches(connection):
        for part in uid_set.split(","):
            first, _, last = part.partition(":")
            uids.extend(range(int(first), int(last or first) + 1))
    return uids


def test_sync_backlog_drains_oldest_while_new_mail_keeps_arriving(
    db_session: Session,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    user = _user(db_session, email="arrivals@test.ae")
    account = _account(db_session, user)
    prior = datetime.now(UTC).replace(tzinfo=None) - timedelta(days=1)
    account.last_synced_at = prior
    db_session.commit()
    server = FakeImapServer()
    server.add_folder("INBOX")
    server.add_folder("Sent")
    _plain_backlog(server, "Sent", range(1, 52), sender=account.email)

    left_behind: list[int] = []
    next_uid = 52
    for sync_pass in range(4):
        if sync_pass:
            # Fifty more arrive before each later pass: newest-first alone
            # would never return to the mail left behind.
            _plain_backlog(server, "Sent", range(next_uid, next_uid + 50), sender=account.email)
            next_uid += 50
        result = email_service.sync_now(db_session, user.id, connector=server.connector)
        downloaded = _downloaded_uids(server.connections[-1])
        imported_uids = {
            int(subject.removeprefix("Backlog "))
            for subject in db_session.execute(select(LedgerEntry.subject)).scalars()
        }
        assert len(downloaded) <= email_service.PER_SYNC_FETCH_LIMIT
        assert result.imported == len(downloaded)
        # Mail left behind by the previous pass is downloaded first.
        assert set(left_behind) <= set(downloaded)
        # The newest mail is never held back by the backlog.
        assert set(range(next_uid - 40, next_uid)) <= imported_uids
        assert result.errors == ["Sent: fetch limit hit (1 pending)"]
        assert account.last_synced_at == prior
        left_behind = sorted(set(range(1, next_uid)) - imported_uids)
        assert len(left_behind) == 1

    final = email_service.sync_now(db_session, user.id, connector=server.connector)

    assert final.errors == []
    assert _downloaded_uids(server.connections[-1]) == left_behind
    assert account.last_synced_at is not None
    assert account.last_synced_at > prior
    subjects = db_session.execute(select(LedgerEntry.subject)).scalars().all()
    assert sorted(subjects) == sorted(f"Backlog {uid}" for uid in range(1, next_uid))


def test_sync_backlog_ignores_other_owners_and_imports_pending_handoff_copies(
    db_session: Session,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    user = _user(db_session, email="backlog-owner@test.ae")
    other = _user(db_session, email="backlog-other@test.ae")
    account = _account(db_session, user)
    account.last_synced_at = datetime.now(UTC).replace(tzinfo=None) - timedelta(days=1)
    for uid in range(1, 56):
        _email_entry(
            db_session,
            owner_user_id=other.id,
            subject=f"Other owner's copy {uid}",
            tags=["email", f"msgid:backlog-{uid}@gssg.ae"],
            message_id=f"<backlog-{uid}@gssg.ae>",
        )
    pending = _email_entry(
        db_session,
        owner_user_id=user.id,
        subject="Pending handoff in the backlog",
        tags=["email", email_service.HANDOFF_TAG, "msgid:handoff-copy@gssg.ae"],
        message_id="<handoff-copy@gssg.ae>",
    )
    db_session.commit()
    server = FakeImapServer()
    server.add_folder("INBOX")
    server.add_folder("Sent")
    _plain_backlog(server, "Sent", range(1, 12), sender=account.email)
    server.add_message(
        "Sent",
        _message(
            sender=account.email,
            to="recipient@example.com",
            subject=pending.subject,
            message_id="<handoff-copy@gssg.ae>",
            handoff_id=pending.id,
        ),
        internal_date=datetime.now(UTC),
        uid=12,
    )
    _plain_backlog(server, "Sent", range(13, 56), sender=account.email)

    first = email_service.sync_now(db_session, user.id, connector=server.connector)

    # Rows in another mailbox are not this mailbox's mail, so nothing is skipped.
    assert (first.imported, first.skipped_duplicate) == (50, 0)
    assert first.errors == ["Sent: fetch limit hit (5 pending)"]
    assert _required_entry(db_session, pending.id).deleted_at is None

    second = email_service.sync_now(db_session, user.id, connector=server.connector)

    assert (second.imported, second.skipped_duplicate, second.errors) == (5, 50, [])
    assert _downloaded_uids(server.connections[1]) == [11, 12, 13, 14, 15]
    assert _required_entry(db_session, pending.id).deleted_at is not None
    owned = (
        db_session.execute(
            select(LedgerEntry).where(
                LedgerEntry.owner_user_id == user.id, LedgerEntry.deleted_at.is_(None)
            )
        )
        .scalars()
        .all()
    )
    assert len(owned) == 55
    foreign = (
        db_session.execute(select(LedgerEntry).where(LedgerEntry.owner_user_id == other.id))
        .scalars()
        .all()
    )
    assert [(row.subject, row.attachment_paths) for row in foreign] == [
        (f"Other owner's copy {uid}", []) for uid in range(1, 56)
    ]


def test_sync_downloads_known_mail_only_for_real_attachment_repairs(
    db_session: Session,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    user = _user(db_session, email="repairs@test.ae")
    account = _account(db_session, user)
    prior = datetime.now(UTC).replace(tzinfo=None) - timedelta(days=1)
    account.last_synced_at = prior
    plain = _email_entry(
        db_session,
        owner_user_id=user.id,
        subject="Plain known mail",
        tags=["email", "msgid:plain-known@example.com"],
        message_id="<plain-known@example.com>",
    )
    plain.to_recipients = []
    repair = _email_entry(
        db_session,
        owner_user_id=user.id,
        subject="Known mail missing its files",
        tags=["email", "msgid:repair-known@example.com"],
        message_id="<repair-known@example.com>",
    )
    unsaved = _email_entry(
        db_session,
        owner_user_id=user.id,
        subject="Known mail with an unsaved file type",
        tags=["email", "msgid:unsaved-known@example.com"],
        message_id="<unsaved-known@example.com>",
    )
    db_session.commit()
    server = FakeImapServer()
    server.add_folder("INBOX")
    server.add_folder("Sent")
    plain_message = EmailMessage()
    plain_message["From"] = "vendor@example.com"
    plain_message["To"] = "Desk <desk@gssg.ae>"
    plain_message["Cc"] = "copy@example.com"
    plain_message["Subject"] = plain.subject
    plain_message["Message-ID"] = "<plain-known@example.com>"
    plain_message["In-Reply-To"] = "<thread-root@example.com>"
    plain_message.set_content("Plain text")
    plain_message.add_alternative("<p>Plain html</p>", subtype="html")
    server.add_message("INBOX", plain_message.as_bytes(), internal_date=datetime.now(UTC), uid=1)
    server.add_message(
        "INBOX",
        _message(
            sender="vendor@example.com",
            to=account.email,
            subject=repair.subject,
            message_id="<repair-known@example.com>",
            with_attachments=True,
        ),
        internal_date=datetime.now(UTC),
        uid=2,
    )
    unsaved_message = EmailMessage()
    unsaved_message["From"] = "vendor@example.com"
    unsaved_message["To"] = account.email
    unsaved_message["Subject"] = unsaved.subject
    unsaved_message["Message-ID"] = "<unsaved-known@example.com>"
    unsaved_message.set_content("Executable attached")
    unsaved_message.add_attachment(
        b"MZ", maintype="application", subtype="octet-stream", filename="tool.exe"
    )
    server.add_message("INBOX", unsaved_message.as_bytes(), internal_date=datetime.now(UTC), uid=3)
    _plain_backlog(server, "INBOX", range(4, 54), sender="vendor@example.com")

    first = email_service.sync_now(db_session, user.id, connector=server.connector)

    # Fifty unseen messages take the whole download budget; the repair waits.
    assert (first.imported, first.skipped_duplicate) == (50, 3)
    assert first.errors == ["INBOX: fetch limit hit (1 pending)"]
    assert _downloaded_uids(server.connections[0]) == list(range(4, 54))
    assert account.last_synced_at == prior
    # Recipient and thread metadata come from the header page, with no download.
    db_session.refresh(plain)
    assert plain.to_recipients == [{"name": "Desk", "address": "desk@gssg.ae"}]
    assert plain.cc_recipients == [{"name": "", "address": "copy@example.com"}]
    assert plain.in_reply_to == "<thread-root@example.com>"

    second = email_service.sync_now(db_session, user.id, connector=server.connector)

    assert (second.imported, second.skipped_duplicate, second.errors) == (0, 53, [])
    assert _downloaded_uids(server.connections[1]) == [2]
    db_session.refresh(repair)
    assert [(tmp_path / path).read_bytes() for path in repair.attachment_paths] == [
        b"inline-image",
        b"%PDF-1.4 incoming",
    ]
    assert repair.inline_images == {"logo-1": repair.attachment_paths[0]}
    assert [row.ledger_entry_id for row in db_session.execute(select(ScanInbox)).scalars()] == [
        repair.id
    ]
    db_session.refresh(plain)
    db_session.refresh(unsaved)
    assert plain.attachment_paths == []
    assert unsaved.attachment_paths == []
    assert account.last_synced_at is not None
    assert account.last_synced_at > prior

    third = email_service.sync_now(db_session, user.id, connector=server.connector)

    assert (third.imported, third.skipped_duplicate, third.errors) == (0, 53, [])
    assert _body_fetches(server.connections[2]) == []


def _without_uid(data: list[object], uid: int) -> list[object]:
    """A FETCH reply missing *uid*'s record (its literal tuple and closing paren)."""
    kept: list[object] = []
    dropping = False
    for item in data:
        if isinstance(item, tuple):
            dropping = f"(UID {uid} ".encode() in item[0]
        if not dropping:
            kept.append(item)
        if item == b")":
            dropping = False
    return kept


def _relabel_uid(data: list[object], *, source: int, target: int) -> list[object]:
    """A FETCH reply that returns *source*'s message under *target*'s UID."""
    literals = {
        item[0].split(b"(UID ", 1)[1].split(b" ", 1)[0]: item[1]
        for item in data
        if isinstance(item, tuple)
    }
    return [
        (item[0], literals[str(source).encode()])
        if isinstance(item, tuple) and f"(UID {target} ".encode() in item[0]
        else item
        for item in data
    ]


def _replace_uid(
    data: list[object], uid: int, make: Callable[[bytes, bytes], object]
) -> list[object]:
    """A FETCH reply whose literal item for *uid* is rebuilt by ``make(prefix, literal)``."""
    return [
        make(item[0], item[1])
        if isinstance(item, tuple) and f"(UID {uid} ".encode() in item[0]
        else item
        for item in data
    ]


def _without_literal(prefix: bytes) -> bytes:
    return prefix.rsplit(b" {", 1)[0]


def _nil_structure(prefix: bytes, literal: bytes) -> tuple[bytes, bytes]:
    start = prefix.index(b"BODYSTRUCTURE ")
    return prefix[:start] + b"BODYSTRUCTURE NIL" + prefix[prefix.index(b" BODY[HEADER") :], literal


_SEARCH = "SEARCH"
_BODY_ITEMS = "(UID BODY.PEEK[])"
_HEADER_ITEMS = (
    f"(UID BODYSTRUCTURE BODY.PEEK[HEADER.FIELDS ({email_service._SYNC_HEADER_FIELDS})])"
)
_FETCH_FAULTS: dict[str, tuple[str, Callable[[str | bytes, list[object]], tuple[object, ...]]]] = {
    "missing search": (_SEARCH, lambda _s, _d: ("OK", [None])),
    "zero search uid": (_SEARCH, lambda _s, _d: ("OK", [b"0 1 2 3"])),
    "refused headers": (_HEADER_ITEMS, lambda _s, _d: ("NO", [b"headers refused"])),
    "refused bodies": (_BODY_ITEMS, lambda _s, _d: ("NO", [b"bodies refused"])),
    "malformed bodies": (_BODY_ITEMS, lambda _s, _d: ("OK", [b"1 (UID 1 BODY[] {5}", b")"])),
    "empty bodies": (_BODY_ITEMS, lambda _s, _d: ("OK", [None])),
    "truncated bodies": (
        _BODY_ITEMS,
        lambda s, d: (s, _replace_uid(d, 2, lambda prefix, _raw: _without_literal(prefix))),
    ),
    "partial headers": (_HEADER_ITEMS, lambda s, d: (s, _without_uid(d, 2))),
    "partial bodies": (_BODY_ITEMS, lambda s, d: (s, _without_uid(d, 2))),
    "NIL headers": (
        _HEADER_ITEMS,
        lambda s, d: (s, _replace_uid(d, 2, lambda p, _r: _without_literal(p) + b" NIL")),
    ),
    "NIL structure": (_HEADER_ITEMS, lambda s, d: (s, _replace_uid(d, 2, _nil_structure))),
    "NIL bodies": (
        _BODY_ITEMS,
        lambda s, d: (s, _replace_uid(d, 2, lambda p, _r: _without_literal(p) + b" NIL")),
    ),
    "zero-length body": (
        _BODY_ITEMS,
        lambda s, d: (s, _replace_uid(d, 2, lambda p, _r: (_without_literal(p) + b" {0}", b""))),
    ),
    "mislabelled body": (_BODY_ITEMS, lambda s, d: (s, _relabel_uid(d, source=1, target=2))),
}
_MISSED_ONE = "INBOX: FETCH reply missed 1 of 3 messages"


@pytest.mark.parametrize(
    ("fault", "error", "imported_despite_fault"),
    [
        ("missing search", "INBOX: SEARCH reply is missing", set()),
        ("zero search uid", "INBOX: SEARCH reply is malformed", set()),
        ("refused headers", "INBOX: FETCH NO: headers refused", set()),
        ("refused bodies", "INBOX: FETCH NO: bodies refused", set()),
        ("malformed bodies", "INBOX: FETCH reply is malformed", set()),
        ("empty bodies", "INBOX: FETCH reply missed 3 of 3 messages", set()),
        ("truncated bodies", "INBOX: FETCH reply is malformed", set()),
        ("partial headers", _MISSED_ONE, {1, 3}),
        ("partial bodies", _MISSED_ONE, {1, 3}),
        ("NIL headers", _MISSED_ONE, {1, 3}),
        ("NIL structure", _MISSED_ONE, {1, 3}),
        ("NIL bodies", _MISSED_ONE, {1, 3}),
        ("zero-length body", _MISSED_ONE, {1, 3}),
        ("mislabelled body", "INBOX: UID 2 changed identity during sync", {1, 3}),
    ],
)
def test_sync_failed_or_partial_fetch_holds_watermark_until_a_clean_pass(
    fault: str,
    error: str,
    imported_despite_fault: set[int],
    db_session: Session,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    user = _user(db_session, email="partial-fetch@test.ae")
    account = _account(db_session, user)
    prior = datetime.now(UTC).replace(tzinfo=None) - timedelta(days=1)
    account.last_synced_at = prior
    db_session.commit()
    server = FakeImapServer()
    server.add_folder("INBOX")
    server.add_folder("Sent")
    _plain_backlog(server, "INBOX", range(1, 4), sender="vendor@example.com")
    _plain_backlog(server, "Sent", range(4, 5), sender=account.email)
    faulted_items, reply = _FETCH_FAULTS[fault]

    def faulty_connector(fake_account: EmailAccount) -> FakeImapConnection:
        connection = server.connector(fake_account)
        real_uid = connection.uid
        faulted = False

        def uid_command(command: str, *args: str) -> object:
            nonlocal faulted
            status, data = real_uid(command, *args)
            hit = command == _SEARCH if faulted_items == _SEARCH else args[1:] == (faulted_items,)
            if faulted or not hit:
                return status, data
            faulted = True  # only the first (INBOX) reply of this kind
            return reply(status, list(data))

        monkeypatch.setattr(connection, "uid", uid_command)
        return connection

    first = email_service.sync_now(db_session, user.id, connector=faulty_connector)

    expected_first = {f"Backlog {uid}" for uid in (*imported_despite_fault, 4)}
    assert first.errors == [error]
    assert set(db_session.execute(select(LedgerEntry.subject)).scalars()) == expected_first
    assert account.last_synced_at == prior
    assert account.last_sync_error == error

    second = email_service.sync_now(db_session, user.id, connector=server.connector)

    assert second.errors == []
    assert second.imported == 4 - len(expected_first)
    assert account.last_synced_at is not None
    assert account.last_synced_at > prior
    subjects = db_session.execute(select(LedgerEntry.subject)).scalars().all()
    assert sorted(subjects) == ["Backlog 1", "Backlog 2", "Backlog 3", "Backlog 4"]


def test_sync_keeps_requested_data_with_trailing_same_uid_flags(
    db_session: Session,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    user = _user(db_session, email="trailing-flags@test.ae")
    account = _account(db_session, user)
    account.last_synced_at = datetime.now(UTC).replace(tzinfo=None) - timedelta(days=1)
    db_session.commit()
    server = FakeImapServer()
    server.add_folder("Sent")
    _plain_backlog(server, "INBOX", range(1, 2), sender="vendor@example.com")

    def connector(fake_account: EmailAccount) -> FakeImapConnection:
        connection = server.connector(fake_account)
        real_uid = connection.uid

        def uid_command(command: str, *args: str) -> object:
            status, data = real_uid(command, *args)
            if command == "FETCH":
                return status, [*data, rb"1 (UID 1 FLAGS (\Seen))"]
            return status, data

        monkeypatch.setattr(connection, "uid", uid_command)
        return connection

    result = email_service.sync_now(db_session, user.id, connector=connector)

    assert (result.imported, result.errors) == (1, [])
    assert db_session.scalars(select(LedgerEntry.subject)).one() == "Backlog 1"


def test_sync_downloads_by_stable_uid_when_sequence_numbers_shift(
    db_session: Session,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    user = _user(db_session, email="expunge@test.ae")
    account = _account(db_session, user)
    prior = datetime.now(UTC).replace(tzinfo=None) - timedelta(days=1)
    account.last_synced_at = prior
    db_session.commit()
    server = FakeImapServer()
    server.add_folder("INBOX")
    server.add_folder("Sent")
    _plain_backlog(server, "INBOX", range(1, 5), sender="vendor@example.com")

    def connector(fake_account: EmailAccount) -> FakeImapConnection:
        connection = server.connector(fake_account)
        real_uid = connection.uid

        def uid_command(command: str, *args: str) -> object:
            if args[1:] == ("(UID BODY.PEEK[])",):
                # Another client deletes the oldest message between the header
                # page and the download: every later sequence number shifts.
                server.expunge("INBOX", 1)
            return real_uid(command, *args)

        monkeypatch.setattr(connection, "uid", uid_command)
        return connection

    first = email_service.sync_now(db_session, user.id, connector=connector)

    assert first.errors == ["INBOX: FETCH reply missed 1 of 4 messages"]
    assert account.last_synced_at == prior
    rows = db_session.execute(select(LedgerEntry)).scalars().all()
    assert sorted((row.subject, row.message_id) for row in rows) == [
        (f"Backlog {uid}", f"<backlog-{uid}@gssg.ae>") for uid in (2, 3, 4)
    ]

    server.expunge("INBOX", 3)
    _plain_backlog(server, "INBOX", range(5, 6), sender="vendor@example.com")
    second = email_service.sync_now(db_session, user.id, connector=server.connector)

    assert (second.imported, second.skipped_duplicate, second.errors) == (1, 2, [])
    assert _body_fetches(server.connections[1]) == ["5"]
    assert account.last_synced_at is not None
    assert account.last_synced_at > prior


def test_sync_empty_window_and_no_id_mail_need_no_repeat_download(
    db_session: Session,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    user = _user(db_session, email="no-id@test.ae")
    account = _account(db_session, user)
    server = FakeImapServer()
    server.add_folder("INBOX")
    server.add_folder("Sent")
    # A valid LIST with no matching Inbox folders isn't a failed discovery.
    server.queue_response("list", ("OK", [b'() "/" "Sent"']))

    empty = email_service.sync_now(db_session, user.id, connector=server.connector)

    assert (empty.imported, empty.errors) == (0, [])
    assert [op.args[0] for op in server.connections[0].operations if op.name == "uid"] == [
        "SEARCH",
        "SEARCH",
    ]
    assert account.last_synced_at is not None

    no_id = EmailMessage()
    no_id["From"] = "vendor@example.com"
    no_id["To"] = account.email
    no_id["Subject"] = "Mail without a Message-ID"
    no_id["Date"] = "Sat, 05 Sep 2026 08:00:00 +0000"
    no_id.set_content("No identity header")
    server.add_message("INBOX", no_id.as_bytes(), internal_date=datetime.now(UTC))

    first = email_service.sync_now(db_session, user.id, connector=server.connector)
    repeat = email_service.sync_now(db_session, user.id, connector=server.connector)

    assert (first.imported, first.errors) == (1, [])
    assert (repeat.imported, repeat.skipped_duplicate, repeat.errors) == (0, 1, [])
    assert _body_fetches(server.connections[2]) == []
    row = db_session.execute(select(LedgerEntry)).scalar_one()
    assert row.message_id is None
    assert (
        "msgid:no-id-Sat, 05 Sep 2026 08:00:00 +0000-vendor@example.com-Mail without a Message-ID"
        in row.tags
    )


def _known_with_file(
    db: Session,
    server: FakeImapServer,
    *,
    owner_user_id: int,
    uid: int,
    data: bytes,
    filename: str,
    cte: str | None = None,
    folder: str = "INBOX",
) -> LedgerEntry:
    """A known row with no saved files whose mailbox copy carries one file."""
    message_id = f"<known-file-{uid}@example.com>"
    row = _email_entry(
        db,
        owner_user_id=owner_user_id,
        subject=f"Known file {uid}",
        tags=["email", f"msgid:{message_id.strip('<>')}"],
        message_id=message_id,
    )
    message = EmailMessage()
    message["From"] = "vendor@example.com"
    message["To"] = "sender@gssg.ae"
    message["Subject"] = row.subject
    message["Message-ID"] = message_id
    message.set_content("File attached")
    maintype, subtype = ("application", "pdf") if filename.endswith(".pdf") else ("text", "csv")
    extra = {"cte": cte} if cte else {}
    message.add_attachment(data, maintype=maintype, subtype=subtype, filename=filename, **extra)
    server.add_message(folder, message.as_bytes(), internal_date=datetime.now(UTC), uid=uid)
    return row


def test_sync_repairs_files_at_the_cap_and_downloads_over_cap_files_once(
    db_session: Session,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    cap = 1024
    monkeypatch.setattr(email_service, "EMAIL_ATTACHMENT_MAX_BYTES", cap)
    user = _user(db_session, email="cap-repairs@test.ae")
    account = _account(db_session, user)
    prior = datetime.now(UTC).replace(tzinfo=None) - timedelta(days=1)
    account.last_synced_at = prior
    server = FakeImapServer()
    server.add_folder("INBOX")
    server.add_folder("Sent")
    # Wrapped base64 and quoted-printable both encode well above the cap even
    # at exactly the cap, so only the decoded bytes can decide.
    binary = bytes(range(256)) * 5
    quoted = ("é=,a\n" * 200).encode()
    plain = (b"x" * 63 + b"\n") * 17
    files = {
        1: (binary[:cap], "at-cap.pdf", None),
        2: (binary[: cap + 1], "over-cap.pdf", None),
        3: (quoted[:cap], "at-cap.csv", "quoted-printable"),
        4: (quoted[: cap + 1], "over-cap.csv", "quoted-printable"),
        5: (plain[:cap], "plain-at-cap.csv", "7bit"),
        6: (plain[: cap + 1], "plain-over-cap.csv", "7bit"),
    }
    rows = {
        uid: _known_with_file(
            db_session,
            server,
            owner_user_id=user.id,
            uid=uid,
            data=data,
            filename=name,
            cte=cte,
        )
        for uid, (data, name, cte) in files.items()
    }
    db_session.commit()
    # Forty-eight unseen messages leave room for two repairs in the first pass.
    _plain_backlog(server, "INBOX", range(7, 55), sender="vendor@example.com")

    first = email_service.sync_now(db_session, user.id, connector=server.connector)

    assert first.imported == 48
    assert first.errors == ["INBOX: fetch limit hit (4 pending)"]
    assert _downloaded_uids(server.connections[0]) == [1, 2, *range(7, 55)]
    assert account.last_synced_at == prior

    second = email_service.sync_now(db_session, user.id, connector=server.connector)

    assert (second.imported, second.errors) == (0, [])
    assert _downloaded_uids(server.connections[1]) == [3, 4, 5, 6]
    assert account.last_synced_at is not None
    assert account.last_synced_at > prior
    for uid, (data, _name, _cte) in files.items():
        db_session.refresh(rows[uid])
        saved = [(tmp_path / path).read_bytes() for path in rows[uid].attachment_paths]
        assert saved == ([data] if len(data) == cap else [])

    third = email_service.sync_now(db_session, user.id, connector=server.connector)

    # Over-cap files were judged on their decoded bytes once; they are not repairs.
    assert (third.imported, third.errors) == (0, [])
    assert _body_fetches(server.connections[2]) == []


def test_sync_drains_repairs_after_more_than_a_pass_of_over_cap_files(
    db_session: Session,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    cap = 32
    monkeypatch.setattr(email_service, "EMAIL_ATTACHMENT_MAX_BYTES", cap)
    user = _user(db_session, email="over-cap-backlog@test.ae")
    account = _account(db_session, user)
    prior = datetime.now(UTC).replace(tzinfo=None) - timedelta(days=1)
    account.last_synced_at = prior
    server = FakeImapServer()
    server.add_folder("Sent")
    limit = email_service.PER_SYNC_FETCH_LIMIT
    for uid in range(1, limit + 2):
        _known_with_file(
            db_session,
            server,
            owner_user_id=user.id,
            uid=uid,
            data=b"x" * (cap + 1),
            filename="oversize.pdf",
        )
    repaired = _known_with_file(
        db_session,
        server,
        owner_user_id=user.id,
        uid=limit + 2,
        data=b"save me",
        filename="repair.pdf",
    )

    first = email_service.sync_now(db_session, user.id, connector=server.connector)

    assert first.errors
    assert account.last_synced_at == prior
    assert _downloaded_uids(server.connections[0]) == list(range(1, limit + 1))

    second = email_service.sync_now(db_session, user.id, connector=server.connector)
    repeat = email_service.sync_now(db_session, user.id, connector=server.connector)

    assert second.errors == repeat.errors == []
    assert _downloaded_uids(server.connections[1]) == [limit + 1, limit + 2]
    assert _body_fetches(server.connections[2]) == []
    assert [(tmp_path / path).read_bytes() for path in repaired.attachment_paths] == [b"save me"]


@pytest.mark.parametrize("change", ["folder", "inbox_folder", "username", "left_window"])
def test_sync_rechecks_repair_when_its_mailbox_changes(
    change: str,
    db_session: Session,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    monkeypatch.setattr(email_service, "EMAIL_ATTACHMENT_MAX_BYTES", 32)
    user = _user(db_session, email="changed-mailbox@test.ae")
    account = _account(db_session, user)
    account.last_synced_at = datetime.now(UTC).replace(tzinfo=None) - timedelta(days=1)
    original = FakeImapServer()
    original.add_folder("INBOX")
    original.add_folder("Sent")
    folder = "INBOX/Archive"
    row = _known_with_file(
        db_session,
        original,
        owner_user_id=user.id,
        uid=1,
        data=b"x" * 33,
        filename="oversize.pdf",
        folder=folder,
    )
    first = email_service.sync_now(db_session, user.id, connector=original.connector)
    assert first.errors == []
    assert row.attachment_paths == []

    replacement = FakeImapServer()
    replacement.add_folder("INBOX")
    replacement.add_folder("Sent")
    if change == "folder":
        folder = "INBOX/New Archive"
    elif change == "inbox_folder":
        account.inbox_folder = folder
    elif change == "username":
        account.username = "new-mailbox@gssg.ae"
    else:
        original.expunge(folder, 1)
        original.folders["Sent"].flags = (r"\Noselect",)
        # The Inbox window is fully observed even when the Sent folder fails.
        partial = email_service.sync_now(db_session, user.id, connector=original.connector)
        assert partial.errors
    db_session.commit()
    message = EmailMessage()
    message["From"] = "vendor@example.com"
    message["To"] = account.email
    message["Message-ID"] = row.message_id
    message.set_content("A saveable copy of the same mail")
    message.add_attachment(b"valid", maintype="application", subtype="pdf", filename="valid.pdf")
    replacement.add_message(folder, message.as_bytes(), uid=1)

    retry = email_service.sync_now(db_session, user.id, connector=replacement.connector)

    assert (retry.imported, retry.errors) == (0, [])
    assert [(tmp_path / path).read_bytes() for path in row.attachment_paths] == [b"valid"]


def test_sync_imports_a_real_headerless_message_once(
    db_session: Session,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    user = _user(db_session, email="headerless@test.ae")
    account = _account(db_session, user)
    prior = datetime.now(UTC).replace(tzinfo=None) - timedelta(days=1)
    account.last_synced_at = prior
    db_session.commit()
    server = FakeImapServer()
    server.add_folder("INBOX")
    server.add_folder("Sent")
    server.add_message("INBOX", b"\r\nHeaderless body\r\n", internal_date=datetime.now(UTC))

    first = email_service.sync_now(db_session, user.id, connector=server.connector)
    repeat = email_service.sync_now(db_session, user.id, connector=server.connector)

    assert (first.imported, first.errors) == (1, [])
    assert account.last_synced_at is not None
    assert account.last_synced_at > prior
    assert (repeat.imported, repeat.skipped_duplicate, repeat.errors) == (0, 1, [])
    assert _body_fetches(server.connections[1]) == []
    row = db_session.execute(select(LedgerEntry)).scalar_one()
    assert (row.subject, row.counterparty, row.message_id) == ("(no subject)", "(unknown)", None)
    assert "Headerless body" in (row.notes_html or "")


def test_sync_known_row_with_truncated_structure_holds_watermark_until_repaired(
    db_session: Session,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    user = _user(db_session, email="truncated-structure@test.ae")
    account = _account(db_session, user)
    prior = datetime.now(UTC).replace(tzinfo=None) - timedelta(days=1)
    account.last_synced_at = prior
    server = FakeImapServer()
    server.add_folder("INBOX")
    server.add_folder("Sent")
    row = _known_with_file(
        db_session,
        server,
        owner_user_id=user.id,
        uid=1,
        data=b"%PDF-1.4 known",
        filename="known.pdf",
    )
    db_session.commit()

    def truncated(prefix: bytes, literal: bytes) -> tuple[bytes, bytes]:
        start = prefix.index(b"BODYSTRUCTURE ") + len(b"BODYSTRUCTURE ")
        rest = prefix[prefix.index(b" BODY[HEADER") :]
        return prefix[:start] + b'("APPLICATION" "PDF")' + rest, literal

    def faulty_connector(fake_account: EmailAccount) -> FakeImapConnection:
        connection = server.connector(fake_account)
        real_uid = connection.uid

        def uid_command(command: str, *args: str) -> object:
            status, data = real_uid(command, *args)
            if args[1:] != (_HEADER_ITEMS,):
                return status, data
            return status, _replace_uid(list(data), 1, truncated)

        monkeypatch.setattr(connection, "uid", uid_command)
        return connection

    first = email_service.sync_now(db_session, user.id, connector=faulty_connector)

    assert first.errors == ["INBOX: UID 1: BODYSTRUCTURE is malformed"]
    assert _body_fetches(server.connections[0]) == []
    assert account.last_synced_at == prior

    second = email_service.sync_now(db_session, user.id, connector=server.connector)

    assert second.errors == []
    assert _body_fetches(server.connections[1]) == ["1"]
    db_session.refresh(row)
    assert [(tmp_path / path).read_bytes() for path in row.attachment_paths] == [b"%PDF-1.4 known"]
    assert account.last_synced_at is not None
    assert account.last_synced_at > prior


def _copy(server: FakeImapServer, uid: int, *, file: bytes | None, cc: str | None) -> None:
    """One mailbox copy of the same mail, optionally carrying a PDF."""
    message = EmailMessage()
    message["From"] = "vendor@example.com"
    message["To"] = "sender@gssg.ae"
    if cc:
        message["Cc"] = cc
    message["Subject"] = f"Copy {uid}"
    message["Message-ID"] = "<copies@example.com>"
    message.set_content("Same mail, another copy")
    if file is not None:
        message.add_attachment(file, maintype="application", subtype="pdf", filename="file.pdf")
    server.add_message("INBOX", message.as_bytes(), internal_date=datetime.now(UTC), uid=uid)


@pytest.mark.parametrize(
    ("known", "files", "backlog", "passes"),
    [
        # A plain first copy, then a later copy with the file.
        (False, [None, b"%PDF-1.4 later"], 0, 1),
        (True, [None, b"%PDF-1.4 later"], 0, 1),
        # The download budget is spent on unseen mail, so the file waits a pass.
        (False, [None, b"%PDF-1.4 later"], 49, 2),
        # Both copies carry a file: the first copy stays authoritative.
        (False, [b"%PDF-1.4 first", b"%PDF-1.4 later"], 0, 1),
        # An over-cap copy does not hide a saveable later copy.
        (False, [b"x" * 33, b"%PDF-1.4 later"], 0, 1),
        (True, [b"x" * 33, b"%PDF-1.4 later"], 0, 2),
    ],
)
def test_sync_saves_the_file_from_another_copy_of_the_same_mail(
    known: bool,
    files: list[bytes | None],
    backlog: int,
    passes: int,
    db_session: Session,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    monkeypatch.setattr(email_service, "EMAIL_ATTACHMENT_MAX_BYTES", 32)
    # Each copy arrives on its own header page.
    monkeypatch.setattr(email_service, "HEADER_FETCH_CHUNK", 1)
    user = _user(db_session, email="copies@test.ae")
    account = _account(db_session, user)
    prior = datetime.now(UTC).replace(tzinfo=None) - timedelta(days=1)
    account.last_synced_at = prior
    if known:
        _email_entry(
            db_session,
            owner_user_id=user.id,
            subject="Known copies",
            tags=["email", "msgid:copies@example.com"],
            message_id="<copies@example.com>",
        )
    db_session.commit()
    server = FakeImapServer()
    server.add_folder("INBOX")
    server.add_folder("Sent")
    _plain_backlog(server, "INBOX", range(1, backlog + 1), sender="vendor@example.com")
    last = backlog + len(files)
    for uid, file in enumerate(files, start=backlog + 1):
        # Only the last copy names the Cc recipient.
        _copy(server, uid, file=file, cc="copy@example.com" if uid == last else None)

    for sync_pass in range(1, passes + 1):
        result = email_service.sync_now(db_session, user.id, connector=server.connector)
        assert len(_downloaded_uids(server.connections[-1])) <= email_service.PER_SYNC_FETCH_LIMIT
        if sync_pass < passes:
            assert result.errors
            assert account.last_synced_at == prior
    assert result.errors == []
    assert account.last_synced_at is not None
    assert account.last_synced_at > prior

    def state() -> tuple[object, ...]:
        row = db_session.execute(
            select(LedgerEntry).where(LedgerEntry.message_id == "<copies@example.com>")
        ).scalar_one()
        folder = tmp_path / "ledger_attachments" / str(row.id)
        return (
            db_session.execute(select(LedgerEntry.id)).scalars().all(),
            row.subject,
            row.cc_recipients,
            [(tmp_path / path).read_bytes() for path in row.attachment_paths],
            [path.read_bytes() for path in folder.iterdir()] if folder.exists() else [],
            db_session.execute(select(ScanInbox.ledger_entry_id)).scalars().all(),
            row.id,
        )

    settled = state()
    repeat = email_service.sync_now(db_session, user.id, connector=server.connector)

    assert (repeat.imported, repeat.errors) == (0, [])
    assert _body_fetches(server.connections[-1]) == []
    assert state() == settled
    entry_ids, subject, cc, saved, on_disk, queued, row_id = settled
    assert len(entry_ids) == backlog + 1
    assert subject == ("Known copies" if known else f"Copy {backlog + 1}")
    expected = next(file for file in files if file is not None and len(file) <= 32)
    assert saved == on_disk == [expected]
    assert queued == [row_id]
    # A later copy's headers still fill the row's empty fields.
    assert cc == [{"name": "", "address": "copy@example.com"}]


def _reporting_uid_validity(
    monkeypatch: pytest.MonkeyPatch, server: FakeImapServer, reported: list[bytes | None]
) -> Callable[[EmailAccount], FakeImapConnection]:
    """A connector whose INBOX SELECT reports *reported* as UIDVALIDITY data."""

    def connector(fake_account: EmailAccount) -> FakeImapConnection:
        connection = server.connector(fake_account)
        real_response = connection.response

        def response(code: str) -> ImapResponse:
            real = real_response(code)
            return (code, [*reported]) if connection.selected_folder == "INBOX" else real

        monkeypatch.setattr(connection, "response", response)
        return connection

    return connector


@pytest.mark.parametrize(
    ("recreate", "reported"),
    [
        # The same folder generation: UID 1 is still the over-cap copy.
        (False, None),
        # The folder is recreated or restored, and UID 1 is now a saveable copy.
        (True, None),
        # A missing, zero, malformed or ambiguous UIDVALIDITY trusts no rejection,
        # even one that reads as the old generation.
        (True, [None]),
        (True, [b"0"]),
        (True, [b"01"]),
        (True, [b"4294967296"]),
        (True, [b"1", b"1"]),
    ],
)
def test_sync_trusts_a_rejected_file_only_within_its_folder_generation(
    recreate: bool,
    reported: list[bytes | None] | None,
    db_session: Session,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    monkeypatch.setattr(email_service, "EMAIL_ATTACHMENT_MAX_BYTES", 32)
    user = _user(db_session, email="generations@test.ae")
    account = _account(db_session, user)
    account.last_synced_at = datetime.now(UTC).replace(tzinfo=None) - timedelta(days=1)
    server = FakeImapServer()
    server.add_folder("INBOX")
    server.add_folder("Sent")
    row = _known_with_file(
        db_session,
        server,
        owner_user_id=user.id,
        uid=1,
        data=b"x" * 33,
        filename="oversize.pdf",
    )
    # Another folder's rejection stands whatever happens to the Inbox.
    _known_with_file(
        db_session,
        server,
        owner_user_id=user.id,
        uid=5,
        data=b"x" * 33,
        filename="oversize.pdf",
        folder="INBOX/Archive",
    )
    db_session.commit()

    first = email_service.sync_now(db_session, user.id, connector=server.connector)

    assert first.errors == []
    assert _downloaded_uids(server.connections[0]) == [1, 5]

    if recreate:
        server.add_folder("INBOX")
        restored = EmailMessage()
        restored["From"] = "vendor@example.com"
        restored["To"] = "sender@gssg.ae"
        restored["Subject"] = row.subject
        restored["Message-ID"] = row.message_id
        restored.set_content("File attached")
        restored.add_attachment(
            b"%PDF-1.4 restored", maintype="application", subtype="pdf", filename="restored.pdf"
        )
        server.add_message("INBOX", restored.as_bytes(), internal_date=datetime.now(UTC), uid=1)
    connector = (
        server.connector
        if reported is None
        else _reporting_uid_validity(monkeypatch, server, reported)
    )
    second = email_service.sync_now(db_session, user.id, connector=connector)
    repeat = email_service.sync_now(db_session, user.id, connector=server.connector)

    assert (second.imported, second.errors) == (0, [])
    assert _downloaded_uids(server.connections[1]) == ([1] if recreate else [])
    assert (repeat.imported, repeat.errors) == (0, [])
    assert _body_fetches(server.connections[2]) == []
    db_session.refresh(row)
    expected = [b"%PDF-1.4 restored"] if recreate else []
    folder = tmp_path / "ledger_attachments" / str(row.id)
    assert [(tmp_path / path).read_bytes() for path in row.attachment_paths] == expected
    assert ([path.read_bytes() for path in folder.iterdir()] if folder.exists() else []) == expected
    assert db_session.scalars(select(ScanInbox.ledger_entry_id)).all() == (
        [row.id] if recreate else []
    )
    assert len(db_session.scalars(select(LedgerEntry.id)).all()) == 2


def test_sync_without_a_folder_generation_tries_every_copy_and_remembers_nothing(
    db_session: Session,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    monkeypatch.setattr(email_service, "EMAIL_ATTACHMENT_MAX_BYTES", 32)
    monkeypatch.setattr(email_service, "HEADER_FETCH_CHUNK", 1)
    user = _user(db_session, email="no-generation@test.ae")
    account = _account(db_session, user)
    prior = datetime.now(UTC).replace(tzinfo=None) - timedelta(days=1)
    account.last_synced_at = prior
    _email_entry(
        db_session,
        owner_user_id=user.id,
        subject="Known copies",
        tags=["email", "msgid:copies@example.com"],
        message_id="<copies@example.com>",
    )
    server = FakeImapServer()
    server.add_folder("INBOX")
    server.add_folder("Sent")
    _copy(server, 1, file=b"x" * 33, cc=None)
    _copy(server, 2, file=b"%PDF-1.4 later", cc=None)
    oversize = _known_with_file(
        db_session,
        server,
        owner_user_id=user.id,
        uid=3,
        data=b"x" * 33,
        filename="oversize.pdf",
    )
    db_session.commit()
    connector = _reporting_uid_validity(monkeypatch, server, [None])

    first = email_service.sync_now(db_session, user.id, connector=connector)

    # The over-cap copy does not hold back the later copy with a saveable file.
    assert (first.imported, first.errors) == (0, [])
    assert _downloaded_uids(server.connections[0]) == [1, 2, 3]
    assert account.last_synced_at is not None
    assert account.last_synced_at > prior

    repeat = email_service.sync_now(db_session, user.id, connector=connector)

    # Nothing was remembered, so only the still-missing over-cap file is checked again.
    assert (repeat.imported, repeat.errors) == (0, [])
    assert _downloaded_uids(server.connections[1]) == [3]
    row = db_session.execute(
        select(LedgerEntry).where(LedgerEntry.message_id == "<copies@example.com>")
    ).scalar_one()
    folder = tmp_path / "ledger_attachments" / str(row.id)
    assert [(tmp_path / path).read_bytes() for path in row.attachment_paths] == [b"%PDF-1.4 later"]
    assert [path.read_bytes() for path in folder.iterdir()] == [b"%PDF-1.4 later"]
    assert db_session.scalars(select(ScanInbox.ledger_entry_id)).all() == [row.id]
    db_session.refresh(oversize)
    assert oversize.attachment_paths == []
    assert len(db_session.scalars(select(LedgerEntry.id)).all()) == 2


@pytest.mark.parametrize("same_mail", [False, True])
def test_sync_without_a_folder_generation_reaches_a_file_behind_a_pass_of_rejected_ones(
    same_mail: bool,
    db_session: Session,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    monkeypatch.setattr(email_service, "EMAIL_ATTACHMENT_MAX_BYTES", 32)
    user = _user(db_session, email="rejected-backlog@test.ae")
    account = _account(db_session, user)
    prior = datetime.now(UTC).replace(tzinfo=None) - timedelta(days=1)
    account.last_synced_at = prior
    server = FakeImapServer()
    server.add_folder("INBOX")
    server.add_folder("Sent")
    limit = email_service.PER_SYNC_FETCH_LIMIT
    # A full pass of over-cap files, then one saveable file: copies of one
    # known mail, or one file each for as many known rows.
    if same_mail:
        row = _email_entry(
            db_session,
            owner_user_id=user.id,
            subject="Known copies",
            tags=["email", "msgid:copies@example.com"],
            message_id="<copies@example.com>",
        )
        for uid in range(1, limit + 1):
            _copy(server, uid, file=b"x" * 33, cc=None)
        _copy(server, limit + 1, file=b"%PDF-1.4 tail", cc=None)
    else:
        for uid in range(1, limit + 1):
            _known_with_file(
                db_session,
                server,
                owner_user_id=user.id,
                uid=uid,
                data=b"x" * 33,
                filename="oversize.pdf",
            )
        row = _known_with_file(
            db_session,
            server,
            owner_user_id=user.id,
            uid=limit + 1,
            data=b"%PDF-1.4 tail",
            filename="tail.pdf",
        )
    db_session.commit()
    entry_ids = db_session.scalars(select(LedgerEntry.id)).all()
    connector = _reporting_uid_validity(monkeypatch, server, [None])

    def state() -> tuple[object, ...]:
        db_session.refresh(row)
        folder = tmp_path / "ledger_attachments" / str(row.id)
        return (
            db_session.scalars(select(LedgerEntry.id)).all(),
            [(tmp_path / path).read_bytes() for path in row.attachment_paths],
            [path.read_bytes() for path in folder.iterdir()] if folder.exists() else [],
            db_session.scalars(select(ScanInbox.ledger_entry_id)).all(),
        )

    first = email_service.sync_now(db_session, user.id, connector=connector)

    assert first.errors == ["INBOX: fetch limit hit (1 pending)"]
    assert _downloaded_uids(server.connections[0]) == list(range(1, limit + 1))
    assert state() == (entry_ids, [], [], [])

    second = email_service.sync_now(db_session, user.id, connector=connector)

    # The next pass starts after the rejected files already tried.
    tail = [b"%PDF-1.4 tail"]
    assert state() == (entry_ids, tail, tail, [row.id])
    assert len(_downloaded_uids(server.connections[1])) == limit
    assert limit + 1 in _downloaded_uids(server.connections[1])
    # One rejected file was left for a later pass, so the watermark holds.
    assert second.errors == ["INBOX: fetch limit hit (1 pending)"]
    assert account.last_synced_at == prior

    # The server now reports a valid UIDVALIDITY.
    third = email_service.sync_now(db_session, user.id, connector=server.connector)
    repeat = email_service.sync_now(db_session, user.id, connector=server.connector)

    assert (third.imported, third.errors) == (0, [])
    assert account.last_synced_at is not None
    assert account.last_synced_at > prior
    assert _downloaded_uids(server.connections[2]) == (
        [] if same_mail else list(range(1, limit + 1))
    )
    assert (repeat.imported, repeat.errors) == (0, [])
    assert _body_fetches(server.connections[3]) == []
    assert state() == (entry_ids, tail, tail, [row.id])
