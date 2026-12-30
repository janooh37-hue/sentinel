"""Security-permit service — register CRUD, lifecycle actions, and audit writes.

Greenfield feature (2026-07). Mirrors the conventions in ``leave_service``:
module-level functions, ``db`` first + keyword-only args, an ``actor`` string,
services return ORM rows and the router maps them to schemas, and every
mutation writes an ``AuditLog`` row.

Whether a permit is *expired* / *expiring* is derived from ``end_date`` at read
time (never stored), so the register is correct without a nightly job.
"""

from __future__ import annotations

import logging
import re
from collections.abc import Callable, Iterable, Sequence
from datetime import UTC, date, datetime, timedelta
from functools import partial
from itertools import combinations
from pathlib import Path
from typing import Any, Literal

from pydantic import ValidationError
from sqlalchemy import ColumnElement, Select, and_, case, false, func, or_, select
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session, aliased, selectinload

from app.api.errors import AppError, ConflictError, NotFoundError, ValidationFailedError
from app.config import get_settings
from app.core.clock import ORGANIZATION_TIMEZONE, organization_today
from app.core.extraction.vehicle_licence import normalize_arabic_digits, normalize_emirate
from app.core.permit_letter import PermitRenewalReference
from app.core.permit_validity import period_end
from app.core.record_lock import record_lock
from app.db.models import (
    Book,
    Document,
    Manager,
    Permit,
    PermitPerson,
    PermitVehicle,
    PermitVisit,
    User,
)
from app.db.repos.audit_repo import append_audit
from app.schemas.permit import (
    PermitAccessAreas,
    PermitCreate,
    PermitListItem,
    PermitPersonCreate,
    PermitPersonRead,
    PermitRead,
    PermitSuggestions,
    PermitUpdate,
    PermitValidityPeriod,
    PermitVehicleCreate,
    PermitVehicleRead,
    PermitVehicleUpdate,
    PermitVisitCreate,
    PersonIdScan,
    VehicleLicenceScan,
)
from app.services import manager_service

log = logging.getLogger(__name__)

# A permit is "expiring" once it is this close to its end date.
EXPIRING_WITHIN_DAYS = 7


def _today() -> date:
    return organization_today()


def _utcnow() -> datetime:
    # Naive UTC — matches app.core.clock.utcnow so timestamps compare cleanly.
    return datetime.now(UTC).replace(tzinfo=None)


def _set_validity(row: Permit, *, start: date, validity: PermitValidityPeriod) -> None:
    row.start_date = start
    row.validity_value = validity.value
    row.validity_unit = validity.unit
    row.end_date = period_end(start, validity.value, validity.unit)


def _zones_from_access(access: PermitAccessAreas) -> list[str]:
    zones: list[str] = []
    for zone in ("green", "red"):
        if zone in access.al_wathba_1 or zone in access.al_wathba_2:
            zones.append(zone)
    if access.work_residence:
        zones.append("work_residence")
    return zones


# ─── derived / computed fields ─────────────────────────────────────────────────


def _active_people(row: Permit) -> list[PermitPerson]:
    return [p for p in row.people if p.removed_at is None]


def _active_vehicles(row: Permit) -> list[PermitVehicle]:
    return [v for v in row.vehicles if v.removed_at is None]


def _basename(path: str | None) -> str | None:
    return Path(path).name if path else None


def _duration_days(row: Permit) -> int:
    return (row.end_date - row.start_date).days + 1


def _days_remaining(row: Permit, *, today: date) -> int | None:
    if row.status == "revoked":
        return None
    return (row.end_date - today).days


def _derived_status(row: Permit, *, today: date) -> str:
    if row.status == "revoked":
        return "revoked"
    if row.start_date > today:
        return "upcoming"
    if row.end_date < today:
        return "expired"
    if (row.end_date - today).days <= EXPIRING_WITHIN_DAYS:
        return "expiring"
    return "active"


def _person_read(p: PermitPerson) -> PermitPersonRead:
    return PermitPersonRead.model_validate(p).model_copy(
        update={"id_doc_name": _basename(p.id_doc_path)}
    )


def _vehicle_read(v: PermitVehicle) -> PermitVehicleRead:
    return PermitVehicleRead.model_validate(v).model_copy(
        update={"license_doc_name": _basename(v.license_doc_path)}
    )


def edited_in_word(book: Book | None) -> bool:
    """Whether the current letter was saved from Word. Such a version has no fields."""
    return book is not None and bool(book.versions) and book.versions[-1].fields == {}


def readable_book(db: Session, book_id: int | None, user: User | None) -> Book | None:
    """The permit's letter Record, or ``None`` when absent or ``user`` cannot open it.

    ``user=None`` (internal callers) skips the access check.
    """
    book = db.get(Book, book_id) if book_id is not None else None
    if book is None or user is None:
        return book
    from app.services import book_service

    # The list-surface rule (not resolve_book_read_access), so General letters
    # keep showing to permit users exactly as before.
    clause = book_service.user_visibility_clause(db, user)
    if clause is None or db.scalar(select(Book.id).where(Book.id == book.id, clause)):
        return book
    return None


def readable_books(db: Session, book_ids: Iterable[int | None], user: User) -> dict[int, Book]:
    """Batch form of ``readable_book``: the given Records ``user`` can open, by id."""
    wanted = {book_id for book_id in book_ids if book_id is not None}
    if not wanted:
        return {}
    from app.services import book_service

    stmt = select(Book).where(Book.id.in_(wanted))
    clause = book_service.user_visibility_clause(db, user)
    books = db.scalars(stmt if clause is None else stmt.where(clause))
    return {book.id: book for book in books}


def to_read(
    row: Permit,
    *,
    today: date | None = None,
    db: Session | None = None,
    user: User | None = None,
) -> PermitRead:
    """Build the detail schema (people + vehicles) + computed fields off a row.

    With ``user``, a letter Record they cannot open is reported as absent
    (no id/ref/state)."""
    today = today or _today()
    people = _active_people(row)
    vehicles = _active_vehicles(row)
    b = readable_book(db, row.book_id, user) if db is not None else None
    book_ref = b.ref_number if b is not None else None
    approval_state = b.approval_state if b is not None else None
    book_id = row.book_id if db is None or user is None or b is not None else None
    renewed_from = (
        db.get(Permit, row.renewed_from_id)
        if db is not None and row.renewed_from_id is not None
        else None
    )
    if renewed_from is not None and renewed_from.deleted_at is not None:
        renewed_from = None  # Deleted, so there is nothing to open.
    renewed_by = _renewals(db, [row.id], issued=True).get(row.id) if db is not None else None
    return PermitRead.model_validate(
        {
            **row.__dict__,
            "validity": {"value": row.validity_value, "unit": row.validity_unit},
        }
    ).model_copy(
        update={
            "derived_status": _derived_status(row, today=today),
            "duration_days": _duration_days(row),
            "days_remaining": _days_remaining(row, today=today),
            "people_count": len(people),
            "vehicle_count": len(vehicles),
            "document_name": _basename(row.document_path),
            "manager_id": row.manager_id,
            "book_id": book_id,
            "book_ref": book_ref,
            "approval_state": approval_state,
            "letter_missing": row.book_id is None,
            "renewed_from_id": renewed_from.id if renewed_from is not None else None,
            "renewed_from_no": renewed_from.permit_no if renewed_from is not None else None,
            "renewed_by_id": renewed_by.id if renewed_by is not None else None,
            "renewed_by_no": renewed_by.permit_no if renewed_by is not None else None,
            "people": [_person_read(p) for p in people],
            "vehicles": [_vehicle_read(v) for v in vehicles],
        }
    )


def to_list_item(
    row: Permit,
    *,
    today: date | None = None,
    letter: Book | None = None,
    renewed_by: Permit | None = None,
) -> PermitListItem:
    """``letter`` is the permit's Record when the reader can open it (see ``to_list_items``)."""
    today = today or _today()
    people = _active_people(row)
    vehicles = _active_vehicles(row)
    return PermitListItem.model_validate(
        {
            **row.__dict__,
            "validity": {"value": row.validity_value, "unit": row.validity_unit},
        }
    ).model_copy(
        update={
            "derived_status": _derived_status(row, today=today),
            "duration_days": _duration_days(row),
            "days_remaining": _days_remaining(row, today=today),
            "people_count": len(people),
            "vehicle_count": len(vehicles),
            "has_document": bool(row.document_path),
            "first_person": people[0].name if people else None,
            "first_plate": next((v.plate_no for v in vehicles if v.plate_no), None),
            "missing_ids": sum(1 for p in people if not p.id_doc_path),
            "missing_licences": sum(1 for v in vehicles if not v.license_doc_path),
            "approval_state": letter.approval_state if letter is not None else None,
            "letter_missing": row.book_id is None,
            "renewed_by_id": renewed_by.id if renewed_by is not None else None,
        }
    )


