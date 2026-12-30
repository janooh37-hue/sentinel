"""The ambient Scan Inbox service — enqueue, drain (OCR + route), file-actions.

Triggers (Phase 1: email attachments) insert ``pending_ocr`` rows via
``enqueue_email_attachment``. A background drain job calls ``drain_pending``,
which OCRs each file behind the shared OCR gate, asks ``scan_triage_service`` for
a decision, and either auto-files (reversible attach) or parks the row for the
operator. ``confirm``/``route_item``/``dismiss``/``undo`` are the operator actions.
"""

from __future__ import annotations

import hashlib
import logging
from datetime import UTC, datetime
from pathlib import Path
from uuid import uuid4

from sqlalchemy import select
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session

from app.api.errors import AppError, NotFoundError, ValidationFailedError
from app.config import get_settings
from app.core.extraction import ocr
from app.core.extraction.dates import parse_date
from app.core.record_lock import record_lock
from app.db.models import Employee, LedgerEntry, ScanInbox, User
from app.services import book_service, perm_service, scan_triage_service, vault_service
from app.services.document_reader import DocumentReader, read_document

log = logging.getLogger(__name__)

SCANNABLE_EXTS = frozenset(
    {".pdf", ".png", ".jpg", ".jpeg", ".tif", ".tiff", ".webp", ".bmp", ".heic"}
)
MAX_OCR_ATTEMPTS = 3
_MODEL_VERSION = "tesseract-v1"

# doctype → vault kind for an employee-doc auto/confirm file.
_VAULT_KIND = {"emirates_id": "uae_id", "passport": "passport", "bank_iban": "other"}
# doctype → which employee expiry column the extracted "expiry" feeds.
_EXPIRY_ATTR = {"emirates_id": "uae_id_expiry", "passport": "passport_expiry"}


def _utcnow() -> datetime:
    return datetime.now(UTC).replace(tzinfo=None)


def _abs(rel_path: str) -> Path:
    return (get_settings().data_dir.resolve() / rel_path).resolve()


# ─────────────────────────── enqueue (trigger faucet) ───────────────────────────


def enqueue_email_attachment(
    db: Session,
    *,
    ledger_entry_id: int | None,
    owner_user_id: int | None,
    rel_path: str,
    filename: str,
    data: bytes,
    is_inline: bool,
) -> ScanInbox | None:
    """Insert a ``pending_ocr`` row for one email attachment, or return None if it
    shouldn't be scanned (inline signature image, non-document extension, or a
    duplicate already queued). Does NOT OCR — that's the drain's job."""
    if is_inline:
        return None
    if Path(filename).suffix.lower() not in SCANNABLE_EXTS:
        return None
    content_hash = hashlib.sha256(data).hexdigest()
    dup = db.execute(
        select(ScanInbox.id)
        .where(
            ScanInbox.content_hash == content_hash,
            ScanInbox.owner_user_id.is_(None)
            if owner_user_id is None
            else ScanInbox.owner_user_id == owner_user_id,
        )
        .limit(1)
    ).first()
    if dup is not None:
        return None
    row = ScanInbox(
        source="email_attachment",
        owner_user_id=owner_user_id,
        ledger_entry_id=ledger_entry_id,
        file_path=rel_path,
        filename=filename,
        content_hash=content_hash,
        state="pending_ocr",
    )
    db.add(row)
    db.flush()  # caller commits within its own transaction
    return row


# ─────────────────────────────── drain (OCR + route) ───────────────────────────


def drain_pending(db: Session, *, limit: int = 20, reader: DocumentReader | None = None) -> int:
    """OCR + route a batch of ``pending_ocr`` rows. Returns the number processed."""
    rows = list(
        db.execute(
            select(ScanInbox)
            .where(ScanInbox.state == "pending_ocr")
            .where(ScanInbox.attempts < MAX_OCR_ATTEMPTS)
            .order_by(ScanInbox.id)
            .limit(limit)
        ).scalars()
    )
    document_reader = read_document if reader is None else reader
    for item in rows:
        _process_one(db, item, reader=document_reader)
    return len(rows)


