"""Armory papers: Handings, returns, cancelling a paper, and the signed scans.

A paper is one ledger posting that moved stock: a Handing (items given to a
person), a return of a Handing, or a receipt of new stock. The signature lives
on the printed form; the app keeps its scan in ``armory_paper_files``. Recording
the serials of stock already in the safe is listed here too, to be cancelled.
"""

from __future__ import annotations

import datetime as dt
import uuid
from collections.abc import Collection, Sequence
from pathlib import Path

from sqlalchemy import Integer, case, func, or_, select, type_coerce, update
from sqlalchemy.orm import Session
from sqlalchemy.sql.elements import ColumnElement

from app.api.errors import ConflictError
from app.config import get_settings
from app.core.uploads import SniffedUploadPolicy, resolve_under, validate_sniffed_upload
from app.db.models import (
    ArmoryAssignment,
    ArmoryAssignmentLine,
    ArmoryBatch,
    ArmoryDiscrepancy,
    ArmoryGuardQualification,
    ArmoryItem,
    ArmoryPaperFile,
    ArmoryPosting,
    ArmoryPostingLine,
    ArmorySafe,
    ArmorySerial,
    ArmoryStock,
    Employee,
    User,
)
from app.db.repos import armory_repo
from app.schemas import armory as s
from app.services import armory_guard_service as guards
from app.services import armory_service as core

FILE_MAX_BYTES = 10 * 1024 * 1024
_FILE_POLICY = SniffedUploadPolicy(
    code_prefix="ARMORY_PAPER_FILE",
    noun="signed paper",
    extensions=frozenset({".pdf", ".png", ".jpg", ".jpeg", ".webp"}),
    bad_format_message="A signed paper must be a PDF, PNG, JPEG, or WebP file.",
    fallback_name="signed-paper",
    max_bytes=FILE_MAX_BYTES,
)
_KINDS: dict[s.ArmoryPaperKind, tuple[str, ...]] = {
    "handing": core.HANDING_KINDS,
    "return": ("return",),
    "receipt": core.RECEIPT_KINDS,
    "serials": ("serial_registration",),
}
_PAPER_KIND: dict[str, s.ArmoryPaperKind] = {
    posting_kind: kind for kind, posting_kinds in _KINDS.items() for posting_kind in posting_kinds
}


def _posting(db: Session, paper_id: int) -> ArmoryPosting:
    posting = core.get_or_404(db, ArmoryPosting, paper_id, "paper")
    if posting.kind not in _PAPER_KIND:
        raise core.not_found("paper")
    return posting


# ── Reads ────────────────────────────────────────────────────────────────────


def _handing_id(posting: ArmoryPosting) -> int | None:
    return posting.id if posting.kind in core.HANDING_KINDS else posting.related_posting_id


def responsible(handing: ArmoryAssignment) -> str | None:
    return handing.holder_employee_id or handing.supervisor_employee_id


