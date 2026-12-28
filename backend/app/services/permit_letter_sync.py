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

from app.api.errors import AppError, ConflictError, ValidationFailedError
from app.core.extraction.vehicle_licence import normalize_arabic_digits
from app.core.permit_letter import VEHICLES_TITLE
from app.core.permit_letter_reader import LetterRoster, LetterRow, read_permit_letter
from app.core.record_lock import record_lock
from app.db.models import AuditLog, Book, BookVersion, Permit, PermitPerson, PermitVehicle, User
from app.schemas.permit import PermitLetterChanges, PermitLetterEdit
from app.services import book_service, perm_service, permit_service
from app.services.employee_service import arabic_fold

log = logging.getLogger(__name__)

type Entry = PermitPerson | PermitVehicle
type Value = Callable[[Callable[[str], Any]], str]


@dataclass(slots=True)
class _Match:
    pairs: list[tuple[Entry, LetterRow]] = field(default_factory=list)
    added: list[LetterRow] = field(default_factory=list)
    removed: list[Entry] = field(default_factory=list)
    # Rows that may be any of several entries, or have the number of another row or entry.
    unsure: list[LetterRow] = field(default_factory=list)


def _squash(value: object) -> str:
    return re.sub(r"[\W_]", "", normalize_arabic_digits(arabic_fold(str(value or ""))))


@dataclass(frozen=True, slots=True)
class _Key:
    """A way to recognise a letter row as an entry already on the permit: the named values
    are the same on both, and unless ``optional`` none of them is blank."""

    names: tuple[str, ...]
    optional: tuple[str, ...] = ()
    # Names the entry by itself. Without it one row must be alike to one entry only.
    sure: bool = False
    # A sure number on a row that has another entry's name is a mix-up, not that number's row.
    but_not: _Key | None = None
    # Every detail is the same, so as many rows as entries are those entries, in any order.
    whole: bool = False
    # Values that must not contradict each other; a blank one does not.
    agree: tuple[str, ...] = ()
    one_plate: bool = False  # The plate is known on one side only.

    def value(self, get: Callable[[str], Any]) -> str:
        parts = {name: _squash(get(name)) for name in self.names}
        if any(not part for name, part in parts.items() if name not in self.optional):
            return ""
        return "|".join(parts.values()) if any(parts.values()) else ""

    def alike(self, entry: Entry, row: LetterRow) -> bool:
        def ours(name: str) -> Any:
            return getattr(entry, name)

        value = self.value(row.get)
        if not value or self.value(ours) != value:
            return False
        if self.one_plate and _squash(ours("plate_no")) and _squash(row.get("plate_no")):
            return False
        pairs = ((_squash(ours(name)), _squash(row.get(name))) for name in self.agree)
        return all(mine == theirs or not mine or not theirs for mine, theirs in pairs)


_PERSON = ("name", "uae_id", "nationality", "role")
_PLATE = ("plate_no", "plate_emirate", "plate_category")
_CAR = ("traffic_no", "make_model", "colour", "reg_expiry")
# Surest first, so a corrected name or number changes that entry and its scan stays with it.
# A scan proves one vehicle, so a key never pairs two whose other details differ.
_NAME = _Key(("name",))
_PERSON_KEYS = (
    _Key(_PERSON, optional=_PERSON, whole=True),
    _Key(("uae_id",), sure=True, but_not=_NAME),
    _NAME,
)
_VEHICLE_KEYS = (
    _Key(_PLATE + _CAR, optional=_PLATE + _CAR, whole=True),
    _Key(_PLATE, optional=_PLATE[1:], sure=True),
    _Key(("plate_no",), agree=_CAR),  # A corrected emirate or category.
    _Key(_CAR),  # A corrected plate. The traffic number alone is the owner's.
    _Key(("make_model",), agree=_PLATE + _CAR, one_plate=True),
)


