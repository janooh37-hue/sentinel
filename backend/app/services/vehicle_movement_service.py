"""Vehicle check-out and return movement register service.

Owns the operational custody workflow for fleet vehicles:
- Check-out of an active available vehicle to an existing responsible employee
  with out timestamp, starting odometer reading, and starting fuel level.
- Atomic return-once with return timestamp, closing odometer, distance driven,
  fuel tank level, cleanliness, and exterior condition / damage-zone marks.
- Chronological nonoverlap, monotonic movement mileage, timestamp bounds,
  conflict handling, and audit logging.

Kept strictly independent from the monthly odometer register
(``VehicleOdometerReading``).
"""

from __future__ import annotations

import json
import re
import uuid
from collections.abc import Sequence
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any, Literal, cast

from sqlalchemy import case, func, select, update
from sqlalchemy.engine import CursorResult
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, selectinload

from app.api.errors import ConflictError, NotFoundError, ValidationFailedError
from app.config import get_settings
from app.core.clock import utcnow
from app.core.extraction.vehicle_licence import normalize_arabic_digits
from app.core.vehicle_photos import validate_image_upload
from app.db.models import (
    AuditLog,
    Employee,
    User,
    Vehicle,
    VehicleFile,
    VehicleMovement,
    VehicleMovementPhoto,
)
from app.db.repos.audit_repo import append_audit
from app.schemas.vehicle import (
    VEHICLE_DAMAGE_ZONES,
    VehicleDamageZone,
    VehicleEmployeeItem,
    VehicleMovementCheckOutCreate,
    VehicleMovementRead,
    VehicleMovementReturnCreate,
)
from app.services import employee_service, vehicle_service
from app.services.workforce_schedule_service import acquire_schedule_write_lock

FUTURE_SKEW_TOLERANCE = timedelta(minutes=5)
MIN_MOVEMENT_YEAR = 2000
MAX_MOVEMENT_YEAR = 2100
MAX_MOVEMENT_DAMAGE_PHOTOS = 24

MovementStatusFilter = Literal["all", "out", "returned"]

_BIDI_MARKS = str.maketrans(
    "",
    "",
    "\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069",
)
_WHITESPACE_RE = re.compile(r"\s+")
_SEPARATED_PLATE_QUERY_RE = re.compile(
    r"^(\d{1,3})\s*(?:[\\/\-\u2013\u2014\u2212|\uff0f\uff3c\u2044]\s*|\s+)(\d{0,6})$"
)


def _normalize_search_text(value: str) -> str:
    cleaned = normalize_arabic_digits(value.translate(_BIDI_MARKS))
    return _WHITESPACE_RE.sub(" ", cleaned).strip().casefold()


def _plate_matches_query(vehicle: Vehicle, normalized_query: str) -> bool:
    code = _normalize_search_text(vehicle.plate_code or "")
    number = _normalize_search_text(vehicle.plate_number or "")
    if not code:
        return False

    separated = _SEPARATED_PLATE_QUERY_RE.match(normalized_query)
    if separated is not None:
        q_code, q_number = separated.group(1), separated.group(2)
        return code == q_code and (not q_number or q_number in number)

    if normalized_query.isdigit():
        return f"{code}{number}".startswith(normalized_query)

    return False


def _movement_matches_query(row: VehicleMovement, needle: str) -> bool:
    haystack = _normalize_search_text(
        " ".join(
            value
            for value in (
                vehicle_service.plate_label(row.vehicle),
                row.vehicle.plate_code,
                row.vehicle.plate_number,
                row.vehicle.type_ar,
                row.vehicle.type_en,
                row.employee_id,
                row.employee.name_ar if row.employee is not None else None,
                row.employee.name_en if row.employee is not None else None,
                row.checkout_notes,
                row.return_notes,
            )
            if value
        )
    )
    return needle in haystack or _plate_matches_query(row.vehicle, needle)