def _process_one(db: Session, item: ScanInbox, *, reader: DocumentReader) -> None:
    item.attempts += 1
    try:
        raw = abs_file_path(item).read_bytes()
    except NotFoundError as exc:
        item.state = "error"
        item.error_detail = str(exc)[:512]
        db.commit()
        return
    except OSError:
        item.state = "error"
        item.error_detail = "file missing on disk"
        db.commit()
        return

    employees = list(db.execute(select(Employee)).scalars())
    # An owned item lands in that user's triage list, so it may only propose
    # Records the owner can open; owner-less items keep the system view.
    owner = db.get(User, item.owner_user_id) if item.owner_user_id is not None else None
    try:
        classification = scan_triage_service.classify(
            raw, db=db, employees=employees, reader=reader, user=owner
        )
    except ocr.InvalidImageError as exc:
        item.state = "error"
        item.error_detail = str(exc)[:512]
        db.commit()
        return
    read = classification.read
    if read.text_source == "unavailable" and not read.qr_refs and not read.codes:
        if item.attempts >= MAX_OCR_ATTEMPTS:
            item.state = "error"
            item.error_detail = "OCR unavailable"
        db.commit()
        return
    decision = scan_triage_service.project_inbox(classification)
    item.document_type = decision.document_type
    item.fields = decision.fields or {}
    item.candidates = [
        {
            "employee_id": candidate.employee_id,
            "name_en": candidate.name_en,
            "name_ar": candidate.name_ar,
            "score": candidate.score,
        }
        for candidate in decision.candidates
    ]
    item.raw_text = read.text
    item.confidence = decision.confidence
    item.qr_refs = list(dict.fromkeys((*read.qr_refs, *(code.ref for code in read.codes))))
    item.proposed_route = decision.proposed_route
    item.proposed_book_id = decision.proposed_book_id
    item.proposed_ref = decision.proposed_ref
    item.proposed_employee_id = decision.proposed_employee_id
    item.match_score = decision.match_score
    item.confidence_tier = decision.tier
    item.model_version = _MODEL_VERSION

    if decision.tier == "auto" and _already_filed(db, item):
        item.state = "awaiting_confirmation"
    elif decision.tier == "auto":
        try:
            _apply_file(db, item, user=None, require_undoable=True)
            item.state = "auto_filed"
            item.resolution = "auto_filed"
            item.resolved_at = _utcnow()
        except OperationalError:  # lock timeout: abort, retry on the next drain
            raise
        except Exception as exc:  # auto-file failed → fall back to confirm
            log.warning("scan-inbox auto-file failed for %d: %s", item.id, exc)
            item.state = "awaiting_confirmation"
            item.error_detail = str(exc)[:512]
    elif decision.tier == "confirm":
        item.state = "awaiting_confirmation"
    else:
        item.state = "unrouted"
    db.commit()


def park_scan_back(
    db: Session,
    *,
    filename: str,
    data: bytes,
    user: User,
    classification: scan_triage_service.ClassificationResult,
    ref_number: str,
) -> ScanInbox:
    """Persist a decoded scan-back upload for operator confirmation."""
    decision = scan_triage_service.project_inbox(classification)
    safe_name = Path(filename).name or "scan"
    suffix = Path(safe_name).suffix.lower() or (".pdf" if data.startswith(b"%PDF") else ".bin")
    root = get_settings().data_dir.resolve()
    directory = root / "scan_inbox"
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / f"{uuid4().hex}{suffix}"
    path.write_bytes(data)
    row = ScanInbox(
        source="scan_back",
        owner_user_id=user.id,
        file_path=path.relative_to(root).as_posix(),
        filename=safe_name,
        content_hash=hashlib.sha256(data).hexdigest(),
        state="awaiting_confirmation",
        document_type="returned_form",
        fields=decision.fields,
        raw_text=classification.read.text,
        confidence=0.7,
        qr_refs=list(dict.fromkeys((*classification.read.qr_refs, ref_number))),
        proposed_route=decision.proposed_route,
        proposed_book_id=decision.proposed_book_id,
        proposed_ref=decision.proposed_ref or ref_number,
        confidence_tier="confirm",
        model_version=_MODEL_VERSION,
    )
    db.add(row)
    try:
        db.commit()
    except Exception:
        path.unlink(missing_ok=True)
        raise
    return row


