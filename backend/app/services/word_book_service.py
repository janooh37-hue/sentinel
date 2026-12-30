"""word_book_service — create a classified (or plain) Word-editing book session.

Creates a Book row + reserved ref + a rendered working docx, then opens an
active BookEditSession so Word can edit it over WebDAV.
"""

from __future__ import annotations

import contextlib
import os
import secrets
import shutil
import threading
import uuid
from collections.abc import Sequence
from copy import deepcopy
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import pymupdf
from sqlalchemy import func
from sqlalchemy.orm import Session

from app.api.errors import AppError
from app.config import get_settings
from app.core import form_policy, manager_override
from app.core.book_template_retokenize import read_general_book_fields
from app.core.book_text import build_search_text, docx_to_text
from app.core.classifications import (
    classified_ref,
    get_classification,
)
from app.core.constants import DEFAULT_MANAGER_NAME, TEMPLATE_FILES
from app.core.docx_engine import aztec_corner_for
from app.core.docx_external import require_safe_docx
from app.core.scoped_roles import is_scoped_role, scoped_role
from app.core.stationery import (
    STATIONERY_KEY,
    Stationery,
    issued_stationery,
    new_stationery,
)
from app.db.models import (
    Book,
    BookCategory,
    BookEditSession,
    BookVersion,
    Document,
    Employee,
    User,
)
from app.db.repos import classified_refs_repo
from app.schemas.book import (
    BookConfidentiality,
    GenerateAttachmentSpec,
    TemplateSessionRead,
    WordSessionDetailRead,
)
from app.services import (
    artifact_service,
    book_service,
    book_template_service,
    document_service,
    employee_service,
    manager_service,
    settings_service,
)
from app.services._pdf_executor import convert_docx_to_pdf
from app.services.document_service import GENERAL_BOOK_BODY_SENTINEL

# Every Word book renders on the ONE General Book template — the same file the
# rich-editor path fills — so both authoring surfaces produce identical paper.
_TEMPLATE_ID = "General Book"


@dataclass
class WordSessionInfo:
    book_id: int
    ref_number: str
    token: str
    filename: str  # ref slug + ".docx"
    word_url: str  # ms-word:ofe|u|{public_base_url}/dav/{token}/{filename}
    dav_url: str


