"""Pydantic schemas for the email-account / sync endpoints."""

from __future__ import annotations

from datetime import datetime
from typing import Annotated, Literal, Self

from pydantic import BaseModel, Field, StringConstraints, model_validator

from app.schemas._base import ORMBase

type HandoffAttachment = tuple[str, str | None, bytes]

# Login identifiers are pasted from mail clients and often carry a stray space.
# imaplib sends the IMAP user unquoted, so a space breaks LOGIN. Passwords are
# never trimmed: a leading or trailing space can be part of a real password.
TrimmedStr = Annotated[str, StringConstraints(strip_whitespace=True)]


class EmailAccountRead(ORMBase):
    """Public view — never includes the password."""

    id: int
    email: str
    imap_host: str
    imap_port: int
    use_ssl: bool
    username: str
    smtp_host: str
    smtp_port: int
    smtp_use_tls: bool
    sent_folder: str
    drafts_folder: str = "Drafts"
    inbox_folder: str
    enabled: bool
    linked_employee_id: str | None = None
    sync_interval_minutes: int
    last_synced_at: datetime | None
    last_sync_count: int
    last_sync_error: str | None
    owner_user_id: int | None = None
    has_password: bool


class EmailAccountUpsert(BaseModel):
    """Write payload. ``password`` is optional on PATCH — only set when
    rotating credentials."""

    email: TrimmedStr
    imap_host: str = Field(default="imap.ionos.com")
    imap_port: int = Field(default=993, ge=1, le=65535)
    use_ssl: bool = True
    username: TrimmedStr
    password: str | None = None
    smtp_host: str = Field(default="smtp.ionos.com")
    smtp_port: int = Field(default=587, ge=1, le=65535)
    smtp_use_tls: bool = True
    sent_folder: str = "Sent"
    drafts_folder: str = "Drafts"
    inbox_folder: str = "INBOX"
    enabled: bool = True
    sync_interval_minutes: int = Field(default=5, ge=0, le=1440)
    linked_employee_id: str | None = None

    @model_validator(mode="after")
    def _enforce_ionos(self) -> Self:
        if self.imap_host != "imap.ionos.com":
            raise ValueError("only imap.ionos.com is supported")
        if self.smtp_host != "smtp.ionos.com":
            raise ValueError("only smtp.ionos.com is supported")
        return self


class EmailSyncResult(ORMBase):
    imported: int
    skipped_duplicate: int
    errors: list[str] = Field(default_factory=list)
    last_synced_at: datetime


class EmailSyncStatus(ORMBase):
    """Live sync state for the Ledger status strip.

    ``syncing`` reflects the module sync lock — true during BOTH a manual
    ``POST /email/sync`` and a scheduler tick.
    """

    syncing: bool
    last_synced_at: datetime | None
    last_sync_error: str | None
    enabled: bool
    interval_minutes: int


class EmailHandoffResult(BaseModel):
    ledger_entry_id: int
    mode: Literal["mailto", "draft"]
