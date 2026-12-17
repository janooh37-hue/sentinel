"""Review scans without persisting OCR text. File each confirmed renewal independently."""

from __future__ import annotations

import hashlib
import re
from datetime import date
from pathlib import Path

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.api.errors import AppError, ConflictError, ValidationFailedError
from app.core.clock import organization_today
from app.core.constants import ALLOWED_DOC_EXTS
from app.core.extraction.ocr import InvalidImageError, OcrTimeoutError, OcrUnavailableError
from app.core.extraction.renewal_fields import ConflictingIdentityError
from app.core.extraction.types import DocType as ScanType
from app.core.extraction.types import Extraction
from app.core.uploads import has_signature
from app.db.models import Employee
from app.db.repos._locking import begin_immediate_if_idle
from app.schemas.employee import WORKING_STATUSES
from app.schemas.expiry import ExpiryReview
from app.schemas.vault_file import VaultEntry
from app.services import vault_service
from app.services.expiry_service import DocType
from app.services.passport_ocr_service import MRZ_AUTOWRITE_CONFIDENCE
from app.services.renewal_scan import ScannerBusyError, read_renewal


def _fingerprint(
    employee_id: str, kind: DocType, previous: date, filename: str, data: bytes
) -> str:
    ext = Path(filename).suffix.lower()
    if (
        len(data) > vault_service.MAX_UPLOAD_BYTES
        or ext not in ALLOWED_DOC_EXTS
        or not has_signature(ext, data)
    ):
        raise ValidationFailedError("RENEWAL_FILE", "Expected a PDF, JPEG or PNG up to 25 MiB.")
    # Detect changed files or mixed-up review rows, not a substitute for authorization.
    digest = hashlib.sha256(f"{employee_id}:{kind}:{previous}:{filename}\0".encode())
    digest.update(data)
    return digest.hexdigest()


def _review_digest(fingerprint: str, employee: Employee, kind: DocType, scanned_id: str) -> str:
    # Bind the identity checked at review, not unrelated edits or the other document.
    number = employee.passport_no if kind == "passport" else employee.uae_id_no
    identity = f"{employee.created_at}:{employee.dob}:{number or ''}:{scanned_id}"
    return hashlib.sha256(f"{fingerprint}:{identity}".encode()).hexdigest()


def _check_passport_owner(db: Session, employee_id: str, number: str) -> None:
    owner = db.scalar(
        select(Employee.id).where(
            Employee.id != employee_id, func.upper(func.trim(Employee.passport_no)) == number
        )
    )
    if owner is not None:
        raise ValidationFailedError("RENEWAL_IDENTITY", "Number belongs to another employee.")


def _id_digits(number: str | None) -> str:
    return (number or "").replace("-", "").replace(" ", "")


def _check_id_owner(db: Session, employee_id: str, number: str) -> None:
    if not number:
        return
    stored = func.replace(func.replace(Employee.uae_id_no, "-", ""), " ", "")
    owner = db.scalar(select(Employee.id).where(Employee.id != employee_id, stored == number))
    if owner is not None:
        raise ValidationFailedError("RENEWAL_IDENTITY", "Number belongs to another employee.")


def _extract(data: bytes, kind: DocType) -> Extraction:
    try:
        return read_renewal(data, kind)
    except ScannerBusyError as exc:
        raise AppError("RENEWAL_BUSY", "All scan workers are busy.", http_status=503) from exc
    except (OcrTimeoutError, OcrUnavailableError) as exc:
        raise AppError("RENEWAL_INCOMPLETE", "Scan did not finish.", http_status=503) from exc
    except ConflictingIdentityError as exc:
        raise ValidationFailedError("RENEWAL_IDENTITY", "Conflicting identities.") from exc
    except InvalidImageError as exc:
        raise ValidationFailedError("RENEWAL_FILE", "Unreadable document.") from exc


def _target(db: Session, employee_id: str, kind: DocType, previous: date, today: date) -> Employee:
    employee = db.get(Employee, employee_id, populate_existing=True)
    if (
        employee is None
        or employee.status not in WORKING_STATUSES
        or previous >= today
        or (employee.passport_expiry if kind == "passport" else employee.uae_id_expiry) != previous
    ):
        raise ConflictError("RENEWAL_STALE", "The expired document is no longer current.")
    return employee