def create_word_book(
    db: Session,
    *,
    user: User,
    classification_code: str | None,
    recipient_id: int | None,
    subject: str,
    cc: list[str] | str | None,
    manager_id: int | None,
    template_name: str | None = None,
    table_rows: list[dict[str, str]] | None = None,
    confidentiality: BookConfidentiality = "general",
    recipient_name: str | None = None,
    body_html: str = "",
    body_docx: Path | None = None,
    reference_line: str = "",
    commit: bool = True,
    attachments: Sequence[GenerateAttachmentSpec] | None = None,
    record_access_user: User | None = None,
    stationery: Stationery | None = None,
) -> WordSessionInfo:
    """Create a General Book with a working docx for Word.

    Every book takes its ref from the classified register
    (``1/{tab}/GSSG/{serial}``), so a classification is required — same rule as
    the rich-editor path. Returns a WordSessionInfo with the ms-word: URL to
    hand to the browser.
    """
    settings = get_settings()

    # ------------------------------------------------------------------
    # 1. Resolve classification → ref; template is always the General Book
    # ------------------------------------------------------------------
    if classification_code is None:
        raise AppError(
            "CLASSIFICATION_REQUIRED",
            "General Book requires a classification (التبويب) — every book "
            "takes its ref from the classified register",
            http_status=422,
        )
    cls = get_classification(classification_code)
    if cls is None:
        raise AppError(
            "UNKNOWN_CLASSIFICATION",
            f"Classification code {classification_code!r} is not in the registry",
            http_status=422,
        )
    library_template: Path | None = None
    if template_name is not None:
        library_template = book_template_service.resolve_template_path(template_name)
    template_file = TEMPLATE_FILES[_TEMPLATE_ID]
    template_path = settings.templates_dir / template_file
    if not template_path.exists():
        raise AppError(
            "TEMPLATE_MISSING",
            f"Template file {template_file!r} not found on disk",
            http_status=409,
            details={"file": template_file},
        )
    signer = manager_service.effective_signer(db, manager_id, template_id=_TEMPLATE_ID)
    attachment_specs = list(attachments or [])
    slots = document_service._validate_attachment_slots(
        _TEMPLATE_ID, attachment_specs, require_slots=True
    )
    resolved_attachments = document_service._resolve_attachment_sources(
        db, attachment_specs, record_access_user=record_access_user
    )
    serial = classified_refs_repo.allocate_classified_serial(db)
    ref = classified_ref(cls.tab, serial)

    # ------------------------------------------------------------------
    # 2. Insert Book (flush to get PK before writing the file)
    # ------------------------------------------------------------------
    if db.get(BookCategory, "GS") is None:
        db.add(BookCategory(id="GS", prefix="GS"))
        db.flush()

    book = Book(
        category_id="GS",
        ref_number=ref,
        subject=subject,
        confidentiality=confidentiality,
        classification_code=classification_code,
        approval_state="none",
        submitted_by_user_id=user.id,
        created_by_user_id=user.id,
        doc_manager_id=manager_id,
    )
    db.add(book)
    db.flush()  # get book.id
    consumed = (
        document_service.persist_attachment_sources(
            book, resolved_attachments, slots, current_user=user, data_dir=settings.data_dir
        )
        if resolved_attachments
        else []
    )

    # ------------------------------------------------------------------
    # 3. Build output path
    # ------------------------------------------------------------------
    filename = ref.replace("/", "-") + ".docx"
    output_path = settings.data_dir / "editing" / f"book-{book.id}" / filename

    # ------------------------------------------------------------------
    # 4. Build template data dict — routed through the SAME General Book
    # adapter as the rich-editor path (DocxEngine.fill applies
    # _adapt_general_book: dd-mm-yyyy date, CC newline join + font fix,
    # default manager name). ``body`` carries the sentinel with an empty
    # body_html so the {{ body }} anchor is cleared cleanly — the operator
    # writes the body in Word.
    # ------------------------------------------------------------------
    data: dict[str, Any] = {
        "ref": ref,
        "subject": subject,
        "body": GENERAL_BOOK_BODY_SENTINEL,
        "body_html": body_html,
        "recipient_name": (
            recipient_name if recipient_name is not None else _resolve_recipient(db, recipient_id)
        ),
        "reference_line": reference_line,
        "cc": cc,
        "submitter_g": user.employee_id or "",
    }

    if table_rows is not None:
        data["table_rows"] = [{k: str(v) for k, v in row.items()} for row in table_rows]

    # Manager name/title (same tokens as General Book: manager_name, manager_title).
    # The signature is placed by the printed name, so a caller that names no
    # manager (the forms require one) still gets the default name to sign over.
    data["manager_name"] = DEFAULT_MANAGER_NAME
    if signer is not None:
        manager_override.apply(
            data,
            {
                "name_en": signer.name_en,
                "name_ar": signer.name_ar,
                "title": signer.title,
                "sig_path": manager_service.signature_str(db, signer),
            },
            embed=False,
            prefer_arabic=True,
        )

    # ------------------------------------------------------------------
    # 5. Render the working docx. General Book's reference and Code 39 symbol
    # are template content, so this path applies no legacy footer sync or Aztec
    # stamp.
    # ------------------------------------------------------------------
    try:
        artifact = artifact_service.produce_from_template(
            template_id=_TEMPLATE_ID,
            data=data,
            destination=output_path,
            template_path=library_template,
            stationery=new_stationery(
                _TEMPLATE_ID, chosen=stationery, rules=settings_service.get_paper_rules(db)
            ),
            stamps=artifact_service.StampPlan(
                level=book.confidentiality,
                reference=ref,
                aztec_corner=aztec_corner_for(_TEMPLATE_ID),
            ),
            convert_pdf=False,
            collision="exact",
        )
    except FileNotFoundError:
        if library_template is not None:
            raise AppError(
                "TEMPLATE_MISSING",
                f"القالب '{template_name}' غير موجود في المكتبة",
                http_status=409,
            ) from None
        raise
    output_path = artifact.docx_path

    # ------------------------------------------------------------------
    # 6. Insert BookEditSession + commit everything atomically
    # ------------------------------------------------------------------
    token = secrets.token_urlsafe(32)
    session = BookEditSession(
        book_id=book.id,
        user_id=user.id,
        token=token,
        working_path=str(output_path),
        state="active",
        template_name=library_template.name if library_template is not None else None,
    )
    db.add(session)
    try:
        if body_docx is not None:
            _copy_general_book_body(body_docx, output_path)
        if commit:
            db.commit()
        else:
            db.flush()
    except Exception:
        db.rollback()
        artifact_service.cleanup_created(artifact, allowed_root=output_path.parent)
        raise
    if commit:
        for path in consumed:
            with contextlib.suppress(OSError):
                path.unlink(missing_ok=True)

    # ------------------------------------------------------------------
    # 7. Build URLs
    # ------------------------------------------------------------------
    base_url = settings.public_base_url.rstrip("/")
    dav_url = f"{base_url}/dav/{token}/{filename}"
    word_url = f"ms-word:ofe|u|{dav_url}"

    return WordSessionInfo(
        book_id=book.id,
        ref_number=ref,
        token=token,
        filename=filename,
        word_url=word_url,
        dav_url=dav_url,
    )


