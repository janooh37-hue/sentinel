"""Email accounts, IMAP sync, draft creation, and sent-mail reconciliation.

``sync_now()`` connects to one owner's configured IMAP server, fetches inbox
and sent-folder messages since the last successful sync, and inserts one
``LedgerEntry`` per message. The full canonical Message-ID (or its SHA-256 digest
for long IDs) is owner-scoped so re-running sync is idempotent.

Direction inference:
    INBOX folder      → incoming
    Sent folder       → outgoing
    Anything else     → internal

Counterparty is the From: address (incoming) or first To: address (outgoing).
Subject is mapped 1:1. Body is converted to HTML for ``notes_html`` (text
emails get ``<pre>`` wrapping; HTML emails are inserted as-is).
"""

from __future__ import annotations

import base64
import email as stdlib_email
import hashlib
import imaplib
import json
import logging
import re
import ssl
import threading
import time
from collections.abc import Callable, Sequence
from contextlib import suppress
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, timedelta
from email.header import decode_header, make_header
from email.message import EmailMessage, Message
from email.utils import formatdate, getaddresses, make_msgid, parsedate_to_datetime, quote
from itertools import batched, takewhile
from pathlib import Path
from typing import Final, Protocol

import nh3
from sqlalchemy import and_, or_, select, text
from sqlalchemy.orm import Session
from sqlalchemy.sql.elements import TextClause

from app.api.errors import NotFoundError
from app.config import get_settings
from app.core import crypto
from app.core.subject import normalise_subject
from app.db.models import AppSetting, Book, EmailAccount, LedgerEntry, User
from app.schemas.email import (
    EmailAccountUpsert,
    EmailSyncResult,
    EmailSyncStatus,
    HandoffAttachment,
)
from app.services import book_service, correspondence_service, ledger_service

# Keep in sync with BOOK_REF_SOURCE in frontend/src/lib/smartLinks.ts.
_BOOK_REF_RE = re.compile(r"\b(?:GS|HR|NAT|INV|SC|VF|VA|\d{1,2})-\d{3,4}\b")
_THREAD_MSG_ID_RE: Final[re.Pattern[str]] = re.compile(r"<[^<>\s]+>")

log = logging.getLogger(__name__)

type ImapStatus = str | bytes
type ImapData = Sequence[bytes | None]
type ImapResponse = tuple[ImapStatus, ImapData]
type ImapFetchItem = bytes | tuple[bytes, bytes] | None
type ImapFetchResponse = tuple[ImapStatus, Sequence[ImapFetchItem]]


class ImapConnection(Protocol):
    def noop(self) -> ImapResponse: ...

    def list(self) -> ImapFetchResponse: ...

    def select(self, mailbox: str, readonly: bool = False) -> ImapResponse: ...

    def response(self, code: str) -> ImapResponse: ...

    def uid(self, command: str, *args: str) -> ImapFetchResponse: ...

    def append(
        self,
        mailbox: str,
        flags: str,
        date_time: str,
        message: bytes,
    ) -> ImapResponse: ...

    def create(self, mailbox: str) -> ImapResponse: ...

    def logout(self) -> ImapFetchResponse: ...


type Connector = Callable[[EmailAccount], ImapConnection]

HANDOFF_TAG: Final[str] = "outlook-pending"
HANDOFF_UNACKED_TAG: Final[str] = "outlook-unacked"
STALE_TAG: Final[str] = "outlook-stale"
HANDOFF_HEADER: Final[str] = "X-GSSG-Handoff"

HANDOFF_ERR_AUTH_FAILED: Final[str] = "EMAIL_HANDOFF_AUTH_FAILED"
HANDOFF_ERR_CONNECT_FAILED: Final[str] = "EMAIL_HANDOFF_CONNECT_FAILED"
HANDOFF_ERR_FOLDER_UNAVAILABLE: Final[str] = "EMAIL_HANDOFF_FOLDER_UNAVAILABLE"
HANDOFF_ERR_QUOTA_EXCEEDED: Final[str] = "EMAIL_HANDOFF_QUOTA_EXCEEDED"
HANDOFF_ERR_MESSAGE_TOO_LARGE: Final[str] = "EMAIL_HANDOFF_MESSAGE_TOO_LARGE"
HANDOFF_ERR_REJECTED: Final[str] = "EMAIL_HANDOFF_REJECTED"
HANDOFF_ERR_UNCERTAIN: Final[str] = "EMAIL_HANDOFF_UNCERTAIN"
HANDOFF_ERR_LOCAL_SAVE_FAILED: Final[str] = "EMAIL_HANDOFF_LOCAL_SAVE_FAILED"

_HANDOFF_ERROR_MESSAGES: Final[dict[str, str]] = {
    HANDOFF_ERR_AUTH_FAILED: (
        "Could not sign in to your mailbox. Check your email password in "
        "Settings > Email integration and try again."
    ),
    HANDOFF_ERR_CONNECT_FAILED: (
        "Could not connect to the mail server. Check your network connection and try again."
    ),
    HANDOFF_ERR_FOLDER_UNAVAILABLE: (
        "Could not access the configured Drafts folder. Check the Drafts folder name in "
        "Settings > Email integration and try again."
    ),
    HANDOFF_ERR_QUOTA_EXCEEDED: ("Your mailbox is full. Free up space in Outlook and try again."),
    HANDOFF_ERR_MESSAGE_TOO_LARGE: (
        "This draft is too large for your mail server. Remove or reduce attachments and try again."
    ),
    HANDOFF_ERR_REJECTED: (
        "The mail server rejected the draft. Wait a moment and try again, or check your "
        "mailbox settings."
    ),
    HANDOFF_ERR_UNCERTAIN: (
        "Could not confirm whether the draft reached Outlook. Check your Outlook Drafts "
        "folder before trying again."
    ),
    HANDOFF_ERR_LOCAL_SAVE_FAILED: (
        "The draft could not be saved in Sentinel. Nothing was uploaded to Outlook. Try again."
    ),
}

_IMAP_QUOTED_RE: Final[re.Pattern[str]] = re.compile(r'^"(?:[^"\\]|\\.)*"$')
_IMAP_NON_ASTRING_CHAR_RE: Final[re.Pattern[str]] = re.compile(r'[(){ \x00-\x1f\x7f%*\\"]')
_APPENDLIMIT_CAP_RE: Final[re.Pattern[str]] = re.compile(r"APPENDLIMIT=([0-9]{1,10})")
# Capture stdlib exception classes at import time so tests that monkeypatch
# ``imaplib.IMAP4`` to block live network calls do not break isinstance checks.
_IMAP_ERROR: Final[type[Exception]] = imaplib.IMAP4.error
_IMAP_ABORT: Final[type[Exception]] = imaplib.IMAP4.abort
_IMAP_READONLY: Final[type[Exception]] = imaplib.IMAP4.readonly


class HandoffValidationError(ValueError):
    """The handoff request cannot be fulfilled as submitted."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


class HandoffDeliveryError(RuntimeError):
    """The configured Drafts folder could not accept or record the prepared message."""

    def __init__(
        self,
        message: str,
        *,
        code: str = HANDOFF_ERR_REJECTED,
        http_status: int = 502,
        uncertain: bool = False,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.http_status = http_status
        self.uncertain = uncertain


def _handoff_error(
    code: str,
    *,
    http_status: int = 502,
    uncertain: bool = False,
) -> HandoffDeliveryError:
    return HandoffDeliveryError(
        _HANDOFF_ERROR_MESSAGES[code],
        code=code,
        http_status=http_status,
        uncertain=uncertain,
    )


# Serialise IMAP sync runs across ALL users: a manual POST /email/sync and the
# scheduled tick must never overlap (concurrent IMAP fetch + per-row commits race
# on SQLite). NOTE (Phase 3): this is GLOBAL, so one user's sync briefly blocks
# another's — acceptable for the small HR team (syncs are short; a refused manual
# sync raises SyncInProgressError → the UI retries on the next poll). Do not
# re-architect into per-account locks unless syncs visibly queue.
_SYNC_LOCK = threading.Lock()


class SyncInProgressError(RuntimeError):
    """Raised when a sync is requested while another sync holds the lock."""


# ─── Email attachments ──────────────────────────────────────────────────────

# Wider than ledger_service.ALLOWED_DOC_EXTS — emails routinely carry common
# Office and archive types. Executables are excluded.
EMAIL_ATTACHMENT_ALLOWED_EXTS: Final[frozenset[str]] = frozenset(
    {
        ".pdf",
        ".png",
        ".jpg",
        ".jpeg",
        ".gif",
        ".webp",
        ".svg",
        ".bmp",
        ".heic",
        ".docx",
        ".doc",
        ".xlsx",
        ".xls",
        ".pptx",
        ".ppt",
        ".odt",
        ".ods",
        ".txt",
        ".csv",
        ".rtf",
        ".md",
        ".zip",
        ".7z",
        ".rar",
        ".tar",
        ".gz",
        ".tgz",
        ".eml",
        ".msg",
        ".ics",
        ".vcf",
        ".html",
        ".htm",
        ".xml",
        ".json",
    }
)
EMAIL_ATTACHMENT_MAX_BYTES: Final[int] = 25 * 1024 * 1024  # 25 MiB


# Inbound email HTML is rendered in the ledger UI — sanitise it before storing
# to ``notes_html`` so a hostile sender can't land stored XSS. nh3 (ammonia,
# rust) drops <script>/<style>, event handlers, and javascript:/data: URLs while
# keeping common formatting, links, and images.
_ALLOWED_HTML_TAGS: Final[set[str]] = nh3.ALLOWED_TAGS | {
    "img",
    "span",
    "div",
    "pre",
    "table",
    "thead",
    "tbody",
    "tr",
    "td",
    "th",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "hr",
    "font",
}
_ALLOWED_HTML_ATTRS: Final[dict[str, set[str]]] = {
    **nh3.ALLOWED_ATTRIBUTES,
    "img": {"src", "alt", "title", "width", "height"},
    "*": {"style", "align", "dir"},
}
# ``cid:`` keeps Outlook inline images working (resolved via inline_images map);
# ``data:`` allows inlined image payloads. ``javascript:``/``vbscript:`` excluded.
_ALLOWED_URL_SCHEMES: Final[set[str]] = {"http", "https", "mailto", "cid", "data"}


def _sanitize_html(raw: str) -> str:
    """Strip scripts/handlers/unsafe URLs from inbound email HTML."""
    return nh3.clean(
        raw,
        tags=_ALLOWED_HTML_TAGS,
        attributes=_ALLOWED_HTML_ATTRS,
        url_schemes=_ALLOWED_URL_SCHEMES,
    )


# Unicode bidi-control, zero-width and BOM codepoints — stripped explicitly so
# a malicious attachment name can't display-spoof (e.g. U+202E RIGHT-TO-LEFT
# OVERRIDE) even if the alnum allow-list below is ever widened.
_BIDI_ZW = "".join(
    chr(cp)
    for cp in (
        *range(0x200B, 0x2010),  # ZWSP..RLM (U+200B..U+200F)
        *range(0x202A, 0x202F),  # LRE..RLO (U+202A..U+202E)
        *range(0x2066, 0x206A),  # isolates (U+2066..U+2069)
        0xFEFF,  # BOM / ZWNBSP
    )
)


def _safe_email_filename(raw: str) -> str:
    """Strip path separators and dangerous chars. Empty -> 'attachment'."""
    raw = "".join(c for c in raw if c not in _BIDI_ZW)
    cleaned = "".join(c for c in raw if c.isalnum() or c in "._- ()[]+").strip()
    if not cleaned or cleaned.startswith("."):
        return "attachment"
    return cleaned[:200]


def _save_email_attachment(entry_id: int, filename: str, data: bytes) -> str | None:
    """Write a single attachment under
    ``data_dir/ledger_attachments/<entry_id>/`` with collision-safe naming.

    Returns the path relative to ``data_dir`` (matches the ledger_attachments
    convention) or None when the part is rejected.
    """
    if len(data) == 0 or len(data) > EMAIL_ATTACHMENT_MAX_BYTES:
        return None
    safe = _safe_email_filename(filename)
    ext = Path(safe).suffix.lower()
    if ext not in EMAIL_ATTACHMENT_ALLOWED_EXTS:
        return None
    data_dir = get_settings().data_dir.resolve()
    target_dir = data_dir / "ledger_attachments" / str(entry_id)
    target_dir.mkdir(parents=True, exist_ok=True)
    dest = target_dir / safe
    n = 1
    while dest.exists():
        dest = target_dir / f"{Path(safe).stem}_{n}{ext}"
        n += 1
    dest.write_bytes(data)
    return dest.resolve().relative_to(data_dir).as_posix()


def _attachment_name(part: Message) -> str | None:
    """Decoded filename when a leaf part counts as a saved email attachment.

    That is every Content-Disposition: attachment part, and any non-text part
    with a filename (IONOS-style inline image attachments).
    """
    filename = part.get_filename()
    if not filename:
        return None
    disposition = (part.get_content_disposition() or "").lower()
    if disposition == "attachment" or not part.get_content_type().startswith("text/"):
        return _decode(filename) or None
    return None


def _extract_attachments(msg: Message) -> list[tuple[str, bytes, str | None]]:
    """Pull every part flagged Content-Disposition: attachment (and any
    inline non-text part with a filename — IONOS-style image attachments).

    Each tuple is ``(filename, raw_bytes, content_id_or_None)``. ``content_id``
    is stripped of the surrounding ``<>`` so callers can key a cid → path map
    directly off the value.
    """
    out: list[tuple[str, bytes, str | None]] = []
    for part in msg.walk():
        if part.is_multipart():
            continue
        filename = _attachment_name(part)
        if filename is None:
            continue
        payload = part.get_payload(decode=True)
        if not payload or not isinstance(payload, bytes):
            continue
        raw_cid = part.get("Content-ID")
        content_id = raw_cid.strip().strip("<>") if raw_cid else None
        out.append((filename, payload, content_id or None))
    return out


def _save_and_enqueue_attachments(
    db: Session,
    *,
    entry_id: int,
    msg: Message,
    direction: str,
    owner_user_id: int | None,
) -> tuple[list[str], dict[str, str]]:
    """Save every attachment of *msg* under the entry's folder and, for INCOMING
    mail, queue each real document attachment into the Scan Inbox (inline cid
    signature/logo images and non-document types are filtered inside
    ``enqueue_email_attachment``). Returns ``(saved_paths, cid_map)`` — the same
    pair the new-mail and backfill loops previously built inline."""
    from app.services import scan_inbox_service

    saved_paths: list[str] = []
    cid_map: dict[str, str] = {}
    for fname, blob, cid in _extract_attachments(msg):
        rel = _save_email_attachment(entry_id, fname, blob)
        if not rel:
            continue
        saved_paths.append(rel)
        if cid:
            cid_map[cid] = rel
        if direction == "incoming":
            scan_inbox_service.enqueue_email_attachment(
                db,
                ledger_entry_id=entry_id,
                owner_user_id=owner_user_id,
                rel_path=rel,
                filename=fname,
                data=blob,
                is_inline=cid is not None,
            )
    return saved_paths, cid_map


INITIAL_LOOKBACK_DAYS: Final[int] = 14
SIGNATURE_MARKER: Final[str] = "<!-- gssg-signature -->"


def _get_signature(db: Session) -> str:
    """Read the operator's HTML email signature from AppSetting."""
    row = db.execute(
        select(AppSetting).where(AppSetting.key == "settings.email_signature")
    ).scalar_one_or_none()
    if row is None:
        return ""
    try:
        value = json.loads(row.value)
    except (TypeError, ValueError):
        return ""
    return value if isinstance(value, str) else ""


