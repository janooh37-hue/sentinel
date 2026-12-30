"""Employee schemas.

Two non-obvious rules enforced here so the route layer stays thin:

* **Canonical status.** v3 stored bilingual labels like ``"Active - نشط"`` in
  the spreadsheet, but Phase 02's importer collapsed them to the English half
  before insert. Phase 03 locks that in: the API only accepts and returns
  ``Active``, ``Resigned``, ``Terminated``, ``Transferred``, ``Loaned``. Frontend renders the
  bilingual label from i18n.
* **status / end_date invariant.** Mirrors v3.5.4's
  ``_emp_sync_end_date_widget`` (line 3282): once an employee is no longer
  working (Active or Loaned), an ``end_date`` is required. We enforce it on Create and on Update
  (where the validator has to merge the patch against the current row, hence
  :func:`validate_status_end_date` exposed for the service layer to call).
"""

from __future__ import annotations

from datetime import date, datetime
from typing import Final, Literal, NotRequired

from pydantic import BaseModel, Field, field_validator, model_validator
from typing_extensions import TypedDict

from app.core.duty import DutyUnitName, ScheduleUnit
from app.core.employee_number import is_employee_number
from app.core.employee_site import DEFAULT_SITE, EmployeeSite
from app.schemas._base import ORMBase

# Canonical English-only status values stored in DB.
EMPLOYEE_STATUS_ACTIVE: Final = "Active"
EMPLOYEE_STATUS_RESIGNED: Final = "Resigned"
EMPLOYEE_STATUS_TERMINATED: Final = "Terminated"
# Moved to another site. Like the other non-Active statuses it takes the
# employee off rosters/timesheets/shifts, but it can be temporary: an optional
# `transfer_return_date` brings them back to Active via the daily job.
EMPLOYEE_STATUS_TRANSFERRED: Final = "Transferred"
# Working with us on loan (ملحق). Behaves exactly like Active.
EMPLOYEE_STATUS_LOANED: Final = "Loaned"

EmployeeStatus = Literal["Active", "Resigned", "Terminated", "Transferred", "Loaned"]
EMPLOYEE_STATUSES: Final[tuple[EmployeeStatus, ...]] = (
    EMPLOYEE_STATUS_ACTIVE,
    EMPLOYEE_STATUS_RESIGNED,
    EMPLOYEE_STATUS_TERMINATED,
    EMPLOYEE_STATUS_TRANSFERRED,
    EMPLOYEE_STATUS_LOANED,
)
# Statuses that keep the employee on rosters/timesheets/shifts: every
# "is this employee active?" gate uses this set.
WORKING_STATUSES: Final[frozenset[str]] = frozenset(
    {EMPLOYEE_STATUS_ACTIVE, EMPLOYEE_STATUS_LOANED}
)

MsgLanguage = Literal["ar", "en"]

# Upper bounds for free-text fields so a single write can't bloat the shared DB
# (API-02). Short identity/contact fields get a tight cap; free-form prose
# (notes/other) gets a generous one.
_SHORT_TEXT_MAX: Final = 256
_FIELD_TEXT_MAX: Final = 128
_LONG_TEXT_MAX: Final = 4000


def validate_status_end_date(status: str, end_date: date | None) -> None:
    """Raise ``ValueError`` if status implies an end_date and one is missing.

    Exposed at module level so the service layer can re-run it after merging
    a partial PATCH against the current DB row.
    """
    if status not in WORKING_STATUSES and end_date is None:
        raise ValueError(f"end_date is required when status is {status!r}")


def validate_transfer_fields(
    status: str,
    end_date: date | None,
    transfer_site: str | None,
    transfer_return_date: date | None,
) -> None:
    """Raise ``ValueError`` when the transfer fields don't fit ``status``.

    ``status`` is the *requested* target (before a future date is turned into a
    scheduled change). Transferred needs a non-blank destination site; the
    optional expected return date must fall after the effective date and is
    meaningless for any other status.
    """
    if status == EMPLOYEE_STATUS_TRANSFERRED:
        if transfer_site is None or not transfer_site.strip():
            raise ValueError("transfer_site is required when status is 'Transferred'")
        if (
            transfer_return_date is not None
            and end_date is not None
            and transfer_return_date <= end_date
        ):
            raise ValueError("transfer_return_date must be after end_date")
    elif transfer_return_date is not None:
        raise ValueError("transfer_return_date is only valid when status is 'Transferred'")


