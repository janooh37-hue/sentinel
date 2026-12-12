"""Stateful IMAP fake for mailbox service and HTTP integration tests.

The fake models the external, already-authenticated connection boundary.  A
``FakeImapServer`` owns folders and messages while every connector call returns
a fresh ``FakeImapConnection`` session sharing that state.

Messages carry stable, strictly ascending IMAP UIDs; their message sequence
numbers are their current positions and shift when a message is expunged.  The
service searches and fetches by UID (``UID SEARCH``/``UID FETCH``), and every
FETCH reply has imaplib's shape: ``(line ending in {n}, literal)`` tuples
followed by the closing ``b")"``.
"""

from __future__ import annotations

import email
import re
from collections import defaultdict, deque
from collections.abc import Iterable
from dataclasses import dataclass, field
from datetime import UTC, datetime
from email.message import Message
from email.utils import encode_rfc2231
from typing import Literal

from app.db.models import EmailAccount

type ImapStatus = str | bytes
type ImapData = list[bytes | None]
type ImapResponse = tuple[ImapStatus, ImapData]
type ImapFetchItem = bytes | tuple[bytes, bytes] | None
type ImapFetchResponse = tuple[ImapStatus, list[ImapFetchItem]]
type SimpleOperation = Literal["noop", "list", "select", "search", "append", "create", "logout"]


@dataclass(frozen=True, slots=True)
class ImapOperation:
    """One observable command issued by a fake connection."""

    name: str
    args: tuple[object, ...] = ()


@dataclass(slots=True)
class FakeImapMessage:
    """One RFC822 message stored under its IMAP UID."""

    uid: int
    internal_date: datetime
    raw: bytes
    flags: str | None = None
    appended_internal_date: str | None = None


@dataclass(slots=True)
class FakeImapFolder:
    name: str
    delimiter: str = "/"
    flags: tuple[str, ...] = ()
    messages: list[FakeImapMessage] = field(default_factory=list)
    uid_next: int = 1
    uid_validity: int = 1

    @property
    def selectable(self) -> bool:
        return not any(flag.lower() == r"\noselect" for flag in self.flags)


class FakeImapServer:
    """Shared mailbox state and connector for fresh fake IMAP sessions."""

    def __init__(self, *, capabilities: Iterable[str] = ()) -> None:
        self.folders: dict[str, FakeImapFolder] = {}
        self.capabilities: tuple[str, ...] = tuple(capabilities)
        self.connections: list[FakeImapConnection] = []
        self.connection_accounts: list[EmailAccount] = []
        self.operations: list[ImapOperation] = []
        self.connect_outcomes: deque[Exception | None] = deque()
        self.simple_responses: dict[SimpleOperation, deque[ImapResponse | Exception]] = defaultdict(
            deque
        )
        self.fetch_responses: deque[ImapFetchResponse | Exception] = deque()
        self.uid_validity_next = 1

    def add_folder(
        self,
        name: str,
        *,
        delimiter: str = "/",
        flags: Iterable[str] = (),
    ) -> FakeImapFolder:
        """Create *name*, or recreate it empty under a new UIDVALIDITY."""
        folder = FakeImapFolder(
            name=name,
            delimiter=delimiter,
            flags=tuple(flags),
            uid_validity=self.uid_validity_next,
        )
        self.uid_validity_next += 1
        self.folders[name] = folder
        return folder

    def add_message(
        self,
        folder: str,
        raw: bytes,
        *,
        internal_date: datetime | None = None,
        uid: int | None = None,
        flags: str | None = None,
        appended_internal_date: str | None = None,
    ) -> FakeImapMessage:
        mailbox = self.folders.get(folder)
        if mailbox is None:
            mailbox = self.add_folder(folder)
        if uid is None:
            uid = mailbox.uid_next
        if uid < mailbox.uid_next:
            raise ValueError(f"UID {uid} is not above every UID ever used in folder {folder!r}")
        mailbox.uid_next = uid + 1
        message = FakeImapMessage(
            uid=uid,
            internal_date=internal_date or datetime.now(UTC),
            raw=bytes(raw),
            flags=flags,
            appended_internal_date=appended_internal_date,
        )
        mailbox.messages.append(message)
        return message

    def expunge(self, folder: str, uid: int) -> None:
        """Remove one message; later messages' sequence numbers shift down."""
        messages = self.folders[folder].messages
        messages[:] = [message for message in messages if message.uid != uid]

    def queue_connect_failure(self, error: Exception) -> None:
        self.connect_outcomes.append(error)

    def queue_connect_success(self) -> None:
        """Reserve one successful connector call before a later queued failure."""
        self.connect_outcomes.append(None)

    def queue_response(
        self,
        operation: SimpleOperation,
        response: ImapResponse | Exception,
    ) -> None:
        self.simple_responses[operation].append(response)

    def queue_fetch_response(self, response: ImapFetchResponse | Exception) -> None:
        self.fetch_responses.append(response)

    def connector(self, account: EmailAccount) -> FakeImapConnection:
        """Record *account* and return a new logged-in session, or raise auth."""
        self.connection_accounts.append(account)
        if self.connect_outcomes:
            outcome = self.connect_outcomes.popleft()
            if outcome is not None:
                raise outcome
        connection = FakeImapConnection(self, account)
        self.connections.append(connection)
        return connection

    def _record(self, operation: ImapOperation) -> None:
        self.operations.append(operation)

    def _simple_override(self, operation: SimpleOperation) -> ImapResponse | None:
        queue = self.simple_responses[operation]
        if not queue:
            return None
        outcome = queue.popleft()
        if isinstance(outcome, Exception):
            raise outcome
        return outcome

    def _fetch_override(self) -> ImapFetchResponse | None:
        if not self.fetch_responses:
            return None
        outcome = self.fetch_responses.popleft()
        if isinstance(outcome, Exception):
            raise outcome
        return outcome