def to_list_items(db: Session, rows: Sequence[Permit], *, user: User) -> list[PermitListItem]:
    """List rows with their letter state (only letters ``user`` can open) and renewal."""
    letters = readable_books(db, (row.book_id for row in rows), user)
    renewals = _renewals(db, [row.id for row in rows], issued=True)
    today = _today()
    return [
        to_list_item(
            row,
            today=today,
            letter=letters.get(row.book_id) if row.book_id is not None else None,
            renewed_by=renewals.get(row.id),
        )
        for row in rows
    ]


def _renewals(db: Session, permit_ids: Sequence[int], *, issued: bool = False) -> dict[int, Permit]:
    """The live renewal of each permit, by the id of the permit it renews.

    ``issued`` leaves out a renewal whose letter failed: the permit still reads as not
    renewed, and renewing it again finishes that one."""
    query = select(Permit).where(
        Permit.renewed_from_id.in_(permit_ids),
        Permit.deleted_at.is_(None),
        Permit.status == "active",
    )
    if issued:
        query = query.where(Permit.book_id.is_not(None))
    found = db.scalars(query.order_by(Permit.id))
    return {row.renewed_from_id: row for row in found if row.renewed_from_id is not None}


# ─── queries ───────────────────────────────────────────────────────────────────


def _base_query(*, include_deleted: bool) -> Select[Permit]:
    stmt = select(Permit).options(selectinload(Permit.people), selectinload(Permit.vehicles))
    if not include_deleted:
        stmt = stmt.where(Permit.deleted_at.is_(None))
    return stmt


def _apply_state_filter(stmt: Select[Permit], *, state: str | None, today: date) -> Select[Permit]:
    """Filter by the *derived* lifecycle bucket, expressed in SQL so paging and
    totals stay correct."""
    if not state:
        return stmt
    if state == "revoked":
        return stmt.where(Permit.status == "revoked")
    stmt = stmt.where(Permit.status == "active")
    if state == "upcoming":
        return stmt.where(Permit.start_date > today)
    if state == "expired":
        return stmt.where(Permit.end_date < today)
    valid = stmt.where(Permit.start_date <= today, Permit.end_date >= today)
    if state == "valid":
        return valid
    cutoff = today + timedelta(days=EXPIRING_WITHIN_DAYS)
    if state == "expiring":
        return valid.where(Permit.end_date <= cutoff)
    if state == "active":
        return valid.where(Permit.end_date > cutoff)
    raise ValidationFailedError(
        "PERMIT_BAD_STATE", f"Unknown permit state filter: {state}", state=state
    )


def _in_zone(zone: str) -> ColumnElement[bool]:
    zones = func.json_each(Permit.zones).table_valued("value")
    return select(1).select_from(zones).where(zones.c.value == zone).exists()


def _number_match(column: Any, q: str, *, letters: bool = False) -> ColumnElement[bool]:
    """Match a number however it was typed: an ID or plate with or without its marks.
    ``letters`` also takes a plate's letter, so "A45213" finds "A 45213"."""
    typed = "".join(c for c in normalize_arabic_digits(q) if c not in _NUMBER_MARKS).lower()
    if sum(c.isdigit() for c in typed) < (1 if letters and not typed.isdigit() else 3):
        return false()
    if not letters and not typed.isdigit():
        return false()
    stored = func.lower(column)
    for mark in _NUMBER_MARKS:
        stored = func.replace(stored, mark, "")
    return stored.contains(typed, autoescape=True)


def _name_match(column: Any, q: str) -> ColumnElement[bool]:
    """Match a name whatever its hamza, ta marbuta or vowel marks, as ``arabic_fold`` does."""
    from app.services.employee_service import arabic_fold

    stored = func.lower(column)
    for spelling, folded in _NAME_SPELLINGS:
        stored = func.replace(stored, spelling, folded)
    return stored.contains(arabic_fold(q), autoescape=True)


_NUMBER_MARKS = "- /\\"
# The spellings ``arabic_fold`` drops or joins, for names compared inside SQLite.
_NAME_SPELLINGS = (
    *((alef, "ا") for alef in "أإآٱ"),
    ("ى", "ي"),
    ("ة", "\u0647"),
    *((mark, "") for mark in ("\u0640", "\u0670", *map(chr, range(0x064B, 0x0653)))),
)


# Letters nobody is waiting on: the operator has to send or correct them.
_UNSENT_STATES = ("none", "returned", "rejected")


def _letter_scope(db: Session, letter: str, *, user: User | None, today: date) -> Select[int]:
    """Ids of unexpired permits by their letter, counting only letters ``user`` can open.

    ``pending`` waits for the manager. ``attention`` is what the operator has to do next:
    renew a permit about to end, or send a letter that was never made, never sent or
    came back."""
    from app.services import book_service

    live = select(Permit.id).where(
        Permit.deleted_at.is_(None), Permit.status == "active", Permit.end_date >= today
    )
    clause = book_service.user_visibility_clause(db, user) if user is not None else None
    readable = select(Book.id) if clause is None else select(Book.id).where(clause)
    if letter == "pending":
        return live.where(Permit.book_id.in_(readable.where(Book.approval_state == "pending")))
    if letter != "attention":
        raise ValidationFailedError(
            "PERMIT_BAD_LETTER", f"Unknown permit letter filter: {letter}", letter=letter
        )
    renewal = aliased(Permit)
    renewed = (
        select(renewal.id)
        .where(
            renewal.renewed_from_id == Permit.id,
            renewal.deleted_at.is_(None),
            renewal.status == "active",
            renewal.book_id.is_not(None),
        )
        .exists()
    )
    ending = and_(
        Permit.start_date <= today,
        Permit.end_date <= today + timedelta(days=EXPIRING_WITHIN_DAYS),
        ~renewed,
    )
    unsent = Permit.book_id.in_(readable.where(Book.approval_state.in_(_UNSENT_STATES)))
    return live.where(or_(ending, unsent, Permit.book_id.is_(None)))


def list_permits(
    db: Session,
    *,
    state: str | None = None,
    zone: str | None = None,
    company: str | None = None,
    q: str | None = None,
    include_deleted: bool = False,
    ids: Sequence[int] | None = None,
    letter: str | None = None,
    user: User | None = None,
    sort: str = "newest",
    limit: int = 50,
    offset: int = 0,
) -> tuple[list[Permit], int]:
    today = _today()
    stmt = _base_query(include_deleted=include_deleted)
    stmt = _apply_state_filter(stmt, state=state, today=today)
    if ids is not None:
        stmt = stmt.where(Permit.id.in_(ids))
    if zone:
        stmt = stmt.where(_in_zone(zone))
    if company:
        stmt = stmt.where(_name_match(Permit.company, company))
    if q and (q := q.strip()):
        like = f"%{q}%"
        stmt = stmt.where(
            or_(
                _name_match(Permit.company, q),
                Permit.permit_no.ilike(like),
                Permit.people.any(
                    and_(
                        PermitPerson.removed_at.is_(None),
                        or_(
                            _name_match(PermitPerson.name, q), _number_match(PermitPerson.uae_id, q)
                        ),
                    )
                ),
                Permit.vehicles.any(
                    and_(
                        PermitVehicle.removed_at.is_(None),
                        or_(
                            PermitVehicle.plate_no.ilike(like),
                            _number_match(PermitVehicle.plate_no, q, letters=True),
                        ),
                    )
                ),
            )
        )
    if letter:
        stmt = stmt.where(Permit.id.in_(_letter_scope(db, letter, user=user, today=today)))

    count_stmt = select(func.count()).select_from(stmt.order_by(None).subquery())
    total = int(db.execute(count_stmt).scalar_one())

    order: list[Any] = [Permit.created_at.desc(), Permit.id.desc()]
    if sort == "expiry":
        # Usable permits first, soonest to end on top; then expired, latest first; then revoked.
        order = [
            case((Permit.status == "revoked", 2), (Permit.end_date < today, 1), else_=0),
            case((Permit.end_date >= today, Permit.end_date)),
            Permit.end_date.desc(),
            Permit.id.desc(),
        ]
    stmt = stmt.order_by(*order).limit(limit).offset(offset)
    rows = list(db.execute(stmt).scalars().unique().all())
    return rows, total


def get_permit(db: Session, permit_id: int, *, include_deleted: bool = False) -> Permit:
    stmt = _base_query(include_deleted=include_deleted).where(Permit.id == permit_id)
    row: Permit | None = db.execute(stmt).scalars().unique().one_or_none()
    if row is None:
        raise NotFoundError("PERMIT_NOT_FOUND", f"Permit {permit_id} does not exist", id=permit_id)
    return row


# ─── mutations ─────────────────────────────────────────────────────────────────


