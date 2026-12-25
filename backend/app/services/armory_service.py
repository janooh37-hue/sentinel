"""Armory core: write transactions, clock, errors, stock effects and label lookups.

Every mutation runs inside :func:`write`: ``BEGIN IMMEDIATE`` before any read
that feeds a decision, then postings, projection updates and one audit row per
mutation commit together; any failure rolls everything back. Projection
changes go through ``armory_repo``'s guarded updates via :class:`PostingWriter`.

Slice modules (``armory_catalog_service``, ``armory_paper_service``,
``armory_guard_service``) import this module and call
``armory_service.current_time()`` through the module attribute so tests can pin
the organization clock.
"""

from __future__ import annotations

import datetime as dt
import hashlib
import re
from collections.abc import Iterable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from typing import Any, Final, Literal

from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.api.errors import AppError, ConflictError, NotFoundError, ValidationFailedError
from app.core.clock import ORGANIZATION_TIMEZONE
from app.core.stationery import Stationery, new_stationery
from app.db.base import Base
from app.db.models import (
    ArmoryAssignment,
    ArmoryBatch,
    ArmoryGuardQualification,
    ArmoryItem,
    ArmoryPosting,
    ArmoryPostingLine,
    ArmorySafe,
    ArmorySerial,
    Employee,
    User,
)
from app.db.repos import armory_repo
from app.db.repos._locking import begin_immediate_if_idle
from app.db.repos.audit_repo import append_audit
from app.schemas.armory import (
    ArmoryActorRead,
    ArmoryBatchRef,
    ArmoryItemRef,
    ArmoryPaperCreate,
    ArmoryPersonRead,
    ArmorySafeRead,
)
from app.schemas.employee import WORKING_STATUSES
from app.services import settings_service
from app.services.employee_service import arabic_fold

LICENCE_EXPIRING_DAYS: Final = 30
BATCH_EXPIRING_DAYS: Final = 60
PAGE_SIZE_DEFAULT: Final = 50
PAGE_SIZE_MAX: Final = 100

RECORD_PREFIX: Final[dict[str, str]] = {
    "opening": "IN",
    "receipt": "IN",
    "serial_registration": "SR",
    "custody": "HO",
    "return": "RT",
    "serial_state": "ST",
}
#: Papers printed before 0146 keep the reference printed on them.
OLD_RECORD_PREFIX: Final[dict[str, str]] = RECORD_PREFIX | {
    "shift_issue": "SO",
    "custody": "CU",
    "return": "SI",
}
#: ``shift_issue`` rows predate 0146; both kinds are Handings.
HANDING_KINDS: Final = ("shift_issue", "custody")
RECEIPT_KINDS: Final = ("opening", "receipt")
#: Serial states of a unit that is out with a person.
OUT_STATES: Final = ("signed_out", "in_custody")
#: Who answers for a Handing: the person, or the supervisor of a site (before 0146).
RESPONSIBLE_ID: Final = func.coalesce(
    ArmoryAssignment.holder_employee_id, ArmoryAssignment.supervisor_employee_id
)

_WORKING = frozenset(WORKING_STATUSES)
_DIGITS = str.maketrans("٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹", "01234567890123456789")
_CODE = re.compile(r"[A-Z0-9][A-Z0-9._/-]{0,79}")


# ── Clock ────────────────────────────────────────────────────────────────────


def current_time() -> dt.datetime:
    """Aware UTC now. Tests monkeypatch this module attribute."""
    return dt.datetime.now(dt.UTC)


def naive_utc(value: dt.datetime) -> dt.datetime:
    """Storage form: naive UTC."""
    if value.tzinfo is None:
        return value
    return value.astimezone(dt.UTC).replace(tzinfo=None)


def aware_utc(value: dt.datetime) -> dt.datetime:
    return value.replace(tzinfo=dt.UTC) if value.tzinfo is None else value.astimezone(dt.UTC)