class FakeImapConnection:
    """One already-authenticated IMAP session backed by a fake server."""

    _SINCE = re.compile(r"^\(SINCE (?P<date>\d{2}-[A-Za-z]{3}-\d{4})\)$")
    _HEADER_ITEMS = re.compile(
        r"^\(UID BODYSTRUCTURE BODY\.PEEK\[HEADER\.FIELDS \((?P<fields>[A-Z-]+(?: [A-Z-]+)*)\)\]\)$"
    )

    def __init__(self, server: FakeImapServer, account: EmailAccount) -> None:
        self.server = server
        self.account = account
        self.capabilities: tuple[str, ...] = tuple(server.capabilities)
        self.selected_folder: str | None = None
        self.selected_readonly = False
        # Untagged response codes, cleared by SELECT and read once like imaplib.
        self.untagged: dict[str, list[bytes]] = {}
        self.logged_out = False
        self.operations: list[ImapOperation] = []

    def _record(self, name: str, *args: object) -> None:
        if self.logged_out and name != "logout":
            raise RuntimeError("IMAP session is logged out")
        operation = ImapOperation(name=name, args=args)
        self.operations.append(operation)
        self.server._record(operation)

    @staticmethod
    def _mailbox_name(mailbox: str) -> str:
        if mailbox.startswith('"') and mailbox.endswith('"'):
            return mailbox[1:-1].replace(r"\"", '"').replace(r"\\", "\\")
        return mailbox

    def noop(self) -> ImapResponse:
        self._record("noop")
        return self.server._simple_override("noop") or ("OK", [b"NOOP completed"])

    def list(self) -> ImapResponse:
        self._record("list")
        override = self.server._simple_override("list")
        if override is not None:
            return override
        rows: ImapData = []
        for folder in self.server.folders.values():
            flags = " ".join(folder.flags)
            delimiter = folder.delimiter.replace("\\", "\\\\").replace('"', r"\"")
            name = folder.name.replace("\\", "\\\\").replace('"', r"\"")
            rows.append(f'({flags}) "{delimiter}" "{name}"'.encode())
        return "OK", rows

    def select(self, mailbox: str, readonly: bool = False) -> ImapResponse:
        self._record("select", mailbox, readonly)
        self.untagged = {}
        override = self.server._simple_override("select")
        if override is not None:
            return override
        name = self._mailbox_name(mailbox)
        folder = self.server.folders.get(name)
        if folder is None or not folder.selectable:
            return "NO", [b"mailbox unavailable"]
        self.selected_folder = name
        self.selected_readonly = readonly
        self.untagged["UIDVALIDITY"] = [str(folder.uid_validity).encode()]
        return "OK", [str(len(folder.messages)).encode()]

    def response(self, code: str) -> ImapResponse:
        """imaplib's ``IMAP4.response``: pop an untagged code's data, or ``[None]``."""
        return code, [*self.untagged.pop(code.upper(), [None])]

    def uid(self, command: str, *args: str) -> ImapFetchResponse:
        self._record("uid", command, *args)
        verb = command.upper()
        if verb == "SEARCH":
            override = self.server._simple_override("search") or self._search(*args)
            data: list[ImapFetchItem] = [*override[1]]
            return override[0], data
        if verb == "FETCH":
            fetch_override = self.server._fetch_override()
            if fetch_override is not None:
                return fetch_override
            return self._fetch(*args)
        return "BAD", [b"unsupported UID command"]

    def _search(self, *criteria: str) -> ImapResponse:
        if self.selected_folder is None:
            return "NO", [b"no mailbox selected"]
        match = self._SINCE.fullmatch(" ".join(criteria))
        if match is None:
            return "BAD", [b"unsupported search criterion"]
        since = datetime.strptime(match.group("date"), "%d-%b-%Y").date()
        folder = self.server.folders[self.selected_folder]
        uids = [
            str(message.uid).encode()
            for message in folder.messages
            if message.internal_date.date() >= since
        ]
        return "OK", [b" ".join(uids)]

    def _fetch(self, *args: str) -> ImapFetchResponse:
        if self.selected_folder is None:
            return "NO", [b"no mailbox selected"]
        if len(args) != 2:
            return "BAD", [b"FETCH expects a UID set and data items"]
        uid_set, items = args
        header = self._HEADER_ITEMS.fullmatch(items)
        if items != "(UID BODY.PEEK[])" and header is None:
            return "BAD", [b"unsupported message parts"]
        try:
            requested = _parse_uid_set(uid_set)
        except ValueError:
            return "BAD", [b"invalid UID set"]
        messages = self.server.folders[self.selected_folder].messages
        response: list[ImapFetchItem] = []
        for sequence_number, message in enumerate(messages, start=1):
            if message.uid not in requested:
                continue
            if header is None:
                prefix = f"{sequence_number} (UID {message.uid} BODY[] {{{len(message.raw)}}}"
                response.append((prefix.encode(), message.raw))
            else:
                structure = _bodystructure(email.message_from_bytes(message.raw))
                fields = header.group("fields")
                selected = _header_fields(message.raw, fields.upper().split())
                line = (
                    f"{sequence_number} (UID {message.uid} BODYSTRUCTURE ".encode()
                    + structure
                    + f" BODY[HEADER.FIELDS ({fields})] {{{len(selected)}}}".encode()
                )
                response.append((line, selected))
            response.append(b")")
        return "OK", response

    def append(
        self,
        mailbox: str,
        flags: str,
        date_time: str,
        message: bytes,
    ) -> ImapResponse:
        self._record("append", mailbox, flags, date_time, bytes(message))
        override = self.server._simple_override("append")
        if override is not None:
            if _status_is_ok(override[0]):
                self.server.add_message(
                    self._mailbox_name(mailbox),
                    message,
                    flags=flags,
                    appended_internal_date=date_time,
                )
            return override
        name = self._mailbox_name(mailbox)
        if name not in self.server.folders:
            return "NO", [b"[TRYCREATE] No such mailbox"]
        self.server.add_message(
            name,
            message,
            flags=flags,
            appended_internal_date=date_time,
        )
        return "OK", [b"APPEND completed"]

    def create(self, mailbox: str) -> ImapResponse:
        self._record("create", mailbox)
        override = self.server._simple_override("create")
        if override is not None:
            if _status_is_ok(override[0]):
                self.server.add_folder(self._mailbox_name(mailbox))
            return override
        name = self._mailbox_name(mailbox)
        if name in self.server.folders:
            return "NO", [b"mailbox already exists"]
        self.server.add_folder(name)
        return "OK", [b"CREATE completed"]

    def logout(self) -> ImapResponse:
        self._record("logout")
        self.logged_out = True
        override = self.server._simple_override("logout")
        return override or ("BYE", [b"LOGOUT completed"])


