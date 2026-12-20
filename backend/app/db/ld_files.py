"""Deliberate attachment activity, independent of message openings and tasks."""

from datetime import datetime
from typing import Literal

from sqlalchemy import CheckConstraint, ForeignKey, Index, String
from sqlalchemy.orm import Mapped, mapped_column

from app.core.clock import utcnow
from app.db.base import Base

type FileAction = Literal["preview", "download"]


class LedgerFileEvent(Base):
    __tablename__ = "ledger_file_events"
    __table_args__ = (
        CheckConstraint("action IN ('preview', 'download')", name="ck_ld_file_event_action"),
        Index("ix_ld_file_events_post_id", "post_id", "id"),
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    post_id: Mapped[int] = mapped_column(ForeignKey("book_posts.id", ondelete="CASCADE"))
    # Snapshots retain attribution when the file is replaced during review or
    # the employee changes name / leaves. Neither FK would be appropriate.
    file_id: Mapped[int]
    file_name: Mapped[str] = mapped_column(String(255))
    user_id: Mapped[int]
    name: Mapped[str] = mapped_column(String(256))
    name_ar: Mapped[str | None] = mapped_column(String(256))
    action: Mapped[FileAction] = mapped_column(String(8))
    at: Mapped[datetime] = mapped_column(default=utcnow)
