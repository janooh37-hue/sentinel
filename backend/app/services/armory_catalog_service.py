"""Armory safes, catalogue, intake and stock projections."""

from __future__ import annotations

import calendar
import datetime as dt
from collections import Counter
from collections.abc import Collection, Sequence
from dataclasses import dataclass, field

from sqlalchemy import Integer, case, func, select, type_coerce
from sqlalchemy.orm import Session

from app.db.models import (
    ArmoryAssignment,
    ArmoryAssignmentLine,
    ArmoryBatch,
    ArmoryItem,
    ArmoryPosting,
    ArmoryPostingLine,
    ArmorySafe,
    ArmorySerial,
    ArmoryStock,
    User,
)
from app.db.repos import armory_repo
from app.schemas import armory as s
from app.services import armory_service as core

# ── Names and safes ──────────────────────────────────────────────────────────


def _same_name(
    db: Session, model: type[ArmorySafe] | type[ArmoryItem], name: str, own_id: int | None
) -> int | None:
    # SQLite's lower() does not implement Unicode case folding.
    key = core.name_key(name)
    for row_id, other in db.execute(select(model.id, model.name)):
        if row_id != own_id and core.name_key(other) == key:
            return row_id
    return None


def _safes(db: Session, safe_id: int | None = None) -> list[s.ArmorySafeRead]:
    if safe_id is not None:
        rows = [core.get_or_404(db, ArmorySafe, safe_id, "safe")]
    else:
        # Work site first: safes are told apart by where they stand.
        rows = sorted(
            db.scalars(select(ArmorySafe)),
            key=lambda row: (row.work_site is None, core.name_key(row.work_site or ""), row.id),
        )
    return [s.ArmorySafeRead.model_validate(row) for row in rows]


def list_safes(db: Session) -> list[s.ArmorySafeRead]:
    return _safes(db)


def save_safe(
    db: Session,
    user: User,
    payload: s.ArmorySafeWrite | s.ArmorySafeUpdate,
    *,
    safe_id: int | None = None,
) -> s.ArmorySafeRead:
    """Create a safe, or rename one and move its work site."""
    with core.write(db):
        safe = None if safe_id is None else core.get_or_404(db, ArmorySafe, safe_id, "safe")
        name = core.clean_text(payload.name, "name", max_length=120)
        work_site = core.optional_text(payload.work_site, "work_site", max_length=120)
        if safe is not None and isinstance(payload, s.ArmorySafeUpdate):
            core.require_seen(
                (safe.name, safe.work_site),
                seen=(payload.seen.name, payload.seen.work_site or None),
                wanted=(name, work_site),
            )
        if _same_name(db, ArmorySafe, name, safe_id) is not None:
            raise core.conflict("armory_duplicate_safe", "A safe with this name exists.")
        previous = None if safe is None else {"name": safe.name, "work_site": safe.work_site}
        if safe is None:
            safe = ArmorySafe(created_at=core.naive_utc(core.current_time()), created_by_id=user.id)
            db.add(safe)
        safe.name = name
        safe.work_site = work_site
        db.flush()
        core.audit(
            db,
            action="safe.created" if previous is None else "safe.updated",
            posting=None,
            actor=core.actor_for(db, user),
            entity_type="armory_safe",
            entity_id=safe.id,
            name=safe.name,
            work_site=safe.work_site,
            previous=previous,
        )
    return s.ArmorySafeRead.model_validate(safe)


# ── Intake ───────────────────────────────────────────────────────────────────

_SERIAL_KINDS = frozenset({"firearm", "serial"})
_ENTRY_TYPES = {
    "firearm": "serial",
    "serial": "serial",
    "ammunition": "quantity",
    "quantity": "quantity",
    "expiry": "expiry",
}


@dataclass(frozen=True, slots=True)
class _Intake:
    item_id: int
    unbatched_qty: int = 0
    serial_codes: tuple[str, ...] = ()
    batches: tuple[tuple[str, dt.date, int], ...] = ()


