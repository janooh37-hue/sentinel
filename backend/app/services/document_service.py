"""Document generation orchestration — Phase 04 chunk B.

Pipeline (in order):
  1. Validate employee + template.
  2. Determine output directory (personnel vault vs. global output).
  3. Allocate reference number via RefAllocator persisted through refs_repo.
  4. Apply manager override.
  5. Resolve submitter (optional on every form).
  6. Merge caller-supplied fields into the data dict.
  7. Strip signature paths for hand-sign slots.
  8. Fill template via DocxEngine.
  9. Stamp ref number.
  10. Convert to PDF via process-pool executor.
  11. Persist Document row.
  12. For leave forms — insert Leave row, link Document.leave_id.
  13. For violation form — insert Violation row, link Document.violation_id.
  14. Commit and return GenerationResult.
"""

from __future__ import annotations

import contextlib
import functools
import hashlib
import json
import logging
import shutil
import uuid
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import UTC, date, datetime
from itertools import batched
from pathlib import Path
from typing import Any, Final, Literal, cast

from sqlalchemy import ColumnElement, and_, case, exists, func, not_, or_, select
from sqlalchemy.orm import InstrumentedAttribute, Session, aliased

from app.api.errors import AppError, NotFoundError, ValidationFailedError
from app.config import get_settings as get_settings
from app.core import form_policy, signature_closing
from app.core import signature as signature_core
from app.core.book_text import build_search_text
from app.core.book_text import html_to_text as book_html_to_text
from app.core.classifications import classified_ref, get_classification
from app.core.constants import (
    CLASSIFIED_BOOK_FORMS,
    STAMP_STYLE_HEADER,
    TEMPLATE_FILES,
    VEHICLE_LETTER_FORMS,
)
from app.core.dateutils import excel_date_to_datetime
from app.core.docx_engine import DocxEngine, aztec_corner_for, syncs_general_book_footer
from app.core.docx_render import _arabic_clock, _arabic_weekday
from app.core.form_kind import OTHER_SERVICE_ID, SERVICE_ALIASES, SERVICE_IDS
from app.core.html_text import html_to_text
from app.core.inmate_wings import normalize_wing
from app.core.nationalities import resolve_nationality
from app.core.roles import INMATE_REPORTER_ROLE
from app.core.scoped_roles import is_scoped_role, routes_to_line_manager
from app.core.stationery import (
    STATIONERY_KEY,
    Stationery,
    issued_stationery,
    masters_dir,
    new_stationery,
)
from app.core.vault_manager import Vault
from app.db.models import (
    AuditLog,
    Book,
    BookApprovalStep,
    BookCategory,
    BookRevisionAccess,
    BookVersion,
    Document,
    Employee,
    Leave,
    Manager,
    SignatureArtifactRevision,
    Submitter,
    User,
    Violation,
)
from app.db.repos._locking import begin_immediate_if_idle
from app.db.repos.classified_refs_repo import allocate_classified_serial
from app.db.repos.refs_repo import allocate_ref_with_retry
from app.schemas.book import BookConfidentiality, GenerateAttachmentSpec
from app.schemas.employee import EMPLOYEE_STATUS_RESIGNED, WORKING_STATUSES
from app.schemas.linked_document import LinkedDocumentRead
from app.services import (
    absence_service,
    artifact_service,
    employee_service,
    inmate_violation_whatsapp,
    manager_service,
    notify_format,
)
from app.services._pdf_executor import convert_docx_to_pdf as convert_docx_to_pdf
from app.services.employee_status_history import (
    KIND_CHANGED,
    KIND_SCHEDULED,
    SOURCE_RESIGNATION_LETTER,
    record_status_event,
)

_build_docx_filename = artifact_service.build_docx_filename
_output_dir_for_admin = artifact_service.output_dir_for_admin


log = logging.getLogger(__name__)
_INTERVIEWER_FORMS: Final[frozenset[str]] = frozenset(
    {"Employee Exit Form", "Employee Exit Form – Project or Contract"}  # noqa: RUF001
)

# ---------------------------------------------------------------------------
# Category map — mirrors v3 _stamp_and_record (gssg_manager.pyw line 7778)
# ---------------------------------------------------------------------------

_FORM_CATEGORY: dict[str, str] = {
    "Acknowledgment Form": "GS",
    "Salary Transfer Request": "HR",
    "Salary Deduction Form": "HR",
    "Violation Form": "NAT",
    "Warning Form": "NAT",
    "Employee Clearance Form": "HR",
    "Material Request Form": "SC",
    "Material Request Form (Arabic)": "SC",
    "Leave Application Form": "HR",
    "Passport Release Form": "HR",
    "Duty Resumption Form": "HR",
    "General Book": "GS",
    "Security Permit": "GS",
    "HR Request Form": "HR",
    "Resignation Declaration": "HR",
    "Resignation Letter": "HR",
    "Leave Undertaking": "HR",
    "Leave Permit Form": "HR",
    "Administrative Leave Form": "HR",
    "Passport Release List": "HR",
    "Work ID Release List": "HR",
    "UAE ID Release List": "HR",
    "Report": "GS",  # minted by the Word handoff (word_book_service), always GS
    "Inmate Conduct Violations": "INV",
    "Vehicle Fines": "VF",
    "Vehicle Accident Report": "VA",
    "Vehicle Mileage Log": "GS",
}


def record_category_for_template(template_id: str) -> str:
    """Category persisted on the Book created by a committed generation."""
    return _FORM_CATEGORY.get(template_id, "HR")


def effective_document_service(template_id: str) -> str:
    resolved = SERVICE_ALIASES.get(template_id, template_id)
    return resolved if resolved in SERVICE_IDS else OTHER_SERVICE_ID


def authorize_interactive_generation(
    db: Session,
    user: User,
    template_id: str,
    *,
    classification_code: str | None = None,
) -> None:
    """Authorize interactive publication before rendering or allocating references."""
    from app.services import book_service, perm_service

    for capability, held in (
        ("documents.generate", perm_service.has_capability(db, user, "documents.generate")),
        ("books.view", perm_service.can_open_papers(db, user)),
    ):
        if not held:
            raise AppError(
                "FORBIDDEN",
                f"Missing capability: {capability}",
                http_status=403,
                details={"capability": capability},
            )
    service_id = effective_document_service(template_id)
    book_service.require_record_type_access(
        db,
        user,
        category_id=record_category_for_template(template_id),
        service_id=service_id,
        classification_code=classification_code if service_id == "General Book" else None,
    )


#: Inmate Conduct Violations — the fixed "إجراءات المشرف" bullets, in the order
#: they print. Key = the _fields.json checkbox key. The Arabic copy lives here
#: (not in the docx) so the template stays a layout and the wording has one home.
_INMATE_ACTION_LABELS: tuple[tuple[str, str], ...] = (
    ("action_notified", "تم إبلاغ مدير فرع شؤون النزلاء"),
    ("action_written", "تم كتابة مخالفة مسلكية في حق النزلاء"),
    ("action_transferred", "تم نقل النزيل إلى قسم B وتقييده"),
)

# ---------------------------------------------------------------------------
# inmate_reporter draft/submit field validation (spec: role §5) — the only
# fields this role may write; everything else (manager_id, signature paths,
# ...) is rejected before it reaches here.
# ---------------------------------------------------------------------------

_INMATE_REPORT_FIELD_KEYS: Final[frozenset[str]] = frozenset(
    {
        "report_date",
        "report_time",
        "inmates",
        "violation_details",
        "action_notified",
        "action_written",
        "action_transferred",
        "action_other",
    }
)
_INMATE_REPORT_INMATE_ROW_KEYS: Final[frozenset[str]] = frozenset(
    {"name", "nationality", "wing", "uid", "holding_no"}
)


def validate_inmate_report_fields(fields: dict[str, Any], *, complete: bool) -> dict[str, Any]:
    """Normalize + validate an ``inmate_reporter``'s editable fields.

    Draft (``complete=False``): missing/blank fields and partial inmate rows
    are fine; a *provided* value must still be well-typed/parseable — a
    malformed date/time/row/action raises ``422 INMATE_REPORT_INVALID``
    immediately (single offending ``field`` path).

    Complete (``complete=True``, checked at submit): additionally requires
    date, time, >=1 inmate with a nonblank name and a recognized selectable
    nationality, and nonblank narrative text after ``html_to_text``. Every
    missing/invalid path is collected and raised together as one
    ``422 INMATE_REPORT_INCOMPLETE`` (``fields`` — a list), not fail-fast.

    Returns the normalized fields dict — nationality is stored as the
    resolved ``label_ar`` (matching the picker), wing as its canonical code,
    blank draft cells stay blank rather than becoming a claimed complete row.
    """
    if not isinstance(fields, dict):
        raise ValidationFailedError("INMATE_REPORT_INVALID", "fields must be an object")
    extra = set(fields) - _INMATE_REPORT_FIELD_KEYS
    if extra:
        raise ValidationFailedError(
            "INMATE_REPORT_INVALID",
            "Unknown or forbidden field.",
            field=sorted(extra)[0],
        )

    def _str(value: Any, path: str, *, max_length: int | None = None) -> str:
        if value is not None and not isinstance(value, str):
            raise ValidationFailedError(
                "INMATE_REPORT_INVALID", f"{path} must be a string", field=path
            )
        text = (value or "").strip()
        if max_length is not None and len(text) > max_length:
            raise ValidationFailedError("INMATE_REPORT_INVALID", f"{path} is too long", field=path)
        return text

    def _bool(value: Any, path: str) -> bool:
        if value is not None and not isinstance(value, bool):
            raise ValidationFailedError(
                "INMATE_REPORT_INVALID", f"{path} must be a boolean", field=path
            )
        return bool(value)

    out: dict[str, Any] = {}
    missing: list[str] = []

    date_str = _str(fields.get("report_date"), "report_date")
    if date_str:
        try:
            datetime.strptime(date_str, "%Y-%m-%d")
        except ValueError as exc:
            raise ValidationFailedError(
                "INMATE_REPORT_INVALID",
                "report_date must be an ISO date (YYYY-MM-DD)",
                field="report_date",
            ) from exc
    elif complete:
        missing.append("report_date")
    out["report_date"] = date_str

    time_str = _str(fields.get("report_time"), "report_time")
    if time_str:
        try:
            datetime.strptime(time_str, "%H:%M")
        except ValueError as exc:
            raise ValidationFailedError(
                "INMATE_REPORT_INVALID", "report_time must be HH:MM", field="report_time"
            ) from exc
    elif complete:
        missing.append("report_time")
    out["report_time"] = time_str

    raw_inmates = fields.get("inmates")
    if raw_inmates is None:
        raw_inmates = []
    if not isinstance(raw_inmates, list):
        raise ValidationFailedError(
            "INMATE_REPORT_INVALID", "inmates must be a list", field="inmates"
        )
    rows: list[dict[str, Any]] = []
    for idx, raw_row in enumerate(raw_inmates):
        prefix = f"inmates[{idx}]"
        if not isinstance(raw_row, dict):
            raise ValidationFailedError(
                "INMATE_REPORT_INVALID", "each inmate row must be an object", field=prefix
            )
        row_extra = set(raw_row) - _INMATE_REPORT_INMATE_ROW_KEYS
        if row_extra:
            raise ValidationFailedError(
                "INMATE_REPORT_INVALID",
                "Unknown or forbidden field.",
                field=f"{prefix}.{sorted(row_extra)[0]}",
            )
        name = _str(raw_row.get("name"), f"{prefix}.name", max_length=160)
        uid = _str(raw_row.get("uid"), f"{prefix}.uid", max_length=64)
        holding_no = _str(raw_row.get("holding_no"), f"{prefix}.holding_no", max_length=32)
        nat_raw = _str(raw_row.get("nationality"), f"{prefix}.nationality", max_length=64)
        nationality = ""
        if nat_raw:
            resolved = resolve_nationality(nat_raw)
            if resolved is not None and resolved.selectable:
                nationality = resolved.label_ar
            elif complete:
                missing.append(f"{prefix}.nationality")
        elif complete:
            missing.append(f"{prefix}.nationality")
        raw_wing = raw_row.get("wing")
        if raw_wing is not None and not isinstance(raw_wing, str):
            raise ValidationFailedError(
                "INMATE_REPORT_INVALID", "wing must be a string", field=f"{prefix}.wing"
            )
        try:
            wing = normalize_wing(raw_wing) or ""
        except ValueError as exc:
            raise ValidationFailedError(
                "INMATE_REPORT_INVALID", str(exc), field=f"{prefix}.wing"
            ) from exc
        if complete and not name:
            missing.append(f"{prefix}.name")
        rows.append(
            {
                "name": name,
                "nationality": nationality,
                "wing": wing,
                "uid": uid,
                "holding_no": holding_no,
            }
        )
    if complete and not rows:
        missing.append("inmates")
    out["inmates"] = rows

    raw_details = fields.get("violation_details")
    if raw_details is not None and not isinstance(raw_details, str):
        raise ValidationFailedError(
            "INMATE_REPORT_INVALID", "violation_details must be a string", field="violation_details"
        )
    details = raw_details or ""
    if complete and not html_to_text(details).strip():
        missing.append("violation_details")
    out["violation_details"] = details

    for key in ("action_notified", "action_written", "action_transferred"):
        out[key] = _bool(fields.get(key), key)
    out["action_other"] = _str(fields.get("action_other"), "action_other")

    if missing:
        raise ValidationFailedError(
            "INMATE_REPORT_INCOMPLETE",
            "Complete the required fields before sending.",
            fields=missing,
        )
    return out


# Forms that create a Leave row in the DB
_LEAVE_FORM_IDS: frozenset[str] = frozenset(
    {
        "Leave Application Form",
        "Duty Resumption Form",
        "Passport Release Form",
        "Leave Permit Form",
        "Administrative Leave Form",
    }
)

# Forms that log into the shared Violation records (Warning mirrors Violation)
_VIOLATION_FORM_IDS: frozenset[str] = frozenset({"Violation Form", "Warning Form"})

# Snapshots written before every Submitter form let the submitter sign carry no
# ``submitter_signs`` flag. Their papers were rendered under these rules, and
# approval / leave-date sync must reproduce them unchanged.
_LEGACY_SUBMITTER_SIGN_FORMS: frozenset[str] = frozenset(
    {"Leave Application Form", "Duty Resumption Form"}
)
_LEGACY_SUBMITTER_AUTO_SIGN_FORMS: frozenset[str] = frozenset({"Employee Clearance Form"})

# Reserved ``BookVersion.fields`` key holding a chain/in-app form's generation-time
# signing snapshot (issue date, employee/submitter embed, notify choice).
_SIGNING_KEY = "_signing"

# Key inside that snapshot: the text the paper printed and the hash of the
# template it was printed from. Approval signs from these, not from live rows.
_RENDER_KEY = "render"

# Key inside that snapshot: who signed last, and the name and title printed over
# their signature.
_SIGNED_AS_KEY = "signed_as"

# Chain forms whose ``{{ today }}`` is the manager's signing date, not the
# issue date (the issue date rides ``date``/``request_date``).
_MANAGER_SIGN_DATE_FORMS: frozenset[str] = frozenset(
    {
        "HR Request Form",
        "Passport Release Form",
        "Duty Resumption Form",
        "Leave Application Form",
        "Administrative Leave Form",
    }
)


def inherited_notify_employee(book: Book) -> notify_format.NotifyChoice:
    """Revision saves, previews and approvals use the newest generated snapshot's choice.

    The snapshot stores True/False (operator's explicit switch), None (event
    default, resolved at send time) or "silent" (system suppression). Snapshots
    from before the flag count as an explicit True; records without any snapshot
    never notified revisions ("silent").
    """
    for version in reversed(book.versions):
        snapshot = (version.fields or {}).get(_SIGNING_KEY)
        if isinstance(snapshot, dict):
            choice = snapshot.get("notify_employee", True)
            return choice if choice in (True, False, None, "silent") else True
    return "silent"


def _is_signing_time_input(key: str) -> bool:
    """A template input the snapshot never stores; signing takes it from the live rows.

    Signature images, their size and boldness are signing-time choices, and
    ``body_html`` is the stored ``body`` field again, pasted images included.
    """
    return key.endswith("_sig_path") or key in (
        "sig1_path",
        "sig2_path",
        "_sig_size_mm",
        "_sig_boldness",
        "body_html",
    )


def _template_sha256(template_id: str, stationery: Stationery) -> str:
    path = masters_dir(get_settings().templates_dir, stationery) / TEMPLATE_FILES[template_id]
    return hashlib.sha256(path.read_bytes()).hexdigest()


def freeze_render_inputs(
    template_id: str, data: Mapping[str, Any], stationery: Stationery
) -> dict[str, Any]:
    """The snapshot of a rendered paper: its text inputs and template hash."""
    return {
        "data": {key: value for key, value in data.items() if not _is_signing_time_input(key)},
        "template_sha256": _template_sha256(template_id, stationery),
    }


def replay_render_inputs(
    signing: Mapping[str, Any], data: Mapping[str, Any]
) -> dict[str, Any] | None:
    """The frozen paper with today's signatures, or None without a snapshot.

    ``data`` is what the live rows give now. Only its signing-time inputs and the
    branch manager's approval-time note and date are taken from it.
    """
    render = signing.get(_RENDER_KEY)
    if not isinstance(render, dict):
        return None
    frozen = dict(render["data"])
    frozen.update((key, value) for key, value in data.items() if _is_signing_time_input(key))
    stages = signing.get("stages")
    if isinstance(stages, dict) and "branch_manager" in stages:
        frozen["branch_manager_notes"] = data.get("branch_manager_notes")
        frozen["today"] = data.get("today")
    return frozen