def _apply_signature(html: str, signature: str) -> str:
    """Append ``signature`` wrapped in the marker comment when it isn't
    already present in ``html`` (idempotent on reply/forward)."""
    if not signature.strip():
        return html
    if SIGNATURE_MARKER in html:
        return html
    return (
        f"{html}{SIGNATURE_MARKER}<br><div data-gssg-signature>{signature}</div>{SIGNATURE_MARKER}"
    )


# Per-folder cap on full-message downloads. IMAP latency is ~100 ms RTT; even
# with bulk fetch a few hundred messages each carrying attachments will blow
# past the HTTP client timeout. Keep it tight — a backlog holds
# ``last_synced_at`` and the next run continues with the messages still unseen.
PER_SYNC_FETCH_LIMIT: Final[int] = 50
# Of those downloads, this many go to the oldest unseen messages when a folder
# has a backlog, so the newest mail stays timely without starving older mail.
OLDEST_UNSEEN_RESERVE: Final[int] = 10
# Number of full messages to bundle into a single IMAP FETCH command.
FETCH_CHUNK: Final[int] = 25
# Number of messages per lightweight header/BODYSTRUCTURE FETCH page.
HEADER_FETCH_CHUNK: Final[int] = 200
# Identity, recipient and thread headers: enough to deduplicate, backfill
# metadata, and decide whether a known message needs its body at all.
_SYNC_HEADER_FIELDS: Final[str] = "MESSAGE-ID DATE FROM SUBJECT TO CC IN-REPLY-TO REFERENCES"


# ─── Account CRUD ───────────────────────────────────────────────────────────


def get_account(db: Session, owner_user_id: int | None = None) -> EmailAccount | None:
    """Resolve an EmailAccount.

    Pass ``owner_user_id`` for every USER-FACING path — each user owns their own
    mailbox row. The owner-less branch (``owner_user_id is None``) is a fallback
    for **owner-agnostic internal callers only** (e.g. correspondence-log hooks
    that have no user context); it returns the lowest-id row so single-account
    installs still work. Do NOT call the owner-less form from an HTTP handler that
    has a ``current_user`` — that was the source of the multi-user send bug.
    """
    stmt = select(EmailAccount)
    if owner_user_id is not None:
        stmt = stmt.where(EmailAccount.owner_user_id == owner_user_id)
    else:
        stmt = stmt.order_by(EmailAccount.id.asc())
    return db.execute(stmt).scalars().first()


def upsert_account(
    db: Session, payload: EmailAccountUpsert, owner_user_id: int | None = None
) -> EmailAccount:
    existing = get_account(db, owner_user_id)
    now = datetime.now(UTC).replace(tzinfo=None)

    if existing is None:
        if not payload.password:
            raise ValueError("password is required when creating the email account")
        row = EmailAccount(
            email=payload.email,
            imap_host=payload.imap_host,
            imap_port=payload.imap_port,
            use_ssl=payload.use_ssl,
            username=payload.username,
            password_encrypted=crypto.encrypt(payload.password),
            smtp_host=payload.smtp_host,
            smtp_port=payload.smtp_port,
            smtp_use_tls=payload.smtp_use_tls,
            sent_folder=payload.sent_folder,
            drafts_folder=payload.drafts_folder,
            inbox_folder=payload.inbox_folder,
            enabled=payload.enabled,
            sync_interval_minutes=payload.sync_interval_minutes,
            linked_employee_id=payload.linked_employee_id,
            owner_user_id=owner_user_id,
            created_at=now,
        )
        db.add(row)
    else:
        existing.email = payload.email
        existing.imap_host = payload.imap_host
        existing.imap_port = payload.imap_port
        existing.use_ssl = payload.use_ssl
        existing.username = payload.username
        existing.smtp_host = payload.smtp_host
        existing.smtp_port = payload.smtp_port
        existing.smtp_use_tls = payload.smtp_use_tls
        existing.sent_folder = payload.sent_folder
        existing.drafts_folder = payload.drafts_folder
        existing.inbox_folder = payload.inbox_folder
        existing.enabled = payload.enabled
        existing.sync_interval_minutes = payload.sync_interval_minutes
        existing.linked_employee_id = payload.linked_employee_id
        if owner_user_id is not None:
            existing.owner_user_id = owner_user_id
        existing.updated_at = now
        if payload.password:
            existing.password_encrypted = crypto.encrypt(payload.password)
        row = existing

    db.commit()
    db.refresh(row)

    # Identity Phase 14: first employee to be linked auto-claims the admin
    # slot. Helper is idempotent — re-linking the same employee is a no-op.
    if row.linked_employee_id:
        # Local import avoids a circular dependency: identity_service imports
        # from app.db.models, which transitively touches email-shaped types.
        from app.services import identity_service

        identity_service.promote_to_admin_if_vacant(db, row.linked_employee_id)

    return row


def delete_account(db: Session, owner_user_id: int | None = None) -> None:
    existing = get_account(db, owner_user_id)
    if existing is None:
        return
    account_id = existing.id
    anchor = db.get(AppSetting, _initial_sync_key(account_id))
    if anchor is not None:
        db.delete(anchor)
    db.delete(existing)
    db.commit()
    _SYNC_MEMORY.pop(account_id, None)


# ─── Connection / test ──────────────────────────────────────────────────────

_SCHEDULED_CONNECT_BACKOFF_SECONDS: Final[float] = 0.25


class _TransientImapOpenError(ConnectionError):
    """Transport failed while opening IMAP, before attempting LOGIN."""


class EmailSyncConnectionError(RuntimeError):
    """A failed sync connection with a safe diagnostic, not the server reply."""

    def __init__(self, message: str, *, invalid_configuration: bool = False) -> None:
        super().__init__(message)
        self.invalid_configuration = invalid_configuration


def connect_imap(account: EmailAccount) -> ImapConnection:
    password = crypto.decrypt(account.password_encrypted)
    ctx = ssl.create_default_context() if account.use_ssl else None
    try:
        if ctx is not None:
            conn: imaplib.IMAP4 = imaplib.IMAP4_SSL(
                account.imap_host, account.imap_port, ssl_context=ctx, timeout=30
            )
        else:
            conn = imaplib.IMAP4(account.imap_host, account.imap_port, timeout=30)
    except _IMAP_ABORT as exc:
        # Only a closed greeting, never a timeout under the shared sync lock,
        # a malformed reply or an EOF during CAPABILITY or LOGIN.
        if exc.args == ("socket error: EOF",):
            raise _TransientImapOpenError("IMAP transport failed before login") from None
        raise
    # Rows saved before ``EmailAccountUpsert`` trimmed the username can still
    # carry a stray space; imaplib sends the user unquoted, so the server
    # rejects LOGIN with "BAD expected 1*ASTRING-CHAR".
    try:
        conn.login(account.username.strip(), password)
    except Exception:
        with suppress(Exception):
            conn.logout()
        raise
    return conn


def _sync_connection_error(exc: Exception) -> EmailSyncConnectionError:
    if isinstance(exc, _TransientImapOpenError):
        reason = "temporary IMAP transport failure before login"
    elif isinstance(exc, ssl.SSLCertVerificationError):
        reason = "IMAP certificate verification failed"
    elif isinstance(exc, ssl.SSLError):
        reason = "IMAP TLS negotiation failed"
    elif isinstance(exc, _IMAP_ERROR):
        reason = "IMAP login or protocol negotiation failed"
    elif isinstance(exc, ValueError):
        return EmailSyncConnectionError(
            "connect: mailbox configuration or stored credentials are invalid",
            invalid_configuration=True,
        )
    else:
        reason = "IMAP connection failed"
    return EmailSyncConnectionError(f"connect: {reason}")


def test_connection(
    account: EmailAccount,
    *,
    connector: Connector | None = None,
) -> None:
    """Raises on failure; returns None on success."""
    connect = connect_imap if connector is None else connector
    conn = connect(account)
    try:
        conn.noop()
    finally:
        with suppress(Exception):
            conn.logout()


# ─── Sync ───────────────────────────────────────────────────────────────────