def _serial_codes(codes: Sequence[str], path: str, seen: set[str]) -> tuple[str, ...]:
    result = []
    for index, raw in enumerate(codes):
        field_path = f"{path}.{index}"
        code = core.normalize_code(raw, field_path)
        if code in seen:
            raise core.invalid(field_path, "A serial cannot occur twice in one request.")
        seen.add(code)
        result.append(code)
    return tuple(result)


def _expiry_date(value: str, path: str) -> dt.date:
    try:
        if len(value) == 7:
            month = dt.date.fromisoformat(f"{value}-01")
            return month.replace(day=calendar.monthrange(month.year, month.month)[1])
        return dt.date.fromisoformat(value)
    except ValueError:
        raise core.invalid(path, "Choose a valid expiry date.") from None


def _intake(
    item: ArmoryItem, entry: s.ArmoryIntakeEntry, path: str, seen_serials: set[str]
) -> _Intake:
    if entry.type != _ENTRY_TYPES[item.kind]:
        raise core.invalid(path, "The count must use this item's tracking type.")
    if isinstance(entry, s.ArmoryQuantityIntake):
        return _Intake(item.id, unbatched_qty=entry.qty)
    if isinstance(entry, s.ArmorySerialIntake):
        return _Intake(
            item.id,
            serial_codes=_serial_codes(entry.serial_codes, f"{path}.serial_codes", seen_serials),
        )
    batches = []
    seen_refs: set[str] = set()
    for index, batch in enumerate(entry.batches):
        batch_path = f"{path}.batches.{index}"
        ref = core.normalize_code(batch.batch_ref, f"{batch_path}.batch_ref")
        if ref in seen_refs:
            raise core.invalid(
                f"{batch_path}.batch_ref", "A batch cannot occur twice in one intake line."
            )
        seen_refs.add(ref)
        batches.append((ref, _expiry_date(batch.expires_on, f"{batch_path}.expires_on"), batch.qty))
    return _Intake(item.id, batches=tuple(batches))


def _batch_in_use(db: Session, batch_id: int) -> bool:
    """Whether a paper that still counts names this batch."""
    return (
        db.scalar(
            select(ArmoryPosting.id)
            .join(ArmoryPostingLine, ArmoryPostingLine.posting_id == ArmoryPosting.id)
            .where(ArmoryPostingLine.batch_id == batch_id, ArmoryPosting.voided_at.is_(None))
            .limit(1)
        )
        is not None
    )


def _resolve_batches(
    db: Session, lines: Sequence[_Intake], now: dt.datetime, actor: core.Actor
) -> dict[tuple[int, str], int]:
    requested = [(line.item_id, ref, expiry) for line in lines for ref, expiry, _ in line.batches]
    if not requested:
        return {}
    batches = {
        (batch.item_id, batch.batch_ref): batch
        for batch in db.scalars(
            select(ArmoryBatch).where(
                ArmoryBatch.item_id.in_({item_id for item_id, _, _ in requested}),
                ArmoryBatch.batch_ref.in_({ref for _, ref, _ in requested}),
            )
        )
    }
    keys = set()
    for item_id, ref, expiry in requested:
        key = (item_id, ref)
        keys.add(key)
        batch = batches.get(key)
        if batch is not None:
            if batch.expires_on == expiry:
                continue
            if batch.id is None or _batch_in_use(db, batch.id):
                raise core.conflict(
                    "armory_batch_expiry_conflict",
                    "This batch reference already has a different expiry date.",
                    item_id=item_id,
                    batch_ref=ref,
                )
            # Every paper with the wrong date is cancelled: this receipt corrects it.
            core.audit(
                db,
                action="batch.expiry_corrected",
                posting=None,
                actor=actor,
                entity_type="armory_batch",
                entity_id=batch.id,
                batch_ref=ref,
                expires_on=expiry.isoformat(),
                previous_expires_on=batch.expires_on.isoformat(),
            )
            batch.expires_on = expiry
        else:
            batch = ArmoryBatch(
                item_id=item_id, batch_ref=ref, expires_on=expiry, created_at=core.naive_utc(now)
            )
            db.add(batch)
            batches[key] = batch
    db.flush()
    return {key: batches[key].id for key in keys}