def _normalize_timestamp(
    value: datetime,
    *,
    field: str,
    now: datetime | None = None,
) -> datetime:
    """Normalize an input timestamp to naive UTC and verify bounds."""
    if value.tzinfo is None or value.utcoffset() is None:
        normalized = value.replace(tzinfo=None)
    else:
        normalized = value.astimezone(UTC).replace(tzinfo=None)

    if normalized.year < MIN_MOVEMENT_YEAR or normalized.year > MAX_MOVEMENT_YEAR:
        raise ValidationFailedError(
            "VEHICLE_MOVEMENT_INVALID_TIMESTAMP",
            f"Timestamp '{field}' is outside the supported date range.",
            field=field,
        )

    reference_now = now if now is not None else utcnow()
    if normalized > reference_now + FUTURE_SKEW_TOLERANCE:
        raise ValidationFailedError(
            "VEHICLE_MOVEMENT_FUTURE_TIMESTAMP",
            f"Timestamp '{field}' cannot be in the future.",
            field=field,
        )
    return normalized


def _canonical_damage_zones(raw: Sequence[str] | None) -> list[VehicleDamageZone]:
    if not raw:
        return []
    seen = set(raw)
    return [zone for zone in VEHICLE_DAMAGE_ZONES if zone in seen]


def get_open_movements_by_vehicle(
    db: Session, vehicle_ids: Sequence[int]
) -> dict[int, VehicleMovement]:
    """Batch-load the active open movement (if any) for a list of vehicles."""
    if not vehicle_ids:
        return {}
    rows = (
        db.execute(
            select(VehicleMovement)
            .options(selectinload(VehicleMovement.employee))
            .where(
                VehicleMovement.vehicle_id.in_(vehicle_ids),
                VehicleMovement.status == "out",
            )
        )
        .scalars()
        .all()
    )
    return {row.vehicle_id: row for row in rows}


def get_last_movement_odometers_by_vehicle(
    db: Session, vehicle_ids: Sequence[int]
) -> dict[int, int]:
    """Batch-load the highest recorded movement odometer reading per vehicle."""
    if not vehicle_ids:
        return {}
    rows = db.execute(
        select(
            VehicleMovement.vehicle_id,
            func.max(
                func.coalesce(
                    VehicleMovement.return_odometer_km,
                    VehicleMovement.checkout_odometer_km,
                )
            ),
        )
        .where(VehicleMovement.vehicle_id.in_(vehicle_ids))
        .group_by(VehicleMovement.vehicle_id)
    ).all()
    return {int(vehicle_id): int(max_km) for vehicle_id, max_km in rows if max_km is not None}


def get_movement(db: Session, movement_id: int) -> VehicleMovement:
    row = (
        db.execute(
            select(VehicleMovement)
            .options(
                selectinload(VehicleMovement.employee),
                selectinload(VehicleMovement.vehicle).selectinload(Vehicle.site),
                selectinload(VehicleMovement.damage_photo_links).selectinload(
                    VehicleMovementPhoto.file
                ),
                selectinload(VehicleMovement.accident),
            )
            .execution_options(populate_existing=True)
            .where(VehicleMovement.id == movement_id)
        )
        .scalars()
        .unique()
        .one_or_none()
    )
    if row is None:
        raise NotFoundError(
            "VEHICLE_MOVEMENT_NOT_FOUND",
            f"Vehicle movement {movement_id} does not exist.",
            movement_id=movement_id,
        )
    return row


