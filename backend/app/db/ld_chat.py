"""One-to-one chat is not department correspondence or a Record grant."""

from datetime import datetime
from typing import Literal

from sqlalchemy import (
    Boolean,
    CheckConstraint,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    LargeBinary,
    String,
    Text,
    UniqueConstraint,
    text,
)
from sqlalchemy.orm import Mapped, mapped_column
from sqlalchemy.types import JSON

from app.core.clock import utcnow
from app.db.base import Base


class LedgerChatThread(Base):
    __tablename__ = "ledger_chat_threads"
    __table_args__ = (
        UniqueConstraint("first_id", "second_id", name="uq_ledger_chat_pair"),
        CheckConstraint("first_id < second_id", name="ck_ledger_chat_pair_order"),
        Index("ix_ledger_chat_second", "second_id"),
        {"sqlite_autoincrement": True},
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    first_id: Mapped[int] = mapped_column(Integer)
    second_id: Mapped[int] = mapped_column(Integer)
    first_started: Mapped[bool] = mapped_column(Boolean, default=False, server_default="0")
    second_started: Mapped[bool] = mapped_column(Boolean, default=False, server_default="0")
    year: Mapped[int] = mapped_column(Integer)
    last_sequence: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    first_read: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    second_read: Mapped[int] = mapped_column(Integer, default=0, server_default="0")

    @property
    def reference(self) -> str:
        return f"DIR-{self.year:04d}-{self.id:05d}"

    def peer_id(self, user_id: int) -> int:
        return self.second_id if self.first_id == user_id else self.first_id

    def read_through(self, user_id: int) -> int:
        return self.first_read if self.first_id == user_id else self.second_read


class LedgerChatEntry(Base):
    __tablename__ = "ledger_chat_entries"
    __table_args__ = (
        CheckConstraint("(sequence IS NULL) = (sent_at IS NULL)", name="ck_ledger_chat_sent"),
        UniqueConstraint("thread_id", "sequence", name="uq_ledger_chat_sequence"),
        Index(
            "uq_ledger_chat_draft",
            "thread_id",
            "sender_id",
            unique=True,
            sqlite_where=text("sequence IS NULL"),
        ),
        Index("ix_ledger_chat_received", "thread_id", "sender_id", "sequence"),
        {"sqlite_autoincrement": True},
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    thread_id: Mapped[int] = mapped_column(ForeignKey("ledger_chat_threads.id", ondelete="CASCADE"))
    sender_id: Mapped[int] = mapped_column(Integer)
    body: Mapped[str] = mapped_column(Text, default="", server_default="")
    # Book ID -> pinned version ID. No delivery permit is created or stored.
    book_versions: Mapped[dict[str, int | None]] = mapped_column(
        JSON, default=dict, server_default="{}"
    )
    revision: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    saved_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)
    sequence: Mapped[int | None] = mapped_column(Integer, nullable=True)
    sent_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    sender_name: Mapped[str | None] = mapped_column(String(256), nullable=True)
    sender_name_ar: Mapped[str | None] = mapped_column(String(256), nullable=True)


class LedgerChatFile(Base):
    __tablename__ = "ledger_chat_files"
    __table_args__ = (
        Index("ix_ledger_chat_files_entry", "entry_id"),
        {"sqlite_autoincrement": True},
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    entry_id: Mapped[int] = mapped_column(ForeignKey("ledger_chat_entries.id", ondelete="CASCADE"))
    name: Mapped[str] = mapped_column(String(255))
    size: Mapped[int] = mapped_column(Integer)
    data: Mapped[bytes] = mapped_column(LargeBinary, deferred=True, deferred_raiseload=True)


class LedgerChatFileEvent(Base):
    __tablename__ = "ledger_chat_file_events"
    __table_args__ = (
        CheckConstraint("action IN ('preview', 'download')", name="ck_ledger_chat_file_action"),
        Index("ix_ledger_chat_file_events_file", "file_id", "id"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    file_id: Mapped[int] = mapped_column(ForeignKey("ledger_chat_files.id", ondelete="CASCADE"))
    user_id: Mapped[int] = mapped_column(Integer)
    action: Mapped[Literal["preview", "download"]] = mapped_column(String(8))
    occurred_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)