def create_receipt(db: Session, user: User, payload: s.ArmoryReceiptCreate) -> int:
    """Add received stock to one safe and return the paper's id."""
    digest = core.request_hash(payload)
    with core.write(db):
        if (saved_id := core.saved_request(db, user, payload, digest)) is not None:
            return saved_id
        now = core.current_time()
        core.get_or_404(db, ArmorySafe, payload.safe_id, "safe")
        on = core.entry_date(payload.received_on, core.local_today(now), "received_on")
        items = {
            item.id: item
            for item in db.scalars(
                select(ArmoryItem).where(ArmoryItem.id.in_({x.item_id for x in payload.lines}))
            )
        }
        seen_serials: set[str] = set()
        intakes: list[_Intake] = []
        for index, line in enumerate(payload.lines):
            item = items.pop(line.item_id, None)
            if item is None:
                raise core.invalid(
                    f"lines.{index}.item_id", "Choose a catalogue item once per receipt."
                )
            intakes.append(_intake(item, line.entry, f"lines.{index}.entry", seen_serials))
        actor = core.actor_for(db, user)
        batch_ids = _resolve_batches(db, intakes, now, actor)
        posting = core.new_posting(
            db,
            kind="receipt",
            stationery=core.paper_stationery(db, None),
            safe_id=payload.safe_id,
            actor=actor,
            occurred_on=on,
            now=now,
            reference=core.optional_text(payload.reference, "reference", max_length=80),
            source=payload.source,
            note=core.optional_text(payload.note, "note"),
            request=(payload, digest),
        )
        posting_id = posting.id
        writer = core.PostingWriter(db, posting)
        for intake in intakes:
            item_id = intake.item_id
            if intake.unbatched_qty:
                writer.stock(item_id=item_id, qty=intake.unbatched_qty, delta=intake.unbatched_qty)
            for code in intake.serial_codes:
                writer.create_serial(item_id=item_id, code=code, at=now)
            for ref, _, qty in intake.batches:
                writer.stock(item_id=item_id, qty=qty, delta=qty, batch_id=batch_ids[item_id, ref])
        writer.finish()
        core.audit(
            db,
            action="receipt.created",
            actor=actor,
            posting=posting,
            item_ids=[intake.item_id for intake in intakes],
        )
    return posting_id


def register_serials(
    db: Session, user: User, item_id: int, payload: s.ArmorySerialRegistrationCreate
) -> s.ArmoryItemDetailRead:
    """Number units that opening stock counted without their serials."""
    with core.write(db):
        now = core.current_time()
        item = core.get_or_404(db, ArmoryItem, item_id, "item")
        if item.kind not in _SERIAL_KINDS:
            raise core.invalid("item_id", "This item does not use serials.")
        core.get_or_404(db, ArmorySafe, payload.safe_id, "safe")
        codes = _serial_codes(payload.serial_codes, "serial_codes", set())
        actor = core.actor_for(db, user)
        posting = core.new_posting(
            db,
            kind="serial_registration",
            safe_id=payload.safe_id,
            actor=actor,
            occurred_on=core.local_today(now),
            now=now,
        )
        writer = core.PostingWriter(db, posting)
        writer.stock(item_id=item_id, qty=len(codes), delta=-len(codes))
        for code in codes:
            writer.create_serial(item_id=item_id, code=code, at=now)
        writer.finish()
        core.audit(
            db,
            action="serials.registered",
            posting=posting,
            actor=actor,
            item_id=item_id,
            qty=len(codes),
        )
    return item_detail(db, item_id, safe_id=None)


# ── Catalogue ────────────────────────────────────────────────────────────────


def _check_category(kind: str, category: str) -> None:
    if (kind == "firearm") != (category == "firearms") or (kind == "ammunition") != (
        category == "ammo"
    ):
        raise core.invalid("category", "This category does not match the tracking type.")


def _item_name(db: Session, raw: str, own_id: int | None) -> str:
    name = core.clean_text(raw, "name", max_length=120)
    if (existing_id := _same_name(db, ArmoryItem, name, own_id)) is not None:
        raise core.conflict(
            "armory_duplicate_item", "An item with this name exists.", item_id=existing_id
        )
    return name


