"""Notes on an employee's page: read and written by people who may edit employees."""

from __future__ import annotations

from collections.abc import Sequence

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.errors import AppError, NotFoundError, ValidationFailedError
from app.core.clock import utcnow
from app.core.roles import ADMIN_ROLE
from app.db.models import Employee, EmployeeNote, User
from app.schemas.employee_notes import EmployeeNoteCreate, EmployeeNotePatch, EmployeeNoteRead
from app.services import book_service, perm_service


def _employee_or_404(db: Session, employee_id: str) -> Employee:
    row = db.get(Employee, employee_id)
    if row is None:
        raise NotFoundError("EMPLOYEE_NOT_FOUND", f"Employee {employee_id!r} does not exist")
    return row


def _require_note_read(db: Session, user: User) -> None:
    if not perm_service.has_capability(
        db, user, "employees.view"
    ) or not perm_service.has_capability(db, user, "employees.edit"):
        raise AppError(
            "FORBIDDEN",
            "Reading notes requires employees.view and employees.edit.",
            http_status=403,
        )


def _notes_read(db: Session, rows: Sequence[EmployeeNote], user: User) -> list[EmployeeNoteRead]:
    authors = {row.author_user_id for row in rows if row.author_user_id is not None}
    names = book_service.resolve_names_by_ids(db, authors)
    names_ar = book_service.resolve_names_ar_by_ids(db, authors)
    return [
        EmployeeNoteRead(
            id=row.id,
            employee_id=row.employee_id,
            body=row.body,
            pinned=row.pinned,
            author_user_id=row.author_user_id,
            author_name=names.get(row.author_user_id or 0, "—"),
            author_name_ar=names_ar.get(row.author_user_id or 0),
            created_at=row.created_at,
            updated_at=row.updated_at,
            can_delete=user.role == ADMIN_ROLE or row.author_user_id == user.id,
        )
        for row in rows
    ]


def list_notes(db: Session, user: User, employee_id: str) -> list[EmployeeNoteRead]:
    _employee_or_404(db, employee_id)
    _require_note_read(db, user)
    rows = db.scalars(
        select(EmployeeNote)
        .where(EmployeeNote.employee_id == employee_id)
        .order_by(
            EmployeeNote.pinned.desc(), EmployeeNote.created_at.desc(), EmployeeNote.id.desc()
        )
    ).all()
    return _notes_read(db, rows, user)


def create_note(
    db: Session, user: User, employee_id: str, body: EmployeeNoteCreate
) -> EmployeeNoteRead:
    _employee_or_404(db, employee_id)
    text = body.body.strip()
    if not text:
        raise ValidationFailedError("NOTE_EMPTY", "Write a note first.")
    if body.pinned:
        for row in db.scalars(
            select(EmployeeNote).where(
                EmployeeNote.employee_id == employee_id, EmployeeNote.pinned.is_(True)
            )
        ):
            row.pinned = False
    now = utcnow()
    row = EmployeeNote(
        employee_id=employee_id,
        author_user_id=user.id,
        body=text,
        pinned=body.pinned,
        created_at=now,
        updated_at=now,
    )
    db.add(row)
    db.commit()
    db.refresh(row)
    return _notes_read(db, [row], user)[0]


def _get_note(db: Session, employee_id: str, note_id: int) -> EmployeeNote:
    row = db.get(EmployeeNote, note_id)
    if row is None or row.employee_id != employee_id:
        raise NotFoundError("NOTE_NOT_FOUND", "Note not found")
    return row


def patch_note(
    db: Session, user: User, employee_id: str, note_id: int, body: EmployeeNotePatch
) -> EmployeeNoteRead:
    row = _get_note(db, employee_id, note_id)
    if body.pinned:
        for other in db.scalars(
            select(EmployeeNote).where(
                EmployeeNote.employee_id == employee_id,
                EmployeeNote.pinned.is_(True),
                EmployeeNote.id != row.id,
            )
        ):
            other.pinned = False
    row.pinned = body.pinned
    row.updated_at = utcnow()
    db.commit()
    db.refresh(row)
    return _notes_read(db, [row], user)[0]


def delete_note(db: Session, user: User, employee_id: str, note_id: int) -> None:
    row = _get_note(db, employee_id, note_id)
    if user.role != ADMIN_ROLE and row.author_user_id != user.id:
        raise AppError(
            "NOTE_DELETE_FORBIDDEN",
            "Only the author or an administrator may delete this note.",
            http_status=403,
        )
    db.delete(row)
    db.commit()


__all__ = ["create_note", "delete_note", "list_notes", "patch_note"]