def _paper_reads(db: Session, postings: Sequence[ArmoryPosting]) -> list[s.ArmoryPaperRead]:
    if not postings:
        return []
    ids = [row.id for row in postings]
    handings = {
        row.posting_id: row
        for row in db.scalars(
            select(ArmoryAssignment).where(
                ArmoryAssignment.posting_id.in_({_handing_id(row) for row in postings})
            )
        )
    }
    files = {
        row.posting_id: row
        for row in db.scalars(select(ArmoryPaperFile).where(ArmoryPaperFile.posting_id.in_(ids)))
    }
    issued: dict[int, list[ArmoryAssignmentLine]] = {}
    for line in db.scalars(
        select(ArmoryAssignmentLine)
        .where(ArmoryAssignmentLine.assignment_id.in_(ids))
        .order_by(ArmoryAssignmentLine.assignment_id, ArmoryAssignmentLine.position)
    ):
        issued.setdefault(line.assignment_id, []).append(line)
    moved: dict[int, list[ArmoryPostingLine]] = {}
    for effect in db.scalars(
        select(ArmoryPostingLine)
        .join(ArmoryPosting, ArmoryPosting.id == ArmoryPostingLine.posting_id)
        .where(
            ArmoryPostingLine.posting_id.in_([key for key in ids if key not in issued]),
            # Numbered units left the unnumbered count: the same units, listed once.
            or_(
                ArmoryPosting.kind != "serial_registration",
                ArmoryPostingLine.serial_id.is_not(None),
            ),
        )
        .order_by(ArmoryPostingLine.posting_id, ArmoryPostingLine.position)
    ):
        moved.setdefault(effect.posting_id, []).append(effect)
    lines: list[ArmoryAssignmentLine | ArmoryPostingLine] = [
        *(line for group in issued.values() for line in group),
        *(line for group in moved.values() for line in group),
    ]
    lookup = core.Lookup(db).prime(
        safe_ids=[
            *(row.safe_id for row in postings),
            *(row.holder_safe_id for row in handings.values()),
        ],
        employee_ids=[responsible(row) for row in handings.values()],
        user_ids=[user for row in postings for user in (row.created_by_id, row.voided_by_id)],
        item_ids=[line.item_id for line in lines],
        batch_ids=[line.batch_id for line in lines],
        serial_ids=[line.serial_id for line in lines],
    )

    def line_read(
        line: ArmoryAssignmentLine | ArmoryPostingLine,
        *,
        remaining: int | None = None,
        not_returned: int | None = None,
    ) -> s.ArmoryPaperLineRead:
        serial = lookup.serial_row(line.serial_id)
        return s.ArmoryPaperLineRead(
            id=line.id,
            item=lookup.item(line.item_id),
            qty=line.qty,
            remaining_qty=remaining,
            not_returned_qty=not_returned,
            serial_code=None if serial is None else serial.serial_code,
            batch=lookup.batch(line.batch_id),
        )

    reads = []
    for posting in postings:
        kind = _PAPER_KIND[posting.kind]
        handing_id = _handing_id(posting)
        handing = None if handing_id is None else handings.get(handing_id)
        out = issued.get(posting.id, [])
        state: s.ArmoryPaperState = "closed"
        if posting.voided_at is not None:
            state = "cancelled"
        elif any(line.remaining_qty for line in out):
            state = "out"
        file = files.get(posting.id)
        reads.append(
            s.ArmoryPaperRead(
                id=posting.id,
                record_ref=core.record_ref(posting),
                kind=kind,
                state=state,
                safe=lookup.safe(posting.safe_id),
                person=None if handing is None else lookup.person(responsible(handing)),
                held_at=None
                if handing is None or handing.holder_safe_id is None
                else lookup.safe(handing.holder_safe_id),
                recorded_by=lookup.recorded_actor(posting),
                paper_date=posting.occurred_on,
                stationery="gssg" if posting.stationery == "gssg" else "protect",
                created_at=posting.created_at,
                handing_id=handing_id if kind == "return" else None,
                source=posting.source,
                reference=posting.reference,
                note=posting.note,
                licence_status=handing.licence_status_at_issue
                if handing is not None and kind == "handing"
                else None,
                course_round=handing.course_round_snapshot
                if handing is not None and kind == "handing"
                else None,
                file=None if file is None else s.ArmoryPaperFileRead.model_validate(file),
                cancelled_at=posting.voided_at,
                cancelled_by=lookup.actor(posting.voided_by_id),
                cancel_reason=posting.void_reason,
                lines=[line_read(line, remaining=line.remaining_qty) for line in out]
                if kind == "handing"
                else [
                    line_read(
                        line,
                        not_returned=None
                        if line.remaining_before is None or line.remaining_after is None
                        else line.remaining_before - line.remaining_after - line.qty,
                    )
                    for line in moved.get(posting.id, [])
                ],
            )
        )
    return reads


def get_paper(db: Session, paper_id: int) -> s.ArmoryPaperRead:
    return _paper_reads(db, [_posting(db, paper_id)])[0]


