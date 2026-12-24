from __future__ import annotations

from datetime import date

from pydantic import BaseModel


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