def create_permit(db: Session, payload: PermitCreate, *, actor: str | None = None) -> Permit:
    if not payload.people:
        raise ValidationFailedError(
            "PERMIT_NO_PEOPLE", "A permit must authorize at least one person."
        )
    require_active_manager(db, payload.manager_id)
    row = Permit(
        company=payload.company,
        access_areas=payload.access_areas.model_dump(mode="json"),
        zones=_zones_from_access(payload.access_areas),
        start_date=payload.start_date,
        purpose=payload.purpose,
        notes=payload.notes,
        status="active",
        manager_id=payload.manager_id,
    )
    _set_validity(row, start=payload.start_date, validity=payload.validity)
    for person in payload.people:
        row.people.append(_new_person(person))
    for vehicle in payload.vehicles:
        row.vehicles.append(_new_vehicle(vehicle))
    db.add(row)
    db.flush()  # assign row.id so we can stamp the reference
    row.permit_no = f"PMT-{row.id:04d}"
    _audit(
        db,
        "permit.created",
        row.id,
        actor,
        {
            "company": row.company,
            "access_areas": row.access_areas,
            "zones": list(row.zones),
        },
    )
    db.commit()
    db.refresh(row)
    regenerate_permit_book(db, row, actor=actor, submit=payload.send_for_approval)
    return get_permit(db, row.id)


def _letter_dicts(row: Permit) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    people: list[dict[str, Any]] = [
        {
            "name": p.name,
            "uae_id": p.uae_id,
            "nationality": p.nationality,
            "role": p.role,
        }
        for p in _active_people(row)
    ]
    vehicles: list[dict[str, Any]] = [
        {
            "plate_no": v.plate_no,
            "plate_emirate": v.plate_emirate,
            "plate_category": v.plate_category,
            "traffic_no": v.traffic_no,
            "make_model": v.make_model,
            "colour": v.colour,
            "reg_expiry": v.reg_expiry,
        }
        for v in _active_vehicles(row)
    ]
    return people, vehicles


def require_active_manager(db: Session, manager_id: int | None) -> None:
    """Refuse a change whose letter would name a manager who no longer signs, before
    anything is saved (shared with item permits)."""
    if manager_id is not None:
        manager_service.require_active(db, manager_id)


def _written_in_word(db: Session, book: Book) -> bool:
    """Whether the letter's text is somebody's Word edit, saved or still open."""
    from app.services import book_service

    return edited_in_word(book) or book_service.has_active_edit_session(db, book.id)


def _word_letter_error() -> ConflictError:
    return ConflictError(
        "PERMIT_LETTER_EDITED_IN_WORD",
        "This letter was edited in Word, so its manager can only be changed there. Open it in "
        "Word, replace the name and title at the end with the new manager's, as written in "
        "Settings → Managers, and save it. Then choose that manager under Send for approval.",
    )


def refuse_word_manager_change(
    db: Session, book: Book | None, *, old: int | None, new: int | None
) -> None:
    """Refuse an edit that picks another manager for a letter written in Word: saving
    it would replace that text (shared with item permits)."""
    if book is not None and new not in (old, book.doc_manager_id) and _written_in_word(db, book):
        raise _word_letter_error()


def _word_letter_names(db: Session, book: Book, manager_id: int) -> bool:
    """Whether the Word letter already closes with this manager, and no longer with the
    one it was made for."""
    from app.core.docx_engine import count_closing_blocks
    from app.services import document_service

    paper = document_service._authored_docx_of(db, book.versions[-1])
    if paper is None:
        return False
    manager = db.get_one(Manager, manager_id)
    names = [name for name in (manager.name_ar, manager.name_en) if name]
    earlier = db.get(Manager, book.doc_manager_id) if book.doc_manager_id is not None else None
    others = [
        name
        for name in ((earlier.name_ar, earlier.name_en) if earlier is not None else ())
        if name and name not in names
    ]
    return (
        count_closing_blocks(paper, names, manager.title) == 1
        and count_closing_blocks(paper, others, None) == 0
    )


def submit_letter_book(
    db: Session,
    book_id: int,
    *,
    actor: str | None,
    audit: Callable[[], None],
    audit_failed: Callable[[dict[str, Any]], None],
    record_access_user: User | None = None,
    manager_id: int | None = None,
    reissue: Callable[[Callable[[int], None]], object] | None = None,
) -> None:
    """Send a permit-style letter into the book approval chain (shared by the
    security- and item-permit services), to ``manager_id`` or else the letter's
    own manager. A letter that names another manager is made again first: ``reissue``
    makes it and calls its argument inside the letter's own transaction, so the new
    letter and its submission are saved together or not at all. A letter written in
    Word is only sent to the manager it names. Raises ``ValidationFailedError`` when
    the submitter can't be resolved or the chain refuses (e.g. the manager has
    no login account); the auto paths catch it, the manual path surfaces it.

    ``audit`` stages the caller's audit row. The submission's own commit saves
    it, so neither is stored without the other. ``audit_failed`` records why a
    send failed, on every path, before the error is re-raised. A refused access
    check is not a send and records nothing."""
    from app.services import book_service

    if record_access_user is not None:
        book_service.require_full_book_access(
            db, record_access_user, book_service.get_book(db, book_id), write=True
        )

    try:
        submitter = db.scalar(select(User).where(User.email == actor)) if actor else None
        if submitter is None:
            raise ValidationFailedError(
                "SUBMITTER_UNRESOLVED", "Could not resolve the submitting user account."
            )
        submitter_id = submitter.id
        approver_id = (
            manager_service.signing_user_id(db, manager_id) if manager_id is not None else None
        )
        book = db.get(Book, book_id)

        def send(_book_id: int) -> None:
            # Sessions run expire_on_commit=False. Refresh the collection defensively so
            # submission always resolves the just-generated current revision.
            if book is not None:
                db.expire(book, ["versions"])
            audit()
            book_service.submit_for_approval(
                db,
                book_id,
                priority="Normal",
                approver_user_id=approver_id,
                reviewer_user_ids=[],
                submitted_by_user_id=submitter_id,
            )

        if book is not None:
            db.expire(book, ["versions"])
        if (
            reissue is None
            or manager_id is None
            or book is None
            or book.doc_manager_id == manager_id
            or book.approval_state == "approved"  # Refused below: a signed letter stands.
        ):
            send(book_id)
        elif _written_in_word(db, book):
            if not _word_letter_names(db, book, manager_id):
                raise _word_letter_error()
            book.doc_manager_id = manager_id
            send(book_id)
        else:
            reissue(send)
    except Exception as exc:
        audit_letter_failure(db, audit_failed, exc)  # also drops the staged audit row
        raise


def audit_letter_failure(
    db: Session, audit: Callable[[dict[str, Any]], None], exc: Exception
) -> None:
    """Drop what a failed letter step half wrote, then record why it failed
    (shared with item permits).

    Only the error's code or type is kept: messages can name people. A failure
    to write the row is logged, so the caller still raises the letter's error."""
    db.rollback()
    try:
        audit({"error": exc.code if isinstance(exc, AppError) else type(exc).__name__})
        db.commit()
    except SQLAlchemyError:
        db.rollback()
        log.exception("could not audit a failed permit letter step")


def audit_letter_without_pdf(
    db: Session, audit: Callable[[dict[str, Any]], None], book_id: int
) -> None:
    """Also record a failure when the letter just generated has no PDF (shared
    with item permits). The conversion fails without raising, so the letter is
    still saved. Call inside the letter's transaction."""
    version = db.get_one(Book, book_id).versions[-1]
    if db.get_one(Document, version.document_id).pdf_path is None:
        audit({"error": "GENERATION_PDF_FAILED"})


def _submit_book(db: Session, permit_id: int, book_id: int, *, actor: str | None) -> None:
    """Send the permit's letter into the book approval chain. Best-effort on the
    auto paths: a failure (e.g. the manager has no login account) leaves the
    book a draft and audits why — the permit mutation itself stands."""
    try:
        submit_letter_book(
            db,
            book_id,
            actor=actor,
            audit=partial(
                _audit, db, "permit.book_submitted", permit_id, actor, {"book_id": book_id}
            ),
            audit_failed=partial(_audit, db, "permit.book_submit_failed", permit_id, actor),
        )
    except ValidationFailedError as exc:
        log.warning("permit %s: book submit failed: %s", permit_id, exc.message)


