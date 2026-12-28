"""Fleet vehicle, fine, accident, maintenance, and file endpoints."""

from __future__ import annotations

from datetime import date as date_t
from pathlib import Path
from typing import Annotated

from fastapi import APIRouter, Depends, File, Form, Header, Query, UploadFile, status
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import Response
from sqlalchemy.orm import Session

from app.api._responses import maybe_base64
from app.api.deps import require_capability
from app.api.errors import ValidationFailedError
from app.api.openapi import sends_etag
from app.core.vehicle_photos import MAX_UPLOAD_BYTES
from app.db.models import User, VehicleFile, VehicleFine, VehicleMovement
from app.db.session import get_db
from app.schemas.vehicle import (
    MONTH_PATTERN,
    AccidentLetterRequest,
    EvgConfirmRequest,
    EvgConfirmResult,
    EvgPreviewJobCreated,
    EvgPreviewJobStatus,
    EvgPreviewRequest,
    FinesLetterRequest,
    LetterResult,
    LicenseRenewCreate,
    MaintenanceContractorUpdate,
    NotifyDaysUpdate,
    OdometerFormRequest,
    OdometerMonthRead,
    OdometerRowRead,
    OdometerUpsert,
    VehicleAccidentCreate,
    VehicleAccidentInsurance,
    VehicleAccidentRead,
    VehicleAccidentStatusUpdate,
    VehicleCertificateUpdate,
    VehicleCreate,
    VehicleEmployeeItem,
    VehicleEmployeeSearch,
    VehicleFileRead,
    VehicleFineBatchRequest,
    VehicleFineBatchResult,
    VehicleFineCreate,
    VehicleFineRead,
    VehicleFineUpdate,
    VehicleImportConfirmRequest,
    VehicleImportInspection,
    VehicleImportPreview,
    VehicleImportPreviewRequest,
    VehicleImportResult,
    VehicleListItem,
    VehicleMaintenanceCreate,
    VehicleMaintenanceRead,
    VehicleMaintenanceRequestCreate,
    VehicleMaintenanceRequestRead,
    VehicleMaintenanceRequestResult,
    VehicleMovementCheckOutCreate,
    VehicleMovementRead,
    VehicleMovementReturnCreate,
    VehiclePhotoRead,
    VehicleProfileScan,
    VehicleRead,
    VehicleSiteCreate,
    VehicleSiteRead,
    VehicleSiteUpdate,
    VehiclesSummary,
    VehicleUpdate,
)
from app.services import (
    employee_place_service,
    employee_service,
    settings_service,
    vehicle_evg_jobs,
    vehicle_evg_service,
    vehicle_import_service,
    vehicle_letter_service,
    vehicle_movement_service,
    vehicle_photo_service,
    vehicle_profile_scan_service,
    vehicle_service,
)

router = APIRouter(prefix="/vehicles", tags=["vehicles"])


def _file_response(row: VehicleFile, path: Path, encoding: str | None) -> Response:
    raw = path.read_bytes()
    if (encoded := maybe_base64(raw, encoding)) is not None:
        return encoded
    disposition = "inline" if row.media_type.startswith("image/") else "attachment"
    return Response(
        content=raw,
        media_type=row.media_type,
        headers={
            "Content-Disposition": (f'{disposition}; filename="{row.original_name}"'),
            "X-Content-Type-Options": "nosniff",
        },
    )


def _etag_matches(value: str | None, etag: str) -> bool:
    if value is None:
        return False
    expected = etag.removeprefix("W/")
    return any(
        candidate.strip() == "*" or candidate.strip().removeprefix("W/") == expected
        for candidate in value.split(",")
    )


# Static paths must remain above /{vehicle_id}; otherwise FastAPI treats words
# such as "summary" and "fines" as integer vehicle ids and returns a 422.
@router.get("/summary", response_model=VehiclesSummary)
def vehicles_summary(
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("vehicles.view"))],
) -> VehiclesSummary:
    return vehicle_service.summary(db)


@router.put("/notify-days", response_model=VehiclesSummary)
def update_notify_days(
    payload: NotifyDaysUpdate,
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("vehicles.edit"))],
) -> VehiclesSummary:
    settings_service.set_vehicle_notify_days(db, payload.days)
    return vehicle_service.summary(db)


@router.put("/maintenance-contractor", response_model=VehiclesSummary)
def update_maintenance_contractor(
    payload: MaintenanceContractorUpdate,
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("vehicles.edit"))],
) -> VehiclesSummary:
    settings_service.set_vehicle_maintenance_contractor_id(db, payload.maintenance_contractor_id)
    return vehicle_service.summary(db)


