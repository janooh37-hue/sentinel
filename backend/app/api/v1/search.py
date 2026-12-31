"""One permission-aware endpoint behind the Find or do palette."""

from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends, Query
from sqlalchemy.orm import Session

from app.api.deps import require_capability
from app.api.errors import AppError
from app.core.scoped_roles import is_scoped_role
from app.db.models import User
from app.db.session import get_db
from app.schemas.palette import PaletteResult
from app.services import palette_service

router = APIRouter(prefix="/search", tags=["search"])


@router.get("/palette", response_model=PaletteResult)
def palette(
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("app.access"))],
    q: Annotated[str, Query(max_length=128)] = "",
) -> PaletteResult:
    # Fleet reporters also hold app.access, but use a fixed set of destinations.
    if is_scoped_role(user):
        raise AppError("FORBIDDEN", "Search is unavailable.", http_status=403)
    return palette_service.search(db, user, q)


__all__ = ["router"]