class EmployeeCreate(BaseModel):
    id: str = Field(min_length=1, max_length=16)
    name_en: str = Field(min_length=1, max_length=256)
    name_ar: str | None = Field(default=None, max_length=_SHORT_TEXT_MAX)
    dob: date | None = None
    doj: date | None = None
    doj_company: date | None = None
    status: EmployeeStatus = EMPLOYEE_STATUS_ACTIVE
    end_date: date | None = None
    # Destination site — required when status is Transferred, else ignored.
    transfer_site: str | None = Field(default=None, max_length=_FIELD_TEXT_MAX)
    # Optional expected return; the daily job reactivates on this date.
    transfer_return_date: date | None = None
    site: EmployeeSite = DEFAULT_SITE
    department: str | None = Field(default=None, max_length=_SHORT_TEXT_MAX)
    position: str | None = Field(default=None, max_length=_SHORT_TEXT_MAX)
    position_ar: str | None = Field(default=None, max_length=_SHORT_TEXT_MAX)
    other: str | None = Field(default=None, max_length=_LONG_TEXT_MAX)
    duty_unit: DutyUnitName | None = Field(default=None, max_length=_FIELD_TEXT_MAX)
    duty_post: str | None = Field(default=None, max_length=_FIELD_TEXT_MAX)
    # Female staff only: whose schedule they follow. None = Official Hours.
    works_with: ScheduleUnit | None = None
    notes: str | None = Field(default=None, max_length=_LONG_TEXT_MAX)
    passport_no: str | None = Field(default=None, max_length=_FIELD_TEXT_MAX)
    uae_id_no: str | None = Field(default=None, max_length=_FIELD_TEXT_MAX)
    nationality: str | None = Field(default=None, max_length=_FIELD_TEXT_MAX)
    contact: str | None = Field(default=None, max_length=_FIELD_TEXT_MAX)
    msg_language: MsgLanguage = "ar"
    passport_expiry: date | None = None
    uae_id_expiry: date | None = None
    iban: str | None = Field(default=None, max_length=_FIELD_TEXT_MAX)

    @field_validator("id")
    @classmethod
    def _check_number(cls, value: str) -> str:
        number = value.strip().upper()
        if not is_employee_number(number):
            raise ValueError("Use G or T followed by 3 or 4 digits.")
        return number

    @model_validator(mode="after")
    def _check_status_end_date(self) -> EmployeeCreate:
        validate_status_end_date(self.status, self.end_date)
        validate_transfer_fields(
            self.status, self.end_date, self.transfer_site, self.transfer_return_date
        )
        return self


class EmployeeUpdate(BaseModel):
    name_en: str | None = Field(default=None, min_length=1, max_length=256)
    name_ar: str | None = Field(default=None, max_length=_SHORT_TEXT_MAX)
    dob: date | None = None
    doj: date | None = None
    doj_company: date | None = None
    status: EmployeeStatus | None = None
    end_date: date | None = None
    transfer_site: str | None = Field(default=None, max_length=_FIELD_TEXT_MAX)
    transfer_return_date: date | None = None
    # Write-only: the date recorded in status history when this patch moves a
    # non-working employee back to work or swaps Active <-> Loaned (defaults to
    # today). Never stored on the employee row; `end_date` still clears on reactivation.
    effective_date: date | None = None
    # Write-only: the employee's updated_at as the editor loaded the record.
    # When it differs from the current row the edit is refused before any write.
    # Never stored on the employee row.
    seen_at: datetime | None = None
    site: EmployeeSite | None = None
    department: str | None = Field(default=None, max_length=_SHORT_TEXT_MAX)
    position: str | None = Field(default=None, max_length=_SHORT_TEXT_MAX)
    position_ar: str | None = Field(default=None, max_length=_SHORT_TEXT_MAX)
    other: str | None = Field(default=None, max_length=_LONG_TEXT_MAX)
    duty_unit: DutyUnitName | None = Field(default=None, max_length=_FIELD_TEXT_MAX)
    duty_post: str | None = Field(default=None, max_length=_FIELD_TEXT_MAX)
    # Female staff only: whose schedule they follow. None = Official Hours.
    works_with: ScheduleUnit | None = None
    notes: str | None = Field(default=None, max_length=_LONG_TEXT_MAX)
    passport_no: str | None = Field(default=None, max_length=_FIELD_TEXT_MAX)
    uae_id_no: str | None = Field(default=None, max_length=_FIELD_TEXT_MAX)
    nationality: str | None = Field(default=None, max_length=_FIELD_TEXT_MAX)
    contact: str | None = Field(default=None, max_length=_FIELD_TEXT_MAX)
    msg_language: MsgLanguage | None = None
    passport_expiry: date | None = None
    uae_id_expiry: date | None = None
    iban: str | None = Field(default=None, max_length=_FIELD_TEXT_MAX)

    # Note: the status / end_date invariant on PATCH requires the current
    # row, so the service layer (`update_employee`) runs
    # `validate_status_end_date` / `validate_transfer_fields` on the merged
    # values instead.