def _decode(value: str | None) -> str:
    if not value:
        return ""
    try:
        return str(make_header(decode_header(value)))
    except Exception:
        return value


def first_email_address(value: str | None) -> str:
    """Return the bare email address from a To/From-style header.

    Falls back to the display name only when the parsed address is empty,
    so identical senders dedupe correctly across IONOS reply chains
    (where the display name varies, but the address doesn't).
    """
    if not value:
        return ""
    parsed = getaddresses([value])
    if not parsed:
        return ""
    name, addr = parsed[0]
    return addr or _decode(name) or ""


def _attachment_content_type(filename: str) -> tuple[str, str]:
    maintype, subtype = "application", "octet-stream"
    ext = Path(filename).suffix.lower()
    if ext in {".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"}:
        maintype = "image"
        subtype = ext.lstrip(".") if ext != ".jpg" else "jpeg"
    elif ext == ".pdf":
        subtype = "pdf"
    elif ext in {".txt", ".csv", ".md", ".html", ".htm"}:
        maintype = "text"
        subtype = "plain" if ext in {".txt", ".md", ".csv"} else "html"
    return maintype, subtype


def _plain_text(html: str) -> str:
    plain = re.sub(r"<br\s*/?>", "\n", html, flags=re.IGNORECASE)
    plain = re.sub(r"</p>", "\n\n", plain, flags=re.IGNORECASE)
    return re.sub(r"<[^>]+>", "", plain).strip() or " "


def _response_parts(result: ImapResponse) -> tuple[str, str]:
    status = result[0]
    if isinstance(status, bytes):
        status_text = status.decode("ascii", errors="ignore").strip().upper()
    else:
        status_text = str(status).strip().upper()
    chunks: list[str] = []
    for item in result[1] or ():
        if item is None:
            continue
        if isinstance(item, bytes):
            chunks.append(item.decode("utf-8", errors="replace"))
        else:
            chunks.append(str(item))
    return status_text, " ".join(chunks).strip()


def _encode_mutf7(value: str) -> str:
    """Encode a mailbox name in IMAP4rev1 modified UTF-7 (RFC 3501 §5.1.3)."""
    out: list[str] = []
    non_ascii: list[str] = []

    def _flush_non_ascii() -> None:
        if not non_ascii:
            return
        raw = "".join(non_ascii).encode("utf-16-be")
        b64 = base64.b64encode(raw).decode("ascii").rstrip("=").replace("/", ",")
        out.append(f"&{b64}-")
        non_ascii.clear()

    for ch in value:
        code = ord(ch)
        if 0x20 <= code <= 0x7E:
            _flush_non_ascii()
            out.append("&-" if ch == "&" else ch)
        else:
            non_ascii.append(ch)
    _flush_non_ascii()
    return "".join(out)


def _validate_drafts_folder(folder: str) -> None:
    """Reject empty or control-character mailbox names before touching IMAP."""
    if not folder or not folder.strip():
        raise _handoff_error(HANDOFF_ERR_FOLDER_UNAVAILABLE)
    if any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in folder):
        raise _handoff_error(HANDOFF_ERR_FOLDER_UNAVAILABLE)


def _format_imap_mailbox(folder: str, *, utf8_enabled: bool = False) -> str:
    """Format a mailbox name safely for Python 3.12 imaplib APPEND/CREATE."""
    _validate_drafts_folder(folder)
    already_quoted = bool(_IMAP_QUOTED_RE.fullmatch(folder))
    raw = _unquote(folder) if already_quoted else folder
    if not raw.strip():
        raise _handoff_error(HANDOFF_ERR_FOLDER_UNAVAILABLE)
    encoded = raw if (utf8_enabled or raw.isascii()) else _encode_mutf7(raw)
    if already_quoted and encoded == raw:
        return folder
    if (
        already_quoted
        or not encoded.isascii()
        or _IMAP_NON_ASTRING_CHAR_RE.search(encoded) is not None
    ):
        escaped = encoded.replace("\\", "\\\\").replace('"', '\\"')
        return f'"{escaped}"'
    return encoded


def _classify_connect_error(exc: Exception) -> str:
    if isinstance(exc, ValueError):
        return HANDOFF_ERR_AUTH_FAILED
    if isinstance(exc, (_IMAP_ABORT, TimeoutError, ssl.SSLError, OSError)):
        return HANDOFF_ERR_CONNECT_FAILED
    if isinstance(exc, _IMAP_ERROR):
        return HANDOFF_ERR_AUTH_FAILED
    detail = str(exc).lower()
    if any(token in detail for token in ("auth", "login", "credential", "password")):
        return HANDOFF_ERR_AUTH_FAILED
    return HANDOFF_ERR_CONNECT_FAILED


def _is_trycreate_refusal(status: str, detail: str) -> bool:
    return status == "NO" and detail.upper().startswith("[TRYCREATE]")


def _is_already_exists_refusal(status: str, detail: str) -> bool:
    return status == "NO" and detail.upper().startswith("[ALREADYEXISTS]")


def _is_missing_folder_refusal(status: str, detail: str) -> bool:
    return status == "NO" and detail.upper().startswith(("[TRYCREATE]", "[NONEXISTENT]"))


def _global_append_limit(conn: ImapConnection) -> int | None:
    """Parse RFC 7889 global ``APPENDLIMIT=<n>`` from connection capabilities.

    Absent, per-mailbox-only (bare ``APPENDLIMIT``), and malformed tokens
    return ``None`` so they never reject an upload.
    """
    raw_caps = getattr(conn, "capabilities", None)
    if not raw_caps or isinstance(raw_caps, (str, bytes)):
        return None
    try:
        tokens = list(raw_caps)
    except TypeError:
        return None
    for token in tokens:
        if isinstance(token, bytes):
            cap = token.decode("ascii", errors="replace").strip().upper()
        elif isinstance(token, str):
            cap = token.strip().upper()
        else:
            continue
        match = _APPENDLIMIT_CAP_RE.fullmatch(cap)
        if match is not None:
            limit = int(match.group(1))
            if limit <= 0xFFFFFFFF:
                return limit
    return None


def _imap_wire_size(raw_message: bytes) -> int:
    """Octet length after ``imaplib``'s LF/CR -> CRLF normalization."""
    # Each lone CR or LF grows by one octet; existing CRLF pairs do not.
    return (
        len(raw_message)
        + raw_message.count(b"\r")
        + raw_message.count(b"\n")
        - 2 * raw_message.count(b"\r\n")
    )


def _classify_append_refusal(status: str, detail: str) -> str:
    reason = detail.casefold()
    for code, signals in (
        (HANDOFF_ERR_MESSAGE_TOO_LARGE, ("[toobig]", "[appendlimit]", "too large", "too big")),
        (HANDOFF_ERR_QUOTA_EXCEEDED, ("quota", "mailbox full", "insufficient storage")),
        (HANDOFF_ERR_AUTH_FAILED, ("[authenticationfailed]", "invalid credentials")),
        (HANDOFF_ERR_FOLDER_UNAVAILABLE, ("[noperm]", "[read-only]", "permission denied")),
    ):
        if any(signal in reason for signal in signals):
            return code
    if _is_missing_folder_refusal(status, detail):
        return HANDOFF_ERR_FOLDER_UNAVAILABLE
    return HANDOFF_ERR_REJECTED


def _remove_saved_attachments(paths: list[str]) -> None:
    data_dir = get_settings().data_dir.resolve()
    parents: set[Path] = set()
    for rel_path in paths:
        path = (data_dir / rel_path).resolve()
        try:
            path.relative_to(data_dir)
        except ValueError:
            continue
        parents.add(path.parent)
        with suppress(OSError):
            path.unlink(missing_ok=True)
    for parent in parents:
        with suppress(OSError):
            parent.rmdir()


def _run_append(
    conn: ImapConnection,
    append_args: tuple[str, str, str, bytes],
) -> tuple[str, str]:
    """Execute one IMAP APPEND, separating definitive refusals from uncertain drops."""
    try:
        result = conn.append(*append_args)
    except _IMAP_READONLY as exc:
        raise _handoff_error(HANDOFF_ERR_FOLDER_UNAVAILABLE) from exc
    except (_IMAP_ABORT, TimeoutError, OSError, EOFError) as exc:
        raise _handoff_error(HANDOFF_ERR_UNCERTAIN, uncertain=True) from exc
    except _IMAP_ERROR as exc:
        detail = str(exc)
        raise _handoff_error(_classify_append_refusal("BAD", detail)) from exc
    except Exception as exc:
        raise _handoff_error(HANDOFF_ERR_UNCERTAIN, uncertain=True) from exc
    status, detail = _response_parts(result)
    if status not in {"OK", "NO", "BAD"}:
        raise _handoff_error(HANDOFF_ERR_UNCERTAIN, uncertain=True)
    return status, detail


def _append_draft(
    account: EmailAccount,
    message: EmailMessage,
    *,
    connector: Connector,
) -> None:
    folder_label = account.drafts_folder
    _validate_drafts_folder(folder_label)
    try:
        conn = connector(account)
    except Exception as exc:
        code = _classify_connect_error(exc)
        raise _handoff_error(code) from exc

    try:
        raw_message = message.as_bytes()
        append_limit = _global_append_limit(conn)
        if append_limit is not None and _imap_wire_size(raw_message) > append_limit:
            raise _handoff_error(HANDOFF_ERR_MESSAGE_TOO_LARGE)

        mailbox = _format_imap_mailbox(
            folder_label,
            utf8_enabled=bool(getattr(conn, "utf8_enabled", False)),
        )
        append_args = (
            mailbox,
            "(\\Draft)",
            imaplib.Time2Internaldate(time.time()),
            raw_message,
        )
        status, detail = _run_append(conn, append_args)
        if status == "OK":
            return

        if not _is_missing_folder_refusal(status, detail):
            code = _classify_append_refusal(status, detail)
            raise _handoff_error(code)

        # Definitive missing-folder refusal: attempt CREATE once, then APPEND once.
        try:
            create_status, create_detail = _response_parts(conn.create(mailbox))
        except (_IMAP_ABORT, TimeoutError, OSError, EOFError) as exc:
            raise _handoff_error(HANDOFF_ERR_CONNECT_FAILED) from exc
        except Exception as exc:
            raise _handoff_error(HANDOFF_ERR_FOLDER_UNAVAILABLE) from exc

        create_raced = _is_trycreate_refusal(status, detail) and _is_already_exists_refusal(
            create_status, create_detail
        )
        if create_status != "OK" and not create_raced:
            code = _classify_append_refusal(create_status, create_detail)
            if code == HANDOFF_ERR_REJECTED:
                code = HANDOFF_ERR_FOLDER_UNAVAILABLE
            raise _handoff_error(code)

        retry_status, retry_detail = _run_append(conn, append_args)
        if retry_status == "OK":
            return

        retry_code = _classify_append_refusal(retry_status, retry_detail)
        raise _handoff_error(retry_code)
    finally:
        with suppress(Exception):
            conn.logout()


def _build_handoff_message(
    *,
    from_email: str,
    to: list[str],
    cc: list[str],
    subject: str,
    final_html: str,
    message_id: str,
    handoff_id: int,
    in_reply_to: str | None,
    references: str | None,
    attachments: list[HandoffAttachment],
) -> EmailMessage:
    message = EmailMessage()
    message["From"] = from_email
    message["To"] = ", ".join(to)
    if cc:
        message["Cc"] = ", ".join(cc)
    message["Subject"] = subject
    message["Date"] = formatdate(localtime=True)
    message["Message-ID"] = message_id
    if in_reply_to:
        message["In-Reply-To"] = in_reply_to
    if references:
        message["References"] = references
    message[HANDOFF_HEADER] = str(handoff_id)
    message.set_content(_plain_text(final_html))
    message.add_alternative(final_html, subtype="html")
    for filename, _content_type, data in attachments:
        maintype, subtype = _attachment_content_type(filename)
        message.add_attachment(
            data,
            maintype=maintype,
            subtype=subtype,
            filename=_safe_email_filename(filename),
        )
    return message