def create_item(db: Session, user: User, payload: s.ArmoryItemCreate) -> s.ArmoryItemDetailRead:
    with core.write(db):
        _check_category(payload.kind, payload.category)
        item = ArmoryItem(
            name=_item_name(db, payload.name, None),
            kind=payload.kind,
            category=payload.category,
            drawing=payload.drawing,
            created_at=core.naive_utc(core.current_time()),
            created_by_id=user.id,
        )
        db.add(item)
        db.flush()
        core.audit(
            db,
            action="item.created",
            posting=None,
            actor=core.actor_for(db, user),
            entity_type="armory_item",
            entity_id=item.id,
            name=item.name,
            kind=item.kind,
        )
    return item_detail(db, item.id, safe_id=None)


def update_item(
    db: Session, user: User, item_id: int, payload: s.ArmoryItemUpdate
) -> s.ArmoryItemDetailRead:
    """Rename or reclassify an item; how it is tracked never changes."""
    with core.write(db):
        item = core.get_or_404(db, ArmoryItem, item_id, "item")
        _check_category(item.kind, payload.category)
        core.require_seen(
            (item.name, item.category, item.drawing),
            seen=(payload.seen.name, payload.seen.category, payload.seen.drawing),
            wanted=(payload.name, payload.category, payload.drawing),
        )
        previous = item.name
        item.name = _item_name(db, payload.name, item_id)
        item.category = payload.category
        item.drawing = payload.drawing
        core.audit(
            db,
            action="item.updated",
            posting=None,
            actor=core.actor_for(db, user),
            entity_type="armory_item",
            entity_id=item_id,
            name=item.name,
            previous_name=previous,
        )
    return item_detail(db, item_id, safe_id=None)


# ── Serial movements ────────────────────────────────────────────────────────

_SERIAL_TRANSITIONS = {
    "send_repair": (("in_safe",), "in_repair"),
    # "Back in the safe": repaired, found again, or written off by mistake.
    "return_repair": (("in_repair", "lost", "missing", "written_off"), "in_safe"),
    "mark_lost": (("in_safe", "in_repair", "missing"), "lost"),
    "write_off": (("in_safe", "in_repair", "lost", "missing"), "written_off"),
    "transfer": (("in_safe",), "in_safe"),
}


def move_serial(
    db: Session, user: User, serial_id: int, payload: s.ArmorySerialMovementCreate
) -> s.ArmorySerialRead:
    with core.write(db):
        now = core.current_time()
        serial = core.get_or_404(db, ArmorySerial, serial_id, "serial")
        if (serial.state, serial.safe_id, serial.last_posting_id) != (
            payload.expected_state,
            payload.expected_safe_id,
            payload.expected_posting_id,
        ):
            raise core.serial_unavailable(serial_id)
        allowed, next_state = _SERIAL_TRANSITIONS[payload.action]
        if payload.expected_state not in allowed:
            raise core.invalid(
                "action", "This action is not allowed from the current serial state."
            )
        from_safe = payload.expected_safe_id
        to_safe = from_safe
        if payload.destination_safe_id is not None:
            to_safe = payload.destination_safe_id
            if from_safe == to_safe:
                raise core.invalid("destination_safe_id", "Choose a different safe for a transfer.")
            core.get_or_404(db, ArmorySafe, to_safe, "safe")
        actor = core.actor_for(db, user)
        posting = core.new_posting(
            db,
            kind="serial_state",
            safe_id=from_safe,
            actor=actor,
            occurred_on=core.local_today(now),
            now=now,
            reason=core.optional_text(payload.reason, "reason"),
            serial_action=payload.action,
        )
        writer = core.PostingWriter(db, posting)
        writer.serial(
            serial,
            state=next_state,
            safe_id=to_safe,
            at=now,
            expected_state=payload.expected_state,
            expected_safe_id=from_safe,
            expected_last_posting_id=payload.expected_posting_id,
        )
        writer.finish()
        core.audit(
            db,
            action="serial_state.created",
            posting=posting,
            actor=actor,
            serial_id=serial_id,
            serial_action=payload.action,
            before_state=payload.expected_state,
            after_state=next_state,
            after_safe_id=to_safe,
        )
    return _serial_reads(db, [core.get_or_404(db, ArmorySerial, serial_id, "serial")])[0]