def _recorder(
    db: Session, user_id: int | None, recorded_at: datetime | None
) -> VehicleEmployeeItem | None:
    if user_id is None or recorded_at is None:
        return None

    # An account can be relinked independently of the handover. The first
    # subsequent link change records the employee at the time of the save.
    account = db.execute(
        select(User.employee_id, User.updated_at).where(
            User.id == user_id, User.created_at <= recorded_at
        )
    ).one_or_none()
    if account is None:
        return None
    employee_id = account.employee_id
    if account.updated_at is None or account.updated_at >= recorded_at:
        change = db.scalar(
            select(AuditLog)
            .where(
                AuditLog.entity_type == "user",
                AuditLog.entity_id == str(user_id),
                AuditLog.action == "set_employee_link",
                AuditLog.ts > recorded_at,
            )
            .order_by(AuditLog.ts, AuditLog.id)
            .limit(1)
        )
        if change is not None:
            try:
                payload = json.loads(change.payload or "{}")
            except json.JSONDecodeError:
                return None
            employee_id = payload.get("old_employee_id") if isinstance(payload, dict) else None
    if not isinstance(employee_id, str) or not employee_id:
        return None
    employee = db.execute(
        select(Employee.id, Employee.name_en, Employee.name_ar).where(Employee.id == employee_id)
    ).one_or_none()
    if employee is not None:
        return VehicleEmployeeItem.model_validate(employee)
    # Link audits retain the old G-number even after a number correction.
    owner = employee_service.former_number_owner(db, employee_id)
    return VehicleEmployeeItem.model_validate(owner) if owner is not None else None


def movement_detail(db: Session, row: VehicleMovement) -> VehicleMovementRead:
    """Resolve the two operators only on single-record reads, never per register row."""
    result = vehicle_service.movement_read(row)
    result.checkout_recorder = _recorder(db, row.checked_out_by_user_id, row.created_at)
    # Only the atomic return writes updated_at, not later photos or accident links.
    result.return_recorder = _recorder(db, row.returned_by_user_id, row.updated_at)
    return result


def list_movements(
    db: Session,
    *,
    status: MovementStatusFilter = "all",
    vehicle_id: int | None = None,
    q: str | None = None,
) -> list[VehicleMovement]:
    if status not in {"all", "out", "returned"}:
        raise ValidationFailedError(
            "VEHICLE_MOVEMENT_BAD_STATUS",
            f"Unknown movement status filter: {status}",
            status=status,
        )
    if vehicle_id is not None:
        vehicle_service.get_vehicle(db, vehicle_id)

    stmt = (
        select(VehicleMovement)
        .join(VehicleMovement.vehicle)
        .options(
            selectinload(VehicleMovement.employee),
            selectinload(VehicleMovement.vehicle).selectinload(Vehicle.site),
            selectinload(VehicleMovement.damage_photo_links).selectinload(
                VehicleMovementPhoto.file
            ),
            selectinload(VehicleMovement.accident),
        )
        .execution_options(populate_existing=True)
    )
    if vehicle_id is not None:
        stmt = stmt.where(VehicleMovement.vehicle_id == vehicle_id)
    else:
        stmt = stmt.where(Vehicle.archived_at.is_(None))

    if status != "all":
        stmt = stmt.where(VehicleMovement.status == status)

    open_first = case((VehicleMovement.status == "out", 0), else_=1)
    rows = list(
        db.execute(
            stmt.order_by(
                open_first.asc(),
                VehicleMovement.checked_out_at.desc(),
                VehicleMovement.id.desc(),
            )
        )
        .scalars()
        .unique()
        .all()
    )

    if q and (needle := _normalize_search_text(q)):
        rows = [row for row in rows if _movement_matches_query(row, needle)]
    return rows