def _copy_general_book_body(source_path: Path, destination_path: Path) -> None:
    """Copy only the authored body between the canonical introduction and closing.

    Splice after rendering: literal Jinja in Word content is not a template.
    Keep the new letterhead, addressee, reference and unsigned manager block.
    """
    from docx import Document as WordDocument
    from docx.opc.constants import CONTENT_TYPE as CT
    from docx.opc.constants import RELATIONSHIP_TYPE as RT
    from docx.opc.packuri import PackURI
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn
    from docx.parts.numbering import NumberingPart

    source = WordDocument(str(source_path))
    destination = WordDocument(str(destination_path))

    def bounds(doc: Any) -> tuple[Any, Any] | None:
        intro = next((p for p in doc.paragraphs if p.text.startswith("يطيب لنا")), None)
        if intro is None:
            return None
        for sibling in intro._p.itersiblings():
            text = "".join(t.text or "" for t in sibling.iter(qn("w:t")))
            if text.strip() == "للتفضل بالعلم وإجراءاتكم":
                return intro._p, sibling
        return None

    source_bounds, destination_bounds = bounds(source), bounds(destination)
    if source_bounds is None or destination_bounds is None:
        # ponytail: canonical labels bound body copying; use stored bookmarks for arbitrary layouts.
        return
    intro, closing = source_bounds
    fragments = []
    for sibling in intro.itersiblings():
        if sibling is closing:
            break
        fragments.append(deepcopy(sibling))

    package = destination.part.package
    parts: dict[Any, Any] = {}

    def copy_part(part: Any) -> Any:
        if part not in parts:
            name = part.partname
            new_name = package.next_partname(f"{name.rsplit('/', 1)[0]}/derived%d_{name.filename}")
            copied = type(part).load(new_name, part.content_type, part.blob, package)
            parts[part] = copied
            for rel in part.rels.values():
                target = rel.target_ref if rel.is_external else copy_part(rel.target_part)
                copied.rels.add_relationship(rel.reltype, target, rel.rId, rel.is_external)
        return parts[part]

    relationship_ids: dict[str, str] = {}
    style_ids: dict[str, str] = {}
    numbering_ids: dict[str, str] = {}
    abstract_ids: dict[str, str] = {}
    numbering = next(
        (
            rel.target_part.element
            for rel in destination.part.rels.values()
            if rel.reltype == RT.NUMBERING
        ),
        None,
    )
    source_numbering = next(
        (
            rel.target_part.element
            for rel in source.part.rels.values()
            if rel.reltype == RT.NUMBERING
        ),
        None,
    )

    def copy_number(value: str, *, abstract: bool = False) -> str:
        nonlocal numbering
        if source_numbering is None:
            return value
        mapping = abstract_ids if abstract else numbering_ids
        if value not in mapping:
            tag, attribute = (
                ("w:abstractNum", "w:abstractNumId") if abstract else ("w:num", "w:numId")
            )
            original = source_numbering.find(f"./{qn(tag)}[@{qn(attribute)}='{value}']")
            if original is None:
                return value
            if numbering is None:
                part = NumberingPart(
                    PackURI("/word/numbering.xml"),
                    CT.WML_NUMBERING,
                    OxmlElement("w:numbering"),
                    destination.part.package,
                )
                destination.part.relate_to(part, RT.NUMBERING)
                numbering = part.element
            new_id = str(
                max((int(n.get(qn(attribute))) for n in numbering.findall(qn(tag))), default=-1) + 1
            )
            mapping[value] = new_id
            copied = deepcopy(original)
            copied.set(qn(attribute), new_id)
            numbering.append(copied)
            if not abstract:
                ref = copied.find(qn("w:abstractNumId"))
                ref.set(qn("w:val"), copy_number(ref.get(qn("w:val")), abstract=True))
            remap(copied)
        return mapping[value]

    def copy_style(value: str) -> str:
        if value not in style_ids:
            original = source.styles.element.find(
                f"./{qn('w:style')}[@{qn('w:styleId')}='{value}']"
            )
            if original is None:
                return value
            new_id = f"Derived_{value}"
            style_ids[value] = new_id
            copied = deepcopy(original)
            copied.set(qn("w:styleId"), new_id)
            copied.attrib.pop(qn("w:default"), None)
            destination.styles.element.append(copied)
            remap(copied)
        return style_ids[value]

    def remap(element: Any) -> None:
        for node in element.iter():
            if node.tag in {
                qn(f"w:{tag}")
                for tag in (
                    "pStyle",
                    "rStyle",
                    "tblStyle",
                    "basedOn",
                    "next",
                    "link",
                    "styleLink",
                    "numStyleLink",
                )
            }:
                node.set(qn("w:val"), copy_style(node.get(qn("w:val"))))
            elif node.tag == qn("w:numId"):
                node.set(qn("w:val"), copy_number(node.get(qn("w:val"))))
            for attribute in ("r:id", "r:embed", "r:link"):
                old_id = node.get(qn(attribute))
                if old_id is None:
                    continue
                if old_id not in relationship_ids:
                    rel = source.part.rels[old_id]
                    target = rel.target_ref if rel.is_external else copy_part(rel.target_part)
                    relationship_ids[old_id] = destination.part.relate_to(
                        target, rel.reltype, rel.is_external
                    )
                node.set(qn(attribute), relationship_ids[old_id])

    new_intro, new_closing = destination_bounds
    for sibling in list(new_intro.itersiblings()):
        if sibling is new_closing:
            break
        sibling.getparent().remove(sibling)
    for fragment in fragments:
        remap(fragment)
        new_closing.addprevious(fragment)
    destination.save(str(destination_path))


def get_word_session_detail(db: Session, *, user: User, book_id: int) -> WordSessionDetailRead:
    session = db.query(BookEditSession).filter_by(book_id=book_id, state="active").one_or_none()
    if session is None:
        raise AppError(
            "NO_ACTIVE_SESSION", "No active editing session for this book", http_status=409
        )
    if session.user_id != user.id:
        raise AppError(
            "WORD_SESSION_NOT_OWNER", "This Word session belongs to another user", http_status=403
        )
    book = db.get(Book, book_id)
    if book is None:
        raise AppError("BOOK_NOT_FOUND", f"Book {book_id} not found", http_status=404)
    working = Path(session.working_path)
    subject, recipient, cc = read_general_book_fields(working)
    dav_url = f"{get_settings().public_base_url.rstrip('/')}/dav/{session.token}/{working.name}"
    return WordSessionDetailRead(
        book_id=book_id,
        ref_number=book.ref_number,
        token=session.token,
        filename=working.name,
        word_url=f"ms-word:ofe|u|{dav_url}",
        dav_url=dav_url,
        created_at=session.created_at,
        last_put_at=session.last_put_at,
        template_name=session.template_name,
        subject=subject,
        recipient_name=recipient,
        cc=cc,
    )


def template_session_info(session: BookEditSession) -> TemplateSessionRead:
    filename = Path(session.working_path).name
    dav_url = f"{get_settings().public_base_url.rstrip('/')}/dav/{session.token}/{filename}"
    assert session.template_name is not None
    return TemplateSessionRead(
        id=session.id,
        name=session.template_name,
        token=session.token,
        filename=filename,
        word_url=f"ms-word:ofe|u|{dav_url}",
        dav_url=dav_url,
        created_at=session.created_at,
        last_put_at=session.last_put_at,
    )