def _serial_reads(db: Session, serials: Sequence[ArmorySerial]) -> list[s.ArmorySerialRead]:
    """Serial cards with whoever holds each unit now."""
    open_lines = armory_repo.open_lines_for_serials(db, [row.id for row in serials])
    holders: dict[int, str | None] = {
        handing_id: employee_id
        for handing_id, employee_id in db.execute(
            select(ArmoryAssignment.posting_id, core.RESPONSIBLE_ID).where(
                ArmoryAssignment.posting_id.in_({x.assignment_id for x in open_lines.values()})
            )
        )
    }
    lookup = core.Lookup(db).prime(
        safe_ids=[row.safe_id for row in serials],
        employee_ids=holders.values(),
        item_ids=[row.item_id for row in serials],
    )
    reads = []
    for row in serials:
        line = open_lines.get(row.id)
        handing_id = None if line is None else line.assignment_id
        reads.append(
            s.ArmorySerialRead(
                id=row.id,
                item=lookup.item(row.item_id),
                serial_code=row.serial_code,
                safe=None if row.safe_id is None else lookup.safe(row.safe_id),
                state=row.state,
                state_at=row.state_at,
                last_posting_id=row.last_posting_id,
                handing_id=handing_id,
                holder=None if handing_id is None else lookup.person(holders[handing_id]),
            )
        )
    return reads


# ── Stock and catalogue projections ──────────────────────────────────────────


@dataclass(slots=True)
class _StockFacts:
    serialized: bool
    on_hand: int = 0
    expired: int = 0
    outstanding: int = 0
    serials: Counter[str] = field(default_factory=Counter)

    def include(self, other: _StockFacts) -> None:
        self.on_hand += other.on_hand
        self.expired += other.expired
        self.outstanding += other.outstanding
        self.serials.update(other.serials)

    def read(self) -> s.ArmoryStockTotals:
        in_safe = self.on_hand + self.serials["in_safe"]
        unnumbered = self.on_hand if self.serialized else 0
        return s.ArmoryStockTotals(
            in_safe=in_safe,
            available_qty=in_safe - self.expired - unnumbered,
            unnumbered_qty=unnumbered,
            handed_out=self.outstanding + sum(self.serials[state] for state in core.OUT_STATES),
            in_repair=self.serials["in_repair"],
            lost=self.serials["lost"] + self.serials["missing"],
            expired_qty=self.expired,
        )


def _stock_facts(
    db: Session, items: Sequence[ArmoryItem], safe_ids: Collection[int], today: dt.date
) -> dict[tuple[int, int], _StockFacts]:
    """Totals of every item in every safe, in set-based queries."""
    item_ids = [item.id for item in items]
    facts = {
        (item.id, safe_id): _StockFacts(item.kind in _SERIAL_KINDS)
        for item in items
        for safe_id in safe_ids
    }
    for item_id, safe_id, hand, expired in db.execute(
        select(
            ArmoryStock.item_id,
            ArmoryStock.safe_id,
            func.sum(ArmoryStock.on_hand),
            type_coerce(
                func.sum(case((ArmoryBatch.expires_on < today, ArmoryStock.on_hand), else_=0)),
                Integer,
            ),
        )
        .outerjoin(ArmoryBatch, ArmoryBatch.id == ArmoryStock.batch_id)
        .where(ArmoryStock.item_id.in_(item_ids), ArmoryStock.safe_id.in_(safe_ids))
        .group_by(ArmoryStock.item_id, ArmoryStock.safe_id)
    ):
        facts[item_id, safe_id].on_hand = hand
        facts[item_id, safe_id].expired = expired
    for item_id, home_id, state, qty in db.execute(
        select(ArmorySerial.item_id, ArmorySerial.safe_id, ArmorySerial.state, func.count())
        .where(
            ArmorySerial.item_id.in_(item_ids),
            ArmorySerial.safe_id.in_(safe_ids),
            ArmorySerial.state.is_not(None),
        )
        .group_by(ArmorySerial.item_id, ArmorySerial.safe_id, ArmorySerial.state)
    ):
        assert home_id is not None and state is not None
        facts[item_id, home_id].serials[state] = qty
    for item_id, safe_id, qty in db.execute(
        select(
            ArmoryAssignmentLine.item_id,
            ArmoryPosting.safe_id,
            func.sum(ArmoryAssignmentLine.remaining_qty),
        )
        .join(ArmoryPosting, ArmoryPosting.id == ArmoryAssignmentLine.assignment_id)
        .where(
            ArmoryAssignmentLine.item_id.in_(item_ids),
            ArmoryAssignmentLine.serial_id.is_(None),
            ArmoryAssignmentLine.remaining_qty > 0,
            ArmoryPosting.safe_id.in_(safe_ids),
        )
        .group_by(ArmoryAssignmentLine.item_id, ArmoryPosting.safe_id)
    ):
        facts[item_id, safe_id].outstanding = qty
    return facts


