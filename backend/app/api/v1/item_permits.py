"""Item-permit (إدخال مواد) register endpoints. Reuses the ``permits.*``
capabilities — an item permit is a second register beside security permits."""

from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends, Query, status
from fastapi.responses import Response
from sqlalchemy.orm import Session

from app.api.deps import require_capability
from app.db.models import User
from app.db.session import get_db
from app.schemas.item_permit import (
    ItemPermitCreate,
    ItemPermitListResponse,
    ItemPermitRead,
    ItemPermitSummary,
    ItemPermitUpdate,
    ItemPermitZone,
)
from app.schemas.permit import PermitSubmitApproval
from app.services import employee_place_service, item_permit_service

router = APIRouter(prefix="/item-permits", tags=["item-permits"])


@router.get("", response_model=ItemPermitListResponse)
def list_item_permits(
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("permits.view"))],
    q: str | None = None,
    zone: ItemPermitZone | None = None,
    limit: int = Query(100, ge=1, le=500),
    offset: int = Query(0, ge=0),
) -> ItemPermitListResponse:
    rows, total = item_permit_service.list_item_permits(
        db, q=q, zone=zone, limit=limit, offset=offset
    )
    return ItemPermitListResponse(
        items=item_permit_service.to_reads(rows, db=db, user=user),
        total=total,
        limit=limit,
    )


@router.get("/summary", response_model=ItemPermitSummary)
def item_permit_summary(
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("permits.view"))],
    zone: ItemPermitZone | None = None,
) -> ItemPermitSummary:
    return item_permit_service.summary(db, user=user, zone=zone)


@router.post("", response_model=ItemPermitRead, status_code=status.HTTP_201_CREATED)
def create_item_permit(
    payload: ItemPermitCreate,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("permits.create"))],
) -> ItemPermitRead:
    employee_place_service.require_selectable(db, user, payload.employee_id)
    row = item_permit_service.create_item_permit(db, payload, user=user)
    return item_permit_service.to_read(row, db=db, user=user)


@router.get("/{permit_id}", response_model=ItemPermitRead)
def get_item_permit(
    permit_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("permits.view"))],
) -> ItemPermitRead:
    return item_permit_service.to_read(
        item_permit_service.get_item_permit(db, permit_id), db=db, user=user
    )


@router.patch("/{permit_id}", response_model=ItemPermitRead)
def update_item_permit(
    permit_id: int,
    payload: ItemPermitUpdate,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("permits.edit"))],
) -> ItemPermitRead:
    permit = item_permit_service.get_item_permit(db, permit_id)
    employee_place_service.require_selectable(
        db, user, payload.employee_id, keeping=(permit.employee_id,)
    )
    row = item_permit_service.update_item_permit(db, permit_id, payload, user=user)
    return item_permit_service.to_read(row, db=db, user=user)


@router.post("/{permit_id}/submit-approval", response_model=ItemPermitRead)
def submit_item_permit_approval(
    permit_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("permits.edit"))],
    payload: PermitSubmitApproval | None = None,
) -> ItemPermitRead:
    """Send the permit's 1/5 letter to the chosen manager for approval."""
    row = item_permit_service.submit_item_permit_book(
        db, permit_id, manager_id=payload.manager_id if payload else None, user=user
    )
    return item_permit_service.to_read(row, db=db, user=user)


@router.delete("/{permit_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_item_permit(
    permit_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("permits.delete"))],
) -> Response:
    item_permit_service.soft_delete_item_permit(db, permit_id, user=user)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


__all__ = ["router"]
