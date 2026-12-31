"""The office side of the employee page: what employees asked for, and who can sign in."""

from __future__ import annotations

from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Query, status
from fastapi.responses import FileResponse
from sqlalchemy.orm import Session

from app.api.deps import require_capability
from app.db.models import User
from app.db.session import get_db
from app.schemas.portal import (
    PortalAcceptIn,
    PortalDeclineIn,
    PortalInviteIn,
    PortalLinkOut,
    PortalReadiness,
    PortalRequestList,
    PortalRequestStaffRead,
)
from app.services import portal_service

router = APIRouter(prefix="/employee-requests", tags=["employee-requests"])

DB = Annotated[Session, Depends(get_db)]
Staff = Annotated[User, Depends(require_capability("portal.manage"))]


@router.get("", response_model=PortalRequestList)
def list_requests(
    db: DB,
    _user: Staff,
    status_filter: Annotated[
        Literal["pending", "accepted", "declined"] | None, Query(alias="status")
    ] = None,
    page: Annotated[int, Query(ge=1, le=2**31 - 1)] = 1,
) -> PortalRequestList:
    return portal_service.list_requests(db, status_filter, page)


@router.get("/page", response_model=PortalLinkOut)
def page_link(_user: Staff) -> PortalLinkOut:
    return portal_service.link()


@router.post("/page/send", status_code=status.HTTP_204_NO_CONTENT, response_model=None)
def send_link(body: PortalInviteIn, db: DB, user: Staff) -> None:
    portal_service.send_link(db, user, body.employee_id)


@router.post("/page/revoke", status_code=status.HTTP_204_NO_CONTENT, response_model=None)
def revoke_access(body: PortalInviteIn, db: DB, user: Staff) -> None:
    portal_service.revoke_access(db, user, body.employee_id)


@router.get("/readiness", response_model=PortalReadiness)
def readiness(db: DB, _user: Staff) -> PortalReadiness:
    return portal_service.readiness(db)


@router.get("/{request_id}/files/{key}", response_class=FileResponse)
def request_file(request_id: int, key: str, db: DB, _user: Staff) -> FileResponse:
    path, media_type = portal_service.request_file(db, request_id, key)
    return FileResponse(path, media_type=media_type, headers={"Cache-Control": "no-store"})


@router.post("/{request_id}/accept", response_model=PortalRequestStaffRead)
def accept_request(
    request_id: int, body: PortalAcceptIn, db: DB, user: Staff
) -> PortalRequestStaffRead:
    return portal_service.accept_request(
        db, user, request_id, identity_checked=body.identity_checked, match=body.match
    )


@router.post("/{request_id}/decline", response_model=PortalRequestStaffRead)
def decline_request(
    request_id: int, body: PortalDeclineIn, db: DB, user: Staff
) -> PortalRequestStaffRead:
    return portal_service.decline_request(db, user, request_id, body.reason)


__all__ = ["router"]