class EmployeeRead(ORMBase):
    id: str
    former_ids: list[str] = Field(default_factory=list)
    name_en: str
    name_ar: str | None
    dob: date | None
    doj: date | None
    doj_company: date | None
    status: EmployeeStatus
    end_date: date | None
    # Where a scheduled departure is headed, while `status` is still working
    # (Active or Loaned). None = no pending departure. Read-only: EmployeeUpdate
    # deliberately has no counterpart, because cancelling rides an
    # `{end_date: null}` patch — which is only valid while they are still
    # working, so it cannot resurrect someone the flip job already departed
    # (see update_employee).
    pending_status: EmployeeStatus | None
    # Destination site while Transferred (or while a transfer is pending).
    transfer_site: str | None = None
    # Expected return date of a temporary transfer; NULL = open-ended.
    transfer_return_date: date | None = None
    site: EmployeeSite
    department: str | None
    position: str | None
    position_ar: str | None
    other: str | None
    duty_unit: str | None
    duty_post: str | None
    works_with: ScheduleUnit | None = None
    notes: str | None
    passport_no: str | None
    uae_id_no: str | None
    nationality: str | None
    contact: str | None
    msg_language: str = "ar"
    passport_expiry: date | None
    uae_id_expiry: date | None
    iban: str | None
    created_at: datetime
    updated_at: datetime
    # True when the employee has a vault photo on file (kind='photo').
    has_photo: bool = False
    # Cache-bust token (the photo VaultFile.id as a string) so the avatar <img>
    # refetches after a replace. None when the employee has no photo.
    photo_version: str | None = None
    passport_no_source: str | None = None
    # True when the employee has at least one passport-kind vault scan on file.
    has_passport_scan: bool = False


class EmployeeLookupItem(ORMBase):
    """Service picker identity/display fields, without employee profile data."""

    id: str
    name_en: str
    name_ar: str | None
    department: str | None = None
    position: str | None = None
    position_ar: str | None = None
    duty_unit: str | None = None
    duty_post: str | None = None
    works_with: ScheduleUnit | None = None
    # Both sites hold the same units, so the duty roster lists each site apart.
    site: EmployeeSite
    # The duty roster groups departed (Resigned/Terminated/Transferred) staff
    # apart from the units.
    status: str
    #: The unit a departed employee left: leaving clears ``duty_unit``.
    unit_left: str | None = None


class EmployeeLookupRead(EmployeeLookupItem):
    """Selected employee prefill for the release-list tables (passport, UAE ID)."""

    nationality: str | None
    passport_no: str | None
    uae_id_no: str | None
    uae_id_expiry: date | None
    has_photo: bool = False


class EmployeeLookupResponse(BaseModel):
    items: list[EmployeeLookupItem]
    total: int
    limit: int
    offset: int


class EmployeeSuggestion(ORMBase):
    """One combination of place and position in use, without who holds it."""

    department: str | None
    duty_unit: str | None
    duty_post: str | None
    position: str | None
    position_ar: str | None


class EmployeeNationalityOut(BaseModel):
    """One choosable country for an employee's nationality (canonical Arabic is stored)."""

    code: str
    label_ar: str
    label_en: str
    #: Other names it is known by (UAE, KSA, سلطنة عمان …): search terms only.
    aliases: list[str]


class EmployeeListItem(ORMBase):
    """Minimal projection for the list endpoint — keep the wire small."""

    id: str
    former_ids: list[str] = Field(default_factory=list)
    name_en: str
    name_ar: str | None
    status: EmployeeStatus
    department: str | None
    position: str | None
    position_ar: str | None = None
    duty_unit: str | None = None
    duty_post: str | None = None
    # True when the employee has a vault photo on file (kind='photo').
    has_photo: bool = False
    # Raw contact number as stored on the employee (used for WhatsApp mentions).
    contact: str | None = None
    # Scheduled departure — the widget and the search-row badge both need the
    # target and the date, so this minimal projection carries both.
    end_date: date | None = None
    pending_status: EmployeeStatus | None = None
    transfer_site: str | None = None
    transfer_return_date: date | None = None


class EmployeeSearchMatch(TypedDict):
    field: Literal["name_en", "name_ar", "id", "former_id", "passport", "uae_id"]
    kind: Literal["text", "wildcard", "similar", "document"]
    # Half-open UTF-16 offsets into the original returned string; text only.
    spans: NotRequired[list[tuple[int, int]]]
    former_id: NotRequired[str]


class EmployeeListResponse(BaseModel):
    matches: dict[str, list[EmployeeSearchMatch]] | None = None
    items: list[EmployeeListItem]
    total: int
    limit: int
    offset: int