@router.get("/employees", response_model=VehicleEmployeeSearch)
def search_vehicle_employees(
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("vehicles.edit"))],
    q: str | None = None,
    limit: int = Query(
        employee_service.LIST_DEFAULT_LIMIT, ge=1, le=employee_service.LIST_MAX_LIMIT
    ),
    offset: int = Query(0, ge=0),
) -> VehicleEmployeeSearch:
    """The driver or responsible employee on a fine, accident or maintenance request:
    searched by G number or name, answered with the G number and names only."""
    rows, total = employee_service.list_employees(
        db,
        q=q,
        identity_only=True,
        eligible=employee_place_service.selectable_clause(user),
        limit=limit,
        offset=offset,
    )
    return VehicleEmployeeSearch(
        items=[VehicleEmployeeItem.model_validate(row) for row in rows],
        total=total,
        limit=limit,
        offset=offset,
    )


@router.get("/employees/{employee_id}", response_model=VehicleEmployeeItem)
def get_vehicle_employee(
    employee_id: str,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("vehicles.edit"))],
) -> VehicleEmployeeItem:
    employee_place_service.require_selectable(db, user, employee_id)
    return VehicleEmployeeItem.model_validate(employee_service.get_employee(db, employee_id))


@router.get("/sites", response_model=list[VehicleSiteRead])
def list_vehicle_sites(
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("vehicles.view"))],
) -> list[VehicleSiteRead]:
    return [vehicle_service.site_read(row) for row in vehicle_service.list_sites(db)]


@router.post(
    "/sites",
    response_model=VehicleSiteRead,
    status_code=status.HTTP_201_CREATED,
)
def create_vehicle_site(
    payload: VehicleSiteCreate,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("vehicles.edit"))],
) -> VehicleSiteRead:
    return vehicle_service.site_read(vehicle_service.create_site(db, payload, actor=user.email))


@router.patch("/sites/{site_id}", response_model=VehicleSiteRead)
def update_vehicle_site(
    site_id: int,
    payload: VehicleSiteUpdate,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("vehicles.edit"))],
) -> VehicleSiteRead:
    return vehicle_service.site_read(
        vehicle_service.update_site(db, site_id, payload, actor=user.email)
    )


@router.get("/fines", response_model=list[VehicleFineRead])
def list_vehicle_fines(
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("vehicles.view"))],
    site_id: int | None = None,
    date_from: date_t | None = None,
    date_to: date_t | None = None,
) -> list[VehicleFineRead]:
    rows = vehicle_service.list_fines(db, site_id=site_id, date_from=date_from, date_to=date_to)
    receipt_ids = {row.receipt_file_id for row in rows if row.receipt_file_id is not None}
    receipts = vehicle_service.get_files_by_id(db, receipt_ids)
    return [
        vehicle_service.fine_read(
            row,
            receipt=receipts.get(row.receipt_file_id) if row.receipt_file_id is not None else None,
        )
        for row in rows
    ]


# Static — must remain above /{vehicle_id}/fines/{fine_id} for the same reason
# as the module header comment: a batch endpoint under /fines/ is not a fine id.
@router.post("/fines/archive", response_model=VehicleFineBatchResult)
def archive_vehicle_fines(
    payload: VehicleFineBatchRequest,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("vehicles.delete"))],
) -> VehicleFineBatchResult:
    changed = vehicle_service.archive_fines(db, payload.fines, actor=user.email)
    return VehicleFineBatchResult(changed_count=changed)


@router.post("/fines/restore", response_model=VehicleFineBatchResult)
def restore_vehicle_fines(
    payload: VehicleFineBatchRequest,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("vehicles.delete"))],
) -> VehicleFineBatchResult:
    changed = vehicle_service.restore_fines(db, payload.fines, actor=user.email)
    return VehicleFineBatchResult(changed_count=changed)


# Enqueue the upstream EVG fetch because its duration is unknown and a synchronous
# preview can outlive the reverse proxy's read timeout.
@router.post(
    "/fines/evg/preview",
    response_model=EvgPreviewJobCreated,
    status_code=status.HTTP_202_ACCEPTED,
)
def preview_evg_fines(
    payload: EvgPreviewRequest,
    user: Annotated[User, Depends(require_capability("vehicles.edit"))],
) -> EvgPreviewJobCreated:
    job_id = vehicle_evg_jobs.submit_preview(
        owner_id=user.id,
        traffic_codes=payload.traffic_codes,
    )
    return EvgPreviewJobCreated(job_id=job_id)