def _acknowledge_handoff_draft(db: Session, entry: LedgerEntry) -> None:
    """Remove ``HANDOFF_UNACKED_TAG`` after positive IMAP ACK.

    Uses an atomic SQLite JSON update scoped to live rows so concurrent updates
    (e.g. starring) are preserved and already-reconciled rows are never touched.
    Bookkeeping failures never raise: the draft is already on Outlook and exact
    header/Message-ID reconciliation still works.
    """
    entry_id = entry.id
    try:
        db.execute(
            text(
                "UPDATE ledger_entries "
                "SET tags = COALESCE("
                "    (SELECT json_group_array(value) "
                "     FROM json_each(ledger_entries.tags) "
                "     WHERE value != :unacked_tag), "
                "    '[]'"
                ") "
                "WHERE id = :entry_id AND deleted_at IS NULL "
                "AND EXISTS ("
                "    SELECT 1 FROM json_each(ledger_entries.tags) "
                "    WHERE value = :unacked_tag"
                ")"
            ),
            {"entry_id": entry_id, "unacked_tag": HANDOFF_UNACKED_TAG},
        )
        db.commit()
        with suppress(Exception):
            db.refresh(entry)
    except Exception as exc:
        log.warning(
            "Post-ACK handoff bookkeeping failed for entry_id=%s (%s)",
            entry_id,
            type(exc).__name__,
        )
        with suppress(Exception):
            db.rollback()


def _cleanup_rejected_handoff(
    db: Session,
    *,
    entry_id: int,
    saved_paths: list[str],
) -> None:
    """Commit removal of a definitively rejected pending row before deleting files.

    Never raises so cleanup failures cannot mask the actionable delivery error.
    """
    deleted = False
    try:
        pending = db.get(LedgerEntry, entry_id, populate_existing=True)
        if pending is not None and pending.deleted_at is None:
            db.delete(pending)
            db.commit()
            deleted = True
    except Exception as exc:
        log.warning(
            "Rejected handoff cleanup failed for entry_id=%s (%s)",
            entry_id,
            type(exc).__name__,
        )
        with suppress(Exception):
            db.rollback()
    if deleted:
        _remove_saved_attachments(saved_paths)


def draft_outgoing(
    db: Session,
    *,
    owner_user_id: int,
    to: list[str],
    cc: list[str],
    subject: str,
    html: str,
    mode: str,
    related_book_id: int | None,
    related_employee_id: str | None,
    in_reply_to: str | None,
    references: str | None,
    use_signature: bool,
    attachments: list[HandoffAttachment],
    connector: Connector | None = None,
) -> LedgerEntry:
    """Persist a pending outgoing email and optionally append its IMAP draft."""
    connect = connect_imap if connector is None else connector
    if not to:
        raise HandoffValidationError(
            "EMAIL_RECIPIENT_REQUIRED", "at least one recipient is required"
        )
    if not subject.strip():
        raise HandoffValidationError("EMAIL_SUBJECT_REQUIRED", "subject is required")
    if mode not in {"mailto", "draft"}:
        raise HandoffValidationError("EMAIL_MODE_INVALID", "mode must be 'mailto' or 'draft'")

    account = get_account(db, owner_user_id=owner_user_id)
    if mode == "draft":
        if account is None or not account.enabled:
            raise HandoffValidationError(
                "EMAIL_MAILBOX_UNAVAILABLE", "no enabled mailbox configured"
            )
        _validate_drafts_folder(account.drafts_folder)

    account_domain = _domain_of(account.email) if account is not None else ""
    direction = "outgoing"
    if account_domain:
        recipient_domains = {_domain_of(address) for address in [*to, *cc] if address}
        if recipient_domains and recipient_domains == {account_domain}:
            direction = "internal"

    final_html = _sanitize_html(html)
    if mode == "draft" and use_signature:
        final_html = _apply_signature(final_html, _get_signature(db))

    new_message_id = make_msgid(domain=account_domain or None) if mode == "draft" else None
    tags = ["email", HANDOFF_TAG]
    if mode == "draft":
        tags.append(HANDOFF_UNACKED_TAG)
    if new_message_id is not None:
        tags.append(_msgid_tag(new_message_id))
    now = datetime.now(UTC).replace(tzinfo=None)

    entry = LedgerEntry(
        entry_date=date.today(),
        direction=direction,
        channel="email",
        counterparty=to[0][:255],
        subject=subject[:255],
        notes_html=final_html,
        tags=tags,
        attachment_paths=[],
        owner_user_id=owner_user_id,
        to_recipients=[{"name": "", "address": address} for address in to],
        cc_recipients=[{"name": "", "address": address} for address in cc],
        bcc_recipients=[],
        message_id=new_message_id,
        in_reply_to=in_reply_to,
        email_references=references,
        related_book_id=related_book_id,
        related_employee_id=related_employee_id,
        read_at=now,
    )

    # A pending ledger entry records the intent, not delivery. Persist its files
    # and correlation IDs before contacting Outlook, so even a lost APPEND reply
    # can be reconciled later from Sent. No SQLite writer spans network I/O.
    saved_paths: list[str] = []
    message: EmailMessage | None = None
    try:
        db.add(entry)
        db.flush()
        if mode == "draft":
            assert account is not None and new_message_id is not None
            message = _build_handoff_message(
                from_email=account.email,
                to=to,
                cc=cc,
                subject=subject,
                final_html=final_html,
                message_id=new_message_id,
                handoff_id=entry.id,
                in_reply_to=in_reply_to,
                references=references,
                attachments=attachments,
            )
        for filename, _content_type, data in attachments:
            path = _save_email_attachment(entry.id, filename, data)
            if path:
                saved_paths.append(path)
        entry.attachment_paths = saved_paths
        db.commit()
    except Exception as exc:
        db.rollback()
        _remove_saved_attachments(saved_paths)
        raise _handoff_error(HANDOFF_ERR_LOCAL_SAVE_FAILED, http_status=500) from exc

    if message is not None:
        assert account is not None
        try:
            _append_draft(account, message, connector=connect)
        except HandoffDeliveryError as exc:
            if not exc.uncertain:
                _cleanup_rejected_handoff(db, entry_id=entry.id, saved_paths=saved_paths)
            raise
        _acknowledge_handoff_draft(db, entry)
    return entry


def _tag_filter(tag: str, param: str, *, negate: bool = False) -> TextClause:
    keyword = "NOT EXISTS" if negate else "EXISTS"
    return text(
        f"{keyword} (SELECT 1 FROM json_each(ledger_entries.tags) WHERE json_each.value = :{param})"
    ).bindparams(**{param: tag})


def _live_pending_by_id(
    db: Session,
    *,
    entry_id: int,
    owner_user_id: int,
) -> LedgerEntry | None:
    pending = db.get(LedgerEntry, entry_id)
    if (
        pending is None
        or pending.deleted_at is not None
        or pending.owner_user_id != owner_user_id
        or HANDOFF_TAG not in (pending.tags or [])
    ):
        return None
    return pending


def _find_pending_match(
    db: Session,
    *,
    entry: LedgerEntry,
    msg: Message,
    owner_user_id: int,
) -> LedgerEntry | None:
    raw_handoff_id = msg.get(HANDOFF_HEADER)
    if raw_handoff_id:
        try:
            pending_id = int(str(raw_handoff_id).strip())
        except (TypeError, ValueError):
            pending_id = 0
        if pending_id > 0:
            pending = _live_pending_by_id(
                db,
                entry_id=pending_id,
                owner_user_id=owner_user_id,
            )
            if pending is not None:
                return pending

    raw_message_id = msg.get("Message-ID")
    if raw_message_id:
        message_id_tag = _msgid_tag(str(raw_message_id))
        canonical_id = str(raw_message_id).strip().strip("<>")
        pending = (
            db.execute(
                select(LedgerEntry)
                .where(
                    LedgerEntry.owner_user_id == owner_user_id,
                    LedgerEntry.channel == "email",
                    LedgerEntry.deleted_at.is_(None),
                    _tag_filter(HANDOFF_TAG, "handoff_exact_tag"),
                    or_(
                        LedgerEntry.message_id.in_((canonical_id, f"<{canonical_id}>")),
                        and_(
                            LedgerEntry.message_id.is_(None),
                            _tag_filter(message_id_tag, "handoff_msgid_tag"),
                        ),
                    ),
                )
                .order_by(LedgerEntry.created_at.asc(), LedgerEntry.id.asc())
                .limit(1)
            )
            .scalars()
            .first()
        )
        if pending is not None:
            return pending

    cutoff = entry.entry_date - timedelta(days=14)
    candidates = db.execute(
        select(LedgerEntry)
        .where(
            LedgerEntry.owner_user_id == owner_user_id,
            LedgerEntry.channel == "email",
            LedgerEntry.deleted_at.is_(None),
            LedgerEntry.entry_date >= cutoff,
            _tag_filter(HANDOFF_TAG, "handoff_fallback_tag"),
            _tag_filter(HANDOFF_UNACKED_TAG, "handoff_unacked_tag", negate=True),
        )
        .order_by(LedgerEntry.created_at.asc(), LedgerEntry.id.asc())
    ).scalars()
    sent_subject = normalise_subject(entry.subject)
    sent_recipients = {
        str(recipient.get("address", "")).strip().casefold()
        for recipient in (entry.to_recipients or [])
        if isinstance(recipient, dict) and recipient.get("address")
    }
    if not sent_subject or not sent_recipients:
        return None
    for pending in candidates:
        if normalise_subject(pending.subject) != sent_subject:
            continue
        pending_to = pending.to_recipients or []
        if not pending_to or not isinstance(pending_to[0], dict):
            continue
        first_address = str(pending_to[0].get("address", "")).strip().casefold()
        if first_address and first_address in sent_recipients:
            return pending
    return None


def _resolve_book(db: Session, entry: LedgerEntry, owner: User | None = None) -> Book | None:
    """The Record a sent mail is about — only one ``owner`` can open, so a ref in
    a subject never links (or auto-logs) a Record hidden from the sender."""
    book: Book | None = None
    if entry.related_book_id is not None:
        try:
            book = book_service.get_book(db, entry.related_book_id)
        except NotFoundError:
            return None
    else:
        for match in _BOOK_REF_RE.finditer(entry.subject.upper()):
            try:
                book = book_service.get_book_by_ref(db, match.group(0).upper())
                break
            except NotFoundError:
                continue
    if book is None or owner is None:
        return book
    # The list-surface rule, so General records link exactly as before.
    clause = book_service.user_visibility_clause(db, owner)
    if clause is None or db.scalar(select(Book.id).where(Book.id == book.id, clause)):
        return book
    return None


def reconcile_sent_entry(
    db: Session,
    *,
    entry: LedgerEntry,
    msg: Message,
    account: EmailAccount,
) -> None:
    """Merge a newly imported Sent row with its pending outgoing handoff."""
    owner_user_id = account.owner_user_id
    if (
        owner_user_id is None
        or entry.owner_user_id != owner_user_id
        or entry.channel != "email"
        or entry.direction not in {"outgoing", "internal"}
        or entry.deleted_at is not None
    ):
        return

    pending = _find_pending_match(
        db,
        entry=entry,
        msg=msg,
        owner_user_id=owner_user_id,
    )
    if pending is not None:
        if entry.related_book_id is None:
            entry.related_book_id = pending.related_book_id
        if entry.related_employee_id is None:
            entry.related_employee_id = pending.related_employee_id
        pending.deleted_at = datetime.now(UTC).replace(tzinfo=None)

    book = _resolve_book(db, entry, db.get(User, owner_user_id))
    if book is not None:
        if book.send_state == "unsent":
            book.send_state = "sent"
        if entry.related_book_id is None:
            entry.related_book_id = book.id
        if entry.related_employee_id is None:
            entry.related_employee_id = book.employee_id
        try:
            with db.begin_nested():
                correspondence_service.log_event(
                    db,
                    trigger="email_sent",
                    source_kind="sent_email",
                    source_book_id=book.id,
                    subject=entry.subject,
                    employee_id=book.employee_id,
                    submitter=account.email,
                    entry_date=entry.entry_date,
                    condition_fields={
                        "direction": entry.direction,
                        "category": book.category_id,
                    },
                )
        except Exception:
            log.warning(
                "correspondence auto-log failed for sent ledger entry id=%s",
                entry.id,
                exc_info=True,
            )

    db.commit()