def create_template_session(db: Session, *, user: User, name: str) -> TemplateSessionRead:
    name = book_template_service.safe_template_name(name)
    if book_template_service.resolve_template_path(name).exists():
        raise AppError("TEMPLATE_EXISTS", "يوجد قالب بهذا الاسم", http_status=409)
    output_path = get_settings().data_dir / "editing" / f"template-{uuid.uuid4().hex}" / name
    # Keep guarded fields non-empty so retokenization can recover every token.
    placeholder_ref = "1/1/GSSG/1"
    artifact = artifact_service.produce_from_template(
        template_id=_TEMPLATE_ID,
        data={
            "ref": placeholder_ref,
            "subject": "موضوع القالب",
            "recipient_name": "مستلم القالب",
            "cc": ["نسخة القالب"],
            "body": GENERAL_BOOK_BODY_SENTINEL,
            "body_html": "",
            "submitter_g": user.employee_id or "",
        },
        destination=output_path,
        stamps=artifact_service.StampPlan(
            reference=placeholder_ref, aztec_corner=aztec_corner_for(_TEMPLATE_ID)
        ),
        convert_pdf=False,
        collision="exact",
    )
    session = BookEditSession(
        book_id=None,
        user_id=user.id,
        template_name=name,
        token=secrets.token_urlsafe(32),
        working_path=str(artifact.docx_path),
        state="active",
    )
    db.add(session)
    try:
        db.commit()
    except Exception:
        db.rollback()
        artifact_service.cleanup_created(artifact, allowed_root=output_path.parent)
        raise
    return template_session_info(session)


def get_template_session(db: Session, *, user: User, session_id: int) -> BookEditSession:
    session = (
        db.query(BookEditSession)
        .filter_by(id=session_id, book_id=None, user_id=user.id, state="active")
        .one_or_none()
    )
    if session is None:
        raise AppError("TEMPLATE_SESSION_NOT_FOUND", "جلسة القالب غير موجودة", http_status=404)
    return session


def finish_template_session(
    db: Session, *, user: User, session_id: int
) -> book_template_service.TemplateInfo:
    session = get_template_session(db, user=user, session_id=session_id)
    if session.last_put_at is None:
        raise AppError("NO_SAVES_YET", "Nothing saved from Word yet", http_status=409)
    assert session.template_name is not None
    info = book_template_service._install_template(
        Path(session.working_path), name=session.template_name
    )
    session.state = "finished"
    try:
        db.commit()
    except Exception:
        db.rollback()
        book_template_service.resolve_template_path(info.name).unlink(missing_ok=True)
        raise
    shutil.rmtree(Path(session.working_path).parent, ignore_errors=True)
    return info


def discard_template_session(db: Session, *, user: User, session_id: int) -> None:
    session = get_template_session(db, user=user, session_id=session_id)
    session.state = "discarded"
    db.commit()
    shutil.rmtree(Path(session.working_path).parent, ignore_errors=True)


def _signature_required(user: User) -> AppError:
    code = "SIGNATURE_REQUIRED" if is_scoped_role(user) else "REPORT_SIGNATURE_REQUIRED"
    return AppError(code, "Save your signature before writing a Report.", http_status=409)


def require_own_signature(
    db: Session, user: User, signer_employee_id: str | None, *, sign: bool = True
) -> None:
    """A Report whose author signs only as themselves: the signer is their linked
    employee, who has a saved signature. Scoped roles keep their own error codes."""
    from app.services import report_service

    scoped = scoped_role(user.role)
    prefix = scoped.error_prefix if scoped is not None else "REPORT"
    if user.employee_id is None:
        raise AppError(
            f"{prefix}_EMPLOYEE_REQUIRED",
            "Your account has no linked employee record yet.",
            http_status=409,
        )
    if signer_employee_id != user.employee_id or not sign:
        raise AppError(
            f"{prefix}_IDENTITY_MISMATCH",
            "The Report signer must be the employee linked to your account.",
            http_status=403,
        )
    _name, _title, signature = report_service._resolve_signer(db, user.employee_id)
    if signature is None:
        raise _signature_required(user)