@router.get("/fines/evg/preview/{job_id}", response_model=EvgPreviewJobStatus)
def get_evg_preview_job(
    job_id: str,
    user: Annotated[User, Depends(require_capability("vehicles.edit"))],
) -> EvgPreviewJobStatus:
    return vehicle_evg_jobs.get_preview(job_id, owner_id=user.id)


@router.post("/fines/evg/confirm", response_model=EvgConfirmResult)
def confirm_evg_fines(
    payload: EvgConfirmRequest,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("vehicles.edit"))],
) -> EvgConfirmResult:
    return vehicle_evg_service.confirm(db, payload.rows, user=user)


@router.get("/accidents", response_model=list[VehicleAccidentRead])
def list_vehicle_accidents(
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("vehicles.view"))],
) -> list[VehicleAccidentRead]:
    return [vehicle_service.accident_read(row) for row in vehicle_service.list_accidents(db)]


@router.post(
    "/accidents",
    response_model=VehicleAccidentRead,
    status_code=status.HTTP_201_CREATED,
)
def create_vehicle_accident(
    payload: VehicleAccidentCreate,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("vehicles.edit"))],
) -> VehicleAccidentRead:
    movement = (
        db.get(VehicleMovement, payload.movement_id) if payload.movement_id is not None else None
    )
    # An accident on a trip may name the driver the trip already names.
    employee_place_service.require_selectable(
        db, user, payload.employee_id, keeping=() if movement is None else (movement.employee_id,)
    )
    row = vehicle_service.create_accident(db, payload, actor=user.email)
    return vehicle_service.accident_read(row)


@router.get("/maintenance", response_model=list[VehicleMaintenanceRead])
def list_vehicle_maintenance(
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("vehicles.view"))],
    month: str | None = Query(default=None, pattern=MONTH_PATTERN),
) -> list[VehicleMaintenanceRead]:
    notify_days = settings_service.get_vehicle_notify_days(db)
    today = date_t.today()
    return [
        vehicle_service.maintenance_read(row, today=today, notify_days=notify_days)
        for row in vehicle_service.list_maintenance(db, month=month)
    ]


@router.post(
    "/maintenance",
    response_model=VehicleMaintenanceRead,
    status_code=status.HTTP_201_CREATED,
)
def create_vehicle_maintenance(
    payload: VehicleMaintenanceCreate,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("vehicles.edit"))],
) -> VehicleMaintenanceRead:
    row = vehicle_service.create_maintenance(db, payload, actor=user.email)
    return vehicle_service.maintenance_read(
        row,
        today=date_t.today(),
        notify_days=settings_service.get_vehicle_notify_days(db),
    )


@router.get("/movements", response_model=list[VehicleMovementRead])
def list_vehicle_movements(
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("vehicles.view"))],
    movement_status: Annotated[
        str,
        Query(alias="status", pattern=r"^(?:all|out|returned)$"),
    ] = "all",
    vehicle_id: int | None = Query(default=None, ge=1),
    q: str | None = None,
) -> list[VehicleMovementRead]:
    rows = vehicle_movement_service.list_movements(
        db,
        status=movement_status,  # type: ignore[arg-type]
        vehicle_id=vehicle_id,
        q=q,
    )
    return [vehicle_service.movement_read(row) for row in rows]


@router.post(
    "/movements/checkout",
    response_model=VehicleMovementRead,
    status_code=status.HTTP_201_CREATED,
)
def checkout_vehicle(
    payload: VehicleMovementCheckOutCreate,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("vehicles.edit"))],
) -> VehicleMovementRead:
    employee_place_service.require_selectable(db, user, payload.employee_id)
    row = vehicle_movement_service.checkout_vehicle(
        db,
        payload,
        actor=user.email,
        user_id=user.id,
    )
    return vehicle_movement_service.movement_detail(db, row)


@router.get("/movements/{movement_id}", response_model=VehicleMovementRead)
def get_vehicle_movement(
    movement_id: int,
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("vehicles.view"))],
) -> VehicleMovementRead:
    row = vehicle_movement_service.get_movement(db, movement_id)
    return vehicle_movement_service.movement_detail(db, row)


