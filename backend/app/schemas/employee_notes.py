"""Schemas for notes on an employee's page."""

from __future__ import annotations

from datetime import datetime

from pydantic import BaseModel, Field

from app.schemas._base import ORMBase


class EmployeeNoteRead(ORMBase):
    id: int
    employee_id: str
    body: str
    pinned: bool
    author_user_id: int | None = None
    author_name: str
    author_name_ar: str | None = None
    created_at: datetime
    updated_at: datetime
    can_delete: bool


class EmployeeNoteList(BaseModel):
    items: list[EmployeeNoteRead]


class EmployeeNoteCreate(BaseModel):
    body: str = Field(min_length=1, max_length=2000)
    pinned: bool = False


class EmployeeNotePatch(BaseModel):
    pinned: bool


__all__ = ["EmployeeNoteCreate", "EmployeeNoteList", "EmployeeNotePatch", "EmployeeNoteRead"]