def create_report_word_book(
    db: Session,
    *,
    user: User,
    signer_employee_id: str,
    recipient_id: int | None,
    subject: str,
    date: str | None,
    sign: bool,
    confidentiality: BookConfidentiality = "general",
    attachments: Sequence[GenerateAttachmentSpec] | None = None,
    record_access_user: User | None = None,
    recipient_name: str | None = None,
    stationery: Stationery | None = None,
) -> WordSessionInfo:
    """Create a no-ref Report on the report paper with an empty, Word-editable body.

    Mirrors ``create_word_book`` MINUS classification/ref allocation and the Aztec
    ref stamp: the ref is the internal ``REPORT-{id}``, the paper is ``report.docx``,
    and the author block is the picked employee (name/title only — the signature is
    embedded at Finish). The signer + sign choice ride the session to Finish.
    """
    from app.services import report_service  # local import: avoid import cycle

    settings = get_settings()
    name, title, _sig = report_service._resolve_signer(db, signer_employee_id)
    attachment_specs = list(attachments or [])
    slots = document_service._validate_attachment_slots(
        "Report", attachment_specs, require_slots=True
    )
    resolved_attachments = document_service._resolve_attachment_sources(
        db, attachment_specs, record_access_user=record_access_user
    )

    if db.get(BookCategory, "GS") is None:
        db.add(BookCategory(id="GS", prefix="GS"))
        db.flush()

    now = datetime.now()  # naive LOCAL — must match every other book path (QA fix)
    book = Book(
        category_id="GS",
        ref_number=f"__pending_{uuid.uuid4().hex}__",
        subject=subject,
        confidentiality=confidentiality,
        classification_code=None,
        approval_state="none" if is_scoped_role(user) else "approved",
        submitted_by_user_id=user.id,
        created_by_user_id=user.id,
        created_at=now,
    )
    db.add(book)
    db.flush()  # assigns book.id
    book.ref_number = f"REPORT-{book.id}"
    db.flush()
    consumed = (
        document_service.persist_attachment_sources(
            book, resolved_attachments, slots, current_user=user, data_dir=settings.data_dir
        )
        if resolved_attachments
        else []
    )

    filename = book.ref_number + ".docx"  # REPORT-N has no slashes
    output_path = settings.data_dir / "editing" / f"book-{book.id}" / filename

    data: dict[str, Any] = {
        "date": _report_display_date(date, now),
        "subject": subject,
        "body": GENERAL_BOOK_BODY_SENTINEL,
        "body_html": "",  # empty → {{ body }} anchor clears; body written in Word
        "recipient_name": (
            recipient_name if recipient_name is not None else _resolve_recipient(db, recipient_id)
        ),
        "cc": "",
        "submitter_g": user.employee_id or "",  # footer = signed-in account
    }
    manager_override.apply(
        data,
        {"name_ar": name, "name_en": name, "title": title, "sig_path": None},
        embed=False,  # no signature at create — embedded at Finish
        prefer_arabic=True,
    )
    artifact = artifact_service.produce_from_template(
        template_id="Report",
        data=data,
        destination=output_path,
        stationery=new_stationery(
            "Report", chosen=stationery, rules=settings_service.get_paper_rules(db)
        ),
        stamps=artifact_service.StampPlan(level=book.confidentiality),
        convert_pdf=False,
        collision="exact",
    )
    output_path = artifact.docx_path
    # NO Aztec / ref stamp — Report is no-ref.

    token = secrets.token_urlsafe(32)
    session = BookEditSession(
        book_id=book.id,
        user_id=user.id,
        token=token,
        working_path=str(output_path),
        state="active",
        signer_employee_id=signer_employee_id,
        sign_on_finish=sign,
    )
    db.add(session)
    try:
        db.commit()
    except Exception:
        db.rollback()
        artifact_service.cleanup_created(artifact, allowed_root=output_path.parent)
        raise
    for path in consumed:
        with contextlib.suppress(OSError):
            path.unlink(missing_ok=True)

    base_url = settings.public_base_url.rstrip("/")
    dav_url = f"{base_url}/dav/{token}/{filename}"
    return WordSessionInfo(
        book_id=book.id,
        ref_number=book.ref_number,
        token=token,
        filename=filename,
        word_url=f"ms-word:ofe|u|{dav_url}",
        dav_url=dav_url,
    )


# ---------------------------------------------------------------------------
# Private helpers
# ---------------------------------------------------------------------------


def _resolve_recipient(db: Session, recipient_id: int | None) -> str:
    """Resolve recipient_id → display name (or empty string)."""
    if recipient_id is None:
        return ""
    from app.db.models import GeneralBookRecipient

    row = db.get(GeneralBookRecipient, recipient_id)
    return row.name if row is not None else ""


def _report_display_date(raw: str | None, now: datetime) -> str:
    """Human date for the Report paper — DD/MM/YYYY like the reference letter."""
    if not raw:
        return now.strftime("%d/%m/%Y")
    try:
        return datetime.strptime(raw, "%Y-%m-%d").strftime("%d/%m/%Y")
    except ValueError:
        return raw  # already display-formatted — trust the caller


# ---------------------------------------------------------------------------
# Finish / discard a Word editing session
# ---------------------------------------------------------------------------