def regenerate_letter_book(
    db: Session,
    *,
    book_id: int | None,
    manager_id: int | None,
    subject: str,
    body: str,
    recipient: str,
    actor: str | None,
    before_commit: Callable[[int], None],
    record_access_user: User | None = None,
) -> tuple[int | None, str | None]:
    """Generate (or re-version) a 1/5 letter on the Security Permit paper and
    return ``(book_id, prior_approval_state)``. Shared by the security- and
    item-permit services; the caller resubmits when ``prior_approval_state`` is
    pending/approved.

    ``before_commit`` receives the Record's id inside the letter's own
    transaction: the caller links and audits it there, so the letter is never
    saved without them. It is not called when no Record was made.

    A letter already in the approval loop needs the manager's signature again
    after any content change: a pending request is withdrawn and an approved
    (signed) letter is marked revisable BEFORE regenerating, because
    generate_document refuses to revise a pending/approved book. A completed
    Word-authored version is treated as a revision too, so its immutable
    DOCX/PDF stays in history. The letter is generated UNSIGNED — the manager
    signature is applied by the approval chain at sign time.

    ``record_access_user`` enforces the existing letter's level and write
    policy. It is not forwarded into generation: permit capabilities delegate
    the letter's edits without ``books.edit``.
    """
    from app.services import book_service, document_service

    prior_state: str | None = None
    if book_id is not None:
        prior = db.get(Book, book_id)
        if record_access_user is not None:
            book_service.require_full_book_access(
                db, record_access_user, book_service.get_book(db, book_id), write=True
            )
        prior_state = prior.approval_state if prior is not None else None
        if prior is not None and prior_state == "pending":
            # Withdraw the stale request. Freeze its revision metadata before
            # clearing the submitter and preserve only genuine completed work.
            cur = prior.versions[-1] if prior.versions else None
            if cur is not None:
                if cur.approval_context is None:
                    submitted_at = min(
                        (
                            step.created_at
                            for step in cur.approval_steps
                            if step.created_at is not None
                        ),
                        default=None,
                    )
                    if submitted_at is not None:
                        book_service.capture_approval_context(
                            db,
                            prior,
                            cur,
                            submitted_by_user_id=prior.submitted_by_user_id,
                            submitted_at=submitted_at,
                        )
                    else:
                        cur.approval_context = book_service._approval_context(
                            db,
                            prior,
                            cur,
                            submitted_by_user_id=prior.submitted_by_user_id,
                            submitted_at=None,
                        )
                for step in tuple(cur.approval_steps):
                    if step.decided_at is not None and step.state in (
                        "approved",
                        "rejected",
                        "returned",
                        "reviewed",
                        "changes_requested",
                    ):
                        book_service.retain_revision_access(db, cur, step)
                cur.approval_steps.clear()
                cur.status = "none"
            prior.approval_state = "none"
            prior.submitted_by_user_id = None
            db.flush()
        elif prior is not None and prior_state == "approved":
            # A signed letter is never edited in place — mark it revisable so
            # generate_document appends a fresh version (the signed one stays
            # in history); the fresh version is resubmitted by the caller.
            prior.approval_state = "returned"
            db.flush()

        # A completed Word-authored version has no structured fields. Treat a
        # later structured regeneration as a revision regardless of the
        # approval state it had before normalization, so its immutable DOCX/PDF
        # remains in history and the new version is appended.
        latest = prior.versions[-1] if prior is not None and prior.versions else None
        if (
            prior is not None
            and latest is not None
            and latest.document_id is not None
            and latest.fields == {}
        ):
            prior.approval_state = "returned"
            db.flush()

    # The issuing operator's G-number goes in the footer ({{ submitter_g }}),
    # resolved from the audit actor's User row (employee_id = G-number).
    submitter = db.scalar(select(User).where(User.email == actor)) if actor else None
    result = document_service.generate_document(
        db,
        employee_id=None,
        # The permit's own paper — a General Book clone on a separate .docx, so
        # the permit form can be edited without touching every other 1/x letter.
        # It renders through the identical pipeline (see
        # document_service.CLASSIFIED_BOOK_FORMS) and files under the General
        # Book rail (form_kind.SERVICE_ALIASES).
        template_id="Security Permit",
        fields={"subject": subject, "body": body, "recipient_name": recipient},
        classification_code="5/1",
        commit=True,
        manager_id=manager_id,
        revise_of_book_id=book_id,  # None on first gen → fresh 1/5 ref
        current_user=submitter,
        before_commit=before_commit,
    )
    if book_id is not None:
        current_book = db.get(Book, book_id)
        if current_book is not None:
            db.expire(current_book, ["versions"])
    return (book_id if book_id is not None else result.book_id), prior_state


def _make_letter(
    db: Session,
    permit: Permit,
    *,
    actor: str | None,
    also: Callable[[int], None] | None = None,
) -> str | None:
    """Make the permit's letter from its current roster and manager, and return the
    approval state it had. ``also`` runs in the letter's own transaction, once the
    letter is linked and audited."""
    from app.core.permit_letter import PERMIT_RECIPIENT, build_permit_letter_html

    permit_id = permit.id

    def save_with_letter(book_id: int) -> None:
        if permit.book_id is None:
            permit.book_id = book_id
        _audit(db, "permit.book_generated", permit_id, actor, {"book_id": permit.book_id})
        failed = partial(_audit, db, "permit.book_generate_failed", permit_id, actor)
        audit_letter_without_pdf(db, failed, book_id)
        if also is not None:
            also(book_id)

    people, vehicles = _letter_dicts(permit)
    body = build_permit_letter_html(
        company=permit.company,
        access_areas=permit.access_areas,
        zones=list(permit.zones),
        start_date=permit.start_date,
        validity_value=permit.validity_value,
        validity_unit=permit.validity_unit,
        people=people,
        vehicles=vehicles,
        purpose=permit.purpose,
        renewal=_renewal_reference(db, permit),
    )
    # Clean الموضوع line; the company renders as a header line under it (see
    # build_permit_letter_html). The book stays identifiable by its 1/5 ref
    # and its body text (company) is in the search index.
    _, prior_state = regenerate_letter_book(
        db,
        book_id=permit.book_id,
        manager_id=permit.manager_id,
        subject=(
            "تجديد التصاريح الأمنية" if permit.renewed_from_id is not None else "التصاريح الأمنية"
        ),
        body=body,
        recipient=PERMIT_RECIPIENT,
        actor=actor,
        before_commit=save_with_letter,
    )
    return prior_state


def regenerate_permit_book(
    db: Session, permit: Permit, *, actor: str | None = None, submit: bool = False
) -> None:
    """Generate (or re-version) the permit's 1/5 General Book from its current
    roster. Reuses document_service.generate_document — ref allocation, Arabic
    letterhead, PDF. Resilient: a PDF failure still commits
    the Book (pdf_path NULL), same as the rest of the app.

    A regeneration withdraws + auto-resubmits when the book was already
    pending/approved; rejected/returned/never-sent land as a fresh draft for
    the operator to resend manually (see ``regenerate_letter_book``).

    ponytail: re-renders docx->PDF on each roster change (Word COM). Fine for
    infrequent admin edits; switch to regenerate-on-print if throughput matters.
    """
    permit_id = permit.id
    try:
        prior_state = _make_letter(db, permit, actor=actor)
    except Exception as exc:
        failed = partial(_audit, db, "permit.book_generate_failed", permit_id, actor)
        audit_letter_failure(db, failed, exc)
        raise
    if permit.book_id is None:
        # No Record category is configured, so the document was saved without one.
        _audit(db, "permit.book_generate_failed", permit_id, actor, {"error": "NO_BOOK"})
        db.commit()
        return
    if submit or prior_state in ("pending", "approved"):
        _submit_book(db, permit_id, permit.book_id, actor=actor)


def _renewal_reference(db: Session, permit: Permit) -> PermitRenewalReference | None:
    """What a renewal letter says about the permit it renews; ``None`` for a first permit."""
    old = db.get(Permit, permit.renewed_from_id) if permit.renewed_from_id is not None else None
    if old is None:
        return None
    book = db.get(Book, old.book_id) if old.book_id is not None else None
    # The date on the letter in force: its latest version, which is stored in local time.
    dated = (book.versions[-1] if book.versions else book) if book is not None else None
    return PermitRenewalReference(
        letter_ref=book.ref_number if book is not None else None,
        letter_date=dated.created_at.date() if dated is not None else None,
        ended_on=old.end_date,
        reason=permit.renewal_reason,
        same_people=_roster(old) == _roster(permit),
    )


def _roster(permit: Permit) -> set[str]:
    """Who is on the permit, by ID number, or by name where there is none."""
    return {
        "".join(c for c in p.uae_id or "" if c.isdigit()) or p.name.strip()
        for p in _active_people(permit)
    }


def submit_permit_book(
    db: Session, permit_id: int, *, manager_id: int | None = None, actor: str | None = None
) -> Permit:
    """Manual "Send for approval", to the chosen manager. Unlike the auto paths
    this does NOT swallow chain errors — the operator sees exactly why it can't be
    sent (e.g. the manager needs a login account in Settings → Managers)."""
    row = get_permit(db, permit_id)
    if row.status == "revoked":
        raise ValidationFailedError(
            "PERMIT_REVOKED", "A revoked permit cannot be sent for approval.", id=permit_id
        )
    if row.book_id is None:
        raise ValidationFailedError(
            "PERMIT_NO_BOOK", "This permit has no generated letter to submit.", id=permit_id
        )
    if manager_id is not None:
        row.manager_id = manager_id  # saved with the submission; a refusal rolls it back
    submit_letter_book(
        db,
        row.book_id,
        manager_id=manager_id,
        reissue=lambda send: _make_letter(db, row, actor=actor, also=send),
        actor=actor,
        audit=partial(
            _audit, db, "permit.book_submitted", permit_id, actor, {"book_id": row.book_id}
        ),
        audit_failed=partial(_audit, db, "permit.book_submit_failed", permit_id, actor),
    )
    return get_permit(db, permit_id)