def _has_submitter_picker(template_id: str) -> bool:
    """Whether the form's schema offers a Submitter box."""
    fields = load_fields_meta().get(template_id, {}).get("fields", [])
    return any(field.get("type") == "submitter_picker" for field in fields)


def _submitter_signs_employee_cell(template_id: str, submitter_id: int | None) -> bool:
    """Whether a picked submitter's signature fills the employee cell.

    The submitter is optional on every form with a Submitter box: picked, they
    sign the employee cell on the employee's behalf (no employee signature and
    no ``embed_signature.employee`` opt-in needed); left empty, the employee's
    own signature applies.
    """
    return submitter_id is not None and _has_submitter_picker(template_id)


def _replayed_submitter_signs(
    template_id: str,
    signing: Mapping[str, Any],
    submitter_id: int | None,
    embed_signature: Mapping[str, bool],
) -> bool:
    """The generation-time answer of ``_submitter_signs_employee_cell``, replayed.

    New snapshots record it as ``submitter_signs``; older ones fall back to the
    rules their paper was rendered under.
    """
    if submitter_id is None:
        return False
    recorded = signing.get("submitter_signs")
    if isinstance(recorded, bool):
        return recorded
    if template_id in _LEGACY_SUBMITTER_AUTO_SIGN_FORMS:
        return True
    return template_id in _LEGACY_SUBMITTER_SIGN_FORMS and bool(embed_signature.get("employee"))


_TEMPLATES_DIR = Path(__file__).resolve().parents[2] / "templates"
_FIELDS_JSON = _TEMPLATES_DIR / "_fields.json"

# ---------------------------------------------------------------------------
# Companion-doc rules
# Maps primary template_id → callable(data) → companion template_id | None
# ---------------------------------------------------------------------------

_COMPANION_RULES: dict[str, Callable[[dict[str, Any]], str | None]] = {
    "Resignation Letter": lambda _data: "Resignation Declaration",
    "Leave Application Form": (
        lambda data: (
            "Leave Undertaking" if str(data.get("leave_type", "")).startswith("Annual") else None
        )
    ),
}


@dataclass
class GenerationDocumentResult:
    """Describes a single generated document (primary or companion)."""

    document_id: int
    template_id: str
    role: str  # "primary" | "companion"
    ref_number: str
    docx_path: Path
    pdf_path: Path | None


@dataclass
class GenerationResult:
    submission_id: str
    ref_number: str
    leave_id: int | None
    violation_id: int | None
    documents: list[GenerationDocumentResult] = field(default_factory=list)
    book_id: int | None = None
    #: Days whose recorded absences this leave overwrote (sick/annual only).
    #: Surfaced on the job-status payload so the operator who uploaded the
    #: certificate sees the overwrite announced.
    superseded_absences: list[date] = field(default_factory=list)

    @property
    def document_id(self) -> int:
        """Primary document id (backward-compat helper)."""
        for d in self.documents:
            if d.role == "primary":
                return d.document_id
        return self.documents[0].document_id

    @property
    def docx_path(self) -> Path:
        for d in self.documents:
            if d.role == "primary":
                return d.docx_path
        return self.documents[0].docx_path

    @property
    def pdf_path(self) -> Path | None:
        for d in self.documents:
            if d.role == "primary":
                return d.pdf_path
        return self.documents[0].pdf_path


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def companion_pdf_paths(db: Session, primary: Document) -> list[Path]:
    """Absolute PDF paths of the companions filed under ``primary``'s submission.

    Annual-leave / resignation forms auto-generate a companion (Leave Undertaking,
    Resignation Declaration) as a separate Document sharing the primary's
    ``submission_id``. Its pages are appended onto the primary's served PDF so the
    record shows one merged document, not a second paper. Returns ``[]`` when
    ``primary`` is itself a companion, has no companions, or a companion lacks a
    PDF on disk.
    """
    if primary.role == "companion":
        return []
    rows = (
        db.execute(
            select(Document)
            .where(Document.submission_id == primary.submission_id)
            .where(Document.role == "companion")
            .order_by(Document.id)
        )
        .scalars()
        .all()
    )
    data_dir = get_settings().data_dir
    out: list[Path] = []
    for doc in rows:
        if not doc.pdf_path:
            continue
        p = data_dir / doc.pdf_path
        if p.is_file():
            out.append(p)
    return out


@dataclass(frozen=True, slots=True)
class ResolvedDocumentArtifact:
    """The current/original artifact selection for a download — path,
    media type/extension, and companion PDFs to append (approval-signature-
    placement plan §8.1). Absolute, already containment-checked, already
    confirmed to exist on disk."""

    path: Path
    media_type: str
    ext: str
    companion_paths: tuple[Path, ...]


_DOCX_MEDIA_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"


def _check_contained(path: Path, data_dir: Path) -> Path:
    """Refuse a path that resolves outside *data_dir* — a corrupt/tampered
    DB path (e.g. ``../../etc/passwd``) could otherwise escape. Returns the
    resolved path."""
    resolved_root = data_dir.resolve()
    try:
        resolved = path.resolve()
    except OSError:
        resolved = path
    if resolved_root not in resolved.parents and resolved != resolved_root:
        raise NotFoundError("FILE_NOT_FOUND", f"File not found on disk: {path}")
    return resolved


def resolve_document_artifact(
    db: Session,
    document_id: int,
    *,
    format: Literal["docx", "pdf"],
    original: bool = False,
    version: BookVersion | None = None,
) -> ResolvedDocumentArtifact:
    """The current (or, with ``original=True``, pre-correction/pre-signature)
    artifact for *document_id* — the selection logic behind
    ``GET /documents/{id}/download`` (plan §8.1-8.2), factored out so the
    signature-editor's own current-publication interpretation reuses it.

    Normal chain PDF selection is `Document.pdf_path`'s signed replacement
    (``signed_pdf_path`` once locked); normal auto PDF selection is the
    current generated package (`Document.pdf_path`, already kept in sync by
    a placement correction's own publish step — no divergence to handle
    here). Normal auto DOCX selection prefers the version's ACTIVE retained
    corrected DOCX when a placement correction has landed (`Document.
    docx_path` still holds the pre-correction bytes; the correction owns a
    separate retained copy). ``original=True`` for an auto-corrected record
    prefers that version's first retained (`revision=1`) published PDF over
    the now-corrected `Document.pdf_path`; for every other record
    ``original=True`` is unchanged — `Document.pdf_path` already IS the
    original.

    Raises the same `NotFoundError`/`AppError` codes the inline logic in
    `download_document` previously raised directly.

    ``version`` is the already-authorized owning revision when the caller has
    one (the download route resolves it through the revision-scoped read gate);
    otherwise the document's own version is looked up. The signed-lock decision
    is made on that revision, never re-derived from a different one.
    """
    from app.services import book_service, signature_placement_service

    row = db.get(Document, document_id)
    if row is None:
        raise NotFoundError(
            "DOCUMENT_NOT_FOUND", f"Document {document_id} not found", id=document_id
        )
    settings = get_settings()
    data_dir = settings.data_dir

    if original:
        if not row.pdf_path:
            raise NotFoundError(
                "PDF_NOT_AVAILABLE",
                f"No PDF rendition exists for document {document_id}",
                id=document_id,
            )
        orig_path = data_dir / row.pdf_path
        version = db.execute(
            select(BookVersion).where(BookVersion.document_id == document_id)
        ).scalar_one_or_none()
        if version is not None:
            initial_row = db.execute(
                select(SignatureArtifactRevision).where(
                    SignatureArtifactRevision.version_id == version.id,
                    SignatureArtifactRevision.revision == 1,
                    SignatureArtifactRevision.source_kind
                    == signature_placement_service.SOURCE_KIND_AUTO_MANAGER,
                )
            ).scalar_one_or_none()
            if initial_row is not None and initial_row.published_pdf_path:
                candidate = data_dir / initial_row.published_pdf_path
                if candidate.is_file():
                    orig_path = candidate
        orig_path = _check_contained(orig_path, data_dir)
        if not orig_path.is_file():
            raise NotFoundError(
                "FILE_NOT_FOUND",
                f"File not found on disk for document {document_id}",
                id=document_id,
            )
        comp_paths = () if row.base_pdf_path else tuple(companion_pdf_paths(db, row))
        return ResolvedDocumentArtifact(
            path=orig_path, media_type="application/pdf", ext=".pdf", companion_paths=comp_paths
        )

    docx_path = row.docx_path
    if format == "docx" and not docx_path:
        raise NotFoundError(
            "DOCX_NOT_AVAILABLE",
            f"No editable DOCX exists for document {document_id}",
            id=document_id,
        )

    if version is None:
        version = db.scalars(
            select(BookVersion).where(BookVersion.document_id == document_id)
        ).first()
    locked, signed_rel = (
        book_service.is_document_signed_locked(db, version)
        if version is not None
        else (False, None)
    )
    merge_companions = False
    if locked and signed_rel is not None:
        if format == "docx":
            raise AppError(
                "DOCX_LOCKED_AFTER_SIGNING",
                "This document is signed; the editable DOCX is locked",
                http_status=403,
            )
        file_path = data_dir / signed_rel
        if signed_rel.lower().endswith(".docx"):
            media_type, ext = _DOCX_MEDIA_TYPE, ".docx"
        else:
            media_type, ext = "application/pdf", ".pdf"
    elif format == "pdf" and row.pdf_path:
        file_path = data_dir / row.pdf_path
        media_type, ext = "application/pdf", ".pdf"
        merge_companions = not bool(row.base_pdf_path)
    elif format == "pdf":
        raise NotFoundError(
            "PDF_NOT_AVAILABLE",
            f"No PDF rendition exists for document {document_id}",
            id=document_id,
        )
    else:
        assert docx_path is not None
        file_path = data_dir / docx_path
        media_type, ext = _DOCX_MEDIA_TYPE, ".docx"
        version = db.execute(
            select(BookVersion).where(BookVersion.document_id == document_id)
        ).scalar_one_or_none()
        if version is not None and version.signature_revision > 0:
            active_row = db.execute(
                select(SignatureArtifactRevision).where(
                    SignatureArtifactRevision.version_id == version.id,
                    SignatureArtifactRevision.revision == version.signature_revision,
                )
            ).scalar_one_or_none()
            if active_row is not None:
                candidate = data_dir / active_row.docx_path
                if candidate.is_file():
                    file_path = candidate

    file_path = _check_contained(file_path, data_dir)
    if not file_path.is_file():
        raise NotFoundError(
            "FILE_NOT_FOUND",
            f"File not found on disk for document {document_id}",
            id=document_id,
        )
    comp_paths = tuple(companion_pdf_paths(db, row)) if merge_companions else ()
    return ResolvedDocumentArtifact(
        path=file_path, media_type=media_type, ext=ext, companion_paths=comp_paths
    )


def _record_pending_resignation(
    db: Session,
    employee: Employee | None,
    fields: dict[str, Any],
    *,
    today: date | None = None,
    actor_user_id: int | None = None,
) -> None:
    """Record where a Resignation Letter's subject is headed.

    A resignation dated in the FUTURE keeps the employee working (Active or
    Loaned) through their notice period — they are still on duty — and stores the target in
    ``pending_status`` for the daily flip job. Dated today or earlier, it is
    applied immediately.

    No-ops when there is no linked employee, no parseable ``resignation_date``,
    or the employee has already departed: a second letter must never rewrite the
    record of someone already Resigned or Terminated.

    The caller invokes this inside ``generate_document``'s transaction, just
    before the terminal commit, so the employee change is atomic with the
    Document insert.
    """
    if employee is None or employee.status not in WORKING_STATUSES:
        return
    from_status = employee.status
    parsed = excel_date_to_datetime(fields.get("resignation_date"))
    if parsed is None:
        return
    effective = parsed.date()
    employee.end_date = effective
    scheduled = effective > (today or date.today())
    if scheduled:
        employee.pending_status = EMPLOYEE_STATUS_RESIGNED
    else:
        # Imported here: duty_service imports this module.
        from app.services import duty_service

        employee.status = EMPLOYEE_STATUS_RESIGNED
        employee.pending_status = None
        duty_service.apply_status_change(
            db, employee=employee, from_status=from_status, actor_user_id=actor_user_id
        )
    # A working employee carries no transfer fields, but a pending Transferred
    # being superseded by the letter must not leave its site behind.
    employee.transfer_site = None
    employee.transfer_return_date = None
    record_status_event(
        db,
        employee.id,
        from_status=from_status,
        to_status=EMPLOYEE_STATUS_RESIGNED,
        effective_date=effective,
        kind=KIND_SCHEDULED if scheduled else KIND_CHANGED,
        source=SOURCE_RESIGNATION_LETTER,
        actor_user_id=actor_user_id,
    )


@functools.cache
def load_fields_meta() -> dict[str, Any]:
    """Return parsed _fields.json (category, fields, …) keyed by template_id."""
    with _FIELDS_JSON.open(encoding="utf-8") as fh:
        return json.load(fh)  # type: ignore[no-any-return]


# Field types whose values are HugeRTE/TinyMCE HTML, not plain text.
_RICH_FIELD_TYPES: frozenset[str] = frozenset({"arabic_rich", "arabic_rich_full"})

# Content-independent anchor for the General Book body. The `{{ body }}` token
# renders this sentinel (instead of the flattened body text) so the
# post-process can locate the anchor paragraph by substring regardless of the
# body's content, clear it, and render the FULL body HTML via `html_to_docx`.
# Wrapped in invisible separators (U+2063) so it never shows if a render path
# ever fails to clear it.
GENERAL_BOOK_BODY_SENTINEL = "⁣GSSG_BODY_ANCHOR⁣"


def _flatten_rich_fields(template_id: str, fields: dict[str, Any]) -> dict[str, Any]:
    """Return a copy of `fields` with any ``arabic_rich``/``arabic_rich_full``
    values flattened from HTML to plain text (see ``html_to_text``)."""
    meta = load_fields_meta().get(template_id, {})
    rich_keys = {f["key"] for f in meta.get("fields", []) if f.get("type") in _RICH_FIELD_TYPES}
    if not rich_keys:
        return fields
    out = dict(fields)
    for key in rich_keys:
        val = out.get(key)
        if isinstance(val, str):
            # The classified papers route their WHOLE body through html_to_docx
            # (narrative formatting + inline runs + real Word tables, in order).
            # Thread the raw HTML as body_html and set the {{ body }} token to a
            # content-independent sentinel so _pp_general_book can locate the
            # anchor paragraph and render the body there. Other templates /
            # other rich keys keep flattening to plain text.
            if template_id in CLASSIFIED_BOOK_FORMS and key == "body":
                out["body_html"] = val
                out[key] = GENERAL_BOOK_BODY_SENTINEL
            else:
                out[key] = html_to_text(val)
    return out


def _parse_date_str(val: Any) -> date:
    """Parse a date value (date, datetime, or string) into a date object."""
    if isinstance(val, date) and not isinstance(val, datetime):
        return val
    if isinstance(val, datetime):
        return val.date()
    for fmt in ("%Y-%m-%d", "%d/%m/%Y", "%d-%m-%Y"):
        try:
            return datetime.strptime(str(val), fmt).date()
        except (ValueError, TypeError):
            pass
    return datetime.now().date()


def _unlink_document_files(doc: Document, data_dir: Path) -> None:
    """Best-effort removal of a document's rendered files (rows are deleted by caller)."""
    _data_dir_resolved = data_dir.resolve()
    for rel in (doc.docx_path, doc.pdf_path):
        if not rel:
            continue
        p = Path(rel)
        if not p.is_absolute():
            p = data_dir / rel
        # Containment check: refuse to unlink paths that resolve outside data_dir
        try:
            resolved = p.resolve()
        except OSError:
            continue
        if _data_dir_resolved not in resolved.parents and resolved != _data_dir_resolved:
            log.warning("Refusing to unlink path outside data_dir: %s", p)
            continue
        with contextlib.suppress(OSError):
            p.unlink(missing_ok=True)


def require_document_record_access(
    db: Session,
    user: User,
    row: Document,
    *,
    expected_version_id: int | None = None,
) -> BookVersion | None:
    """Authorize stored metadata and bytes against their exact owning revision.

    Companions inherit their submission's primary ownership. Standalone
    documents retain the interactive generation and record-type read gates.
    A stale expected revision must never silently resolve to different bytes.
    """
    return _require_owned_document_access(
        db, user, row, document_owning_version(db, row), expected_version_id=expected_version_id
    )


def _require_owned_document_access(
    db: Session,
    user: User,
    row: Document,
    owning_version: BookVersion | None,
    *,
    expected_version_id: int | None = None,
) -> BookVersion | None:
    """``require_document_record_access`` with ownership already resolved."""
    from app.services import book_service, perm_service

    if owning_version is not None:
        if expected_version_id is not None and expected_version_id != owning_version.id:
            raise NotFoundError("DOCUMENT_NOT_FOUND", f"Document {row.id} not found", id=row.id)
        book_service.resolve_book_read_access(
            db, user, owning_version.book, version_id=owning_version.id
        )
        return owning_version
    if is_scoped_role(user) or not perm_service.has_capability(db, user, "documents.generate"):
        raise AppError(
            "FORBIDDEN", "You don't have permission to access this document", http_status=403
        )
    if not perm_service.can_open_papers(db, user) or (
        book_service.own_papers_only(db, user) and row.created_by_user_id != user.id
    ):
        # Unfiled previews are numbered in sequence; Books Ledger alone reaches only its own.
        raise AppError(
            "FORBIDDEN", "You don't have permission to access this document", http_status=403
        )
    book_service.require_record_type_access(
        db,
        user,
        service_id=effective_document_service(row.template_id),
        own=row.created_by_user_id == user.id,
    )
    return None


def document_owning_version(db: Session, row: Document) -> BookVersion | None:
    """Resolve actual ownership, including deleted records and companions."""
    return _document_owning_versions(db, [row]).get(row.id)


