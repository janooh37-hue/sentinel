"""Current leave form evidence for the report, never private register notes."""

from collections.abc import Sequence
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import cast

from sqlalchemy import Select, exists, func, select
from sqlalchemy.orm import Session, aliased

from app.api.errors import AppError, ValidationFailedError
from app.core.leave_lifecycle import parse_permit_hours
from app.core.pdf_merge import PdfPackageSourceError, build_pdf_package
from app.db.models import Book, BookVersion, Document, Leave, User
from app.schemas.book import GenerateAttachmentSpec
from app.schemas.leave import LeaveReportFiles, LeaveReportPaper
from app.services import book_service, document_service, perm_service

_PERMITS = {"Leave Permit Form", "Administrative Leave Form"}


def _current_papers(
    db: Session, user: User, leave_ids: Sequence[int]
) -> Select[int | None, int, int, str, str, str, bool]:
    # Match leave_owner in bulk. Select the owner BEFORE filtering visibility:
    # a hidden reissue must never resurrect the previous record's reason.
    # A return form is a distinct document, not a replacement for the request.
    later = aliased(BookVersion)
    latest = (
        select(func.max(Document.id))
        .join(BookVersion, BookVersion.document_id == Document.id)
        .join(Book, Book.id == BookVersion.book_id)
        .join(Leave, Leave.id == Document.leave_id)
        .where(
            Document.leave_id.in_(leave_ids),
            Leave.deleted_at.is_(None),
            Document.employee_id == Leave.employee_id,
            Document.role == "primary",
            Document.ref_number != "DRAFT",
            Book.deleted_at.is_(None),
            Book.voided_at.is_(None),
            ~exists().where(
                later.book_id == BookVersion.book_id, later.version_no > BookVersion.version_no
            ),
        )
        .group_by(Document.leave_id, Document.template_id == "Duty Resumption Form")
        .correlate(None)
    )
    return (
        select(
            Document.leave_id,
            Document.id,
            Book.id,
            Document.ref_number,
            Document.template_id,
            BookVersion.fields["leave_reason"].as_string(),
            Document.pdf_path.is_not(None) | BookVersion.signed_pdf_path.is_not(None),
        )
        .join(BookVersion, BookVersion.document_id == Document.id)
        .join(Book, Book.id == BookVersion.book_id)
        .where(
            Document.id.in_(latest),
            Book.deleted_at.is_(None),
            Book.voided_at.is_(None),
            ~exists().where(
                later.book_id == BookVersion.book_id, later.version_no > BookVersion.version_no
            ),
            book_service.full_read_access_clause(db, user),
        )
        .order_by(Document.id)
    )


def permit_hours(db: Session, user: User, leave_ids: Sequence[int]) -> dict[int, float]:
    """Duration belongs to the current readable permit, not to the Leave row."""
    if not leave_ids:
        return {}
    query = (
        _current_papers(db, user, leave_ids)
        .where(Document.template_id == "Leave Permit Form")
        .with_only_columns(Document.leave_id, BookVersion.fields["duration_hours"])
    )
    result: dict[int, float] = {}
    for leave_id, value in db.execute(query):
        hours = parse_permit_hours(value)
        if leave_id is not None and hours is not None:
            result[cast(int, leave_id)] = float(hours)
    return result


def papers(db: Session, user: User, rows: Sequence[Leave]) -> dict[int, list[LeaveReportPaper]]:
    if not rows:
        return {}
    result: dict[int, list[LeaveReportPaper]] = {}
    query = _current_papers(db, user, [row.id for row in rows])
    for leave_id, doc_id, _, ref, template, reason, has_pdf in db.execute(query):
        if leave_id is None:
            continue
        result.setdefault(leave_id, []).append(
            LeaveReportPaper(
                document_id=doc_id,
                ref=ref,
                has_pdf=has_pdf,
                permit_reason=(reason.strip() or None)
                if template in _PERMITS and isinstance(reason, str)
                else None,
            )
        )
    return result


def sources(db: Session, user: User, files: LeaveReportFiles) -> list[GenerateAttachmentSpec]:
    """Pin the selected form revisions and recheck access for both outputs."""
    if files.attachments and not (
        perm_service.has_capability(db, user, "documents.generate")
        and perm_service.has_capability(db, user, "books.view")
    ):
        raise AppError("FORBIDDEN", "Cannot add report attachments", http_status=403)
    ids = list(dict.fromkeys(files.document_ids))
    if not ids:
        return files.attachments
    leave_ids = list(
        db.scalars(
            select(Document.leave_id).where(Document.id.in_(ids), Document.leave_id.is_not(None))
        )
    )
    current = {
        doc_id: book_id
        for _, doc_id, book_id, *_ in db.execute(
            _current_papers(db, user, [i for i in leave_ids if i is not None])
        )
    }
    if not all(i in current for i in ids):
        raise ValidationFailedError(
            "ATTACHMENT_PDF_MISSING",
            "A leave document changed or is unavailable. Refresh the report.",
        )
    return [
        GenerateAttachmentSpec(source="record_document", book_id=current[i]) for i in ids
    ] + files.attachments


def append_papers(
    db: Session, user: User, pdf: bytes, specs: Sequence[GenerateAttachmentSpec]
) -> bytes:
    resolved = document_service._resolve_attachment_sources(db, specs, record_access_user=user)
    with TemporaryDirectory() as tmp:
        sheet = Path(tmp) / "report.pdf"
        sheet.write_bytes(pdf)
        try:
            return build_pdf_package(sheet, [(p, p.name) for _, p in resolved]).pdf_bytes
        except (FileNotFoundError, PdfPackageSourceError) as exc:
            raise ValidationFailedError(
                "ATTACHMENT_PDF_MISSING", "A report attachment could not be read."
            ) from exc
