"""Generate vehicle letters through the Records document pipeline."""

from __future__ import annotations

import json
from collections.abc import Sequence
from datetime import date
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.errors import AppError, NotFoundError, ValidationFailedError
from app.core.stationery import STATIONERY_KEY
from app.core.vehicle_letters import (
    FineLine,
    accident_letter_fields,
    fines_letter_fields,
    maintenance_request_body,
    odometer_form_fields,
)
from app.db.models import (
    AuditLog,
    Book,
    Document,
    Employee,
    User,
    Vehicle,
    VehicleAccident,
    VehicleFine,
    VehicleMaintenanceRequest,
)
from app.db.repos.audit_repo import append_audit
from app.schemas.vehicle import (
    AccidentLetterRequest,
    LetterResult,
    VehicleMaintenanceRequestCreate,
    VehicleMaintenanceRequestResult,
)
from app.services import document_service, recipient_service, settings_service, vehicle_service

#: Version field naming what a vehicle letter was generated from, so a returned
#: letter is rebuilt from the same selection (fines: vehicle and fine ids;
#: mileage: month and vehicles). An accident letter is found by ``letter_book_id``.
LETTER_SOURCE_KEY = "_letter_source"
#: Fields carrying the paper's own date; a rebuild keeps them.
_PAPER_DATE_KEYS = ("hijri_date", "date")


def _letter_result(
    generated: document_service.GenerationResult,
) -> LetterResult:
    if generated.book_id is None:
        raise AppError(
            "BOOK_CATEGORY_MISSING",
            "The vehicle letter book category is not configured.",
        )
    primary = generated.documents[0]
    return LetterResult(
        book_id=generated.book_id,
        document_id=primary.document_id,
        ref_number=generated.ref_number,
        pdf_available=primary.pdf_path is not None,
    )


def _existing_accident_letter(db: Session, book_id: int, user: User) -> LetterResult:
    """The accident's linked letter, returned only to a caller who may read it."""
    from app.services import book_service

    book = db.get(Book, book_id)
    if book is None or book.category_id != "VA":
        raise AppError(
            "ACCIDENT_LETTER_BOOK_INVALID",
            "The accident's linked vehicle accident book does not exist.",
            details={"book_id": book_id},
        )
    try:
        book_service.resolve_book_read_access(db, user, book)
    except AppError as exc:
        raise AppError(
            "ACCIDENT_LETTER_NOT_VISIBLE",
            "This accident already has a letter you cannot open.",
            http_status=409,
        ) from exc

    # The current revision's paper: a rebuilt or revised letter keeps its earlier
    # documents under the same reference as history.
    current = book.versions[-1] if book.versions else None
    primary = (
        db.get(Document, current.document_id)
        if current is not None and current.document_id is not None
        else None
    )
    if primary is None:
        raise AppError(
            "ACCIDENT_LETTER_DOCUMENT_MISSING",
            "The accident's linked book has no primary vehicle accident document.",
            details={"book_id": book.id, "ref_number": book.ref_number},
        )

    return LetterResult(
        book_id=book.id,
        document_id=primary.id,
        ref_number=book.ref_number,
        pdf_available=primary.pdf_path is not None,
    )