def _document_owning_versions(db: Session, rows: Sequence[Document]) -> dict[int, BookVersion]:
    """Batch ``document_owning_version``: each owned Document's exact revision.

    A direct revision wins; a companion without one inherits its submission's
    primary owner. Nothing makes ``book_versions.document_id`` unique, so the
    lowest revision id breaks ties. Unowned Documents are absent.
    """
    direct: dict[int | None, BookVersion] = {}
    for ids in batched({row.id for row in rows}, 900):
        for version in db.scalars(
            select(BookVersion).where(BookVersion.document_id.in_(ids)).order_by(BookVersion.id)
        ):
            direct.setdefault(version.document_id, version)
    orphan_submissions = {
        row.submission_id for row in rows if row.role == "companion" and row.id not in direct
    }
    inherited: dict[str, BookVersion] = {}
    for submission_ids in batched(orphan_submissions, 900):
        for submission_id, version in db.execute(
            select(Document.submission_id, BookVersion)
            .join(Document, Document.id == BookVersion.document_id)
            .where(Document.role == "primary", Document.submission_id.in_(submission_ids))
            .order_by(BookVersion.id)
        ).tuples():
            inherited.setdefault(submission_id, version)
    owners: dict[int, BookVersion] = {}
    for row in rows:
        owner = direct.get(row.id)
        if owner is None and row.role == "companion":
            owner = inherited.get(row.submission_id)
        if owner is not None:
            owners[row.id] = owner
    return owners


def readable_documents(
    db: Session, rows: Iterable[Document], *, user: User | None
) -> list[tuple[Document, BookVersion | None]]:
    """Filter projections with the canonical read gate, before counting/paging.

    ``None`` is reserved for internal callers that deliberately bypass policy.
    Unexpected failures propagate rather than being mistaken for a denial.
    """
    candidates = list(rows)
    owners = _document_owning_versions(db, candidates)
    readable: list[tuple[Document, BookVersion | None]] = []
    for row in candidates:
        version = owners.get(row.id)
        if user is not None:
            try:
                _require_owned_document_access(db, user, row, version)
            except AppError as exc:
                if exc.http_status not in (403, 404):
                    raise
                continue
        readable.append((row, version))
    return readable


def owning_record_id() -> ColumnElement[int | None]:
    """SQL: the owning Record id ``document_owning_version`` resolves to."""
    direct = (
        select(BookVersion.book_id)
        .where(BookVersion.document_id == Document.id)
        .correlate(Document)
        .limit(1)
        .scalar_subquery()
    )
    primary_document = aliased(Document)
    via_primary = (
        select(BookVersion.book_id)
        .join(primary_document, primary_document.id == BookVersion.document_id)
        .where(
            primary_document.role == "primary",
            primary_document.submission_id == Document.submission_id,
        )
        .correlate(Document)
        .limit(1)
        .scalar_subquery()
    )
    return func.coalesce(direct, case((Document.role == "companion", via_primary)))


def _owning_revision_matches(
    condition: Callable[[Any], ColumnElement[bool]],
) -> ColumnElement[bool]:
    """SQL twin of ``document_owning_version``: correlated on ``Document``.

    ``condition`` receives the owning ``BookVersion`` alias; ``Book`` is its
    Record. The alias keeps the policy's own ``BookVersion`` subqueries
    uncorrelated.
    """
    direct_version = aliased(BookVersion)
    owner_version = aliased(BookVersion)
    primary_document = aliased(Document)
    owns_directly = exists(
        select(direct_version.id)
        .where(direct_version.document_id == Document.id)
        .correlate(Document)
    )
    direct = exists(
        select(owner_version.id)
        .join(Book, Book.id == owner_version.book_id)
        .where(owner_version.document_id == Document.id, condition(owner_version))
        .correlate(Document)
    )
    via_primary = exists(
        select(owner_version.id)
        .join(Book, Book.id == owner_version.book_id)
        .join(primary_document, primary_document.id == owner_version.document_id)
        .where(
            primary_document.role == "primary",
            primary_document.submission_id == Document.submission_id,
            condition(owner_version),
        )
        .correlate(Document)
    )
    return or_(direct, and_(Document.role == "companion", not_(owns_directly), via_primary))


def live_record_document_clause(db: Session, user: User | None) -> ColumnElement[bool]:
    """SQL: Documents owned by a live Record that ``user`` may read.

    Mirrors ``require_document_record_access`` for owned Documents: full Record
    access, a retained revision grant, or a pending review of the current
    revision. ``None`` (internal callers) applies ownership only.
    """
    from app.services import book_service

    if user is None:
        return _owning_revision_matches(lambda _version: Book.deleted_at.is_(None))
    full_access = book_service.full_read_access_clause(db, user)
    current_version_id = (
        select(BookVersion.id)
        .where(BookVersion.book_id == Book.id)
        .order_by(BookVersion.version_no.desc())
        .limit(1)
        .scalar_subquery()
    )

    def readable(version: Any) -> ColumnElement[bool]:
        if is_scoped_role(user):
            allowed = and_(full_access, version.id == current_version_id)
        else:
            retained = exists(
                select(BookRevisionAccess.id).where(
                    BookRevisionAccess.version_id == version.id,
                    BookRevisionAccess.user_id == user.id,
                    BookRevisionAccess.revoked_at.is_(None),
                )
            )
            reviewing = and_(
                version.id == current_version_id,
                Book.voided_at.is_(None),
                exists(
                    select(BookApprovalStep.id).where(
                        BookApprovalStep.version_id == version.id,
                        BookApprovalStep.assignee_user_id == user.id,
                        BookApprovalStep.state == "pending",
                        BookApprovalStep.kind.in_(("approver", "reviewer")),
                    )
                ),
            )
            allowed = or_(full_access, retained, reviewing)
        return and_(Book.deleted_at.is_(None), allowed)

    return _owning_revision_matches(readable)


def unreadable_live_record_documents(
    db: Session, expected_book_ids: dict[int, int], *, user: User | None
) -> set[int]:
    """Re-check a page window with the canonical per-document read gate.

    ``expected_book_ids`` maps each Document to the live Record a SQL
    projection linked it to. Returns the ids the exact gate refuses or
    resolves elsewhere; callers drop them and refill the window.
    """
    if not expected_book_ids:
        return set()
    rows = db.scalars(select(Document).where(Document.id.in_(expected_book_ids)))
    confirmed = {
        document.id
        for document, version in readable_documents(db, rows, user=user)
        if version is not None
        and version.book.deleted_at is None
        and version.book_id == expected_book_ids[document.id]
    }
    return set(expected_book_ids) - confirmed


def _linked_documents(
    db: Session,
    fk_column: InstrumentedAttribute[int | None],
    ids: Sequence[int],
    *,
    user: User | None,
) -> dict[int, list[LinkedDocumentRead]]:
    if not ids:
        return {}

    rows = db.scalars(
        select(Document)
        .where(
            fk_column.in_(ids),
            Document.ref_number != "DRAFT",
        )
        .order_by(Document.created_at.asc(), Document.id.asc())
    )
    linked_by_record_id: dict[int, list[LinkedDocumentRead]] = {}
    for document, _ in readable_documents(db, rows, user=user):
        record_id = getattr(document, fk_column.key)
        if record_id is None:
            continue
        linked_by_record_id.setdefault(record_id, []).append(
            LinkedDocumentRead.model_validate(document)
        )
    return linked_by_record_id


def documents_for_leaves(
    db: Session, leave_ids: Sequence[int], *, user: User | None = None
) -> dict[int, list[LinkedDocumentRead]]:
    return _linked_documents(db, Document.leave_id, leave_ids, user=user)


def documents_for_violations(
    db: Session, violation_ids: Sequence[int], *, user: User | None = None
) -> dict[int, list[LinkedDocumentRead]]:
    return _linked_documents(db, Document.violation_id, violation_ids, user=user)


def _purge_superseded_drafts(
    db: Session, *, employee_id: str | None, template_id: str, keep_doc_id: int
) -> None:
    """Delete prior preview-DRAFT documents (rows + files) for the same form.

    Only un-committed previews are removed: ``ref_number == 'DRAFT'`` AND not
    referenced by any book_version. Scoped to the same (employee_id, template_id)
    so unrelated drafts are untouched.
    """
    referenced = select(BookVersion.document_id).where(BookVersion.document_id.is_not(None))
    stmt = select(Document).where(
        Document.ref_number == "DRAFT",
        Document.template_id == template_id,
        Document.id != keep_doc_id,
        Document.id.not_in(referenced),
    )
    stmt = stmt.where(
        Document.employee_id.is_(None)
        if employee_id is None
        else Document.employee_id == employee_id
    )
    data_dir = get_settings().data_dir
    for doc in db.execute(stmt).scalars().all():
        _unlink_document_files(doc, data_dir)
        db.delete(doc)


def _find_duplicate_leave(db: Session, leave_row: Leave) -> Leave | None:
    """Return an existing non-deleted Leave with the same natural key
    (employee, type, exact start/end) as ``leave_row``, or ``None``.

    No time window: a leave re-generated any time later must reuse the existing
    row rather than spawn a duplicate. The retired WF-03 guard only looked back
    2 minutes, so real ~5-minute-apart retries slipped through (audit 2026-07-02).
    ``leave_row`` is the freshly built, not-yet-persisted row from
    ``_make_leave_row`` (its ``id`` is still ``None``), so we match purely on fields.
    """
    return (
        db.execute(
            select(Leave)
            .where(
                Leave.employee_id == leave_row.employee_id,
                Leave.leave_type == leave_row.leave_type,
                Leave.start_date == leave_row.start_date,
                Leave.end_date == leave_row.end_date,
                Leave.deleted_at.is_(None),
            )
            .order_by(Leave.id.desc())
        )
        .scalars()
        .first()
    )


@dataclass(frozen=True)
class GatedLeavePlan:
    """Which leave row a sign-gated generation links, decided before any side effect."""

    #: Row to link; ``None`` inserts a fresh Pending row.
    leave_id: int | None = None
    #: The revised record's own row follows its corrected dates.
    move_dates: bool = False
    #: The row was another (rejected, deleted, voided or legacy) record's: set Pending.
    take_over: bool = False
    #: The revised record's own row, left behind by a take-over: set Cancelled.
    cancel_leave_id: int | None = None


def plan_gated_leave(
    db: Session,
    *,
    template_id: str,
    employee_id: str | None,
    fields: dict[str, Any],
    revise_book: Book | None,
) -> GatedLeavePlan | None:
    """Settle exclusive ownership of a sign-gated leave (unique natural key).

    Raises ``LEAVE_ALREADY_ISSUED`` when another live, non-rejected, enrolled
    record owns the leave these fields describe. Otherwise the generation links
    its own row (moved to new dates on a revision), takes the matching row over,
    or inserts a new one. ``None`` for every other form.
    """
    if employee_id is None or not form_policy.is_sign_gated_leave(
        template_id, fields.get("leave_type")
    ):
        return None
    from app.services import book_service

    own: Leave | None = None
    if revise_book is not None:
        # Newest version linked to a live leave; a Word revision may predate the
        # leave_id carry-over. Only an unowned or self-owned row is still this record's.
        for previous in reversed(revise_book.versions):
            previous_document = (
                db.get(Document, previous.document_id) if previous.document_id else None
            )
            if previous_document is not None and previous_document.leave_id is not None:
                previous_leave = db.get(Leave, previous_document.leave_id)
                if previous_leave is not None and previous_leave.deleted_at is None:
                    owner = book_service.leave_owner(db, previous_leave.id)
                    if owner is None or owner is revise_book:
                        own = previous_leave
                break
    key = _make_leave_row(employee_id, template_id, fields, Path(), datetime.now())
    held = _find_duplicate_leave(db, key)
    if held is None or held is own:
        return GatedLeavePlan(leave_id=own.id if own else None, move_dates=own is not None)
    owner = book_service.leave_owner(db, held.id)
    if (
        owner is not None
        and owner is not revise_book
        and owner.approval_state != "rejected"
        and book_service.is_enrolled(owner)
    ):
        raise ValidationFailedError(
            "LEAVE_ALREADY_ISSUED",
            f"This leave is already issued on record {owner.ref_number}",
            ref_number=owner.ref_number,
            book_id=owner.id,
        )
    return GatedLeavePlan(leave_id=held.id, take_over=True, cancel_leave_id=own.id if own else None)


def join_violation_types(fields: dict[str, Any]) -> dict[str, Any]:
    """Warning Form sends ``violation_type`` as a list of strings; join it once
    with the Arabic comma so the DOCX token, the Violation record and the
    employee message all read the same text."""
    vio_type = fields.get("violation_type")
    if isinstance(vio_type, list):
        return {**fields, "violation_type": "، ".join(str(v) for v in vio_type)}
    return fields


def _make_leave_row(
    employee_id: str,
    template_id: str,
    fields: dict[str, Any],
    docx_path: Path,
    ts: datetime,
) -> Leave:
    """Build a Leave ORM object from the generation context. Mirrors v3's
    _record_leave_to_history (gssg_manager.pyw line 7830)."""
    today = ts.strftime("%d/%m/%Y")

    if template_id == "Leave Application Form":
        leave_type = fields.get("leave_type", "Annual Leave")
        start = fields.get("start_date", today)
        end = fields.get("end_date", start)
        try:
            days = int(fields.get("total_days", 1) or 1)
        except (ValueError, TypeError):
            days = 1
        # Every Leave Application starts as a request: Annual waits for the
        # Leaves page, any other type for the manager's signature.
        status = "Pending"

    elif template_id == "Passport Release Form":
        leave_type = "Passport Release"
        start = fields.get("request_date", today)
        end = fields.get("return_date", start) or start
        days = 0
        status = "Approved"

    elif template_id == "Duty Resumption Form":
        leave_type = "Duty Resumption"
        start = fields.get("first_date_leave", today)
        end = fields.get("resumption_date", today)
        days = 0
        status = "Approved"

    elif template_id == "Leave Permit Form":
        leave_type = "Leave Permit"
        start = fields.get("date", today)
        end = start
        days = 0
        status = "Pending"

    elif template_id == "Administrative Leave Form":
        leave_type = "Administrative Leave"
        start = fields.get("start_date", today) or today
        end = fields.get("end_date", start) or start
        try:
            days = int(fields.get("duration", 1) or 1)
        except (ValueError, TypeError):
            days = 1
        status = "Pending"

    else:
        leave_type = template_id
        start = today
        end = today
        days = 0
        status = "Approved"

    return Leave(
        employee_id=employee_id,
        leave_type=leave_type,
        start_date=_parse_date_str(start),
        end_date=_parse_date_str(end),
        days=days,
        status=status,
        doc_path=str(docx_path),
    )


def _make_violation_row(
    employee_id: str,
    fields: dict[str, Any],
    docx_path: Path,
    ts: datetime,
) -> Violation:
    """Build a Violation ORM object from the generation context."""
    vio_date_raw = fields.get("date") or ts.strftime("%Y-%m-%d")

    # Violation Form carries a ``violations`` list (dicts {"row": N, "name": ...},
    # strings, or a plain string); the Warning Form instead carries a pre-joined
    # ``violation_type`` string.
    vio_raw = fields.get("violations")
    if isinstance(vio_raw, list):
        parts: list[str] = []
        for v in vio_raw:
            name = v.get("name") or str(v.get("row", "")) if isinstance(v, dict) else str(v)
            if name:
                parts.append(name)
        vio_type = ", ".join(parts) or "Violation"
    elif isinstance(vio_raw, dict):
        vio_type = ", ".join(k for k, v in vio_raw.items() if v) or "Violation"
    elif vio_raw:
        vio_type = str(vio_raw)
    else:
        vio_type = str(fields.get("violation_type", "") or "") or "Violation"

    return Violation(
        employee_id=employee_id,
        violation_type=vio_type[:64],
        date=_parse_date_str(vio_date_raw),
        description=str(fields.get("explanation", "") or ""),
        status="Open",
        doc_path=str(docx_path),
    )


def _signer_record(db: Session, user_id: int, *, prefer_arabic: bool) -> dict[str, str | None]:
    """The manager block of a signer who has no ``Manager`` row: their own name and position."""
    from app.services import book_service

    user = db.get_one(User, user_id)
    employee = db.get(Employee, user.employee_id) if user.employee_id else None
    positions = [employee.position, employee.position_ar] if employee is not None else []
    if prefer_arabic:
        positions.reverse()
    return {
        "name_en": book_service.resolve_user_name_by_id(db, user_id),
        "name_ar": employee.name_ar if employee is not None else None,
        "title": next(filter(None, positions), None),
    }