class PermitLetterNotMadeError(AppError):
    """The edit is saved, but its new letter could not be made."""


def _roster_changed(**details: Any) -> ConflictError:
    return ConflictError(
        "PERMIT_ROSTER_CHANGED",
        "The permit was changed or saved meanwhile. Reopen it to see how it is now.",
        **details,
    )


def _refuse_moved(row: Permit, seen_at: datetime | None) -> None:
    """``seen_at`` is when the permit had last changed as the person saw it, or ``None`` for
    a caller that does not say."""
    if seen_at is None:
        return
    seen = seen_at.astimezone(UTC).replace(tzinfo=None) if seen_at.tzinfo else seen_at
    if seen != (row.updated_at or row.created_at):
        raise _roster_changed(id=row.id)


def update_permit(
    db: Session, permit_id: int, payload: PermitUpdate, *, actor: str | None = None
) -> Permit:
    row = get_permit(db, permit_id)
    if "seen_at" in payload.model_fields_set:
        # An empty ``updated_at`` was seen: the permit was as it was made.
        _refuse_moved(row, payload.seen_at or row.created_at)
    if row.status == "revoked":
        raise ValidationFailedError(
            "PERMIT_REVOKED", "A revoked permit cannot be edited.", id=permit_id
        )
    data = payload.model_dump(
        exclude_unset=True,
        exclude={"people", "vehicles", "remove_people", "remove_vehicles", "seen_at"},
    )
    manager_id = data.pop("manager_id", row.manager_id)
    require_active_manager(db, manager_id)
    letter = db.get(Book, row.book_id) if row.book_id is not None else None
    refuse_word_manager_change(db, letter, old=row.manager_id, new=manager_id)
    fields = sorted(payload.model_fields_set - {"seen_at"})
    # First, so an entry that is no longer there stops the whole edit.
    _save_roster(row, payload)
    access = data.pop("access_areas", None)
    validity = data.pop("validity", None)
    start_supplied = "start_date" in data
    new_start = data.pop("start_date", row.start_date)
    validity_changed = validity is not None and (
        validity["value"] != row.validity_value or validity["unit"] != row.validity_unit
    )
    if (start_supplied and new_start != row.start_date) or validity_changed:
        candidate = validity or {
            "value": row.validity_value,
            "unit": row.validity_unit,
        }
        try:
            new_validity = PermitValidityPeriod.model_validate(candidate)
        except (ValidationError, ValueError) as exc:
            raise ValidationFailedError(
                "PERMIT_INVALID_VALIDITY",
                "Invalid permit validity period.",
                id=permit_id,
            ) from exc
        _set_validity(row, start=new_start, validity=new_validity)
    for field, value in data.items():
        setattr(row, field, value)
    if access is not None:
        row.access_areas = access
        row.zones = _zones_from_access(PermitAccessAreas.model_validate(access))
    if letter is None:
        row.manager_id = manager_id
    row.updated_at = _utcnow()
    _audit(db, "permit.updated", permit_id, actor, {"fields": fields})
    db.commit()
    try:
        row = get_permit(db, permit_id)
        row.manager_id = manager_id  # saved with the letter that names them, or not at all
        regenerate_permit_book(db, row, actor=actor)
    except Exception as exc:
        db.rollback()
        code, message = (
            (exc.code, exc.message)
            if isinstance(exc, AppError)
            else ("PERMIT_LETTER_FAILED", "The letter could not be made.")
        )
        raise PermitLetterNotMadeError(code, message, http_status=500) from exc
    return get_permit(db, permit_id)


def suggestions(db: Session, *, limit: int = 100) -> PermitSuggestions:
    def used(column: Any) -> list[str]:
        model = column.class_
        value = func.trim(column)
        stmt = (
            select(value)
            .join(Permit, Permit.id == model.permit_id)
            .where(model.removed_at.is_(None), Permit.deleted_at.is_(None), value != "")
            .group_by(value)
            .order_by(func.count().desc(), value)
            .limit(limit)
        )
        return list(db.scalars(stmt))

    return PermitSuggestions(
        nationality=used(PermitPerson.nationality),
        role=used(PermitPerson.role),
        make_model=used(PermitVehicle.make_model),
        colour=used(PermitVehicle.colour),
        plate_category=used(PermitVehicle.plate_category),
    )


def _save_roster(row: Permit, payload: PermitUpdate) -> None:
    """Add, change and remove people and vehicles as one edit names them."""
    now = _utcnow()
    before = _numbers(row)
    # First, so a new entry may take the number of one that leaves.
    for person in _active_people(row):
        if person.id in payload.remove_people:
            person.removed_at = now
    for car in _active_vehicles(row):
        if car.id in payload.remove_vehicles:
            car.removed_at = now
    for entry in payload.people:
        # As for a vehicle, what an edit of someone does not name stays.
        values = entry.model_dump(exclude={"id"}, exclude_unset=True)
        if entry.id is not None:
            _assign(_active_entry(row, "person", entry.id), values)
        else:
            row.people.append(PermitPerson(**values))
    for vehicle in payload.vehicles:
        values = vehicle.model_dump(exclude={"id"}, exclude_unset=True)
        values = {k: (v.strip() or None) if isinstance(v, str) else v for k, v in values.items()}
        if vehicle.id is not None:
            _assign(_active_entry(row, "vehicle", vehicle.id), values)
        else:
            row.vehicles.append(PermitVehicle(**values))
    _refuse_repeated_numbers(row, before)
    if payload.remove_people and not _active_people(row):
        raise ValidationFailedError(
            "PERMIT_NO_PEOPLE", "A permit must authorize at least one person."
        )


def _number(entry: PermitPerson | PermitVehicle) -> tuple[str, ...] | None:
    """The ID, or the plate with its emirate and category. ``None`` without a number."""
    names = (
        ("uae_id",)
        if isinstance(entry, PermitPerson)
        else ("plate_no", "plate_emirate", "plate_category")
    )
    values = [normalize_arabic_digits(getattr(entry, name) or "") for name in names]
    if isinstance(entry, PermitVehicle):
        values[1] = normalize_emirate(values[1]) or values[1]
    parts = tuple(re.sub(r"[\W_]", "", value).upper() for value in values)
    return parts if parts[0] else None


def _numbers(row: Permit) -> dict[int, tuple[str, ...]]:
    """The numbers now on the permit, by the entry that has them."""
    entries: list[PermitPerson | PermitVehicle] = [*_active_people(row), *_active_vehicles(row)]
    return {id(entry): number for entry in entries if (number := _number(entry))}


def _refuse_repeated_numbers(row: Permit, before: dict[int, tuple[str, ...]]) -> None:
    """No change may put an ID or plate on the permit twice, also when one of two plates
    lacks its emirate or category. A number that an older permit has twice already does not
    stop another edit."""

    def same(one: tuple[str, ...], other: tuple[str, ...]) -> bool:
        if len(one) != len(other) or one[0] != other[0]:
            return False
        return all(a == b or not a or not b for a, b in zip(one[1:], other[1:], strict=True))

    def repeated(one: int, other: int) -> bool:
        if one not in before or other not in before:
            return same(now[one], now[other])
        was, became = (before[one], before[other]), (now[one], now[other])
        # Two that could be one plate already may be told apart one after the other.
        return (same(*became) and not same(*was)) or (became[0] == became[1] and was[0] != was[1])

    now = _numbers(row)
    if any(repeated(one, other) for one, other in combinations(now, 2)):
        raise ValidationFailedError(
            "PERMIT_NUMBER_TAKEN", "This ID or plate number is already on the permit."
        )


def _assign(entry: PermitPerson | PermitVehicle, values: dict[str, Any]) -> None:
    for field, value in values.items():
        setattr(entry, field, value)


def _active_entry(
    row: Permit, kind: Literal["person", "vehicle"], entry_id: int
) -> PermitPerson | PermitVehicle:
    entries = _active_people(row) if kind == "person" else _active_vehicles(row)
    entry = next((e for e in entries if e.id == entry_id), None)
    if entry is None:
        raise _roster_changed(kind=kind, entry_id=entry_id)
    return entry