def local_date(value: dt.datetime) -> dt.date:
    """Organization calendar date of an instant (naive values are UTC)."""
    return aware_utc(value).astimezone(ORGANIZATION_TIMEZONE).date()


def local_today(now: dt.datetime) -> dt.date:
    return local_date(now)


# ── Errors ───────────────────────────────────────────────────────────────────


def not_found(resource: str) -> NotFoundError:
    return NotFoundError("armory_not_found", "The record was not found.", resource=resource)


def invalid(field: str, message: str = "The request is not valid.") -> ValidationFailedError:
    return ValidationFailedError("armory_invalid_input", message, field=field)


def unprocessable(code: str, message: str, **details: Any) -> ValidationFailedError:
    return ValidationFailedError(code, message, **details)


def conflict(code: str, message: str, **details: Any) -> ConflictError:
    return ConflictError(code, message, **details)


def write_conflict() -> ConflictError:
    return conflict("armory_write_conflict", "Armory records changed meanwhile; refresh and retry.")


def insufficient_stock(
    *, safe_id: int, item_id: int, batch_id: int | None, available_qty: int
) -> ConflictError:
    return conflict(
        "armory_insufficient_stock",
        "Not enough stock in this safe.",
        safe_id=safe_id,
        item_id=item_id,
        batch_id=batch_id,
        available_qty=available_qty,
    )


def require_seen(current: object, *, seen: object, wanted: object) -> None:
    """Never write over a change the keeper did not see. Sending a saved form again is fine."""
    if current not in (seen, wanted):
        raise conflict("armory_record_changed", "Another keeper changed this record meanwhile.")


def serial_unavailable(serial_id: int) -> ConflictError:
    return conflict(
        "armory_serial_unavailable", "This serial is not available.", serial_id=serial_id
    )


def get_or_404[T](db: Session, model: type[T], key: Any, resource: str) -> T:
    row = db.get(model, key)
    if row is None:
        raise not_found(resource)
    return row


# ── Transactions ─────────────────────────────────────────────────────────────


@contextmanager
def write(db: Session) -> Iterator[None]:
    """Lock, read, check and write as one serial step; roll back on any failure.

    A residual constraint violation (a race the service checks did not see,
    which ``BEGIN IMMEDIATE`` should make impossible) becomes a 409 with the
    closest stable code, never a 500.
    """
    if begin_immediate_if_idle(db):
        # Rows cached before the lock may predate another writer's commit
        # (sessions use expire_on_commit=False); re-read everything under it.
        db.expire_all()
    try:
        yield
        db.commit()
    except IntegrityError as exc:
        db.rollback()
        raise _integrity_error(str(exc.orig)) from exc
    except BaseException:
        db.rollback()
        raise


def _integrity_error(message: str) -> AppError:
    if "armory_serials.serial_code" in message or "uq_armory_serials_live_code" in message:
        return conflict(
            "armory_duplicate_serial", "This serial is already registered.", serial_code=None
        )
    if "uq_armory_safes" in message:
        return conflict("armory_duplicate_safe", "A safe with this name exists.")
    if "ck_armory_stock_on_hand" in message:
        return conflict(
            "armory_insufficient_stock",
            "Not enough stock in this safe.",
            safe_id=None,
            item_id=None,
            batch_id=None,
            available_qty=None,
        )
    return write_conflict()


# ── Normalization ────────────────────────────────────────────────────────────


def normalize_code(raw: str, field: str) -> str:
    """Serial/batch code: Eastern digits to ASCII, trimmed, uppercased, validated."""
    value = raw.translate(_DIGITS).strip().upper()
    if not _CODE.fullmatch(value):
        raise invalid(field, "Codes use letters, digits and . _ / - (up to 80 characters).")
    return value


def normalize_search(raw: str | None, *, max_length: int = 120) -> str:
    """Search text: Eastern digits to ASCII, trimmed, case and Arabic spelling folded."""
    return arabic_fold((raw or "").translate(_DIGITS)).strip()[:max_length]