def auto_file_email_reply(db: Session, *, ledger_entry_id: int, book_id: int) -> list[ScanInbox]:
    """File a Threaded reply confirmation's attachments onto ``book_id``.

    A Message-ID thread match plus a real attachment is stronger evidence than OCR
    triage, so the rows the email ingest already queued for this ledger entry are
    retagged ``email_reply_match``, routed to the book, and filed directly. A row
    that cannot be filed parks as ``awaiting_confirmation`` for the operator — the
    same fallback ``_process_one`` uses when an auto-file fails. Enqueue deduplicates
    per owner; automatic filing checks the shared destination across owners.
    """
    from app.services import email_service

    entry = db.get(LedgerEntry, ledger_entry_id, populate_existing=True)
    if entry is None:
        return []
    matched_book = email_service._thread_matched_book(db, entry)
    if matched_book is None or matched_book.id != book_id:
        return []
    rows = list(
        db.execute(
            select(ScanInbox).where(
                ScanInbox.ledger_entry_id == ledger_entry_id,
                ScanInbox.state == "pending_ocr",
                ScanInbox.owner_user_id == entry.owner_user_id,
            )
        ).scalars()
    )
    for item in rows:
        item.source = "email_reply_match"
        item.document_type = "returned_form"
        item.proposed_route = "book_attach"
        item.proposed_book_id = book_id
        item.confidence = 1.0
        item.confidence_tier = "auto"
        item.model_version = _MODEL_VERSION
        if _already_filed(db, item):
            item.state = "awaiting_confirmation"
            continue
        try:
            _apply_file(db, item, user=None)
            item.state = "auto_filed"
            item.resolution = "auto_filed"
            item.resolved_at = _utcnow()
        except OperationalError:  # lock timeout: abort, retry on the next filing
            raise
        except Exception as exc:  # file failed → operator decides
            log.warning("scan-inbox reply auto-file failed for %d: %s", item.id, exc)
            item.state = "awaiting_confirmation"
            item.error_detail = str(exc)[:512]
    db.commit()
    return rows


# ─────────────────────────────── file actions ──────────────────────────────────


def _already_filed(db: Session, item: ScanInbox) -> bool:
    """Leave a second copy for operator review, without sharing an undo token."""
    if not item.content_hash:
        return False
    target = (
        ScanInbox.proposed_book_id == item.proposed_book_id
        if item.proposed_route == "book_attach"
        else ScanInbox.proposed_employee_id == item.proposed_employee_id
    )
    filed_id = db.scalar(
        select(ScanInbox.id)
        .where(
            ScanInbox.content_hash == item.content_hash,
            ScanInbox.state.in_(("auto_filed", "filed")),
            ScanInbox.proposed_route == item.proposed_route,
            target,
        )
        .limit(1)
    )
    return filed_id is not None


def _apply_file(
    db: Session, item: ScanInbox, *, user: User | None, require_undoable: bool = False
) -> None:
    """Perform the reversible attach for ``item`` and stash an undo token.

    ``require_undoable=True`` is set by the AUTO drain path: every auto-filed item
    must carry an undo token so the operator can reverse it.  The OPERATOR paths
    (confirm / route_item) pass the default ``False`` because the operator is
    explicitly authorising the action — a scan-back flip (awaiting_scan book) is a
    valid, intended outcome there even though it isn't undoable via detach_attachment.
    """
    raw = abs_file_path(item).read_bytes()
    if item.proposed_route == "book_attach" and item.proposed_book_id is not None:
        if user is not None:
            # Operator filing: the target must be a Record they can open
            # (hidden Records 404 exactly like a missing one).
            book_service.resolve_book_read_access(
                db, user, book_service.get_book(db, item.proposed_book_id)
            )
        with record_lock("book", item.proposed_book_id):
            book = book_service.add_attachment(
                db, item.proposed_book_id, item.filename, raw, user=user
            )
        if book.attachment_paths:
            # Plain-append success path: a new path was added, so we can undo it.
            item.undo_token = f"book:{item.proposed_book_id}:{book.attachment_paths[-1]}"
        else:
            # add_attachment took the scan-back flip branch (awaiting_scan book):
            # it wrote to signed_pdf_path / flipped approval_state → "approved" and
            # committed.  attachment_paths is unchanged, so there is no detach-based
            # undo path.
            #
            # AUTO path: the triage engine is supposed to route awaiting_scan books
            # to tier="confirm", not "auto".  If one slipped through, refuse it here
            # so _process_one's except falls back to awaiting_confirmation rather than
            # silently producing an un-undoable auto_filed item.
            #
            # OPERATOR path (confirm / route_item): the flip IS the intended,
            # operator-authorised outcome.  Accept it and clear the token (a flip is
            # not reversible via detach_attachment, and that is fine).
            if require_undoable:
                raise ValidationFailedError(
                    "SCAN_BOOK_ATTACH_FAILED",
                    "Book attachment did not append a path (awaiting-scan book?)",
                )
            item.undo_token = None  # flip succeeded; operator path — not undoable
    elif item.proposed_route == "employee_doc" and item.proposed_employee_id is not None:
        kind = _VAULT_KIND.get(item.document_type or "", "other")
        vf = vault_service.import_bytes(
            db,
            employee_id=item.proposed_employee_id,
            kind=kind,
            filename=item.filename,
            data=raw,
        )
        item.undo_token = f"vault:{vf.id}"
        _capture_expiry(db, item)
    else:
        raise ValidationFailedError("SCAN_NO_ROUTE", "No fileable route for this item")