def _parent_message_ids(entry: LedgerEntry) -> list[str]:
    """Every Message-ID this entry's In-Reply-To/References chain names.

    Both spellings are returned because ``LedgerEntry.message_id`` stores the raw
    header — ``draft_outgoing`` writes ``make_msgid()`` output (bracketed) and
    ``_build_entry`` writes the stripped ``Message-ID`` header as received.
    """
    chain = f"{entry.in_reply_to or ''} {entry.email_references or ''}"
    out: list[str] = []
    for token in _THREAD_MSG_ID_RE.findall(chain):
        out.append(token)
        out.append(token.strip("<>"))
    return list(dict.fromkeys(out))


def _thread_matched_book(db: Session, entry: LedgerEntry) -> Book | None:
    """The Book named by a live outgoing email in this reply owner's mailbox.

    Thread headers are correlation evidence only inside that owner's namespace.
    Subject/ref-number heuristics are deliberately NOT consulted — see
    docs/adr/0005-send-state-confirms-only-on-thread-match.md.
    """
    if (
        entry.channel != "email"
        or entry.direction not in {"incoming", "internal"}
        or entry.deleted_at is not None
    ):
        return None
    parents = _parent_message_ids(entry)
    if not parents:
        return None
    parent = (
        db.execute(
            select(LedgerEntry)
            .where(
                LedgerEntry.message_id.in_(parents),
                LedgerEntry.owner_user_id == entry.owner_user_id,
                LedgerEntry.channel == "email",
                LedgerEntry.deleted_at.is_(None),
                LedgerEntry.direction.in_(("outgoing", "internal")),
                LedgerEntry.related_book_id.is_not(None),
            )
            .order_by(LedgerEntry.id.desc())
            .limit(1)
        )
        .scalars()
        .first()
    )
    if parent is None or parent.related_book_id is None:
        return None
    try:
        return book_service.get_book(db, parent.related_book_id)
    except NotFoundError:
        return None


def _has_real_attachment(msg: Message) -> bool:
    """True when the message carries a non-inline, scannable file attachment."""
    from app.services import scan_inbox_service

    return any(
        cid is None and Path(fname).suffix.lower() in scan_inbox_service.SCANNABLE_EXTS
        for fname, _blob, cid in _extract_attachments(msg)
    )


def reconcile_incoming_reply(
    db: Session,
    *,
    entry: LedgerEntry,
    msg: Message,
    account: EmailAccount,
) -> None:
    """Confirm a Book's send state from a Threaded reply confirmation.

    Only a reply whose thread chain names one of our own outgoing Book handoffs AND
    that carries a real file attachment confirms. Weaker evidence (subject or
    ref-number only, or a thread match with no attachment) is left to the ordinary
    Scan Inbox triage, which parks it for a person.
    """
    if entry.owner_user_id != account.owner_user_id:
        return
    book = _thread_matched_book(db, entry)
    if book is None or not _has_real_attachment(msg):
        return
    book.send_state = "confirmed"
    db.commit()

    from app.services import scan_inbox_service

    scan_inbox_service.auto_file_email_reply(db, ledger_entry_id=entry.id, book_id=book.id)


def flag_stale_handoffs(db: Session, *, account: EmailAccount) -> None:
    """Flag pending outgoing handoffs older than 48 hours exactly once."""
    owner_user_id = account.owner_user_id
    if owner_user_id is None:
        return

    cutoff = datetime.now(UTC).replace(tzinfo=None) - timedelta(hours=48)
    stale_entries = (
        db.execute(
            select(LedgerEntry)
            .where(
                LedgerEntry.owner_user_id == owner_user_id,
                LedgerEntry.channel == "email",
                LedgerEntry.deleted_at.is_(None),
                LedgerEntry.created_at < cutoff,
                _tag_filter(HANDOFF_TAG, "stale_handoff_tag"),
                _tag_filter(STALE_TAG, "already_stale_tag", negate=True),
            )
            .order_by(LedgerEntry.created_at.asc(), LedgerEntry.id.asc())
        )
        .scalars()
        .all()
    )
    if not stale_entries:
        return

    today = date.today()
    for entry in stale_entries:
        ledger_service._upsert_flag(
            db,
            entry_id=entry.id,
            user_id=owner_user_id,
            due=today,
        )
        entry.tags = [*(entry.tags or []), STALE_TAG]
    db.commit()


def _all_addresses(value: str | None) -> list[str]:
    """Return every email address in a To/Cc/From header (no display names)."""
    if not value:
        return []
    return [addr for _, addr in getaddresses([value]) if addr]


def _recipient_list(value: str | None) -> list[dict[str, str]]:
    """Parse a To/Cc-style header into ``[{"name", "address"}]`` items.

    Display names are MIME-decoded; entries without an address are dropped so
    the JSON column only carries real recipients.
    """
    if not value:
        return []
    out: list[dict[str, str]] = []
    for raw_name, addr in getaddresses([value]):
        if not addr:
            continue
        out.append({"name": _decode(raw_name), "address": addr})
    return out


def _apply_recipient_backfill(row: LedgerEntry, msg: Message) -> bool:
    """Populate empty recipient/message-id columns on an already-imported row.

    Returns True when anything changed (so the caller knows to commit). Never
    overwrites already-populated columns — a re-sync is idempotent.
    """
    changed = False
    if not row.to_recipients:
        to = _recipient_list(msg.get("To"))
        if to:
            row.to_recipients = to
            changed = True
    if not row.cc_recipients:
        cc = _recipient_list(msg.get("Cc"))
        if cc:
            row.cc_recipients = cc
            changed = True
    if row.message_id is None:
        mid = (msg.get("Message-ID") or "").strip() or None
        if mid:
            row.message_id = mid
            changed = True
    if row.in_reply_to is None:
        irt = (msg.get("In-Reply-To") or "").strip() or None
        if irt:
            row.in_reply_to = irt
            changed = True
    if row.email_references is None:
        refs = (msg.get("References") or "").strip() or None
        if refs:
            row.email_references = refs
            changed = True
    return changed


def _domain_of(addr: str) -> str:
    if "@" not in addr:
        return ""
    return addr.rsplit("@", 1)[1].strip().lower()


def _is_internal(msg: Message, account_domain: str) -> bool:
    """An email is *internal* when every visible address (from, to, cc)
    lives in the operator's own domain (e.g. all @gssg.ae)."""
    if not account_domain:
        return False
    addresses = (
        _all_addresses(msg.get("From"))
        + _all_addresses(msg.get("To"))
        + _all_addresses(msg.get("Cc"))
    )
    if not addresses:
        return False
    return all(_domain_of(a) == account_domain for a in addresses)


def _extract_body(msg: Message) -> tuple[str, bool]:
    """Return (text, is_html). Prefers text/html, falls back to text/plain."""
    if msg.is_multipart():
        html_part: Message | None = None
        text_part: Message | None = None
        for part in msg.walk():
            ctype = part.get_content_type()
            if part.get_content_disposition() == "attachment":
                continue
            if ctype == "text/html" and html_part is None:
                html_part = part
            elif ctype == "text/plain" and text_part is None:
                text_part = part
        chosen = html_part or text_part
        if chosen is None:
            return "", False
        payload = chosen.get_payload(decode=True)
        if payload is None:
            return "", False
        if not isinstance(payload, bytes):
            raise TypeError("decoded email payload is not bytes")
        charset = chosen.get_content_charset() or "utf-8"
        try:
            text = payload.decode(charset, errors="replace")
        except (LookupError, UnicodeDecodeError):
            text = payload.decode("utf-8", errors="replace")
        return text, chosen.get_content_type() == "text/html"

    payload = msg.get_payload(decode=True)
    if payload is None:
        return "", False
    if not isinstance(payload, bytes):
        raise TypeError("decoded email payload is not bytes")
    charset = msg.get_content_charset() or "utf-8"
    try:
        text = payload.decode(charset, errors="replace")
    except (LookupError, UnicodeDecodeError):
        text = payload.decode("utf-8", errors="replace")
    return text, msg.get_content_type() == "text/html"


_MSG_ID_TAG_PREFIX = "msgid:"
_MSG_ID_DIGEST_TAG_PREFIX = "msgid-sha256:"


def _msgid_tag(msg_id: str) -> str:
    cleaned = msg_id.strip().strip("<>")
    if len(cleaned) >= 160:
        return f"{_MSG_ID_DIGEST_TAG_PREFIX}{hashlib.sha256(cleaned.encode()).hexdigest()}"
    return f"{_MSG_ID_TAG_PREFIX}{cleaned}"


def _existing_msgids(db: Session, owner_user_id: int | None) -> dict[str, int]:
    """Map verified message identities to live entries in this owner's mailbox.

    Pending Outlook drafts must still be imported from Sent before reconciliation.
    Prefer the full stored header; a legacy 160-character tag may be truncated
    and cannot authorize deduplication or backfill without that header.
    """
    rows = db.execute(
        select(LedgerEntry.id, LedgerEntry.message_id, LedgerEntry.tags)
        .where(LedgerEntry.owner_user_id == owner_user_id)
        .where(LedgerEntry.channel == "email")
        .where(LedgerEntry.deleted_at.is_(None))
        .where(_tag_filter(HANDOFF_TAG, "pending_handoff_tag", negate=True))
    ).all()
    out: dict[str, int] = {}
    for entry_id, message_id, tags in rows:
        if message_id:
            out[_msgid_tag(message_id)] = entry_id
            continue
        for tag in tags or []:
            if not isinstance(tag, str):
                continue
            if tag.startswith(_MSG_ID_DIGEST_TAG_PREFIX) or (
                tag.startswith(_MSG_ID_TAG_PREFIX)
                and len(tag.removeprefix(_MSG_ID_TAG_PREFIX)) < 160
            ):
                out[tag] = entry_id
    return out


# ─── Folder discovery (with subfolders) ─────────────────────────────────────

# IMAP LIST line shape: (flags) "delim" "name"   — names may be quoted or
# bare; delimiter is usually "/" on most servers and "." on some.
_LIST_PATTERN = re.compile(
    r"^\((?P<flags>[^)]*)\)\s+"
    r'(?P<delim>"(?:[^"\\]|\\.)*"|NIL|\S+)\s+'
    r'(?P<name>"(?:[^"\\]|\\.)*"|\S+)\s*$'
)


def _unquote(token: str) -> str:
    if token.startswith('"') and token.endswith('"'):
        return token[1:-1].replace('\\"', '"').replace("\\\\", "\\")
    return token


def _parse_list_line(line: str) -> tuple[str, str, str] | None:
    """Returns (name, flags_lower, delim) or None when the line isn't parseable."""
    m = _LIST_PATTERN.match(line.strip())
    if not m:
        return None
    name = _unquote(m.group("name"))
    delim = _unquote(m.group("delim"))
    if delim.upper() == "NIL":
        delim = ""
    return name, m.group("flags").lower(), delim


