"""Web Push subscription endpoints (Phase 5).

All routes behind the global auth gate (mounted with ``dependencies=auth_gate``
in main.py).  The vapid-public-key endpoint is also behind auth so the VAPID
key isn't exposed to unauthenticated callers.
"""

from __future__ import annotations

from typing import Annotated
from urllib.parse import urlsplit

from fastapi import APIRouter, Depends, Request, Response, status
from sqlalchemy.orm import Session

from app.api.deps import get_current_user
from app.api.errors import AppError
from app.core import vapid
from app.core.roles import INMATE_REPORTER_ROLE
from app.db.models import User
from app.db.session import get_db
from app.schemas.push import EndpointIn, PushSubscriptionIn, VapidKeyOut
from app.services import push_service

router = APIRouter(prefix="/push", tags=["push"])


def _is_browser_push_endpoint(endpoint: str) -> bool:
    # Enabling the self-service route for a new scoped role must not give
    # its users a way to direct background connections to arbitrary servers.
    try:
        url = urlsplit(endpoint)
        host = url.hostname or ""
        return (
            url.scheme == "https"
            and url.port in (None, 443)
            and url.username is None
            and url.password is None
            and not url.fragment
            and (
                host in {"fcm.googleapis.com", "updates.push.services.mozilla.com"}
                or host.endswith((".push.apple.com", ".notify.windows.com"))
            )
        )
    except ValueError:
        return False


@router.get("/vapid-public-key", response_model=VapidKeyOut)
def vapid_public_key() -> VapidKeyOut:
    """Return the VAPID application server key the browser needs to subscribe."""
    return VapidKeyOut(public_key=vapid.public_key())


@router.post("/subscribe", status_code=status.HTTP_201_CREATED)
def subscribe(
    payload: PushSubscriptionIn,
    request: Request,
    user: Annotated[User, Depends(get_current_user)],
    db: Annotated[Session, Depends(get_db)],
) -> Response:
    """Upsert a push subscription for the signed-in user."""
    if user.role == INMATE_REPORTER_ROLE and not _is_browser_push_endpoint(payload.endpoint):
        raise AppError(
            "PUSH_ENDPOINT_INVALID", "Unsupported notification service.", http_status=422
        )
    push_service.store_subscription(
        db, user.id, payload, request.headers.get("user-agent"), payload.locale
    )
    return Response(status_code=status.HTTP_201_CREATED)


@router.delete("/subscribe", status_code=status.HTTP_204_NO_CONTENT)
def unsubscribe(
    payload: EndpointIn,
    user: Annotated[User, Depends(get_current_user)],
    db: Annotated[Session, Depends(get_db)],
) -> Response:
    """Remove the push subscription for the given endpoint."""
    push_service.remove_subscription(db, user.id, payload.endpoint)
    return Response(status_code=status.HTTP_204_NO_CONTENT)
