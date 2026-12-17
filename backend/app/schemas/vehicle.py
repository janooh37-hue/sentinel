"""Fleet vehicle, fine, accident, maintenance, and file schemas."""

from __future__ import annotations

from datetime import date as date_t
from datetime import datetime
from typing import Literal

from pydantic import BaseModel, Field, field_validator, model_validator

from app.schemas._base import ORMBase

VehicleFileKind = Literal[
    "photo", "license", "gallery", "accident", "damage", "receipt", "certificate"
]
VehicleExpiryStatus = Literal["valid", "due", "expired"]
MaintenanceDueState = Literal["overdue", "due", "scheduled"]
MaintenanceType = Literal["service", "repair", "tires", "other"]
AccidentStatus = Literal["open", "closed"]
AccidentClaimStatus = Literal["not_submitted", "submitted", "under_repair", "settled"]
AccidentCostPayer = Literal["insurer", "company", "driver"]
VehicleAvailabilityStatus = Literal["available", "out"]
VehicleMovementStatus = Literal["out", "returned"]
VehicleFuelLevel = Literal["empty", "quarter", "half", "three_quarters", "full"]
VehicleCleanliness = Literal["clean", "acceptable", "dirty"]
VehicleConditionStatus = Literal["no_damage", "damaged"]
VehicleDamageZone = Literal[
    "front_bumper",
    "hood",
    "windshield",
    "roof",
    "rear_window",
    "trunk",
    "rear_bumper",
    "left_front_fender",
    "left_front_door",
    "left_rear_door",
    "left_rear_quarter",
    "right_front_fender",
    "right_front_door",
    "right_rear_door",
    "right_rear_quarter",
]

VEHICLE_DAMAGE_ZONES: tuple[VehicleDamageZone, ...] = (
    "front_bumper",
    "hood",
    "windshield",
    "roof",
    "rear_window",
    "trunk",
    "rear_bumper",
    "left_front_fender",
    "left_front_door",
    "left_rear_door",
    "left_rear_quarter",
    "right_front_fender",
    "right_front_door",
    "right_rear_door",
    "right_rear_quarter",
)

_TIME_PATTERN = r"^(?:[01]\d|2[0-3]):[0-5]\d$"
MONTH_PATTERN = r"^\d{4}-(0[1-9]|1[0-2])$"


class VehicleEmployeeItem(ORMBase):
    """An employee as the vehicle dialogs name them: G number and names only."""

    id: str
    name_en: str
    name_ar: str | None


class VehicleEmployeeSearch(BaseModel):
    items: list[VehicleEmployeeItem]
    total: int
    limit: int
    offset: int


class VehicleSiteCreate(BaseModel):
    name_ar: str = Field(min_length=1)
    name_en: str = Field(min_length=1)


class VehicleSiteUpdate(BaseModel):
    name_ar: str | None = Field(default=None, min_length=1)
    name_en: str | None = Field(default=None, min_length=1)
    active: bool | None = None


class VehicleSiteRead(ORMBase):
    id: int
    name_ar: str
    name_en: str
    active: bool
    vehicle_count: int = 0


class VehicleFileRead(ORMBase):
    id: int
    kind: VehicleFileKind
    label_ar: str | None
    label_en: str | None
    original_name: str
    media_type: str
    url: str = ""
    expiry_date: date_t | None = None
    is_historical: bool = False
    superseded_by_file_id: int | None = None


class VehicleCertificateUpdate(BaseModel):
    """PATCH body for a certificate's expiry and history state.

    ``model_fields_set`` distinguishes an omitted property from an explicit
    one: touching either expiry field re-runs the same exact-one validator
    upload uses, and a history-only update leaves the date untouched.
    """

    expiry_date: date_t | None = None
    no_expiry: bool = False
    is_historical: bool = False


class VehiclePhotoRead(ORMBase):
    id: int
    label_ar: str | None
    label_en: str | None
    original_name: str
    thumbnail_url: str
    preview_url: str
    full_url: str
    width: int | None
    height: int | None
    usage_count: int