def _parse_uid_set(uid_set: str) -> set[int]:
    uids: set[int] = set()
    for part in uid_set.split(","):
        first, _, last = part.partition(":")
        start, end = int(first), int(last or first)
        uids.update(range(min(start, end), max(start, end) + 1))
    return uids


def _header_fields(raw: bytes, names: list[str]) -> bytes:
    """``BODY[HEADER.FIELDS (...)]``: the named header lines plus the blank line."""
    # A message that opens with a blank line has no header at all.
    head = b"" if raw.startswith((b"\r\n", b"\n")) else re.split(rb"\r?\n\r?\n", raw, maxsplit=1)[0]
    kept: list[bytes] = []
    keep = False
    for line in head.splitlines():
        if line[:1] not in (b" ", b"\t"):
            keep = line.split(b":", 1)[0].strip().decode("ascii", "replace").upper() in names
        if keep:
            kept.append(line + b"\r\n")
    return b"".join(kept) + b"\r\n"


def _imap_string(value: str | None) -> bytes:
    if value is None:
        return b"NIL"
    return b'"' + value.replace("\\", "\\\\").replace('"', '\\"').encode() + b'"'


def _imap_params(part: Message, header: str) -> bytes:
    params = part.get_params(header=header)
    if not params or len(params) < 2:
        return b"NIL"
    pairs: list[bytes] = []
    for name, value in params[1:]:
        if isinstance(value, tuple):  # RFC 2231: hand back the raw encoded form
            charset, language, text = value
            name, value = f"{name}*", encode_rfc2231(text, charset, language)
        pairs.append(_imap_string(name.upper()) + b" " + _imap_string(str(value)))
    return b"(" + b" ".join(pairs) + b")"