def _item_reads(
    db: Session, items: Sequence[ArmoryItem], safes: Sequence[s.ArmorySafeRead], today: dt.date
) -> list[s.ArmoryItemRead]:
    facts = _stock_facts(db, items, [safe.id for safe in safes], today)
    result = []
    for item in items:
        buckets = [(safe, facts[item.id, safe.id]) for safe in safes]
        total = _StockFacts(item.kind in _SERIAL_KINDS)
        for _, bucket in buckets:
            total.include(bucket)
        result.append(
            s.ArmoryItemRead(
                **core.item_ref(item).model_dump(),
                stock=[
                    s.ArmoryStockRead(safe=safe, **bucket.read().model_dump())
                    for safe, bucket in buckets
                ],
                totals=total.read(),
            )
        )
    return result


def list_items(db: Session, *, safe_id: int | None, q: str | None) -> list[s.ArmoryItemRead]:
    items = list(db.scalars(select(ArmoryItem)))
    if needle := core.normalize_search(q):
        matching_serials = select(ArmorySerial.item_id).where(
            ArmorySerial.state.is_not(None),
            ArmorySerial.serial_code.contains(needle.upper(), autoescape=True),
        )
        if safe_id is not None:
            matching_serials = matching_serials.where(ArmorySerial.safe_id == safe_id)
        matched = set(db.scalars(matching_serials))
        items = [
            item
            for item in items
            if item.id in matched or needle in core.normalize_search(item.name)
        ]
    items.sort(key=lambda item: (core.name_key(item.name), item.id))
    return _item_reads(db, items, _safes(db, safe_id), core.local_today(core.current_time()))


def item_detail(db: Session, item_id: int, *, safe_id: int | None) -> s.ArmoryItemDetailRead:
    item = core.get_or_404(db, ArmoryItem, item_id, "item")
    safes = _safes(db, safe_id)
    safe_reads = {safe.id: safe for safe in safes}
    today = core.local_today(core.current_time())
    serials = db.scalars(
        select(ArmorySerial)
        .where(ArmorySerial.item_id == item_id, ArmorySerial.safe_id.in_(list(safe_reads)))
        .order_by(ArmorySerial.serial_code, ArmorySerial.id)
    ).all()
    batches = db.execute(
        select(ArmoryBatch, ArmoryStock.safe_id, ArmoryStock.on_hand)
        .join(ArmoryStock, ArmoryStock.batch_id == ArmoryBatch.id)
        .where(
            ArmoryStock.item_id == item_id,
            ArmoryStock.safe_id.in_(list(safe_reads)),
            ArmoryStock.on_hand > 0,
        )
        .order_by(ArmoryBatch.expires_on, ArmoryBatch.batch_ref, ArmoryStock.safe_id)
    )
    return s.ArmoryItemDetailRead(
        **_item_reads(db, [item], safes, today)[0].model_dump(),
        serials=_serial_reads(db, serials),
        batches=[
            s.ArmoryBatchRead(
                batch=s.ArmoryBatchRef.model_validate(batch),
                safe=safe_reads[batch_safe_id],
                on_hand=on_hand,
                status=core.batch_status(batch.expires_on, today),
            )
            for batch, batch_safe_id, on_hand in batches
        ],
    )
