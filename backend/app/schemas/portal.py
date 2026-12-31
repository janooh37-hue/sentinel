"""Schemas for the employee page (``/me``) and its office side."""

from __future__ import annotations

from datetime import date, datetime
from typing import Any, Literal

from pydantic import BaseModel, Field, field_validator
from pydantic_core import to_json

from app.schemas._base import ORMBase

PortalRequestStatus = Literal["pending", "accepted", "declined"]
PortalDocType = Literal["uae_id", "passport"]


class PortalCodeIn(BaseModel):
    employee_number: str = Field(min_length=1, max_length=16)


class PortalCodeOut(BaseModel):
    """How this person signs in. ``office``: neither a mobile nor an Emirates ID is on file."""

    way: Literal["code", "id", "office"]
    resend_after_seconds: int
    valid_minutes: int


class PortalCheckIn(BaseModel):
    employee_number: str = Field(min_length=1, max_length=16)
    code: str = Field(min_length=1, max_length=16)


class PortalCheckOut(BaseModel):
    needs_id: bool


class PortalSignInIn(PortalCheckIn):
    # The last four digits of the Emirates ID number, when the office has it.
    id_digits: str = Field(default="", max_length=16)


class PortalIdSignInIn(BaseModel):
    employee_number: str = Field(min_length=1, max_length=16)
    emirates_id: str = Field(min_length=1, max_length=32)


class PortalIdSignInOut(BaseModel):
    """``waiting``: the office must approve this phone first."""

    state: Literal["open", "waiting", "declined"]
    # Only the waiting phone sees this. Staff enter the number the employee reads out.
    match: str | None = None
    decline_reason: str | None = None


class PortalKeyOptions(BaseModel):
    """What the browser passes to the phone (WebAuthn)."""

    options: dict[str, Any]


class PortalKeyIn(BaseModel):
    """What the phone answered (WebAuthn)."""

    credential: dict[str, Any]

    @field_validator("credential")
    @classmethod
    def validate_credential_text(cls, value: dict[str, Any]) -> dict[str, Any]:
        # Unlike the typed string inputs, opaque WebAuthn fields bypass Pydantic's
        # UTF-8 checks. Validate nested text before consuming a challenge or using an ID.
        to_json(value)
        return value


class PortalUnlockIn(BaseModel):
    credential_id: str = Field(min_length=1, max_length=1400)


class PortalDocument(BaseModel):
    doc_type: PortalDocType
    # Only the last characters leave the server.
    number_hint: str | None = None
    on_file: bool = False
    expiry_date: date | None = None
    days_remaining: int | None = None


class PortalBalance(BaseModel):
    annual_remaining: float
    annual_total: float
    annual_taken: float
    sick_remaining: float
    eligible: bool


class PortalMe(ORMBase):
    employee_id: str
    name_en: str
    name_ar: str | None = None
    position_en: str | None = None
    position_ar: str | None = None
    department: str | None = None
    joined: date | None = None
    language: Literal["ar", "en"]
    # The sign-in before this one.
    last_opened: datetime | None = None
    # Changes when the photo does; None without a photo.
    photo_version: str | None = None
    mobile_hint: str | None = None
    iban_hint: str | None = None
    documents: list[PortalDocument]
    balance: PortalBalance | None = None
    pending_requests: int
    # What the employee already asked the office to change, so it is not asked again.
    pending_fields: list[str]


class PortalLeave(BaseModel):
    type_en: str
    type_ar: str
    start_date: date
    end_date: date
    days: int
    status: str


class PortalViolation(BaseModel):
    type_en: str
    type_ar: str
    date: date
    deduction_days: int
    status: str


class PortalAttendanceDay(BaseModel):
    date: date
    first_seen: str
    last_seen: str | None = None


class PortalAttendance(BaseModel):
    month: str
    linked: bool
    days: list[PortalAttendanceDay]


class PortalServiceField(ORMBase):
    key: str
    kind: Literal["text", "note", "number", "date", "choice", "iban"]
    required: bool
    options: list[str]


class PortalServicePaper(ORMBase):
    key: str
    required: bool
    may_lack: bool
    # [field, value]: asked for only then.
    only_if: tuple[str, str] | None = None


class PortalServiceRead(ORMBase):
    key: str
    fields: list[PortalServiceField]
    papers: list[PortalServicePaper]


class PortalMobileIn(BaseModel):
    mobile: str = Field(min_length=1, max_length=40)


class PortalFile(BaseModel):
    key: str
    is_pdf: bool


class PortalRequestRead(ORMBase):
    id: int
    # A key of the service list, "profile" for changed details, or "sign_in" for a phone.
    kind: str
    details: dict[str, Any] = Field(default_factory=dict)
    status: PortalRequestStatus
    decline_reason: str | None = None
    created_at: datetime
    handled_at: datetime | None = None


class PortalPhoneRead(ORMBase):
    id: int
    label: str
    created_at: datetime
    last_used_at: datetime
    # The phone this page is open on.
    current: bool


class PortalRequestStaffRead(PortalRequestRead):
    employee_id: str
    employee_name_en: str
    employee_name_ar: str | None = None
    files: list[PortalFile] = Field(default_factory=list)
    # A new mobile or bank account: the office makes sure who is asking first.
    needs_identity: bool = False
    # The number to call for that. Without one, the employee comes in person.
    call_mobile: str | None = None
    # For a new profile photo: the one it would replace.
    current_photo_version: str | None = None
    handled_by_name: str | None = None


class PortalRequestList(BaseModel):
    items: list[PortalRequestStaffRead]
    next_page: int | None = None


class PortalAcceptIn(BaseModel):
    identity_checked: bool = False
    match: str | None = Field(default=None, max_length=4)


class PortalDeclineIn(BaseModel):
    reason: str = Field(min_length=1, max_length=500)


class PortalInviteIn(BaseModel):
    employee_id: str = Field(min_length=1, max_length=16)


class PortalLinkOut(BaseModel):
    # Empty until the page has its own address.
    url: str | None = None
    can_send: bool


class PortalReadiness(BaseModel):
    staff: int
    ready: int
    # Neither a mobile nor an Emirates ID number: they must visit the office.
    cannot: list[str]
    # No mobile: they sign in with the Emirates ID number alone.
    id_only: list[str]
    # No Emirates ID number: they sign in with the code alone.
    code_only: list[str]


__all__ = [
    "PortalAcceptIn",
    "PortalAttendance",
    "PortalAttendanceDay",
    "PortalBalance",
    "PortalCheckIn",
    "PortalCheckOut",
    "PortalCodeIn",
    "PortalCodeOut",
    "PortalDeclineIn",
    "PortalDocType",
    "PortalDocument",
    "PortalFile",
    "PortalIdSignInIn",
    "PortalIdSignInOut",
    "PortalInviteIn",
    "PortalKeyIn",
    "PortalKeyOptions",
    "PortalLeave",
    "PortalLinkOut",
    "PortalMe",
    "PortalMobileIn",
    "PortalPhoneRead",
    "PortalReadiness",
    "PortalRequestList",
    "PortalRequestRead",
    "PortalRequestStaffRead",
    "PortalServiceField",
    "PortalServicePaper",
    "PortalServiceRead",
    "PortalSignInIn",
    "PortalUnlockIn",
    "PortalViolation",
]