def _capture_expiry(db: Session, item: ScanInbox) -> None:
    """Feed an extracted ID/passport expiry into the employee's expiry column."""
    attr = _EXPIRY_ATTR.get(item.document_type or "")
    raw_value = (item.fields or {}).get("expiry")
    if not attr or not raw_value or item.proposed_employee_id is None:
        return
    parsed = parse_date(raw_value)
    if parsed is None:
        return
    emp = db.get(Employee, item.proposed_employee_id)
    if emp is not None:
        setattr(emp, attr, parsed)
        db.flush()  # caller commits atomically; don't prematurely commit mid-_apply_file


def _check_owner(item: ScanInbox, user: User | None) -> None:
    """Raise NotFoundError (not Forbidden) if ``user`` does not own ``item``.

    Items with ``owner_user_id is None`` are accessible to all
    (system-generated items have no owner).  Raising NotFound avoids
    leaking the existence of other users' items.
    """
    if item.owner_user_id is not None and item.owner_user_id != getattr(user, "id", None):
        raise NotFoundError("SCAN_ITEM_NOT_FOUND", f"No scan-inbox item {item.id}")


def _require_capability(db: Session, user: User, capability: str) -> None:
    if not perm_service.has_capability(db, user, capability):
        raise AppError(
            "FORBIDDEN",
            f"Missing capability: {capability}",
            http_status=403,
            details={"capability": capability},
        )


def _require_target_access(
    db: Session, user: User | None, route: str | None, book_id: int | None
) -> None:
    """Authorize ``user`` against the filing *target*, not just ``documents.scan``.

    Mirrors the direct routes: a book target needs ``books.edit`` plus write access
    to that book (``POST /books/{id}/attachments``); an employee target needs
    ``employees.vault.manage`` (the employee vault routes). Operator paths only —
    the actorless auto-drain is the system acting on its own match.
    """
    if user is None:
        raise AppError("FORBIDDEN", "An authenticated actor is required.", http_status=403)
    if route == "book_attach" and book_id is not None:
        _require_capability(db, user, "books.edit")
        book_service.require_full_book_access(
            db, user, book_service.get_book(db, book_id), write=True
        )
    elif route == "employee_doc":
        _require_capability(db, user, "employees.vault.manage")


def confirm(db: Session, item_id: int, *, user: User | None) -> ScanInbox:
    """Accept the proposed destination and file it."""
    item = _get(db, item_id)
    _check_owner(item, user)
    if item.state not in {"awaiting_confirmation", "unrouted"}:
        raise ValidationFailedError("SCAN_BAD_STATE", f"Cannot confirm in state {item.state}")
    _require_target_access(db, user, item.proposed_route, item.proposed_book_id)
    _apply_file(db, item, user=user)
    _resolve(item, user, "filed")
    item.state = "filed"
    db.commit()
    return item


def route_item(
    db: Session,
    item_id: int,
    *,
    user: User | None,
    employee_id: str | None = None,
    book_id: int | None = None,
) -> ScanInbox:
    """Operator overrides the destination, then files."""
    item = _get(db, item_id)
    _check_owner(item, user)
    if item.state not in {"awaiting_confirmation", "unrouted"}:
        raise ValidationFailedError("SCAN_BAD_STATE", f"Cannot route in state {item.state}")
    abs_file_path(item)  # validate before staging a new proposed destination
    if book_id is not None:
        _require_target_access(db, user, "book_attach", book_id)
        item.proposed_route = "book_attach"
        item.proposed_book_id = book_id
    elif employee_id is not None:
        _require_target_access(db, user, "employee_doc", None)
        item.proposed_route = "employee_doc"
        item.proposed_employee_id = employee_id
    else:
        raise ValidationFailedError("SCAN_NO_TARGET", "Provide employee_id or book_id")
    _apply_file(db, item, user=user)
    _resolve(item, user, "filed")
    item.state = "filed"
    db.commit()
    return item


