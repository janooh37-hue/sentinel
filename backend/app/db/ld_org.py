"""Books Ledger organization settings and effective-dated membership grants."""

from __future__ import annotations

from datetime import date, datetime

from sqlalchemy import (
    JSON,
    Boolean,
    CheckConstraint,
    Date,
    DateTime,
    ForeignKey,
    Index,
    String,
    text,
)
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base


class LedgerDepartment(Base):
    __tablename__ = "ledger_departments"

    key: Mapped[str] = mapped_column(String(128), primary_key=True)
    name_en: Mapped[str] = mapped_column(String(128))
    name_ar: Mapped[str | None] = mapped_column(String(128))
    active: Mapped[bool] = mapped_column(Boolean)
    active_since: Mapped[datetime | None] = mapped_column(DateTime)
    supervisor_designation: Mapped[str | None] = mapped_column(String(128))
    primary_reviewer_id: Mapped[int | None] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL")
    )
    vacant_reviewer_id: Mapped[int | None] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL")
    )


class LedgerDepartmentMerge(Base):
    """Only primary assignments follow a merge. Grants and mail keep their own keys."""

    __tablename__ = "ledger_department_merges"
    __table_args__ = (
        CheckConstraint("source <> target", name="ck_ledger_department_merge_distinct"),
    )

    source: Mapped[str] = mapped_column(ForeignKey("ledger_departments.key"), primary_key=True)
    target: Mapped[str] = mapped_column(ForeignKey("ledger_departments.key"))
    merged_at: Mapped[datetime] = mapped_column(DateTime)


class LedgerDutyRoute(Base):
    """A post-specific mapping wins over a unit-wide mapping (designation='')."""

    __tablename__ = "ledger_duty_routes"

    unit: Mapped[str] = mapped_column(String(128), primary_key=True)
    designation: Mapped[str] = mapped_column(String(128), primary_key=True)
    # A retired rule is kept so reverting to the default cannot reopen old mail.
    department: Mapped[str | None] = mapped_column(ForeignKey("ledger_departments.key"))
    changed_at: Mapped[datetime | None] = mapped_column(DateTime)


class LedgerMembership(Base):
    __tablename__ = "ledger_memberships"

    id: Mapped[int] = mapped_column(primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    department: Mapped[str] = mapped_column(String(128))
    starts_at: Mapped[datetime] = mapped_column(DateTime)
    expires_on: Mapped[date | None] = mapped_column(Date)
    removed_at: Mapped[datetime | None] = mapped_column(DateTime)

    __table_args__ = (
        Index(
            "uq_ledger_membership_current",
            "user_id",
            "department",
            unique=True,
            sqlite_where=text("removed_at IS NULL"),
        ),
        Index("ix_ledger_membership_user", "user_id", "department", "starts_at"),
        Index("ix_ledger_membership_department", "department", "removed_at"),
    )


class LedgerMembershipFence(Base):
    """Continuous access proof that outlives the workforce duty journal."""

    __tablename__ = "ledger_membership_fences"

    user_id: Mapped[int] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), primary_key=True
    )
    department: Mapped[str] = mapped_column(String(128), primary_key=True)
    starts_at: Mapped[datetime] = mapped_column(DateTime)
    recorded_at: Mapped[datetime] = mapped_column(DateTime)


class LedgerMemberRole(Base):
    __tablename__ = "ledger_member_roles"

    department: Mapped[str] = mapped_column(String(128), primary_key=True)
    user_id: Mapped[int] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), primary_key=True
    )
    designation: Mapped[str | None] = mapped_column(String(128))
    can_manage: Mapped[bool] = mapped_column(Boolean)
    assigned_at: Mapped[datetime] = mapped_column(DateTime)


class LedgerDesignation(Base):
    __tablename__ = "ledger_designations"

    name: Mapped[str] = mapped_column(String(128), primary_key=True)
    name_ar: Mapped[str | None] = mapped_column(String(128))
    level: Mapped[str] = mapped_column(String(16))
    primary_user_id: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"))
    vacant_holder_id: Mapped[int | None] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL")
    )
    requires_review: Mapped[bool] = mapped_column(Boolean)
    review_via: Mapped[list[str]] = mapped_column(JSON)
    # NULL means the default contact policy; [] explicitly permits no recipients.
    direct_to: Mapped[list[str] | None] = mapped_column(JSON(none_as_null=True))

    __table_args__ = (
        CheckConstraint(
            "level IN ('employee', 'supervisor', 'head', 'project', 'director')",
            name="ck_ledger_designation_level",
        ),
    )


class LedgerReportingLine(Base):
    __tablename__ = "ledger_reporting_lines"

    user_id: Mapped[int] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), primary_key=True
    )
    supervisor_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))

    __table_args__ = (
        CheckConstraint("user_id <> supervisor_id", name="ck_ledger_reporting_not_self"),
    )
