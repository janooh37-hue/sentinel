from __future__ import annotations

from datetime import date, datetime
from typing import Literal

from pydantic import BaseModel

from app.schemas._base import ORMBase


class ExpiryReview(BaseModel):
    expiry: date | None
    passport_no: str | None
    today: date
    digest: str


class ExpiryItemOut(BaseModel):
    employee_id: str
    name_en: str
    name_ar: str | None = None
    doc_type: str
    expiry_date: str
    days_remaining: int
    bucket: str
    #: Set for a training certificate, which opens its course.
    course_id: int | None = None
    course_name: str | None = None


class ExpirySummaryOut(BaseModel):
    expired: int
    critical: int
    urgent: int


ExpiryActiveStage = Literal["needs_action", "told", "with_authority"]
ExpiryBoardStage = Literal["needs_action", "told", "with_authority", "renewed"]


class ExpiryBoardCardOut(ORMBase):
    employee_id: str
    name_en: str
    name_ar: str | None = None
    doc_type: Literal["uae_id", "passport"]
    expiry_date: date
    days_remaining: int
    stage: ExpiryBoardStage
    stage_since: datetime | None = None
    no_news_days: int | None = None
    has_usable_phone: bool
    message_language: Literal["ar", "en"]
    message_text: str


class ExpiryMissingDateOut(BaseModel):
    employee_id: str
    name_en: str
    name_ar: str | None = None
    doc_type: Literal["uae_id", "passport"]


class ExpiryBoardOut(BaseModel):
    items: list[ExpiryBoardCardOut]
    missing: list[ExpiryMissingDateOut]


class ExpiryStageIn(BaseModel):
    employee_id: str
    doc_type: Literal["uae_id", "passport"]
    expiry_date: date
    seen_stage: ExpiryActiveStage
    stage: ExpiryActiveStage


class ExpiryStageOut(ORMBase):
    employee_id: str
    doc_type: Literal["uae_id", "passport"]
    expiry_date: date
    stage: ExpiryActiveStage
    stage_since: datetime | None = None