def generate_fines_letter(
    db: Session,
    vehicle_id: int,
    *,
    fine_ids: list[int],
    hide_names: bool,
    user: User,
) -> LetterResult:
    """Generate and file a fines letter for fines owned by one vehicle."""
    vehicle = vehicle_service.require_active_vehicle(db, vehicle_id)
    requested_ids = set(fine_ids)
    selected = [fine for fine in vehicle.fines if fine.id in requested_ids]
    found_ids = {fine.id for fine in selected}
    if missing_ids := requested_ids - found_ids:
        raise ValidationFailedError(
            "FINE_NOT_ON_VEHICLE",
            "Every selected fine must belong to the vehicle.",
            vehicle_id=vehicle_id,
            fine_ids=sorted(missing_ids),
        )
    document_service.authorize_interactive_generation(db, user, "Vehicle Fines")

    fields = _fines_fields(vehicle, selected, hide_names=hide_names, today=date.today())
    fields[LETTER_SOURCE_KEY] = {
        "vehicle_id": vehicle_id,
        "fine_ids": sorted(fine.id for fine in selected),
    }
    generated = document_service.generate_document(
        db,
        employee_id=None,
        template_id="Vehicle Fines",
        fields=fields,
        commit=True,
        current_user=user,
    )
    result = _letter_result(generated)
    vehicle_service._audit(
        db,
        "letter.generated",
        vehicle_id,
        user.email,
        {
            "template_id": "Vehicle Fines",
            "book_id": result.book_id,
            "document_id": result.document_id,
            "ref_number": result.ref_number,
            "fine_ids": [fine.id for fine in selected],
            "hide_names": hide_names,
        },
    )
    return result


def generate_accident_letter(
    db: Session,
    vehicle_id: int,
    accident_id: int,
    *,
    user: User,
    arabic: AccidentLetterRequest | None = None,
) -> LetterResult:
    """Generate, file, and link an official accident letter.

    The letter is Arabic. A report written in English brings its Arabic
    location and description here (``arabic``); they are stored on the report
    before the letter is filed, and a letter is refused while either is still
    missing.
    """
    vehicle = vehicle_service.require_active_vehicle(db, vehicle_id)
    accident = next(
        (row for row in vehicle.accidents if row.id == accident_id),
        None,
    )
    if accident is None:
        raise ValidationFailedError(
            "ACCIDENT_NOT_ON_VEHICLE",
            "The accident must belong to the vehicle.",
            vehicle_id=vehicle_id,
            accident_id=accident_id,
        )
    document_service.authorize_interactive_generation(db, user, "Vehicle Accident Report")

    if accident.letter_book_id is not None:
        return _existing_accident_letter(db, accident.letter_book_id, user)

    if arabic is not None:
        if arabic.location_ar is not None:
            accident.location_ar = arabic.location_ar
        if arabic.description_ar is not None:
            accident.description_ar = arabic.description_ar
    fields = _accident_fields(db, vehicle, accident, today=date.today())
    generated = document_service.generate_document(
        db,
        employee_id=None,
        template_id="Vehicle Accident Report",
        fields=fields,
        commit=True,
        current_user=user,
    )
    result = _letter_result(generated)
    accident.letter_book_id = result.book_id
    db.commit()
    vehicle_service._audit(
        db,
        "letter.generated",
        vehicle_id,
        user.email,
        {
            "template_id": "Vehicle Accident Report",
            "book_id": result.book_id,
            "document_id": result.document_id,
            "ref_number": result.ref_number,
            "accident_id": accident.id,
        },
    )
    return result


def generate_odometer_form(
    db: Session,
    *,
    month: str,
    vehicle_ids: Sequence[int] | None,
    user: User,
) -> LetterResult:
    """File the monthly fleet mileage and maintenance register as a GS book."""
    document_service.authorize_interactive_generation(
        db, user, "Vehicle Mileage Log", classification_code="11/1"
    )
    report = vehicle_service.odometer_month(db, month, vehicle_ids=vehicle_ids)
    if not report.rows:
        raise ValidationFailedError(
            "ODOMETER_NO_VEHICLES",
            "Select at least one active vehicle to generate the monthly mileage log.",
        )
    fields = odometer_form_fields(month=month, rows=report.rows, today=date.today())
    fields[LETTER_SOURCE_KEY] = {"month": month, "vehicle_ids": _odometer_selection(vehicle_ids)}
    generated = document_service.generate_document(
        db,
        employee_id=None,
        template_id="Vehicle Mileage Log",
        fields=fields,
        classification_code="11/1",
        commit=True,
        current_user=user,
    )
    result = _letter_result(generated)
    vehicle_service._audit(
        db,
        "letter.generated",
        result.book_id,
        user.email,
        {
            "template_id": "Vehicle Mileage Log",
            "book_id": result.book_id,
            "document_id": result.document_id,
            "ref_number": result.ref_number,
            "month": month,
            "vehicle_ids": [row.vehicle_id for row in report.rows],
        },
        entity_type="book",
    )
    return result