def clean_text(value: str | None, field: str, *, max_length: int = 500) -> str:
    text = (value or "").strip()
    if not text or len(text) > max_length:
        raise invalid(field)
    return text


def optional_text(value: str | None, field: str, *, max_length: int = 500) -> str | None:
    text = (value or "").strip()
    if not text:
        return None
    if len(text) > max_length:
        raise invalid(field)
    return text


def name_key(value: str) -> str:
    """Case-folded uniqueness key of a keeper's name (SQLite only folds ASCII)."""
    return " ".join(value.split()).casefold()


def entry_date(value: dt.date, today: dt.date, field: str) -> dt.date:
    if value > today:
        raise invalid(field, "The date cannot be in the future.")
    return value


def page_bounds(page: int, page_size: int) -> tuple[int, int, int]:
    """Validated ``(page, page_size, offset)``; out-of-range values are 422s."""
    if page < 1:
        raise invalid("page")
    if not 1 <= page_size <= PAGE_SIZE_MAX:
        raise invalid("page_size")
    return page, page_size, (page - 1) * page_size


def require_version(if_match: str | None, version: int) -> None:
    """Writes need ``If-Match: "<version>"`` (``"0"`` before a record exists)."""
    supplied = (if_match or "").strip()
    if supplied.startswith("W/"):
        supplied = supplied[2:]
    if supplied.strip('"') != str(version) or not supplied:
        raise AppError(
            "armory_version_mismatch",
            "This record changed; reload it and review before saving.",
            http_status=412,
            details={"version": version},
        )


def etag(version: int) -> str:
    return f'"{version}"'


# ── People ───────────────────────────────────────────────────────────────────


def is_working(employee: Employee) -> bool:
    return employee.status in _WORKING


@dataclass(frozen=True, slots=True)
class Actor:
    """The authenticated user and their linked employee (if any)."""

    user: User
    employee: Employee | None

    @property
    def employee_id(self) -> str | None:
        return self.employee.id if self.employee is not None else None


def actor_for(db: Session, user: User) -> Actor:
    """Derive the acting identity from authentication, never from the request."""
    return Actor(user, db.get(Employee, user.employee_id) if user.employee_id else None)


# ── Licence evidence ─────────────────────────────────────────────────────────


LicenceStatus = Literal["missing", "expired", "expiring", "valid"]


def licence_status(qualification: ArmoryGuardQualification | None, today: dt.date) -> LicenceStatus:
    """Expired before today; expiring today through +30 days inclusive."""
    if qualification is None or qualification.licence_expires_on is None:
        return "missing"
    expires = qualification.licence_expires_on
    if expires < today:
        return "expired"
    if expires <= today + dt.timedelta(days=LICENCE_EXPIRING_DAYS):
        return "expiring"
    return "valid"


def batch_status(expires_on: dt.date, today: dt.date) -> Literal["expired", "expiring", "valid"]:
    """Expired before today; expiring today through +60 days inclusive."""
    if expires_on < today:
        return "expired"
    if expires_on <= today + dt.timedelta(days=BATCH_EXPIRING_DAYS):
        return "expiring"
    return "valid"


# ── Postings and guarded effects ─────────────────────────────────────────────


def record_ref(posting: ArmoryPosting) -> str:
    prefixes = RECORD_PREFIX if posting.occurred_at is None else OLD_RECORD_PREFIX
    return f"{prefixes[posting.kind]}-{posting.id:04d}"


def request_hash(payload: ArmoryPaperCreate, handing_id: int | None = None) -> str:
    body = f"{type(payload).__name__}:{handing_id}:{payload.model_dump_json()}"
    return hashlib.sha256(body.encode()).hexdigest()