def _build_template_data(
    db: Session,
    *,
    template_id: str,
    employee: Employee | None,
    employee_id: str | None,
    fields: dict[str, Any],
    manager_id: int | None,
    submitter_id: int | None,
    embed_signature: dict[str, bool] | None,
    current_user: User | None,
    signed_by_user_id: int | None = None,
) -> dict[str, Any]:
    """Assemble the docxtpl ``data`` dict (employee fields, manager, submitter,
    embed-flag handling). Assembles template data; reads app settings (signature
    appearance) via the DB session. Extracted from generate_document so the
    signing path reuses identical token assembly.

    ``signed_by_user_id`` names the final signer when there is no ``manager_id``."""
    embed_signature = embed_signature or {}
    embed_mgr = bool(embed_signature.get("manager", False))
    embed_emp = bool(embed_signature.get("employee", False))

    from app.services import settings_service

    data: dict[str, Any] = {}

    _appearance = settings_service.get_settings(db)
    data["_sig_size_mm"] = _appearance.signature_size_mm
    data["_sig_boldness"] = _appearance.signature_boldness

    # Populate employee fields that templates expect.
    # Key names must match the Jinja tokens in the DOCX templates ({{ name }},
    # {{ employee_id }}, {{ join_date }}, …).  Keep legacy aliases alongside
    # so callers that pass raw FIXTURE_DATA keys still work.
    today_str = datetime.now().strftime("%d/%m/%Y")
    if employee is not None:
        data["name"] = employee.name_en or ""
        data["employee_name"] = employee.name_en or ""  # legacy alias
        data["employee_name_ar"] = employee.name_ar or ""
        data["employee_id"] = employee.id
        data["g_number"] = employee.id  # legacy alias
        data["department"] = employee.department or ""
        data["position"] = employee.position or ""
        data["designation"] = employee.position or ""  # alias used by some templates
        data["position_ar"] = employee.position_ar or ""
        data["nationality"] = employee.nationality or ""
        data["passport_no"] = employee.passport_no or ""
        data["uae_id_no"] = employee.uae_id_no or ""
        data["phone"] = employee.contact or ""
        # Employee Clearance dates — default issue_date to today, derive
        # termination_date from Employee.end_date. Both stay overridable
        # by the caller-supplied field merge below.
        data.setdefault("issue_date", data.get("today") or today_str)
        data["termination_date"] = (
            employee.end_date.strftime("%d/%m/%Y") if employee.end_date else ""
        )
        # join_date: templates use {{ join_date }} (dd/mm/yyyy format)
        if employee.doj is not None:
            data["join_date"] = employee.doj.strftime("%d/%m/%Y")
            data["joining_date"] = data["join_date"]  # alias
        else:
            data["join_date"] = ""
            data["joining_date"] = ""

    # Merge caller-supplied fields (override employee defaults where both exist).
    # Rich-text fields (General Book body, Resignation Letter reason) arrive as
    # HugeRTE HTML — flatten to plain text so the Jinja {{ token }} render
    # doesn't emit literal <p>/<span> markup into the DOCX.
    data.update(_flatten_rich_fields(template_id, fields))
    # A chain form renders its frozen issue date, on generation and on signing.
    signing = data.pop(_SIGNING_KEY, None)
    issued = signing.get("issued") if isinstance(signing, dict) else None
    if isinstance(issued, str):
        for key in ("today", "date", "request_date", "issue_date"):
            if key not in fields and not (
                key == "today" and template_id in _MANAGER_SIGN_DATE_FORMS
            ):
                data[key] = issued
    if template_id in form_policy.BRANCH_MANAGER_STAGE_FORMS:
        # Only a completed server-owned approval snapshot can author this section.
        data.pop("branch_manager_notes", None)
        data.pop("branch_manager_sig_path", None)
        stages = signing.get("stages", {}) if isinstance(signing, dict) else {}
        branch = stages.get("branch_manager") if isinstance(stages, dict) else None
        if isinstance(branch, dict):
            data["branch_manager_notes"] = branch.get("note") or ""
            raw_path = branch.get("signature_path")
            if isinstance(raw_path, str):
                path = Path(raw_path)
                path = path if path.is_absolute() else get_settings().data_dir / path
                if not path.is_file():
                    raise AppError(
                        "SIGNATURE_SOURCE_UNAVAILABLE",
                        "The frozen branch-manager signature is unavailable.",
                        http_status=409,
                    )
                data["branch_manager_sig_path"] = str(path)
            data["today"] = branch.get("signed_on") or data.get("today")

    # The exit forms use an independent interviewer selection. The UI sends
    # picker IDs as strings; resolve to a Submitter without affecting the
    # employee's separate submitter selection above.
    if template_id in _INTERVIEWER_FORMS:
        raw_interviewer_id = fields.get("interviewer_id")
        data.pop("interviewer_name", None)
        data.pop("interviewer_sig_path", None)
        if raw_interviewer_id not in (None, ""):
            try:
                interviewer_id = int(str(raw_interviewer_id))
            except (TypeError, ValueError):
                interviewer_id = None
            interviewer = db.get(Submitter, interviewer_id) if interviewer_id is not None else None
            if interviewer is None:
                raise NotFoundError(
                    "INTERVIEWER_NOT_FOUND",
                    f"Submitter {raw_interviewer_id} does not exist",
                    id=raw_interviewer_id,
                )
            data["interviewer_name"] = interviewer.name
            if embed_signature.get("interviewer"):
                interviewer_sig = _submitter_sign_path(db, interviewer.id)
                if interviewer_sig is not None:
                    data["interviewer_sig_path"] = interviewer_sig

    # Only the chosen manager is named: with none, the paper is a draft that
    # names nobody until someone signs it.
    manager = db.get(Manager, manager_id) if manager_id is not None else None
    if manager_id is not None and manager is None:
        raise NotFoundError(
            "MANAGER_NOT_FOUND",
            f"Manager {manager_id} does not exist",
            id=manager_id,
        )

    # These forms render the manager as an Arabic signature block, so the
    # Arabic name reads correctly beside the Arabic designation.
    prefer_arabic = template_id in CLASSIFIED_BOOK_FORMS or template_id in (
        "Leave Permit Form",
        "Administrative Leave Form",
        "Inmate Conduct Violations",
        "Material Request Form (Arabic)",
        "Warning Form",
        "Resignation Letter",
    )
    manager_record: dict[str, str | None] | None = None
    if manager is not None:
        manager_record = {
            "name_en": manager.name_en,
            "name_ar": manager.name_ar,
            "title": manager.title,
            "sig_path": manager_service.signature_str(db, manager),
        }
    elif signed_by_user_id is not None:
        manager_record = _signer_record(db, signed_by_user_id, prefer_arabic=prefer_arabic)
    if manager_record is not None:
        from app.core import manager_override

        manager_override.apply(
            data,
            manager_record,
            embed=embed_mgr,
            prefer_arabic=prefer_arabic,
        )
    else:
        # No manager picked — never inject a manager sig path the caller didn't
        # ask for. Belt-and-braces; manager_override only writes sig1_path
        # when both a manager_record and embed=True are present.
        data.pop("sig1_path", None)

    # ------------------------------------------------------------------
    # 4b. Submitter G-number for the document footer — the classified papers,
    # vehicle letters, and Inmate Conduct Violations consume
    # `{{ submitter_g }}`. Scoped to these templates so other forms don't
    # silently emit the caller's G-number. Resolves to the authenticated
    # caller's `employee_id` (G-number); empty string when the user is unlinked
    # or no auth context was threaded through — the footer token is bare (no
    # Jinja guard), so that renders as a blank G-number, not a hidden line.
    # ------------------------------------------------------------------
    if (
        template_id in CLASSIFIED_BOOK_FORMS
        or template_id in VEHICLE_LETTER_FORMS
        or template_id == "Inmate Conduct Violations"
    ):
        if current_user is not None:
            data["submitter_g"] = current_user.employee_id or ""
        elif template_id == "Inmate Conduct Violations":
            # render_signed_artifact always re-renders with current_user=None;
            # restore the reporter's G number persisted on the version at save
            # time instead of blanking the signed copy's footer.
            data["submitter_g"] = str(fields.get("submitter_g", "") or "")
        else:
            data["submitter_g"] = ""

    # ------------------------------------------------------------------
    # 4b-2. Inmate Conduct Violations — the "بيانات مقدم التقرير" row names the
    # employee who filed the report, picked from the roster. It is deliberately
    # NOT the request's employee_id: the paper is about the inmates, so the book
    # stays unattached to any employee file. The footer's {{ submitter_g }}
    # remains the signed-in account and is a different person.
    # ------------------------------------------------------------------
    if template_id == "Inmate Conduct Violations":
        reporter_id = str(fields.get("reporter_id", "") or "").strip()
        reporter = (
            db.get(Employee, reporter_id) or employee_service.former_number_owner(db, reporter_id)
            if reporter_id
            else None
        )
        # Arabic paper: prefer the Arabic name, fall back to English only when
        # the record has none.
        data["reporter_name"] = (
            (reporter.name_ar or reporter.name_en or "") if reporter is not None else ""
        )
        data["reporter_g"] = reporter_id if reporter is not None else ""
        # Supervisor action checkboxes → the template's `{%p for a in actions %}`
        # bullet loop. Fixed paper order (_INMATE_ACTION_LABELS), free-text
        # "other" entry appended last, blank/whitespace-only text dropped.
        actions = [label for key, label in _INMATE_ACTION_LABELS if fields.get(key)]
        other = str(fields.get("action_other", "") or "").strip()
        if other:
            actions.append(other)
        data["actions"] = actions
        # report_date/report_time are the operator's own input (when the
        # incident happened / was logged) — they must reach the paper, not
        # generation time. `docx_render._apply_context_defaults` only fills
        # today/weekday_ar/now_time from datetime.now() when the caller left
        # them unset, so setting all three here (when parseable) makes the
        # operator's values win. Two real conversions, not a bare rename:
        # report_date is ISO "YYYY-MM-DD" (<input type=date>) vs. today's
        # dd/mm/yyyy, and weekday_ar must be derived from the SAME converted
        # date (never the ISO string) or it would print a mismatched weekday.
        # report_time is 24h "HH:MM" (<input type=time>) vs. now_time's
        # Arabic 12h clock — reuses _arabic_weekday/_arabic_clock verbatim
        # rather than a parallel formatter. An unparsable/absent value is
        # left unset so _apply_context_defaults' now()-fallback still applies
        # (draft/preview before the operator has filled them in).
        report_date_raw = str(fields.get("report_date", "") or "").strip()
        if report_date_raw:
            try:
                report_dt = datetime.strptime(report_date_raw, "%Y-%m-%d")
            except ValueError:
                report_dt = None
            if report_dt is not None:
                data["today"] = report_dt.strftime("%d/%m/%Y")
                data["weekday_ar"] = _arabic_weekday(data["today"])
        report_time_raw = str(fields.get("report_time", "") or "").strip()
        if report_time_raw:
            try:
                report_tm = datetime.strptime(report_time_raw, "%H:%M")
            except ValueError:
                report_tm = None
            if report_tm is not None:
                data["now_time"] = _arabic_clock(report_tm)

    # ------------------------------------------------------------------
    # 4c. Administrative Leave Form — auto-count this employee's admin leaves
    # taken in the current calendar month (the 301-005 "الإجازات الإدارية خلال
    # شهر" cell, token {{ admin_leaves_this_month }}). DB-dependent, so resolved
    # here (the docx adapter is pure / has no session — same split as
    # General Book's submitter_g / recipient_name). Mirrors v3's
    # _count_admin_leaves_this_month (gssg_manager.pyw): Leave rows for this
    # employee whose leave_type starts with "Administrative" and whose
    # start_date falls in the current month. A caller-supplied value wins.
    # ------------------------------------------------------------------
    if (
        template_id == "Administrative Leave Form"
        and employee is not None
        and not str(data.get("admin_leaves_this_month", "") or "").strip()
    ):
        now = datetime.now()
        month_start = date(now.year, now.month, 1)
        month_end = (
            date(now.year + 1, 1, 1) if now.month == 12 else date(now.year, now.month + 1, 1)
        )
        count = (
            db.query(Leave)
            .filter(
                Leave.employee_id == employee.id,
                Leave.leave_type.like("Administrative%"),
                Leave.start_date >= month_start,
                Leave.start_date < month_end,
                Leave.deleted_at.is_(None),
                ~Leave.status.in_(["Rejected", "Cancelled"]),
            )
            .count()
        )
        data["admin_leaves_this_month"] = str(count)

    # ------------------------------------------------------------------
    # 5. Resolve submitter
    # ------------------------------------------------------------------
    # A submitter is optional on every form; an unknown id is still an error.
    if submitter_id is not None:
        sub_row: Submitter | None = db.get(Submitter, submitter_id)
        if sub_row is None:
            raise NotFoundError(
                "SUBMITTER_NOT_FOUND",
                f"Submitter {submitter_id} does not exist",
                id=submitter_id,
            )
        data["submitter_name"] = sub_row.name
        # Look up the employee linked to the submitter for the G-number
        if sub_row.employee_id:
            data["submitter_id"] = sub_row.employee_id
        sub_sig = _submitter_sign_path(db, submitter_id)
        if sub_sig is not None:
            data["submitter_sig_path"] = sub_sig

    # ------------------------------------------------------------------
    # 6. (Fields already merged in step 4 above)
    # ------------------------------------------------------------------

    # ------------------------------------------------------------------
    # 7. Employee-signature embed. Opt-in (``embed_signature.employee``):
    # off → strip any signature keys; on → a caller-supplied (drawn/uploaded)
    # data-URL wins, else fall back to the employee's saved vault
    # ``signature.png`` (the v3 behaviour this feature restores).
    # ------------------------------------------------------------------
    if not embed_emp:
        data.pop("sig2_path", None)
        data.pop("employee_sig_path", None)
    elif employee is not None and not data.get("sig2_path") and not data.get("employee_sig_path"):
        saved_sig = signature_core.employee_signature_str(get_settings().vault_dir, employee.id)
        if saved_sig is not None:
            data["employee_sig_path"] = saved_sig

    return data


def _submitter_sign_path(db: Session, submitter_id: int) -> str | None:
    """Resolve a submitter's ONE signature for template embedding.

    A submitter linked to an employee uses ONLY that employee's saved
    profile signature — never `stored_sig_path`, even if the profile file is
    missing. A standalone submitter (no `employee_id`) uses its own uploaded
    `stored_sig_path`. Returns None when neither applies — the cell then
    prints blank.

    Used on every form with a Submitter box: a picked submitter signs the
    employee cell in the applicant's place (see
    ``_submitter_signs_employee_cell``). The Leave Application Form's companion
    Leave Undertaking keeps the applicant's own signature (it re-uses the
    untouched ``data``).
    """
    sub_row = db.get(Submitter, submitter_id)
    if sub_row is None:
        return None
    if sub_row.employee_id:
        return signature_core.employee_signature_str(get_settings().vault_dir, sub_row.employee_id)
    if sub_row.stored_sig_path and Path(sub_row.stored_sig_path).is_file():
        return sub_row.stored_sig_path
    return None


# ---------------------------------------------------------------------------
# Attachments (spec 2026-06-11 §6) — resolve / order / persist+merge support
# ---------------------------------------------------------------------------


def _resolve_attachment_sources(
    db: Session,
    specs: Sequence[GenerateAttachmentSpec],
    *,
    record_access_user: User | None = None,
) -> list[tuple[GenerateAttachmentSpec, Path]]:
    """Authorize and resolve attachment sources without copying client-side.

    ``staged`` resolves the parked upload token. For interactive generation,
    ``record_document`` and ``record_attachment`` first enforce the referenced
    book's normal full-record read policy, then resolve its current PDF or film-strip
    scan. Invalid locators fail fast before reference allocation.
    """
    from app.services import book_service, staging_service

    resolved: list[tuple[GenerateAttachmentSpec, Path]] = []
    for spec in specs:
        path: Path | None
        if spec.source == "staged":
            path = staging_service.resolve(spec.staged_token) if spec.staged_token else None
            if path is None:
                raise ValidationFailedError(
                    "STAGED_ATTACHMENT_MISSING",
                    f"Staged attachment {spec.staged_token!r} is missing or expired",
                    staged_token=spec.staged_token,
                    slot_key=spec.slot_key,
                )
        else:
            book = db.get(Book, spec.book_id) if spec.book_id is not None else None
            if book is None or book.deleted_at is not None:
                raise ValidationFailedError(
                    "ATTACHMENT_BOOK_NOT_FOUND",
                    f"Referenced book {spec.book_id!r} does not exist",
                    book_id=spec.book_id,
                    slot_key=spec.slot_key,
                )
            if record_access_user is not None:
                book_service.require_full_book_access(db, record_access_user, book)
            if spec.source == "record_document":
                version = book.versions[-1] if book.versions else None
                doc_id = version.document_id if version is not None else None
                path = None
                if doc_id is not None:
                    try:
                        artifact = resolve_document_artifact(db, doc_id, format="pdf")
                    except (NotFoundError, AppError):
                        path = None
                    else:
                        path = artifact.path
                if path is None or not path.is_file():
                    raise ValidationFailedError(
                        "ATTACHMENT_PDF_MISSING",
                        f"Book {book.ref_number} has no generated PDF to attach",
                        book_id=spec.book_id,
                        slot_key=spec.slot_key,
                    )
            else:  # record_attachment
                paths = list(book.attachment_paths or [])
                idx = spec.attachment_index
                rel = paths[idx] if idx is not None and 0 <= idx < len(paths) else None
                path = book_service.resolve_attachment_path(rel) if rel else None
                if path is None:
                    raise ValidationFailedError(
                        "ATTACHMENT_NOT_FOUND",
                        f"Book {book.ref_number} has no attachment at index {idx!r}",
                        book_id=spec.book_id,
                        attachment_index=idx,
                        slot_key=spec.slot_key,
                    )
        original_name = Path(spec.original_name or path.name).name
        if spec.original_name and (
            original_name != spec.original_name
            or Path(original_name).suffix.lower() != path.suffix.lower()
        ):
            raise ValidationFailedError(
                "INVALID_ATTACHMENT_NAME",
                "An attachment requires its original safe filename",
                filename=spec.original_name,
            )
        from app.services import included_papers_service

        included_papers_service.inspect_paper(path, display_name=original_name)
        resolved.append((spec, path))
    return resolved


def _ordered_attachment_specs(
    resolved: Sequence[tuple[GenerateAttachmentSpec, Path]],
    slots: Sequence[form_policy.AttachmentSlot],
) -> list[tuple[GenerateAttachmentSpec, Path]]:
    """Merge order: declared slot order first, then extras in request order."""
    rank = {s.key: i for i, s in enumerate(slots)}
    keyed = sorted(
        (item for item in resolved if item[0].slot_key),
        key=lambda item: rank.get(item[0].slot_key or "", len(rank)),
    )
    extras = [item for item in resolved if not item[0].slot_key]
    return [*keyed, *extras]