def _fines_fields(
    vehicle: Vehicle, fines: Sequence[VehicleFine], *, hide_names: bool, today: date
) -> dict[str, Any]:
    selected = sorted(fines, key=lambda fine: (fine.date, fine.id))
    lines = [
        FineLine(
            seq=seq,
            employee_name_ar=(fine.employee.name_ar if fine.employee is not None else None),
            employee_name_en=(fine.employee.name_en if fine.employee is not None else None),
            g_number=fine.employee.id if fine.employee is not None else None,
            date=fine.date,
            amount_fils=fine.amount_fils,
            black_points=fine.black_points,
        )
        for seq, fine in enumerate(selected, start=1)
    ]
    return fines_letter_fields(
        plate_label=vehicle_service.plate_label(vehicle),
        fines=lines,
        hide_names=hide_names,
        today=today,
    )


def _accident_fields(
    db: Session, vehicle: Vehicle, accident: VehicleAccident, *, today: date
) -> dict[str, Any]:
    """The letter's fields; the Arabic letter is refused while the report lacks
    its Arabic location or description (a report may be filed in English only).
    """
    location_ar, description_ar = accident.location_ar, accident.description_ar
    if not location_ar or not description_ar:
        accident_id = accident.id
        missing = [
            name
            for name, value in (("location_ar", location_ar), ("description_ar", description_ar))
            if not value
        ]
        # Nothing a refused letter brought (its Arabic wording) is stored.
        db.rollback()
        raise ValidationFailedError(
            "ACCIDENT_ARABIC_REQUIRED",
            "The official letter needs the Arabic location and description.",
            accident_id=accident_id,
            missing=missing,
        )
    employee = accident.employee
    employee_label = None
    if employee is not None:
        employee_label = employee.name_ar or employee.name_en
    return accident_letter_fields(
        plate_label=vehicle_service.plate_label(vehicle),
        vehicle_type_ar=vehicle.type_ar or vehicle.type_en,
        vin=vehicle.vin,
        site_ar=vehicle.site.name_ar or vehicle.site.name_en,
        date=accident.date,
        time=accident.time,
        employee_label=employee_label,
        location_ar=location_ar,
        police_ref=accident.police_ref,
        status=accident.status,
        description_ar=description_ar,
        today=today,
    )


def _odometer_selection(vehicle_ids: Sequence[int] | None) -> list[int] | None:
    return sorted(vehicle_ids) if vehicle_ids is not None else None


def _generation_audit_source(db: Session, book: Book) -> dict[str, Any]:
    """The selection recorded by the ``letter.generated`` audit of a letter filed
    before its version stored ``LETTER_SOURCE_KEY``."""
    rows = db.scalars(
        select(AuditLog)
        .where(
            AuditLog.action == "letter.generated",
            AuditLog.payload.like(f'%"book_id": {book.id}%'),
        )
        .order_by(AuditLog.id.desc())
    )
    for row in rows:
        payload = json.loads(row.payload) if row.payload else {}
        if payload.get("book_id") != book.id:
            continue
        if "fine_ids" in payload:
            return {
                "vehicle_id": int(str(row.entity_id)),
                "fine_ids": sorted(payload["fine_ids"]),
                "hide_names": bool(payload.get("hide_names")),
            }
        if "month" in payload:
            # A legacy log names the vehicles that had rows, not the request.
            return {"month": payload["month"], "vehicle_ids": payload.get("vehicle_ids")}
    raise AppError(
        "LETTER_SOURCE_CHANGED",
        "The data this letter was generated from can no longer be found.",
        http_status=409,
    )


