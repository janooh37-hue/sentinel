"""Today: one personal list plus private reminders."""

from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends, Response, status
from sqlalchemy.orm import Session

from app.api.deps import require_capability
from app.db.models import User
from app.db.session import get_db
from app.schemas.today import ReminderCreate, ReminderRead, ReminderUpdate, TodayRead
from app.services import today_service

router = APIRouter(prefix="/today", tags=["today"])


@router.get("", response_model=TodayRead)
def get_today(
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("app.access"))],
) -> TodayRead:
    return today_service.today(db, user)


@router.post("/reminders", response_model=ReminderRead, status_code=status.HTTP_201_CREATED)
def create_reminder(
    body: ReminderCreate,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("app.access"))],
) -> ReminderRead:
    return today_service.create_reminder(db, user, body)


@router.patch("/reminders/{reminder_id}", response_model=ReminderRead)
def patch_reminder(
    reminder_id: int,
    body: ReminderUpdate,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("app.access"))],
) -> ReminderRead:
    return today_service.update_reminder(db, user, reminder_id, body)


@router.delete("/reminders/{reminder_id}", status_code=status.HTTP_204_NO_CONTENT)
def remove_reminder(
    reminder_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("app.access"))],
) -> Response:
    today_service.delete_reminder(db, user, reminder_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


__all__ = ["router"]