def _discover_folders(conn: ImapConnection, root: str) -> list[str]:
    """All selectable folders == ``root`` or under ``root``/<sub>.

    Tolerates servers where the delimiter is "." instead of "/". Skips any
    folder flagged ``\\Noselect`` (placeholder nodes). A refused, missing or
    malformed LIST raises so the caller tries ``root`` but holds the watermark.
    A valid listing with no matching folders gives ``[root]`` without an error.
    """
    data = _imap_ok(conn.list(), "LIST")
    matches: list[str] = []
    listed = False
    for raw in data:
        # imaplib uses [None] for a missing untagged LIST response and may
        # include an empty continuation after a literal mailbox name.
        if raw is None or raw == b"":
            continue
        line, literal = raw if isinstance(raw, tuple) else (raw, None)
        parsed = _parse_list_line(line.decode("utf-8", errors="replace"))
        if parsed is None:
            raise _ImapReplyError("LIST reply is malformed")
        name, flags, delim = parsed
        if literal is not None:
            if name != f"{{{len(literal)}}}":
                raise _ImapReplyError("LIST reply is malformed")
            name = literal.decode("utf-8", errors="replace")
        listed = True
        if "\\noselect" in flags:
            continue
        if name == root:
            matches.append(name)
            continue
        if delim and name.startswith(root + delim):
            matches.append(name)
    if not listed:
        raise _ImapReplyError("LIST reply is missing")
    # Stable order: root first, then LIST order for its descendants.
    seen: set[str] = set()
    out: list[str] = []
    if root in matches:
        out.append(root)
        seen.add(root)
    for n in matches:
        if n in seen:
            continue
        seen.add(n)
        out.append(n)
    return out or [root]


# ─── Folder sync by stable UID ──────────────────────────────────────────────

# Parsed IMAP data: atoms, strings and literals are bytes, NIL is None.
type _ImapValue = bytes | list[_ImapValue] | None
type _FetchRecord = dict[bytes, _ImapValue]

_IMAP_QUOTED_BYTES_RE: Final[re.Pattern[bytes]] = re.compile(rb'"((?:[^"\\]|\\.)*)"')
_IMAP_QUOTED_ESCAPE_RE: Final[re.Pattern[bytes]] = re.compile(rb"\\(.)")
# An atom may carry a bracketed section such as ``BODY[HEADER.FIELDS (DATE)]``.
_IMAP_ATOM_RE: Final[re.Pattern[bytes]] = re.compile(rb'(?:[^\s()"{\[]|\[[^\]]*\])+')
_SYNC_HEADER_KEY: Final[bytes] = b"BODY[HEADER.FIELDS"
_SYNC_BODY_KEY: Final[bytes] = b"BODY[]"


class _ImapReplyError(RuntimeError):
    """A refused or malformed IMAP reply on a session that is still usable."""


def _imap_ok(result: ImapFetchResponse, command: str) -> Sequence[ImapFetchItem]:
    status, data = result
    if isinstance(status, bytes):
        status = status.decode("ascii", errors="ignore")
    status = status.strip().upper()
    if status != "OK":
        detail = b" ".join(item for item in data if isinstance(item, bytes))
        raise _ImapReplyError(f"{command} {status}: {detail.decode('utf-8', errors='replace')}")
    return data


def _parse_imap_data(data: Sequence[ImapFetchItem]) -> list[_ImapValue]:
    """Parse imaplib's untagged FETCH data into nested lists.

    imaplib splits each literal into ``(line ending in {n}, literal bytes)``;
    the literal becomes a single value in place of its ``{n}`` marker.
    """
    stack: list[list[_ImapValue]] = [[]]
    for item in data:
        if item is None:
            continue
        line, literal = item if isinstance(item, tuple) else (item, None)
        pos = 0
        while pos < len(line):
            char = line[pos : pos + 1]
            if char.isspace():
                pos += 1
            elif char == b"(":
                stack.append([])
                pos += 1
            elif char == b")":
                if len(stack) == 1:
                    raise _ImapReplyError("FETCH reply is malformed")
                closed = stack.pop()
                stack[-1].append(closed)
                pos += 1
            elif char == b"{":
                size = line[pos + 1 : -1]
                if literal is None or not line.endswith(b"}") or size != str(len(literal)).encode():
                    raise _ImapReplyError("FETCH reply is malformed")
                stack[-1].append(literal)
                literal = None
                pos = len(line)
            else:
                pattern = _IMAP_QUOTED_BYTES_RE if char == b'"' else _IMAP_ATOM_RE
                match = pattern.match(line, pos)
                if match is None:
                    raise _ImapReplyError("FETCH reply is malformed")
                if char == b'"':
                    stack[-1].append(_IMAP_QUOTED_ESCAPE_RE.sub(rb"\1", match.group(1)))
                else:
                    atom = match.group(0)
                    stack[-1].append(None if atom.upper() == b"NIL" else atom)
                pos = match.end()
        if literal is not None:
            raise _ImapReplyError("FETCH reply is malformed")
    if len(stack) != 1:
        raise _ImapReplyError("FETCH reply is malformed")
    return stack[0]


def _uid_set(uids: Sequence[int]) -> str:
    """Compact ascending UIDs into an IMAP set such as ``1:10,12:26``."""
    ranges: list[str] = []
    start = previous = uids[0]
    for uid in (*uids[1:], None):
        if uid is not None and uid == previous + 1:
            previous = uid
            continue
        ranges.append(str(start) if start == previous else f"{start}:{previous}")
        if uid is not None:
            start = previous = uid
    return ",".join(ranges)


def _search_uids(conn: ImapConnection, since: date) -> list[int]:
    data = _imap_ok(conn.uid("SEARCH", f"(SINCE {since.strftime('%d-%b-%Y')})"), "SEARCH")
    # No match is ``[b""]``; imaplib answers ``[None]`` when the server sent no
    # SEARCH response at all, which says nothing about the folder.
    if not data or not all(isinstance(item, bytes) for item in data):
        raise _ImapReplyError("SEARCH reply is missing")
    tokens = b" ".join(item for item in data if isinstance(item, bytes)).split()
    if not all(token.isdigit() and int(token) > 0 for token in tokens):
        raise _ImapReplyError("SEARCH reply is malformed")
    return sorted({int(token) for token in tokens})


_UID_VALIDITY_RE: Final[re.Pattern[bytes]] = re.compile(rb"[1-9][0-9]{0,9}")


def _uid_validity(conn: ImapConnection) -> int | None:
    """The UIDVALIDITY reported by the SELECT just made, or None.

    imaplib hands out an untagged response code once, so read it right after
    SELECT. Only a single positive 32-bit number names a folder generation
    (RFC 3501 2.3.1.1); a missing, zero or malformed value names none.
    """
    _code, data = conn.response("UIDVALIDITY")
    if len(data) != 1 or not isinstance(value := data[0], bytes):
        return None
    if _UID_VALIDITY_RE.fullmatch(value) is None or int(value) > 0xFFFFFFFF:
        return None
    return int(value)


def _uid_fetch(conn: ImapConnection, uids: Sequence[int], items: str) -> dict[int, _FetchRecord]:
    """UID FETCH *items*; map each returned UID to its data items.

    Item names are upper-cased and cut at the first space, so an echoed
    ``BODY[HEADER.FIELDS (...)]`` is keyed ``BODY[HEADER.FIELDS``. Replies
    without a UID (unsolicited flag updates) are ignored, and replies for the
    same UID merge, so a flag-only update never replaces the requested data.
    """
    data = _imap_ok(conn.uid("FETCH", _uid_set(uids), f"(UID {items})"), "FETCH")
    records: dict[int, _FetchRecord] = {}
    for value in _parse_imap_data(data):
        if not isinstance(value, list):
            continue  # the message sequence number before each item list
        if len(value) % 2:
            raise _ImapReplyError("FETCH reply is malformed")
        record = {
            key.upper().split(b" ", 1)[0]: item
            for key, item in zip(value[::2], value[1::2], strict=True)
            if isinstance(key, bytes)
        }
        uid = record.get(b"UID")
        if isinstance(uid, bytes) and uid.isdigit():
            number = int(uid)
            existing = records.get(number)
            if existing is None:
                records[number] = record
            else:
                existing.update(record)
    return records


def _structure_text(value: _ImapValue) -> str:
    text = value.decode("utf-8", errors="replace") if isinstance(value, bytes) else ""
    return " ".join(text.splitlines())


def _structure_header(value: str, params: _ImapValue) -> str:
    """Rebuild a Content-Type/Disposition header from BODYSTRUCTURE parameters."""
    if not isinstance(params, list):
        return value
    for key, item in zip(params[::2], params[1::2], strict=False):
        name, text = _structure_text(key), _structure_text(item)
        if name:
            # RFC 2231 ``name*`` values are already encoded and stay unquoted.
            value += f"; {name}={text}" if name.endswith("*") else f'; {name}="{quote(text)}"'
    return value


def _structure_has_attachment(node: _ImapValue) -> bool:
    """Whether a BODYSTRUCTURE holds an attachment the importer might save.

    Applies ``_attachment_name`` and the file-type check to each leaf part, so
    plain mail is never downloaded again. The encoded size cannot tell whether
    a file fits ``EMAIL_ATTACHMENT_MAX_BYTES`` (line breaks, padding,
    quoted-printable), so only the download decides; see ``_SyncMemory.unsaveable``.
    A structure too broken to answer raises, so a repair is never missed.
    """
    if not isinstance(node, list) or not node:
        raise _ImapReplyError("BODYSTRUCTURE is malformed")
    if isinstance(node[0], list):  # multipart: child parts, then subtype and extensions
        children = list(takewhile(lambda child: isinstance(child, list), node))
        if len(children) == len(node) or not isinstance(node[len(children)], bytes):
            raise _ImapReplyError("BODYSTRUCTURE is malformed")
        return any(_structure_has_attachment(child) for child in children)
    size = node[6] if len(node) > 6 else None
    if not (
        isinstance(node[0], bytes)
        and isinstance(node[1], bytes)
        and isinstance(size, bytes)
        and size.isdigit()
    ):
        raise _ImapReplyError("BODYSTRUCTURE is malformed")
    maintype, subtype = _structure_text(node[0]).lower(), _structure_text(node[1]).lower()
    if (maintype, subtype) == ("message", "rfc822"):
        # The stdlib walks into an attached message, and so does the importer.
        if len(node) < 10:
            raise _ImapReplyError("BODYSTRUCTURE is malformed")
        return _structure_has_attachment(node[8])
    part = Message()
    part["Content-Type"] = _structure_header(f"{maintype}/{subtype}", node[2])
    disposition_index = 9 if maintype == "text" else 8
    disposition = node[disposition_index] if len(node) > disposition_index else None
    if isinstance(disposition, list) and disposition:
        params = disposition[1] if len(disposition) > 1 else None
        part["Content-Disposition"] = _structure_header(_structure_text(disposition[0]), params)
    filename = _attachment_name(part)
    return (
        filename is not None
        and int(size) > 0
        and Path(_safe_email_filename(filename)).suffix.lower() in EMAIL_ATTACHMENT_ALLOWED_EXTS
    )


def _message_identity(msg: Message) -> tuple[str, str]:
    """Return the Message-ID (or a deterministic no-ID fallback) and its tag."""
    msg_id = msg.get("Message-ID", "")
    if not msg_id:
        # Fabricate a deterministic ID from date+subject+sender so we still
        # dedupe across runs.
        msg_id = f"<no-id-{msg.get('Date', '')}-{msg.get('From', '')}-{msg.get('Subject', '')}>"
    return msg_id, _msgid_tag(msg_id)


def _choose_downloads(unseen: list[int], repairs: list[int]) -> list[int]:
    """Pick at most ``PER_SYNC_FETCH_LIMIT`` UIDs to download, ascending.

    Unseen mail comes before attachment repairs. When unseen mail alone is over
    the limit, the oldest few keep the backlog draining and the rest take the
    newest, so neither end starves while mail keeps arriving.
    """
    if len(unseen) > PER_SYNC_FETCH_LIMIT:
        newest = PER_SYNC_FETCH_LIMIT - OLDEST_UNSEEN_RESERVE
        return unseen[:OLDEST_UNSEEN_RESERVE] + unseen[-newest:]
    return sorted(unseen + repairs[: PER_SYNC_FETCH_LIMIT - len(unseen)])