def saved_request(db: Session, user: User, payload: ArmoryPaperCreate, digest: str) -> int | None:
    """The paper an earlier send of this form already saved. Call under :func:`write`."""
    saved = db.scalar(
        select(ArmoryPosting).where(
            ArmoryPosting.created_by_id == user.id,
            ArmoryPosting.request_id == str(payload.request_id),
        )
    )
    if saved is None:
        return None
    if saved.request_hash != digest or saved.voided_at is not None:
        raise conflict(
            "armory_request_changed",
            "This form already saved a paper with other entries.",
            posting_id=saved.id,
        )
    return saved.id


class PostingWriter:
    """Builds one posting's evidence lines and applies their guarded effects.

    Use inside :func:`write`. Call :meth:`finish` once after the last line to
    bump ``stock_revision`` for every affected safe.
    """

    def __init__(self, db: Session, posting: ArmoryPosting) -> None:
        self.db = db
        self.posting = posting
        self.position = 0
        self.revised: set[int] = set()

    def _line(self, **values: Any) -> ArmoryPostingLine:
        self.position += 1
        line = ArmoryPostingLine(posting_id=self.posting.id, position=self.position, **values)
        self.db.add(line)
        self.db.flush()
        return line

    def stock(
        self,
        *,
        item_id: int,
        qty: int,
        delta: int,
        batch_id: int | None = None,
        assignment_line_id: int | None = None,
        remaining_before: int | None = None,
        remaining_after: int | None = None,
    ) -> ArmoryPostingLine:
        """A quantity line; ``delta`` applies to the bucket of the posting's safe."""
        target = self.posting.safe_id
        row = armory_repo.stock_row(self.db, safe_id=target, item_id=item_id, batch_id=batch_id)
        available = row.on_hand
        moved = armory_repo.apply_stock_delta(self.db, row.id, delta)
        if moved is None:
            if delta < 0:
                raise insufficient_stock(
                    safe_id=target, item_id=item_id, batch_id=batch_id, available_qty=available
                )
            raise invalid("qty", "The quantity is too large.")
        if delta:
            self.revised.add(target)
        return self._line(
            item_id=item_id,
            batch_id=batch_id,
            qty=qty,
            stock_delta=delta,
            before_on_hand=moved[0],
            after_on_hand=moved[1],
            assignment_line_id=assignment_line_id,
            remaining_before=remaining_before,
            remaining_after=remaining_after,
        )

    def create_serial(self, *, item_id: int, code: str, at: dt.datetime) -> ArmorySerial:
        """Register a new in-safe serial at the posting's safe."""
        if armory_repo.live_serial_by_code(self.db, code) is not None:
            raise conflict(
                "armory_duplicate_serial", "This serial is already registered.", serial_code=code
            )
        serial = ArmorySerial(
            item_id=item_id,
            serial_code=code,
            safe_id=self.posting.safe_id,
            state="in_safe",
            state_at=naive_utc(at),
            last_posting_id=self.posting.id,
        )
        self.db.add(serial)
        self.db.flush()
        self._line(
            item_id=item_id,
            serial_id=serial.id,
            qty=1,
            stock_delta=0,
            before_state=None,
            after_state="in_safe",
            before_safe_id=None,
            after_safe_id=self.posting.safe_id,
        )
        self.revised.add(self.posting.safe_id)
        return serial

    def serial(
        self,
        serial: ArmorySerial,
        *,
        state: str,
        safe_id: int,
        at: dt.datetime,
        expected_state: str | None = None,
        expected_safe_id: int | None = None,
        expected_last_posting_id: int | None = None,
        assignment_line_id: int | None = None,
        remaining_before: int | None = None,
        remaining_after: int | None = None,
        qty: int = 1,
    ) -> ArmoryPostingLine:
        """Guarded serial transition from its current (or the stated expected) state."""
        self.db.refresh(serial)
        before_state = serial.state if expected_state is None else expected_state
        before_safe = serial.safe_id if expected_safe_id is None else expected_safe_id
        if before_state is None:
            raise serial_unavailable(serial.id)
        moved = armory_repo.transition_serial(
            self.db,
            serial.id,
            expected_state=before_state,
            expected_safe_id=before_safe,
            expected_last_posting_id=expected_last_posting_id,
            state=state,
            safe_id=safe_id,
            last_posting_id=self.posting.id,
            at=naive_utc(at),
        )
        if not moved:
            raise serial_unavailable(serial.id)
        self.revised.update(s for s in (before_safe, safe_id) if s is not None)
        return self._line(
            item_id=serial.item_id,
            serial_id=serial.id,
            qty=qty,
            stock_delta=0,
            before_state=before_state,
            after_state=state,
            before_safe_id=before_safe,
            after_safe_id=safe_id,
            assignment_line_id=assignment_line_id,
            remaining_before=remaining_before,
            remaining_after=remaining_after,
        )

    def finish(self) -> None:
        armory_repo.bump_revisions(self.db, self.revised)