def list_papers(
    db: Session,
    *,
    kind: s.ArmoryPaperKind | None,
    state: s.ArmoryPaperFilter,
    safe_id: int | None,
    q: str | None,
    page: int,
    page_size: int,
) -> s.ArmoryPaperPage:
    page, page_size, offset = core.page_bounds(page, page_size)
    filters: list[ColumnElement[bool]] = [
        ArmoryPosting.kind.in_(_KINDS[kind] if kind is not None else tuple(_PAPER_KIND))
    ]
    if safe_id is not None:
        core.get_or_404(db, ArmorySafe, safe_id, "safe")
        filters.append(ArmoryPosting.safe_id == safe_id)
    if state != "all":
        filters.append(ArmoryPosting.voided_at.is_(None))
    if state == "out":
        filters.append(
            select(ArmoryAssignmentLine.id)
            .where(
                ArmoryAssignmentLine.assignment_id == ArmoryPosting.id,
                ArmoryAssignmentLine.remaining_qty > 0,
            )
            .exists()
        )
    elif state == "unsigned":
        filters.append(ArmoryPosting.kind != "serial_registration")
        filters.append(
            ~select(ArmoryPaperFile.posting_id)
            .where(ArmoryPaperFile.posting_id == ArmoryPosting.id)
            .exists()
        )
    if query := core.normalize_search(q):
        item_ids = [
            item_id
            for item_id, name in db.execute(select(ArmoryItem.id, ArmoryItem.name))
            if guards.matches(query, name)
        ]
        holding_safes = [
            safe_id
            for safe_id, name, site in db.execute(
                select(ArmorySafe.id, ArmorySafe.name, ArmorySafe.work_site)
            )
            if guards.matches(query, name, site)
        ]
        references = [
            paper_id
            for paper_id, reference in db.execute(
                select(ArmoryPosting.id, ArmoryPosting.reference).where(
                    ArmoryPosting.reference.is_not(None)
                )
            )
            if guards.matches(query, reference)
        ]
        # Registered codes are normalized ASCII; instr is a literal substring match.
        prefix = case(
            (
                ArmoryPosting.occurred_at.is_(None),
                case(core.RECORD_PREFIX, value=ArmoryPosting.kind),
            ),
            else_=case(core.OLD_RECORD_PREFIX, value=ArmoryPosting.kind),
        )
        filters.append(
            or_(
                func.instr(func.lower(func.printf("%s-%04d", prefix, ArmoryPosting.id)), query) > 0,
                ArmoryPosting.id.in_(references),
                select(ArmoryAssignment.posting_id)
                .where(
                    ArmoryAssignment.posting_id
                    == func.coalesce(ArmoryPosting.related_posting_id, ArmoryPosting.id),
                    or_(
                        core.RESPONSIBLE_ID.in_(guards.matching_employee_ids(db, query)),
                        ArmoryAssignment.holder_safe_id.in_(holding_safes),
                    ),
                )
                .exists(),
                select(ArmoryPostingLine.id)
                .outerjoin(ArmorySerial, ArmorySerial.id == ArmoryPostingLine.serial_id)
                .where(
                    ArmoryPostingLine.posting_id == ArmoryPosting.id,
                    or_(
                        ArmoryPostingLine.item_id.in_(item_ids),
                        func.instr(func.lower(ArmorySerial.serial_code), query) > 0,
                    ),
                )
                .exists(),
            )
        )
    total = db.scalar(select(func.count()).select_from(ArmoryPosting).where(*filters)) or 0
    rows = db.scalars(
        select(ArmoryPosting)
        .where(*filters)
        .order_by(ArmoryPosting.occurred_on.desc(), ArmoryPosting.id.desc())
        .offset(offset)
        .limit(page_size)
    ).all()
    return s.ArmoryPaperPage(
        items=_paper_reads(db, rows), page=page, page_size=page_size, total=total
    )


# ── Handing out ──────────────────────────────────────────────────────────────