# Entry ID, full identity tag, the folder's UIDVALIDITY and the copy's UID.
type _RepairKey = tuple[int, str, int, int]


@dataclass
class _SyncMemory:
    """Process-local attachment decisions for one configured mailbox."""

    mailbox_identity: tuple[object, ...]
    folder_roots: tuple[str, str]
    # By folder and copy: distinct copies of the same mail may have different
    # attachments. Only retain repairs whose bytes were rejected (over cap or
    # empty) and that are still in an active search window. A UID names the
    # same copy only within one UIDVALIDITY: a recreated or restored folder
    # may reuse it for another copy.
    unsaveable: dict[str, set[_RepairKey]] = field(default_factory=dict)
    # By folder without a UIDVALIDITY: the last repair UID a pass left more
    # repairs after. Only an ordering hint for the next pass, never a decision.
    repair_after: dict[str, int] = field(default_factory=dict)


_SYNC_MEMORY: Final[dict[int, _SyncMemory]] = {}


def _sync_memory(account: EmailAccount) -> _SyncMemory:
    """Discard attachment decisions when the mailbox or its folder roots change."""
    mailbox_identity = (
        account.owner_user_id,
        account.created_at.isoformat(),
        account.email,
        account.imap_host,
        account.imap_port,
        account.use_ssl,
        account.username,
    )
    folder_roots = (account.inbox_folder, account.sent_folder)
    memory = _SYNC_MEMORY.get(account.id)
    if (
        memory is None
        or memory.mailbox_identity != mailbox_identity
        or memory.folder_roots != folder_roots
    ):
        memory = _SYNC_MEMORY[account.id] = _SyncMemory(mailbox_identity, folder_roots)
    return memory


def _initial_sync_key(account_id: int) -> str:
    return f"email.initial_sync_since.{account_id}"


def _initial_sync_since(
    db: Session, account_id: int, mailbox_identity: tuple[object, ...], today: date
) -> tuple[date, AppSetting]:
    """Keep the first lookback day across restarts and folder corrections."""
    key = _initial_sync_key(account_id)
    mailbox = hashlib.sha256(json.dumps(mailbox_identity).encode()).hexdigest()
    anchor = db.get(AppSetting, key)
    if anchor is not None:
        saved = json.loads(anchor.value)
        if saved["mailbox"] == mailbox:
            return date.fromisoformat(saved["since"]), anchor

    since = today - timedelta(days=INITIAL_LOOKBACK_DAYS)
    encoded = json.dumps({"mailbox": mailbox, "since": since.isoformat()})
    if anchor is None:
        anchor = AppSetting(key=key, value=encoded)
        db.add(anchor)
    else:
        anchor.value = encoded
    # Commit before discovering folders, so a crash during the first pass
    # cannot shift the search window. This is not a successful watermark.
    db.commit()
    return since, anchor


@dataclass
class _MailboxSync:
    """One account's sync pass over an open session: dedup map and tallies."""

    db: Session
    account: EmailAccount
    conn: ImapConnection
    known: dict[str, int]
    account_domain: str
    errors: list[str]
    unsaveable: dict[str, set[_RepairKey]]
    repair_after: dict[str, int]
    imported: int = 0
    skipped: int = 0

    def sync_folder(self, folder: str, direction: str, since: date) -> None:
        """Import unseen mail and repair known rows in *folder*, by stable UID.

        Each pass rediscovers the SINCE window and pages lightweight headers,
        so known mail never spends the full-download budget. A refused or
        partial reply, or a backlog left for the next pass, lands in
        ``errors`` so ``last_synced_at`` holds.
        """
        # Folder names with spaces (e.g. "Sent Items") must be wrapped in quotes
        # over the wire; imaplib doesn't auto-quote.
        selectable = f'"{folder}"' if " " in folder else folder
        _imap_ok(self.conn.select(selectable, readonly=True), "SELECT")
        # Without a folder generation no rejection is remembered or trusted, so
        # every copy with files of a row is tried in this pass instead.
        generation = _uid_validity(self.conn)
        tags: dict[int, str] = {}
        # Headers of later copies of mail first seen unknown in this pass; the
        # first copy is imported, and these fill its empty recipient fields.
        later_copies: dict[str, list[Message]] = {}
        # One copy per row downloads its files; other copies with files wait.
        repairing: set[str] = set()
        waiting: dict[str, int] = {}
        unseen: list[int] = []
        repairs: list[int] = []

        def plan_repair(uid: int, tag: str) -> None:
            if tag in repairing and generation is not None:
                waiting[tag] = waiting.get(tag, 0) + 1
            else:
                repairing.add(tag)
                tags[uid] = tag
                repairs.append(uid)

        remembered = {key for key in self.unsaveable.get(folder, ()) if key[2] == generation}
        still_unsaveable: set[_RepairKey] = set()
        before_headers = len(self.errors)
        header_items = f"BODYSTRUCTURE BODY.PEEK[HEADER.FIELDS ({_SYNC_HEADER_FIELDS})]"
        for page in batched(_search_uids(self.conn, since), HEADER_FETCH_CHUNK):
            for uid, header, record in self._fetch(
                folder, page, header_items, _SYNC_HEADER_KEY, structure=True
            ):
                try:
                    headers = stdlib_email.message_from_bytes(header)
                    _msg_id, tag = _message_identity(headers)
                    copies = later_copies.get(tag)
                    if copies is not None:
                        self.skipped += 1  # another copy of mail imported this pass
                        copies.append(headers)
                        if _structure_has_attachment(record[b"BODYSTRUCTURE"]):
                            plan_repair(uid, tag)
                        continue
                    row = self._owned_row(tag)
                    if row is None:
                        later_copies[tag] = []
                        tags[uid] = tag
                        unseen.append(uid)
                        continue
                    self.skipped += 1
                    if _apply_recipient_backfill(row, headers):
                        self.db.commit()
                    if row.attachment_paths:
                        continue
                    if generation is not None and (row.id, tag, generation, uid) in remembered:
                        still_unsaveable.add((row.id, tag, generation, uid))
                    elif _structure_has_attachment(record[b"BODYSTRUCTURE"]):
                        plan_repair(uid, tag)
                except Exception as e:
                    self.errors.append(f"{folder}: UID {uid}: {e!s}")
                    self.db.rollback()

        # A complete header scan can forget entries that left this folder's
        # window, even if a different folder failed or bodies remain to fetch.
        if len(self.errors) != before_headers:
            still_unsaveable = remembered
        if generation is None:
            # Nothing is remembered, so start after the repairs the last pass
            # tried: rejected files ahead cannot hold a later file back forever.
            after = self.repair_after.get(folder, 0)
            repairs.sort(key=lambda uid: uid <= after)
        downloads = _choose_downloads(unseen, repairs)
        chosen = set(downloads)
        tried = [uid for uid in repairs if uid in chosen]
        if generation is not None or len(tried) == len(repairs):
            self.repair_after.pop(folder, None)
        elif tried:
            self.repair_after[folder] = tried[-1]
        planned_repairs = set(repairs)
        pending = len(unseen) + len(repairs) - len(downloads)
        if pending:
            # Surface the backlog so a busy mailbox is discoverable; the next
            # pass continues with whatever is still unseen.
            self.errors.append(f"{folder}: fetch limit hit ({pending} pending)")
        try:
            for chunk in batched(downloads, FETCH_CHUNK):
                for uid, raw, _record in self._fetch(folder, chunk, "BODY.PEEK[]", _SYNC_BODY_KEY):
                    msg = stdlib_email.message_from_bytes(raw)
                    msg_id, tag = _message_identity(msg)
                    if tag != tags[uid]:
                        self.errors.append(f"{folder}: UID {uid} changed identity during sync")
                        continue
                    self._store(
                        msg,
                        msg_id=msg_id,
                        tag=tag,
                        uid=uid,
                        repair=uid in planned_repairs,
                        later_copies=later_copies.get(tag, []),
                        direction=direction,
                        generation=generation,
                        unsaveable=still_unsaveable,
                    )
            # A copy whose files were rejected leaves the next copy to a later pass.
            held = sum(
                count
                for tag, count in waiting.items()
                if not ((row := self._owned_row(tag)) and row.attachment_paths)
            )
            if held:
                self.errors.append(f"{folder}: {held} more copies may carry missing files")
        finally:
            if still_unsaveable:
                self.unsaveable[folder] = still_unsaveable
            else:
                self.unsaveable.pop(folder, None)

    def _fetch(
        self,
        folder: str,
        uids: tuple[int, ...],
        items: str,
        key: bytes,
        *,
        structure: bool = False,
    ) -> list[tuple[int, bytes, _FetchRecord]]:
        """``(uid, bytes of *key*, record)`` per complete record.

        A refused reply, or a record that is missing, NIL or truncated (no
        message bytes, or no BODYSTRUCTURE when *structure* was asked for), is
        reported. Headers may be empty for a headerless message; a message never is.
        """
        try:
            records = _uid_fetch(self.conn, uids, items)
        except _ImapReplyError as e:
            self.errors.append(f"{folder}: {e}")
            return []
        found: list[tuple[int, bytes, _FetchRecord]] = []
        for uid in uids:
            record = records.get(uid, {})
            value = record.get(key)
            if not isinstance(value, bytes) or (key == _SYNC_BODY_KEY and not value):
                continue
            if structure and not isinstance(record.get(b"BODYSTRUCTURE"), list):
                continue
            found.append((uid, value, record))
        if len(found) < len(uids):
            self.errors.append(
                f"{folder}: FETCH reply missed {len(uids) - len(found)} of {len(uids)} messages"
            )
        return found

    def _owned_row(self, tag: str) -> LedgerEntry | None:
        """This mailbox's live, settled row for *tag*, re-read from the database.

        The dedup map is only a candidate lookup, never authority over another
        mailbox or a pending Outlook handoff awaiting its Sent copy.
        """
        entry_id = self.known.get(tag)
        if entry_id is None:
            return None
        row = self.db.get(LedgerEntry, entry_id, populate_existing=True)
        if (
            row is None
            or row.owner_user_id != self.account.owner_user_id
            or row.channel != "email"
            or row.deleted_at is not None
            or HANDOFF_TAG in (row.tags or [])
        ):
            return None
        return row

    def _store(
        self,
        msg: Message,
        *,
        msg_id: str,
        tag: str,
        uid: int,
        repair: bool,
        later_copies: Sequence[Message],
        direction: str,
        generation: int | None,
        unsaveable: set[_RepairKey],
    ) -> None:
        owner_user_id = self.account.owner_user_id
        try:
            row = self._owned_row(tag)
            if row is None and repair:
                return  # a repair never imports; the first copy is the row
            if row is not None:
                # Attachment repair of a known row (``_structure_has_attachment``).
                if not row.attachment_paths:
                    paths, cid_map = _save_and_enqueue_attachments(
                        self.db,
                        entry_id=row.id,
                        msg=msg,
                        direction=direction,
                        owner_user_id=owner_user_id,
                    )
                    if paths:
                        row.attachment_paths = paths
                        if cid_map:
                            row.inline_images = {**(row.inline_images or {}), **cid_map}
                        self.db.commit()
                    elif generation is not None:
                        unsaveable.add((row.id, tag, generation, uid))
                return
            entry = _build_entry(
                msg,
                direction=direction,
                msg_id_tag=tag,
                account_domain=self.account_domain,
                owner_user_id=owner_user_id,
            )
            for headers in later_copies:
                _apply_recipient_backfill(entry, headers)
            self.db.add(entry)
            # Flush so entry.id is assigned — we need it to name the
            # attachment folder.
            self.db.flush()
            # Extract + persist attachments (and enqueue incoming ones)
            saved_paths, cid_map = _save_and_enqueue_attachments(
                self.db,
                entry_id=entry.id,
                msg=msg,
                direction=direction,
                owner_user_id=owner_user_id,
            )
            if saved_paths:
                entry.attachment_paths = saved_paths
            if cid_map:
                entry.inline_images = cid_map
            # Commit the imported row before reconciliation so a correlation
            # failure cannot roll back or duplicate real Sent-folder mail.
            self.db.commit()
            self.known[tag] = entry.id
            self.imported += 1
            if direction != "incoming":
                reconcile_sent_entry(self.db, entry=entry, msg=msg, account=self.account)
            else:
                reconcile_incoming_reply(self.db, entry=entry, msg=msg, account=self.account)
        except Exception as e:
            self.errors.append(f"parse {msg_id}: {e!s}")
            self.db.rollback()