def renew_permit(
    db: Session,
    permit_id: int,
    *,
    validity: PermitValidityPeriod,
    reason: str | None = None,
    manager_id: int | None = None,
    actor: str | None = None,
) -> Permit:
    """Issue the renewal as a new permit with its own 1/5 letter, and return it.

    The renewed permit keeps its dates and its signed letter, so it stays valid until
    its last day; the new letter cites it. People, vehicles and their scans carry over."""
    old = get_permit(db, permit_id)
    if old.status == "revoked":
        raise ValidationFailedError(
            "PERMIT_REVOKED", "A revoked permit cannot be renewed.", id=permit_id
        )
    # A renewal whose letter failed is finished here, from the permit as it stands now.
    unfinished = _renewals(db, [permit_id]).get(permit_id)
    if unfinished is not None and unfinished.book_id is not None:
        raise ValidationFailedError(
            "PERMIT_ALREADY_RENEWED",
            f"This permit was already renewed as {unfinished.permit_no}.",
            id=permit_id,
            renewed_by=unfinished.permit_no,
        )
    if not _active_people(old):
        raise ValidationFailedError(
            "PERMIT_NO_PEOPLE", "A permit must authorize at least one person."
        )
    if manager_id is None:
        manager_id = old.manager_id
    require_active_manager(db, manager_id)
    row = unfinished or Permit(status="active", renewed_from_id=old.id)
    row.company = old.company
    row.access_areas = old.access_areas
    row.zones = list(old.zones)
    row.purpose = old.purpose
    row.notes = old.notes
    row.manager_id = manager_id
    row.renewal_reason = (reason or "").strip() or None
    _set_validity(row, start=max(_today(), old.end_date + timedelta(days=1)), validity=validity)
    _copy_roster(db, old, row)
    _audit(
        db,
        "permit.renewed",
        row.id,
        actor,
        {
            "renewed_from": old.permit_no,
            "start_date": row.start_date.isoformat(),
            "end_date": row.end_date.isoformat(),
            "reason": row.renewal_reason,
        },
    )
    db.commit()
    db.refresh(row)
    regenerate_permit_book(db, row, actor=actor, submit=True)
    return get_permit(db, row.id)


_PERSON_FIELDS = ("name", "uae_id", "nationality", "role")
_VEHICLE_FIELDS = (
    "plate_no",
    "plate_emirate",
    "make_model",
    "driver_name",
    "colour",
    "vehicle_type",
    "plate_category",
    "traffic_no",
    "reg_expiry",
)


def _copy_roster(db: Session, old: Permit, row: Permit) -> None:
    """Give ``row`` the people, vehicles and scans that ``old`` authorizes now. Entries it
    already holds stay with their scans; the rest go."""
    people, vehicles = _active_people(old), _active_vehicles(old)
    row.people = _matching(PermitPerson, _PERSON_FIELDS, people, _active_people(row))
    row.vehicles = _matching(PermitVehicle, _VEHICLE_FIELDS, vehicles, _active_vehicles(row))
    db.add(row)
    db.flush()
    row.permit_no = f"PMT-{row.id:04d}"
    for source, person in zip(people, row.people, strict=True):
        person.id_doc_path = person.id_doc_path or _copy_scan(
            source.id_doc_path, row.id, f"person_{person.id}"
        )
    for vehicle_source, vehicle in zip(vehicles, row.vehicles, strict=True):
        vehicle.license_doc_path = vehicle.license_doc_path or _copy_scan(
            vehicle_source.license_doc_path, row.id, f"vehicle_{vehicle.id}"
        )


def _matching[T: (PermitPerson, PermitVehicle)](
    model: type[T], fields: Sequence[str], sources: Sequence[T], held: Sequence[T]
) -> list[T]:
    """One entry per source, taken from ``held`` where the details are the same."""
    left = list(held)
    entries: list[T] = []
    for source in sources:
        values = {field: getattr(source, field) for field in fields}
        same = next((e for e in left if all(getattr(e, f) == v for f, v in values.items())), None)
        if same is not None:
            left.remove(same)
        entries.append(same if same is not None else model(**values))
    return entries


def _copy_scan(rel_path: str | None, permit_id: int, subdir: str) -> str | None:
    """Copy a scan to its own file, so removing it from one permit leaves the other's.
    A scan whose file is gone counts as missing on the new permit."""
    if not rel_path:
        return None
    path = get_settings().data_dir / rel_path
    if not path.is_file():
        return None
    return _store_entity_file(permit_id, subdir, path.name, path.read_bytes())


def revoke_permit(
    db: Session,
    permit_id: int,
    *,
    reason: str | None = None,
    include_renewal: bool = False,
    actor: str | None = None,
) -> Permit:
    """End a permit now. ``include_renewal`` ends the permit that renews it too; one whose
    letter was never made always ends with it, because the app does not show it as the renewal."""
    row = get_permit(db, permit_id)
    if row.status == "revoked":
        raise ValidationFailedError(
            "PERMIT_REVOKED", "This permit is already revoked.", id=permit_id
        )
    ending = [row]
    while (renewal := _renewals(db, [ending[-1].id]).get(ending[-1].id)) is not None:
        if not include_renewal and renewal.book_id is not None:
            break
        ending.append(renewal)
    now = _utcnow()
    for permit in ending:
        permit.status = "revoked"
        permit.revoked_at = now
        permit.revoke_reason = reason
        permit.updated_at = now
        _audit(db, "permit.revoked", permit.id, actor, {"reason": reason})
    db.commit()
    return get_permit(db, permit_id)


def soft_delete_permit(db: Session, permit_id: int, *, actor: str | None = None) -> None:
    row = get_permit(db, permit_id)
    now = _utcnow()
    row.deleted_at = now
    row.updated_at = now
    _audit(db, "permit.deleted", permit_id, actor, {})
    db.commit()


# ─── people ────────────────────────────────────────────────────────────────────


def _new_person(payload: PermitPersonCreate) -> PermitPerson:
    return PermitPerson(
        name=payload.name,
        uae_id=payload.uae_id,
        nationality=payload.nationality,
        role=payload.role,
    )


def add_person(
    db: Session, permit_id: int, payload: PermitPersonCreate, *, actor: str | None = None
) -> Permit:
    return add_people(db, permit_id, [payload], actor=actor)


def add_people(
    db: Session,
    permit_id: int,
    payloads: Sequence[PermitPersonCreate],
    *,
    actor: str | None = None,
) -> Permit:
    """Add several people with one new letter version, so approval restarts once."""
    row = get_permit(db, permit_id)
    if row.status == "revoked":
        raise ValidationFailedError(
            "PERMIT_REVOKED", "Cannot add people to a revoked permit.", id=permit_id
        )
    require_active_manager(db, row.manager_id)
    row.people.extend(_new_person(payload) for payload in payloads)
    row.updated_at = _utcnow()
    for payload in payloads:
        _audit(db, "permit.person_added", permit_id, actor, {"name": payload.name})
    db.commit()
    regenerate_permit_book(db, get_permit(db, permit_id), actor=actor)
    return get_permit(db, permit_id)


def remove_person(
    db: Session, permit_id: int, person_id: int, *, actor: str | None = None
) -> Permit:
    row = get_permit(db, permit_id)
    person = next((p for p in row.people if p.id == person_id), None)
    if person is None:
        raise NotFoundError(
            "PERMIT_PERSON_NOT_FOUND",
            f"Person {person_id} is not on permit {permit_id}",
            permit_id=permit_id,
            person_id=person_id,
        )
    if person.removed_at is not None:
        raise ValidationFailedError(
            "PERMIT_PERSON_REMOVED",
            "This person has already been removed from the permit.",
            person_id=person_id,
        )
    require_active_manager(db, row.manager_id)
    person.removed_at = _utcnow()
    row.updated_at = _utcnow()
    _audit(db, "permit.person_removed", permit_id, actor, {"person_id": person_id})
    db.commit()
    regenerate_permit_book(db, get_permit(db, permit_id), actor=actor)
    return get_permit(db, permit_id)


# ─── vehicles ──────────────────────────────────────────────────────────────────


def _new_vehicle(payload: PermitVehicleCreate) -> PermitVehicle:
    return PermitVehicle(
        plate_no=payload.plate_no,
        plate_emirate=payload.plate_emirate,
        make_model=payload.make_model,
        driver_name=payload.driver_name,
        colour=payload.colour,
        vehicle_type=payload.vehicle_type,
        plate_category=payload.plate_category,
        traffic_no=payload.traffic_no,
        reg_expiry=payload.reg_expiry,
    )


def add_vehicle(
    db: Session, permit_id: int, payload: PermitVehicleCreate, *, actor: str | None = None
) -> Permit:
    row = get_permit(db, permit_id)
    if row.status == "revoked":
        raise ValidationFailedError(
            "PERMIT_REVOKED", "Cannot add vehicles to a revoked permit.", id=permit_id
        )
    require_active_manager(db, row.manager_id)
    row.vehicles.append(_new_vehicle(payload))
    row.updated_at = _utcnow()
    _audit(db, "permit.vehicle_added", permit_id, actor, {"plate_no": payload.plate_no})
    db.commit()
    regenerate_permit_book(db, get_permit(db, permit_id), actor=actor)
    return get_permit(db, permit_id)


