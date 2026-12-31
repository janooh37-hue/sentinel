"""Notes staff leave on an employee's page for the next person."""

from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends, Response, status
from sqlalchemy.orm import Session

from app.api.deps import require_capability
from app.db.models import User
from app.db.session import get_db
from app.schemas.employee_notes import (
    EmployeeNoteCreate,
    EmployeeNoteList,
    EmployeeNotePatch,
    EmployeeNoteRead,
)
from app.services import employee_note_service

router = APIRouter(
    prefix="/employees",
    tags=["employees"],
    dependencies=[Depends(require_capability("employees.view"))],
)


@router.get("/{employee_id}/notes", response_model=EmployeeNoteList)
def list_employee_notes(
    employee_id: str,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("employees.edit"))],
) -> EmployeeNoteList:
    return EmployeeNoteList(items=employee_note_service.list_notes(db, user, employee_id))


@router.post("/{employee_id}/notes", response_model=EmployeeNoteRead, status_code=201)
def create_employee_note(
    employee_id: str,
    body: EmployeeNoteCreate,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("employees.edit"))],
) -> EmployeeNoteRead:
    return employee_note_service.create_note(db, user, employee_id, body)


@router.patch("/{employee_id}/notes/{note_id}", response_model=EmployeeNoteRead)
def patch_employee_note(
    employee_id: str,
    note_id: int,
    body: EmployeeNotePatch,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("employees.edit"))],
) -> EmployeeNoteRead:
    return employee_note_service.patch_note(db, user, employee_id, note_id, body)


@router.delete("/{employee_id}/notes/{note_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_employee_note(
    employee_id: str,
    note_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("employees.edit"))],
) -> Response:
    employee_note_service.delete_note(db, user, employee_id, note_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


__all__ = ["router"]