def _check_handing_line(
    db: Session,
    line: s.ArmoryHandingLineInput,
    safe_id: int,
    field: str,
    seen: set[tuple[int, int | None, int | None]],
    handed_on: dt.date,
) -> tuple[ArmoryItem, ArmorySerial | None]:
    item = core.get_or_404(db, ArmoryItem, line.item_id, "item")
    key = (line.item_id, line.serial_id, line.batch_id)
    if key in seen:
        raise core.invalid(f"{field}.item_id", "This line is repeated.")
    seen.add(key)
    serialized = item.kind in ("firearm", "serial")
    if serialized != (line.serial_id is not None) or (serialized and line.qty != 1):
        raise core.invalid(f"{field}.serial_id", "Choose one registered serial for this item.")
    if (item.kind == "expiry") != (line.batch_id is not None):
        raise core.invalid(f"{field}.batch_id", "Choose a batch for this item.")
    if line.batch_id is not None:
        batch = core.get_or_404(db, ArmoryBatch, line.batch_id, "batch")
        if batch.item_id != item.id:
            raise core.invalid(f"{field}.batch_id", "This batch belongs to another item.")
        if core.batch_status(batch.expires_on, handed_on) == "expired":
            raise core.unprocessable(
                "armory_expired_batch", "An expired batch cannot be issued.", batch_id=batch.id
            )
    if line.serial_id is None:
        return item, None
    serial = db.get(ArmorySerial, line.serial_id)
    if serial is None:
        raise core.serial_unavailable(line.serial_id)
    if serial.item_id != item.id:
        raise core.invalid(f"{field}.serial_id", "This serial belongs to another item.")
    if serial.state != "in_safe" or serial.safe_id != safe_id:
        raise core.serial_unavailable(serial.id)
    return item, serial


def create_handing(db: Session, user: User, payload: s.ArmoryHandingCreate) -> s.ArmoryPaperRead:
    digest = core.request_hash(payload)
    with core.write(db):
        if (saved_id := core.saved_request(db, user, payload, digest)) is not None:
            return get_paper(db, saved_id)
        now = core.current_time()
        actor = core.actor_for(db, user)
        safe = core.get_or_404(db, ArmorySafe, payload.safe_id, "safe")
        holder = core.get_or_404(db, Employee, payload.employee_id, "employee")
        if not core.is_working(holder):
            raise core.invalid("employee_id", "Former employees cannot receive items.")
        if holder.id == actor.employee_id:
            raise core.unprocessable(
                "armory_self_issue", "You cannot hand items to yourself.", employee_id=holder.id
            )
        on = core.entry_date(payload.handed_on, core.local_today(now), "handed_on")
        seen: set[tuple[int, int | None, int | None]] = set()
        checked = [
            (line, *_check_handing_line(db, line, safe.id, f"lines.{index}", seen, on))
            for index, line in enumerate(payload.lines)
        ]
        posting = core.new_posting(
            db,
            kind="custody",
            stationery=core.paper_stationery(db, holder.id),
            safe_id=safe.id,
            actor=actor,
            occurred_on=on,
            note=core.optional_text(payload.note, "note"),
            now=now,
            request=(payload, digest),
        )
        posting_id = posting.id
        licence_status = course_round = None
        if any(item.kind == "firearm" for _, item, _ in checked):
            qualification = db.get(ArmoryGuardQualification, holder.id)
            licence_status = core.licence_status(qualification, on)
            course_round = None if qualification is None else qualification.course_round
        db.add(
            ArmoryAssignment(
                posting_id=posting_id,
                holder_kind="person",
                holder_employee_id=holder.id,
                licence_status_at_issue=licence_status,
                course_round_snapshot=course_round,
            )
        )
        db.flush()
        writer = core.PostingWriter(db, posting)
        for position, (request, item, serial) in enumerate(checked, start=1):
            line = ArmoryAssignmentLine(
                assignment_id=posting_id,
                position=position,
                item_id=item.id,
                serial_id=request.serial_id,
                batch_id=request.batch_id,
                qty=request.qty,
                remaining_qty=request.qty,
            )
            db.add(line)
            db.flush()
            if serial is not None:
                writer.serial(
                    serial,
                    state="in_custody",
                    safe_id=safe.id,
                    at=now,
                    expected_state="in_safe",
                    expected_safe_id=safe.id,
                    assignment_line_id=line.id,
                    remaining_before=0,
                    remaining_after=1,
                )
            else:
                writer.stock(
                    item_id=item.id,
                    qty=request.qty,
                    delta=-request.qty,
                    batch_id=request.batch_id,
                    assignment_line_id=line.id,
                    remaining_before=0,
                    remaining_after=request.qty,
                )
        writer.finish()
        core.audit(
            db,
            action="handing.created",
            posting=posting,
            actor=actor,
            holder_employee_id=holder.id,
            licence_status=licence_status,
            course_round=course_round,
        )
    return get_paper(db, posting_id)