def _validate_attachment_slots(
    template_id: str,
    specs: Sequence[GenerateAttachmentSpec],
    *,
    require_slots: bool,
) -> list[form_policy.AttachmentSlot]:
    slots = form_policy.attachment_slots_of(template_id)
    slot_keys = {slot.key for slot in slots}
    for spec in specs:
        if spec.slot_key and spec.slot_key not in slot_keys:
            raise ValidationFailedError(
                "UNKNOWN_ATTACHMENT_SLOT",
                f"Template {template_id!r} has no attachment slot {spec.slot_key!r}",
                slot_key=spec.slot_key,
                template_id=template_id,
            )
    if require_slots:
        missing = [
            slot.key
            for slot in slots
            if slot.required and not any(spec.slot_key == slot.key for spec in specs)
        ]
        if missing:
            raise ValidationFailedError(
                "REQUIRED_ATTACHMENT_MISSING", ", ".join(missing), slots=missing
            )
    return slots


def persist_attachment_sources(
    book: Book,
    resolved: Sequence[tuple[GenerateAttachmentSpec, Path]],
    slots: Sequence[form_policy.AttachmentSlot],
    *,
    current_user: User | None,
    data_dir: Path,
) -> list[Path]:
    """Copy ordered sources using one metadata convention; return staged files.

    The caller owns the transaction and unlinks returned files only after commit.
    """
    from app.services import included_papers_service

    att_dir = data_dir / "book_attachments" / str(book.id)
    att_dir.mkdir(parents=True, exist_ok=True)
    persisted: list[dict[str, Any]] = []
    consumed: list[Path] = []
    added_at = datetime.now(UTC).isoformat()
    for spec, src in _ordered_attachment_specs(resolved, slots):
        original_name = Path(spec.original_name or src.name).name
        dest = Vault.collision_safe_name(att_dir, f"{spec.slot_key or 'extra'}_{original_name}")
        shutil.copyfile(src, dest)
        media_type, page_count = included_papers_service.inspect_paper(
            dest, display_name=original_name
        )
        persisted.append(
            {
                "id": str(uuid.uuid4()),
                "path": dest.relative_to(data_dir).as_posix(),
                "original_name": original_name,
                "slot_key": spec.slot_key,
                "media_type": media_type,
                "size": dest.stat().st_size,
                "page_count": page_count,
                "added_by_user_id": current_user.id if current_user is not None else None,
                "added_at": added_at,
            }
        )
        if spec.source == "staged":
            consumed.append(src)
    book.merged_attachment_paths = persisted
    return consumed


def _freeze_legacy_current_approval_context(db: Session, book: Book, version: BookVersion) -> None:
    """Snapshot a current legacy revision without inventing its submission time."""
    if version.approval_context is not None:
        return
    from app.services import book_service

    submitted_at = min(
        (step.created_at for step in version.approval_steps if step.created_at is not None),
        default=None,
    )
    if submitted_at is not None:
        book_service.capture_approval_context(
            db,
            book,
            version,
            submitted_by_user_id=book.submitted_by_user_id,
            submitted_at=submitted_at,
        )
        return
    version.approval_context = book_service._approval_context(
        db,
        book,
        version,
        submitted_by_user_id=book.submitted_by_user_id,
        submitted_at=None,
    )


# ---------------------------------------------------------------------------
# Main pipeline
# ---------------------------------------------------------------------------