def _match(entries: Sequence[Entry], rows: Sequence[LetterRow], keys: Sequence[_Key]) -> _Match:
    left, waiting = list(entries), list(rows)
    changed: list[Entry] = []  # Those that no row has in every detail.
    match = _Match()
    for key in keys:
        if not key.whole:
            changed = changed or list(left)
        for row in list(waiting):
            if not any(row is other for other in waiting):
                continue
            same = [entry for entry in left if key.alike(entry, row)]
            alike = [r for r in waiting if any(key.alike(entry, r) for entry in same)]
            name = key.but_not
            theirs = name and same and not name.alike(same[0], row)
            if name and theirs and any(name.alike(entry, row) for entry in entries):
                continue
            if same and not key.whole and _has_rival(same[0], row, entries, changed):
                continue
            one = len(alike) == 1 and (key.sure or len(same) == 1)
            if one or (key.whole and len(same) == len(alike)):
                pairs = list(zip(same, alike, strict=False))
                match.pairs += pairs
                left = [e for e in left if not any(e is entry for entry, _ in pairs)]
                waiting = [r for r in waiting if not any(r is other for _, other in pairs)]
    for row in waiting:
        unsure = any(
            key.alike(entry, row) for key in keys for entry in (entries if key.sure else left)
        ) or any(
            key.sure and key.value(row.get) and key.value(row.get) == key.value(other.get)
            for key in keys
            for other in waiting
            if other is not row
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


def _current_letter(db: Session, row: Permit, user: User) -> Book | None:
    """The letter's Record, when ``user`` may read the paper as it is now. Seeing the
    Record on a permit is not enough: its names and numbers come from the paper."""
    book = db.get(Book, row.book_id) if row.book_id is not None else None
    if book is None or not book.versions:
        return None
    try:
        book_service.resolve_book_read_access(db, user, book, version_id=book.versions[-1].id)
    except AppError:
        return None
    return book


def _letter(db: Session, row: Permit, user: User) -> LetterRoster | None:
    """The tables of the current letter, when it was edited in Word and ``user`` may
    read it. A letter Sentinel wrote comes from the permit, so it has nothing to add."""
    book = _current_letter(db, row, user)
    if book is None or not permit_service.edited_in_word(book):
        return None
    return _tables(db, book.versions[-1])


def _tables(db: Session, version: BookVersion) -> LetterRoster | None:
    from app.services import document_service

    path = document_service._authored_docx_of(db, version)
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
    _set_aside(people, _may_be_another)
    _set_aside(vehicles, _may_be_another)
    if letter.unread or people.unsure or vehicles.unsure:
        # The entry that a row would replace may be the one that could not be read.
        _set_aside(people, _is_uncertain)
        _set_aside(vehicles, _is_uncertain)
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


def _edit(entry: Entry, row: LetterRow) -> PermitLetterEdit:
    """The whole entry before and after, so that a person sees what they agree to."""
    names = [name for name in dict.fromkeys(_PERSON + _PLATE + _CAR) if hasattr(entry, name)]
    old = {name: getattr(entry, name) for name in names}
    new = {name: row.get(name) or old[name] for name in names}
    old_text, new_text = (
        " · ".join(str(value) for value in values.values() if value) for values in (old, new)
    )
    return PermitLetterEdit(old=old_text, new=new_text)


def _conflicts(entry: Entry, row: LetterRow) -> set[str]:
    """The details that both name, and name differently."""
    return {
        name
        for name, value in _differences(entry, row).items()
        if _squash(getattr(entry, name)) not in ("", _squash(value))
    }


def _is_replaced(entry: Entry, row: LetterRow) -> bool:
    """Whether the entry would go on under another name, ID, nationality or plate, or as a
    car described otherwise. A person has to agree to that."""
    return bool(_conflicts(entry, row) - {"role", "reg_expiry"})


def _same_number(entry: Entry, row: LetterRow) -> bool:
    name = "plate_no" if isinstance(entry, PermitVehicle) else "uae_id"
    number = _squash(getattr(entry, name))
    return bool(number) and number == _squash(row.get(name))


def _is_uncertain(entry: Entry, row: LetterRow) -> bool:
    """Whether the row would change an entry that nothing proves to be the same one."""
    changes = _differences(entry, row)
    return bool(changes) and (_is_replaced(entry, row) or not _same_number(entry, row))


def _car_conflicts(car: PermitVehicle, row: LetterRow) -> set[str]:
    """The details, apart from the plate, that speak against the row being this car."""
    details = _conflicts(car, row) & set(_CAR)
    mine, theirs = _words(car.make_model), _words(row.get("make_model"))
    return details - {"make_model"} if mine <= theirs or theirs <= mine else details


def _has_rival(
    entry: Entry, row: LetterRow, entries: Sequence[Entry], changed: Sequence[Entry]
) -> bool:
    """Whether the row describes the car differently, and another car on the permit fits it
    as well: plates may have been swapped, and each licence has to stay with its car."""
    if not isinstance(entry, PermitVehicle):
        return False

    def against(car: PermitVehicle) -> int:
        # A new expiry is a renewal, so it does not speak against a car.
        return len(_car_conflicts(car, row) - {"reg_expiry"})

    # One that another car has exactly may still be that car's, unless that car is in the
    # letter as it was: several alike may be renewed to one date.
    described = _differences(entry, row).keys() & set(_CAR)
    rivals = changed if described == {"reg_expiry"} else entries
    mine = against(entry)
    return bool(described) and any(
        against(car) <= mine
        and (mine > 0 or any(_squash(getattr(car, n)) == _squash(row[n]) for n in described))
        for car in rivals
        if isinstance(car, PermitVehicle) and car is not entry
    )


def _may_be_another(entry: Entry, row: LetterRow) -> bool:
    """Whether the row is too different to be a correction. Then the entry stays as it is,
    because whoever was typed over it must not get its scan."""
    if isinstance(entry, PermitPerson):
        return "nationality" in _conflicts(entry, row) and not _same_number(entry, row)
    # The same car has the same make, and one other detail corrected at most.
    against = _car_conflicts(entry, row)
    known = _squash(entry.make_model) and _squash(row.get("make_model"))
    return (
        "make_model" in against or len(against) > 1 or bool(against - {"reg_expiry"} and not known)
    )


def _words(value: object) -> set[str]:
    """So that "Toyota" and "Toyota Hilux" are one make, but "MG" and "AMG" are not."""
    return set(re.findall(r"\w+", arabic_fold(str(value or ""))))


def _set_aside(match: _Match, doubtful: Callable[[Entry, LetterRow], bool]) -> None:
    """Leaves the entries of doubtful pairs as they are, and their rows for a person."""
    match.unsure += [row for entry, row in match.pairs if doubtful(entry, row)]
    match.pairs = [pair for pair in match.pairs if not doubtful(*pair)]


def _summary(plan: _Plan) -> PermitLetterChanges:
    def changed(match: _Match) -> list[PermitLetterEdit]:
        return [
            _edit(entry, row)
            for entry, row in match.pairs
            if _differences(entry, row) and not _is_replaced(entry, row)
        ]

    return PermitLetterChanges(
        people_added=[_name(row) for row in plan.people.added],
        people_changed=changed(plan.people),
        people_removed=[_name(entry) for entry in plan.people.removed],
        vehicles_added=[_name(row) for row in plan.vehicles.added],
        vehicles_changed=changed(plan.vehicles),
        vehicles_removed=[_name(entry) for entry in plan.vehicles.removed],
        replaced=[
            _edit(entry, row)
            for entry, row in plan.people.pairs + plan.vehicles.pairs
            if _is_replaced(entry, row)
        ],
        unread=plan.unread,
    )


def _found(changes: PermitLetterChanges) -> dict[str, list[Any]]:
    values = changes.model_dump(exclude={"token"})
    return {name: found for name, found in values.items() if found}


def letter_changes(db: Session, row: Permit, *, user: User) -> PermitLetterChanges:
    if row.status == "revoked":
        return PermitLetterChanges()
    changes = _summary(_plan(row, _letter(db, row, user)))
    book = _current_letter(db, row, user)
    if book is not None and _found(changes):
        changes.token = f"{book.versions[-1].id}-{(row.updated_at or row.created_at).isoformat()}"
    return changes


def apply_letter(db: Session, permit_id: int, *, user: User, token: str | None = None) -> Permit:
    """Make the permit's people and vehicles the letter's. Scans stay with the entries
    they belong to, and removed entries stay in the permit's history.

    ``token`` is that of the changes a person agreed to; others are not applied for them."""
    row = permit_service.get_permit(db, permit_id)
    if row.status == "revoked":
        raise ValidationFailedError(
            "PERMIT_REVOKED", "A revoked permit cannot be edited.", id=permit_id
        )
    if token is not None and token != letter_changes(db, row, user=user).token:
        raise ConflictError(
            "PERMIT_LETTER_MOVED", "The letter or the permit changed. Check the list again."
        )
    plan = _plan(row, _letter(db, row, user))
    found = _found(_summary(plan))
    # The numbers that go stay in the history.
    counts = {n: values if n == "replaced" else len(values) for n, values in found.items()}
    if not counts.keys() - {"unread"}:
        return row
    before = permit_service._numbers(row)
    for match in (plan.people, plan.vehicles):
        for entry, values in match.pairs:
            permit_service._assign(entry, _differences(entry, values))
        for entry in match.removed:
            entry.removed_at = permit_service._utcnow()
    row.people.extend(PermitPerson(**values) for values in plan.people.added)
    row.vehicles.extend(PermitVehicle(**values) for values in plan.vehicles.added)
    permit_service._refuse_repeated_numbers(row, before)
    row.updated_at = permit_service._utcnow()
    permit_service._audit(db, "permit.updated_from_letter", permit_id, user.email, counts)
    db.commit()
    return permit_service.get_permit(db, permit_id)


def _only_word_changed(db: Session, row: Permit, *, user: User, opened_at: datetime) -> bool:
    """Whether what differs now was changed in Word, and not on the permit: the letter
    before this save said what the permit says, and neither moved while Word was open."""
    book = _current_letter(db, row, user)
    if book is None or len(book.versions) < 2:
        return False
    if row.updated_at is not None and row.updated_at > opened_at:
        return False
    made_since = select(AuditLog.id).where(
        AuditLog.action == "permit.book_generated",
        AuditLog.entity_type == "permit",
        AuditLog.entity_id == str(row.id),
        AuditLog.ts > opened_at,
    )
    if db.scalar(made_since.limit(1)) is not None:
        return False
    before = _tables(db, book.versions[-2])
    return before is not None and not _found(_summary(_plan(row, before)))


def after_word_save(db: Session, book_id: int, *, user: User, opened_at: datetime) -> None:
    """Update the permit as soon as its letter is saved from Word, when that is certain.

    The letter is already saved, so nothing here may fail that save. The rest is offered on
    the permit for a person to decide: anyone who would leave it or change name or number,
    an unread row, a difference that Word did not make, or no right to edit permits.
    """
    try:
        permit_id = db.scalar(
            select(Permit.id).where(Permit.book_id == book_id, Permit.deleted_at.is_(None))
        )
        if permit_id is None or not perm_service.has_capability(db, user, "permits.edit"):
            return
        with record_lock("permit", permit_id):
            row = permit_service.get_permit(db, permit_id)
            changes = letter_changes(db, row, user=user)
            guess = changes.unread or changes.replaced
            if guess or changes.people_removed or changes.vehicles_removed:
                return
            if _only_word_changed(db, row, user=user, opened_at=opened_at):
                apply_letter(db, permit_id, user=user)
    except ValidationFailedError:
        # The notice on the permit offers it, and Update says what is wrong with it.
        db.rollback()
    except Exception:
        db.rollback()
        log.exception("permit letter %s: reading the Word edit failed", book_id)