def checkout_vehicle(
    db: Session,
    payload: VehicleMovementCheckOutCreate,
    *,
    actor: str,
    user_id: int | None = None,
    now: datetime | None = None,
) -> VehicleMovement:
    acquire_schedule_write_lock(db)
    vehicle = vehicle_service.require_active_vehicle(db, payload.vehicle_id)

    employee = db.get(Employee, payload.employee_id)
    if employee is None:
        raise NotFoundError(
            "EMPLOYEE_NOT_FOUND",
            f"Employee {payload.employee_id} does not exist.",
            employee_id=payload.employee_id,
        )

    checked_out_at = _normalize_timestamp(
        payload.checked_out_at,
        field="checked_out_at",
        now=now,
    )

    existing_open = db.scalar(
        select(VehicleMovement)
        .where(
            VehicleMovement.vehicle_id == vehicle.id,
            VehicleMovement.status == "out",
        )
        .limit(1)
    )
    if existing_open is not None:
        raise ConflictError(
            "VEHICLE_ALREADY_CHECKED_OUT",
            "This vehicle is already checked out.",
            vehicle_id=vehicle.id,
            movement_id=existing_open.id,
        )

    latest_end, latest_start = db.execute(
        select(
            func.max(VehicleMovement.returned_at),
            func.max(VehicleMovement.checked_out_at),
        ).where(VehicleMovement.vehicle_id == vehicle.id)
    ).one()
    if (latest_end is not None and checked_out_at < latest_end) or (
        latest_start is not None and checked_out_at < latest_start
    ):
        raise ConflictError(
            "VEHICLE_MOVEMENT_TIME_OVERLAP",
            "Check-out timestamp cannot precede a previous movement for this vehicle.",
            vehicle_id=vehicle.id,
        )

    max_km = db.scalar(
        select(
            func.max(
                func.coalesce(
                    VehicleMovement.return_odometer_km,
                    VehicleMovement.checkout_odometer_km,
                )
            )
        ).where(VehicleMovement.vehicle_id == vehicle.id)
    )
    if max_km is not None and payload.checkout_odometer_km < int(max_km):
        raise ValidationFailedError(
            "VEHICLE_MOVEMENT_ODOMETER_REGRESSION",
            "Starting odometer cannot be lower than the last recorded movement reading.",
            vehicle_id=vehicle.id,
            min_odometer_km=int(max_km),
        )

    row = VehicleMovement(
        vehicle_id=vehicle.id,
        employee_id=employee.id,
        status="out",
        checked_out_at=checked_out_at,
        checkout_odometer_km=payload.checkout_odometer_km,
        checkout_fuel_level=payload.checkout_fuel_level,
        checkout_notes=payload.checkout_notes,
        checked_out_by_user_id=user_id,
        checked_out_by_actor=actor,
        damage_zones=[],
        created_at=utcnow(),
    )
    db.add(row)
    try:
        db.flush()
    except IntegrityError as exc:
        db.rollback()
        open_row = db.scalar(
            select(VehicleMovement)
            .where(
                VehicleMovement.vehicle_id == vehicle.id,
                VehicleMovement.status == "out",
            )
            .limit(1)
        )
        if open_row is not None:
            raise ConflictError(
                "VEHICLE_ALREADY_CHECKED_OUT",
                "This vehicle is already checked out.",
                vehicle_id=vehicle.id,
                movement_id=open_row.id,
            ) from exc
        raise ConflictError(
            "VEHICLE_MOVEMENT_CONFLICT",
            "Vehicle check-out conflicted with a concurrent update.",
            vehicle_id=vehicle.id,
        ) from exc

    append_audit(
        db,
        action="vehicle.checked_out",
        entity_type="vehicle",
        entity_id=vehicle.id,
        actor=actor,
        payload={
            "movement_id": row.id,
            "employee_id": employee.id,
            "checked_out_at": checked_out_at.replace(tzinfo=UTC).isoformat(),
            "checkout_odometer_km": payload.checkout_odometer_km,
            "checkout_fuel_level": payload.checkout_fuel_level,
        },
        ensure_ascii=True,
    )
    db.commit()
    return get_movement(db, row.id)