class _VehicleOptionalText(BaseModel):
    """Blank optional vehicle text means "not recorded", so it is stored as NULL.

    Shared by ``VehicleCreate`` and ``VehicleUpdate`` so a field cannot be
    normalized on one and left raw on the other. ``check_fields=False`` is
    required because the fields live on the subclasses;
    ``test_blank_optional_text_becomes_null`` covers every listed field on both
    verbs, so a field renamed out from under this list fails a test rather than
    silently losing its normalization.
    """

    @field_validator(
        "vin",
        "contract_note_ar",
        "contract_note_en",
        "make",
        "model",
        "colour",
        "accessories_ar",
        "accessories_en",
        "notes_ar",
        "notes_en",
        check_fields=False,
    )
    @classmethod
    def _blank_is_unknown(cls, v: str | None) -> str | None:
        return (v or "").strip() or None


class VehicleCreate(_VehicleOptionalText):
    plate_code: str | None = Field(default=None, pattern=r"^\d{1,3}$")
    plate_number: str = Field(pattern=r"^\d{1,6}$")
    traffic_code: str = Field(pattern=r"^\d{4,12}$")
    type_ar: str = Field(min_length=1)
    type_en: str = Field(min_length=1)
    class_ar: str = Field(min_length=1)
    class_en: str = Field(min_length=1)
    vin: str | None = None
    site_id: int | None = None
    new_site: VehicleSiteCreate | None = None
    contract_note_ar: str | None = None
    contract_note_en: str | None = None
    license_start: date_t
    license_expiry: date_t
    photo_asset_id: int | None = None
    license_file_id: int | None = None
    make: str | None = Field(default=None, max_length=128)
    model: str | None = Field(default=None, max_length=128)
    model_year: int | None = Field(default=None, ge=1000, le=9999)
    colour: str | None = Field(default=None, max_length=64)
    insurance_expiry: date_t | None = None
    inmate_capacity: int | None = Field(default=None, ge=0)
    passenger_capacity: int | None = Field(default=None, ge=0)
    accessories_ar: str | None = Field(default=None, max_length=2048)
    accessories_en: str | None = Field(default=None, max_length=2048)
    notes_ar: str | None = Field(default=None, max_length=2048)
    notes_en: str | None = Field(default=None, max_length=2048)

    @model_validator(mode="after")
    def _validate_site_and_dates(self) -> VehicleCreate:
        if (self.site_id is None) == (self.new_site is None):
            raise ValueError("Exactly one of site_id or new_site is required")
        if self.license_expiry <= self.license_start:
            raise ValueError("license_expiry must be after license_start")
        return self


class VehicleUpdate(_VehicleOptionalText):
    plate_code: str | None = Field(default=None, pattern=r"^\d{1,3}$")
    plate_number: str | None = Field(default=None, pattern=r"^\d{1,6}$")
    traffic_code: str | None = Field(default=None, pattern=r"^\d{4,12}$")
    type_ar: str | None = Field(default=None, min_length=1)
    type_en: str | None = Field(default=None, min_length=1)
    class_ar: str | None = Field(default=None, min_length=1)
    class_en: str | None = Field(default=None, min_length=1)
    vin: str | None = None
    site_id: int | None = None
    contract_note_ar: str | None = None
    contract_note_en: str | None = None
    license_start: date_t | None = None
    license_expiry: date_t | None = None
    photo_asset_id: int | None = None
    license_file_id: int | None = None
    make: str | None = Field(default=None, max_length=128)
    model: str | None = Field(default=None, max_length=128)
    model_year: int | None = Field(default=None, ge=1000, le=9999)
    colour: str | None = Field(default=None, max_length=64)
    insurance_expiry: date_t | None = None
    inmate_capacity: int | None = Field(default=None, ge=0)
    passenger_capacity: int | None = Field(default=None, ge=0)
    accessories_ar: str | None = Field(default=None, max_length=2048)
    accessories_en: str | None = Field(default=None, max_length=2048)
    notes_ar: str | None = Field(default=None, max_length=2048)
    notes_en: str | None = Field(default=None, max_length=2048)

    @model_validator(mode="after")
    def _validate_dates(self) -> VehicleUpdate:
        if (
            self.license_start is not None
            and self.license_expiry is not None
            and self.license_expiry <= self.license_start
        ):
            raise ValueError("license_expiry must be after license_start")
        return self