def finish_word_session(
    db: Session,
    *,
    user: User,
    book_id: int,
    converter: artifact_service.PdfConverter | None = None,
) -> Book:
    """Turn the active Word session into a BookVersion + Document + optional PDF.

    Raises AppError:
    - NO_ACTIVE_SESSION (409) if no active session exists for this book.
    - NO_SAVES_YET (409) if Word has never PUT to the working file.
    """
    book = db.get(Book, book_id)
    if book is None:
        raise AppError("BOOK_NOT_FOUND", f"Book {book_id} not found", http_status=404)

    session = db.query(BookEditSession).filter_by(book_id=book_id, state="active").one_or_none()
    if session is None:
        raise AppError(
            "NO_ACTIVE_SESSION", "No active editing session for this book", http_status=409
        )

    if session.last_put_at is None:
        raise AppError("NO_SAVES_YET", "Nothing saved from Word yet", http_status=409)
    is_report = book.ref_number.startswith("REPORT-")
    own_name = is_report and book_service.signs_only_own_reports(db, user)
    if own_name:
        require_own_signature(
            db, user, session.signer_employee_id, sign=bool(session.sign_on_finish)
        )

    src = Path(session.working_path)
    if src.is_file():
        require_safe_docx(src)

    # ------------------------------------------------------------------
    # 1. Move working docx → stable output dir
    # ------------------------------------------------------------------
    # A Word round-trip keeps the paper the book was minted on: a permit letter
    # reopened in Word must not come back relabelled a General Book. Only a
    # first finish has no prior version, and then the ref prefix decides.
    prior = book.versions[-1] if book.versions else None
    started_from = book_service.revision_token(book)
    template_id = (
        prior.template_id
        if prior is not None and prior.template_id
        else ("Report" if is_report else _TEMPLATE_ID)
    )
    now = datetime.now() if is_report else datetime.now(UTC).replace(tzinfo=None)
    out_dir = artifact_service.output_dir_for_admin(template_id)
    filename = artifact_service.build_docx_filename(
        template_id, book.ref_number.replace("/", "-"), now
    )
    dest = out_dir / filename
    # Avoid collisions (unlikely but possible if clock has low resolution)
    suffix = 0
    while dest.exists():
        suffix += 1
        dest = out_dir / (Path(filename).stem + f"_{suffix}.docx")

    def convert_or_reuse_preview(target: Path) -> Path | None:
        preview = src.parent / "preview-src.pdf"
        with _preview_lock:
            if (
                preview.is_file()
                and preview.stat().st_mtime >= target.stat().st_mtime
                and _is_complete_preview(preview)
            ):
                pdf = target.with_suffix(".pdf")
                shutil.copy2(preview, pdf)
                return pdf
        return (converter or convert_docx_to_pdf)(target)

    artifact = artifact_service.produce_from_docx(
        source_path=src,
        destination=dest,
        stamps=artifact_service.StampPlan(level=book.confidentiality),
        converter=convert_or_reuse_preview,
    )
    dest = artifact.docx_path

    # ------------------------------------------------------------------
    # 2. PDF conversion (lenient — unavailable/error is fine)
    # ------------------------------------------------------------------
    pdf_path = artifact.conversion.pdf_path
    if pdf_path is None and book.merged_attachment_paths:
        artifact_service.cleanup_created(artifact, allowed_root=out_dir)
        raise AppError(
            "INCLUDED_PAPERS_PDF_REQUIRED",
            "The PDF could not be created; the Word editing session remains open",
            http_status=409,
        )
    try:
        book_service.require_unchanged(db, book, started_from)
        db.refresh(session)
        if session.state != "active":
            raise AppError(
                "NO_ACTIVE_SESSION", "No active editing session for this book", http_status=409
            )
    except AppError:
        db.rollback()  # The Word session and its saved file stay for another try.
        artifact_service.cleanup_created(artifact, allowed_root=out_dir)
        raise
    # ------------------------------------------------------------------
    # 3. Create Document row
    # ------------------------------------------------------------------
    # A sign-gated leave form keeps its leave through a Word revision, so signing
    # still settles it (book_service._commit_approval_state), unless another
    # record has since taken that leave over.
    prior_document = (
        db.get(Document, prior.document_id)
        if prior is not None
        and prior.document_id
        and template_id in form_policy.SIGN_GATED_LEAVE_FORMS
        else None
    )
    carried_leave_id = prior_document.leave_id if prior_document is not None else None
    # Ownership is read under the write lock taken above, as generation's plan does, so
    # a takeover in flight cannot be overtaken by this revision.
    if carried_leave_id is not None and book_service.leave_owner(db, carried_leave_id) not in (
        None,
        book,
    ):
        carried_leave_id = None
    doc = Document(
        template_id=template_id,
        ref_number=book.ref_number,
        docx_path=str(dest),
        pdf_path=str(pdf_path) if pdf_path else None,
        submission_id=str(uuid.uuid4()),
        role="primary",
        created_at=now,
        leave_id=carried_leave_id,
    )
    db.add(doc)
    db.flush()  # get doc.id

    # ------------------------------------------------------------------
    # 4. Create BookVersion
    # ------------------------------------------------------------------
    max_version_no: int = (
        db.query(func.max(BookVersion.version_no)).filter(BookVersion.book_id == book_id).scalar()
        or 0
    )
    version_no = max_version_no + 1
    trigger = "initial" if max_version_no == 0 else "revision"

    version = BookVersion(
        book_id=book_id,
        version_no=version_no,
        trigger=trigger,
        status="none",
        template_id=template_id,
        fields={},
        created_by_user_id=user.id,
        document_id=doc.id,
        created_at=now,
    )
    db.add(version)
    signed = False

    if is_report:
        from app.db.models import Employee
        from app.services import document_service, included_papers_service, report_service

        if session.sign_on_finish and session.signer_employee_id:
            _n, _t, sig = report_service._resolve_signer(db, session.signer_employee_id)
            if sig is None and own_name and session.signer_employee_id == user.employee_id:
                raise _signature_required(user)
            if sig is not None:
                db.flush()  # version needs a document_id for render_signed_artifact
                # fields MUST stay {} here → routes render_signed_artifact to
                # _sign_authored_docx, not the template re-render path (which
                # would blank the Word-authored body).
                emp = db.get(Employee, session.signer_employee_id)
                assert emp is not None  # _resolve_signer already raised if missing
                names = [n for n in (emp.name_ar, emp.name_en) if n]
                signed_artifact = document_service.render_signed_artifact(
                    db,
                    version=version,
                    signer_signature_path=sig,
                    signer_names=names,
                    new_signature=True,
                )
                signed_primary = signed_artifact.conversion.pdf_path or signed_artifact.docx_path
                if signed_primary.suffix.lower() != ".pdf" and book.merged_attachment_paths:
                    with contextlib.suppress(OSError):
                        signed_primary.unlink()
                else:
                    if signed_primary.suffix.lower() == ".pdf":
                        signed_rel = included_papers_service.publish_signed_package(
                            db,
                            book,
                            version,
                            signed_primary,
                            physical_scan=False,
                            data_dir=get_settings().data_dir,
                        )
                    else:
                        settings = get_settings()
                        try:
                            signed_rel = signed_primary.relative_to(settings.data_dir).as_posix()
                        except ValueError:
                            signed_rel = str(signed_primary)
                    version.signed_pdf_path = signed_rel
                    version.signed_by_user_id = user.id
                    version.signed_at = now
                    version.manager_sig_embedded = True
                    # "approved" is the canonical signed marker every serve gate reads.
                    version.status = "approved"
                    signed = True
        version.fields = {
            "signer_employee_id": session.signer_employee_id,
            "signed": signed,
        }
        # A revision starts from the company form picked by hand. The session does
        # not keep it, but the paper shows it. A Report reopened on the paper it was
        # issued on has no new pick: an old GSSG one was not chosen by anybody.
        paper = issued_stationery(dest)
        if prior is not None and paper == issued_stationery(
            document_service._authored_docx_of(db, prior)
        ):
            picked = (prior.fields or {}).get(STATIONERY_KEY)
        else:
            automatic = new_stationery("Report", rules=settings_service.get_paper_rules(db))
            picked = paper if paper != automatic else None
        if picked:
            version.fields = {**version.fields, STATIONERY_KEY: picked}
    if is_report:
        # A revision is a fresh, unsent paper; any review belongs to the old one.
        book.approval_state = "none" if is_scoped_role(user) else "approved"

    # A Word revision of an approved record must become resubmittable.
    if max_version_no > 0 and not signed and not is_report:
        book.approval_state = "none"
        book.submitted_by_user_id = None

    published_package: included_papers_service.PublishedPackageResult | None = None
    if pdf_path is not None and pdf_path.is_file():
        from app.services import included_papers_service

        db.flush()
        try:
            published_package = included_papers_service.publish_generated_package(
                db,
                book,
                version,
                doc,
                pdf_path,
                invalidate_revision=max_version_no > 0 and not signed,
                data_dir=get_settings().data_dir,
            )
        except Exception:
            db.rollback()
            artifact_service.cleanup_created(artifact, allowed_root=out_dir)
            raise

    # ------------------------------------------------------------------
    # 5. Populate search_text from the finished docx (before commit so the
    #    FTS au trigger fires with the new value).
    # ------------------------------------------------------------------
    try:
        body = docx_to_text(dest)
    except Exception:
        body = ""
    book.search_text = build_search_text(subject=book.subject, ref=book.ref_number, body=body)

    # ------------------------------------------------------------------
    # 6. Mark session finished
    # ------------------------------------------------------------------
    session.state = "finished"

    try:
        db.commit()
    except Exception:
        db.rollback()
        if published_package is not None:
            included_papers_service.cleanup_published_package(
                published_package,
                allowed_root=get_settings().data_dir / "book_packages" / str(book.id),
            )
        artifact_service.cleanup_created(artifact, allowed_root=out_dir)
        raise
    # The Word-saved DOCX is the recoverable source for this transaction.
    # Remove it only after the version, document and package are committed.
    with contextlib.suppress(OSError):
        src.unlink()
    _cleanup_preview_files(src.parent)
    db.refresh(book)
    db.expire(book, ["versions"])  # the new version is not in a list loaded earlier
    if template_id == "Security Permit":
        from app.services import permit_letter_sync

        permit_letter_sync.after_word_save(db, book_id, user=user, opened_at=session.created_at)
    return book


