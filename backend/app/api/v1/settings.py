"""Settings endpoints — GET /settings, PATCH /settings."""

from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session

from app.api.deps import require_capability
from app.api.errors import AppError
from app.core.record_lock import record_lock
from app.core.roles import ADMIN_ROLE
from app.db.models import User
from app.db.session import get_db
from app.schemas.settings import AppSettingsRead, AppSettingsUpdate, FormPapers, FormPapersUpdate
from app.services import settings_service

router = APIRouter(prefix="/settings", tags=["settings"])


@router.get("", response_model=AppSettingsRead)
def read_settings(db: Annotated[Session, Depends(get_db)]) -> AppSettingsRead:
    return settings_service.get_settings(db)


@router.patch("", response_model=AppSettingsRead)
def patch_settings(
    payload: AppSettingsUpdate,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("settings.edit"))],
) -> AppSettingsRead:
    if "inmate_reporter_manager_user_id" in payload.model_fields_set and user.role != ADMIN_ROLE:
        raise AppError(
            "FORBIDDEN",
            "Only an admin can change the inmate report approval manager.",
            http_status=403,
        )
    return settings_service.update_settings(db, payload)


@router.get("/form-papers", response_model=FormPapers)
def read_form_papers(db: Annotated[Session, Depends(get_db)]) -> FormPapers:
    """Everyone who prints reads this; it holds no personal data."""
    return settings_service.get_form_papers(db)


@router.patch("/form-papers", response_model=FormPapers)
def patch_form_papers(
    payload: FormPapersUpdate,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("settings.edit"))],
) -> FormPapers:
    with record_lock("setting", "form_papers"):
        return settings_service.update_form_papers(db, payload, actor=user.email)
