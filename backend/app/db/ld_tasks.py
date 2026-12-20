"""Department work, release-time audiences and private inbox state."""

from __future__ import annotations

from datetime import datetime
from typing import Literal

from sqlalchemy import CheckConstraint, ForeignKey, ForeignKeyConstraint, Index, String
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base

TaskState = Literal["unassigned", "assigned", "in_progress", "completed"]


class LedgerDepartmentTask(Base):
    __tablename__ = "ledger_department_tasks"
    __table_args__ = (
        CheckConstraint(
            "state IN ('unassigned','assigned','in_progress','completed')",
            name="ck_ledger_department_tasks_state",
        ),
        Index("ix_ledger_department_tasks_handler", "handler_id", "department"),
    )

    root_id: Mapped[int] = mapped_column(
        ForeignKey("book_posts.id", ondelete="CASCADE"), primary_key=True
    )
    department: Mapped[str] = mapped_column(String(128), primary_key=True)
    latest_post_id: Mapped[int] = mapped_column(ForeignKey("book_posts.id"))
    state: Mapped[TaskState] = mapped_column(String(16))
    revision: Mapped[int] = mapped_column(default=1)
    handler_id: Mapped[int | None] = mapped_column(ForeignKey("users.id"))
    completed_by_id: Mapped[int | None] = mapped_column(ForeignKey("users.id"))
    completed_at: Mapped[datetime | None]
    archived_by_id: Mapped[int | None] = mapped_column(ForeignKey("users.id"))
    archived_at: Mapped[datetime | None]


class LedgerTaskEnvelope(Base):
    __tablename__ = "ledger_task_envelopes"
    __table_args__ = (
        ForeignKeyConstraint(
            ["root_id", "department"],
            ["ledger_department_tasks.root_id", "ledger_department_tasks.department"],
            ondelete="CASCADE",
        ),
        Index("ix_ledger_task_envelopes_thread_department", "root_id", "department", "released_at"),
    )

    post_id: Mapped[int] = mapped_column(
        ForeignKey("book_posts.id", ondelete="CASCADE"), primary_key=True
    )
    department: Mapped[str] = mapped_column(String(128), primary_key=True)
    root_id: Mapped[int]
    released_at: Mapped[datetime]


class LedgerTaskRecipient(Base):
    """Which authority actually included a specific delivery at release."""

    __tablename__ = "ledger_task_recipients"

    delivery_id: Mapped[int] = mapped_column(
        ForeignKey("post_deliveries.id", ondelete="CASCADE"), primary_key=True
    )
    department: Mapped[str] = mapped_column(String(128), primary_key=True)


class LedgerTaskNamedRecipient(Base):
    """An independent named delivery must survive loss of a department role."""

    __tablename__ = "ledger_task_named_recipients"

    delivery_id: Mapped[int] = mapped_column(
        ForeignKey("post_deliveries.id", ondelete="CASCADE"), primary_key=True
    )


class LedgerTaskEvent(Base):
    __tablename__ = "ledger_task_events"
    __table_args__ = (
        ForeignKeyConstraint(
            ["root_id", "department"],
            ["ledger_department_tasks.root_id", "ledger_department_tasks.department"],
            ondelete="CASCADE",
        ),
        Index("ix_ledger_task_events_task", "root_id", "department", "id"),
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    root_id: Mapped[int]
    department: Mapped[str] = mapped_column(String(128))
    post_id: Mapped[int] = mapped_column(ForeignKey("book_posts.id"))
    action: Mapped[str] = mapped_column(String(16))
    actor_id: Mapped[int | None] = mapped_column(ForeignKey("users.id"))
    handler_id: Mapped[int | None] = mapped_column(ForeignKey("users.id"))
    at: Mapped[datetime]


class LedgerPostPreference(Base):
    __tablename__ = "ledger_post_preferences"

    post_id: Mapped[int] = mapped_column(
        ForeignKey("book_posts.id", ondelete="CASCADE"), primary_key=True
    )
    user_id: Mapped[int] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), primary_key=True
    )
    read_overridden: Mapped[bool] = mapped_column(default=False)
    read_at: Mapped[datetime | None]
    archived_at: Mapped[datetime | None]


class LedgerRecordPreference(Base):
    """Tied to the delivery, so opening a recalled send cannot complete a resend."""

    __tablename__ = "ledger_record_preferences"

    recipient_id: Mapped[int] = mapped_column(
        ForeignKey("book_recipients.id", ondelete="CASCADE"), primary_key=True
    )
    read_overridden: Mapped[bool] = mapped_column(default=False)
    read_at: Mapped[datetime | None]
    opened_at: Mapped[datetime | None]