# ── Receiving back ───────────────────────────────────────────────────────────


def _stale_return(handing_id: int, line_id: int) -> ConflictError:
    return core.conflict(
        "armory_stale_return",
        "This Handing changed; reload what is still out.",
        handing_id=handing_id,
        line_id=line_id,
    )


def create_return(
    db: Session, user: User, handing_id: int, payload: s.ArmoryReturnCreate
) -> s.ArmoryPaperRead:
    digest = core.request_hash(payload, handing_id)
    with core.write(db):
        if (saved_id := core.saved_request(db, user, payload, digest)) is not None:
            return get_paper(db, saved_id)
        now = core.current_time()
        handing = _posting(db, handing_id)
        if handing.kind not in core.HANDING_KINDS:
            raise core.not_found("paper")
        on = core.entry_date(payload.returned_on, core.local_today(now), "returned_on")
        if on < handing.occurred_on:
            raise core.invalid("returned_on", "Items cannot come back before they were handed out.")
        actor = core.actor_for(db, user)
        safe_id = handing.safe_id
        voided = handing.voided_at is not None
        custody = db.get(ArmoryAssignment, handing_id)
        outstanding = {
            line.id: line
            for line in db.scalars(
                select(ArmoryAssignmentLine).where(ArmoryAssignmentLine.assignment_id == handing_id)
            )
        }
        posting = core.new_posting(
            db,
            kind="return",
            stationery=core.paper_stationery(db, None if custody is None else responsible(custody)),
            safe_id=safe_id,
            actor=actor,
            occurred_on=on,
            related_posting_id=handing_id,
            note=core.optional_text(payload.note, "note"),
            now=now,
            request=(payload, digest),
        )
        posting_id = posting.id
        writer = core.PostingWriter(db, posting)
        for index, request in enumerate(payload.lines):
            field = f"lines.{index}"
            line = outstanding.pop(request.line_id, None)
            if line is None:
                raise core.invalid(f"{field}.line_id", "Choose a distinct line of this Handing.")
            line_id, serial_id = line.id, line.serial_id
            item_id, batch_id, before = line.item_id, line.batch_id, line.remaining_qty
            if voided or before != request.expected_remaining_qty:
                raise _stale_return(handing_id, line_id)
            if request.qty > before or not (request.qty or request.close_rest):
                raise core.invalid(f"{field}.qty", "Enter how many came back.")
            if serial_id is not None and request.qty == 1 and request.close_rest:
                raise core.invalid(f"{field}.qty", "A serial comes back or is lost, not both.")
            after = 0 if request.close_rest else before - request.qty
            if not armory_repo.set_remaining(db, line_id, expected=before, remaining=after):
                raise _stale_return(handing_id, line_id)
            if serial_id is None:
                writer.stock(
                    item_id=item_id,
                    qty=request.qty,
                    delta=request.qty,
                    batch_id=batch_id,
                    assignment_line_id=line_id,
                    remaining_before=before,
                    remaining_after=after,
                )
                continue
            serial = db.get(ArmorySerial, serial_id)
            if serial is None or serial.state not in core.OUT_STATES:
                raise core.serial_unavailable(serial_id)
            writer.serial(
                serial,
                # Closed without coming back: its holder lost it.
                state="in_safe" if request.qty else "lost",
                safe_id=safe_id,
                at=now,
                assignment_line_id=line_id,
                remaining_before=before,
                remaining_after=after,
                qty=request.qty,
            )
        writer.finish()
        core.audit(db, action="return.created", posting=posting, actor=actor, handing_id=handing_id)
    return get_paper(db, posting_id)


# ── Cancelling a paper ───────────────────────────────────────────────────────


def _dependency(posting_id: int, blocker_id: int | None = None) -> ConflictError:
    return core.conflict(
        "armory_void_dependency",
        "This paper cannot be cancelled while its items are in use.",
        posting_id=posting_id,
        blocking_posting_id=blocker_id,
    )