@router.post("/movements/{movement_id}/return", response_model=VehicleMovementRead)
def return_vehicle_movement(
    movement_id: int,
    payload: VehicleMovementReturnCreate,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("vehicles.edit"))],
) -> VehicleMovementRead:
    row = vehicle_movement_service.return_vehicle(
        db,
        movement_id,
        payload,
        actor=user.email,
        user_id=user.id,
    )
    return vehicle_movement_service.movement_detail(db, row)


@router.post(
    "/movements/{movement_id}/photos",
    response_model=VehicleFileRead,
    status_code=status.HTTP_201_CREATED,
)
async def upload_vehicle_movement_photo(
    movement_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("vehicles.edit"))],
    file: Annotated[UploadFile, File()],
    label_ar: Annotated[str | None, Form()] = None,
    label_en: Annotated[str | None, Form()] = None,
) -> VehicleFileRead:
    data = await file.read(MAX_UPLOAD_BYTES + 1)
    if len(data) > MAX_UPLOAD_BYTES:
        raise ValidationFailedError(
            "VEHICLE_PHOTO_TOO_LARGE",
            f"Photo exceeds the {MAX_UPLOAD_BYTES // (1024 * 1024)} MiB upload limit.",
            size=len(data),
            max_bytes=MAX_UPLOAD_BYTES,
        )
    row = await run_in_threadpool(
        vehicle_movement_service.attach_damage_photo,
        db,
        movement_id,
        filename=file.filename or "damage-photo",
        data=data,
        media_type=file.content_type or "",
        label_ar=label_ar,
        label_en=label_en,
        actor=user.email,
    )
    return vehicle_service.file_read(row)


@router.get("/odometer", response_model=OdometerMonthRead)
def get_vehicle_odometer_month(
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("vehicles.view"))],
    month: str = Query(pattern=MONTH_PATTERN),
) -> OdometerMonthRead:
    return vehicle_service.odometer_month(db, month)


@router.get("/photo-library", response_model=list[VehiclePhotoRead])
def list_vehicle_photo_library(
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("vehicles.view"))],
) -> list[VehiclePhotoRead]:
    return [
        vehicle_photo_service.photo_read(db, row)
        for row in vehicle_photo_service.list_photo_assets(db)
    ]


@router.get("/photo-library/{photo_id}", response_model=VehiclePhotoRead)
def get_vehicle_photo_library_item(
    photo_id: int,
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("vehicles.view"))],
) -> VehiclePhotoRead:
    return vehicle_photo_service.photo_read(db, vehicle_photo_service.get_photo_asset(db, photo_id))


@router.post("/photo-library", response_model=VehiclePhotoRead)
async def upload_vehicle_photo_library_item(
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("vehicles.edit"))],
    file: Annotated[UploadFile, File()],
    label_ar: Annotated[str | None, Form()] = None,
    label_en: Annotated[str | None, Form()] = None,
) -> VehiclePhotoRead:
    data = await file.read(MAX_UPLOAD_BYTES + 1)
    if len(data) > MAX_UPLOAD_BYTES:
        raise ValidationFailedError(
            "VEHICLE_PHOTO_TOO_LARGE",
            f"File exceeds {MAX_UPLOAD_BYTES // (1024 * 1024)} MiB.",
            size=len(data),
        )
    row = await run_in_threadpool(
        vehicle_photo_service.create_photo_asset,
        db,
        filename=file.filename or "vehicle-photo",
        data=data,
        label_ar=label_ar,
        label_en=label_en,
    )
    return vehicle_photo_service.photo_read(db, row)


@router.delete(
    "/photo-library/{photo_id}",
    status_code=status.HTTP_204_NO_CONTENT,
)
def delete_vehicle_photo_library_item(
    photo_id: int,
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("vehicles.delete"))],
) -> Response:
    vehicle_photo_service.delete_photo_asset(db, photo_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get(
    "/photo-library/{photo_id}/image/{variant}",
    responses={304: {"description": "Not Modified"}},
)
@sends_etag
def get_vehicle_photo_library_image(
    photo_id: int,
    variant: str,
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("vehicles.view"))],
    if_none_match: Annotated[str | None, Header(alias="If-None-Match")] = None,
) -> Response:
    row, path, etag = vehicle_photo_service.resolve_photo_variant(db, photo_id, variant)
    headers = {
        "Cache-Control": "private, max-age=31536000, immutable",
        "ETag": etag,
        "X-Content-Type-Options": "nosniff",
    }
    if _etag_matches(if_none_match, etag):
        return Response(status_code=status.HTTP_304_NOT_MODIFIED, headers=headers)
    headers["Content-Disposition"] = f'inline; filename="{row.id}-{variant}.webp"'
    return Response(content=path.read_bytes(), media_type="image/webp", headers=headers)


