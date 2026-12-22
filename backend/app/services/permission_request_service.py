from __future__ import annotations

from datetime import UTC, datetime, time, timedelta

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.errors import AppError
from app.db.models import PermissionRequest, User
from app.services import auth_service, capability_catalog_service, perm_service


def expires_from_window(window: str) -> datetime:
    now = datetime.now(UTC).replace(tzinfo=None)
    if window == "2h":
        return now + timedelta(hours=2)
    if window == "today":
        return datetime.combine(now.date(), time(23, 59, 59))
    if window == "week":
        return now + timedelta(days=7)
    raise AppError("INVALID_WINDOW", f"Unknown window {window!r}", http_status=400)


def create_request(db: Session, user: User, capability: str) -> PermissionRequest:
    catalog_entry = capability_catalog_service.get_catalog_entry(db, capability)
    if catalog_entry is None:
        raise AppError("UNKNOWN_CAPABILITY", f"Unknown capability {capability!r}", http_status=400)
    if not catalog_entry.requestable:
        raise AppError("FORBIDDEN_REQUEST", "This permission can't be requested.", http_status=400)
    if perm_service.has_capability(db, user, capability):
        raise AppError("ALREADY_GRANTED", "You already have this permission.", http_status=400)
    existing = db.scalar(
        select(PermissionRequest).where(
            PermissionRequest.user_id == user.id,
            PermissionRequest.capability == capability,
            PermissionRequest.status == "pending",
        )
    )
    if existing is not None:
        # Re-request: refresh timestamp so admins see it as newly active.
        existing.created_at = datetime.now(UTC).replace(tzinfo=None)
        db.commit()
        row = existing
    else:
        row = PermissionRequest(user_id=user.id, capability=capability, status="pending")
        db.add(row)
        db.commit()
        db.refresh(row)
    # Notify admins for both new requests and re-requests.
    from app.services import admin_notify

    admin_notify.notify_admins_new_request(
        db,
        user,
        capability_id=capability,
        entry=catalog_entry,
        request_id=row.id,
    )
    return row


def list_pending(db: Session) -> list[PermissionRequest]:
    return list(
        db.scalars(
            select(PermissionRequest)
            .where(PermissionRequest.status == "pending")
            .order_by(PermissionRequest.created_at.desc())
        )
    )


def decide(
    db: Session,
    request_id: int,
    *,
    admin: User,
    decision: str,
    window: str | None = None,
    note: str | None = None,
) -> PermissionRequest:
    row = db.get(PermissionRequest, request_id)
    if row is None or row.status != "pending":
        raise AppError(
            "REQUEST_NOT_PENDING", "Request not found or already decided.", http_status=404
        )
    if decision in ("permanent", "once"):
        expires_at = None
        if decision == "once":
            if not window:
                raise AppError(
                    "INVALID_WINDOW", "A window is required for a one-time grant.", http_status=400
                )
            expires_at = expires_from_window(window)
        perm_service.set_user_override(
            db,
            row.user_id,
            row.capability,
            "grant",
            actor=admin,
            expires_at=expires_at,
            commit=False,
        )
        auth_service.audit_permission_change(
            db,
            actor=admin.display_name or admin.email,
            user=auth_service.require_user(db, row.user_id),
            capability=row.capability,
            effect="grant",
        )
        row.status, row.decision = "granted", decision
    elif decision == "refused":
        row.status, row.decision, row.note = "refused", "refused", note
    else:
        raise AppError("INVALID_DECISION", f"Unknown decision {decision!r}", http_status=400)
    row.decided_by_user_id = admin.id
    row.decided_at = datetime.now(UTC).replace(tzinfo=None)
    if row.status == "granted":
        perm_service.commit_overrides(db, row.user_id)
    else:
        db.commit()
    db.refresh(row)
    return row
