"""Armory store request and response contracts."""

from __future__ import annotations

from datetime import date, datetime
from typing import Annotated, Literal, Self
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, model_validator

from app.core.stationery import Stationery
from app.schemas._base import ORMBase

MAX_QTY = 2_147_483_647

ArmoryKind = Literal["firearm", "ammunition", "serial", "quantity", "expiry"]
ArmoryCategory = Literal[
    "firearms", "ammo", "accessories", "nonlethal", "restraints", "riot", "comms"
]
ArmoryDrawing = Literal[
    "rifle",
    "pistol",
    "magazine",
    "rounds",
    "sling",
    "holster",
    "tool",
    "rod",
    "scabbard",
    "grip",
    "adapter",
    "case",
    "taser",
    "spray",
    "cartridge",
    "cuffs",
    "leg-irons",
    "plastic",
    "key",
    "baton",
    "helmet",
    "shield",
    "riot-suit",
    "radio",
    "bodycam",
    "wand",
]
ArmorySerialState = Literal[
    "in_safe", "signed_out", "in_custody", "in_repair", "missing", "lost", "written_off"
]
ArmorySerialAction = Literal["send_repair", "return_repair", "mark_lost", "write_off", "transfer"]
ArmoryIntakeSource = Literal["supplier", "head_office", "other"]
ArmoryLicenceStatus = Literal["missing", "expired", "expiring", "valid"]
ArmoryBatchStatus = Literal["expired", "expiring", "valid"]
#: "serials" records serials of stock already counted; it has no paper to sign.
ArmoryPaperKind = Literal["handing", "return", "receipt", "serials"]
ArmoryPaperState = Literal["out", "closed", "cancelled"]
ArmoryPaperFilter = Literal["all", "out", "unsigned"]
ArmoryPeoplePurpose = Literal["holder", "qualification"]

_Id = Annotated[int, Field(strict=True, ge=1)]
_Quantity = Annotated[int, Field(strict=True, ge=0, le=MAX_QTY)]
_PositiveQuantity = Annotated[int, Field(strict=True, ge=1, le=MAX_QTY)]
_Name = Annotated[str, Field(min_length=1, max_length=120)]
_EmployeeId = Annotated[str, Field(min_length=1, max_length=16)]
_Code = Annotated[str, Field(min_length=1, max_length=80)]
_Reference = Annotated[str, Field(max_length=80)]
_Note = Annotated[str, Field(max_length=500)]
_ExpiryDate = Annotated[
    str, Field(pattern=r"^[0-9]{4}-(0[1-9]|1[0-2])(-(0[1-9]|[12][0-9]|3[01]))?$")
]


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


# ── Writes ───────────────────────────────────────────────────────────────────


class ArmorySafeWrite(Input):
    name: _Name
    work_site: Annotated[str, Field(max_length=120)] | None = None


class ArmorySafeUpdate(ArmorySafeWrite):
    #: What the keeper saw when they opened the form.
    seen: ArmorySafeWrite


class ArmoryItemCreate(Input):
    name: _Name
    kind: ArmoryKind
    category: ArmoryCategory
    drawing: ArmoryDrawing


class ArmoryItemFields(Input):
    name: _Name
    category: ArmoryCategory
    drawing: ArmoryDrawing


class ArmoryItemUpdate(ArmoryItemFields):
    #: What the keeper saw when they opened the form.
    seen: ArmoryItemFields


class ArmoryQuantityIntake(Input):
    type: Literal["quantity"]
    qty: _PositiveQuantity


class ArmorySerialIntake(Input):
    type: Literal["serial"]
    serial_codes: list[_Code] = Field(min_length=1)


class ArmoryBatchIntake(Input):
    batch_ref: _Code
    expires_on: _ExpiryDate
    qty: _PositiveQuantity


class ArmoryExpiryIntake(Input):
    type: Literal["expiry"]
    batches: list[ArmoryBatchIntake] = Field(min_length=1)


ArmoryIntakeEntry = Annotated[
    ArmoryQuantityIntake | ArmorySerialIntake | ArmoryExpiryIntake, Field(discriminator="type")
]


class ArmoryIntakeLineInput(Input):
    item_id: _Id
    entry: ArmoryIntakeEntry


class ArmoryPaperCreate(Input):
    #: One id per open form: sending the form again returns the paper it saved.
    request_id: UUID


class ArmoryReceiptCreate(ArmoryPaperCreate):
    safe_id: _Id
    received_on: date
    source: ArmoryIntakeSource
    reference: _Reference | None = None
    note: _Note | None = None
    lines: list[ArmoryIntakeLineInput] = Field(min_length=1)


class ArmorySerialRegistrationCreate(Input):
    safe_id: _Id
    serial_codes: list[_Code] = Field(min_length=1)


class ArmorySerialMovementCreate(Input):
    action: ArmorySerialAction
    expected_state: ArmorySerialState
    expected_safe_id: _Id
    expected_posting_id: _Id
    destination_safe_id: _Id | None = None
    reason: _Note | None = None

    @model_validator(mode="after")
    def _destination_only_for_transfer(self) -> Self:
        if (self.action == "transfer") != (self.destination_safe_id is not None):
            raise ValueError(
                "destination_safe_id is required for transfers and not allowed otherwise"
            )
        return self


class ArmoryHandingLineInput(Input):
    item_id: _Id
    qty: _PositiveQuantity
    serial_id: _Id | None = None
    batch_id: _Id | None = None