def update_vehicle(
    db: Session,
    permit_id: int,
    vehicle_id: int,
    payload: PermitVehicleUpdate,
    *,
    actor: str | None = None,
) -> Permit:
    row = get_permit(db, permit_id)
    if row.status == "revoked":
        raise ValidationFailedError(
            "PERMIT_REVOKED", "Cannot edit vehicles on a revoked permit.", id=permit_id
        )
    vehicle = next((v for v in row.vehicles if v.id == vehicle_id), None)
    if vehicle is None:
        raise NotFoundError(
            "PERMIT_VEHICLE_NOT_FOUND",
            f"Vehicle {vehicle_id} is not on permit {permit_id}",
            permit_id=permit_id,
            vehicle_id=vehicle_id,
        )
    if vehicle.removed_at is not None:
        raise ValidationFailedError(
            "PERMIT_VEHICLE_REMOVED",
            "This vehicle has already been removed from the permit.",
            vehicle_id=vehicle_id,
        )
    require_active_manager(db, row.manager_id)
    before = _numbers(row)
    for field, value in payload.model_dump(exclude_unset=True).items():
        setattr(vehicle, field, value)
    _refuse_repeated_numbers(row, before)
    row.updated_at = _utcnow()
    _audit(db, "permit.vehicle_updated", permit_id, actor, {"vehicle_id": vehicle_id})
    db.commit()
    regenerate_permit_book(db, get_permit(db, permit_id), actor=actor)
    return get_permit(db, permit_id)


def remove_vehicle(
    db: Session, permit_id: int, vehicle_id: int, *, actor: str | None = None
) -> Permit:
    row = get_permit(db, permit_id)
    vehicle = next((v for v in row.vehicles if v.id == vehicle_id), None)
    if vehicle is None:
        raise NotFoundError(
            "PERMIT_VEHICLE_NOT_FOUND",
            f"Vehicle {vehicle_id} is not on permit {permit_id}",
            permit_id=permit_id,
            vehicle_id=vehicle_id,
        )
    if vehicle.removed_at is not None:
        raise ValidationFailedError(
            "PERMIT_VEHICLE_REMOVED",
            "This vehicle has already been removed from the permit.",
            vehicle_id=vehicle_id,
        )
    require_active_manager(db, row.manager_id)
    vehicle.removed_at = _utcnow()
    row.updated_at = _utcnow()
    _audit(db, "permit.vehicle_removed", permit_id, actor, {"vehicle_id": vehicle_id})
    db.commit()
    regenerate_permit_book(db, get_permit(db, permit_id), actor=actor)
    return get_permit(db, permit_id)


# ─── visits (gate / UAE-ID hook) ───────────────────────────────────────────────


def list_visits(db: Session, permit_id: int, *, limit: int = 100) -> list[PermitVisit]:
    get_permit(db, permit_id, include_deleted=True)  # existence check
    stmt = (
        select(PermitVisit)
        .where(PermitVisit.permit_id == permit_id)
        .order_by(PermitVisit.occurred_at.desc(), PermitVisit.id.desc())
        .limit(limit)
    )
    return list(db.execute(stmt).scalars().all())


def record_visit(
    db: Session, permit_id: int, payload: PermitVisitCreate, *, actor: str | None = None
) -> PermitVisit:
    row = get_permit(db, permit_id)
    if row.status == "revoked":
        raise ValidationFailedError("PERMIT_REVOKED", "This permit was revoked.", id=permit_id)

    occurred_at = payload.occurred_at or _utcnow()
    if occurred_at.tzinfo is not None:
        occurred_at = occurred_at.astimezone(UTC).replace(tzinfo=None)
    visit_date = occurred_at.replace(tzinfo=UTC).astimezone(ORGANIZATION_TIMEZONE).date()
    # A supplied timestamp cannot make a currently unusable permit valid.
    today = _today()
    if max(today, visit_date) > row.end_date:
        raise ValidationFailedError("PERMIT_EXPIRED", "This permit has expired.", id=permit_id)
    if min(today, visit_date) < row.start_date:
        raise ValidationFailedError(
            "PERMIT_NOT_YET_ACTIVE", "This permit is not yet valid.", id=permit_id
        )
    visit = PermitVisit(
        permit_id=permit_id,
        person_id=payload.person_id,
        direction=payload.direction,
        occurred_at=occurred_at,
        uae_id=payload.uae_id,
        gate=payload.gate,
        source=payload.source,
    )
    db.add(visit)
    _audit(
        db,
        "permit.visit_recorded",
        permit_id,
        actor,
        {"direction": visit.direction, "source": visit.source},
    )
    db.commit()
    db.refresh(visit)
    return visit


# ─── summary + export ──────────────────────────────────────────────────────────


def summary(db: Session, *, zone: str | None = None, user: User | None = None) -> dict[str, int]:
    today = _today()
    cutoff = today + timedelta(days=EXPIRING_WITHIN_DAYS)
    status = case(
        (Permit.status == "revoked", "revoked"),
        (Permit.start_date > today, "upcoming"),
        (Permit.end_date < today, "expired"),
        (Permit.end_date <= cutoff, "expiring"),
        else_="active",
    )
    scope: list[ColumnElement[bool]] = [Permit.deleted_at.is_(None)]
    if zone:
        scope.append(_in_zone(zone))
    counts = dict.fromkeys(
        ("active", "upcoming", "expiring", "expired", "revoked", "attention", "pending"), 0
    )
    needs_action = Permit.id.in_(_letter_scope(db, "attention", user=user, today=today))
    awaiting = Permit.id.in_(_letter_scope(db, "pending", user=user, today=today))
    by_status = (
        select(
            status, func.count(), func.count().filter(needs_action), func.count().filter(awaiting)
        )
        .where(*scope)
        .group_by(status)
    )
    for row in db.execute(by_status):
        counts[row[0]] = row[1]
        counts["attention"] += row[2]
        counts["pending"] += row[3]

    # Count people separately so a permit with multiple people still counts once.
    people = (
        select(
            func.count().label("people_active"),
            func.count().filter(_in_zone("green")).label("people_green"),
            func.count().filter(_in_zone("red")).label("people_red"),
            func.count().filter(_in_zone("work_residence")).label("people_work_residence"),
        )
        .select_from(Permit)
        .join(PermitPerson, PermitPerson.permit_id == Permit.id)
        .where(
            *scope,
            PermitPerson.removed_at.is_(None),
            Permit.status == "active",
            Permit.start_date <= today,
            Permit.end_date >= today,
        )
    )
    counts.update(db.execute(people).one()._asdict())
    return counts


# ─── permit paper (issued-scan attachment) ─────────────────────────────────────

MAX_DOCUMENT_BYTES = 25 * 1024 * 1024  # 25 MiB — parity with leave certificates.

# Path separators / control chars PLUS unicode bidi-control / zero-width / BOM
# codepoints that pass ``isalnum`` but enable filename display-name spoofing.
# Escapes (not inline literals) so the class stays legible. Mirrors leave_service.
_UNSAFE_CHARS = re.compile('[\\\\/:*?"<>|\x00-\x1f​-‏‪-‮⁦-⁩﻿]')


def _check_size(data: bytes) -> None:
    if len(data) == 0:
        raise ValidationFailedError("PERMIT_DOC_EMPTY", "Uploaded file is empty.")
    if len(data) > MAX_DOCUMENT_BYTES:
        raise ValidationFailedError(
            "PERMIT_DOC_TOO_LARGE",
            f"File exceeds {MAX_DOCUMENT_BYTES // (1024 * 1024)} MiB.",
            size=len(data),
        )


def _safe_filename(filename: str) -> str:
    name = filename.replace("\\", "/").rsplit("/", 1)[-1]
    name = _UNSAFE_CHARS.sub("_", name).strip().strip(".")
    return name or "permit"


def attach_document(
    db: Session,
    permit_id: int,
    filename: str,
    data: bytes,
    *,
    seen_at: datetime | None = None,
    actor: str | None = None,
) -> Permit:
    """Attach (or replace) the scanned paper permit. Stored under the data dir."""
    row = get_permit(db, permit_id)
    _refuse_moved(row, seen_at)
    _check_size(data)
    data_dir = get_settings().data_dir
    dest_dir = data_dir / "permit_documents" / str(permit_id)
    dest_dir.mkdir(parents=True, exist_ok=True)
    dest = dest_dir / _safe_filename(filename)
    dest.write_bytes(data)
    row.document_path = dest.relative_to(data_dir).as_posix()
    row.updated_at = _utcnow()
    _audit(db, "permit.document_attached", permit_id, actor, {"filename": dest.name})
    db.commit()
    db.refresh(row)
    return get_permit(db, permit_id)


def get_document_file(db: Session, permit_id: int) -> Path:
    row = get_permit(db, permit_id, include_deleted=True)
    if not row.document_path:
        raise NotFoundError(
            "PERMIT_DOC_NOT_FOUND",
            f"Permit {permit_id} has no attached document.",
            id=permit_id,
        )
    path = get_settings().data_dir / row.document_path
    if not path.exists():
        raise NotFoundError(
            "PERMIT_DOC_MISSING",
            "The attached document file is missing on disk.",
            id=permit_id,
        )
    return path