def _settled(posting_id: int, blocker_id: int) -> ConflictError:
    return core.conflict(
        "armory_settled",
        "A stock count or decision already settled these items.",
        posting_id=posting_id,
        blocking_posting_id=blocker_id,
    )


def _require_no_decision(db: Session, posting_id: int, safe_id: int, kind: str) -> None:
    """A stock count or shortfall decided before 0146 may already have moved these units."""
    live_decision = (
        select(func.min(ArmoryPosting.id))
        .join(ArmoryDiscrepancy, ArmoryDiscrepancy.active_decision_posting_id == ArmoryPosting.id)
        .where(ArmoryPosting.voided_at.is_(None))
    )
    blocker_id = db.scalar(live_decision.where(ArmoryDiscrepancy.source_posting_id == posting_id))
    if blocker_id is None:
        # A later count took this paper's stock as its baseline and corrected it.
        line = ArmoryPostingLine
        items = select(line.item_id).where(line.posting_id == posting_id)
        if kind != "opening":
            items = items.where(line.stock_delta != 0)
        blocker_id = db.scalar(
            live_decision.where(
                ArmoryPosting.safe_id == safe_id,
                ArmoryDiscrepancy.kind == "monthly_quantity",
                ArmoryDiscrepancy.source_posting_id > posting_id,
                ArmoryDiscrepancy.item_id.in_(items),
                select(line.id)
                .where(line.posting_id == ArmoryPosting.id, line.stock_delta != 0)
                .exists(),
            )
        )
    if blocker_id is not None:
        raise _settled(posting_id, blocker_id)


def _reverse_stock(db: Session, posting_id: int, safe_id: int) -> None:
    lines = db.execute(
        select(ArmoryPostingLine.item_id, ArmoryPostingLine.batch_id, ArmoryPostingLine.stock_delta)
        .where(ArmoryPostingLine.posting_id == posting_id, ArmoryPostingLine.stock_delta != 0)
        .order_by(ArmoryPostingLine.position.desc())
    ).all()
    for item_id, batch_id, delta in lines:
        bucket = armory_repo.stock_row(db, safe_id=safe_id, item_id=item_id, batch_id=batch_id)
        if armory_repo.apply_stock_delta(db, bucket.id, -delta) is None:
            raise _dependency(posting_id)


def _forget_opening(db: Session, posting_id: int, safe_id: int) -> None:
    """A cancelled opening count no longer attests its stock."""
    items = select(ArmoryPostingLine.item_id).where(ArmoryPostingLine.posting_id == posting_id)
    db.execute(
        update(ArmoryStock)
        .where(ArmoryStock.safe_id == safe_id, ArmoryStock.item_id.in_(items))
        .values(opening_qty=None)
    )


def _previous_serial_postings(
    db: Session, posting_id: int, serial_ids: Collection[int]
) -> dict[int, tuple[int, dt.datetime]]:
    # Effective chronology follows ledger order, not a paper's backdated local date.
    previous = (
        select(
            ArmoryPostingLine.serial_id,
            func.max(ArmoryPostingLine.posting_id).label("posting_id"),
        )
        .join(ArmoryPosting, ArmoryPosting.id == ArmoryPostingLine.posting_id)
        .where(
            ArmoryPostingLine.serial_id.in_(serial_ids),
            ArmoryPostingLine.posting_id < posting_id,
            ArmoryPostingLine.after_state.is_not(None),
            ArmoryPosting.voided_at.is_(None),
        )
        .group_by(ArmoryPostingLine.serial_id)
        .subquery()
    )
    return {
        serial_id: (previous_id, at)
        for serial_id, previous_id, at in db.execute(
            select(
                type_coerce(previous.c.serial_id, Integer),
                ArmoryPosting.id,
                ArmoryPosting.created_at,
            ).join(ArmoryPosting, ArmoryPosting.id == previous.c.posting_id)
        )
    }