def dismiss(db: Session, item_id: int, *, user: User | None) -> ScanInbox:
    item = _get(db, item_id)
    _check_owner(item, user)
    _resolve(item, user, "dismissed")
    item.state = "dismissed"
    db.commit()
    return item


def undo(db: Session, item_id: int, *, user: User | None) -> ScanInbox:
    """Reverse an auto_filed attach using the undo token.

    ``filed`` (operator-confirmed) is a terminal state and cannot be undone.
    Only ``auto_filed`` (reversible background action) is eligible.
    """
    item = _get(db, item_id)
    _check_owner(item, user)
    if item.state not in {"auto_filed"}:
        raise ValidationFailedError("SCAN_BAD_STATE", f"Cannot undo in state {item.state}")
    parts = (item.undo_token or "").split(":", 2)
    try:
        valid_book = len(parts) == 3 and parts[0] == "book" and bool(parts[2])
        valid_vault = len(parts) == 2 and parts[0] == "vault"
        if not (valid_book or valid_vault):
            raise ValueError("missing undo target")
        target_id = int(parts[1])
        if target_id <= 0:
            raise ValueError("invalid undo target ID")
    except ValueError:
        raise ValidationFailedError(
            "SCAN_BAD_STATE", "Scan item has no valid undo target."
        ) from None
    _require_target_access(
        db, user, "book_attach" if valid_book else "employee_doc", target_id if valid_book else None
    )
    if valid_book:
        with record_lock("book", target_id):
            book_service.detach_attachment(db, target_id, parts[2])
    else:
        vault_service.delete_vault_file(db, target_id)
    item.state = "awaiting_confirmation"
    item.undo_token = None
    item.resolution = None
    item.resolved_at = None
    item.resolved_by = None
    db.commit()
    return item


# ──────────────────────────────── queries ──────────────────────────────────────


def list_items(
    db: Session, *, owner_user_id: int | None, state: str | None = None
) -> list[ScanInbox]:
    stmt = select(ScanInbox).order_by(ScanInbox.created_at.desc())
    if owner_user_id is not None:
        stmt = stmt.where(ScanInbox.owner_user_id == owner_user_id)
    if state is not None:
        stmt = stmt.where(ScanInbox.state == state)
    else:
        stmt = stmt.where(
            ScanInbox.state.in_(["awaiting_confirmation", "unrouted", "auto_filed", "error"])
        )
    return list(db.execute(stmt).scalars())


def counts(db: Session, *, owner_user_id: int | None) -> dict[str, int]:
    out: dict[str, int] = {"awaiting_confirmation": 0, "unrouted": 0}
    stmt = select(ScanInbox.state).where(ScanInbox.state.in_(["awaiting_confirmation", "unrouted"]))
    if owner_user_id is not None:
        stmt = stmt.where(ScanInbox.owner_user_id == owner_user_id)
    for (st,) in db.execute(stmt).all():
        out[st] = out.get(st, 0) + 1
    out["total"] = out["awaiting_confirmation"] + out["unrouted"]
    return out


# ──────────────────────────────── helpers ──────────────────────────────────────


def _get(db: Session, item_id: int) -> ScanInbox:
    item = db.get(ScanInbox, item_id)
    if item is None:
        raise NotFoundError("SCAN_ITEM_NOT_FOUND", f"No scan-inbox item {item_id}")
    return item


def get_item(db: Session, item_id: int, *, user: User | None) -> ScanInbox:
    """Owner-checked fetch for read endpoints (raises NotFoundError on foreign item)."""
    item = _get(db, item_id)
    _check_owner(item, user)
    return item


def abs_file_path(item: ScanInbox) -> Path:
    """Absolute on-disk path of the scanned file (guarded to stay under data_dir)."""
    root = get_settings().data_dir.resolve()
    path = _abs(item.file_path)
    if not path.is_relative_to(root):
        raise NotFoundError(
            "SCAN_FILE_OUTSIDE_ROOT", f"scan file for {item.id} is outside the data root"
        )
    return path


def _resolve(item: ScanInbox, user: User | None, resolution: str) -> None:
    item.resolution = resolution
    item.resolved_at = _utcnow()
    item.resolved_by = getattr(user, "id", None)


__all__ = [
    "MAX_OCR_ATTEMPTS",
    "SCANNABLE_EXTS",
    "abs_file_path",
    "confirm",
    "counts",
    "dismiss",
    "drain_pending",
    "enqueue_email_attachment",
    "get_item",
    "list_items",
    "park_scan_back",
    "route_item",
    "undo",
]