def return_vehicle(
    db: Session,
    movement_id: int,
    payload: VehicleMovementReturnCreate,
    *,
    actor: str,
    user_id: int | None = None,
    now: datetime | None = None,
) -> VehicleMovement:
    movement = get_movement(db, movement_id)
    vehicle_service.require_active_vehicle(db, movement.vehicle_id)

    if movement.status != "out":
        raise ConflictError(
            "VEHICLE_MOVEMENT_ALREADY_RETURNED",
            "This vehicle movement has already been returned.",
            movement_id=movement.id,
        )

    returned_at = _normalize_timestamp(
        payload.returned_at,
        field="returned_at",
        now=now,
    )

    if returned_at < movement.checked_out_at:
        raise ValidationFailedError(
            "VEHICLE_MOVEMENT_RETURN_BEFORE_CHECKOUT",
            "Return timestamp cannot be earlier than check-out timestamp.",
            movement_id=movement.id,
            checked_out_at=movement.checked_out_at.replace(tzinfo=UTC).isoformat(),
        )

    overlap_id = db.scalar(
        select(VehicleMovement.id)
        .where(
            VehicleMovement.vehicle_id == movement.vehicle_id,
            VehicleMovement.id != movement.id,
            VehicleMovement.checked_out_at < returned_at,
            (
                VehicleMovement.returned_at.is_(None)
                | (VehicleMovement.returned_at > movement.checked_out_at)
            ),
        )
        .limit(1)
    )
    if overlap_id is not None:
        raise ConflictError(
            "VEHICLE_MOVEMENT_TIME_OVERLAP",
            "Return timestamp overlaps another movement for this vehicle.",
            movement_id=movement.id,
            conflicting_movement_id=overlap_id,
        )

    if payload.return_odometer_km < movement.checkout_odometer_km:
        raise ValidationFailedError(
            "VEHICLE_MOVEMENT_ODOMETER_REGRESSION",
            "Return odometer cannot be lower than the starting check-out reading.",
            movement_id=movement.id,
            min_odometer_km=movement.checkout_odometer_km,
        )

    distance_km = payload.return_odometer_km - movement.checkout_odometer_km
    damage_zones = _canonical_damage_zones(payload.damage_zones)

    # Atomic return-once: only one concurrent caller can flip status from 'out'
    # to 'returned'. Any competing caller observes rowcount == 0 and gets 409.
    result = db.execute(
        update(VehicleMovement)
        .where(
            VehicleMovement.id == movement.id,
            VehicleMovement.status == "out",
        )
        .values(
            status="returned",
            returned_at=returned_at,
            return_odometer_km=payload.return_odometer_km,
            distance_km=distance_km,
            fuel_level=payload.fuel_level,
            cleanliness=payload.cleanliness,
            condition_status=payload.condition_status,
            damage_zones=damage_zones,
            return_notes=payload.return_notes,
            returned_by_user_id=user_id,
            returned_by_actor=actor,
            updated_at=utcnow(),
        )
    )
    if cast(CursorResult[Any], result).rowcount != 1:
        db.rollback()
        raise ConflictError(
            "VEHICLE_MOVEMENT_ALREADY_RETURNED",
            "This vehicle movement has already been returned.",
            movement_id=movement.id,
        )

    append_audit(
        db,
        action="vehicle.returned",
        entity_type="vehicle",
        entity_id=movement.vehicle_id,
        actor=actor,
        payload={
            "movement_id": movement.id,
            "employee_id": movement.employee_id,
            "returned_at": returned_at.replace(tzinfo=UTC).isoformat(),
            "return_odometer_km": payload.return_odometer_km,
            "distance_km": distance_km,
            "fuel_level": payload.fuel_level,
            "cleanliness": payload.cleanliness,
            "condition_status": payload.condition_status,
            "damage_zones": damage_zones,
        },
        ensure_ascii=True,
    )
    db.commit()
    return get_movement(db, movement.id)


def _existing_movement_photo(
    db: Session,
    movement_id: int,
    content_hash: str,
) -> VehicleFile | None:
    link = (
        db.execute(
            select(VehicleMovementPhoto)
            .options(selectinload(VehicleMovementPhoto.file))
            .where(
                VehicleMovementPhoto.movement_id == movement_id,
                VehicleMovementPhoto.content_hash == content_hash,
            )
            .limit(1)
        )
        .scalars()
        .one_or_none()
    )
    return link.file if link is not None else None