def paper_stationery(db: Session, employee_id: str | None) -> Stationery:
    """The letterhead of a paper issued now. It is stored, so a reprint matches."""
    return new_stationery("Armory Paper", employee_id, rules=settings_service.get_paper_rules(db))


def new_posting(
    db: Session,
    *,
    kind: str,
    safe_id: int,
    actor: Actor,
    occurred_on: dt.date,
    now: dt.datetime,
    related_posting_id: int | None = None,
    reference: str | None = None,
    source: str | None = None,
    reason: str | None = None,
    note: str | None = None,
    serial_action: str | None = None,
    stationery: Stationery | None = None,
    request: tuple[ArmoryPaperCreate, str] | None = None,
) -> ArmoryPosting:
    """Stage a posting header. Pass the request's locked ``now``."""
    posting = ArmoryPosting(
        kind=kind,
        safe_id=safe_id,
        related_posting_id=related_posting_id,
        occurred_on=occurred_on,
        created_at=naive_utc(now),
        created_by_id=actor.user.id,
        actor_employee_id=actor.employee_id,
        reference=reference,
        source=source,
        reason=reason,
        note=note,
        serial_action=serial_action,
        stationery=stationery,
        request_id=None if request is None else str(request[0].request_id),
        request_hash=None if request is None else request[1],
    )
    db.add(posting)
    db.flush()
    return posting


def audit(
    db: Session,
    *,
    action: str,
    posting: ArmoryPosting | None,
    actor: Actor,
    entity_type: str = "armory_posting",
    entity_id: int | str | None = None,
    **payload: Any,
) -> None:
    """One audit row per mutation. No licence numbers, phones or raw payloads."""
    body: dict[str, Any] = {"actor_user_id": actor.user.id, "actor_employee_id": actor.employee_id}
    if posting is not None:
        body.update(
            posting_id=posting.id,
            record_ref=record_ref(posting),
            kind=posting.kind,
            safe_id=posting.safe_id,
        )
    body.update(payload)
    append_audit(
        db,
        action=f"armory.{action}",
        entity_type=entity_type,
        entity_id=entity_id if entity_id is not None else (posting.id if posting else ""),
        actor=actor.user.email,
        payload=body,
    )


# ── Projection lookups (batch loaded, no N+1) ────────────────────────────────