class ArmoryHandingCreate(ArmoryPaperCreate):
    safe_id: _Id
    employee_id: _EmployeeId
    handed_on: date
    note: _Note | None = None
    lines: list[ArmoryHandingLineInput] = Field(min_length=1)


class ArmoryReturnLineInput(Input):
    line_id: _Id
    expected_remaining_qty: _PositiveQuantity
    qty: _Quantity
    #: The rest was used up or will not come back; nothing stays out on this line.
    close_rest: bool = False


class ArmoryReturnCreate(ArmoryPaperCreate):
    returned_on: date
    note: _Note | None = None
    lines: list[ArmoryReturnLineInput] = Field(min_length=1)


class ArmoryCancel(Input):
    reason: str = Field(min_length=1, max_length=500)


class ArmoryQualificationUpsert(Input):
    course_round: Annotated[int, Field(strict=True, ge=1)] | None
    licence_number: _Code | None
    licence_expires_on: date | None


# ── Reads ────────────────────────────────────────────────────────────────────


class ArmorySafeRead(ORMBase):
    id: int
    name: str
    work_site: str | None


class ArmoryPersonRead(ORMBase):
    employee_id: str
    name_en: str
    name_ar: str | None
    position: str | None
    position_ar: str | None
    department: str | None
    is_former: bool


class ArmoryActorRead(ORMBase):
    user_id: int
    employee: ArmoryPersonRead | None
    display_name: str | None


class ArmoryItemRef(ORMBase):
    id: int
    name: str
    kind: ArmoryKind
    category: ArmoryCategory
    drawing: ArmoryDrawing


class ArmoryBatchRef(ORMBase):
    id: int
    batch_ref: str
    expires_on: date


class ArmoryBatchRead(ORMBase):
    batch: ArmoryBatchRef
    safe: ArmorySafeRead
    on_hand: int
    status: ArmoryBatchStatus


class ArmoryStockTotals(ORMBase):
    in_safe: int
    #: What can be handed out now: in the safe, not expired, numbered if it needs a serial.
    available_qty: int
    #: In the safe without the serial this item needs (opening stock before 0146).
    unnumbered_qty: int
    handed_out: int
    in_repair: int
    lost: int
    expired_qty: int


class ArmoryStockRead(ArmoryStockTotals):
    safe: ArmorySafeRead


class ArmoryItemRead(ArmoryItemRef):
    stock: list[ArmoryStockRead]
    totals: ArmoryStockTotals


class ArmorySerialRead(ORMBase):
    id: int
    item: ArmoryItemRef
    serial_code: str
    safe: ArmorySafeRead | None
    state: ArmorySerialState | None
    state_at: datetime | None
    last_posting_id: int
    handing_id: int | None
    holder: ArmoryPersonRead | None


class ArmoryItemDetailRead(ArmoryItemRead):
    serials: list[ArmorySerialRead]
    batches: list[ArmoryBatchRead]


class ArmoryPaperFileRead(ORMBase):
    name: str
    media_type: str
    size: int
    uploaded_at: datetime


class ArmoryPaperLineRead(ORMBase):
    id: int
    item: ArmoryItemRef
    qty: int
    #: Still out on a Handing line; ``None`` on Receiving papers.
    remaining_qty: int | None
    #: Closed as used up or not coming back by this return; ``None`` elsewhere.
    not_returned_qty: int | None
    serial_code: str | None
    batch: ArmoryBatchRef | None


class ArmoryPaperRead(ORMBase):
    id: int
    record_ref: str
    kind: ArmoryPaperKind
    state: ArmoryPaperState
    safe: ArmorySafeRead
    #: Who took the items, or who brought them back.
    person: ArmoryPersonRead | None
    #: The site that held the items (Handings before 0146).
    held_at: ArmorySafeRead | None
    recorded_by: ArmoryActorRead
    paper_date: date
    #: The letterhead it was issued on, whatever Settings says today.
    stationery: Stationery
    created_at: datetime
    handing_id: int | None
    source: ArmoryIntakeSource | None
    reference: str | None
    note: str | None
    #: Licence and course when a firearm was handed out; ``None`` status otherwise.
    licence_status: ArmoryLicenceStatus | None
    course_round: int | None
    file: ArmoryPaperFileRead | None
    cancelled_at: datetime | None
    cancelled_by: ArmoryActorRead | None
    cancel_reason: str | None
    lines: list[ArmoryPaperLineRead]


class ArmoryPaperPage(ORMBase):
    items: list[ArmoryPaperRead]
    page: int
    page_size: int
    total: int


class ArmoryQualificationRead(ORMBase):
    version: int
    course_round: int | None
    licence_number: str | None
    licence_expires_on: date | None
    licence_status: ArmoryLicenceStatus
    licence_days_left: int | None
    updated_at: datetime | None


class ArmoryPersonCandidateRead(ORMBase):
    person: ArmoryPersonRead
    course_round: int | None
    licence_status: ArmoryLicenceStatus
    licence_expires_on: date | None


class ArmoryGuardRead(ORMBase):
    person: ArmoryPersonRead
    qualification: ArmoryQualificationRead
    firearms_out: int


class ArmoryLicenceCounts(ORMBase):
    missing: int
    expired: int
    expiring: int
    valid: int


class ArmoryGuardPage(ORMBase):
    items: list[ArmoryGuardRead]
    page: int
    page_size: int
    total: int
    filter_counts: ArmoryLicenceCounts