@router.post("/odometer/form", response_model=LetterResult)
def generate_vehicle_odometer_form(
    payload: OdometerFormRequest,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("vehicles.edit"))],
) -> LetterResult:
    return vehicle_letter_service.generate_odometer_form(
        db, month=payload.month, vehicle_ids=payload.vehicle_ids, user=user
    )


@router.get("", response_model=list[VehicleListItem])
def list_vehicles(
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("vehicles.view"))],
    q: str | None = None,
    site_id: int | None = None,
    expiry: Annotated[
        str,
        Query(pattern=r"^(?:all|attention|valid|due|expired)$"),
    ] = "all",
    state: Annotated[
        str,
        Query(pattern=r"^(?:active|archived)$"),
    ] = "active",
) -> list[VehicleListItem]:
    today = date_t.today()
    notify_days = settings_service.get_vehicle_notify_days(db)
    rows = vehicle_service.list_vehicles(
        db,
        q=q,
        site_id=site_id,
        expiry=expiry,
        state=state,  # type: ignore[arg-type]
        today=today,
        notify_days=notify_days,
    )
    vehicle_ids = [row.id for row in rows]
    open_movements = vehicle_movement_service.get_open_movements_by_vehicle(db, vehicle_ids)
    last_odometers = vehicle_movement_service.get_last_movement_odometers_by_vehicle(
        db, vehicle_ids
    )
    return [
        vehicle_service.to_list_item(
            row,
            today=today,
            notify_days=notify_days,
            open_movement=open_movements.get(row.id),
            last_movement_odometer_km=last_odometers.get(row.id),
        )
        for row in rows
    ]


@router.post("", response_model=VehicleRead, status_code=status.HTTP_201_CREATED)
def create_vehicle(
    payload: VehicleCreate,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("vehicles.edit"))],
) -> VehicleRead:
    row = vehicle_service.create_vehicle(db, payload, actor=user.email)
    return vehicle_service.to_read(row)


@router.post("/scan-licence", response_model=VehicleProfileScan)
async def scan_vehicle_licence(
    _user: Annotated[User, Depends(require_capability("vehicles.edit"))],
    upload: Annotated[UploadFile, File(alias="file")],
) -> VehicleProfileScan:
    data = await upload.read(vehicle_service.MAX_FILE_BYTES + 1)
    if len(data) > vehicle_service.MAX_FILE_BYTES:
        raise ValidationFailedError(
            "VEHICLE_FILE_TOO_LARGE",
            f"File exceeds {vehicle_service.MAX_FILE_BYTES // (1024 * 1024)} MiB.",
            size=len(data),
        )
    extension = Path(upload.filename or "").suffix.lower()
    if extension not in {".pdf", ".png", ".jpg", ".jpeg", ".webp"}:
        raise ValidationFailedError(
            "VEHICLE_FILE_BAD_EXTENSION",
            f"File type {extension!r} is not allowed.",
            allowed=[".pdf", ".png", ".jpg", ".jpeg", ".webp"],
        )
    return await run_in_threadpool(vehicle_profile_scan_service.scan_vehicle_profile, data)


@router.get("/imports/template")
def download_vehicle_import_template(
    _user: Annotated[User, Depends(require_capability("vehicles.edit"))],
) -> Response:
    return Response(
        content=vehicle_import_service.build_vehicle_import_template(),
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={
            "Content-Disposition": 'attachment; filename="vehicle-import-template.xlsx"',
            "X-Content-Type-Options": "nosniff",
        },
    )


@router.post("/imports/inspect", response_model=VehicleImportInspection)
async def inspect_vehicle_import(
    user: Annotated[User, Depends(require_capability("vehicles.edit"))],
    upload: Annotated[UploadFile, File(alias="file")],
) -> VehicleImportInspection:
    data = await upload.read(vehicle_import_service.MAX_COMPRESSED_BYTES + 1)
    return await run_in_threadpool(
        vehicle_import_service.inspect_upload,
        owner=user,
        filename=upload.filename or "",
        data=data,
    )


@router.post("/imports/{token}/preview", response_model=VehicleImportPreview)
def preview_vehicle_import(
    token: str,
    payload: VehicleImportPreviewRequest,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("vehicles.edit"))],
) -> VehicleImportPreview:
    return vehicle_import_service.preview(db, token, payload, owner=user)