class VehicleListItem(ORMBase):
    id: int
    plate_code: str | None
    plate_number: str
    plate_label: str = ""
    traffic_code: str
    type_ar: str
    type_en: str
    class_ar: str
    class_en: str
    vin: str | None
    site_id: int
    license_start: date_t
    license_expiry: date_t
    expiry_status: VehicleExpiryStatus = "valid"
    days_to_expiry: int = 0
    fines_count: int = 0
    fines_amount_fils: int = 0
    black_points: int = 0
    photo_asset_id: int | None = None
    photo_url: str | None = None
    photo_thumbnail_url: str | None = None
    photo_full_url: str | None = None
    make: str | None = None
    model: str | None = None
    model_year: int | None = None
    colour: str | None = None
    insurance_expiry: date_t | None = None
    insurance_status: VehicleExpiryStatus | None = None
    days_to_insurance_expiry: int | None = None
    archived_at: datetime | None = None
    availability_status: VehicleAvailabilityStatus = "available"
    active_movement_id: int | None = None
    active_movement_employee_id: str | None = None
    active_movement_employee_name_ar: str | None = None
    active_movement_employee_name_en: str | None = None
    active_movement_checked_out_at: datetime | None = None
    active_movement_odometer_km: int | None = None
    active_movement_checkout_fuel_level: VehicleFuelLevel | None = None
    last_movement_odometer_km: int | None = None


VehicleFinePaymentStatus = Literal["unknown", "unpaid", "paid"]


class VehicleFineCreate(BaseModel):
    employee_id: str | None = None
    date: date_t
    time: str | None = None
    amount_fils: int = Field(ge=100, le=999_999_999)
    black_points: int = Field(default=0, ge=0, le=999)
    location: str | None = Field(default=None, max_length=512)
    description: str | None = Field(default=None, max_length=2048)


class VehicleFineUpdate(BaseModel):
    employee_id: str | None = None
    date: date_t | None = None
    time: str | None = None
    amount_fils: int | None = Field(default=None, ge=100, le=999_999_999)
    black_points: int | None = Field(default=None, ge=0, le=999)
    location: str | None = Field(default=None, max_length=512)
    description: str | None = Field(default=None, max_length=2048)
    # The only status transition a plain edit may perform: an operator
    # classifying a historical `unknown` fine as unpaid. `paid` only ever
    # comes from the dedicated payment endpoint.
    payment_status: Literal["unpaid"] | None = None


class VehicleFineRead(ORMBase):
    id: int
    vehicle_id: int
    employee_id: str | None
    employee_name_ar: str | None = None
    employee_name_en: str | None = None
    date: date_t
    time: str | None
    amount_fils: int
    amount_after_discount_fils: int | None
    black_points: int
    source: Literal["manual", "evg"]
    evg_ticket_no: str | None
    location: str | None
    description: str | None
    fine_type: str | None
    payment_status: VehicleFinePaymentStatus
    receipt: VehicleFileRead | None = None
    archived_at: datetime | None
    created_at: datetime
    version: str = ""
    vehicle_plate_label: str = ""
    vehicle_type_ar: str = ""
    vehicle_type_en: str = ""
    vehicle_site_id: int = 0


class VehicleFinePaymentRecord(BaseModel):
    """`{fines: [{id, version}]}` batch archive/restore request row."""

    id: int
    version: str


class VehicleFineBatchRequest(BaseModel):
    fines: list[VehicleFinePaymentRecord] = Field(min_length=1)

    @field_validator("fines")
    @classmethod
    def _unique_ids(cls, value: list[VehicleFinePaymentRecord]) -> list[VehicleFinePaymentRecord]:
        ids = [row.id for row in value]
        if len(ids) != len(set(ids)):
            raise ValueError("Fine ids in a batch request must be unique.")
        return value


class VehicleFineBatchResult(BaseModel):
    changed_count: int


class FinesLetterRequest(BaseModel):
    fine_ids: list[int] = Field(min_length=1)
    hide_names: bool = False


class LetterResult(BaseModel):
    book_id: int
    document_id: int
    ref_number: str
    pdf_available: bool


class OdometerMaintenanceItem(BaseModel):
    date: date_t
    type: str
    cost: int


class OdometerRowRead(BaseModel):
    vehicle_id: int
    plate_label: str
    vehicle_type_ar: str | None
    vehicle_type_en: str | None
    month: str
    opening_km: int | None
    opening_from_previous: bool
    closing_km: int | None
    km_driven: int | None
    maintenance_count: int
    maintenance_cost: int
    maintenance: list[OdometerMaintenanceItem]