class Lookup:
    """Request-scoped batch loader for labels referenced by read models.

    Call :meth:`prime` with every id a projection will touch, then use the
    accessors; unprimed ids fall back to one query each.
    """

    def __init__(self, db: Session) -> None:
        self.db = db
        self._safes: dict[int, ArmorySafe] = {}
        self._employees: dict[str, Employee] = {}
        self._users: dict[int, User] = {}
        self._items: dict[int, ArmoryItem] = {}
        self._batches: dict[int, ArmoryBatch] = {}
        self._serials: dict[int, ArmorySerial] = {}

    def _load(self, model: type[Base], cache: dict[Any, Any], ids: Iterable[Any]) -> None:
        missing = {key for key in ids if key is not None and key not in cache}
        if not missing:
            return
        pk = model.__mapper__.primary_key[0]
        attribute = str(pk.key)
        for row in self.db.scalars(select(model).where(pk.in_(missing))):
            cache[getattr(row, attribute)] = row

    def prime(
        self,
        *,
        safe_ids: Iterable[int | None] = (),
        employee_ids: Iterable[str | None] = (),
        user_ids: Iterable[int | None] = (),
        item_ids: Iterable[int | None] = (),
        batch_ids: Iterable[int | None] = (),
        serial_ids: Iterable[int | None] = (),
    ) -> Lookup:
        self._load(ArmorySerial, self._serials, list(serial_ids))
        self._load(ArmorySafe, self._safes, list(safe_ids))
        users = list(user_ids)
        self._load(User, self._users, users)
        self._load(
            Employee,
            self._employees,
            [*employee_ids, *(u.employee_id for u in self._users.values())],
        )
        items = [*item_ids, *(s.item_id for s in self._serials.values())]
        self._load(ArmoryBatch, self._batches, list(batch_ids))
        self._load(ArmoryItem, self._items, [*items, *(b.item_id for b in self._batches.values())])
        return self

    def safe(self, safe_id: int) -> ArmorySafeRead:
        self._load(ArmorySafe, self._safes, [safe_id])
        return ArmorySafeRead.model_validate(self._safes[safe_id])

    def employee_row(self, employee_id: str) -> Employee | None:
        self._load(Employee, self._employees, [employee_id])
        return self._employees.get(employee_id)

    def person(self, employee_id: str | None) -> ArmoryPersonRead | None:
        if employee_id is None:
            return None
        employee = self.employee_row(employee_id)
        if employee is None:
            return None
        return person_read(employee)

    def actor(self, user_id: int | None) -> ArmoryActorRead | None:
        if user_id is None:
            return None
        self._load(User, self._users, [user_id])
        user = self._users.get(user_id)
        if user is None:
            return ArmoryActorRead(user_id=user_id, employee=None, display_name=None)
        employee = self.person(user.employee_id)
        name = user.display_name or (employee.name_en if employee else None)
        return ArmoryActorRead(user_id=user.id, employee=employee, display_name=name)

    def recorded_actor(self, posting: ArmoryPosting) -> ArmoryActorRead:
        """Recorder as posted: the user plus the employee captured on the posting.

        Relinking an account later must not rewrite who recorded the evidence.
        """
        actor = self.actor(posting.created_by_id)
        assert actor is not None
        employee = self.person(posting.actor_employee_id)
        if employee == actor.employee:
            return actor
        return actor.model_copy(update={"employee": employee})

    def item_row(self, item_id: int) -> ArmoryItem:
        self._load(ArmoryItem, self._items, [item_id])
        return self._items[item_id]

    def item(self, item_id: int) -> ArmoryItemRef:
        return item_ref(self.item_row(item_id))

    def batch(self, batch_id: int | None) -> ArmoryBatchRef | None:
        if batch_id is None:
            return None
        self._load(ArmoryBatch, self._batches, [batch_id])
        row = self._batches[batch_id]
        return ArmoryBatchRef(id=row.id, batch_ref=row.batch_ref, expires_on=row.expires_on)

    def serial_row(self, serial_id: int | None) -> ArmorySerial | None:
        if serial_id is None:
            return None
        self._load(ArmorySerial, self._serials, [serial_id])
        return self._serials.get(serial_id)


def person_read(employee: Employee) -> ArmoryPersonRead:
    return ArmoryPersonRead(
        employee_id=employee.id,
        name_en=employee.name_en,
        name_ar=employee.name_ar,
        position=employee.position,
        position_ar=employee.position_ar,
        department=employee.department,
        is_former=not is_working(employee),
    )


def item_ref(item: ArmoryItem) -> ArmoryItemRef:
    return ArmoryItemRef.model_validate(item)