def _imap_disposition(part: Message) -> bytes:
    disposition = part.get_content_disposition()
    if disposition is None:
        return b"NIL"
    params = _imap_params(part, "content-disposition")
    return b"(" + _imap_string(disposition.upper()) + b" " + params + b")"


def _bodystructure(part: Message) -> bytes:
    """RFC 3501 BODYSTRUCTURE, including extension data, for one parsed part."""
    if part.get_content_maintype() == "multipart":
        children = part.get_payload()
        assert isinstance(children, list)
        return (
            b"("
            + b"".join(_bodystructure(child) for child in children if isinstance(child, Message))
            + b" "
            + b" ".join(
                (
                    _imap_string(part.get_content_subtype().upper()),
                    _imap_params(part, "content-type"),
                    _imap_disposition(part),
                    b"NIL NIL",
                )
            )
            + b")"
        )
    if part.get_content_type() == "message/rfc822":
        inner = part.get_payload()
        assert isinstance(inner, list) and isinstance(inner[0], Message)
        body = inner[0].as_bytes()
        envelope = b"(" + b" ".join([b"NIL"] * 10) + b")"
        specific = [envelope, _bodystructure(inner[0]), str(len(body.splitlines())).encode()]
    else:
        payload = part.get_payload()
        assert isinstance(payload, str)
        body = payload.encode()
        specific = (
            [str(len(body.splitlines())).encode()] if part.get_content_maintype() == "text" else []
        )
    fields = [
        _imap_string(part.get_content_maintype().upper()),
        _imap_string(part.get_content_subtype().upper()),
        _imap_params(part, "content-type"),
        _imap_string(part.get("Content-ID")),
        _imap_string(part.get("Content-Description")),
        _imap_string((part.get("Content-Transfer-Encoding") or "7BIT").upper()),
        str(len(body)).encode(),
        *specific,
        b"NIL",
        _imap_disposition(part),
        b"NIL NIL",
    ]
    return b"(" + b" ".join(fields) + b")"


def _status_is_ok(status: ImapStatus) -> bool:
    if isinstance(status, bytes):
        status = status.decode("ascii", errors="ignore")
    return status.upper() == "OK"


__all__ = [
    "FakeImapConnection",
    "FakeImapFolder",
    "FakeImapMessage",
    "FakeImapServer",
    "ImapOperation",
]
