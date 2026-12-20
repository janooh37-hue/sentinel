"""Ledger proposals are separate from official Record revisions and signatures."""

from datetime import datetime
from typing import Literal

from sqlalchemy import (
    CheckConstraint,
    ForeignKey,
    ForeignKeyConstraint,
    LargeBinary,
    String,
    UniqueConstraint,
)
from sqlalchemy.orm import Mapped, mapped_column

from app.core.clock import utcnow
from app.db.base import Base

CopyReviewAction = Literal["approve", "return", "reject", "release"]


class LedgerWorkingCopy(Base):
    __tablename__ = "ledger_working_copies"
    __table_args__ = (
        UniqueConstraint("post_id", "book_id", "base_version_id", name="uq_ledger_working_copy"),
        {"sqlite_autoincrement": True},
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    post_id: Mapped[int] = mapped_column(ForeignKey("book_posts.id", ondelete="CASCADE"))
    book_id: Mapped[int] = mapped_column(ForeignKey("books.id", ondelete="CASCADE"))
    base_version_id: Mapped[int] = mapped_column(ForeignKey("book_versions.id", ondelete="CASCADE"))
    revision: Mapped[int]
    released_revision: Mapped[int | None]
    published_version_no: Mapped[int | None]


class LedgerWorkingCopyVersion(Base):
    __tablename__ = "ledger_working_copy_versions"

    copy_id: Mapped[int] = mapped_column(
        ForeignKey("ledger_working_copies.id", ondelete="CASCADE"), primary_key=True
    )
    number: Mapped[int] = mapped_column(primary_key=True)
    editor_id: Mapped[int]
    created_at: Mapped[datetime] = mapped_column(default=utcnow)
    size: Mapped[int]
    sha256: Mapped[str] = mapped_column(String(64))
    data: Mapped[bytes] = mapped_column(LargeBinary, deferred=True)


class LedgerWorkingCopyReview(Base):
    __tablename__ = "ledger_working_copy_reviews"
    __table_args__ = (
        ForeignKeyConstraint(
            ("copy_id", "copy_revision"),
            ("ledger_working_copy_versions.copy_id", "ledger_working_copy_versions.number"),
            ondelete="CASCADE",
        ),
        CheckConstraint(
            "action IN ('approve', 'return', 'reject', 'release')",
            name="ck_ledger_working_copy_review_action",
        ),
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    copy_id: Mapped[int] = mapped_column(index=True)
    copy_revision: Mapped[int]
    post_revision: Mapped[int]
    actor_id: Mapped[int]
    action: Mapped[CopyReviewAction] = mapped_column(String(8))
    created_at: Mapped[datetime] = mapped_column(default=utcnow)