def _reverse_serials(db: Session, posting_id: int) -> None:
    lines = db.execute(
        select(
            ArmoryPostingLine.serial_id,
            ArmoryPostingLine.before_state,
            ArmoryPostingLine.after_state,
            ArmoryPostingLine.before_safe_id,
            ArmoryPostingLine.after_safe_id,
        ).where(
            ArmoryPostingLine.posting_id == posting_id,
            ArmoryPostingLine.serial_id.is_not(None),
            ArmoryPostingLine.after_state.is_not(None),
        )
    ).all()
    previous = _previous_serial_postings(
        db, posting_id, [row.serial_id for row in lines if row.before_state is not None]
    )
    # Moves and repairs are no papers to cancel: the serial only has to be back in
    # this paper's safe, or as the paper left it (a lost one may be written off
    # since). Any later paper must go first.
    blocker = db.execute(
        select(ArmoryPosting.id, ArmoryPosting.kind)
        .join(ArmoryPostingLine, ArmoryPostingLine.posting_id == ArmoryPosting.id)
        .where(
            ArmoryPosting.id > posting_id,
            ArmoryPosting.kind != "serial_state",
            ArmoryPosting.voided_at.is_(None),
            ArmoryPostingLine.after_state.is_not(None),
            ArmoryPostingLine.serial_id.in_([row.serial_id for row in lines]),
        )
        .order_by(ArmoryPosting.id.desc())
        .limit(1)
    ).first()
    if blocker is not None:
        blocked = _dependency if blocker.kind in _PAPER_KIND else _settled
        raise blocked(posting_id, blocker.id)
    states = {
        serial_id: state
        for serial_id, state in db.execute(
            select(ArmorySerial.id, ArmorySerial.state).where(
                ArmorySerial.id.in_([row.serial_id for row in lines])
            )
        )
    }
    for serial_id, before_state, after_state, before_safe_id, after_safe_id in lines:
        assert serial_id is not None
        state = states[serial_id]
        undone = state == "in_safe" or (after_state, state) == ("lost", "written_off")
        previous_id: int
        previous_at: dt.datetime | None
        if before_state is None:
            previous_id, previous_at = posting_id, None
        elif serial_id in previous:
            previous_id, previous_at = previous[serial_id]
        else:
            raise _dependency(posting_id)
        if not armory_repo.transition_serial(
            db,
            serial_id,
            expected_state=state if undone else after_state,
            expected_safe_id=after_safe_id,
            expected_last_posting_id=None,
            state=before_state,
            safe_id=before_safe_id,
            last_posting_id=previous_id,
            at=previous_at,
        ):
            raise core.conflict(
                "armory_serial_moved",
                "A serial of this paper is no longer where the paper left it.",
                posting_id=posting_id,
                serial_id=serial_id,
            )


def _close_handing(db: Session, handing_id: int) -> None:
    blocker_id = db.scalar(
        select(func.min(ArmoryPosting.id)).where(
            ArmoryPosting.related_posting_id == handing_id,
            ArmoryPosting.kind == "return",
            ArmoryPosting.voided_at.is_(None),
        )
    )
    if blocker_id is not None:
        raise _dependency(handing_id, blocker_id)
    for line_id, qty in db.execute(
        select(ArmoryAssignmentLine.id, ArmoryAssignmentLine.qty).where(
            ArmoryAssignmentLine.assignment_id == handing_id
        )
    ).all():
        if not armory_repo.set_remaining(db, line_id, expected=qty, remaining=0):
            raise _dependency(handing_id)


def _reopen_handing(db: Session, return_id: int) -> None:
    for line_id, before, after in db.execute(
        select(
            ArmoryPostingLine.assignment_line_id,
            ArmoryPostingLine.remaining_before,
            ArmoryPostingLine.remaining_after,
        ).where(ArmoryPostingLine.posting_id == return_id)
    ).all():
        if line_id is None or before is None or after is None:
            raise _dependency(return_id)
        # A later return of the same line moved it on, so this one must stay.
        if not armory_repo.set_remaining(db, line_id, expected=after, remaining=before):
            raise _dependency(return_id)


def _already_cancelled(paper_id: int) -> ConflictError:
    return core.conflict(
        "armory_already_voided", "This paper is already cancelled.", posting_id=paper_id
    )