def generate_document(
    db: Session,
    *,
    employee_id: str | None,
    template_id: str,
    fields: dict[str, Any],
    manager_id: int | None = None,
    submitter_id: int | None = None,
    embed_signature: dict[str, bool] | None = None,
    commit: bool = True,
    current_user: User | None = None,
    record_access_user: User | None = None,
    revise_of_book_id: int | None = None,
    attachments: Sequence[GenerateAttachmentSpec] | None = None,
    return_for_leave_id: int | None = None,
    classification_code: str | None = None,
    confidentiality: BookConfidentiality = "general",
    converter: artifact_service.PdfConverter | None = None,
    defer_commit: bool = False,
    notify_employee: notify_format.NotifyChoice = None,
    before_commit: Callable[[int], None] | None = None,
    stationery: Stationery | None = None,
) -> GenerationResult:
    """Orchestrate the v4 doc generation pipeline.

    ``employee_id`` is optional for admin-category forms (e.g. General Book) —
    those carry no employee data and can be generated unattached. Every other
    template still requires a bound employee.

    ``stationery`` is the company paper picked by hand for this document. None
    leaves it to the choices in Settings, then the employee's letter
    (``core/stationery.py``). A companion prints on the primary's paper.

    ``before_commit`` receives the new record's id inside the saving transaction,
    for work that must be saved with it or not at all.

    ``commit`` is the draft/save toggle (added 2026-05-28):
      * ``True``  — full pipeline: allocate ref → render → stamp → write Document
        + Book row. This is the legacy default.
      * ``False`` — *preview*: render the DOCX without a ref stamp, **do not**
        allocate a ref number, and **do not** create a Book row. A Document row
        is still written so the existing ``GET /documents/{id}/download`` URL
        keeps working unchanged for the in-app PDF canvas; it carries the
        sentinel ``ref_number="DRAFT"`` and is the absence of a Book row that
        identifies it as un-committed.

    ``defer_commit`` leaves persistence in the caller's transaction, allowing a
    generated book to be linked to its source record atomically. This mode is
    limited to new books without attachments; those workflows own file cleanup.

    ``current_user`` is the presentation and stamping identity. When set, their
    ``employee_id`` (G-number) is injected as ``data["submitter_g"]`` for the
    template footer; it falls back to ``""`` if absent or unlinked. Interactive
    callers separately pass ``record_access_user`` to enforce revision and source
    record authorization. Trusted system workflows leave that identity unset.

    ``confidentiality`` sets the header level mark on primary and companion
    DOCX files. Revisions retain the existing book's level instead.

    Round 2 — Fix E: ``embed_signature`` replaces the old ``hand_sign`` kwarg
    with inverted semantics. ``embed_signature[entity]=True`` opts INTO
    embedding the signature image; the default behaviour is no embed.

    Forms rework (spec 2026-06-11 §3/§4): the backend is authoritative for the
    MANAGER embed slot — forced on for ``auto``-path forms, forced off for
    ``in_app``/``scan``/``chain``, ignoring the client value (the employee
    flag stays caller-controlled). Committed generations then land in the
    truthful per-path state: auto → ``approved`` (when a manager signature
    actually embedded), scan → ``awaiting_scan``, in_app → auto-submitted
    ``pending`` when the chosen manager has an active account.

    ``attachments`` are appended to previews without consuming staged files.
    Required slots (``form_policy.attachment_slots_of``) block only commits.
    Sources resolve before ref allocation, and committed saves persist them under
    ``book_attachments/{book_id}/`` with metadata on ``Book.merged_attachment_paths``.
    Both paths append papers in slot order then request order. A revise with
    ``attachments=None`` re-merges the existing set; a provided list replaces it.

    ``return_for_leave_id`` (return-form filing): when set for a Duty Resumption
    generation, the standalone "Duty Resumption" register row is NOT created;
    the produced Document is linked to the existing leave instead
    (``Document.leave_id = return_for_leave_id``). leave_service.file_return
    then completes that leave.
    """
    if defer_commit and (revise_of_book_id is not None or attachments):
        raise ValueError("Deferred generation requires a new book without attachments.")
    embed_signature = dict(embed_signature or {})
    _raw_manager_embed_requested = embed_signature.get("manager") is True
    _raw_employee_embed_requested = embed_signature.get("employee") is True
    pdf_converter = converter or convert_docx_to_pdf

    fields = join_violation_types(fields)
    if commit and template_id == "General Book" and not fields.get("date"):
        fields = {**fields, "date": datetime.now().strftime("%d-%m-%Y")}

    # Paths of files to unlink AFTER a successful commit (B1: defer unlink past commit).
    superseded_files: list[str] = []

    # ------------------------------------------------------------------
    # 1. Validate inputs
    # ------------------------------------------------------------------
    if template_id not in TEMPLATE_FILES:
        raise AppError(
            "TEMPLATE_UNKNOWN",
            f"Unknown template {template_id!r}",
            details={"template_id": template_id},
        )

    fields_meta = load_fields_meta()
    form_meta = fields_meta.get(template_id, {})
    for field_meta in form_meta.get("fields", []):
        if field_meta.get("type") != "items_table" or not field_meta.get("max_rows"):
            continue
        items = fields.get(field_meta["key"])
        if isinstance(items, list) and len(items) > field_meta["max_rows"]:
            raise ValidationFailedError(
                "TOO_MANY_ITEMS",
                f"{template_id} allows at most {field_meta['max_rows']} rows",
                field=field_meta["key"],
            )

    # Enforce the server signing policy; chain forms stay unsigned until approval.
    signing_path = form_policy.signing_path_of(template_id)
    embed_signature["manager"] = signing_path == "auto"

    # ------------------------------------------------------------------
    # 1a-inmate_reporter. Fixed-scope role: exact template, unattached,
    # committed-only (no preview), no manager/submitter/attachment/leave/
    # classification picks, no requested signature embed — every slot is
    # forced off regardless of the per-field default just applied above.
    # Editable fields are validated/normalized as a DRAFT (never complete —
    # completeness is checked once, at submit, against the saved version).
    # ------------------------------------------------------------------
    is_inmate_reporter = current_user is not None and current_user.role == INMATE_REPORTER_ROLE
    if is_inmate_reporter:
        assert current_user is not None  # implied by is_inmate_reporter
        if template_id != "Inmate Conduct Violations":
            raise AppError(
                "INMATE_REPORTER_INPUT_FORBIDDEN",
                "This role can only file Inmate Conduct Violations reports.",
                http_status=403,
            )
        if employee_id is not None:
            raise AppError(
                "INMATE_REPORTER_INPUT_FORBIDDEN",
                "This role cannot attach a report to an employee file.",
                http_status=403,
            )
        if not commit:
            raise ValidationFailedError(
                "INMATE_REPORTER_PREVIEW_UNSUPPORTED",
                "Preview is not available for this role; save the draft instead.",
            )
        if (
            manager_id is not None
            or submitter_id is not None
            or attachments
            or return_for_leave_id is not None
            or classification_code is not None
        ):
            raise AppError(
                "INMATE_REPORTER_INPUT_FORBIDDEN",
                "This field is not available to this role.",
                http_status=403,
            )
        if _raw_manager_embed_requested or _raw_employee_embed_requested:
            raise AppError(
                "INMATE_REPORTER_INPUT_FORBIDDEN",
                "This role cannot embed a signature; the manager signs through approval.",
                http_status=403,
            )
        embed_signature["manager"] = False
        embed_signature["employee"] = False
        if current_user.employee_id is None:
            raise AppError(
                "INMATE_REPORTER_EMPLOYEE_REQUIRED",
                "Your account has no linked employee record yet.",
                http_status=409,
            )
        raw_reporter_id = str(fields.get("reporter_id", "") or "").strip().upper()
        if raw_reporter_id and raw_reporter_id != current_user.employee_id:
            raise AppError(
                "INMATE_REPORTER_INPUT_FORBIDDEN",
                "reporter_id must match your own linked employee record.",
                http_status=403,
            )
        if "submitter_g" in fields:
            raise AppError(
                "INMATE_REPORTER_INPUT_FORBIDDEN",
                "submitter_g is assigned automatically.",
                http_status=403,
            )
        fields = validate_inmate_report_fields(fields, complete=False)
        fields["reporter_id"] = current_user.employee_id
        fields["submitter_g"] = current_user.employee_id

    # ------------------------------------------------------------------
    # 1a-line-manager chain (fleet_reporter). The author never picks the
    # signing manager or embeds a signature: the paper is saved unsubmitted
    # and the line manager is assigned at submit.
    # ------------------------------------------------------------------
    is_chain_author = current_user is not None and routes_to_line_manager(current_user)
    if is_chain_author:
        assert current_user is not None  # implied by is_chain_author
        if manager_id is not None or _raw_manager_embed_requested:
            raise AppError(
                "SCOPED_ROLE_INPUT_FORBIDDEN",
                "This role cannot choose the signing manager; it is assigned at submit.",
                http_status=403,
            )
        embed_signature["manager"] = False
        if commit and current_user.employee_id is None:
            raise AppError(
                "SCOPED_ROLE_EMPLOYEE_REQUIRED",
                "Your account has no linked employee record yet.",
                http_status=409,
            )
    is_scoped_author = is_inmate_reporter or is_chain_author
    signer = manager_service.effective_signer(db, manager_id, template_id=template_id)

    is_personnel = form_meta.get("category", "personnel") == "personnel"

    employee: Employee | None = None
    if employee_id is not None:
        employee = db.get(Employee, employee_id)
        if employee is None:
            raise NotFoundError(
                "EMPLOYEE_NOT_FOUND",
                f"Employee {employee_id!r} does not exist",
                id=employee_id,
            )
    elif is_personnel:
        # Personnel forms still require an employee; admin forms may skip it.
        raise AppError(
            "EMPLOYEE_REQUIRED",
            f"Template {template_id!r} requires an employee",
            details={"template_id": template_id},
        )

    # ------------------------------------------------------------------
    # 1b. Revise mode: regenerate a new version for an existing book. Reuse its
    # ref (no allocation, no new Book row) and append a fresh version.
    # ------------------------------------------------------------------
    revise_book: Book | None = None
    revised_from: tuple[object, ...] | None = None
    if revise_of_book_id is not None:
        if not commit:
            raise ValidationFailedError(
                "REVISE_REQUIRES_COMMIT", "Revise mode cannot run as a preview"
            )
        revise_book = db.get(Book, revise_of_book_id)
        if revise_book is None or revise_book.deleted_at is not None:
            raise NotFoundError(
                "BOOK_NOT_FOUND",
                f"Book {revise_of_book_id} does not exist",
                id=revise_of_book_id,
            )
        if record_access_user is not None:
            from app.services import book_service

            book_service.require_revise_access(
                db,
                record_access_user,
                revise_book,
                service_id=effective_document_service(template_id),
            )
        if revise_book.approval_state not in (
            "returned",
            "rejected",
            "none",
            "awaiting_scan",
        ):
            raise ValidationFailedError(
                "BOOK_NOT_REVISABLE",
                "Only a draft, returned, rejected, or awaiting-scan book can be revised",
                state=revise_book.approval_state,
            )
        from app.services import book_service

        revised_from = book_service.revision_token(revise_book)

    # ------------------------------------------------------------------
    # 1c. Attachments (spec §6) — validate slots + resolve sources BEFORE
    # ref allocation so a bad payload fails fast with nothing to roll back.
    # ------------------------------------------------------------------
    attachment_specs = list(attachments or [])
    reuse_merged: list[dict[str, Any]] = []
    if revise_book is not None and attachments is None:
        reuse_merged = list(revise_book.merged_attachment_paths or [])
    slots = _validate_attachment_slots(
        template_id,
        attachment_specs,
        require_slots=commit and not (revise_book is not None and attachments is None),
    )
    resolved_attachments: list[tuple[GenerateAttachmentSpec, Path]] = []
    if attachment_specs:
        resolved_attachments = _resolve_attachment_sources(
            db,
            attachment_specs,
            record_access_user=record_access_user,
        )

    # ------------------------------------------------------------------
    # 2. Determine output directory
    # ------------------------------------------------------------------
    if is_personnel and employee is not None:
        vault = Vault(get_settings().vault_dir)
        out_dir = vault.form_output_dir(employee.id, template_id)
        if out_dir is None:
            # Fallback for personnel forms without a subfolder mapping
            out_dir = _output_dir_for_admin(template_id)
    else:
        out_dir = _output_dir_for_admin(template_id)

    # ------------------------------------------------------------------
    # 3. Allocate reference number — committed saves only.
    # Preview (commit=False) uses the literal sentinel "DRAFT"; the monotonic
    # counter is untouched, so concurrent previews don't burn ref numbers.
    # ------------------------------------------------------------------
    cat_code = record_category_for_template(template_id)
    # Classified-paper refs come exclusively from the classified register.
    # Validate a classification up-front so a bad code fails before any file
    # is written.
    _classification = None
    if template_id in CLASSIFIED_BOOK_FORMS:
        if classification_code is not None:
            _classification = get_classification(classification_code)
            if _classification is None:
                raise ValidationFailedError(
                    "UNKNOWN_CLASSIFICATION",
                    f"Classification code {classification_code!r} is not in the registry",
                )
        elif commit and revise_book is None:
            raise ValidationFailedError(
                "CLASSIFICATION_REQUIRED",
                f"{template_id} requires a classification (التبويب) — every book "
                "takes its ref from the classified register",
            )
    else:
        leave_type = str(fields.get("leave_type") or "")
        is_leave_form = template_id in {"Leave Application Form", "Leave Undertaking"}
        if template_id in {"Resignation Letter", "Resignation Declaration"}:
            code = "12/1"
        elif is_leave_form and leave_type.startswith("Annual"):
            code = "3/1"
        elif is_leave_form and leave_type.startswith("Sick"):
            code = "4/1"
        else:
            code = None
        if code is not None:
            _classification = get_classification(code)
    if commit and revise_book is not None:
        # Revise reuses the existing book's ref — no allocation. A sign-gated
        # revision still takes the write lock so its leave plan below is decided
        # under the same serialisation as a fresh generation's.
        if form_policy.is_sign_gated_leave(template_id, fields.get("leave_type")):
            begin_immediate_if_idle(db)
        raw_ref = revise_book.ref_number
    elif commit and _classification is not None:
        # Shared classified serial — atomic with the Book/Document insert via
        # the function's terminal db.commit().
        serial = allocate_classified_serial(db)
        raw_ref = classified_ref(_classification.tab, serial)
    elif commit:
        # Serialised + bounded-retry ref allocation (BEGIN IMMEDIATE inside the
        # helper) — mirrors create_book. Atomic with the Book/Document insert
        # via the function's terminal db.commit().
        raw_ref = allocate_ref_with_retry(db, cat_code)
    else:
        raw_ref = "DRAFT"

    # Under the write lock (held through the terminal commit): a duplicate of a
    # live record's leave is refused before anything is written but the ref,
    # which the caller's rollback returns.
    gated_leave = plan_gated_leave(
        db,
        template_id=template_id,
        employee_id=employee_id,
        fields=fields,
        revise_book=revise_book,
    )

    # Forms re-rendered into a manager slot need frozen generation-time inputs,
    # issue dates and employee/submitter choices. Auto forms without a manager
    # slot retain their authoritative original DOCX when approved instead.
    fields = {k: v for k, v in fields.items() if k not in {_SIGNING_KEY, STATIONERY_KEY}}
    if stationery is not None:
        fields[STATIONERY_KEY] = stationery  # A revision starts from this choice.
    if template_id in form_policy.BRANCH_MANAGER_STAGE_FORMS:
        fields = {
            k: v
            for k, v in fields.items()
            if k not in {"branch_manager_notes", "branch_manager_sig_path"}
        }
    if commit and signing_path in {"chain", "in_app"}:
        if template_id == "Inmate Conduct Violations":
            notify_employee = "silent"  # The paper is about inmates, not an employee.
        elif revise_book is not None:
            # The revise screen hides the notify switch, so the request flag carries
            # no choice: keep the newest snapshot's ("silent" when none: revisions
            # never notified).
            notify_employee = inherited_notify_employee(revise_book)
        # True/False: the operator's explicit switch; None: the event default,
        # resolved by notify_dispatch when the approval sends (or skips) the message.
        fields[_SIGNING_KEY] = {
            "issued": datetime.now().strftime("%d/%m/%Y"),
            "employee": bool(embed_signature.get("employee")),
            "submitter_id": submitter_id,
            "submitter_signs": _submitter_signs_employee_cell(template_id, submitter_id),
            "notify_employee": notify_employee,
        }

    # ------------------------------------------------------------------
    # 4-7. Assemble the docxtpl data dict (employee fields, manager override,
    # submitter, embed-flag handling). Extracted to _build_template_data so the
    # signing path can reuse identical token assembly.
    # ------------------------------------------------------------------
    data = _build_template_data(
        db,
        template_id=template_id,
        employee=employee,
        employee_id=employee_id,
        fields=fields,
        manager_id=manager_id,
        submitter_id=submitter_id,
        embed_signature=embed_signature,
        current_user=current_user,
    )

    # Classified and vehicle papers carry their shared ref in template data.
    if commit and (_classification is not None or template_id in VEHICLE_LETTER_FORMS):
        data["ref"] = raw_ref

    # Truthful embed flag: ``sig1_path`` survives _build_template_data only
    # when embedding was selected and a manager signature actually resolved.
    embed_mgr = bool(data.get("sig1_path"))

    # ------------------------------------------------------------------
    # 8. Build output path and fill PRIMARY template
    # ------------------------------------------------------------------
    ts = datetime.now()
    submission_id = str(uuid.uuid4())
    settings = get_settings()

    primary_name = (employee.name_en if employee is not None else "") or ""
    filename = _build_docx_filename(template_id, primary_name, ts)
    destination = out_dir / filename

    # Pre-resolve the classified papers' recipient_id → recipient_name here
    # (where the db session is available). _adapt_general_book has a fallback
    # for callers that go straight to DocxEngine.fill, but doing it here is the
    # canonical path.
    if (
        template_id in CLASSIFIED_BOOK_FORMS
        and data.get("recipient_id") is not None
        and not data.get("recipient_name")
    ):
        from app.services import recipient_service

        try:
            resolved = recipient_service.resolve_name(db, int(data["recipient_id"]))
        except (TypeError, ValueError):
            resolved = None
        if resolved:
            data["recipient_name"] = resolved

    # Submitter forms: a picked submitter's signature replaces the applicant's in
    # the employee-signature cell, with no employee opt-in needed. See
    # _submitter_signs_employee_cell. The Leave Application Form's companion
    # Leave Undertaking re-uses the shared `data` untouched below, so it keeps
    # the applicant's own signature.
    primary_data = data
    if _submitter_signs_employee_cell(template_id, submitter_id):
        assert submitter_id is not None  # _submitter_signs_employee_cell requires it
        primary_data = {
            **data,
            "employee_sig_path": _submitter_sign_path(db, submitter_id),
        }

    from app.services import settings_service

    paper = new_stationery(
        template_id,
        employee_id,
        fields,
        chosen=stationery,
        rules=settings_service.get_paper_rules(db),
    )
    if _SIGNING_KEY in fields:
        # Set here, not by the renderer's clock, so the signed copy prints the same time.
        data.setdefault("now_time", _arabic_clock(datetime.now()))
        fields[_SIGNING_KEY][_RENDER_KEY] = freeze_render_inputs(template_id, data, paper)
    primary_artifact = artifact_service.produce_from_template(
        template_id=template_id,
        data=primary_data,
        destination=destination,
        stationery=paper,
        stamps=artifact_service.StampPlan(
            level=revise_book.confidentiality if revise_book is not None else confidentiality,
            reference=raw_ref if commit else None,
            header_reference=commit
            and _classification is None
            and template_id not in CLASSIFIED_BOOK_FORMS
            and template_id not in VEHICLE_LETTER_FORMS,
            aztec_corner=aztec_corner_for(template_id, paper) if commit else None,
            sync_general_book_footer=syncs_general_book_footer(template_id),
        ),
        converter=pdf_converter,
    )
    docx_path = primary_artifact.docx_path
    pdf_path = primary_artifact.conversion.pdf_path
    if primary_artifact.conversion.status == "error":
        log.error(
            "PDF conversion crashed for %s: %s",
            docx_path,
            primary_artifact.conversion.error,
        )
    if primary_artifact.conversion.status in {"unavailable", "error"}:
        # Graceful None (e.g. no Word/LibreOffice on the host) is otherwise
        # silent; log it so a host-config issue is diagnosable from the logs.
        log.warning("PDF unavailable for %s — conversion returned no file", docx_path)
        # No silent attachment loss (spec §6 failure mode): a merge was
        # pending (fresh specs or a revise reuse) but there is no PDF to merge
        # into. Abort the generation — the transaction rolls back and staged
        # files stay on disk for retry / the 24h TTL purge.
        if resolved_attachments or (commit and reuse_merged):
            artifact_service.cleanup_created(primary_artifact, allowed_root=out_dir)
            raise ValidationFailedError(
                "GENERATION_PDF_FAILED",
                "PDF conversion failed — the attachments cannot be merged",
                template_id=template_id,
            )

    if revise_book is not None and revised_from is not None:
        from app.services import book_service

        try:
            book_service.require_unchanged(db, revise_book, revised_from)
        except AppError:
            artifact_service.cleanup_created(primary_artifact, allowed_root=out_dir)
            raise

    # ------------------------------------------------------------------
    # 11. Persist primary Document row
    # ------------------------------------------------------------------
    def _rel(p: Path | None) -> str | None:
        if p is None:
            return None
        try:
            return str(p.relative_to(settings.data_dir))
        except ValueError:
            return str(p)

    doc_row = Document(
        employee_id=employee_id,
        template_id=template_id,
        ref_number=raw_ref,
        docx_path=_rel(docx_path) or str(docx_path),
        pdf_path=_rel(pdf_path),
        submission_id=submission_id,
        role="primary",
        created_by_user_id=current_user.id if current_user is not None else None,
    )
    db.add(doc_row)
    db.flush()  # get doc_row.id without committing
    if not is_inmate_reporter:
        # Restricted-role generation is always commit=True with
        # employee_id=None: this template-wide, employee_id=None purge would
        # otherwise delete another account's un-committed preview of the same
        # form — never this role's own artifacts (it never leaves a DRAFT row).
        _purge_superseded_drafts(
            db, employee_id=employee_id, template_id=template_id, keep_doc_id=doc_row.id
        )

    # ------------------------------------------------------------------
    # 11b. Create Book row so the generated document appears in Records.
    #
    # Committed saves only — preview/draft generations skip the Book row
    # entirely (that's how Records knows not to surface them).
    #
    # Every committed form allocates a ref number from the book-category
    # ref allocator (_FORM_CATEGORY → e.g. "HR-0042").  That same ref
    # should be visible in the Books / Records page so operators can
    # track and approve the document.  We insert the Book row directly
    # (bypassing book_service.create_book, which would allocate a second
    # independent ref) using the ref already allocated in step 3.
    #
    # Guard: if the book_categories row for cat_code doesn't exist (e.g.
    # a bare test DB that never ran migrations), skip silently rather than
    # rolling back the entire generation.
    # ------------------------------------------------------------------
    _logged_book: Book | None = None
    # The version this generation produced/updated — target of the per-path
    # state block below (spec §4).
    _state_version: BookVersion | None = None
    if commit:
        if revise_book is not None:
            _logged_book = revise_book
            latest = revise_book.versions[-1] if revise_book.versions else None
            has_approval_assignments = bool(latest and latest.approval_steps)
            has_retained_provenance = (
                latest is not None
                and db.scalar(
                    select(BookRevisionAccess.id)
                    .where(BookRevisionAccess.version_id == latest.id)
                    .limit(1)
                )
                is not None
            )
            if (
                revise_book.approval_state == "none"
                and latest is not None
                and not has_approval_assignments
                and not has_retained_provenance
            ):
                # An untouched draft may be replaced in place. Once assignments
                # or retained decisions exist, preserve its revision and files.
                old_doc = db.get(Document, latest.document_id) if latest.document_id else None
                # Capture paths BEFORE db.delete so we can unlink post-commit
                # (B1: file deletion is irreversible; must not run before the
                # transaction is durably committed).
                if old_doc is not None:
                    superseded_files.extend(p for p in (old_doc.docx_path, old_doc.pdf_path) if p)
                    db.delete(old_doc)
                latest.document_id = doc_row.id
                latest.fields = dict(fields)
                latest.template_id = template_id
                latest.trigger = "draft-edit"
                latest.manager_sig_embedded = embed_mgr
                latest.created_by_user_id = current_user.id if current_user is not None else None
                latest.created_at = ts.replace(tzinfo=None)
                revise_book.doc_path = _rel(docx_path) or str(docx_path)
                db.flush()
                _state_version = latest
            else:
                if latest is not None:
                    _freeze_legacy_current_approval_context(db, revise_book, latest)
                # Revise after return/reject/awaiting-scan — append a new
                # version (existing behavior).
                next_no = (
                    db.execute(
                        select(func.max(BookVersion.version_no)).where(
                            BookVersion.book_id == revise_book.id
                        )
                    ).scalar_one_or_none()
                    or 0
                ) + 1
                revision_row = BookVersion(
                    book_id=revise_book.id,
                    version_no=next_no,
                    document_id=doc_row.id,
                    template_id=template_id,
                    fields=dict(fields),
                    trigger="revision",
                    status="none",
                    manager_sig_embedded=embed_mgr,
                    created_by_user_id=current_user.id if current_user is not None else None,
                    created_at=ts.replace(tzinfo=None),
                )
                revise_book.versions.append(revision_row)
                revise_book.approval_state = "none"
                revise_book.submitted_by_user_id = None
                revise_book.doc_path = _rel(docx_path) or str(docx_path)
                db.flush()
                _state_version = revision_row
        elif db.get(BookCategory, cat_code) is not None:
            # Snapshot/subject must hold a NAME (never the G-number/employee_id):
            # English name preferred, Arabic fallback, else empty string.
            _emp_name = (
                (employee.name_en or employee.name_ar) if employee is not None else ""
            ) or ""
            # Prefer the operator-entered subject token (General Book has a
            # free-text موضوع/Subject field); fall back to the form-type label.
            _entered_subject = fields.get("subject")
            _subject = (
                _entered_subject.strip()
                if isinstance(_entered_subject, str) and _entered_subject.strip()
                else (f"{template_id} — {_emp_name}" if _emp_name else template_id)
            )
            _body_raw = fields.get("body")
            _body_text = book_html_to_text(_body_raw) if isinstance(_body_raw, str) else ""
            book_row = Book(
                category_id=cat_code,
                ref_number=raw_ref,
                classification_code=_classification.code if _classification else None,
                subject=_subject,
                confidentiality=confidentiality,
                direction="outgoing",
                stamp_style=STAMP_STYLE_HEADER,
                employee_id=employee_id,
                employee_name_snapshot=_emp_name,
                doc_path=_rel(docx_path) or str(docx_path),
                created_at=ts.replace(tzinfo=None),
                deleted_at=None,
                created_by_user_id=current_user.id if current_user is not None else None,
                search_text=build_search_text(subject=_subject, ref=raw_ref, body=_body_text),
            )
            db.add(book_row)
            db.flush()
            _logged_book = book_row
            initial_row = BookVersion(
                book_id=book_row.id,
                version_no=1,
                document_id=doc_row.id,
                template_id=template_id,
                fields=dict(fields),
                trigger="initial",
                status="none",
                manager_sig_embedded=embed_mgr,
                created_by_user_id=current_user.id if current_user is not None else None,
                created_at=ts.replace(tzinfo=None),
            )
            book_row.versions.append(initial_row)
            db.flush()
            _state_version = initial_row
        else:
            # Committed save but no book_categories row for cat_code: the doc
            # file is produced yet no Book is created, so it never appears in
            # Records. This is a misconfiguration (unseeded category), not a
            # normal path — log it loudly so the silent drop is diagnosable.
            log.warning(
                "Generated document %s committed but book_categories row for "
                "cat_code=%r is missing — no Book created, doc will NOT appear "
                "in Records.",
                doc_row.id,
                cat_code,
            )

    # ------------------------------------------------------------------
    # 11b-2. Per-path generation states (spec §4) — runs for new books AND
    # both revise scenarios (so a returned Material Request auto-resubmits,
    # a revised Violation goes back to awaiting_scan, an auto form
    # re-approves). ``chain`` books keep the existing none → submit flow,
    # and so does an ``in_app`` book whose operator picked no manager with a
    # login account: the signer is chosen in the Submit dialog, never here.
    # ------------------------------------------------------------------
    if commit and _logged_book is not None and _state_version is not None and is_scoped_author:
        # Scoped role: no approval steps, no signature, no manager —
        # Book/version stay "none" (their creation default),
        # including a revision. The approver is assigned only at submit time.
        _logged_book.doc_manager_id = None
        db.flush()
    if commit and _logged_book is not None and _state_version is not None and not is_scoped_author:
        _logged_book.doc_manager_id = signer.id if signer is not None else None
        if signing_path == "auto" and embed_mgr:
            _logged_book.approval_state = "approved"
            _state_version.status = "approved"
            inmate_violation_whatsapp.queue_send(db, _state_version)
            # WF-02 (by-design auto path): the manager's signature is embedded
            # at generation with no per-document sign action. Leave a trail of
            # consent-by-policy — attribute the embed to the generating user AND
            # the signing manager so an auto-signed record is auditable.
            db.add(
                AuditLog(
                    actor=(current_user.employee_id if current_user is not None else None),
                    action="auto_sign_embed",
                    entity_type="book",
                    entity_id=str(_logged_book.id),
                    payload=json.dumps(
                        {
                            "template_id": template_id,
                            "ref_number": raw_ref,
                            "signing_path": "auto",
                            "generated_by_user_id": (
                                current_user.id if current_user is not None else None
                            ),
                            "signing_manager_id": (signer.id if signer is not None else None),
                            "signing_manager_name": (
                                (signer.name_en or signer.name_ar) if signer is not None else None
                            ),
                        }
                    ),
                )
            )
            # Retain the paired DOCX/PDF for placement-correction history — a
            # no-op unless the generated copy actually carries a marked
            # manager drawing. Plan §5: automatically embedded manager
            # signatures with no recorded signing account are admin-only to
            # correct (signer_user_id=None), distinct from an approval-chain
            # signature.
            from app.services import signature_placement_service

            signature_placement_service.capture_initial_revision(
                db,
                version=_state_version,
                source_kind=signature_placement_service.SOURCE_KIND_AUTO_MANAGER,
                signer_user_id=None,
                docx_path=docx_path,
                primary_pdf_path=pdf_path,
                published_pdf_path=pdf_path,
            )
        elif signing_path == "scan":
            _logged_book.approval_state = "awaiting_scan"
            _state_version.status = "awaiting_scan"
        elif signing_path == "in_app":
            assignee_id: int | None = None
            if signer is not None and signer.user_id is not None:
                linked = db.get(User, signer.user_id)
                if linked is not None and linked.status == "active":
                    assignee_id = linked.id
            if assignee_id is not None:
                submitted_at = datetime.now(UTC).replace(tzinfo=None)
                _state_version.approval_steps.append(
                    BookApprovalStep(
                        book_id=_logged_book.id,
                        version_id=_state_version.id,
                        step_order=0,
                        stage_label="Signature",  # keep — test_generation_paths asserts it
                        assignee_user_id=assignee_id,
                        kind="approver",
                        state="pending",
                        created_at=submitted_at,
                    )
                )
                _logged_book.approval_state = "pending"
                _state_version.status = "pending"
                _logged_book.submitted_by_user_id = (
                    current_user.id if current_user is not None else None
                )
                from app.services import book_service

                book_service.capture_approval_context(
                    db,
                    _logged_book,
                    _state_version,
                    submitted_by_user_id=(current_user.id if current_user is not None else None),
                    submitted_at=submitted_at,
                )
        db.flush()

    # ------------------------------------------------------------------
    # 11b-3. Attachments (spec §6) — persist the resolved sources under
    # book_attachments/{book_id}/, record them on the book, and merge them
    # into the combined primary PDF (slot order, then free-form extras).
    # The merged file IS Document.pdf_path, so download / film-strip / email
    # all carry the combined PDF with zero further changes. Consumed staged
    # files are unlinked only after the commit (alongside the B1 loop).
    # ------------------------------------------------------------------
    if not commit and resolved_attachments and pdf_path is not None:
        from app.core.pdf_merge import build_pdf_package

        built = build_pdf_package(
            pdf_path,
            [
                (path, spec.original_name or path.name)
                for spec, path in _ordered_attachment_specs(resolved_attachments, slots)
            ],
        )
        pdf_path.write_bytes(built.pdf_bytes)
    if commit and _logged_book is not None and pdf_path is not None:
        if resolved_attachments:
            superseded_files.extend(
                str(path)
                for path in persist_attachment_sources(
                    _logged_book,
                    resolved_attachments,
                    slots,
                    current_user=current_user,
                    data_dir=settings.data_dir,
                )
            )
        elif attachments is not None and revise_book is not None:
            # Explicit empty list on revise clears the stored set.
            _logged_book.merged_attachment_paths = []
        db.flush()

    # ------------------------------------------------------------------
    # 11b. Phase 3 — auto-file this generation in the shared Correspondence Log.
    # Defensive: a logging failure must NEVER roll back or break generation.
    # Idempotent on (source_kind, book.id) so a revise re-fire updates in place.
    # ------------------------------------------------------------------
    if commit and _logged_book is not None:
        try:
            from app.services import correspondence_service

            correspondence_service.log_event(
                db,
                trigger="document_generated",
                source_kind="generated_doc",
                source_book_id=_logged_book.id,
                subject=(_logged_book.subject or template_id)[:255],
                employee_id=employee_id,
                submitter=(current_user.employee_id if current_user else None),
                entry_date=ts.date(),
                condition_fields={"category": cat_code, "template_id": template_id},
                direction="outgoing",
            )
        except Exception:
            log.warning(
                "correspondence auto-log failed for book %s",
                _logged_book.id,
                exc_info=True,
            )

    # ------------------------------------------------------------------
    # 12. Leave forms — insert Leave row (primary only)
    # ------------------------------------------------------------------
    leave_id: int | None = None
    #: Days whose absence rows a generated superseding leave overwrote.
    superseded_absences: list[date] = []
    #: A take-over changed an existing leave's status (leave cache to invalidate).
    gated_leave_changed = False
    if return_for_leave_id is not None:
        # Return-form filing: attach to the existing leave; no new register row.
        doc_row.leave_id = return_for_leave_id
        leave_id = return_for_leave_id
    elif commit and template_id in _LEAVE_FORM_IDS and employee_id is not None:
        leave_row = _make_leave_row(employee_id, template_id, fields, docx_path, ts)
        # Idempotency guard (WF-03): a client retry / double-submit / runaway
        # loop must not spam exact-duplicate Leave rows (the documented
        # 2026-03-26 incident inserted 300 identical sick rows). Reuse any
        # non-deleted row with the same natural key instead of inserting again.
        # A sign-gated form follows its ownership plan (plan_gated_leave).
        if gated_leave is None:
            existing_leave = _find_duplicate_leave(db, leave_row)
        else:
            from app.services import book_service

            existing_leave = (
                db.get(Leave, gated_leave.leave_id) if gated_leave.leave_id is not None else None
            )
            actor_id = current_user.id if current_user is not None else None
            if existing_leave is not None and gated_leave.move_dates:
                # A revision keeps its leave identity on corrected dates (and, for a
                # Leave Application, type) and its verdict until it is resubmitted.
                existing_leave.leave_type = leave_row.leave_type
                existing_leave.start_date = leave_row.start_date
                existing_leave.end_date = leave_row.end_date
                existing_leave.days = leave_row.days
                existing_leave.doc_path = leave_row.doc_path
            if existing_leave is not None and gated_leave.take_over:
                gated_leave_changed = book_service.set_leave_status(
                    db, existing_leave, "Pending", user_id=actor_id
                )
            if gated_leave.cancel_leave_id is not None:
                left_behind = db.get_one(Leave, gated_leave.cancel_leave_id)
                if book_service.set_leave_status(db, left_behind, "Cancelled", user_id=actor_id):
                    gated_leave_changed = True
        if existing_leave is not None:
            log.info(
                "leave-row dedup: reusing leave %d for employee %s (%s %s→%s)",
                existing_leave.id,
                employee_id,
                leave_row.leave_type,
                leave_row.start_date,
                leave_row.end_date,
            )
            doc_row.leave_id = existing_leave.id
            leave_id = existing_leave.id
        else:
            db.add(leave_row)
            db.flush()
            doc_row.leave_id = leave_row.id
            leave_id = leave_row.id

        # The rule lives in ``absence_service.SUPERSEDING_LEAVE_TYPES``: Sick,
        # Annual, Leave Permit, and Administrative Leave supersede; Passport
        # Release and Duty Resumption never supersede. Outside the if/else on
        # purpose — the dedup branch above reuses an existing row and never calls
        # ``db.add``, and a re-generated certificate is exactly when an operator
        # expects the correction to land.
        # Sign-gated leaves supersede only once approved (book_service._commit_approval_state).
        if absence_service.supersedes_absence(
            leave_row.leave_type
        ) and not form_policy.is_sign_gated_leave(template_id, leave_row.leave_type):
            # ``commit=False``: this is part of the document's unit of work, so a
            # failure in step 13 or later takes the supersede back with the rest.
            superseded_absences = absence_service.delete_absences_covered_by(
                db, employee_id, leave_row.start_date, leave_row.end_date, commit=False
            )

    # ------------------------------------------------------------------
    # 13. Violation form — insert Violation row
    # ------------------------------------------------------------------
    violation_id: int | None = None
    if commit and template_id in _VIOLATION_FORM_IDS and employee_id is not None:
        vio_row = _make_violation_row(employee_id, fields, docx_path, ts)
        db.add(vio_row)
        db.flush()
        doc_row.violation_id = vio_row.id
        violation_id = vio_row.id

    # Build primary result item
    doc_results: list[GenerationDocumentResult] = [
        GenerationDocumentResult(
            document_id=doc_row.id,
            template_id=template_id,
            role="primary",
            ref_number=raw_ref,
            docx_path=docx_path,
            pdf_path=pdf_path,
        )
    ]

    # ------------------------------------------------------------------
    # 14. Companion documents (same ref, same submission_id)
    # ------------------------------------------------------------------
    companion_rule = _COMPANION_RULES.get(template_id)
    if companion_rule is not None:
        companion_template_id = companion_rule(data)
        if companion_template_id is not None:
            # NOTE: companions reuse the primary's `data`, so a submitter is only
            # present if one was picked on the primary form. The Leave Undertaking
            # companion's adapter (_adapt_leave_undertaking) degrades gracefully
            # without one, leaving the submitter block blank.
            comp_filename = _build_docx_filename(companion_template_id, primary_name, ts)
            companion_artifact = artifact_service.produce_from_template(
                template_id=companion_template_id,
                data=data,
                destination=out_dir / comp_filename,
                stationery=paper,
                stamps=artifact_service.StampPlan(
                    level=(
                        revise_book.confidentiality if revise_book is not None else confidentiality
                    ),
                    reference=raw_ref if commit else None,
                    header_reference=commit and _classification is None,
                    aztec_corner=(
                        aztec_corner_for(companion_template_id, paper) if commit else None
                    ),
                ),
                converter=pdf_converter,
            )
            comp_docx_path = companion_artifact.docx_path
            comp_pdf_path = companion_artifact.conversion.pdf_path
            if companion_artifact.conversion.status == "error":
                log.warning(
                    "PDF conversion failed for companion %s: %s",
                    comp_docx_path,
                    companion_artifact.conversion.error,
                )

            comp_row = Document(
                employee_id=employee_id,
                template_id=companion_template_id,
                ref_number=raw_ref,
                docx_path=_rel(comp_docx_path) or str(comp_docx_path),
                pdf_path=_rel(comp_pdf_path),
                submission_id=submission_id,
                role="companion",
                # Companion docs never get their own leave/violation row
                leave_id=None,
                violation_id=None,
                created_by_user_id=current_user.id if current_user is not None else None,
            )
            db.add(comp_row)
            db.flush()

            doc_results.append(
                GenerationDocumentResult(
                    document_id=comp_row.id,
                    template_id=companion_template_id,
                    role="companion",
                    ref_number=raw_ref,
                    docx_path=comp_docx_path,
                    pdf_path=comp_pdf_path,
                )
            )

    # Publish one fixed-base-first package for every newly generated record.
    # The preserved base includes automatic companion forms, but never user-
    # managed papers; Document.pdf_path remains the normal combined download.
    if commit and _logged_book is not None and pdf_path is not None and pdf_path.is_file():
        from app.services import included_papers_service

        assert _state_version is not None
        included_papers_service.publish_generated_package(
            db,
            _logged_book,
            _state_version,
            doc_row,
            pdf_path,
            invalidate_revision=revise_book is not None,
            data_dir=settings.data_dir,
        )
        db.flush()

    # ------------------------------------------------------------------
    # 15. Commit
    # ------------------------------------------------------------------
    # A committed Resignation Letter records where the employee is headed —
    # inside this transaction, so it is atomic with the Document insert. Preview
    # (commit=False) must not touch the employee record.
    if commit and template_id == "Resignation Letter":
        _record_pending_resignation(
            db,
            employee,
            fields,
            actor_user_id=current_user.id if current_user is not None else None,
        )
    if before_commit is not None and commit and _logged_book is not None:
        before_commit(_logged_book.id)
    if defer_commit:
        db.flush()
    else:
        db.commit()
    db.refresh(doc_row)
    if gated_leave_changed and employee_id is not None:
        from app.services import leave_service

        leave_service._cache_invalidate_employee(employee_id)

    # B1: unlink superseded in-place-edit files NOW — transaction is durable.
    # If commit raised above, we never reach this point, so old files are safe.
    if superseded_files:
        _post_data_dir = get_settings().data_dir
        _post_data_dir_resolved = _post_data_dir.resolve()
        for _sup_rel in superseded_files:
            _sup_p = Path(_sup_rel)
            if not _sup_p.is_absolute():
                _sup_p = _post_data_dir / _sup_p
            try:
                _sup_resolved: Path = _sup_p.resolve()
            except OSError:
                continue
            if (
                _post_data_dir_resolved not in _sup_resolved.parents
                and _sup_resolved != _post_data_dir_resolved
            ):
                log.warning("Refusing to unlink path outside data_dir (post-commit): %s", _sup_p)
                continue
            with contextlib.suppress(OSError):
                _sup_p.unlink(missing_ok=True)

    return GenerationResult(
        submission_id=submission_id,
        ref_number=raw_ref,
        leave_id=leave_id,
        violation_id=violation_id,
        documents=doc_results,
        book_id=_logged_book.id if _logged_book is not None else None,
        superseded_absences=superseded_absences,
    )