def reopen_word_session(db: Session, *, user: User, book_id: int) -> WordSessionInfo:
    """Copy the latest version's docx into a fresh working file and open an active session.

    For finished books (at least one BookVersion) only.

    Report-only: carries the report's signer + sign choice forward from the
    latest version's stored ``fields`` (set by a prior ``finish_word_session``)
    onto the fresh session — otherwise a re-edited Report's session has no
    signer at all and ``finish_word_session`` silently skips re-signing,
    dropping the signature with no way to re-add it (2026-09 report bug).
    Defaults to re-signing (``sign_on_finish=True``) when the prior version
    carries no recorded choice, matching a first-time Report's default.

    Raises AppError:
    - BOOK_NOT_FOUND (404)
    - SESSION_ACTIVE (409) if an active session already exists.
    - NO_SOURCE_DOCX (409) if no versions or latest version's docx is missing.
    """
    book = db.get(Book, book_id)
    if book is None:
        raise AppError("BOOK_NOT_FOUND", f"Book {book_id} not found", http_status=404)

    active = db.query(BookEditSession).filter_by(book_id=book_id, state="active").one_or_none()
    if active is not None:
        raise AppError(
            "SESSION_ACTIVE",
            "An active editing session already exists for this book",
            http_status=409,
        )

    # Find latest version by version_no
    latest_version = (
        db.query(BookVersion)
        .filter_by(book_id=book_id)
        .order_by(BookVersion.version_no.desc())
        .first()
    )
    if latest_version is None or latest_version.document_id is None:
        raise AppError(
            "NO_SOURCE_DOCX",
            "No finished version with a document exists for this book",
            http_status=409,
        )

    source_doc = db.get(Document, latest_version.document_id)
    settings = get_settings()
    source_path = Path(source_doc.docx_path) if source_doc and source_doc.docx_path else None
    if source_path is not None and not source_path.is_absolute():
        source_path = settings.data_dir / source_path
    if source_path is None or not source_path.is_file():
        raise AppError(
            "NO_SOURCE_DOCX", "The latest version's docx file is missing on disk", http_status=409
        )
    # Reuse the same filename slug as create (ref with slashes → dashes)
    filename = book.ref_number.replace("/", "-") + ".docx"
    output_path = settings.data_dir / "editing" / f"book-{book_id}" / filename
    reopened_artifact = artifact_service.produce_from_docx(
        source_path=source_path,
        destination=output_path,
        stamps=artifact_service.StampPlan(level=book.confidentiality),
        convert_pdf=False,
        collision="exact",
    )
    output_path = reopened_artifact.docx_path

    signer_employee_id: str | None = None
    sign_on_finish: bool | None = None
    if book.ref_number.startswith("REPORT-"):
        fields = latest_version.fields or {}
        signer = fields.get("signer_employee_id")
        signer_employee_id = signer if isinstance(signer, str) and signer else None
        if signer_employee_id:
            employee = db.get(Employee, signer_employee_id) or employee_service.former_number_owner(
                db, signer_employee_id
            )
            if employee is not None:
                signer_employee_id = employee.id
        sign_on_finish = True if signer_employee_id else None

    token = secrets.token_urlsafe(32)
    session = BookEditSession(
        book_id=book_id,
        user_id=user.id,
        token=token,
        working_path=str(output_path),
        state="active",
        signer_employee_id=signer_employee_id,
        sign_on_finish=sign_on_finish,
    )
    db.add(session)
    try:
        db.commit()
    except Exception:
        db.rollback()
        artifact_service.cleanup_created(reopened_artifact, allowed_root=output_path.parent)
        raise

    base_url = settings.public_base_url.rstrip("/")
    dav_url = f"{base_url}/dav/{token}/{filename}"
    word_url = f"ms-word:ofe|u|{dav_url}"

    return WordSessionInfo(
        book_id=book_id,
        ref_number=book.ref_number,
        token=token,
        filename=filename,
        word_url=word_url,
        dav_url=dav_url,
    )