@router.get("/imports/{token}/images/{image_id}")
def get_vehicle_import_image(
    token: str,
    image_id: str,
    user: Annotated[User, Depends(require_capability("vehicles.edit"))],
) -> Response:
    path, media_type, original_name = vehicle_import_service.resolve_image(
        token, image_id, owner=user
    )
    return Response(
        content=path.read_bytes(),
        media_type=media_type,
        headers={
            "Content-Disposition": f'inline; filename="{original_name}"',
            "X-Content-Type-Options": "nosniff",
        },
    )


@router.post("/imports/{token}/images/{image_id}/scan", response_model=VehicleProfileScan)
async def scan_vehicle_import_image(
    token: str,
    image_id: str,
    user: Annotated[User, Depends(require_capability("vehicles.edit"))],
) -> VehicleProfileScan:
    return await run_in_threadpool(
        vehicle_import_service.scan_image,
        token,
        image_id,
        owner=user,
    )


@router.post("/imports/{token}/confirm", response_model=VehicleImportResult)
def confirm_vehicle_import(
    token: str,
    payload: VehicleImportConfirmRequest,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("vehicles.edit"))],
) -> VehicleImportResult:
    return vehicle_import_service.confirm(db, token, payload, owner=user)


@router.get("/{vehicle_id}", response_model=VehicleRead)
def get_vehicle(
    vehicle_id: int,
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("vehicles.view"))],
) -> VehicleRead:
    return vehicle_service.to_read(vehicle_service.get_vehicle(db, vehicle_id))


@router.patch("/{vehicle_id}", response_model=VehicleRead)
def update_vehicle(
    vehicle_id: int,
    payload: VehicleUpdate,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("vehicles.edit"))],
) -> VehicleRead:
    row = vehicle_service.update_vehicle(db, vehicle_id, payload, actor=user.email)
    return vehicle_service.to_read(row)


@router.post("/{vehicle_id}/archive", response_model=VehicleRead)
def archive_vehicle(
    vehicle_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("vehicles.delete"))],
) -> VehicleRead:
    row = vehicle_service.archive_vehicle(db, vehicle_id, actor=user.email)
    return vehicle_service.to_read(row)


@router.post("/{vehicle_id}/restore", response_model=VehicleRead)
def restore_vehicle(
    vehicle_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("vehicles.delete"))],
) -> VehicleRead:
    row = vehicle_service.restore_vehicle(db, vehicle_id, actor=user.email)
    return vehicle_service.to_read(row)


@router.post("/{vehicle_id}/renew", response_model=VehicleRead)
def renew_vehicle_license(
    vehicle_id: int,
    payload: LicenseRenewCreate,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("vehicles.edit"))],
) -> VehicleRead:
    row = vehicle_service.renew_license(db, vehicle_id, payload, actor=user.email)
    return vehicle_service.to_read(row)


@router.post("/{vehicle_id}/files", response_model=VehicleFileRead)
async def upload_vehicle_file(
    vehicle_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("vehicles.edit"))],
    kind: Annotated[str, Form()],
    file: Annotated[UploadFile, File()],
    label_ar: Annotated[str | None, Form()] = None,
    label_en: Annotated[str | None, Form()] = None,
    expiry_date: Annotated[date_t | None, Form()] = None,
    no_expiry: Annotated[bool, Form()] = False,
    replaces_file_id: Annotated[int | None, Form()] = None,
) -> VehicleFileRead:
    data = await file.read(vehicle_service.MAX_FILE_BYTES + 1)
    row = await run_in_threadpool(
        vehicle_service.store_file,
        db,
        vehicle_id,
        kind=kind,
        filename=file.filename or "vehicle-file",
        data=data,
        media_type=file.content_type or "application/octet-stream",
        label_ar=label_ar,
        label_en=label_en,
        expiry_date=expiry_date,
        no_expiry=no_expiry,
        replaces_file_id=replaces_file_id,
        actor=user.email,
    )
    return VehicleFileRead.model_validate(row).model_copy(
        update={"url": f"/api/v1/vehicles/{vehicle_id}/files/{row.id}"}
    )


@router.patch(
    "/{vehicle_id}/files/{file_id}/certificate",
    response_model=VehicleFileRead,
)
def update_vehicle_certificate(
    vehicle_id: int,
    file_id: int,
    payload: VehicleCertificateUpdate,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("vehicles.edit"))],
) -> VehicleFileRead:
    row = vehicle_service.update_certificate(db, vehicle_id, file_id, payload, actor=user.email)
    return VehicleFileRead.model_validate(row).model_copy(
        update={"url": f"/api/v1/vehicles/{vehicle_id}/files/{row.id}"}
    )