def purge_orphan_draft_documents(db: Session) -> int:
    """Delete every preview-DRAFT document (rows + files) not referenced by a
    book_version. Idempotent maintenance routine. Returns the number removed."""
    referenced = select(BookVersion.document_id).where(BookVersion.document_id.is_not(None))
    rows = list(
        db.execute(
            select(Document).where(
                Document.ref_number == "DRAFT",
                Document.id.not_in(referenced),
            )
        )
        .scalars()
        .all()
    )
    data_dir = get_settings().data_dir
    for doc in rows:
        _unlink_document_files(doc, data_dir)
        db.delete(doc)
    db.commit()
    return len(rows)


def _authored_docx_of(db: Session, version: BookVersion) -> Path | None:
    """The version's committed docx on disk, or None."""
    if version.document_id is None:
        return None
    doc = db.get(Document, version.document_id)
    if doc is None or not doc.docx_path:
        return None
    p = Path(doc.docx_path)
    if not p.is_absolute():
        p = get_settings().data_dir / p
    return p if p.exists() else None


# General Book / Security Permit signing keeps the manager signature image
# + name + title together as one page-break-safe block (approval-signature-
# placement plan §3). Report shares docx_engine._pp_general_book but is
# deliberately excluded — its "التوقيع" label/date seal is untouched.
_KEEP_MANAGER_BLOCK_TOGETHER_TEMPLATES = frozenset({"General Book", "Security Permit"})


@dataclass(frozen=True, slots=True)
class SignedClosing:
    """The closing a Word-written paper will carry once *signer* signs it.

    ``keep``: as the author wrote it. ``replace``: ``written_name`` gives way to
    ``name`` and ``title``. ``unclear``: it names someone who cannot be replaced safely.
    ``unlisted``: it names another manager and the signer has no Managers entry."""

    action: Literal["keep", "replace", "unclear", "unlisted"]
    written_name: str = ""
    name: str = ""
    title: str = ""
    rewrite: artifact_service.ClosingRewrite | None = None
    closing_digest: str | None = None

    @property
    def requires_confirmation(self) -> bool:
        return self.closing_digest is not None

    @property
    def closing_lines(self) -> tuple[str, ...]:
        return self.rewrite.lines if self.requires_confirmation and self.rewrite else ()


def signed_closing(
    db: Session, version: BookVersion, *, signer_user_id: int, signer_names: Sequence[str] = ()
) -> SignedClosing:
    """Decide it from the paper alone: a book's linked manager follows the approver it is
    sent to, so it does not say whose name the author left on the page."""
    from docx import Document as WordDocument

    from app.core.constants import DEFAULT_MANAGER_NAME

    if version.fields or version.template_id not in _KEEP_MANAGER_BLOCK_TOGETHER_TEMPLATES:
        return SignedClosing("keep")
    source = _authored_docx_of(db, version)
    if source is None:
        return SignedClosing("keep")  # signing itself reports the missing file
    managers = list(db.scalars(select(Manager).order_by(Manager.active.desc(), Manager.id)))
    own = [manager for manager in managers if manager.user_id == signer_user_id]
    own.sort(key=lambda manager: manager.id != version.book.doc_manager_id)
    signer = tuple(
        name for name in (*signer_names, *(n for m in own for n in (m.name_ar, m.name_en))) if name
    )
    others = tuple(
        name
        for m in managers
        if m not in own
        for name in (m.name_ar, m.name_en)
        # Without a linked entry of their own, one under their name is theirs, not linked yet.
        if name
        and (own or m.user_id is not None or not signature_closing.is_same_person(name, signer))
    )
    # The default is a short form of a real manager's name, not one more person.
    if not signature_closing.is_same_person(DEFAULT_MANAGER_NAME, signer):
        others = (*others, DEFAULT_MANAGER_NAME)
    titles = tuple(m.title for m in managers if m.title)
    closing = signature_closing.read_closing(
        WordDocument(str(source)), signer_names=signer, other_names=others, titles=titles
    )
    if closing.action == "unclear":
        return SignedClosing("unclear", closing.name)
    name = title = ""
    if closing.action == "replace":
        named = next((m for m in own if m.active and (m.name_ar or m.name_en)), None)
        if named is None:
            return SignedClosing("unlisted", closing.name)
        name = (named.name_ar or named.name_en or "").strip()
        if closing.title_paragraph is not None:
            title = (named.title or "").strip()
    digest = None
    if closing.requires_confirmation:
        # A structured list preserves paragraph boundaries, including empty paragraphs.
        reviewed = [version.id, signer_user_id, closing.lines, closing.action, name, title]
        digest = hashlib.sha256(json.dumps(reviewed, ensure_ascii=False).encode()).hexdigest()
    return SignedClosing(
        closing.action,
        closing.name,
        name,
        title,
        artifact_service.ClosingRewrite(signer, others, titles, name, title, closing.lines),
        digest,
    )


def _closing_confirmation_error() -> AppError:
    return AppError(
        "SIGNATURE_CLOSING_CONFIRMATION",
        "Check the last lines of the paper again before signing.",
        http_status=409,
    )


def _require_signable_closing(closing: SignedClosing, confirmed_closing: str | None) -> None:
    if closing.action == "unclear":
        raise AppError(
            "SIGNATURE_CLOSING_UNCLEAR",
            "The paper does not clearly end with your name and title, so it was not signed. "
            "Return it to the author to correct them in Word.",
            http_status=409,
        )
    if closing.action == "unlisted":
        raise AppError(
            "SIGNATURE_CLOSING_UNLISTED",
            f"The paper closes with the name \u2068{closing.written_name}\u2069, and you have no "
            "active entry in Settings → Managers to print instead. It was not signed.",
            http_status=409,
        )
    if confirmed_closing != closing.closing_digest:
        raise _closing_confirmation_error()