def cancel(db: Session, user: User, paper_id: int, payload: s.ArmoryCancel) -> s.ArmoryPaperRead:
    """Put the stock back as it was before a wrongly entered paper."""
    reason = core.clean_text(payload.reason, "reason")
    with core.write(db):
        now = core.current_time()
        posting = _posting(db, paper_id)
        if posting.voided_at is not None:
            raise _already_cancelled(paper_id)
        safe_id, kind = posting.safe_id, posting.kind
        actor = core.actor_for(db, user)
        _require_no_decision(db, paper_id, safe_id, kind)
        if kind in core.HANDING_KINDS:
            _close_handing(db, paper_id)
        _reverse_stock(db, paper_id, safe_id)
        _reverse_serials(db, paper_id)
        if kind == "return":
            _reopen_handing(db, paper_id)
        elif kind == "opening":
            _forget_opening(db, paper_id, safe_id)
        armory_repo.bump_revisions(db, [safe_id])
        posting.voided_at = core.naive_utc(now)
        posting.voided_by_id = user.id
        posting.void_reason = reason
        core.audit(db, action="paper.cancelled", posting=posting, actor=actor, reason=reason)
    return get_paper(db, paper_id)


# ── Signed scans ─────────────────────────────────────────────────────────────


def _stored_path(relative: str, paper_id: int) -> Path:
    path = resolve_under(get_settings().data_dir, relative)
    if path is None:
        raise core.unprocessable(
            "ARMORY_PAPER_FILE_INVALID_PATH",
            "The stored signed paper is outside the data directory.",
            paper_id=paper_id,
        )
    return path


def attach_file(
    db: Session,
    user: User,
    paper_id: int,
    *,
    filename: str,
    data: bytes,
    media_type: str,
    seen: dt.datetime | None,
) -> s.ArmoryPaperRead:
    """Attach the signed scan, replacing only the one the keeper ``seen`` (its upload time)."""
    safe_name, normalized_media = validate_sniffed_upload(
        _FILE_POLICY, filename=filename, data=data, media_type=media_type
    )
    data_dir = get_settings().data_dir.resolve()
    suffix = Path(safe_name).suffix
    safe_name = safe_name.removesuffix(suffix)[: 255 - len(suffix)] + suffix
    destination = data_dir / "armory_files" / str(paper_id) / f"{uuid.uuid4().hex}{suffix}"
    try:
        with core.write(db):
            posting = _posting(db, paper_id)
            if _PAPER_KIND[posting.kind] == "serials":
                raise core.not_found("paper")
            if posting.voided_at is not None:
                raise _already_cancelled(paper_id)
            row = db.get(ArmoryPaperFile, paper_id)
            if (None if row is None else row.uploaded_at) != (seen and core.naive_utc(seen)):
                raise core.conflict(
                    "armory_scan_changed", "Another scan was uploaded meanwhile.", paper_id=paper_id
                )
            old_path = None if row is None else row.path
            if row is None:
                row = ArmoryPaperFile(posting_id=paper_id)
                db.add(row)
            destination.parent.mkdir(parents=True, exist_ok=True)
            destination.write_bytes(data)
            row.path = destination.relative_to(data_dir).as_posix()
            row.name = safe_name
            row.media_type = normalized_media
            row.size = len(data)
            row.uploaded_at = core.naive_utc(core.current_time())
            row.uploaded_by_id = user.id
            core.audit(
                db,
                action="paper.file_attached",
                posting=posting,
                actor=core.actor_for(db, user),
                name=safe_name,
                size=len(data),
                replaced=old_path is not None,
            )
    except BaseException:
        # A partially written or uncommitted file never outlives its failed write.
        destination.unlink(missing_ok=True)
        raise
    if old_path is not None:
        _stored_path(old_path, paper_id).unlink(missing_ok=True)
    return get_paper(db, paper_id)


def resolve_file(db: Session, paper_id: int) -> tuple[ArmoryPaperFile, Path]:
    row = db.get(ArmoryPaperFile, paper_id)
    if row is None:
        raise core.not_found("paper_file")
    path = _stored_path(row.path, paper_id)
    if not path.is_file():
        raise core.not_found("paper_file")
    return row, path