@router.post(
    "/{vehicle_id}/files/{file_id}/photo-asset",
    response_model=VehiclePhotoRead,
)
def promote_vehicle_file_to_photo_asset(
    vehicle_id: int,
    file_id: int,
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("vehicles.edit"))],
) -> VehiclePhotoRead:
    row = vehicle_photo_service.promote_vehicle_file(db, vehicle_id, file_id)
    return vehicle_photo_service.photo_read(db, row)


@router.get("/{vehicle_id}/files/{file_id}")
def get_vehicle_file(
    vehicle_id: int,
    file_id: int,
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("vehicles.view"))],
    encoding: str | None = None,
) -> Response:
    row, path = vehicle_service.resolve_file(db, vehicle_id, file_id)
    return _file_response(row, path, encoding)


@router.delete(
    "/{vehicle_id}/files/{file_id}",
    status_code=status.HTTP_204_NO_CONTENT,
)
def delete_vehicle_file(
    vehicle_id: int,
    file_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("vehicles.delete"))],
) -> Response:
    vehicle_service.delete_file(db, vehicle_id, file_id, actor=user.email)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post(
    "/{vehicle_id}/fines",
    response_model=VehicleFineRead,
    status_code=status.HTTP_201_CREATED,
)
def add_vehicle_fine(
    vehicle_id: int,
    payload: VehicleFineCreate,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("vehicles.edit"))],
) -> VehicleFineRead:
    employee_place_service.require_selectable(db, user, payload.employee_id)
    fine = vehicle_service.add_fine(
        db,
        vehicle_id,
        payload,
        actor=user.email,
        created_by_user_id=user.id,
    )
    return vehicle_service.fine_read(fine)


@router.post("/{vehicle_id}/fines/letter", response_model=LetterResult)
def generate_vehicle_fines_letter(
    vehicle_id: int,
    payload: FinesLetterRequest,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("vehicles.edit"))],
) -> LetterResult:
    return vehicle_letter_service.generate_fines_letter(
        db,
        vehicle_id,
        fine_ids=payload.fine_ids,
        hide_names=payload.hide_names,
        user=user,
    )


@router.patch("/{vehicle_id}/fines/{fine_id}", response_model=VehicleRead)
def update_vehicle_fine(
    vehicle_id: int,
    fine_id: int,
    payload: VehicleFineUpdate,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("vehicles.edit"))],
    if_match: Annotated[str | None, Header(alias="If-Match")] = None,
) -> VehicleRead:
    fine = db.get(VehicleFine, fine_id)
    employee_place_service.require_selectable(
        db, user, payload.employee_id, keeping=() if fine is None else (fine.employee_id,)
    )
    row = vehicle_service.update_fine(
        db, vehicle_id, fine_id, payload, if_match=if_match, actor=user.email
    )
    return vehicle_service.to_read(row)


@router.delete("/{vehicle_id}/fines/{fine_id}", response_model=VehicleRead)
def delete_vehicle_fine(
    vehicle_id: int,
    fine_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("vehicles.delete"))],
    if_match: Annotated[str | None, Header(alias="If-Match")] = None,
) -> VehicleRead:
    row = vehicle_service.delete_fine(db, vehicle_id, fine_id, if_match=if_match, actor=user.email)
    return vehicle_service.to_read(row)


@router.post("/{vehicle_id}/fines/{fine_id}/payment", response_model=VehicleFineRead)
def record_vehicle_fine_payment(
    vehicle_id: int,
    fine_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("vehicles.edit"))],
    file: Annotated[UploadFile | None, File()] = None,
    if_match: Annotated[str | None, Header(alias="If-Match")] = None,
) -> VehicleFineRead:
    data = file.file.read(vehicle_service.FINE_RECEIPT_MAX_BYTES + 1) if file is not None else None
    row = vehicle_service.record_payment(
        db,
        vehicle_id,
        fine_id,
        if_match=if_match,
        filename=file.filename if file is not None else None,
        data=data,
        media_type=file.content_type if file is not None else None,
        actor=user.email,
    )
    return vehicle_service.fine_read(row)


