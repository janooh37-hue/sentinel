"""Keeps a permit's people and vehicles in step with a letter edited in Word.

The letter is what gets approved and shown at the gate, so when the two differ after a
Word edit the permit follows the letter. The letter itself is never re-issued here.
"""

from __future__ import annotations

import logging
import re
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.errors import ValidationFailedError
from app.core.permit_letter import VEHICLES_TITLE
from app.core.permit_letter_reader import LetterRoster, LetterRow, read_permit_letter
from app.core.record_lock import record_lock
from app.db.models import Permit, PermitPerson, PermitVehicle, User
from app.schemas.permit import PermitLetterChanges
from app.services import perm_service, permit_service
from app.services.employee_service import arabic_fold

log = logging.getLogger(__name__)

type Entry = PermitPerson | PermitVehicle
type Value = Callable[[Callable[[str], Any]], str]


@dataclass(slots=True)
class _Match:
    pairs: list[tuple[Entry, LetterRow]] = field(default_factory=list)
    added: list[LetterRow] = field(default_factory=list)
    removed: list[Entry] = field(default_factory=list)
    # Rows that may be any of several entries, or one that is already matched.
    unsure: list[LetterRow] = field(default_factory=list)


@dataclass(frozen=True, slots=True)
class _Key:
    """A way to recognise a letter row as an entry already on the permit."""

    of: Value
    sure: bool = False  # Names the entry by itself, whatever else looks like it.
    fits: Callable[[Entry, LetterRow], bool] = lambda entry, row: True

    def alike(self, entry: Entry, row: LetterRow) -> bool:
        value = self.of(row.get)
        return (
            bool(value)
            and self.of(lambda name: getattr(entry, name)) == value
            and self.fits(entry, row)
        )


def _squash(value: object) -> str:
    return re.sub(r"[\W_]", "", arabic_fold(str(value or "")))


def _all(*names: str) -> Value:
    """The named values together, or nothing when one is blank."""

    def value(get: Callable[[str], Any]) -> str:
        parts = [_squash(get(name)) for name in names]
        return "|".join(parts) if all(parts) else ""

    return value


def _plate(get: Callable[[str], Any]) -> str:
    number = _squash(get("plate_no"))
    return number and "|".join(
        (number, _squash(get("plate_emirate")), _squash(get("plate_category")))
    )


# Surest first, so a corrected name or number changes that entry and its scan stays with it.
_PERSON_KEYS = (_Key(_all("uae_id"), sure=True), _Key(_all("name")))
_VEHICLE_KEYS = (
    _Key(_plate, sure=True),
    _Key(_all("plate_no")),
    # A corrected plate. The traffic number alone is the owner's, so all its cars share it.
    _Key(_all("traffic_no", "make_model", "colour", "reg_expiry")),
    # A plate known on one side only.
    _Key(_all("make_model"), fits=lambda e, row: not (e.plate_no and row.get("plate_no"))),
)


def _match(entries: Sequence[Entry], rows: Sequence[LetterRow], keys: Sequence[_Key]) -> _Match:
    left, waiting = list(entries), list(rows)
    match = _Match()
    for key in keys:
        for row in list(waiting):
            if not any(row is other for other in waiting):
                continue
            same = [entry for entry in left if key.alike(entry, row)]
            alike = [r for r in waiting if any(key.alike(entry, r) for entry in same)]
            # The letter lists entries in the permit's order, so as many rows as entries
            # that look alike are those entries. Otherwise the weaker keys cannot tell.
            pairs = list(zip(same, alike, strict=False))
            if key.sure or (
                len(same) == len(alike) and all(key.alike(entry, r) for entry, r in pairs)
            ):
                match.pairs += pairs
                left = [e for e in left if not any(e is entry for entry, _ in pairs)]
                waiting = [r for r in waiting if not any(r is other for _, other in pairs)]
    for row in waiting:
        unsure = any(
            key.alike(entry, row) for key in keys for entry in (entries if key.sure else left)
        )
        (match.unsure if unsure else match.added).append(row)
    match.removed = left
    return match


def _differences(entry: Entry, row: LetterRow) -> dict[str, Any]:
    """The letter's values that are not the permit's. Spacing is not a difference, and a
    blank cell says nothing: it must not erase what the permit already knows."""
    return {
        name: value
        for name, value in row.items()
        if value
        and " ".join(str(value).split()) != " ".join(str(getattr(entry, name) or "").split())
    }