class OdometerMonthRead(BaseModel):
    month: str
    rows: list[OdometerRowRead]
    total_km_driven: int
    total_maintenance_cost: int


class OdometerUpsert(BaseModel):
    closing_km: int | None = Field(default=None, ge=0, le=9_999_999)
    opening_km: int | None = Field(default=None, ge=0, le=9_999_999)

    @model_validator(mode="after")
    def _has_reading(self) -> OdometerUpsert:
        if self.closing_km is None and self.opening_km is None:
            raise ValueError("Enter the opening or the closing reading.")
        return self


class LicenseRenewCreate(BaseModel):
    start: date_t
    expiry: date_t
    cost: int = Field(ge=0)
    scan_file_id: int | None = None

    @model_validator(mode="after")
    def _validate_dates(self) -> LicenseRenewCreate:
        if self.expiry <= self.start:
            raise ValueError("expiry must be after start")
        return self


class LicenseRenewalRead(ORMBase):
    id: int
    start: date_t
    expiry: date_t
    renewed_on: date_t
    cost: int | None
    scan_url: str | None = None


def _blank_to_none(value: str | None) -> str | None:
    return (value or "").strip() or None


class VehicleAccidentInsurance(BaseModel):
    """The optional insurance claim on a report. Every field may stay empty;
    a blank text means "not recorded" and is stored as NULL."""

    claim_no: str | None = Field(default=None, max_length=64)
    claim_status: AccidentClaimStatus | None = None
    insurer: str | None = Field(default=None, max_length=128)
    repair_garage: str | None = Field(default=None, max_length=128)
    cost_payer: AccidentCostPayer | None = None

    @field_validator("claim_no", "insurer", "repair_garage")
    @classmethod
    def _blank_is_unknown(cls, value: str | None) -> str | None:
        return _blank_to_none(value)


class VehicleAccidentCreate(VehicleAccidentInsurance):
    """A report written in the operator's language: each of the location and
    the description needs one language, either one. The official letter asks
    for the Arabic wording later if it is missing."""

    vehicle_id: int
    employee_id: str | None = None
    date: date_t
    time: str = Field(pattern=_TIME_PATTERN)
    location_ar: str | None = None
    location_en: str | None = None
    description_ar: str | None = None
    description_en: str | None = None
    police_ref: str | None = None
    photo_file_ids: list[int] = Field(default_factory=list)
    movement_id: int | None = Field(default=None, ge=1)

    @field_validator("location_ar", "location_en", "description_ar", "description_en", "police_ref")
    @classmethod
    def _blank_text_is_absent(cls, value: str | None) -> str | None:
        return _blank_to_none(value)

    @model_validator(mode="after")
    def _one_language_each(self) -> VehicleAccidentCreate:
        if self.location_ar is None and self.location_en is None:
            raise ValueError("location_ar or location_en is required")
        if self.description_ar is None and self.description_en is None:
            raise ValueError("description_ar or description_en is required")
        return self


class VehicleAccidentStatusUpdate(BaseModel):
    status: AccidentStatus


class AccidentLetterRequest(BaseModel):
    """Arabic wording supplied on the letter step, for a report written in
    English. Omitted fields keep what the report already holds."""

    location_ar: str | None = None
    description_ar: str | None = None

    @field_validator("location_ar", "description_ar")
    @classmethod
    def _blank_text_is_absent(cls, value: str | None) -> str | None:
        return _blank_to_none(value)


class VehicleAccidentRead(ORMBase):
    id: int
    vehicle_id: int
    employee_id: str | None
    employee_name_ar: str | None = None
    employee_name_en: str | None = None
    date: date_t
    time: str | None
    location_ar: str | None
    location_en: str | None
    description_ar: str | None
    description_en: str | None
    police_ref: str | None
    claim_no: str | None = None
    claim_status: AccidentClaimStatus | None = None
    insurer: str | None = None
    repair_garage: str | None = None
    cost_payer: AccidentCostPayer | None = None
    status: AccidentStatus
    photo_file_ids: list[int]
    photos: list[VehicleFileRead] = Field(default_factory=list)
    letter_book_id: int | None
    movement_id: int | None = None
    created_at: datetime
    updated_at: datetime | None
    vehicle_plate_label: str = ""
    vehicle_type_ar: str = ""
    vehicle_type_en: str = ""
    vehicle_vin: str | None = None
    vehicle_site_id: int = 0