def _rebuilt_fines_fields(
    db: Session, source: dict[str, Any], *, hide_names: bool
) -> dict[str, Any]:
    vehicle = vehicle_service.require_active_vehicle(db, int(source["vehicle_id"]))
    fine_ids = [int(fine_id) for fine_id in source["fine_ids"]]
    fines = {
        fine.id: fine
        for fine in db.scalars(select(VehicleFine).where(VehicleFine.id.in_(fine_ids)))
    }
    missing = sorted(
        fine_id
        for fine_id in fine_ids
        if fine_id not in fines
        or fines[fine_id].archived_at is not None
        or fines[fine_id].vehicle_id != vehicle.id
    )
    if missing:
        raise AppError(
            "LETTER_SOURCE_CHANGED",
            "A fine on this letter was removed, archived or moved to another vehicle.",
            http_status=409,
            details={"fine_ids": missing},
        )
    return _fines_fields(vehicle, list(fines.values()), hide_names=hide_names, today=date.today())


def rebuild_vehicle_letter(db: Session, book_id: int, *, version_id: int, user: User) -> Book:
    """Regenerate a returned (or unsubmitted) fleet vehicle letter from current fleet
    data as a new revision under the same reference and paper date.

    Goes through the ordinary revise path, so earlier steps and retained revision
    access stay with the previous revision, and the paper returns to ``none``.
    """
    from app.services import book_service

    book = book_service.get_book(db, book_id)
    refusal = book_service.vehicle_letter_rebuild_refusal(db, user, book)
    if refusal is not None:
        raise refusal
    previous = book_service._require_current_revision(db, book, version_id)
    template_id = previous.template_id or ""
    stored: dict[str, Any] = dict(previous.fields or {})
    stored_source = stored.get(LETTER_SOURCE_KEY)
    source: dict[str, Any] | None = stored_source if isinstance(stored_source, dict) else None
    classification_code: str | None = None
    if template_id == "Vehicle Fines":
        source = source or _generation_audit_source(db, book)
        fields = _rebuilt_fines_fields(db, source, hide_names=bool(stored.get("hide_names")))
        source = {"vehicle_id": source["vehicle_id"], "fine_ids": sorted(source["fine_ids"])}
    elif template_id == "Vehicle Accident Report":
        accident = db.scalar(
            select(VehicleAccident).where(VehicleAccident.letter_book_id == book.id)
        )
        if accident is None:
            raise NotFoundError("ACCIDENT_NOT_FOUND", "This letter's accident no longer exists.")
        vehicle = vehicle_service.require_active_vehicle(db, accident.vehicle_id)
        fields = _accident_fields(db, vehicle, accident, today=date.today())
    else:
        source = source or _generation_audit_source(db, book)
        report = vehicle_service.odometer_month(
            db, source["month"], vehicle_ids=source.get("vehicle_ids")
        )
        if not report.rows:
            raise ValidationFailedError(
                "ODOMETER_NO_VEHICLES",
                "Select at least one active vehicle to generate the monthly mileage log.",
            )
        fields = odometer_form_fields(month=source["month"], rows=report.rows, today=date.today())
        classification_code = "11/1"
    if source is not None:
        fields[LETTER_SOURCE_KEY] = source
    for key in _PAPER_DATE_KEYS:
        if key in stored and key in fields:
            fields[key] = stored[key]
    if template_id != "Vehicle Mileage Log":
        # The fines and accident papers print their Gregorian issue date as
        # ``today``, which the renderer would otherwise fill with the rebuild day.
        fields["today"] = book.created_at.strftime("%d/%m/%Y")
    document_service.authorize_interactive_generation(
        db, user, template_id, classification_code=classification_code
    )
    document_service.generate_document(
        db,
        employee_id=None,
        template_id=template_id,
        fields=fields,
        commit=True,
        current_user=user,
        record_access_user=user,
        revise_of_book_id=book.id,
        stationery=stored.get(STATIONERY_KEY),
    )
    db.refresh(book)
    rebuilt = book.versions[-1]
    append_audit(
        db,
        action="letter.rebuilt",
        entity_type="book",
        entity_id=book.id,
        actor=user.email,
        payload={
            "template_id": template_id,
            "ref_number": book.ref_number,
            "old_version_id": previous.id,
            "new_version_id": rebuilt.id,
        },
    )
    db.commit()
    return book