def _cleanup_preview_files(editing_dir: Path) -> None:
    """Best-effort removal of the live-preview leftovers in a session dir."""
    for leftover in ("preview-src.pdf", "preview-src.docx"):
        with contextlib.suppress(OSError):
            (editing_dir / leftover).unlink(missing_ok=True)


# One preview conversion at a time. All requests share preview-src.docx/.pdf
# per session dir; overlapping polls (5s cadence vs multi-second Word COM
# conversions, or two viewers) would copy over the converter's open handle.
# ponytail: global lock; per-session locks if several sessions preview at once.
_preview_lock = threading.Lock()


def _is_complete_preview(path: Path) -> bool:
    try:
        with pymupdf.open(path) as document:
            return document.page_count > 0 and not document.needs_pass
    except (pymupdf.EmptyFileError, pymupdf.FileDataError, RuntimeError, OSError):
        return False


def render_session_preview(
    db: Session,
    *,
    book_id: int,
    converter: artifact_service.PdfConverter | None = None,
) -> Path | bytes:
    """Return the cached letter, or in-memory letter-plus-papers package."""
    session = db.query(BookEditSession).filter_by(book_id=book_id, state="active").one_or_none()
    if session is None:
        raise AppError(
            "NO_ACTIVE_SESSION", "No active editing session for this book", http_status=409
        )
    letter = render_edit_session_preview(session, converter=converter)
    book = db.get(Book, book_id)
    if book is not None and book.merged_attachment_paths:
        from app.services import included_papers_service

        return included_papers_service.build_word_preview(book, letter)
    return letter


def render_edit_session_preview(
    session: BookEditSession, *, converter: artifact_service.PdfConverter | None = None
) -> Path:
    """PDF preview of the ACTIVE session's working docx.

    Cached beside the working file as ``preview-src.pdf`` and regenerated only
    when the working docx is newer — Word COM conversion costs seconds and the
    dialog polls every 5s. Conversion runs on a COPY so Word's WebDAV PUTs
    never collide with the converter's open handle. No ``os.replace`` step:
    replacing a file another request is still streaming raises PermissionError
    on Windows, so the conversion output itself is the cache. The produced
    PDF's mtime is pinned to the working file's mtime AT COPY TIME, so a PUT
    landing mid-conversion correctly leaves the cache stale for the next poll.
    """
    if session.last_put_at is None:
        raise AppError("NO_SAVES_YET", "Nothing saved from Word yet", http_status=409)
    working = Path(session.working_path)
    if not working.exists():
        raise AppError("PREVIEW_UNAVAILABLE", "Working file is missing", http_status=409)

    preview_pdf = working.parent / "preview-src.pdf"
    with _preview_lock:
        if (
            preview_pdf.exists()
            and preview_pdf.stat().st_mtime >= working.stat().st_mtime
            and _is_complete_preview(preview_pdf)
        ):
            return preview_pdf

        previous_bytes = preview_pdf.read_bytes() if _is_complete_preview(preview_pdf) else None
        previous_times = (
            (preview_pdf.stat().st_atime, preview_pdf.stat().st_mtime)
            if previous_bytes is not None
            else None
        )
        snapshot_mtime = working.stat().st_mtime
        src_copy = working.parent / "preview-src.docx"
        try:
            shutil.copy2(working, src_copy)
            require_safe_docx(src_copy)
            pdf = (converter or convert_docx_to_pdf)(src_copy)
        except AppError:
            raise
        except Exception:
            pdf = None
        finally:
            with contextlib.suppress(OSError):
                src_copy.unlink(missing_ok=True)
        if (
            pdf is None
            or Path(pdf).resolve() != preview_pdf.resolve()
            or not _is_complete_preview(Path(pdf))
        ):
            if previous_bytes is not None and previous_times is not None:
                preview_pdf.write_bytes(previous_bytes)
                os.utime(preview_pdf, previous_times)
                return preview_pdf
            raise AppError(
                "PREVIEW_UNAVAILABLE", "PDF conversion is not available", http_status=409
            )
        os.utime(pdf, (snapshot_mtime, snapshot_mtime))
        return pdf  # == preview_pdf (conversion writes beside the source docx)


def discard_word_session(db: Session, *, user: User, book_id: int) -> Book:
    """Discard the active Word session; void the book if it has no committed versions."""
    book = db.get(Book, book_id)
    if book is None:
        raise AppError("BOOK_NOT_FOUND", f"Book {book_id} not found", http_status=404)

    session = db.query(BookEditSession).filter_by(book_id=book_id, state="active").one_or_none()
    if session is None:
        raise AppError(
            "NO_ACTIVE_SESSION", "No active editing session for this book", http_status=409
        )

    # Delete working file (lenient)

    src = Path(session.working_path)
    with contextlib.suppress(OSError):
        src.unlink(missing_ok=True)
    _cleanup_preview_files(src.parent)

    session.state = "discarded"

    # Void the book only if it has no committed versions
    has_versions = (
        db.query(func.count(BookVersion.id)).filter(BookVersion.book_id == book_id).scalar() or 0
    ) > 0
    if not has_versions:
        book.voided_at = datetime.now(UTC).replace(tzinfo=None)

    db.commit()
    db.refresh(book)
    return book