def remove_document(db: Session, permit_id: int, *, actor: str | None = None) -> Permit:
    row = get_permit(db, permit_id)
    if row.document_path:
        row.document_path = None
        row.updated_at = _utcnow()
        _audit(db, "permit.document_removed", permit_id, actor, {})
        db.commit()
    return get_permit(db, permit_id)


def _store_entity_file(permit_id: int, subdir: str, filename: str, data: bytes) -> str:
    """Validate + persist an attachment under the permit's document tree.
    Returns the data-dir-relative path to store on the owning row."""
    _check_size(data)
    data_dir = get_settings().data_dir
    dest_dir = data_dir / "permit_documents" / str(permit_id) / subdir
    dest_dir.mkdir(parents=True, exist_ok=True)
    dest = dest_dir / _safe_filename(filename)
    dest.write_bytes(data)
    return dest.relative_to(data_dir).as_posix()


def _resolve_file(rel_path: str | None, *, missing_code: str, permit_id: int) -> Path:
    if not rel_path:
        raise NotFoundError(missing_code, "No document attached.", id=permit_id)
    path = get_settings().data_dir / rel_path
    if not path.exists():
        raise NotFoundError(
            "PERMIT_DOC_MISSING",
            "The attached document file is missing on disk.",
            id=permit_id,
        )
    return path


def _find_person(row: Permit, person_id: int) -> PermitPerson:
    person = next((p for p in row.people if p.id == person_id), None)
    if person is None or person.removed_at is not None:
        raise NotFoundError(
            "PERMIT_PERSON_NOT_FOUND",
            f"Person {person_id} is not on permit {row.id}",
            permit_id=row.id,
            person_id=person_id,
        )
    return person


def _find_vehicle(row: Permit, vehicle_id: int) -> PermitVehicle:
    vehicle = next((v for v in row.vehicles if v.id == vehicle_id), None)
    if vehicle is None or vehicle.removed_at is not None:
        raise NotFoundError(
            "PERMIT_VEHICLE_NOT_FOUND",
            f"Vehicle {vehicle_id} is not on permit {row.id}",
            permit_id=row.id,
            vehicle_id=vehicle_id,
        )
    return vehicle


def _ocr_text(data: bytes) -> str | None:
    """Best-effort OCR of an uploaded scan to text. Reuses the shared OCR
    pipeline; returns None if OCR is unavailable or fails (never raises), so an
    upload always succeeds even without the OCR engine installed."""
    try:
        from app.core.extraction.ocr import (  # local import: OCR libs are optional
            OCR_GATE,
            ocr_bytes_to_text,
        )

        with OCR_GATE:
            return ocr_bytes_to_text(data)
    except Exception:
        return None


def _extract_uae_id(data: bytes) -> str | None:
    text = _ocr_text(data)
    if not text:
        return None
    try:
        from app.core.extraction.emirates_id import extract_emirates_id

        for field in extract_emirates_id(text).fields:
            if field.key == "uae_id_no":
                return field.value
    except Exception:
        return None
    return None


def attach_person_document(
    db: Session,
    permit_id: int,
    person_id: int,
    filename: str,
    data: bytes,
    *,
    fill: bool = True,
    seen_at: datetime | None = None,
    actor: str | None = None,
) -> Permit:
    """Attach (or replace) a scan of the person's UAE ID card. Opportunistically
    OCR-fills the UAE ID number when it is not already set, unless ``fill`` is off."""
    person = _find_person(get_permit(db, permit_id), person_id)
    _check_size(data)  # before the slow read
    extracted = _extract_uae_id(data) if fill and not person.uae_id else None
    with record_lock("permit", permit_id):
        db.rollback()  # reading the scan took seconds: load the permit as it is now
        row = get_permit(db, permit_id)
        _refuse_moved(row, seen_at)
        person = _find_person(row, person_id)
        person.id_doc_path = _store_entity_file(permit_id, f"person_{person_id}", filename, data)
        if person.uae_id:
            extracted = None
        elif extracted:
            person.uae_id = extracted
        row.updated_at = _utcnow()
        _audit(
            db,
            "permit.person_id_attached",
            permit_id,
            actor,
            {"person_id": person_id, "ocr_uae_id": bool(extracted)},
        )
        db.commit()
    return get_permit(db, permit_id)


def get_person_document_file(db: Session, permit_id: int, person_id: int) -> Path:
    row = get_permit(db, permit_id, include_deleted=True)
    person = next((p for p in row.people if p.id == person_id), None)
    if person is None:
        raise NotFoundError(
            "PERMIT_PERSON_NOT_FOUND",
            f"Person {person_id} is not on permit {permit_id}",
            permit_id=permit_id,
            person_id=person_id,
        )
    return _resolve_file(
        person.id_doc_path, missing_code="PERMIT_DOC_NOT_FOUND", permit_id=permit_id
    )


def scan_vehicle_licence(data: bytes) -> VehicleLicenceScan:
    """OCR a mulkiya image/PDF and return pre-fill fields, in Arabic."""
    from app.core.extraction.permit_scan import read_vehicle

    return VehicleLicenceScan.model_validate(read_vehicle(_ocr_text(data) or ""))


def scan_emirates_id(data: bytes) -> PersonIdScan:
    """OCR an Emirates ID image/PDF and return pre-fill fields, in Arabic."""
    from app.core.extraction.permit_scan import read_person

    return PersonIdScan.model_validate(read_person(_ocr_text(data) or ""))


def attach_vehicle_document(
    db: Session,
    permit_id: int,
    vehicle_id: int,
    filename: str,
    data: bytes,
    *,
    fill: bool = True,
    seen_at: datetime | None = None,
    actor: str | None = None,
) -> Permit:
    """Attach (or replace) a scan of the vehicle licence (mulkiya).
    Opportunistically OCR-fills the plate number and extended mulkiya fields
    when they are not already set, then regenerates the permit book if anything
    changed, unless its letter was edited in Word. Without ``fill`` the scan is only
    attached: the form has read it already, and what it left blank is meant."""
    _find_vehicle(get_permit(db, permit_id), vehicle_id)
    _check_size(data)  # before the slow read
    filled = scan_vehicle_licence(data) if fill else VehicleLicenceScan()
    with record_lock("permit", permit_id):
        db.rollback()  # reading the scan took seconds: load the permit as it is now
        _refuse_moved(get_permit(db, permit_id), seen_at)
        return _save_vehicle_document(
            db, permit_id, vehicle_id, filename, data, filled=filled, actor=actor
        )


def _save_vehicle_document(
    db: Session,
    permit_id: int,
    vehicle_id: int,
    filename: str,
    data: bytes,
    *,
    filled: VehicleLicenceScan,
    actor: str | None,
) -> Permit:
    row = get_permit(db, permit_id)
    vehicle = _find_vehicle(row, vehicle_id)
    vehicle.license_doc_path = _store_entity_file(
        permit_id, f"vehicle_{vehicle_id}", filename, data
    )
    extracted = None if vehicle.plate_no else filled.plate_no
    if extracted:
        vehicle.plate_no = extracted
    changed = bool(extracted)
    for attr in (
        "plate_emirate",
        "plate_category",
        "traffic_no",
        "make_model",
        "colour",
        "reg_expiry",
    ):
        if getattr(vehicle, attr) in (None, "") and getattr(filled, attr):
            setattr(vehicle, attr, getattr(filled, attr))
            changed = True
    row.updated_at = _utcnow()
    _audit(
        db,
        "permit.vehicle_license_attached",
        permit_id,
        actor,
        {"vehicle_id": vehicle_id, "ocr_plate": bool(extracted)},
    )
    db.commit()
    # A scan is an attachment: it must not replace a letter somebody wrote in Word, or
    # take its approval away. The details it filled stay on the permit.
    if changed and row.book_id and not edited_in_word(db.get(Book, row.book_id)):
        regenerate_permit_book(db, get_permit(db, permit_id), actor=actor)
    return get_permit(db, permit_id)


def get_vehicle_document_file(db: Session, permit_id: int, vehicle_id: int) -> Path:
    row = get_permit(db, permit_id, include_deleted=True)
    vehicle = next((v for v in row.vehicles if v.id == vehicle_id), None)
    if vehicle is None:
        raise NotFoundError(
            "PERMIT_VEHICLE_NOT_FOUND",
            f"Vehicle {vehicle_id} is not on permit {permit_id}",
            permit_id=permit_id,
            vehicle_id=vehicle_id,
        )
    return _resolve_file(
        vehicle.license_doc_path, missing_code="PERMIT_DOC_NOT_FOUND", permit_id=permit_id
    )


# ─── audit ─────────────────────────────────────────────────────────────────────


def _audit(
    db: Session, action: str, permit_id: int, actor: str | None, payload: dict[str, Any]
) -> None:
    """Stage an audit row; the commit that saves the change saves it too."""
    append_audit(
        db,
        action=action,
        entity_type="permit",
        entity_id=permit_id,
        actor=actor,
        payload=payload,
        ensure_ascii=True,  # the form permit history is already stored in
    )
