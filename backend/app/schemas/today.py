"""Schemas for Today: one list of work, plus strictly private reminders."""

from __future__ import annotations

from datetime import date, datetime
from typing import Literal

from pydantic import BaseModel, Field, model_validator

from app.schemas._base import ORMBase

TodaySourceKey = Literal["sign", "returned", "renewals", "scans", "tasks", "requests"]
TodayItemKind = Literal["sign", "review", "returned", "renewal", "scan", "task", "request"]
ReminderLinkKind = Literal["employee", "book"]


class TodayItem(BaseModel):
    id: str
    kind: TodayItemKind
    # Data-driven title (subject, employee name, filename). Empty for summaries
    # the client labels in its own language (signing count, scan count).
    title: str = ""
    title_ar: str | None = None
    subtitle: str | None = None
    subtitle_ar: str | None = None
    link: str
    due_date: date | None = None
    sort_date: date
    count: int | None = None
    employee_id: str | None = None
    book_id: int | None = None
    ref: str | None = None


class TodaySource(BaseModel):
    key: TodaySourceKey
    ok: bool
    error_code: str | None = None
    items: list[TodayItem] = Field(default_factory=list)


class ReminderRead(ORMBase):
    id: int
    text: str
    due_date: date
    snoozed_until: date | None = None
    effective_date: date
    done_at: datetime | None = None
    link_kind: ReminderLinkKind | None = None
    link_id: str | None = None
    created_at: datetime


class ReminderCreate(BaseModel):
    text: str = Field(min_length=1, max_length=500)
    due_date: date
    link_kind: ReminderLinkKind | None = None
    link_id: str | None = None

    @model_validator(mode="after")
    def check_link(self) -> ReminderCreate:
        if (self.link_kind is None) != (self.link_id is None):
            raise ValueError("link_kind and link_id must be given together")
        return self


class ReminderUpdate(BaseModel):
    done: bool | None = None
    snooze_days: int | None = Field(default=None, ge=1, le=60)
    snooze_until: date | None = None

    @model_validator(mode="after")
    def check_change(self) -> ReminderUpdate:
        if self.done is None and self.snooze_days is None and self.snooze_until is None:
            raise ValueError("Nothing to change")
        return self


class TodayRead(BaseModel):
    sources: list[TodaySource]
    reminders: list[ReminderRead]


__all__ = [
    "ReminderCreate",
    "ReminderRead",
    "ReminderUpdate",
    "TodayItem",
    "TodayRead",
    "TodaySource",
    "TodaySourceKey",
]