def _require_damaged_returned_movement(db: Session, movement_id: int) -> VehicleMovement:
    movement = get_movement(db, movement_id)
    vehicle_service.require_active_vehicle(db, movement.vehicle_id)
    if movement.status != "returned":
        raise ConflictError(
            "VEHICLE_MOVEMENT_NOT_RETURNED",
            "Damage photos can only be attached to a returned movement.",
            movement_id=movement.id,
        )
    if movement.condition_status != "damaged":
        raise ValidationFailedError(
            "VEHICLE_MOVEMENT_NOT_DAMAGED",
            "Damage photos can only be attached when damage is recorded on the return.",
            movement_id=movement.id,
        )
    return movement


def attach_damage_photo(
    db: Session,
    movement_id: int,
    *,
    filename: str,
    data: bytes,
    media_type: str = "",
    label_ar: str | None = None,
    label_en: str | None = None,
    actor: str | None = None,
) -> VehicleFile:
    """Validate and attach one damage photograph to a returned damaged movement.

    Decodes the image bytes with Pillow before touching disk or taking the DB
    write lock. Concurrent independent uploads insert separate join rows so
    evidence is never overwritten, and identical retries deduplicate by
    normalized pixel hash per movement.
    """
    validated = validate_image_upload(
        data,
        filename=filename,
        media_type=media_type,
        fallback_name="damage-photo",
    )

    acquire_schedule_write_lock(db)
    movement = _require_damaged_returned_movement(db, movement_id)

    existing = _existing_movement_photo(db, movement.id, validated.content_hash)
    if existing is not None:
        return existing

    current_count = int(
        db.scalar(
            select(func.count(VehicleMovementPhoto.id)).where(
                VehicleMovementPhoto.movement_id == movement.id
            )
        )
        or 0
    )
    if current_count >= MAX_MOVEMENT_DAMAGE_PHOTOS:
        raise ValidationFailedError(
            "VEHICLE_MOVEMENT_PHOTO_LIMIT",
            f"At most {MAX_MOVEMENT_DAMAGE_PHOTOS} damage photos can be attached to one movement.",
            movement_id=movement.id,
            max_photos=MAX_MOVEMENT_DAMAGE_PHOTOS,
        )

    data_dir = get_settings().data_dir.resolve()
    destination_dir = data_dir / "vehicle_files" / str(movement.vehicle_id) / "damage"
    destination: Path | None = None
    try:
        destination_dir.mkdir(parents=True, exist_ok=True)
        destination = destination_dir / f"{uuid.uuid4().hex}-{validated.safe_name}"
        destination.write_bytes(data)

        file_row = VehicleFile(
            vehicle_id=movement.vehicle_id,
            kind="damage",
            label_ar=(label_ar or "").strip() or None,
            label_en=(label_en or "").strip() or None,
            path=destination.relative_to(data_dir).as_posix(),
            original_name=validated.safe_name,
            media_type=validated.media_type,
            size=len(data),
        )
        db.add(file_row)
        db.flush()

        link_row = VehicleMovementPhoto(
            movement_id=movement.id,
            file_id=file_row.id,
            content_hash=validated.content_hash,
            created_at=utcnow(),
        )
        db.add(link_row)
        append_audit(
            db,
            action="vehicle.movement_photo_added",
            entity_type="vehicle",
            entity_id=movement.vehicle_id,
            actor=actor,
            payload={
                "movement_id": movement.id,
                "file_id": file_row.id,
                "original_name": validated.safe_name,
            },
            ensure_ascii=True,
        )
        db.commit()
    except IntegrityError as exc:
        db.rollback()
        if destination is not None:
            destination.unlink(missing_ok=True)
        existing = _existing_movement_photo(db, movement_id, validated.content_hash)
        if existing is not None:
            return existing
        raise ConflictError(
            "VEHICLE_MOVEMENT_CONFLICT",
            "Damage photo upload conflicted with a concurrent update.",
            movement_id=movement_id,
        ) from exc
    except Exception:
        db.rollback()
        if destination is not None:
            destination.unlink(missing_ok=True)
        raise

    db.refresh(file_row)
    return file_row
