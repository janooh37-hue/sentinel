"""Duty-location transfers and temporary duty cover."""

from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends, Query, status
from sqlalchemy.orm import Session

from app.api.deps import get_current_user, require_capability, require_paper_access
from app.api.errors import AppError
from app.db.models import User
from app.db.session import get_db
from app.schemas.duty import (
    DutyCoverBatchRead,
    DutyCoverCreate,
    DutyCoverCrewRead,
    DutyCoverEmployeeRead,
    DutyCoverEventRead,
    DutyCoverExtend,
    DutyCoverLetterRequest,
    DutyCoverListState,
    DutyCoverRead,
    DutyTransferRequest,
    DutyTransferResult,
)
from app.services import (
    duty_cover_service,
    duty_service,
    employee_place_service,
    perm_service,
)

router = APIRouter(prefix="/duty", tags=["duty"])


@router.post("/transfer", response_model=DutyTransferResult)
def transfer(
    payload: DutyTransferRequest,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("documents.generate"))],
    _transfer: Annotated[User, Depends(require_capability("documents.duty_transfer"))],
) -> DutyTransferResult:
    # Whoever edits employees may move anyone from the Employees page, letter or not.
    if not perm_service.has_capability(db, user, "employees.edit"):
        employee_place_service.require_selectable(
            db, user, *(move.employee_id for move in payload.moves)
        )
    return duty_service.transfer(
        db,
        moves=payload.moves,
        recipient_id=payload.recipient_id,
        manager_id=payload.manager_id,
        cc=payload.cc,
        current_user=user,
    )


@router.get("/covers", response_model=list[DutyCoverRead])
def list_covers(
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(get_current_user)],
    employee_id: Annotated[str | None, Query(min_length=1, max_length=16)] = None,
    state: DutyCoverListState = "open",
) -> list[DutyCoverRead]:
    can_view = perm_service.has_capability(db, user, "workforce.people.view")
    can_manage = perm_service.has_capability(db, user, "workforce.duty_cover.manage")
    if not (can_view or can_manage):
        raise AppError("FORBIDDEN", "Missing duty cover access.", http_status=403)
    return duty_cover_service.list_covers(
        db, user, can_view=can_view, can_manage=can_manage, employee_id=employee_id, state=state
    )


@router.get("/covers/manageable", response_model=list[DutyCoverEmployeeRead])
def manageable_cover_employees(
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("workforce.duty_cover.manage"))],
    q: Annotated[str | None, Query(max_length=160)] = None,
) -> list[DutyCoverEmployeeRead]:
    return duty_cover_service.manageable_employees(db, user, q=q)


@router.get("/covers/manageable/{employee_id}", response_model=DutyCoverEmployeeRead)
def manageable_cover_employee(
    employee_id: str,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("workforce.duty_cover.manage"))],
) -> DutyCoverEmployeeRead:
    return duty_cover_service.manageable_employee(db, user, employee_id)


@router.get("/covers/{cover_id}/events", response_model=list[DutyCoverEventRead])
def list_cover_events(
    cover_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(get_current_user)],
) -> list[DutyCoverEventRead]:
    """Oldest first, including the automatic finish; 404 when the caller cannot see the cover."""
    can_view = perm_service.has_capability(db, user, "workforce.people.view")
    can_manage = perm_service.has_capability(db, user, "workforce.duty_cover.manage")
    if not (can_view or can_manage):
        raise AppError("FORBIDDEN", "Missing duty cover access.", http_status=403)
    return duty_cover_service.list_cover_events(db, user, cover_id, can_view=can_view)


@router.get("/covers/destination-posts", response_model=dict[str, list[str]])
def cover_destination_posts(
    db: Annotated[Session, Depends(get_db)],
    _manage: Annotated[User, Depends(require_capability("workforce.duty_cover.manage"))],
    _generate: Annotated[User, Depends(require_capability("documents.generate"))],
    _transfer: Annotated[User, Depends(require_capability("documents.duty_transfer"))],
) -> dict[str, list[str]]:
    # Same access as the old permanent-roster suggestions; do not fetch the roster.
    return duty_cover_service.destination_posts(db)


@router.get("/covers/crews", response_model=list[DutyCoverCrewRead])
def cover_crews(
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("workforce.duty_cover.manage"))],
) -> list[DutyCoverCrewRead]:
    return duty_cover_service.list_crews(db, user)


@router.post("/covers", response_model=DutyCoverBatchRead, status_code=status.HTTP_201_CREATED)
def create_cover(
    payload: DutyCoverCreate,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("workforce.duty_cover.manage"))],
) -> DutyCoverBatchRead:
    if payload.letter is not None and not (
        perm_service.has_capability(db, user, "documents.generate")
        and perm_service.can_open_papers(db, user)
    ):
        # The same gates as POST /covers/{id}/letter.
        raise AppError("FORBIDDEN", "Missing letter access.", http_status=403)
    return duty_cover_service.create(db, payload, user)


@router.post("/covers/{cover_id}/extend", response_model=DutyCoverRead)
def extend_cover(
    cover_id: int,
    payload: DutyCoverExtend,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("workforce.duty_cover.manage"))],
) -> DutyCoverRead:
    return duty_cover_service.extend(db, cover_id, payload, user)


@router.post("/covers/{cover_id}/return", response_model=DutyCoverRead)
def return_cover(
    cover_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("workforce.duty_cover.manage"))],
) -> DutyCoverRead:
    return duty_cover_service.return_early(db, cover_id, user)


@router.post("/covers/{cover_id}/cancel", response_model=DutyCoverRead)
def cancel_cover(
    cover_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("workforce.duty_cover.manage"))],
) -> DutyCoverRead:
    return duty_cover_service.cancel(db, cover_id, user)


@router.post("/covers/{cover_id}/letter", response_model=DutyTransferResult)
def issue_cover_letter(
    cover_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("workforce.duty_cover.manage"))],
    _generate: Annotated[User, Depends(require_capability("documents.generate"))],
    _books: Annotated[User, Depends(require_paper_access)],
    payload: DutyCoverLetterRequest | None = None,
) -> DutyTransferResult:
    return duty_cover_service.issue_letter(db, cover_id, payload, user)
