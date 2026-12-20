"""Ledger folder sidecars; a filing row is never an access grant."""

from datetime import datetime

from sqlalchemy import JSON, CheckConstraint, ForeignKey, Index, String
from sqlalchemy.orm import Mapped, mapped_column

from app.core.clock import utcnow
from app.db.base import Base


class BookFolderTree(Base):
    """Hierarchy for legacy Record folders, without changing their root schema."""

    __tablename__ = "ld_book_folder_tree"

    folder_id: Mapped[int] = mapped_column(
        ForeignKey("book_folders.id", ondelete="CASCADE"), primary_key=True
    )
    parent_id: Mapped[int | None] = mapped_column(
        ForeignKey("book_folders.id", ondelete="RESTRICT"), index=True
    )
    # Each group is an OR of legacy user/department shares. Groups are ANDed.
    # Retain restrictions that would otherwise disappear on moving a subtree.
    retained_audience: Mapped[list[list[str]]] = mapped_column(JSON, default=list)


class LedgerPostFolder(Base):
    __tablename__ = "ld_post_folders"
    __table_args__ = (
        Index("ix_ld_post_folders_department", "department"),
        {"sqlite_autoincrement": True},
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    department: Mapped[str] = mapped_column(String(128))
    name: Mapped[str] = mapped_column(String(80))
    parent_id: Mapped[int | None] = mapped_column(
        ForeignKey("ld_post_folders.id", ondelete="RESTRICT"), index=True
    )
    # NULL inherits the parent/department. These selectors only narrow it.
    audience_user_ids: Mapped[list[int] | None] = mapped_column(JSON(none_as_null=True))
    retained_user_ids: Mapped[list[int] | None] = mapped_column(JSON(none_as_null=True))


class LedgerPostFolderItem(Base):
    __tablename__ = "ld_post_folder_items"
    __table_args__ = (Index("ix_ld_post_folder_items_root_id", "root_id"),)

    folder_id: Mapped[int] = mapped_column(
        ForeignKey("ld_post_folders.id", ondelete="CASCADE"), primary_key=True
    )
    root_id: Mapped[int] = mapped_column(
        ForeignKey("book_posts.id", ondelete="CASCADE"), primary_key=True
    )
    filed_by_user_id: Mapped[int]
    filed_at: Mapped[datetime] = mapped_column(default=utcnow)


class LedgerFolderRule(Base):
    __tablename__ = "ld_folder_rules"
    __table_args__ = (
        CheckConstraint("kind IN ('record', 'post')", name="ck_ld_folder_rules_kind"),
        CheckConstraint(
            "(kind = 'post' AND department IS NOT NULL) OR "
            "(kind = 'record' AND department IS NULL)",
            name="ck_ld_folder_rules_department",
        ),
        CheckConstraint("mode IN ('all', 'any')", name="ck_ld_folder_rules_mode"),
        Index("ix_ld_folder_rules_owner_kind", "owner_id", "kind"),
        Index("ix_ld_folder_rules_release", "kind", "enabled", "department"),
        {"sqlite_autoincrement": True},
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    owner_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    name: Mapped[str] = mapped_column(String(80))
    kind: Mapped[str] = mapped_column(String(8))
    department: Mapped[str | None] = mapped_column(String(128))
    enabled: Mapped[bool] = mapped_column(default=True)
    mode: Mapped[str] = mapped_column(String(3))
    conditions: Mapped[list[dict[str, str]]] = mapped_column(JSON)
    # Record and correspondence names and IDs have separate namespaces.
    folder_ids: Mapped[list[int]] = mapped_column(JSON)
    invalidated_at: Mapped[datetime | None]
    notice_seen_at: Mapped[datetime | None]