def _letter(db: Session, row: Permit, user: User) -> LetterRoster | None:
    """The tables of the current letter, when it was edited in Word and ``user`` may
    read it. A letter Sentinel wrote comes from the permit, so it has nothing to add."""
    from app.services import document_service

    book = permit_service.readable_book(db, row.book_id, user)
    if book is None or not permit_service.edited_in_word(book):
        return None
    path = document_service._authored_docx_of(db, book.versions[-1])
    return read_permit_letter(path) if path is not None else None


@dataclass(slots=True)
class _Plan:
    people: _Match
    vehicles: _Match
    unread: list[str]


def _plan(row: Permit, letter: LetterRoster | None) -> _Plan:
    if letter is None:
        return _Plan(_Match(), _Match(), [])
    current = permit_service._active_vehicles(row)
    people = _match(permit_service._active_people(row), letter.people or [], _PERSON_KEYS)
    vehicles = _match(current, letter.vehicles or [], _VEHICLE_KEYS)
    # Nobody joins a permit unidentified.
    people.unsure += [entry for entry in people.added if not entry["uae_id"]]
    people.added = [entry for entry in people.added if entry["uae_id"]]
    unread = letter.unread + [_name(entry) for entry in people.unsure + vehicles.unsure]
    if letter.vehicles is None and current and not unread:
        unread.append(VEHICLES_TITLE)
    if unread:
        # The entry that looks gone may be the row that could not be read.
        people.removed.clear()
        vehicles.removed.clear()
    return _Plan(people, vehicles, unread)


def _name(row: LetterRow | Entry) -> str:
    get = row.get if isinstance(row, dict) else lambda f: getattr(row, f, None)
    return str(get("name") or get("plate_no") or get("make_model") or "—")


def _summary(plan: _Plan) -> PermitLetterChanges:
    def changed(match: _Match) -> list[str]:
        return [_name(row) for entry, row in match.pairs if _differences(entry, row)]

    return PermitLetterChanges(
        people_added=[_name(row) for row in plan.people.added],
        people_changed=changed(plan.people),
        people_removed=[_name(entry) for entry in plan.people.removed],
        vehicles_added=[_name(row) for row in plan.vehicles.added],
        vehicles_changed=changed(plan.vehicles),
        vehicles_removed=[_name(entry) for entry in plan.vehicles.removed],
        unread=plan.unread,
    )


def letter_changes(db: Session, row: Permit, *, user: User) -> PermitLetterChanges:
    if row.status == "revoked":
        return PermitLetterChanges()
    return _summary(_plan(row, _letter(db, row, user)))


def apply_letter(db: Session, permit_id: int, *, user: User) -> Permit:
    """Make the permit's people and vehicles the letter's. Scans stay with the entries
    they belong to, and removed entries stay in the permit's history."""
    row = permit_service.get_permit(db, permit_id)
    if row.status == "revoked":
        raise ValidationFailedError(
            "PERMIT_REVOKED", "A revoked permit cannot be edited.", id=permit_id
        )
    plan = _plan(row, _letter(db, row, user))
    counts = {name: len(values) for name, values in _summary(plan).model_dump().items() if values}
    if not counts.keys() - {"unread"}:
        return row
    for match in (plan.people, plan.vehicles):
        for entry, values in match.pairs:
            permit_service._assign(entry, _differences(entry, values))
        for entry in match.removed:
            entry.removed_at = permit_service._utcnow()
    row.people.extend(PermitPerson(**values) for values in plan.people.added)
    row.vehicles.extend(PermitVehicle(**values) for values in plan.vehicles.added)
    row.updated_at = permit_service._utcnow()
    permit_service._audit(db, "permit.updated_from_letter", permit_id, user.email, counts)
    db.commit()
    return permit_service.get_permit(db, permit_id)


def after_word_save(db: Session, book_id: int, *, user: User, opened_at: datetime) -> None:
    """Update the permit as soon as its letter is saved from Word.

    The letter is already saved, so nothing here may fail that save. Whatever is left
    undone is offered on the permit: no right to edit permits, a row that cannot be read,
    or a permit changed since the letter was opened. That letter does not have the change,
    and whoever was added meanwhile must not leave the permit for it.
    """
    try:
        permit_id = db.scalar(
            select(Permit.id).where(Permit.book_id == book_id, Permit.deleted_at.is_(None))
        )
        if permit_id is None or not perm_service.has_capability(db, user, "permits.edit"):
            return
        with record_lock("permit", permit_id):
            row = permit_service.get_permit(db, permit_id)
            changed_since = row.updated_at is not None and row.updated_at > opened_at
            if row.status == "revoked" or changed_since:
                return
            if not letter_changes(db, row, user=user).unread:
                apply_letter(db, permit_id, user=user)
    except Exception:
        db.rollback()
        log.exception("permit letter %s: reading the Word edit failed", book_id)
