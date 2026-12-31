"""Schemas for the Find or do command palette."""

from __future__ import annotations

from pydantic import BaseModel, Field


class PalettePerson(BaseModel):
    id: str
    name_en: str
    name_ar: str | None = None
    path: str
    actions: list[PaletteAction] = Field(default_factory=list)


class PaletteRecord(BaseModel):
    id: int
    ref: str
    subject: str | None = None
    category_name_en: str | None = None
    category_name_ar: str | None = None
    path: str


class PalettePage(BaseModel):
    key: str
    path: str


class PaletteAction(BaseModel):
    key: str
    path: str
    # Set when the action is for one person.
    for_name_en: str | None = None
    for_name_ar: str | None = None
    params: dict[str, str] = Field(default_factory=dict)


class PaletteResult(BaseModel):
    people: list[PalettePerson] = Field(default_factory=list)
    records: list[PaletteRecord] = Field(default_factory=list)
    pages: list[PalettePage] = Field(default_factory=list)
    actions: list[PaletteAction] = Field(default_factory=list)


PalettePerson.model_rebuild()

__all__ = [
    "PaletteAction",
    "PalettePage",
    "PalettePerson",
    "PaletteRecord",
    "PaletteResult",
]