def _sign_authored_docx(
    db: Session,
    *,
    version: BookVersion,
    source: Path,
    signer_signature_path: str,
    signer_names: Sequence[str] = (),
    signer_user_id: int | None = None,
    new_signature: bool = True,
    confirmed_closing: str | None = None,
    output_dir: Path | None = None,
    converter: artifact_service.PdfConverter | None = None,
) -> artifact_service.ArtifactResult:
    """Signed artifact for a Word-authored book: copy docx → stamp signature →
    convert. The paper already carries ref/date/footer/Aztec from its own
    render — nothing is re-generated (re-rendering from the empty ``fields``
    blob is what blanked signed Word books, 2026-07-19). Only a closing that
    names another manager changes, on the signed copy (``signed_closing``)."""
    from app.core import docx_engine
    from app.core.constants import DEFAULT_MANAGER_NAME, DEFAULT_MANAGER_TITLE
    from app.services import settings_service

    book = version.book
    # The signed copy belongs beside its unsigned sibling, so it takes the
    # version's own template id — not a hardcoded "General Book". A permit
    # letter signed here would otherwise land in the General Book output dir
    # under a GeneralBook_ filename.
    template_id = version.template_id or "General Book"
    out_dir = output_dir or _output_dir_for_admin(template_id)
    out_dir.mkdir(parents=True, exist_ok=True)
    ts = datetime.now()
    docx_name = _build_docx_filename(template_id, book.ref_number.replace("/", "-"), ts)
    destination = out_dir / docx_name.replace(".docx", "_signed.docx")

    # Anchor candidates: the signer (a delegated approver may have typed their
    # own closing in Word), the linked manager, then the default manager.
    # A paper that closes with another manager's name takes the signer's instead.
    closing = (
        signed_closing(db, version, signer_user_id=signer_user_id, signer_names=signer_names)
        if signer_user_id is not None
        else SignedClosing("keep")
    )
    if new_signature:
        _require_signable_closing(closing, confirmed_closing)
    elif closing.action != "keep":
        # The lost signed copy carried either name, depending on when it was signed.
        raise AppError(
            "SIGNATURE_CLOSING_UNKNOWN",
            "The signed copy is missing, and the name it was signed under is not known.",
            http_status=409,
        )
    names: list[str] = [closing.name] if closing.name else []
    names += signer_names
    linked_manager = (
        db.get(Manager, book.doc_manager_id) if book.doc_manager_id is not None else None
    )
    if linked_manager is not None:
        names += [n for n in (linked_manager.name_ar, linked_manager.name_en) if n]
    names.append(DEFAULT_MANAGER_NAME)

    keep_together = template_id in _KEEP_MANAGER_BLOCK_TOGETHER_TEMPLATES
    manager_title = None
    if keep_together:
        manager_title = (
            linked_manager.title if linked_manager is not None else DEFAULT_MANAGER_TITLE
        )
        if closing.action == "replace":
            manager_title = closing.title or None

    _appearance = settings_service.get_settings(db)
    try:
        artifact = artifact_service.produce_from_docx(
            source_path=source,
            destination=destination,
            stamps=artifact_service.StampPlan(
                level=book.confidentiality,
                signature=artifact_service.SignatureStamp(
                    image_path=Path(signer_signature_path),
                    anchor_names=tuple(names),
                    size_mm=_appearance.signature_size_mm,
                    boldness=_appearance.signature_boldness,
                    date_below=(
                        ts.strftime("%d/%m/%Y") if book.ref_number.startswith("REPORT-") else None
                    ),
                    keep_manager_block_together=keep_together,
                    manager_title=manager_title,
                    closing=closing.rewrite,
                ),
            ),
            converter=converter or convert_docx_to_pdf,
        )
    except docx_engine.SignatureAnchorAmbiguousError as exc:
        log.error(
            "signature anchor ambiguous for book %s (%s) — %s candidates",
            book.id,
            destination.name,
            exc,
        )
        raise AppError(
            "SIGNATURE_ANCHOR_AMBIGUOUS",
            "تعذر تحديد موضع التوقيع بثقة — الكتاب يحتوي أكثر من كتلة إغلاق محتملة",
            http_status=409,
        ) from exc
    except artifact_service.ArtifactStampError as exc:
        if exc.operation == "closing":
            raise _closing_confirmation_error() from exc
        # A "signed" paper with no visible signature is the exact defect class
        # this path exists to fix — fail LOUDLY, like the rich path does when
        # its render fails, and don't leave the half-made copy behind.
        log.error(
            "signature stamp failed for book %s (%s) — sig=%s",
            book.id,
            destination.name,
            signer_signature_path,
        )
        raise AppError(
            "SIGNATURE_STAMP_FAILED",
            "تعذر إدراج التوقيع في الكتاب — تحقق من ملف التوقيع ثم أعد المحاولة",
            http_status=409,
        ) from exc

    docx_path = artifact.docx_path
    if artifact.conversion.status == "error":
        log.error("Signed PDF conversion crashed for %s: %s", docx_path, artifact.conversion.error)
    elif artifact.conversion.status == "unavailable":
        log.warning("Signed PDF unavailable for %s — returning signed DOCX", docx_path)

    return artifact


def freeze_stage_signature(
    version: BookVersion, *, stage: str, signature_path: Path, user_id: int, note: str | None
) -> dict[str, Any]:
    """Retain immutable image bytes and facts, independent of later profile edits."""
    fields = version.fields or {}
    raw_signing = fields.get(_SIGNING_KEY)
    if not isinstance(raw_signing, dict):
        inherited: dict[str, Any] = next(
            (
                snapshot
                for earlier in reversed(version.book.versions)
                if earlier.version_no < version.version_no
                and isinstance(snapshot := (earlier.fields or {}).get(_SIGNING_KEY), dict)
            ),
            {},
        )
        # A revision is its own paper: it never signs from an earlier one's inputs.
        raw_signing = {k: v for k, v in inherited.items() if k not in (_RENDER_KEY, _SIGNED_AS_KEY)}
    signing: dict[str, Any] = dict(raw_signing)
    raw_stages = signing.get("stages")
    stages = dict(raw_stages) if isinstance(raw_stages, dict) else {}
    root = get_settings().data_dir
    destination = (
        root
        / "approval_signatures"
        / str(version.id)
        / f"{uuid.uuid4().hex}{signature_path.suffix}"
    )
    destination.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(signature_path, destination)
    stages[stage] = {
        "signature_path": destination.relative_to(root).as_posix(),
        "user_id": user_id,
        "note": note,
        "signed_on": datetime.now().strftime("%d/%m/%Y"),
    }
    signing["stages"] = stages
    return signing


def render_signed_artifact(
    db: Session,
    *,
    version: BookVersion,
    signer_signature_path: str,
    signer_names: Sequence[str] = (),
    signer_user_id: int | None = None,
    new_signature: bool,
    confirmed_closing: str | None = None,
    output_dir: Path | None = None,
    converter: artifact_service.PdfConverter | None = None,
    signing_snapshot: dict[str, Any] | None = None,
    approval_stage: str | None = None,
) -> artifact_service.ArtifactResult:
    """Produce the approved artifact, adding the signer's manager signature only
    when the form has a slot. Forms without one copy the retained original
    DOCX unchanged, preserving all signatures and generation-time content.
    Return the retained ``ArtifactResult`` (DOCX + PDF conversion outcome);
    callers keep their existing publication and paired-artifact behavior.

    A version with a frozen snapshot prints the text its unsigned paper printed,
    except the manager block: it is read now from the final signer's ``Manager``
    row (the one the book names, if it is theirs), or from the book's manager
    when they have none, or names the signer themselves when neither exists. A
    re-render without a new signature prints that block as it was signed.

    Reuses the version's stored ``template_id`` + ``fields`` + the book's
    employee. Does NOT allocate a ref, Book, or new version — this is a derived
    artifact. PDF conversion can fail / return None (no Word on the host); the
    conversion outcome on the returned ``ArtifactResult`` tells the caller.

    Word-authored versions (``fields == {}``) carry their truth in the DOCX,
    not in re-renderable fields — those are signed in place via
    ``_sign_authored_docx``; ``signer_names`` feeds its anchor search. A
    fields-less version whose docx is GONE fails loudly: falling through to
    the template re-render would reproduce the blank signed paper.
    """
    book = version.book
    if not version.fields:
        authored = _authored_docx_of(db, version)
        if authored is None:
            raise AppError(
                "SOURCE_DOCX_MISSING",
                "ملف الكتاب الأصلي غير موجود على القرص — لا يمكن التوقيع",
                http_status=409,
            )
        return _sign_authored_docx(
            db,
            version=version,
            source=authored,
            signer_signature_path=signer_signature_path,
            signer_names=signer_names,
            signer_user_id=signer_user_id,
            new_signature=new_signature,
            confirmed_closing=confirmed_closing,
            output_dir=output_dir,
            converter=converter,
        )
    template_id = version.template_id or ""
    if template_id not in TEMPLATE_FILES:
        raise AppError(
            "TEMPLATE_UNKNOWN",
            f"Unknown template {template_id!r}",
            details={"template_id": template_id},
        )
    if not DocxEngine(get_settings().templates_dir).has_manager_signature_slot(template_id):
        # Approval adds no drawing to a paper without a manager slot. Its retained
        # DOCX is authoritative, including pre-snapshot/unmarked signatures and
        # signatures whose saved profile image has since changed or disappeared.
        source = _authored_docx_of(db, version)
        if source is None:
            raise AppError(
                "SOURCE_DOCX_MISSING",
                "ملف الكتاب الأصلي غير موجود على القرص — لا يمكن التوقيع",
                http_status=409,
            )
        out_dir = output_dir or _output_dir_for_admin(template_id)
        return artifact_service.produce_from_docx(
            source_path=source,
            destination=out_dir / f"{source.stem}_signed.docx",
            converter=converter or convert_docx_to_pdf,
        )
    employee = db.get(Employee, book.employee_id) if book.employee_id else None
    fields = dict(version.fields or {})
    if signing_snapshot is not None:
        # A pre-snapshot paper's recovered choices, render-only (leave_record_sync).
        fields[_SIGNING_KEY] = dict(signing_snapshot)
    signing = fields.get(_SIGNING_KEY)
    signing = signing if isinstance(signing, dict) else {}
    # Replay the generation's employee/submitter signature choice.
    embed_signature = {"employee": signing.get("employee") is True}
    raw_submitter_id = signing.get("submitter_id")
    submitter_id = (
        raw_submitter_id
        if isinstance(raw_submitter_id, int) and db.get(Submitter, raw_submitter_id) is not None
        else None
    )

    # A branch stage is not the final signature: a named manager block already
    # belongs to the assigned project manager. An unnamed one takes the branch signer.
    final = approval_stage != "branch_manager"
    block_signer = signer_user_id
    if not final and book.doc_manager_id is not None:
        block_signer = next(
            (
                step.assignee_user_id
                for step in version.approval_steps
                if step.stage_label == "project_manager"
            ),
            None,
        )
    own_ids = (
        []
        if block_signer is None
        else db.scalars(
            select(Manager.id)
            .where(Manager.user_id == block_signer)
            .order_by(Manager.active.desc(), Manager.id)
        ).all()
    )
    manager_id = book.doc_manager_id
    if own_ids and manager_id not in own_ids:
        manager_id = own_ids[0]
    data = _build_template_data(
        db,
        template_id=template_id,
        employee=employee,
        employee_id=book.employee_id,
        fields=fields,
        # The manager chosen at generation is recorded on book.doc_manager_id,
        # NOT in version.fields — re-render with it so the signed copy keeps the
        # same verifier name/title (else the {{ manager_name }} cell renders
        # blank; SC-0425 regression).
        manager_id=manager_id,
        submitter_id=submitter_id,
        embed_signature=embed_signature,
        current_user=None,
        signed_by_user_id=signer_user_id if final else None,
    )
    frozen = replay_render_inputs(signing, data)
    if frozen is not None:
        for key in ("manager_name", "manager_title"):
            if key in data:
                frozen[key] = data[key]
            else:
                frozen.pop(key, None)  # Never leave an earlier manager's title.
        data = frozen
    signed_as: dict[str, Any] | None = None
    if signer_user_id is not None and final:
        if not new_signature:
            previous = signing.get(_SIGNED_AS_KEY)
            if isinstance(previous, dict) and previous.get("user_id") == signer_user_id:
                # Never re-read the signer's row, which may have changed since.
                for key in ("manager_name", "manager_title"):
                    data.pop(key, None)
                    if key in previous:
                        data[key] = previous[key]
        elif isinstance(fields.get(_SIGNING_KEY), dict):
            # A paper without a snapshot gets none: that would enroll it in the sign gate.
            signed_as = {"user_id": signer_user_id} | {
                key: data[key] for key in ("manager_name", "manager_title") if key in data
            }
    if _replayed_submitter_signs(template_id, signing, submitter_id, embed_signature):
        assert submitter_id is not None  # _replayed_submitter_signs requires it
        data["employee_sig_path"] = _submitter_sign_path(db, submitter_id)
    # Administrative Leave's ``today`` is the branch section's date: once the
    # branch stage is frozen, keep its own signing day (restored by
    # _build_template_data) rather than the project manager's.
    branch_date_frozen = (
        template_id in form_policy.BRANCH_MANAGER_STAGE_FORMS
        and approval_stage != "branch_manager"
        and bool(data.get("branch_manager_sig_path"))
    )
    if template_id in _MANAGER_SIGN_DATE_FORMS and not branch_date_frozen:
        signed_on = (
            version.signed_at.replace(tzinfo=UTC).astimezone()
            if version.signed_at is not None
            else datetime.now()
        )
        data["today"] = signed_on.strftime("%d/%m/%Y")
    # Inject the approver's signature into the manager signature slot.
    data["sig1_path"] = "" if approval_stage == "branch_manager" else signer_signature_path
    if frozen is None and template_id in CLASSIFIED_BOOK_FORMS:
        # No current_user here: the footer keeps the submitter's G-number, as
        # printed on the unsigned paper.
        from app.services import book_service

        data["submitter_g"] = book_service.submitter_g_number(db, book) or ""

    # Resolve the classified papers' recipient_id → recipient_name on the
    # REQUEST session (mirrors the generate path) so the adapter never opens a
    # second session.
    if (
        frozen is None
        and template_id in CLASSIFIED_BOOK_FORMS
        and data.get("recipient_id") is not None
        and not data.get("recipient_name")
    ):
        from app.services import recipient_service

        try:
            resolved = recipient_service.resolve_name(db, int(data["recipient_id"]))
        except (TypeError, ValueError):
            resolved = None
        if resolved:
            data["recipient_name"] = resolved

    out_dir = output_dir or _output_dir_for_admin(template_id)
    out_dir.mkdir(parents=True, exist_ok=True)
    ts = datetime.now()
    docx_name = _build_docx_filename(
        template_id, (employee.name_en if employee is not None else "signed") or "signed", ts
    )
    if template_id in CLASSIFIED_BOOK_FORMS or template_id in VEHICLE_LETTER_FORMS:
        data["ref"] = book.ref_number
    from app.services import settings_service

    # The signed copy keeps the paper the approver reviewed.
    stationery = issued_stationery(_authored_docx_of(db, version)) or new_stationery(
        template_id,
        book.employee_id,
        fields,
        chosen=cast(Stationery | None, fields.get(STATIONERY_KEY)),
        rules=settings_service.get_paper_rules(db),
    )
    if frozen is not None:
        generated_from = signing[_RENDER_KEY]["template_sha256"]
        signing_from = _template_sha256(template_id, stationery)
        if generated_from != signing_from:
            log.warning(
                "Template changed since generation for version %s: generated from %s, "
                "signing with %s",
                version.id,
                generated_from,
                signing_from,
            )
    signed_artifact = artifact_service.produce_from_template(
        template_id=template_id,
        data=data,
        destination=out_dir / docx_name.replace(".docx", "_signed.docx"),
        stationery=stationery,
        stamps=artifact_service.StampPlan(
            level=book.confidentiality,
            reference=book.ref_number,
            header_reference=template_id not in CLASSIFIED_BOOK_FORMS
            and template_id not in VEHICLE_LETTER_FORMS,
            aztec_corner=aztec_corner_for(template_id, stationery),
            sync_general_book_footer=syncs_general_book_footer(template_id),
        ),
        converter=converter or convert_docx_to_pdf,
    )
    if signed_as is not None:  # Recorded only for a paper that was rendered.
        if signing_snapshot is not None:
            signing_snapshot[_SIGNED_AS_KEY] = signed_as
        else:
            version.fields = {
                **version.fields,
                _SIGNING_KEY: {**signing, _SIGNED_AS_KEY: signed_as},
            }
    docx_path = signed_artifact.docx_path
    if signed_artifact.conversion.status == "error":
        log.error(
            "Signed PDF conversion crashed for %s: %s",
            docx_path,
            signed_artifact.conversion.error,
        )
    if signed_artifact.conversion.status in {"unavailable", "error"}:
        log.warning("Signed PDF unavailable for %s — conversion returned no file", docx_path)

    return signed_artifact


def download_filename_for(
    row: Document,
    ext: str,
    *,
    db: Session | None = None,
    version: BookVersion | None = None,
) -> str:
    """Filename for a document download, per export-naming rules (spec 2026-07-01).

    ``version`` is the caller's already-authorized owning revision. For a
    classified book form, the filename subject comes from that revision's
    frozen ``approval_context`` snapshot when present; a historical revision
    with no trustworthy snapshot gets an empty subject rather than leaking
    the book's current (possibly later) subject onto old bytes. Only the
    current revision falls back to the live ``Book.subject``.
    """
    from app.core.export_naming import book_download_filename, export_filename

    if row.template_id in CLASSIFIED_BOOK_FORMS and db is not None:
        resolved_version = version
        if resolved_version is None:
            resolved_version = (
                db.execute(select(BookVersion).where(BookVersion.document_id == row.id))
                .scalars()
                .first()
            )
        if resolved_version is not None and resolved_version.book is not None:
            book = resolved_version.book
            context = (
                resolved_version.approval_context
                if isinstance(resolved_version.approval_context, dict)
                else {}
            )
            context_subject = context.get("subject")
            current = max(book.versions, key=lambda v: v.version_no, default=None)
            is_current = current is not None and current.id == resolved_version.id
            if isinstance(context_subject, str):
                subject = context_subject
            elif is_current:
                subject = book.subject or ""
            else:
                subject = ""
            return book_download_filename(
                ref=book.ref_number,
                subject=subject,
                when=resolved_version.created_at,
                ext=ext,
            )

    meta = load_fields_meta().get(row.template_id) or {}
    arabic_name = meta.get("name_ar", "")
    is_sick = row.leave is not None and row.leave.leave_type == "Sick Leave"
    return export_filename(
        employee_id=row.employee_id,
        ref_number=row.ref_number,
        template_id=row.template_id,
        arabic_name=arabic_name,
        is_sick_leave=is_sick,
        ext=ext,
    )