def _build_entry(
    msg: Message,
    *,
    direction: str,
    msg_id_tag: str,
    account_domain: str = "",
    owner_user_id: int | None = None,
) -> LedgerEntry:
    # Capture the SOURCE folder before the internal-promotion overwrites it:
    # mail from the Sent folder (direction=="outgoing") was authored by us, so it
    # is born read — even after it's promoted to "internal" (intra-office sent
    # mail). Only Inbox mail (incoming + internal-RECEIVED) stays unread. This is
    # how we tell internal-sent from internal-received, which direction alone
    # can't (see ledger_service.list_entries).
    is_sent_folder = direction == "outgoing"
    # Promote to "internal" when every party uses the operator's own domain.
    if direction != "internal" and _is_internal(msg, account_domain):
        direction = "internal"
    subject = _decode(msg.get("Subject")) or "(no subject)"
    from_addr = first_email_address(msg.get("From"))
    to_addr = first_email_address(msg.get("To"))
    counterparty = from_addr if direction == "incoming" else to_addr or from_addr
    counterparty = counterparty or "(unknown)"

    # Entry date from the Date header, falling back to today. ``entry_date``
    # on ``LedgerEntry`` is a SQLAlchemy ``Date`` column — must be a ``date``
    # object, not an ISO string.
    date_hdr = msg.get("Date")
    parsed: datetime
    if date_hdr:
        try:
            parsed = parsedate_to_datetime(date_hdr)
        except (TypeError, ValueError):
            parsed = datetime.now(UTC)
    else:
        parsed = datetime.now(UTC)
    if parsed.tzinfo is not None:
        parsed = parsed.astimezone(UTC).replace(tzinfo=None)
    entry_date_value = parsed.date()

    body, is_html = _extract_body(msg)
    if is_html:
        notes_html = _sanitize_html(body)
    else:
        # Plain text → escape and wrap. Cheap path that avoids importing
        # markdown or html sanitisers for now.
        escaped = body.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
        notes_html = f"<pre style='white-space:pre-wrap;font-family:inherit;'>{escaped}</pre>"

    raw_msg_id = (msg.get("Message-ID") or "").strip() or None
    raw_in_reply_to = (msg.get("In-Reply-To") or "").strip() or None
    raw_references = (msg.get("References") or "").strip() or None
    to_recipients = _recipient_list(msg.get("To"))
    cc_recipients = _recipient_list(msg.get("Cc"))

    return LedgerEntry(
        entry_date=entry_date_value,
        direction=direction,
        channel="email",
        counterparty=counterparty[:256],
        subject=subject[:256],
        notes_html=notes_html,
        tags=["email", msg_id_tag],
        attachment_paths=[],
        owner_user_id=owner_user_id,
        to_recipients=to_recipients,
        cc_recipients=cc_recipients,
        bcc_recipients=[],
        message_id=raw_msg_id,
        in_reply_to=raw_in_reply_to,
        email_references=raw_references,
        # Sent-folder mail is born read; received mail (Inbox) is born unread.
        read_at=parsed if is_sent_folder else None,
    )


_DEFAULT_SUBJECT_CLEAN = re.compile(r"^\s*(re|fw|fwd|رد|توجيه)\s*:", re.IGNORECASE)


def list_enabled_accounts(db: Session) -> list[EmailAccount]:
    """Every account with ``enabled=True`` — the scheduler iterates these."""
    return list(db.execute(select(EmailAccount).where(EmailAccount.enabled.is_(True))).scalars())


def sync_now(
    db: Session,
    owner_user_id: int | None = None,
    *,
    connector: Connector | None = None,
) -> EmailSyncResult:
    """Run a sync for the caller's account, refusing to overlap an in-flight one.

    Non-blocking: if another sync (manual or scheduled) holds ``_SYNC_LOCK``
    we raise ``SyncInProgressError`` rather than queueing behind it.
    """
    if not _SYNC_LOCK.acquire(blocking=False):
        raise SyncInProgressError("a sync is already running")
    try:
        account = get_account(db, owner_user_id)
        if account is None:
            raise ValueError("no email account configured")
        if not account.enabled:
            raise ValueError("email account is disabled")
        connect = connect_imap if connector is None else connector
        return _sync_account_locked(db, account, connector=connect)
    finally:
        _SYNC_LOCK.release()


def get_sync_status(db: Session, owner_user_id: int | None = None) -> EmailSyncStatus:
    """Cheap status read for the Ledger strip — row + lock check, no IMAP."""
    account = get_account(db, owner_user_id)
    if account is None:
        return EmailSyncStatus(
            syncing=_SYNC_LOCK.locked(),
            last_synced_at=None,
            last_sync_error=None,
            enabled=False,
            interval_minutes=0,
        )
    return EmailSyncStatus(
        syncing=_SYNC_LOCK.locked(),
        last_synced_at=account.last_synced_at,
        last_sync_error=account.last_sync_error,
        enabled=bool(account.enabled),
        interval_minutes=int(account.sync_interval_minutes),
    )


@dataclass
class ScheduledEmailSyncSummary:
    clean: int = 0
    partial: int = 0
    failed: int = 0
    imported: int = 0
    repeated: int = 0
    stale: int = 0


def sync_all_accounts(
    db: Session,
    *,
    connector: Connector | None = None,
) -> ScheduledEmailSyncSummary:
    """Sync enabled accounts under one lock, reporting only aggregate outcomes."""
    if not _SYNC_LOCK.acquire(blocking=False):
        raise SyncInProgressError("a sync is already running")
    try:
        connect = connect_imap if connector is None else connector
        summary = ScheduledEmailSyncSummary()
        now = datetime.now(UTC).replace(tzinfo=None)
        for account in list_enabled_accounts(db):
            previous_error = False
            last_clean: datetime | None = None
            interval = 0
            try:
                previous_error = account.last_sync_error is not None
                last_clean = account.last_synced_at or account.created_at
                interval = account.sync_interval_minutes
                result = _sync_account_locked(db, account, connector=connect, scheduled=True)
            except EmailSyncConnectionError as exc:
                summary.failed += 1
                log.warning("scheduler: email sync %s", exc)
            except Exception:
                db.rollback()
                summary.failed += 1
                log.error("scheduler: email sync account pass failed")
            else:
                summary.imported += result.imported
                if not result.errors:
                    summary.clean += 1
                    continue
                summary.partial += 1

            summary.repeated += previous_error
            # Use the last clean pass (or account creation before the first)
            # so staleness is visible even after a process restart.
            if (
                last_clean is not None
                and interval > 0
                and now - last_clean >= timedelta(minutes=2 * interval)
            ):
                summary.stale += 1
        return summary
    finally:
        _SYNC_LOCK.release()


def _sync_account_locked(
    db: Session,
    account: EmailAccount,
    *,
    connector: Connector,
    scheduled: bool = False,
) -> EmailSyncResult:
    """Sync a single (already-resolved) account. Caller holds ``_SYNC_LOCK``."""
    now = datetime.now(UTC).replace(tzinfo=None)
    errors: list[str] = []
    existing_msgids = _existing_msgids(db, account.owner_user_id)

    retried = False
    try:
        try:
            conn = connector(account)
        except _TransientImapOpenError:
            if not scheduled:
                raise
            retried = True
            time.sleep(_SCHEDULED_CONNECT_BACKOFF_SECONDS)
            conn = connector(account)
    except Exception as exc:
        failure = _sync_connection_error(exc)
        account.last_sync_error = str(failure)
        db.commit()
        raise failure from None

    anchor: AppSetting | None = None
    try:
        memory = _sync_memory(account)
        if account.last_synced_at is None:
            since, anchor = _initial_sync_since(db, account.id, memory.mailbox_identity, now.date())
        else:
            since = account.last_synced_at.date()
        account_domain = _domain_of(account.email)

        # Expand each configured root folder into itself + every selectable
        # subfolder, then iterate. Lets operators keep e.g. archive subfolders
        # under "Sent Items" without missing them.
        try:
            inbox_folders = _discover_folders(conn, account.inbox_folder)
        except Exception as e:
            errors.append(f"list inbox tree: {e!s}")
            inbox_folders = [account.inbox_folder]
        try:
            sent_folders = _discover_folders(conn, account.sent_folder)
        except Exception as e:
            errors.append(f"list sent tree: {e!s}")
            sent_folders = [account.sent_folder]

        targets: list[tuple[str, str]] = [
            *((f, "incoming") for f in inbox_folders),
            *((f, "outgoing") for f in sent_folders),
        ]
        if not errors:
            current = {name for name, _ in targets}
            for folder in memory.unsaveable.keys() - current:
                del memory.unsaveable[folder]
            for folder in memory.repair_after.keys() - current:
                del memory.repair_after[folder]

        sync = _MailboxSync(
            db=db,
            account=account,
            conn=conn,
            known=existing_msgids,
            account_domain=account_domain,
            errors=errors,
            unsaveable=memory.unsaveable,
            repair_after=memory.repair_after,
        )
        for folder, direction in targets:
            try:
                sync.sync_folder(folder, direction, since)
            except Exception as e:
                errors.append(f"{folder}: {e!s}")
        imported, skipped = sync.imported, sync.skipped
    finally:
        with suppress(Exception):
            conn.logout()

    try:
        flag_stale_handoffs(db, account=account)
    except Exception as e:
        errors.append(f"stale Outlook handoffs: {e!s}")
        db.rollback()

    # Cheap backfill: any previously-imported email entry whose counterparty
    # is clearly on the operator's domain is almost certainly internal — flip
    # it. This runs once per sync, idempotent. Imperfect (counterparty may be
    # a display name like "Ali Awad H" with no domain — those stay as-is),
    # but covers most cases without re-downloading history.
    if account_domain:
        domain_pattern = f"%@{account_domain.lower()}%"
        db.execute(
            text(
                "UPDATE ledger_entries "
                "SET direction = 'internal' "
                "WHERE channel = 'email' "
                "AND owner_user_id IS :owner_user_id "
                "AND direction IN ('incoming', 'outgoing') "
                "AND lower(counterparty) LIKE :pat"
            ),
            {"pat": domain_pattern, "owner_user_id": account.owner_user_id},
        )

    # Only advance the high-water mark on a CLEAN run. On a partial failure
    # (folder list/fetch/parse error, or a truncated folder) we keep the
    # previous ``since`` so the next run re-scans the same window — the
    # date-granular SINCE + idempotent msgid dedup re-catch anything missed,
    # and we never skip past an un-fetched message (RES-03).
    if not errors:
        account.last_synced_at = now
        if anchor is not None:
            db.delete(anchor)
    previous_error = account.last_sync_error is not None
    account.last_sync_count = imported
    if not errors:
        account.last_sync_error = None
    elif scheduled:
        account.last_sync_error = "sync incomplete: one or more mailbox sync steps did not finish"
    else:
        account.last_sync_error = "; ".join(errors)[:1000]
    db.commit()

    if scheduled and not errors and (retried or previous_error):
        log.info(
            "scheduler: email sync clean recovery (pre_login_retry=%s previous_failure=%s)",
            retried,
            previous_error,
        )

    return EmailSyncResult(
        imported=imported,
        skipped_duplicate=skipped,
        errors=errors,
        last_synced_at=account.last_synced_at or now,
    )