@router.put("/{vehicle_id}/fines/{fine_id}/receipt", response_model=VehicleFineRead)
def attach_vehicle_fine_receipt(
    vehicle_id: int,
    fine_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("vehicles.edit"))],
    file: Annotated[UploadFile, File()],
    if_match: Annotated[str | None, Header(alias="If-Match")] = None,
) -> VehicleFineRead:
    data = file.file.read(vehicle_service.FINE_RECEIPT_MAX_BYTES + 1)
    row = vehicle_service.attach_receipt(
        db,
        vehicle_id,
        fine_id,
        if_match=if_match,
        filename=file.filename or "receipt",
        data=data,
        media_type=file.content_type or "",
        actor=user.email,
    )
    return vehicle_service.fine_read(row)


@router.post(
    "/{vehicle_id}/accidents/{accident_id}/letter",
    response_model=LetterResult,
)
def generate_vehicle_accident_letter(
    vehicle_id: int,
    accident_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("vehicles.edit"))],
    payload: AccidentLetterRequest | None = None,
) -> LetterResult:
    return vehicle_letter_service.generate_accident_letter(
        db,
        vehicle_id,
        accident_id,
        user=user,
        arabic=payload or AccidentLetterRequest(),
    )


@router.patch(
    "/{vehicle_id}/accidents/{accident_id}",
    response_model=VehicleAccidentRead,
)
def update_vehicle_accident_status(
    vehicle_id: int,
    accident_id: int,
    payload: VehicleAccidentStatusUpdate,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("vehicles.edit"))],
) -> VehicleAccidentRead:
    row = vehicle_service.set_accident_status(
        db,
        vehicle_id,
        accident_id,
        payload.status,
        actor=user.email,
    )
    return vehicle_service.accident_read(row)


@router.put(
    "/{vehicle_id}/accidents/{accident_id}/insurance",
    response_model=VehicleAccidentRead,
)
def update_vehicle_accident_insurance(
    vehicle_id: int,
    accident_id: int,
    payload: VehicleAccidentInsurance,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("vehicles.edit"))],
) -> VehicleAccidentRead:
    row = vehicle_service.set_accident_insurance(
        db,
        vehicle_id,
        accident_id,
        payload,
        actor=user.email,
    )
    return vehicle_service.accident_read(row)


@router.delete(
    "/{vehicle_id}/accidents/{accident_id}",
    status_code=status.HTTP_204_NO_CONTENT,
)
def delete_vehicle_accident(
    vehicle_id: int,
    accident_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("vehicles.delete"))],
) -> Response:
    vehicle_service.delete_accident(db, vehicle_id, accident_id, actor=user.email)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get("/{vehicle_id}/movements", response_model=list[VehicleMovementRead])
def list_single_vehicle_movements(
    vehicle_id: int,
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("vehicles.view"))],
) -> list[VehicleMovementRead]:
    rows = vehicle_movement_service.list_movements(db, vehicle_id=vehicle_id)
    return [vehicle_service.movement_read(row) for row in rows]


@router.get(
    "/{vehicle_id}/maintenance-requests", response_model=list[VehicleMaintenanceRequestRead]
)
def list_vehicle_maintenance_requests(
    vehicle_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("vehicles.view"))],
) -> list[VehicleMaintenanceRequestRead]:
    return vehicle_service.list_maintenance_requests(db, vehicle_id, user=user)


@router.post(
    "/{vehicle_id}/maintenance-requests",
    response_model=VehicleMaintenanceRequestResult,
    status_code=status.HTTP_201_CREATED,
)
def create_vehicle_maintenance_request(
    vehicle_id: int,
    payload: VehicleMaintenanceRequestCreate,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("vehicles.edit"))],
) -> VehicleMaintenanceRequestResult:
    employee_place_service.require_selectable(db, user, payload.employee_id)
    return vehicle_letter_service.create_maintenance_request(db, vehicle_id, payload, user=user)


@router.put("/{vehicle_id}/odometer/{month}", response_model=OdometerRowRead)
def upsert_vehicle_odometer(
    vehicle_id: int,
    month: str,
    payload: OdometerUpsert,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("vehicles.edit"))],
) -> OdometerRowRead:
    return vehicle_service.upsert_odometer(db, vehicle_id, month, payload, actor=user.email)


@router.delete(
    "/{vehicle_id}/maintenance/{maintenance_id}",
    status_code=status.HTTP_204_NO_CONTENT,
)
def delete_vehicle_maintenance(
    vehicle_id: int,
    maintenance_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("vehicles.delete"))],
) -> Response:
    vehicle_service.delete_maintenance(db, vehicle_id, maintenance_id, actor=user.email)
    return Response(status_code=status.HTTP_204_NO_CONTENT)
