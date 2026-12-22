"""Identity endpoint — /identity/me.

Multi-user auth: "who is signed in" is the session ``User`` (role stored on the
row, authoritative). The EmailAccount link describes the *mailbox*, never the
*person*, so it is no longer an identity source here.
"""

from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session

from app.api.deps import get_current_user
from app.db.models import User
from app.db.session import get_db
from app.schemas.identity import IdentityRead
from app.services import identity_service

router = APIRouter(prefix="/identity", tags=["identity"])


@router.get("/me", response_model=IdentityRead)
def get_me(
    db: Annotated[Session, Depends(get_db)],
    current_user: Annotated[User, Depends(get_current_user)],
) -> IdentityRead:
    # The signed-in user is the single, authoritative identity.
    return identity_service.get_identity(db, current_user)


__all__ = ["router"]