def create_maintenance_request(
    db: Session,
    vehicle_id: int,
    payload: VehicleMaintenanceRequestCreate,
    *,
    user: User,
) -> VehicleMaintenanceRequestResult:
    """Generate and link a contractor book in the request's single transaction."""
    vehicle = vehicle_service.require_active_vehicle(db, vehicle_id)
    document_service.authorize_interactive_generation(
        db, user, "General Book", classification_code="11/1"
    )
    contractor_id = settings_service.get_vehicle_maintenance_contractor_id(db)
    contractor_name = (
        recipient_service.resolve_name(db, contractor_id) if contractor_id is not None else None
    )
    if contractor_name is None:
        raise ValidationFailedError(
            "MAINTENANCE_CONTRACTOR_MISSING",
            "Set the maintenance contractor in vehicle settings before requesting maintenance.",
        )
    vehicle_service._validate_employee(db, payload.employee_id)
    employee = db.get(Employee, payload.employee_id) if payload.employee_id is not None else None
    driver = (
        f"{employee.name_ar or employee.name_en} ({employee.id})" if employee is not None else None
    )
    odometer = (
        payload.odometer_km
        if "odometer_km" in payload.model_fields_set
        else vehicle_service.current_odometer_km(vehicle)
    )
    last = max(vehicle.maintenance, key=lambda item: (item.date, item.id), default=None)
    plate = vehicle_service.plate_label(vehicle).replace("\\", "/")
    body = maintenance_request_body(
        plate=plate,
        vehicle_type=vehicle.type_ar,
        make_model=" ".join(part for part in (vehicle.make, vehicle.model) if part),
        year=vehicle.model_year,
        vin=vehicle.vin,
        site=vehicle.site.name_ar or vehicle.site.name_en,
        driver=driver,
        odometer_km=odometer,
        last_maintenance=vehicle_service.maintenance_read(last) if last is not None else None,
        work_type=payload.type,
        description=payload.description,
    )
    row = VehicleMaintenanceRequest(
        vehicle_id=vehicle_id,
        employee_id=payload.employee_id,
        type=payload.type,
        description=payload.description,
        odometer_km=odometer,
        created_by_user_id=user.id,
    )
    try:
        generated = document_service.generate_document(
            db,
            employee_id=None,
            template_id="General Book",
            fields={
                "subject": f"طلب صيانة مركبة — {plate}",
                "recipient_id": contractor_id,
                "body": body,
            },
            commit=True,
            classification_code="11/1",
            current_user=user,
            defer_commit=True,
        )
        letter = _letter_result(generated)
        row.book_id = letter.book_id
        db.add(row)
        db.flush()
        append_audit(
            db,
            action="letter.generated",
            entity_type="book",
            entity_id=letter.book_id,
            actor=user.email,
            payload={
                "template_id": "General Book",
                "book_id": letter.book_id,
                "document_id": letter.document_id,
                "ref_number": letter.ref_number,
                "vehicle_id": vehicle_id,
                "maintenance_request_id": row.id,
            },
            ensure_ascii=True,
        )
        db.commit()
    except Exception:
        db.rollback()
        raise
    return VehicleMaintenanceRequestResult(
        request=vehicle_service.maintenance_request_read(db, row), letter=letter
    )