class VehicleMaintenanceCreate(BaseModel):
    vehicle_id: int
    date: date_t
    type: MaintenanceType
    odometer_km: int | None = None
    cost: int = Field(default=0, ge=0)
    vendor_ar: str | None = None
    vendor_en: str | None = None
    next_due: date_t | None = None
    receipt_file_id: int | None = None
    request_id: int | None = Field(default=None, ge=1)


class VehicleMaintenanceRead(ORMBase):
    id: int
    vehicle_id: int
    date: date_t
    type: MaintenanceType
    odometer_km: int | None
    cost: int
    vendor_ar: str | None
    vendor_en: str | None
    next_due: date_t | None
    receipt_file_id: int | None
    created_at: datetime
    due_state: MaintenanceDueState | None = None
    receipt_url: str | None = None
    vehicle_plate_label: str = ""
    vehicle_type_ar: str = ""
    vehicle_type_en: str = ""


class VehicleMaintenanceRequestCreate(BaseModel):
    type: MaintenanceType
    description: str = Field(min_length=1)
    employee_id: str | None = None
    odometer_km: int | None = Field(default=None, ge=0)

    @field_validator("description")
    @classmethod
    def nonblank_description(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("Description must not be blank.")
        return value.strip()


class VehicleMaintenanceRequestRead(ORMBase):
    id: int
    vehicle_id: int
    employee_id: str | None
    type: MaintenanceType
    description: str
    odometer_km: int | None
    book_id: int | None
    status: Literal["open", "done"]
    maintenance_id: int | None
    created_by_user_id: int | None
    created_at: datetime
    completed_at: datetime | None
    ref_number: str | None = None


class VehicleMaintenanceRequestResult(BaseModel):
    request: VehicleMaintenanceRequestRead
    letter: LetterResult


class VehicleMovementCheckOutCreate(BaseModel):
    vehicle_id: int = Field(ge=1)
    employee_id: str = Field(min_length=1, max_length=16)
    checked_out_at: datetime
    checkout_odometer_km: int = Field(ge=0, le=9_999_999)
    checkout_fuel_level: VehicleFuelLevel
    checkout_notes: str | None = Field(default=None, max_length=2048)

    @field_validator("employee_id")
    @classmethod
    def _clean_employee_id(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("employee_id must not be blank.")
        return cleaned

    @field_validator("checkout_notes")
    @classmethod
    def _blank_checkout_notes_is_absent(cls, value: str | None) -> str | None:
        return _blank_to_none(value)


class VehicleMovementReturnCreate(BaseModel):
    returned_at: datetime
    return_odometer_km: int = Field(ge=0, le=9_999_999)
    fuel_level: VehicleFuelLevel
    cleanliness: VehicleCleanliness
    condition_status: VehicleConditionStatus
    damage_zones: list[VehicleDamageZone] = Field(default_factory=list)
    return_notes: str | None = Field(default=None, max_length=2048)

    @field_validator("return_notes")
    @classmethod
    def _blank_return_notes_is_absent(cls, value: str | None) -> str | None:
        return _blank_to_none(value)

    @model_validator(mode="after")
    def _validate_condition_and_zones(self) -> VehicleMovementReturnCreate:
        seen = set(self.damage_zones)
        self.damage_zones = [zone for zone in VEHICLE_DAMAGE_ZONES if zone in seen]
        if self.condition_status == "no_damage" and self.damage_zones:
            raise ValueError("damage_zones must be empty when condition_status is 'no_damage'.")
        if self.condition_status == "damaged" and not self.damage_zones:
            raise ValueError(
                "At least one damage zone is required when condition_status is 'damaged'."
            )
        return self


class VehicleMovementRead(ORMBase):
    id: int
    vehicle_id: int
    employee_id: str
    employee_name_ar: str | None = None
    employee_name_en: str | None = None
    status: VehicleMovementStatus
    checked_out_at: datetime
    checkout_odometer_km: int
    checkout_fuel_level: VehicleFuelLevel | None = None
    checkout_notes: str | None = None
    checked_out_by_actor: str | None = None
    checkout_recorder: VehicleEmployeeItem | None = None
    returned_at: datetime | None = None
    return_odometer_km: int | None = None
    distance_km: int | None = None
    fuel_level: VehicleFuelLevel | None = None
    cleanliness: VehicleCleanliness | None = None
    condition_status: VehicleConditionStatus | None = None
    damage_zones: list[VehicleDamageZone] = Field(default_factory=list)
    damage_photos: list[VehicleFileRead] = Field(default_factory=list)
    accident_id: int | None = None
    return_notes: str | None = None
    returned_by_actor: str | None = None
    return_recorder: VehicleEmployeeItem | None = None
    created_at: datetime
    updated_at: datetime | None = None
    vehicle_plate_label: str = ""
    vehicle_type_ar: str = ""
    vehicle_type_en: str = ""
    vehicle_site_id: int = 0
    vehicle_archived: bool = False


class VehicleRead(VehicleListItem):
    contract_note_ar: str | None
    contract_note_en: str | None
    license_url: str | None = None
    fines: list[VehicleFineRead] = Field(default_factory=list)
    renewals: list[LicenseRenewalRead] = Field(default_factory=list)
    accidents: list[VehicleAccidentRead] = Field(default_factory=list)
    maintenance: list[VehicleMaintenanceRead] = Field(default_factory=list)
    movements: list[VehicleMovementRead] = Field(default_factory=list)
    photos: list[VehicleFileRead] = Field(default_factory=list)
    inmate_capacity: int | None = None
    passenger_capacity: int | None = None
    accessories_ar: str | None = None
    accessories_en: str | None = None
    notes_ar: str | None = None
    notes_en: str | None = None
    photo_asset_id: int | None = None
    license_file_id: int | None = None
    license_files: list[VehicleFileRead] = Field(default_factory=list)
    certificates: list[VehicleFileRead] = Field(default_factory=list)
    current_odometer_km: int | None = None


class VehiclesSummary(BaseModel):
    vehicles: int
    fines_count: int
    fines_amount_fils: int
    black_points: int
    license_attention: int
    insurance_attention: int
    open_accidents: int
    maintenance_due: int
    active_sites: int
    notify_days: int
    maintenance_contractor_id: int | None = None
    maintenance_contractor_name: str | None = None
    vehicles_out: int = 0


class NotifyDaysUpdate(BaseModel):
    days: int = Field(ge=1, le=365)


class MaintenanceContractorUpdate(BaseModel):
    maintenance_contractor_id: int | None = Field(default=None, ge=1)


EvgMatch = Literal[
    "matched",
    "ambiguous",
    "unmatched",
    "already_imported",
]


class EvgPreviewRequest(BaseModel):
    traffic_codes: list[str] | None = None


class EvgPreviewRow(BaseModel):
    ticket_no: str
    date: date_t
    time: str | None
    location: str
    plate_number: str
    plate_code: str | None
    amount_fils: int = Field(ge=1)
    amount_after_discount_fils: int | None = Field(default=None, ge=0)
    black_points: int = Field(ge=0)
    fine_type: str
    description: str | None
    vehicle_id: int | None
    match: EvgMatch


class EvgVehicleOption(BaseModel):
    id: int
    plate_label: str


class EvgPreviewResponse(ORMBase):
    rows: list[EvgPreviewRow]
    traffic_codes: list[str]
    fetched_at: datetime
    vehicles: list[EvgVehicleOption]


class EvgConfirmRow(EvgPreviewRow):
    vehicle_id: int


class EvgConfirmRequest(BaseModel):
    rows: list[EvgConfirmRow]


class EvgConfirmResult(BaseModel):
    created: int
    skipped: int


class EvgPreviewJobCreated(BaseModel):
    job_id: str


class EvgPreviewJobStatus(BaseModel):
    job_id: str
    status: Literal["queued", "running", "done", "failed"]
    result: EvgPreviewResponse | None = None
    error_code: str | None = None
    error_message: str | None = None


VehicleScanWarning = Literal["OCR_UNAVAILABLE", "OCR_NO_FIELDS", "OCR_REVIEW_REQUIRED"]


class VehicleProfileScan(BaseModel):
    plate_code: str | None = None
    plate_number: str | None = None
    traffic_code: str | None = None
    vin: str | None = None
    make: str | None = None
    model: str | None = None
    model_year: int | None = None
    colour: str | None = None
    type_ar: str | None = None
    type_en: str | None = None
    class_ar: str | None = None
    class_en: str | None = None
    license_start: date_t | None = None
    license_expiry: date_t | None = None
    insurance_expiry: date_t | None = None
    unmapped: dict[str, str] = Field(default_factory=dict)
    warnings: list[VehicleScanWarning] = Field(default_factory=list)


VehicleImportImageKind = Literal["photo", "license"]
VehicleImportAction = Literal[
    "create",
    "update",
    "unchanged",
    "invalid",
    "archived",
    "excluded",
]
VehicleImportFileAction = Literal["keep_current", "use_imported"]
VehicleImportScalar = str | int | None


class VehicleImportIssue(BaseModel):
    row_id: str | None = None
    field: str | None = None
    code: str
    message: str


class VehicleImportSection(BaseModel):
    id: str
    sheet: str
    title: str


class VehicleImportInspectRow(BaseModel):
    row_id: str
    section_id: str
    sheet: str
    row_number: int
    raw: dict[str, str | None]
    values: dict[str, VehicleImportScalar]
    image_ids: list[str] = Field(default_factory=list)


class VehicleImportImage(BaseModel):
    image_id: str
    url: str
    row_id: str | None = None
    original_name: str
    kind: VehicleImportImageKind | None = None


class VehicleImportInspection(ORMBase):
    token: str
    expires_at: datetime
    filename: str
    sections: list[VehicleImportSection]
    rows: list[VehicleImportInspectRow]
    images: list[VehicleImportImage]
    warnings: list[VehicleImportIssue] = Field(default_factory=list)


class VehicleImportPreviewDraftRow(BaseModel):
    row_id: str
    excluded: bool = False
    values: dict[str, VehicleImportScalar]
    image_ids: list[str] = Field(default_factory=list)
    image_roles: dict[str, VehicleImportImageKind] = Field(default_factory=dict)
    photo_action: VehicleImportFileAction | None = None
    primary_image_id: str | None = None
    license_action: VehicleImportFileAction | None = None
    license_image_id: str | None = None
    ocr_reviewed_image_ids: list[str] = Field(default_factory=list)
    ocr_manual_image_ids: list[str] = Field(default_factory=list)
    ocr_identity_confirmed_image_ids: list[str] = Field(default_factory=list)


class VehicleImportPreviewRequest(BaseModel):
    site_mappings: dict[str, int] = Field(default_factory=dict)
    rows: list[VehicleImportPreviewDraftRow]
    excluded_image_ids: list[str] = Field(default_factory=list)


class VehicleImportChange(BaseModel):
    field: str
    before: VehicleImportScalar
    after: VehicleImportScalar


class VehicleImportPreviewRow(BaseModel):
    row_id: str
    action: VehicleImportAction
    vehicle_id: int | None = None
    values: dict[str, VehicleImportScalar]
    changes: list[VehicleImportChange] = Field(default_factory=list)
    errors: list[VehicleImportIssue] = Field(default_factory=list)
    warnings: list[VehicleImportIssue] = Field(default_factory=list)
    current_photo_url: str | None = None
    current_license_url: str | None = None
    images: list[VehicleImportImage] = Field(default_factory=list)
    photo_choice_required: bool = False
    license_choice_required: bool = False
    ocr_review_required: bool = False


class VehicleImportCounts(BaseModel):
    create: int = 0
    update: int = 0
    unchanged: int = 0
    invalid: int = 0
    archived: int = 0
    excluded: int = 0


class VehicleImportPreview(BaseModel):
    revision: str
    rows: list[VehicleImportPreviewRow]
    counts: VehicleImportCounts


class VehicleImportConfirmRequest(BaseModel):
    revision: str
    row_ids: list[str]


class VehicleImportResult(BaseModel):
    created: int
    updated: int
    unchanged: int
    images_added: int
    images_skipped: int
    vehicle_ids: list[int]


class OdometerFormRequest(BaseModel):
    month: str = Field(pattern=MONTH_PATTERN)
    vehicle_ids: list[int] | None = None