def review(
    db: Session, employee_id: str, kind: DocType, previous: date, filename: str, data: bytes
) -> ExpiryReview:
    digest = _fingerprint(employee_id, kind, previous, filename, data)
    today = organization_today()
    employee = _target(db, employee_id, kind, previous, today)
    scan = _extract(data, kind)
    expected = ScanType.PASSPORT if kind == "passport" else ScanType.EMIRATES_ID
    if scan.doc_type not in (expected, ScanType.UNKNOWN):
        raise ValidationFailedError("RENEWAL_KIND", "The scan does not match the folder type.")
    dob = scan.field("dob")
    number = scan.field(f"{kind}_no")
    if dob and employee.dob and dob.value != employee.dob.isoformat():
        raise ValidationFailedError("RENEWAL_IDENTITY", "Date of birth does not match.")
    passport_no = None
    scanned_id = ""
    if number and number.value and kind == "passport":
        _check_passport_owner(db, employee_id, number.value)
        if number.confidence >= MRZ_AUTOWRITE_CONFIDENCE:
            passport_no = number.value
    elif kind == "uae_id":
        stored_id = _id_digits(employee.uae_id_no)
        scanned_id = _id_digits(number.value if number else None)
        if stored_id and scanned_id and stored_id != scanned_id:
            raise ValidationFailedError("RENEWAL_IDENTITY", "Emirates ID does not match.")
        _check_id_owner(db, employee_id, stored_id or scanned_id)
        if stored_id:
            scanned_id = ""
    field = scan.field("expiry")
    expiry = date.fromisoformat(field.value) if field and field.confidence >= 0.9 else None
    return ExpiryReview(
        expiry=expiry,
        passport_no=passport_no,
        today=today,
        digest=_review_digest(digest, employee, kind, scanned_id),
    )


def renew(
    db: Session,
    employee_id: str,
    kind: DocType,
    previous: date,
    expiry: date,
    digest: str,
    filename: str,
    data: bytes,
    *,
    passport_no: str | None,
) -> VaultEntry:
    fingerprint = _fingerprint(employee_id, kind, previous, filename, data)
    scanned_id = ""
    if kind == "uae_id":
        # Only a missing record number needs another read. Do not send the ID to the browser.
        target = _target(db, employee_id, kind, previous, organization_today())
        if not _id_digits(target.uae_id_no):
            field = _extract(data, kind).field("uae_id_no")
            scanned_id = _id_digits(field.value if field else None)
    # Serialize with G-number corrections and other renewals, never with OCR.
    begin_immediate_if_idle(db)
    entry = None
    try:
        today = organization_today()
        employee = _target(db, employee_id, kind, previous, today)
        if digest != _review_digest(fingerprint, employee, kind, scanned_id):
            raise ConflictError("RENEWAL_CHANGED", "Review the changed file or record again.")
        if expiry <= today:
            raise ValidationFailedError("RENEWAL_DATE", "A future expiry date is required.")
        if kind == "passport":
            number = (passport_no or "").strip()
            if not re.fullmatch(r"[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*", number):
                raise ValidationFailedError("RENEWAL_NUMBER", "Enter the renewed passport number.")
            number = number.upper()
            _check_passport_owner(db, employee_id, number)
            # As in employee edits, an operator-confirmed number is manual, not an OCR auto-write.
            employee.passport_no = number
            employee.passport_no_source = "manual"
            employee.passport_expiry = expiry
        else:
            if passport_no is not None:
                raise ValidationFailedError(
                    "RENEWAL_KIND", "Unexpected passport number for Emirates ID."
                )
            _check_id_owner(db, employee_id, _id_digits(employee.uae_id_no) or scanned_id)
            employee.uae_id_expiry = expiry
        db.flush()
        entry = vault_service.save_upload(employee_id, kind, filename, data)
        db.commit()
    except Exception:
        # Only the exclusively created file belongs to this attempt, never its namesake.
        try:
            if entry is not None:
                vault_service.resolve_file(employee_id, kind, entry.filename).unlink()
        finally:
            db.rollback()
        raise
    return entry
