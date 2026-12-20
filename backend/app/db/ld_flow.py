"""Ledger route state, conversation references and immutable review history."""

from datetime import datetime
from typing import Literal

from sqlalchemy import JSON, ForeignKey, Index, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from app.core.clock import utcnow
from app.db.base import Base

PostLevel = Literal["general", "personal", "secret", "directed"]
PostPriority = Literal["normal", "high"]
PostState = Literal["draft", "review", "returned", "rejected", "released", "recalled"]
RestrictedOutcome = Literal["blocked", "limited", "full"]


class LedgerPostReference(Base):
    __tablename__ = "ledger_post_references"
    __table_args__ = (Index("ix_ledger_post_references_ref", "ref"),)

    post_id: Mapped[int] = mapped_column(
        ForeignKey("book_posts.id", ondelete="CASCADE"), primary_key=True
    )
    root_id: Mapped[int]
    ref: Mapped[str] = mapped_column(String(32))
    previous: Mapped[bool]
    # Only envelopes present at cutover keep legacy implicit forward history.
    historical: Mapped[bool]


class LedgerFlow(Base):
    __tablename__ = "ledger_flows"
    __table_args__ = (
        Index("ix_ledger_flows_review", "state", "reviewer_id"),
        Index("ix_ledger_flows_origin", "department", "state", "released_at"),
        Index("ix_ledger_flows_root", "root_id"),
        Index("ix_ledger_flows_recall", "recall_id"),
    )

    post_id: Mapped[int] = mapped_column(
        ForeignKey("book_posts.id", ondelete="CASCADE"), primary_key=True
    )
    department: Mapped[str | None] = mapped_column(String(128))
    departments: Mapped[list[str]] = mapped_column(JSON, default=list)
    named_ids: Mapped[list[int]] = mapped_column(JSON, default=list)
    level: Mapped[PostLevel] = mapped_column(String(12), default="general")
    priority: Mapped[PostPriority] = mapped_column(String(8), default="normal")
    ref: Mapped[str | None] = mapped_column(String(32))
    root_id: Mapped[int | None]
    state: Mapped[PostState] = mapped_column(String(10), default="draft")
    released_at: Mapped[datetime | None]
    reviewer_id: Mapped[int | None]
    review_requires_origin: Mapped[bool] = mapped_column(default=False)
    review_needs_membership: Mapped[bool] = mapped_column(default=False)
    reviewer_override: Mapped[bool] = mapped_column(default=False)
    # Pending and approved checkpoint identities. Keep the required position's
    # original assignee distinct from the person who actually acted for it.
    steps: Mapped[list[int | None]] = mapped_column(JSON, default=list)
    approved: Mapped[list[int | None]] = mapped_column(JSON, default=list)
    reviewers: Mapped[list[int]] = mapped_column(JSON, default=list)
    replacements: Mapped[dict[str, int | None]] = mapped_column(JSON, default=dict)
    recall_id: Mapped[int | None]
    recall_suspended: Mapped[bool] = mapped_column(default=False)
    recall_requires_origin: Mapped[bool] = mapped_column(default=False)
    recall_needs_membership: Mapped[bool] = mapped_column(default=False)
    forward_depends_on_delivery: Mapped[bool] = mapped_column(default=False)
    original_revision: Mapped[int | None]
    content_revision: Mapped[int | None]
    removed_file_ids: Mapped[list[int]] = mapped_column(JSON, default=list)
    permits: Mapped[list[dict[str, int]]] = mapped_column(JSON, default=list)


class LedgerFlowVersion(Base):
    __tablename__ = "ledger_flow_versions"

    post_id: Mapped[int] = mapped_column(
        ForeignKey("book_posts.id", ondelete="CASCADE"), primary_key=True
    )
    revision: Mapped[int] = mapped_column(primary_key=True)
    actor_id: Mapped[int]
    at: Mapped[datetime] = mapped_column(default=utcnow)
    subject: Mapped[str] = mapped_column(Text)
    body_html: Mapped[str] = mapped_column(Text)
    named_ids: Mapped[list[int]] = mapped_column(JSON)
    departments: Mapped[list[str]] = mapped_column(JSON)
    level: Mapped[PostLevel] = mapped_column(String(12))
    priority: Mapped[PostPriority] = mapped_column(String(8))
    file_ids: Mapped[list[int]] = mapped_column(JSON)
    pins: Mapped[list[dict[str, int]]] = mapped_column(JSON)


class LedgerFlowEvent(Base):
    __tablename__ = "ledger_flow_events"
    __table_args__ = (Index("ix_ledger_flow_events_post", "post_id", "id"),)

    id: Mapped[int] = mapped_column(primary_key=True)
    post_id: Mapped[int] = mapped_column(ForeignKey("book_posts.id", ondelete="CASCADE"))
    actor_id: Mapped[int | None]
    at: Mapped[datetime] = mapped_column(default=utcnow)
    revision: Mapped[int]
    action: Mapped[str] = mapped_column(String(24))
    reason: Mapped[str | None] = mapped_column(Text)
    audience: Mapped[list[int] | None] = mapped_column(JSON, nullable=True)
    level: Mapped[PostLevel] = mapped_column(String(12))


class LedgerFlowNote(Base):
    __tablename__ = "ledger_flow_notes"

    id: Mapped[int] = mapped_column(primary_key=True)
    post_id: Mapped[int] = mapped_column(
        ForeignKey("book_posts.id", ondelete="CASCADE"), index=True
    )
    actor_id: Mapped[int]
    at: Mapped[datetime] = mapped_column(default=utcnow)
    body: Mapped[str] = mapped_column(Text)
    audience: Mapped[list[int]] = mapped_column(JSON)
    all_reviewers: Mapped[bool]
    level: Mapped[PostLevel] = mapped_column(String(12))


class LedgerFlowSharedFile(Base):
    __tablename__ = "ledger_flow_shared_files"

    file_id: Mapped[int] = mapped_column(
        ForeignKey("post_attachments.id", ondelete="CASCADE"), primary_key=True
    )
    source_id: Mapped[int]
    source_post_id: Mapped[int]
    via_id: Mapped[int | None]
    actor_id: Mapped[int]


class LedgerRestrictedAttempt(Base):
    __tablename__ = "ledger_restricted_attempts"

    id: Mapped[int] = mapped_column(primary_key=True)
    post_id: Mapped[int | None]
    actor_id: Mapped[int]
    recipient_id: Mapped[int]
    record_ref: Mapped[str] = mapped_column(String(128))
    at: Mapped[datetime] = mapped_column(default=utcnow)
    outcome: Mapped[RestrictedOutcome] = mapped_column(String(8))
