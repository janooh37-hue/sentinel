"""Vehicle check-out and return movement register service.

Owns the operational custody workflow for fleet vehicles:
- Check-out of an active available vehicle to an existing responsible employee
  with out timestamp and starting odometer reading.
- Atomic return-once with return timestamp, closing odometer, distance driven,
  fuel tank level, cleanliness, and exterior condition / damage-zone marks.
- Chronological nonoverlap, monotonic movement mileage, timestamp bounds,
  conflict handling, and audit logging.

Kept strictly independent from the monthly odometer register
(``VehicleOdometerReading``).
"""

from __future__ import annotations

from collections.abc import Sequence
from datetime import UTC, datetime, timedelta
from typing import Any, Literal, cast

from sqlalchemy import case, func, select, update
from sqlalchemy.engine import CursorResult
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, selectinload

from app.api.errors import ConflictError, NotFoundError, ValidationFailedError
from app.core.clock import utcnow
from app.db.models import Employee, Vehicle, VehicleMovement
from app.db.repos.audit_repo import append_audit
from app.schemas.vehicle import (
    VEHICLE_DAMAGE_ZONES,
    VehicleDamageZone,
    VehicleMovementCheckOutCreate,
    VehicleMovementRead,
    VehicleMovementReturnCreate,
)
from app.services import vehicle_service

FUTURE_SKEW_TOLERANCE = timedelta(minutes=5)
MIN_MOVEMENT_YEAR = 2000
MAX_MOVEMENT_YEAR = 2100

MovementStatusFilter = Literal["all", "out", "returned"]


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


def movement_read(row: VehicleMovement, *, vehicle: Vehicle | None = None) -> VehicleMovementRead:
    owner = vehicle or row.vehicle
    employee = row.employee
    return VehicleMovementRead.model_validate(row).model_copy(
        update={
            "employee_name_ar": employee.name_ar if employee is not None else None,
            "employee_name_en": employee.name_en if employee is not None else None,
            "damage_zones": _canonical_damage_zones(row.damage_zones),
            "vehicle_plate_label": vehicle_service.plate_label(owner) if owner is not None else "",
            "vehicle_type_ar": owner.type_ar if owner is not None else "",
            "vehicle_type_en": owner.type_en if owner is not None else "",
            "vehicle_site_id": owner.site_id if owner is not None else 0,
            "vehicle_archived": owner.archived_at is not None if owner is not None else False,
        }
    )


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

    if q and (needle := q.strip().casefold()):
        rows = [
            row
            for row in rows
            if needle
            in " ".join(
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
            ).casefold()
        ]
    return rows


def checkout_vehicle(
    db: Session,
    payload: VehicleMovementCheckOutCreate,
    *,
    actor: str,
    user_id: int | None = None,
    now: datetime | None = None,
) -> VehicleMovement:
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

    next_min_km = db.scalar(
        select(func.min(VehicleMovement.checkout_odometer_km)).where(
            VehicleMovement.vehicle_id == movement.vehicle_id,
            VehicleMovement.id != movement.id,
            VehicleMovement.checked_out_at >= returned_at,
        )
    )
    if next_min_km is not None and payload.return_odometer_km > int(next_min_km):
        raise ValidationFailedError(
            "VEHICLE_MOVEMENT_ODOMETER_REGRESSION",
            "Return odometer cannot exceed a subsequent movement reading.",
            movement_id=movement.id,
            max_odometer_km=int(next_min_km),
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
