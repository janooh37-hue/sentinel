"""Books + BookCategories endpoints — Phase 05.

Two routers:
  - ``router``             prefix=/books        tags=[books]
  - ``categories_router``  prefix=/book-categories  tags=[books]

Both are wired into ``main.py`` under ``/api/v1``.
"""

from __future__ import annotations

import base64
from collections.abc import Sequence
from datetime import UTC, date, datetime
from typing import Annotated, Literal

from fastapi import (
    APIRouter,
    Depends,
    File,
    Form,
    HTTPException,
    Query,
    Response,
    UploadFile,
    status,
)
from fastapi.responses import FileResponse
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api._responses import maybe_base64
from app.api.deps import (
    get_current_user,
    require_capability,
    require_paper_access,
    require_paper_author,
)
from app.api.errors import AppError, ValidationFailedError
from app.core import form_policy
from app.core.classifications import CLASSIFICATIONS
from app.core.form_kind import OTHER_SERVICE_ID
from app.core.record_lock import record_lock
from app.core.roles import FLEET_REPORTER_ROLE, INMATE_REPORTER_ROLE
from app.core.scoped_roles import is_scoped_role
from app.db.models import (
    Book,
    BookEditSession,
    BookRevisionAccess,
    BookVersion,
    Document,
    Employee,
    Manager,
    User,
)
from app.db.session import get_db
from app.schemas.book import (
    ApprovalLogNeighborsResponse,
    ApprovalLogResponse,
    ApprovalSummaryResponse,
    ApproverOptionRead,
    BookAnnotationCreate,
    BookAnnotationRead,
    BookApprovalStepRead,
    BookCategoryRead,
    BookConfidentiality,
    BookConfidentialityUpdate,
    BookCreate,
    BookDecisionRequest,
    BookDeriveRequest,
    BookEditSessionRead,
    BookFacetsResponse,
    BookFolderCreate,
    BookFolderRead,
    BookFolderShareOptions,
    BookFolderSharesUpdate,
    BookFolderUpdate,
    BookForwardToBranchRequest,
    BookInboxRead,
    BookLinkCreate,
    BookListResponse,
    BookRead,
    BookRecipientRead,
    BookRevisionAccessRead,
    BookSendRequest,
    BookSendResponse,
    BookSigningClosingRead,
    BookSignRequest,
    BookStateOverrideRequest,
    BookSubmitRequest,
    BookThreadItem,
    BookUpdate,
    BookVersionRead,
    ClassificationListResponse,
    ClassificationRead,
    InboxSummaryRead,
    IncludedPaperRead,
    IncludedPaperReplacementRead,
    IncludedPapersHistoryRead,
    IncludedPapersPreviewRead,
    IncludedPapersRequest,
    RecipientCandidateRead,
    RenameTemplateRequest,
    RetainedDecisionRead,
    ReviewersAddRequest,
    ReviewRequest,
    RevokeRevisionAccessRequest,
    SaveAsTemplateRequest,
    ScanBackResult,
    ServiceFacetRead,
    TemplateSessionRead,
    VehicleLetterRebuildRequest,
    WordBookCreate,
    WordSaveStatusRead,
    WordSessionDetailRead,
    WordSessionRead,
    WordTemplateRead,
    WordTemplateTableRead,
)
from app.schemas.notify import NotifyMessageRead as NotifyMessageRead
from app.services import (
    _pdf_executor,
    book_folder_service,
    book_link_service,
    book_send_service,
    book_service,
    book_template_service,
    employee_place_service,
    included_papers_service,
    perm_service,
    scan_inbox_service,
    scan_triage_service,
    vehicle_letter_service,
    word_book_service,
)
from app.services.book_service import LIST_DEFAULT_LIMIT, LIST_MAX_LIMIT

router = APIRouter(prefix="/books", tags=["books"])
categories_router = APIRouter(prefix="/book-categories", tags=["books"])


def _require_record_type_access(
    db: Session,
    user: User,
    *,
    category_id: str | None = None,
    service_id: str | None = None,
    classification_code: str | None = None,
) -> None:
    book_service.require_record_type_access(
        db,
        user,
        category_id=category_id,
        service_id=service_id,
        classification_code=classification_code,
    )


def _require_full_book(db: Session, user: User, book_id: int, *, write: bool = False) -> Book:
    row = book_service.get_book(db, book_id)
    book_service.require_full_book_access(db, user, row, write=write)
    return row


def _require_word_capability(db: Session, user: User, capability: str) -> None:
    if not perm_service.has_capability(db, user, capability):
        raise AppError(
            "FORBIDDEN",
            f"Missing capability: {capability}",
            http_status=403,
            details={"capability": capability},
        )


def _require_word_book(db: Session, user: User, book_id: int, *, write: bool = False) -> Book:
    """The Record behind a Word session, for someone who may write in it."""
    book_service.require_author_access(db, user)
    row = _require_full_book(db, user, book_id, write=write)
    book_service.require_author_access(db, user, row)
    return row


def _signed_source_of(v: BookVersion) -> Literal["in_app", "scan"] | None:
    """Classify by the preserved base; packaged scan outputs live elsewhere."""
    if not v.signed_pdf_path:
        return None
    source = v.signed_base_pdf_path or v.signed_pdf_path
    return "scan" if source.replace("\\", "/").startswith("book_attachments/") else "in_app"


def _is_pdf_path(path: str | None) -> bool:
    return path is not None and path.casefold().endswith(".pdf")


def _signed_pdf_url_of(v: BookVersion) -> str | None:
    if v.status == "approved" and _is_pdf_path(v.signed_pdf_path):
        return f"/api/v1/books/{v.book_id}/versions/{v.id}/signed-document"
    return None


# ---------------------------------------------------------------------------
# Categories
# ---------------------------------------------------------------------------


@categories_router.get("", response_model=list[BookCategoryRead])
def list_book_categories(
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_paper_access)],
) -> list[BookCategoryRead]:
    rows = book_service.list_book_categories(db, user)
    return [BookCategoryRead.model_validate(r) for r in rows]


# ---------------------------------------------------------------------------
# Books — classification list + word-session endpoints
# ---------------------------------------------------------------------------


@router.get("/classifications", response_model=ClassificationListResponse)
def list_classifications(
    _user: Annotated[User, Depends(require_paper_access)],
) -> ClassificationListResponse:
    """Return the full government classification list, for anyone who can open
    papers; a per-user deny must actually deny."""
    return ClassificationListResponse(
        items=[
            ClassificationRead(
                code=c.code,
                tab=c.tab,
                name_ar=c.name_ar,
                name_en=c.name_en,
                unit_ar=c.unit_ar,
            )
            for c in CLASSIFICATIONS
        ]
    )


@router.get("/facets", response_model=BookFacetsResponse)
def book_facets(
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_paper_access)],
    created_by_me: bool = False,
    inbox: book_service.InboxFilter | None = None,
) -> BookFacetsResponse:
    """Per-service counts for the Records rail + per-service approval-state
    counts for the status spine. Global, unpaginated; ``created_by_me`` narrows
    every count to records the caller created."""
    all_records, services = book_service.service_facets(
        db, user, created_by_me=created_by_me, inbox=inbox
    )
    return BookFacetsResponse(
        total=all_records.count,
        states=all_records.states,
        services=[
            ServiceFacetRead(id=s.service_id, count=s.count, states=s.states) for s in services
        ],
    )


@router.get("/word-templates", response_model=list[WordTemplateRead])
def list_word_templates(
    _user: Annotated[User, Depends(require_paper_author)],
) -> list[WordTemplateRead]:
    """Shared General Book boilerplate library (Word path). Readable by record
    composers; renaming/deleting stays on ``books.templates``."""
    return [
        WordTemplateRead(name=t.name, modified_at=t.modified_at, kind=t.kind)
        for t in book_template_service.list_templates()
    ]


@router.post(
    "/word-templates/sessions",
    response_model=TemplateSessionRead,
    status_code=status.HTTP_201_CREATED,
)
def create_template_session(
    payload: SaveAsTemplateRequest,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("books.templates"))],
) -> TemplateSessionRead:
    """Open an empty General Book letterhead in Word without reserving a book/ref."""
    return word_book_service.create_template_session(db, user=user, name=payload.name)


@router.get("/word-templates/sessions/{session_id}", response_model=TemplateSessionRead)
def get_template_session(
    session_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("books.templates"))],
) -> TemplateSessionRead:
    session = word_book_service.get_template_session(db, user=user, session_id=session_id)
    return word_book_service.template_session_info(session)


@router.get("/word-templates/sessions/{session_id}/preview")
def template_session_preview(
    session_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("books.templates"))],
    encoding: Annotated[str | None, Query(pattern="^base64$")] = None,
) -> Response:
    session = word_book_service.get_template_session(db, user=user, session_id=session_id)
    pdf = word_book_service.render_edit_session_preview(session)
    if (b64 := maybe_base64(pdf.read_bytes(), encoding)) is not None:
        return b64
    return FileResponse(
        str(pdf), media_type="application/pdf", headers={"Cache-Control": "no-store"}
    )


@router.post(
    "/word-templates/sessions/{session_id}/finish",
    response_model=WordTemplateRead,
    status_code=status.HTTP_201_CREATED,
)
def finish_template_session(
    session_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("books.templates"))],
) -> WordTemplateRead:
    info = word_book_service.finish_template_session(db, user=user, session_id=session_id)
    return WordTemplateRead(name=info.name, modified_at=info.modified_at)


@router.delete("/word-templates/sessions/{session_id}", status_code=status.HTTP_204_NO_CONTENT)
def discard_template_session(
    session_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("books.templates"))],
) -> Response:
    word_book_service.discard_template_session(db, user=user, session_id=session_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.patch("/word-templates/{name}", response_model=WordTemplateRead)
def rename_word_template(
    name: str,
    payload: RenameTemplateRequest,
    _user: Annotated[User, Depends(require_capability("books.templates"))],
) -> WordTemplateRead:
    """Rename a template in the shared General Book library."""
    info = book_template_service.rename_template(name, payload.new_name)
    return WordTemplateRead(name=info.name, modified_at=info.modified_at)


@router.get("/word-templates/{name}/table", response_model=WordTemplateTableRead)
def get_word_template_table_schema(
    name: str,
    _user: Annotated[User, Depends(require_paper_author)],
) -> WordTemplateTableRead:
    """Return table detection result for a shared General Book template
    (read — same gate as the template list)."""
    has_table, columns = book_template_service.table_schema_for(name)
    return WordTemplateTableRead(has_table=has_table, columns=columns)


@router.delete("/word-templates/{name}", status_code=status.HTTP_204_NO_CONTENT)
def delete_word_template(
    name: str,
    _user: Annotated[User, Depends(require_capability("books.templates"))],
) -> Response:
    """Delete a template from the shared General Book library."""
    book_template_service.delete_template(name)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


def _create_fleet_word_report(
    db: Session, user: User, payload: WordBookCreate
) -> word_book_service.WordSessionInfo:
    """A fleet reporter's author-signed Report, addressed to its line manager.

    The role starts no General Book of its own: the vehicle services (the
    maintenance request) write those for it.
    """
    if user.employee_id is None:
        raise AppError(
            "SCOPED_ROLE_EMPLOYEE_REQUIRED",
            "Your account has no linked employee record yet.",
            http_status=409,
        )
    if payload.manager_id is not None:
        raise AppError(
            "SCOPED_ROLE_INPUT_FORBIDDEN",
            "This role cannot choose the signing manager; it is assigned at submit.",
            http_status=403,
        )
    if payload.signer_employee_id is None:
        raise AppError(
            "SCOPED_ROLE_SERVICE_FORBIDDEN",
            "This role writes General Books only through the vehicle services.",
            http_status=403,
        )
    if payload.signer_employee_id != user.employee_id:
        raise AppError(
            "SCOPED_ROLE_IDENTITY_MISMATCH",
            "The signer must be the employee linked to your account.",
            http_status=403,
        )
    if (
        payload.recipient_id is not None
        or payload.classification_code not in (None, "")
        or payload.cc
        or payload.template_name not in (None, "")
        or payload.table_rows
    ):
        raise AppError(
            "SCOPED_ROLE_INPUT_FORBIDDEN",
            "This role's Report goes to its line manager, with no other options.",
            http_status=403,
        )
    from app.services import report_service

    _name, _title, signature = report_service._resolve_signer(db, user.employee_id)
    if signature is None:
        raise AppError(
            "SIGNATURE_REQUIRED", "Save your signature before creating a Report.", http_status=409
        )
    _require_record_type_access(db, user, category_id="GS", service_id="Report")
    return word_book_service.create_report_word_book(
        db,
        user=user,
        signer_employee_id=user.employee_id,
        recipient_id=None,
        recipient_name=book_service.line_manager_addressee(db, user),
        subject=payload.subject,
        date=payload.date,
        sign=True,
        confidentiality=payload.confidentiality,
        attachments=payload.attachments,
        record_access_user=user,
    )


@router.post("/word-sessions", response_model=WordSessionRead, status_code=status.HTTP_201_CREATED)
def create_word_session(
    payload: WordBookCreate,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(get_current_user)],
) -> WordSessionRead:
    """Create a General Book or a Word-authored Report."""
    book_service.require_confidentiality_clearance(db, user, payload.confidentiality)
    if user.role == INMATE_REPORTER_ROLE:
        if user.employee_id is None:
            raise AppError(
                "INMATE_REPORTER_EMPLOYEE_REQUIRED",
                "Your account has no linked employee record yet.",
                http_status=409,
            )
        if payload.signer_employee_id not in (None, user.employee_id):
            raise AppError(
                "INMATE_REPORTER_IDENTITY_MISMATCH",
                "The signer must be the employee linked to your account.",
                http_status=403,
            )
        if (
            payload.recipient_id is not None
            or payload.classification_code not in (None, "")
            or payload.cc
            or payload.manager_id is not None
            or payload.template_name not in (None, "")
            or payload.table_rows
        ):
            raise AppError(
                "INMATE_REPORTER_INPUT_FORBIDDEN",
                "This role can create only an unaddressed Report.",
                http_status=422,
            )
        from app.services import report_service

        _name, _title, signature = report_service._resolve_signer(db, user.employee_id)
        if signature is None:
            raise AppError(
                "SIGNATURE_REQUIRED",
                "Save your signature before creating a Report.",
                http_status=409,
            )
        _require_record_type_access(db, user, category_id="GS", service_id="Report")
        info = word_book_service.create_report_word_book(
            db,
            user=user,
            signer_employee_id=user.employee_id,
            recipient_id=None,
            subject=payload.subject,
            date=payload.date,
            sign=True,
            confidentiality=payload.confidentiality,
            attachments=payload.attachments,
            record_access_user=user,
        )
    elif user.role == FLEET_REPORTER_ROLE:
        info = _create_fleet_word_report(db, user, payload)
    else:
        _require_word_capability(db, user, "books.create")
        # Before a number is reserved: the author must be able to open what this creates.
        book_service.require_author_access(db, user)
        require_paper_access(user, db)
        service_id = "Report" if payload.signer_employee_id is not None else "General Book"
        _require_record_type_access(
            db,
            user,
            category_id="GS",
            service_id=service_id,
            classification_code=(
                payload.classification_code if service_id == "General Book" else None
            ),
        )
        if payload.signer_employee_id is not None:
            own_name = book_service.signs_only_own_reports(db, user)
            if own_name:
                word_book_service.require_own_signature(db, user, payload.signer_employee_id)
            employee_place_service.require_selectable(db, user, payload.signer_employee_id)
            info = word_book_service.create_report_word_book(
                db,
                user=user,
                signer_employee_id=payload.signer_employee_id,
                recipient_id=payload.recipient_id,
                subject=payload.subject,
                date=payload.date,
                sign=payload.sign or own_name,
                confidentiality=payload.confidentiality,
                attachments=payload.attachments,
                record_access_user=user,
                stationery=payload.stationery,
            )
        else:
            info = word_book_service.create_word_book(
                db,
                user=user,
                classification_code=payload.classification_code,
                recipient_id=payload.recipient_id,
                subject=payload.subject,
                cc=payload.cc,
                manager_id=payload.manager_id,
                template_name=payload.template_name,
                table_rows=payload.table_rows,
                confidentiality=payload.confidentiality,
                attachments=payload.attachments,
                record_access_user=user,
                stationery=payload.stationery,
            )
    return WordSessionRead(
        book_id=info.book_id,
        ref_number=info.ref_number,
        token=info.token,
        filename=info.filename,
        word_url=info.word_url,
        dav_url=info.dav_url,
    )


# Static folder routes must precede every /{book_id} route.
@router.get("/folders", response_model=list[BookFolderRead])
def list_book_folders(
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_paper_access)],
    book_id: int | None = None,
) -> list[BookFolderRead]:
    return book_folder_service.list_folders(db, user, book_id=book_id)


@router.post("/folders", response_model=BookFolderRead, status_code=201)
def create_book_folder(
    body: BookFolderCreate,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_paper_access)],
) -> BookFolderRead:
    return book_folder_service.create_folder(db, user, name=body.name, team=body.team)


@router.get("/folders/share-options", response_model=BookFolderShareOptions)
def book_folder_share_options(
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_paper_access)],
) -> BookFolderShareOptions:
    return book_folder_service.share_options(db, user)


@router.put("/folders/{folder_id}/shares", response_model=BookFolderRead)
def update_book_folder_shares(
    folder_id: int,
    body: BookFolderSharesUpdate,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_paper_access)],
) -> BookFolderRead:
    return book_folder_service.update_shares(db, user, folder_id, body)


@router.patch("/folders/{folder_id}", response_model=BookFolderRead)
def rename_book_folder(
    folder_id: int,
    body: BookFolderUpdate,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_paper_access)],
) -> BookFolderRead:
    return book_folder_service.rename_folder(db, user, folder_id, name=body.name)


@router.delete("/folders/{folder_id}", status_code=204)
def delete_book_folder(
    folder_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_paper_access)],
) -> Response:
    book_folder_service.delete_folder(db, user, folder_id)
    return Response(status_code=204)


@router.put("/{book_id}/folders/{folder_id}", status_code=204)
def add_book_to_folder(
    book_id: int,
    folder_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_paper_access)],
) -> Response:
    book_folder_service.file_book(db, user, book_id, folder_id)
    return Response(status_code=204)


@router.delete("/{book_id}/folders/{folder_id}", status_code=204)
def remove_book_from_folder(
    book_id: int,
    folder_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_paper_access)],
) -> Response:
    book_folder_service.file_book(db, user, book_id, folder_id, remove=True)
    return Response(status_code=204)


@router.post(
    "/{book_id}/derive", response_model=WordSessionRead, status_code=status.HTTP_201_CREATED
)
def derive_book(
    book_id: int,
    payload: BookDeriveRequest,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(get_current_user)],
) -> WordSessionRead:
    if is_scoped_role(user):
        raise AppError("FORBIDDEN", "This role cannot derive records.", http_status=403)
    original = _require_full_book(db, user, book_id)
    level = payload.confidentiality or original.confidentiality
    book_service.require_confidentiality_clearance(db, user, level)
    _require_word_capability(db, user, "books.create")
    book_service.require_author_access(db, user)
    require_paper_access(user, db)
    _require_record_type_access(
        db,
        user,
        category_id="GS",
        service_id="General Book",
        classification_code=(
            payload.classification_code
            if payload.classification_code is not None
            else original.classification_code
        ),
    )
    info = book_link_service.derive(db, user, original, payload)
    return WordSessionRead(
        book_id=info.book_id,
        ref_number=info.ref_number,
        token=info.token,
        filename=info.filename,
        word_url=info.word_url,
        dav_url=info.dav_url,
    )


@router.get("/{book_id}/thread", response_model=list[BookThreadItem])
def get_book_thread(
    book_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(get_current_user)],
) -> list[BookThreadItem]:
    return book_link_service.thread(db, user, _require_full_book(db, user, book_id))


@router.post("/{book_id}/links", response_model=BookThreadItem, status_code=status.HTTP_201_CREATED)
def link_book(
    book_id: int,
    payload: BookLinkCreate,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("books.edit"))],
) -> BookThreadItem:
    return book_link_service.link(
        db, user, _require_full_book(db, user, book_id, write=True), payload.target_book_id
    )


@router.delete("/{book_id}/links/{target_book_id}", status_code=status.HTTP_204_NO_CONTENT)
def unlink_book(
    book_id: int,
    target_book_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("books.edit"))],
) -> Response:
    book_link_service.unlink(
        db, user, _require_full_book(db, user, book_id, write=True), target_book_id
    )
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post(
    "/{book_id}/word-sessions/finish",
    response_model=BookRead,
)
def finish_word_session(
    book_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(get_current_user)],
) -> BookRead:
    """Finish the active Word editing session."""
    if is_scoped_role(user):
        book_service.require_scoped_word_access(db, user, book_id)
    else:
        # The category may have been denied after the session opened.
        book_service.require_write_category(
            db, user, _require_word_book(db, user, book_id, write=True)
        )
    row = word_book_service.finish_word_session(db, user=user, book_id=book_id)
    return _build_book_response(db, row, user)


@router.get("/{book_id}/word-sessions", response_model=WordSessionDetailRead)
def get_word_session(
    book_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(get_current_user)],
) -> WordSessionDetailRead:
    if is_scoped_role(user):
        book_service.require_scoped_word_access(db, user, book_id)
    else:
        _require_word_book(db, user, book_id)
    return word_book_service.get_word_session_detail(db, user=user, book_id=book_id)


@router.get("/{book_id}/word-sessions/status", response_model=WordSaveStatusRead)
def word_session_status(
    book_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(get_current_user)],
) -> WordSaveStatusRead:
    """Small poll for Word saves; avoid rebuilding the full Record every second."""
    if is_scoped_role(user):
        book_service.require_scoped_word_access(db, user, book_id)
    else:
        _require_word_book(db, user, book_id)
    session = (
        db.query(BookEditSession.last_put_at)
        .filter_by(book_id=book_id, state="active")
        .one_or_none()
    )
    if session is None:
        raise AppError(
            "NO_ACTIVE_SESSION", "No active editing session for this book", http_status=409
        )
    return WordSaveStatusRead(last_put_at=session.last_put_at)


@router.get("/{book_id}/word-sessions/preview")
def word_session_preview(
    book_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(get_current_user)],
    encoding: Annotated[str | None, Query(pattern="^base64$")] = None,
) -> Response:
    """PDF preview of the active Word session."""
    if is_scoped_role(user):
        book_service.require_scoped_word_access(db, user, book_id)
    else:
        _require_word_book(db, user, book_id)
    pdf = word_book_service.render_session_preview(db, book_id=book_id)
    data = pdf if isinstance(pdf, bytes) else pdf.read_bytes()
    if (b64 := maybe_base64(data, encoding)) is not None:
        return b64
    if isinstance(pdf, bytes):
        return Response(
            content=pdf,
            media_type="application/pdf",
            headers={"Cache-Control": "no-store"},
        )
    return FileResponse(
        str(pdf),
        media_type="application/pdf",
        headers={"Cache-Control": "no-store"},
    )


@router.post(
    "/{book_id}/word-sessions",
    response_model=WordSessionRead,
    status_code=status.HTTP_201_CREATED,
)
def reopen_word_session(
    book_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(get_current_user)],
) -> WordSessionRead:
    """Re-open a finished book for Word editing."""
    if is_scoped_role(user):
        book_service.require_scoped_word_access(db, user, book_id)
    else:
        book_service.require_write_category(
            db, user, _require_word_book(db, user, book_id, write=True)
        )
    info = word_book_service.reopen_word_session(db, user=user, book_id=book_id)
    return WordSessionRead(
        book_id=info.book_id,
        ref_number=info.ref_number,
        token=info.token,
        filename=info.filename,
        word_url=info.word_url,
        dav_url=info.dav_url,
    )


@router.delete(
    "/{book_id}/word-sessions",
    response_model=BookRead,
)
def discard_word_session(
    book_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(get_current_user)],
) -> BookRead:
    """Discard the active Word editing session."""
    if is_scoped_role(user):
        book_service.require_scoped_word_access(db, user, book_id)
    else:
        _require_word_book(db, user, book_id, write=True)
    row = word_book_service.discard_word_session(db, user=user, book_id=book_id)
    return _build_book_response(db, row, user)


@router.post(
    "/{book_id}/save-as-template",
    response_model=WordTemplateRead,
    status_code=status.HTTP_201_CREATED,
)
def save_book_as_template(
    book_id: int,
    payload: SaveAsTemplateRequest,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("books.templates"))],
) -> WordTemplateRead:
    """Copy a saved draft or finished General Book into the shared template library."""
    _require_full_book(db, user, book_id, write=True)
    info = book_template_service.save_book_as_template(db, book_id=book_id, name=payload.name)
    return WordTemplateRead(name=info.name, modified_at=info.modified_at)


def _fill_draft_fields(
    item: BookRead,
    row: Book,
    db: Session,
    by_book: dict[int, BookEditSession] | None = None,
    names: dict[int, str] | None = None,
) -> None:
    """Populate classification_code, voided_at, is_draft, edit_session on item.

    ``by_book`` is a pre-fetched {book_id: active_session} map for batch callers
    (list endpoints), ``names`` the display names of those sessions' users.  Pass
    ``None`` for single-row callers — a direct query is used instead (no N+1 on a
    single row).
    """
    item.classification_code = row.classification_code
    item.voided_at = row.voided_at
    item.is_draft = len(row.versions) == 0 and row.voided_at is None
    if by_book is not None:
        active: BookEditSession | None = by_book.get(row.id)
    else:
        active = db.query(BookEditSession).filter_by(book_id=row.id, state="active").one_or_none()
    if active is not None:
        item.edit_session = BookEditSessionRead(
            user_id=active.user_id,
            user_name=(
                names.get(active.user_id)
                if names is not None
                else book_service.resolve_user_name_by_id(db, active.user_id)
            ),
            state=active.state,
            last_put_at=active.last_put_at,
            created_at=active.created_at,
        )


# ---------------------------------------------------------------------------
# Books — list
# ---------------------------------------------------------------------------


@router.get("", response_model=BookListResponse)
def list_books(
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_paper_access)],
    category_id: Annotated[list[str] | None, Query()] = None,
    service_id: str | None = None,
    direction: str | None = None,
    approval_state: str | None = None,
    q: str | None = None,
    from_date: datetime | None = None,
    to_date: date | None = None,
    include_deleted: bool = False,
    created_by_me: bool = False,
    drafts: bool = False,
    inbox: book_service.InboxFilter | None = None,
    folder_id: int | None = None,
    sort: str = Query("-date", pattern=r"^-?(date|ref|subject|purpose|confidentiality|status)$"),
    limit: int = Query(LIST_DEFAULT_LIMIT, ge=1, le=LIST_MAX_LIMIT),
    offset: int = Query(0, ge=0),
) -> BookListResponse:
    """List records; inbox scopes use the caller's state, with archive before done."""
    rows, total, fts_snippets = book_service.list_books(
        db,
        user=user,
        category_id=category_id,
        service_id=service_id,
        direction=direction,
        approval_state=approval_state,
        q=q,
        from_date=from_date,
        to_date=to_date,
        include_deleted=include_deleted,
        created_by_me=created_by_me,
        drafts=drafts,
        inbox=inbox,
        folder_id=folder_id,
        sort=sort,
        limit=limit,
        offset=offset,
    )
    # Batch-load active edit sessions — one query for all rows (avoids N+1).
    by_book: dict[int, BookEditSession] = {}
    if rows:
        sessions = (
            db.query(BookEditSession)
            .filter(
                BookEditSession.book_id.in_([r.id for r in rows]),
                BookEditSession.state == "active",
            )
            .all()
        )
        by_book = {s.book_id: s for s in sessions if s.book_id is not None}
    editors = book_service.resolve_names_by_ids(db, {s.user_id for s in by_book.values()})
    inbox_by_book = book_send_service.my_inbox(db, user.id, [row.id for row in rows])
    filing_details = (
        book_service.folder_filing_details(db, folder_id, [row.id for row in rows])
        if folder_id is not None
        else {}
    )
    items: list[BookRead] = []
    for row in rows:
        item = _build_book_response(db, row, user, detail=False)
        item.my_inbox = inbox_by_book.get(row.id)
        item.search_snippet = fts_snippets.get(row.id) or None
        if row.id in filing_details:
            item.filed_by_name, item.filed_by_name_ar, item.filed_at = filing_details[row.id]
        _fill_draft_fields(item, row, db, by_book=by_book, names=editors)
        items.append(item)
    _attach_people_names(db, rows, items)
    if inbox is not None or folder_id is not None:
        _attach_desk_fields(db, user, rows, items)
    return BookListResponse(
        items=items,
        total=total,
        limit=limit,
        offset=offset,
    )


def _attach_employee_names_ar(db: Session, items: Sequence[BookRead]) -> None:
    """Set the subject employee's Arabic name in one batch, using only the employee
    link each item already exposes to this caller."""
    employee_ids = {item.employee_id for item in items if item.employee_id}
    if not employee_ids:
        return
    names_ar = dict(
        db.execute(select(Employee.id, Employee.name_ar).where(Employee.id.in_(employee_ids))).all()
    )
    for item in items:
        if item.employee_id:
            item.employee_name_ar = names_ar.get(item.employee_id)


def _attach_people_names(db: Session, rows: Sequence[Book], items: Sequence[BookRead]) -> None:
    """Name the creator and the subject employee on list-shaped items, one batched
    lookup each. ``created_by_g`` stays None in lists (like ``submitted_by_g``).
    ``rows`` and ``items`` are index-aligned."""
    _attach_employee_names_ar(db, items)
    names = book_service.resolve_names_by_ids(
        db, {r.created_by_user_id for r in rows if r.created_by_user_id is not None}
    )
    user_ids = {r.created_by_user_id for r in rows if r.created_by_user_id is not None}
    user_ids.update(item.edit_session.user_id for item in items if item.edit_session is not None)
    names_ar = book_service.resolve_names_ar_by_ids(db, user_ids)
    for row, item in zip(rows, items, strict=True):
        item.created_by_name = (
            names.get(row.created_by_user_id) if row.created_by_user_id is not None else None
        )
        item.created_by_name_ar = (
            names_ar.get(row.created_by_user_id) if row.created_by_user_id is not None else None
        )
        if item.edit_session is not None:
            item.edit_session.user_name_ar = names_ar.get(item.edit_session.user_id)


def _attach_desk_fields(
    db: Session, user: User, rows: Sequence[Book], items: Sequence[BookRead]
) -> None:
    """Ledger desk rows: visible recipients and whose signature each paper carries.

    The signatory is the doc's named manager (the signature block printed on the
    paper); without one, whoever signed the current version."""
    recipients = book_send_service.recipients_by_book(db, user, rows)
    manager_ids = {r.doc_manager_id for r in rows if r.doc_manager_id is not None}
    managers = (
        {m.id: m for m in db.scalars(select(Manager).where(Manager.id.in_(manager_ids)))}
        if manager_ids
        else {}
    )
    signed_by = {
        r.id: r.versions[-1].signed_by_user_id
        for r in rows
        if r.versions and r.versions[-1].signed_by_user_id is not None
    }
    names = book_service.resolve_names_by_ids(db, set(signed_by.values()))
    names_ar = book_service.resolve_names_ar_by_ids(db, set(signed_by.values()))
    creator_ids = {r.created_by_user_id for r in rows if r.created_by_user_id is not None}
    titles = book_service.resolve_titles_by_ids(db, creator_ids | set(signed_by.values()))
    for row, item in zip(rows, items, strict=True):
        item.recipients = recipients.get(row.id, [])
        item.created_by_title, item.created_by_title_ar = (
            titles.get(row.created_by_user_id, (None, None))
            if row.created_by_user_id is not None
            else (None, None)
        )
        manager = managers.get(row.doc_manager_id) if row.doc_manager_id is not None else None
        if manager is not None and (manager.name_en or manager.name_ar):
            item.signer_name, item.signer_name_ar = manager.name_en, manager.name_ar
            item.signer_title = item.signer_title_ar = manager.title
        elif row.id in signed_by:
            item.signer_name = names.get(signed_by[row.id])
            item.signer_name_ar = names_ar.get(signed_by[row.id])
            item.signer_title, item.signer_title_ar = titles.get(signed_by[row.id], (None, None))


def _enrich_path_fields(
    item: BookRead,
    row: Book,
    db: Session,
    by_book: dict[int, BookEditSession] | None = None,
    *,
    fill_draft: bool = True,
) -> BookRead:
    """Same enrichment as GET /books/{id}: every BookRead-returning surface needs
    signing_path (path-aware seal labels) plus the current version's
    signed_source/signed_pdf_url (scan-back seal + signed paper).

    ``by_book`` is forwarded to ``_fill_draft_fields`` for batch list callers.
    """
    current = row.versions[-1] if row.versions else None
    item.signing_path = form_policy.signing_path_of(
        current.template_id if current is not None else None
    )
    # Word-authored: current version has a document but NO re-renderable
    # fields ({} — word_book_service commits it that way). Top-level so LIST
    # rows carry it (list responses don't build the versions payload).
    item.is_word_book = (
        current is not None and not current.fields and current.document_id is not None
    )
    if current is not None and item.versions:
        item.approval_steps = item.versions[-1].approval_steps
        item.versions[-1].signed_source = _signed_source_of(current)
        item.versions[-1].signed_pdf_url = _signed_pdf_url_of(current)
    if current is not None and item.versions:
        submitted_at = _version_submitted_at(current, legacy_current=True)
        item.versions[-1].submitted_at = submitted_at
        item.submitted_at = submitted_at
    # v3-imported records: surface the file copied into the employee vault so
    # it's viewable/downloadable (no generated Document on these books).
    item.imported_doc = book_service.imported_document_of(row)
    item.original_creator_user_id = included_papers_service.original_creator_user_id(row)
    item.included_papers_revision = row.included_papers_revision
    if fill_draft:
        _fill_draft_fields(item, row, db, by_book=by_book)
    return item


@router.get("/by-ref/{ref}", response_model=BookRead)
def get_book_by_ref(
    ref: str,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(get_current_user)],
    version_id: Annotated[int | None, Query(gt=0)] = None,
) -> BookRead:
    """Resolve a book by its reference without bypassing revision-scoped access."""
    row = book_service.get_book_by_ref(db, ref)
    return _build_book_response(db, row, user, version_id=version_id)


@router.get("/awaiting", response_model=list[BookRead])
def list_awaiting(
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(get_current_user)],
) -> list[BookRead]:
    """Return the caller's actionable signing and advisory assignments."""
    rows = book_service.list_awaiting(db, user_id=user.id)
    items = [_build_book_response(db, row, user, detail=False) for row in rows]
    _attach_people_names(db, rows, items)
    return items


@router.get("/awaiting-scan", response_model=list[BookRead])
def list_awaiting_scan(
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("books.edit"))],
    _viewer: Annotated[User, Depends(require_capability("books.view"))],
    scope: Annotated[str, Query(pattern="^(mine|all)$")] = "mine",
) -> list[BookRead]:
    """Records stranded at ``awaiting_scan`` past 24h, oldest first.

    ``scope=mine`` (default) is the caller's own; ``scope=all`` is everyone's,
    so an admin can clear records stranded by a user who lacks books.edit.

    Declared before ``/{book_id}`` so the literal ``awaiting-scan`` segment isn't
    swallowed by the int path param — same reason as ``/awaiting`` above.
    Authority is the same conjunction as filing a scan from the Records surface:
    ``books.view`` and ``books.edit``.
    """
    rows = book_service.list_awaiting_scan(
        db,
        user_id=None if scope == "all" else user.id,
        user=user,
    )
    items = [_build_book_response(db, row, user, detail=False) for row in rows]
    _attach_people_names(db, rows, items)
    return items


_SENT_STATUSES = frozenset(
    {"all", "none", "pending", "awaiting_scan", "approved", "rejected", "returned"}
)


@router.get("/approval-log", response_model=ApprovalLogResponse)
def get_approval_log(
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(get_current_user)],
    scope: Annotated[Literal["sent", "received"], Query()] = "received",
    kind: Annotated[Literal["approver", "reviewer"] | None, Query()] = None,
    status: Annotated[str | None, Query()] = None,
    sort: Annotated[Literal["oldest", "newest"], Query()] = "newest",
    limit: int = Query(LIST_DEFAULT_LIMIT, ge=1, le=LIST_MAX_LIMIT),
    offset: int = Query(0, ge=0),
) -> ApprovalLogResponse:
    """The approvals worklist. ``scope=received`` (default) is authenticated
    and assignment-scoped — a pending signature or review assignment grants
    access without ``books.view``/``books.approve``; signing/reviewing still
    require their own capability at the action endpoint. ``scope=sent``
    requires ``books.view``. ``status`` defaults to ``pending`` for received
    and ``all`` for sent — the outbox is a full submission history.

    Declared before ``/{book_id}`` so the literal ``approval-log`` segment isn't
    swallowed by the int path param — same reason as ``/awaiting`` above.
    """
    if scope == "sent":
        if kind is not None:
            raise AppError(
                "BAD_KIND",
                "kind is only valid for scope=received",
                http_status=422,
            )
        require_paper_access(user, db)
        resolved_status = status if status is not None else "all"
        if resolved_status not in _SENT_STATUSES:
            raise AppError(
                "BAD_STATUS",
                f"{resolved_status!r} is not a valid status",
                http_status=422,
            )
        items, total = book_service.approval_log_sent(
            db,
            user=user,
            limit=limit,
            offset=offset,
            status=resolved_status,
            sort=sort,
        )
    else:
        items, total = book_service.approval_log_received(
            db,
            user=user,
            kind=kind or "approver",
            status=status or "pending",
            sort=sort,
            limit=limit,
            offset=offset,
        )
    return ApprovalLogResponse(items=items, total=total, limit=limit, offset=offset)


@router.get("/approval-summary", response_model=ApprovalSummaryResponse)
def get_approval_summary(
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(get_current_user)],
) -> ApprovalSummaryResponse:
    """Counts + oldest row driving the generic Approvals landing rule and Home
    summaries — authenticated, no assignments returns an empty summary.

    Declared before ``/{book_id}`` so the literal ``approval-summary`` segment
    isn't swallowed by the int path param."""
    return book_service.approval_summary(db, user)


@router.get(
    "/approval-log/{book_id}/neighbors",
    response_model=ApprovalLogNeighborsResponse,
)
def get_approval_log_neighbors(
    book_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(get_current_user)],
    scope: Annotated[Literal["sent", "received"], Query()] = "received",
    kind: Annotated[Literal["approver", "reviewer"] | None, Query()] = None,
    status: Annotated[str, Query()] = "pending",
    sort: Annotated[Literal["oldest", "newest"], Query()] = "newest",
    version_id: Annotated[int | None, Query(gt=0)] = None,
) -> ApprovalLogNeighborsResponse:
    """Previous/next in the same filtered/ordered worklist the log page uses —
    for header navigation, without a full client-side page download."""
    if scope == "sent":
        if kind is not None:
            raise AppError("BAD_KIND", "kind is only valid for scope=received", http_status=422)
        require_paper_access(user, db)
    position, total, previous, following = book_service.approval_log_neighbors(
        db,
        user=user,
        scope=scope,
        kind=kind or "approver",
        status=status,
        sort=sort,
        book_id=book_id,
        version_id=version_id,
    )
    return ApprovalLogNeighborsResponse(
        position=position,
        total=total,
        previous=previous,
        next=following,
    )


@router.get("/approvers", response_model=list[ApproverOptionRead])
def list_approvers(
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_paper_author)],
) -> list[ApproverOptionRead]:
    """Active users who hold ``books.approve`` — for the submit-for-approval picker.

    Declared before ``/{book_id}`` so the literal ``approvers`` segment isn't
    swallowed by the int path param."""
    return book_service.list_approver_candidates(db)


@router.get("/reviewer-candidates", response_model=list[ApproverOptionRead])
def list_reviewer_candidates(
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_paper_author)],
) -> list[ApproverOptionRead]:
    """Active accounts pickable as reviewers (any active user; no signature gate).

    Declared before ``/{book_id}`` so the literal ``reviewer-candidates`` segment
    isn't swallowed by the int path param."""
    return book_service.list_reviewer_candidates(db)


@router.get("/recipient-candidates", response_model=list[RecipientCandidateRead])
def list_recipient_candidates(
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_paper_access)],
    confidentiality: BookConfidentiality | None = None,
) -> list[RecipientCandidateRead]:
    return [
        RecipientCandidateRead(
            id=entry.user.id,
            name=entry.name,
            name_ar=entry.name_ar,
            g_number=entry.g_number,
            role=entry.user.role,
            has_secret_clearance=entry.cleared,
        )
        for entry in book_send_service.recipient_candidates(db, user, confidentiality)
    ]


@router.get("/inbox/summary", response_model=InboxSummaryRead)
def get_inbox_summary(
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_paper_access)],
) -> InboxSummaryRead:
    return book_send_service.inbox_summary(db, user)


def _build_versions(
    db: Session,
    row: Book,
    *,
    version_ids: frozenset[int] | None = None,
    names_ar_by_id: dict[int, str | None] | None = None,
) -> list[BookVersionRead]:
    versions = [
        version
        for version in sorted(row.versions, key=lambda item: item.version_no)
        if version_ids is None or version.id in version_ids
    ]
    document_ids = {v.document_id for v in versions if v.document_id is not None}
    documents_by_id = (
        {
            document.id: document
            for document in db.scalars(select(Document).where(Document.id.in_(document_ids)))
        }
        if document_ids
        else {}
    )
    revision_access = (
        list(
            db.scalars(
                select(BookRevisionAccess)
                .where(BookRevisionAccess.version_id.in_([version.id for version in versions]))
                .order_by(BookRevisionAccess.decided_at, BookRevisionAccess.id)
            )
        )
        if versions
        else []
    )
    access_by_version: dict[int, list[BookRevisionAccess]] = {}
    user_ids: set[int] = set()
    for version in versions:
        if version.created_by_user_id is not None:
            user_ids.add(version.created_by_user_id)
        user_ids.update(step.assignee_user_id for step in version.approval_steps)
    user_ids.update(access.user_id for access in revision_access)
    names_by_id = book_service.resolve_names_by_ids(db, user_ids)
    if names_ar_by_id is None:
        names_ar_by_id = {}
    names_ar_by_id.update(
        book_service.resolve_names_ar_by_ids(db, user_ids | names_ar_by_id.keys())
    )
    for access in revision_access:
        access_by_version.setdefault(access.version_id, []).append(access)

    out: list[BookVersionRead] = []
    current_version = max(row.versions, key=lambda item: item.version_no, default=None)
    current_version_id = current_version.id if current_version is not None else None
    for version in versions:
        docx_url = pdf_url = None
        document = (
            documents_by_id.get(version.document_id) if version.document_id is not None else None
        )
        if document is not None:
            base = f"/api/v1/documents/{document.id}/download"
            docx_url = (
                f"{base}?format=docx&version_id={version.id}"
                if document.docx_path is not None
                else None
            )
            signed_path = version.signed_pdf_path if version.status == "approved" else None
            if document.pdf_path is not None and (signed_path is None or _is_pdf_path(signed_path)):
                pdf_url = f"{base}?format=pdf&version_id={version.id}"

        step_reads: list[BookApprovalStepRead] = []
        source_decisions: set[tuple[int, str, str, datetime]] = set()
        for step in version.approval_steps:
            item = BookApprovalStepRead.model_validate(step)
            item.assignee_name = names_by_id.get(step.assignee_user_id)
            item.assignee_name_ar = names_ar_by_id.get(step.assignee_user_id)
            step_reads.append(item)
            if step.decided_at is not None and step.state != "pending":
                source_decisions.add(
                    (
                        step.assignee_user_id,
                        step.kind or "approver",
                        step.state,
                        step.decided_at,
                    )
                )

        retained_decisions = [
            RetainedDecisionRead(
                kind=access.kind,
                state=access.state,
                note=access.note,
                decided_at=access.decided_at,
                assignee_user_id=access.user_id,
                assignee_name=names_by_id.get(access.user_id),
                assignee_name_ar=names_ar_by_id.get(access.user_id),
            )
            for access in access_by_version.get(version.id, [])
            if (
                access.user_id,
                access.kind,
                access.state,
                access.decided_at,
            )
            not in source_decisions
        ]
        out.append(
            BookVersionRead(
                id=version.id,
                version_no=version.version_no,
                trigger=version.trigger,
                status=version.status,
                template_id=version.template_id,
                document_id=version.document_id,
                # Word versions store {}. "Has fields" means non-empty and
                # therefore safe to reopen in the source-form editor.
                has_fields=bool(version.fields),
                submitted_at=_version_submitted_at(
                    version,
                    legacy_current=version.id == current_version_id,
                ),
                created_at=version.created_at,
                created_by_name=(
                    names_by_id.get(version.created_by_user_id)
                    if version.created_by_user_id is not None
                    else None
                ),
                created_by_name_ar=(
                    names_ar_by_id.get(version.created_by_user_id)
                    if version.created_by_user_id is not None
                    else None
                ),
                docx_url=docx_url,
                pdf_url=pdf_url,
                manager_sig_embedded=version.manager_sig_embedded,
                signed_pdf_url=_signed_pdf_url_of(version),
                signed_source=_signed_source_of(version),
                approval_steps=step_reads,
                retained_decisions=retained_decisions,
            )
        )
    return out


def _populate_included_papers(item: BookRead, row: Book, db: Session) -> None:
    item.original_creator_user_id = included_papers_service.original_creator_user_id(row)
    item.included_papers_revision = row.included_papers_revision
    try:
        package = included_papers_service.describe_package(db, row)
    except AppError:
        return
    item.included_papers_fixed_page_count = package.fixed_page_count
    item.included_papers_total_page_count = package.total_page_count
    item.included_papers = [
        IncludedPaperRead.model_validate(paper, from_attributes=True) for paper in package.papers
    ]
    item.included_papers_history = [
        IncludedPapersHistoryRead(
            actor_user_id=event.actor_user_id,
            actor_name=event.actor_name,
            revision_before=event.revision_before,
            revision_after=event.revision_after,
            added=event.added,
            removed=event.removed,
            replaced=[
                IncludedPaperReplacementRead(
                    from_name=replacement.from_name,
                    to_name=replacement.to_name,
                )
                for replacement in event.replaced
            ],
            reordered=event.reordered,
            created_at=event.created_at,
        )
        for event in package.history
    ]


def _build_book_detail(db: Session, row: Book) -> BookRead:
    item = BookRead.model_validate(row)
    item.subject = book_service.derive_subject(row)
    item.submitted_by_name = book_service.submitter_name(db, row)
    item.submitted_by_g = book_service.submitter_g_number(db, row)
    if row.submitted_by_user_id is not None:
        titles = book_service.resolve_titles_by_ids(db, {row.submitted_by_user_id})
        item.submitted_by_title, item.submitted_by_title_ar = titles.get(
            row.submitted_by_user_id, (None, None)
        )
    if row.created_by_user_id is not None:
        creator = db.get(User, row.created_by_user_id)
        if creator is not None:
            item.created_by_name = book_service.user_display_name(db, creator)
            item.created_by_g = creator.employee_id or None
    item.doc_manager_user_id, item.doc_manager_name, item.doc_manager_has_signature = (
        book_service.resolve_doc_manager_user(db, row)
    )
    _populate_included_papers(item, row, db)
    _fill_draft_fields(item, row, db)
    user_ids = {
        uid
        for uid in (row.created_by_user_id, row.submitted_by_user_id, item.doc_manager_user_id)
        if uid is not None
    }
    if item.edit_session is not None:
        user_ids.add(item.edit_session.user_id)
    user_ids.update(
        event.actor_user_id
        for event in item.included_papers_history
        if event.actor_user_id is not None
    )
    names_ar = dict.fromkeys(user_ids)
    item.versions = _build_versions(db, row, names_ar_by_id=names_ar)
    item.created_by_name_ar = (
        names_ar.get(row.created_by_user_id) if row.created_by_user_id is not None else None
    )
    item.submitted_by_name_ar = (
        names_ar.get(row.submitted_by_user_id) if row.submitted_by_user_id is not None else None
    )
    item.doc_manager_name_ar = (
        names_ar.get(item.doc_manager_user_id) if item.doc_manager_user_id is not None else None
    )
    if item.edit_session is not None:
        item.edit_session.user_name_ar = names_ar.get(item.edit_session.user_id)
    for event in item.included_papers_history:
        event.actor_name_ar = (
            names_ar.get(event.actor_user_id) if event.actor_user_id is not None else None
        )
    current = row.versions[-1] if row.versions else None
    current_read = item.versions[-1] if item.versions else None
    item.approval_steps = current_read.approval_steps if current_read is not None else []
    item.submitted_at = current_read.submitted_at if current_read is not None else None
    item.signing_path = form_policy.signing_path_of(
        current.template_id if current is not None else None
    )
    item.is_word_book = (
        current is not None and not current.fields and current.document_id is not None
    )
    item.imported_doc = book_service.imported_document_of(row)
    item.sms = [
        NotifyMessageRead.model_validate(message)
        for message in book_service.messages_for_book(db, row)
    ]
    return item


def _context_string(context: dict[str, object], key: str) -> str | None:
    value = context.get(key)
    return value if isinstance(value, str) else None


def _context_user_id(context: dict[str, object], key: str) -> int | None:
    value = context.get(key)
    return value if isinstance(value, int) and not isinstance(value, bool) else None


def _context_datetime(context: dict[str, object], key: str) -> datetime | None:
    value = context.get(key)
    if isinstance(value, datetime):
        return value
    if not isinstance(value, str):
        return None
    normalized = f"{value[:-1]}+00:00" if value.endswith("Z") else value
    try:
        return datetime.fromisoformat(normalized)
    except ValueError:
        return None


def _version_submitted_at(
    version: BookVersion,
    *,
    legacy_current: bool,
) -> datetime | None:
    context = version.approval_context if isinstance(version.approval_context, dict) else {}
    submitted_at = _context_datetime(context, "submitted_at")
    if submitted_at is not None or not legacy_current:
        return submitted_at
    step_times = [
        step.created_at for step in version.approval_steps if isinstance(step.created_at, datetime)
    ]
    return min(step_times, default=None)


def _snapshot_category(
    row: Book,
    context: dict[str, object],
) -> BookCategoryRead | None:
    category_id = _context_string(context, "category_id")
    if category_id is None or row.category is None or row.category.id != category_id:
        return None
    return BookCategoryRead(
        id=category_id,
        name_en=_context_string(context, "category_name_en"),
        name_ar=_context_string(context, "category_name_ar"),
        prefix=row.category.prefix,
        requires_approval=row.category.requires_approval,
    )


def _action_flags(
    db: Session,
    row: Book,
    user: User,
    selected: BookVersion | None,
) -> tuple[bool, bool, str | None, bool]:
    current = max(row.versions, key=lambda item: item.version_no, default=None)
    if (
        selected is None
        or current is None
        or selected.id != current.id
        or row.deleted_at is not None
        or row.voided_at is not None
    ):
        return False, False, None, False
    pending = [
        step
        for step in selected.approval_steps
        if step.assignee_user_id == user.id and step.state == "pending"
    ]
    active_approver = book_service._current_pending_step(row)
    approver_pending = any(step is active_approver for step in pending)
    reviewer_pending = any(step.kind == "reviewer" for step in pending)
    can_sign = (
        row.approval_state == "pending"
        and approver_pending
        and perm_service.has_capability(db, user, "books.approve")
    )
    can_review = (
        row.approval_state in ("pending", "approved", "returned", "rejected") and reviewer_pending
    )
    your_step_kind = book_service.your_step_kind(row, user.id)
    can_forward = can_sign and book_service.is_line_manager_assignee(row, user.id)
    return can_sign, can_review, your_step_kind, can_forward


def _build_scoped_book_response(
    db: Session,
    row: Book,
    user: User,
    *,
    selected: BookVersion,
    allowed_version_ids: frozenset[int],
    access_scope: Literal["full", "assigned_revision"],
    resolve_creator_name: bool = True,
) -> BookRead:
    context = selected.approval_context if isinstance(selected.approval_context, dict) else {}
    category_id = _context_string(context, "category_id")
    submitted_by_user_id = _context_user_id(context, "submitted_by_user_id")
    doc_manager_user_id = _context_user_id(context, "doc_manager_user_id")
    names_ar = dict.fromkeys(
        uid
        for uid in (
            row.created_by_user_id if resolve_creator_name else None,
            submitted_by_user_id,
            doc_manager_user_id,
        )
        if uid is not None
    )
    versions = _build_versions(db, row, version_ids=allowed_version_ids, names_ar_by_id=names_ar)
    selected_read = next(version for version in versions if version.id == selected.id)
    can_sign, can_review, your_step_kind, can_forward = _action_flags(db, row, user, selected)
    return BookRead(
        id=row.id,
        ref_number=row.ref_number,
        confidentiality=row.confidentiality,
        category_id=category_id,
        category=_snapshot_category(row, context),
        employee_id=_context_string(context, "employee_id"),
        employee_name_snapshot=_context_string(context, "employee_name_snapshot"),
        subject=_context_string(context, "subject"),
        direction=_context_string(context, "direction"),
        stamp_style=_context_string(context, "stamp_style"),
        created_at=row.created_at,
        deleted_at=row.deleted_at if access_scope == "full" else None,
        priority=_context_string(context, "priority"),
        approval_state=selected.status,
        access_scope=access_scope,
        selected_version_id=selected.id,
        can_sign=can_sign,
        can_review=can_review,
        can_forward_to_branch=can_forward,
        classification_code=None,
        voided_at=None,
        is_draft=False,
        edit_session=None,
        signing_path=form_policy.signing_path_of(selected.template_id),
        submitted_by_user_id=submitted_by_user_id,
        submitted_by_name=_context_string(context, "submitted_by_name"),
        submitted_by_name_ar=context.get(
            "submitted_by_name_ar",
            names_ar.get(submitted_by_user_id) if submitted_by_user_id is not None else None,
        ),
        submitted_by_g=None,
        created_by_user_id=row.created_by_user_id,
        created_by_name=(
            book_service.resolve_user_name_by_id(db, row.created_by_user_id)
            if resolve_creator_name and row.created_by_user_id is not None
            else None
        ),
        created_by_name_ar=(
            names_ar.get(row.created_by_user_id)
            if resolve_creator_name and row.created_by_user_id is not None
            else None
        ),
        created_by_g=None,
        submitted_at=selected_read.submitted_at,
        doc_manager_user_id=doc_manager_user_id,
        doc_manager_name=_context_string(context, "doc_manager_name"),
        doc_manager_name_ar=context.get(
            "doc_manager_name_ar",
            names_ar.get(doc_manager_user_id) if doc_manager_user_id is not None else None,
        ),
        doc_manager_has_signature=False,
        is_word_book=not selected.fields and selected.document_id is not None,
        your_step_kind=your_step_kind,
        approval_steps=selected_read.approval_steps,
        attachment_paths=[],
        versions=versions,
        original_creator_user_id=None,
        # Only the active signer needs the current package token. Keep history private.
        included_papers_revision=row.included_papers_revision if can_sign else 0,
        included_papers_fixed_page_count=0,
        included_papers_total_page_count=0,
        included_papers=[],
        included_papers_history=[],
        imported_doc=None,
        sms=[],
        search_snippet=None,
    )


def _project_scoped_book(
    item: BookRead, user: User, allowed_version_ids: frozenset[int]
) -> BookRead:
    """Limit scoped-role projections to current revisions and self-service actions.

    The Word session stays visible only on the role's own editable Word papers:
    Reports, plus General Books for a fleet reporter.
    """
    item.can_sign = False
    item.can_review = False
    item.can_forward_to_branch = False
    item.your_step_kind = None
    word_paper = item.ref_number.startswith("REPORT-") or (
        user.role == FLEET_REPORTER_ROLE and item.classification_code is not None
    )
    if not (
        word_paper and item.category_id == "GS" and item.approval_state in ("none", "returned")
    ):
        item.edit_session = None
    if item.versions:
        item.versions = [v for v in item.versions if v.id in allowed_version_ids]
        for v in item.versions:
            v.docx_url = None
    return item


def _build_book_response(
    db: Session,
    row: Book,
    user: User,
    *,
    version_id: int | None = None,
    detail: bool = True,
) -> BookRead:
    access = book_service.resolve_book_read_access(
        db,
        user,
        row,
        version_id=version_id,
    )
    selected = next(
        (version for version in row.versions if version.id == access.selected_version_id),
        None,
    )
    current = max(row.versions, key=lambda item: item.version_no, default=None)
    selected_is_current = (selected is None and current is None) or (
        selected is not None and current is not None and selected.id == current.id
    )

    if access.full_access and selected_is_current:
        if detail:
            item = _build_book_detail(db, row)
        else:
            item = BookRead.model_validate(row)
            item.subject = book_service.derive_subject(row)
            item = _enrich_path_fields(item, row, db, fill_draft=False)
        can_sign, can_review, your_step_kind, can_forward = _action_flags(db, row, user, selected)
        item.access_scope = "full"
        item.selected_version_id = access.selected_version_id
        item.can_sign = can_sign
        item.can_review = can_review
        item.can_forward_to_branch = can_forward
        item.can_rebuild_vehicle_letter = (
            selected_is_current
            and perm_service.has_capability(db, user, "vehicles.edit")
            and perm_service.has_capability(db, user, "books.submit")
            and book_service.vehicle_letter_rebuild_refusal(db, user, row) is None
        )
        item.your_step_kind = your_step_kind
        item.can_send = not is_scoped_role(user)
        try:
            book_service.require_full_book_access(db, user, row, write=True)
        except AppError:
            item.can_write = False
        else:
            item.can_write = True
        item.can_author = item.can_write and book_service.may_author(db, user, row)
        item.can_change_confidentiality = book_send_service.can_change_confidentiality(user, row)
        if detail:
            item.my_inbox = book_send_service.my_inbox(db, user.id, [row.id]).get(row.id)
            _attach_employee_names_ar(db, [item])
        if is_scoped_role(user):
            item = _project_scoped_book(item, user, access.allowed_version_ids)
        return item

    if selected is None:
        # Assigned access always requires a real revision. A full versionless
        # legacy record was handled by the branch above.
        raise AppError("FORBIDDEN", "You do not have access to this revision.", http_status=403)
    item = _build_scoped_book_response(
        db,
        row,
        user,
        selected=selected,
        allowed_version_ids=access.allowed_version_ids,
        access_scope="full" if access.full_access else "assigned_revision",
        resolve_creator_name=detail,
    )
    if detail:
        _attach_employee_names_ar(db, [item])
    return item


def _package_proposal(
    request: IncludedPapersRequest,
) -> list[included_papers_service.PaperProposal]:
    return [
        included_papers_service.PaperProposal(
            id=str(item.id),
            staged_token=item.staged_token,
            original_name=item.original_name,
        )
        for item in request.items
    ]


@router.post(
    "/{book_id}/included-papers/preview",
    response_model=IncludedPapersPreviewRead,
)
def preview_included_papers(
    book_id: int,
    request: IncludedPapersRequest,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(get_current_user)],
) -> IncludedPapersPreviewRead:
    book_service.require_included_papers_access(db, user)
    _require_full_book(db, user, book_id)
    package = included_papers_service.preview_package(
        db,
        book_id,
        user_id=user.id,
        revision=request.revision,
        proposal=_package_proposal(request),
    )
    return IncludedPapersPreviewRead(
        revision=package.revision,
        fixed_page_count=package.base_page_count,
        total_page_count=package.total_page_count,
        papers=[
            IncludedPaperRead.model_validate(paper, from_attributes=True)
            for paper in package.papers
        ],
        pdf_base64=base64.b64encode(package.pdf_bytes).decode("ascii"),
    )


@router.put("/{book_id}/included-papers", response_model=BookRead)
def save_included_papers(
    book_id: int,
    request: IncludedPapersRequest,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(get_current_user)],
) -> BookRead:
    book_service.require_included_papers_access(db, user)
    _require_full_book(db, user, book_id, write=True)
    package = included_papers_service.save_package(
        db,
        book_id,
        user_id=user.id,
        revision=request.revision,
        proposal=_package_proposal(request),
    )
    row = book_service.get_book_detail(db, book_id)
    version = max(row.versions, key=lambda item: item.version_no)
    included_papers_service.notify_approvers(
        db,
        row,
        version,
        user,
        package.change_summary or {},
    )
    return _build_book_response(db, row, user)


def _require_annotation_write_access(
    db: Session,
    user: User,
    book_id: int,
    version_id: int,
) -> Book:
    row = book_service.get_book_detail(db, book_id)
    access = book_service.resolve_book_read_access(
        db,
        user,
        row,
        version_id=version_id,
    )
    if access.full_access:
        return row
    current = max(row.versions, key=lambda item: item.version_no, default=None)
    if (
        current is not None
        and current.id == version_id
        and row.deleted_at is None
        and row.voided_at is None
        and any(
            step.assignee_user_id == user.id and step.state == "pending"
            for step in current.approval_steps
        )
    ):
        return row
    raise AppError(
        "FORBIDDEN",
        "A current assignment or normal record access is required.",
        http_status=403,
    )


@router.get("/{book_id}", response_model=BookRead)
def get_book(
    book_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(get_current_user)],
    include_deleted: bool = False,
    version_id: Annotated[int | None, Query(gt=0)] = None,
    mark_read: bool = True,
) -> BookRead:
    row = book_service.get_book_detail(db, book_id, include_deleted=include_deleted)
    item = _build_book_response(db, row, user, version_id=version_id)
    if item.can_sign:
        _pdf_executor.prewarm()
    if mark_read and item.my_inbox is not None:
        first_read = book_send_service.mark_read(db, user.id, row.id)
        if first_read is not None:
            item.my_inbox.read_at = first_read.replace(tzinfo=UTC)
    return item


@router.get("/{book_id}/versions/{version_id}/fields")
def get_version_fields(
    book_id: int,
    version_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(get_current_user)],
) -> dict[str, object]:
    """Return the raw stored ``fields`` blob for one book version — backs the
    ApplicationPage revise-mode prefill. Deliberately not on ``BookRead`` (the
    detail payload only exposes ``has_fields``).

    Every other role still needs ``books.edit`` (not ``books.view``) — this
    backs the revise/edit write-path, a managed write operation.
    ``inmate_reporter`` never holds ``books.edit``; it gets only its own
    editable current version through ``require_inmate_report_write_access``.
    """
    row = book_service.get_book_detail(db, book_id)
    current = book_service.require_revise_access(db, user, row)
    if current is None:
        book_service.resolve_book_read_access(db, user, row, version_id=version_id)
    elif current.id != version_id:
        raise AppError("FORBIDDEN", "You do not have access to this revision.", http_status=403)
    version = next(item for item in row.versions if item.id == version_id)
    # Who the Record already names, for a user whose lists no longer hold them.
    named = db.execute(
        select(Employee.id, Employee.name_en, Employee.name_ar).where(
            Employee.id.in_(employee_place_service.named_by(row))
        )
    )
    return {
        # ``_signing`` is the generation-time signing snapshot, not an editable field.
        "fields": {k: v for k, v in (version.fields or {}).items() if k != "_signing"},
        "employees": [
            {"id": employee_id, "name_en": name_en, "name_ar": name_ar}
            for employee_id, name_en, name_ar in named
        ],
        # The picked manager is kept on the record, not in ``fields``.
        "manager_id": row.doc_manager_id if current is None else None,
    }


@router.get(
    "/{book_id}/versions/{version_id}/annotations",
    response_model=list[BookAnnotationRead],
)
def list_annotations(
    book_id: int,
    version_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(get_current_user)],
) -> list[BookAnnotationRead]:
    row = book_service.get_book_detail(db, book_id)
    book_service.resolve_book_read_access(db, user, row, version_id=version_id)
    rows = book_service.list_annotations(db, book_id, version_id)
    user_ids = {a.author_user_id for a in rows if a.author_user_id is not None}
    names = book_service.resolve_names_by_ids(db, user_ids)
    names_ar = book_service.resolve_names_ar_by_ids(db, user_ids)
    out: list[BookAnnotationRead] = []
    for a in rows:
        item = BookAnnotationRead.model_validate(a)
        author_id = a.author_user_id
        item.author_name = names.get(author_id) if author_id is not None else None
        item.author_name_ar = names_ar.get(author_id) if author_id is not None else None
        out.append(item)
    return out


@router.post(
    "/{book_id}/versions/{version_id}/annotations",
    response_model=BookAnnotationRead,
    status_code=status.HTTP_201_CREATED,
)
def create_annotation(
    book_id: int,
    version_id: int,
    payload: BookAnnotationCreate,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("books.approve"))],
) -> BookAnnotationRead:
    _require_annotation_write_access(db, user, book_id, version_id)
    a = book_service.create_annotation(
        db,
        book_id,
        version_id,
        author_user_id=user.id,
        page=payload.page,
        kind=payload.kind,
        geometry=payload.geometry,
        comment=payload.comment,
    )
    item = BookAnnotationRead.model_validate(a)
    item.author_name = book_service.resolve_user_name_by_id(db, user.id)
    item.author_name_ar = book_service.resolve_names_ar_by_ids(db, {user.id}).get(user.id)
    return item


@router.delete(
    "/{book_id}/versions/{version_id}/annotations/{annotation_id}",
    status_code=status.HTTP_204_NO_CONTENT,
)
def delete_annotation(
    book_id: int,
    version_id: int,
    annotation_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("books.approve"))],
) -> Response:
    _require_annotation_write_access(db, user, book_id, version_id)
    book_service.delete_annotation(db, book_id, version_id, annotation_id, user_id=user.id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("", response_model=BookRead, status_code=status.HTTP_201_CREATED)
def create_book(
    payload: BookCreate,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("books.create"))],
    _viewer: Annotated[User, Depends(require_paper_access)],
) -> BookRead:
    # Direct creation persists v1 with template_id=NULL, so read-time
    # classification is always Other regardless of the subject text.
    _require_record_type_access(
        db,
        user,
        category_id=payload.category_id,
        service_id=OTHER_SERVICE_ID,
    )
    book_service.require_confidentiality_clearance(db, user, payload.confidentiality)
    row = book_service.create_book(db, payload, created_by_user_id=user.id)
    return _build_book_response(db, row, user)


@router.post("/{book_id}/inbox/done", response_model=BookInboxRead)
def mark_book_inbox_done(
    book_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(get_current_user)],
) -> BookInboxRead:
    row = book_service.get_book(db, book_id)
    return book_send_service.set_inbox_state(db, user, row, field="done_at", enabled=True)


@router.delete("/{book_id}/inbox/done", response_model=BookInboxRead)
def undo_book_inbox_done(
    book_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(get_current_user)],
) -> BookInboxRead:
    row = book_service.get_book(db, book_id)
    return book_send_service.set_inbox_state(db, user, row, field="done_at", enabled=False)


@router.post("/{book_id}/inbox/archive", response_model=BookInboxRead)
def archive_book_inbox(
    book_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(get_current_user)],
) -> BookInboxRead:
    row = book_service.get_book(db, book_id)
    return book_send_service.set_inbox_state(db, user, row, field="archived_at", enabled=True)


@router.delete("/{book_id}/inbox/archive", response_model=BookInboxRead)
def unarchive_book_inbox(
    book_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(get_current_user)],
) -> BookInboxRead:
    row = book_service.get_book(db, book_id)
    return book_send_service.set_inbox_state(db, user, row, field="archived_at", enabled=False)


@router.put("/{book_id}/confidentiality", response_model=BookRead)
def set_book_confidentiality(
    book_id: int,
    payload: BookConfidentialityUpdate,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(get_current_user)],
) -> BookRead:
    row = book_service.get_book_detail(db, book_id)
    # Built before the change: a creator/manager may relabel a record out of
    # their own reach (e.g. a manager making someone's record Personal), and
    # re-authorizing afterwards would answer 404 for a change that succeeded.
    item = _build_book_response(db, row, user)
    book_send_service.set_confidentiality(db, user, row, payload.confidentiality)
    item.confidentiality = payload.confidentiality
    return item


@router.post("/{book_id}/send", response_model=BookSendResponse)
def send_book(
    book_id: int,
    payload: BookSendRequest,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(get_current_user)],
) -> BookSendResponse:
    row = book_service.get_book(db, book_id)
    return book_send_service.send(
        db,
        user,
        row,
        user_ids=payload.user_ids,
        purpose=payload.purpose,
        note=payload.note,
        make_directed=payload.make_directed,
        include_references=payload.include_references,
        review_permits=payload.review_permits,
    )


@router.get("/{book_id}/recipients", response_model=list[BookRecipientRead])
def list_book_recipients(
    book_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(get_current_user)],
) -> list[BookRecipientRead]:
    row = book_service.get_book(db, book_id)
    return book_send_service.list_recipients(db, user, row)


@router.delete("/{book_id}/recipients/{recipient_id}", status_code=status.HTTP_204_NO_CONTENT)
def recall_book_recipient(
    book_id: int,
    recipient_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(get_current_user)],
) -> Response:
    row = book_service.get_book(db, book_id)
    book_send_service.recall(db, user, row, recipient_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.patch("/{book_id}", response_model=BookRead)
def update_book(
    book_id: int,
    payload: BookUpdate,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("books.edit"))],
) -> BookRead:
    _require_full_book(db, user, book_id, write=True)
    row = book_service.update_book(db, book_id, payload)
    return _build_book_response(db, row, user)


@router.delete("/{book_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_book(
    book_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("books.delete"))],
) -> Response:
    _require_full_book(db, user, book_id, write=True)
    book_service.delete_book(db, book_id, user=user)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


# ---------------------------------------------------------------------------
# Approval chain (plan Tasks 5-8)
# ---------------------------------------------------------------------------


@router.post("/{book_id}/submit", response_model=BookRead)
def submit_for_approval(
    book_id: int,
    payload: BookSubmitRequest,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("books.submit"))],
) -> BookRead:
    _require_full_book(db, user, book_id, write=True)
    row = book_service.submit_for_approval(
        db,
        book_id,
        priority=payload.priority,
        approver_user_id=payload.approver_user_id,
        branch_approver_user_id=payload.branch_approver_user_id,
        reviewer_user_ids=payload.reviewer_user_ids,
        submitted_by_user_id=user.id,
    )
    return _build_book_response(db, row, user)


@router.post("/{book_id}/sign", response_model=BookRead)
def sign_book(
    book_id: int,
    payload: BookSignRequest,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("books.approve"))],
) -> BookRead:
    """Approve == sign: embed the signer's signature into the current version's
    document, store the signed PDF, and mark the book approved."""
    row = book_service.sign_book(
        db,
        book_id,
        user_id=user.id,
        version_id=payload.version_id,
        confirmed_closing=payload.confirmed_closing,
        note=payload.note,
        package_revision=payload.package_revision,
    )
    return _build_book_response(
        db,
        row,
        user,
        version_id=payload.version_id,
    )


@router.get("/{book_id}/signing-closing", response_model=BookSigningClosingRead)
def read_signing_closing(
    book_id: int,
    version_id: Annotated[int, Query(gt=0)],
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("books.approve"))],
) -> BookSigningClosingRead:
    """The name and title the pending signer's copy will print, before they confirm."""
    closing = book_service.signing_closing(db, book_id, user_id=user.id, version_id=version_id)
    return BookSigningClosingRead(
        action=closing.action,
        written_name=closing.written_name,
        name=closing.name,
        title=closing.title,
        requires_confirmation=closing.requires_confirmation,
        closing_lines=closing.closing_lines,
        closing_digest=closing.closing_digest,
    )


@router.post("/{book_id}/forward-to-branch", response_model=BookRead)
def forward_to_branch(
    book_id: int,
    payload: BookForwardToBranchRequest,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("books.approve"))],
) -> BookRead:
    """The pending line manager approves their stage unsigned and hands the
    paper to a branch manager, who finishes the chain."""
    row = book_service.forward_to_branch(
        db,
        book_id,
        user_id=user.id,
        version_id=payload.version_id,
        branch_approver_user_id=payload.branch_approver_user_id,
        note=payload.note,
    )
    return _build_book_response(db, row, user, version_id=payload.version_id)


@router.post("/{book_id}/rebuild-vehicle-letter", response_model=BookRead)
def rebuild_vehicle_letter(
    book_id: int,
    payload: VehicleLetterRebuildRequest,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("vehicles.edit"))],
    _submitter: Annotated[User, Depends(require_capability("books.submit"))],
) -> BookRead:
    """The fleet author regenerates a returned (or unsubmitted) vehicle letter from
    current fleet data as a new revision, ready to submit again."""
    row = vehicle_letter_service.rebuild_vehicle_letter(
        db, book_id, version_id=payload.version_id, user=user
    )
    return _build_book_response(db, row, user)


@router.get("/{book_id}/branch-candidates", response_model=list[ApproverOptionRead])
def list_branch_candidates(
    book_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("books.approve"))],
) -> list[ApproverOptionRead]:
    """Branch managers the pending line manager may forward to: active approvers
    other than the author and the line manager."""
    return book_service.branch_candidates(db, book_id, user_id=user.id)


@router.post("/{book_id}/reject", response_model=BookRead)
def reject_step(
    book_id: int,
    payload: BookDecisionRequest,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("books.approve"))],
) -> BookRead:
    row = book_service.decide_step(
        db,
        book_id,
        user_id=user.id,
        version_id=payload.version_id,
        decision="rejected",
        note=payload.note,
    )
    return _build_book_response(
        db,
        row,
        user,
        version_id=payload.version_id,
    )


@router.post("/{book_id}/return", response_model=BookRead)
def return_step(
    book_id: int,
    payload: BookDecisionRequest,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("books.approve"))],
) -> BookRead:
    row = book_service.decide_step(
        db,
        book_id,
        user_id=user.id,
        version_id=payload.version_id,
        decision="returned",
        note=payload.note,
    )
    return _build_book_response(
        db,
        row,
        user,
        version_id=payload.version_id,
    )


@router.post("/{book_id}/note", response_model=BookRead)
def add_note(
    book_id: int,
    payload: BookDecisionRequest,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("books.approve"))],
) -> BookRead:
    row = book_service.add_note(
        db,
        book_id,
        user_id=user.id,
        version_id=payload.version_id,
        note=payload.note,
    )
    return _build_book_response(
        db,
        row,
        user,
        version_id=payload.version_id,
    )


@router.put("/{book_id}/state", response_model=BookRead)
def override_book_state(
    book_id: int,
    payload: BookStateOverrideRequest,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("books.override_state"))],
) -> BookRead:
    """Force this record's state, bypassing the approval chain (admin repair).

    Returns the full detail shape (not the bare row) because the flip moves the
    state pill, the chips, the timeline, and whether the signed PDF is served —
    the record screen re-renders off this response.
    """
    _require_full_book(db, user, book_id, write=True)
    book_service.override_state(
        db, book_id, target_state=payload.state, actor=user, reason=payload.reason
    )
    row = book_service.get_book_detail(db, book_id)
    return _build_book_response(db, row, user)


@router.post("/{book_id}/review", response_model=BookRead)
def review_book(
    book_id: int,
    payload: ReviewRequest,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(get_current_user)],
) -> BookRead:
    """Advisory reviewer verdict — authorized by assignment (any active account)."""
    row = book_service.record_review(
        db,
        book_id,
        user_id=user.id,
        version_id=payload.version_id,
        decision=payload.decision,
        note=payload.note,
    )
    return _build_book_response(
        db,
        row,
        user,
        version_id=payload.version_id,
    )


@router.post("/{book_id}/seen", status_code=status.HTTP_204_NO_CONTENT)
def mark_book_seen(
    book_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(get_current_user)],
) -> Response:
    """Mark the record seen by the caller. Idempotent; no-op if not a participant."""
    row = book_service.get_book_detail(db, book_id)
    book_service.resolve_book_read_access(db, user, row)
    book_service.mark_seen(db, book_id, user_id=user.id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/{book_id}/reviewers", response_model=BookRead)
def add_reviewers(
    book_id: int,
    payload: ReviewersAddRequest,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("books.edit"))],
) -> BookRead:
    """Append advisory reviewer steps to the current pending version."""
    _require_full_book(db, user, book_id, write=True)
    row = book_service.add_reviewers(db, book_id, user_ids=payload.user_ids)
    return _build_book_response(db, row, user)


@router.delete("/{book_id}/reviewers/{user_id}", response_model=BookRead)
def remove_reviewer(
    book_id: int,
    user_id: int,
    db: Annotated[Session, Depends(get_db)],
    actor: Annotated[User, Depends(require_capability("books.edit"))],
) -> BookRead:
    """Remove a pending reviewer step from the current version."""
    _require_full_book(db, actor, book_id, write=True)
    row = book_service.remove_reviewer(db, book_id, user_id=user_id)
    return _build_book_response(db, row, actor)


# ---------------------------------------------------------------------------
# Attachments
# ---------------------------------------------------------------------------


@router.post("/scan-back", response_model=ScanBackResult)
def scan_back_book(
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("books.edit"))],
    file: Annotated[UploadFile, File()],
) -> ScanBackResult:
    """Route a General Book signed scan by its Reference barcode."""
    data = file.file.read()
    classification = scan_triage_service.classify(data, db=db, employees=[], user=user)
    codes = [code for code in classification.read.codes if code.source == "code39"]
    if not codes:
        raise ValidationFailedError(
            "BOOK_BARCODE_UNREADABLE",
            "تعذر قراءة الباركود المرجعي للكتاب العام",
        )
    decoded = codes[0]
    if isinstance(classification, scan_triage_service.ReturnedFormClassification):
        match = classification.match
        _require_full_book(db, user, match.book.book_id, write=True)
        if match.book.approval_state != "awaiting_scan":
            raise ValidationFailedError(
                "BOOK_NOT_AWAITING_SCAN",
                "هذا السجل غير جاهز لاستلام النسخة الموقعة",
            )
        if match.confidence == 1.0:
            with record_lock("book", match.book.book_id):
                row = book_service.add_attachment(
                    db,
                    match.book.book_id,
                    file.filename or "scan",
                    data,
                    user=user,
                    as_signed=True,
                )
            return ScanBackResult(
                book_id=row.id,
                ref_number=row.ref_number,
                outcome="filed",
            )
    scan_inbox_service.park_scan_back(
        db,
        filename=file.filename or "scan",
        data=data,
        user=user,
        classification=classification,
        ref_number=decoded.ref,
    )
    return ScanBackResult(
        book_id=(
            classification.match.book.book_id
            if isinstance(
                classification,
                scan_triage_service.ReturnedFormClassification,
            )
            else None
        ),
        ref_number=decoded.ref,
        outcome="parked",
    )


@router.post("/{book_id}/attachments", response_model=BookRead)
def add_book_attachment(
    book_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("books.edit"))],
    upload: Annotated[UploadFile, File(alias="file")],
    as_signed: Annotated[bool, Form()] = False,
) -> BookRead:
    """File an attachment. ``awaiting_scan`` books flip silently (the scan is the
    signature). For a ``none``/``pending`` book, ``as_signed=true`` records the
    upload as the signed copy and approves the record; otherwise it is filed as a
    plain attachment. Authority is ``books.edit`` for every path."""
    data = upload.file.read()
    with record_lock("book", book_id):
        _require_full_book(db, user, book_id, write=True)
        row = book_service.add_attachment(
            db, book_id, upload.filename or "scan", data, user=user, as_signed=as_signed
        )
        return _build_book_response(db, row, user)


@router.get("/{book_id}/attachments/{index}")
def get_book_attachment(
    book_id: int,
    index: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(get_current_user)],
    encoding: Annotated[str | None, Query(pattern="^base64$")] = None,
) -> Response:
    """Serve one stored attachment.

    ``encoding=base64`` returns the bytes base64-encoded as ``text/plain`` so
    the in-app pdf.js viewer can fetch them without Internet Download Manager
    or the browser PDF handler intercepting the response — same trick as
    ``GET /documents/{id}/download`` (see that route's docstring).
    """
    book = _require_full_book(db, user, book_id)
    paths = book.attachment_paths or []
    if index < 0 or index >= len(paths):
        raise HTTPException(status_code=404, detail="attachment not found")
    abs_path = book_service.resolve_attachment_path(paths[index])
    if abs_path is None:
        raise HTTPException(status_code=404, detail="attachment file missing")
    name = paths[index].rsplit("/", 1)[-1]
    if (b64 := maybe_base64(abs_path.read_bytes(), encoding)) is not None:
        return b64
    return FileResponse(abs_path, filename=name, media_type="application/octet-stream")


@router.delete("/{book_id}/attachments/{index}", response_model=BookRead)
def delete_book_attachment(
    book_id: int,
    index: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("books.edit"))],
) -> BookRead:
    """Delete one plain attachment by its ``attachment_paths`` index (undo a
    wrongly-uploaded scan). Does not touch a signed copy — see
    ``DELETE /{book_id}/signed-copy``."""
    with record_lock("book", book_id):
        book = _require_full_book(db, user, book_id, write=True)
        paths = book.attachment_paths or []
        if index < 0 or index >= len(paths):
            raise HTTPException(status_code=404, detail="attachment not found")
        row = book_service.detach_attachment(db, book_id, paths[index])
        return _build_book_response(db, row, user)


@router.put("/{book_id}/attachments/{index}", response_model=BookRead)
def replace_book_attachment(
    book_id: int,
    index: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("books.edit"))],
    upload: Annotated[UploadFile, File(alias="file")],
) -> BookRead:
    """Replace one plain attachment's bytes, keeping its index (fix a wrong upload)."""
    data = upload.file.read()
    with record_lock("book", book_id):
        _require_full_book(db, user, book_id, write=True)
        row = book_service.replace_attachment(db, book_id, index, upload.filename or "scan", data)
        return _build_book_response(db, row, user)


@router.put("/{book_id}/signed-copy", response_model=BookRead)
def replace_signed_copy(
    book_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("books.edit"))],
    upload: Annotated[UploadFile, File(alias="file")],
) -> BookRead:
    """Replace the signed copy's bytes, keeping the record approved."""
    data = upload.file.read()
    with record_lock("book", book_id):
        _require_full_book(db, user, book_id, write=True)
        row = book_service.replace_signed_copy(
            db, book_id, upload.filename or "signed", data, user=user
        )
        return _build_book_response(db, row, user)


@router.post("/{book_id}/attachments/{index}/pages", response_model=BookRead)
def append_book_attachment_pages(
    book_id: int,
    index: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("books.edit"))],
    upload: Annotated[UploadFile, File(alias="file")],
) -> BookRead:
    """Append the uploaded PDF/image pages to one attachment, keeping its index."""
    data = upload.file.read()
    with record_lock("book", book_id):
        _require_full_book(db, user, book_id, write=True)
        row = book_service.append_attachment_pages(
            db, book_id, index, upload.filename or "page", data
        )
        return _build_book_response(db, row, user)


@router.delete("/{book_id}/attachments/{index}/pages/{page}", response_model=BookRead)
def delete_book_attachment_page(
    book_id: int,
    index: int,
    page: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("books.edit"))],
) -> BookRead:
    """Remove one zero-based page from an attachment (never its only page)."""
    with record_lock("book", book_id):
        _require_full_book(db, user, book_id, write=True)
        row = book_service.delete_attachment_page(db, book_id, index, page)
        return _build_book_response(db, row, user)


@router.post("/{book_id}/signed-copy/pages", response_model=BookRead)
def append_signed_copy_pages(
    book_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("books.edit"))],
    upload: Annotated[UploadFile, File(alias="file")],
) -> BookRead:
    """Append pages to the signed scan, keeping the record approved."""
    data = upload.file.read()
    with record_lock("book", book_id):
        _require_full_book(db, user, book_id, write=True)
        row = book_service.append_signed_copy_pages(
            db, book_id, upload.filename or "page", data, user=user
        )
        return _build_book_response(db, row, user)


@router.delete("/{book_id}/signed-copy/pages/{page}", response_model=BookRead)
def delete_signed_copy_page(
    book_id: int,
    page: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("books.edit"))],
) -> BookRead:
    """Remove one zero-based page of the signed scan (never its only page)."""
    with record_lock("book", book_id):
        _require_full_book(db, user, book_id, write=True)
        row = book_service.delete_signed_copy_page(db, book_id, page, user=user)
        return _build_book_response(db, row, user)


@router.delete("/{book_id}/signed-copy", response_model=BookRead)
def unfile_signed_copy(
    book_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("books.edit"))],
) -> BookRead:
    """Undo a filed signed copy and revert the record's approval state."""
    with record_lock("book", book_id):
        _require_full_book(db, user, book_id, write=True)
        row = book_service.unfile_signed_copy(db, book_id, user=user)
        return _build_book_response(db, row, user)


@router.get("/{book_id}/imported-document")
def get_imported_document(
    book_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(get_current_user)],
    format: Annotated[Literal["pdf", "original"], Query()] = "pdf",
    encoding: Annotated[str | None, Query(pattern="^base64$")] = None,
) -> Response:
    """Serve the local vault file backing a v3-imported record.

    Imported books carry a stale absolute ``doc_path`` (the old pre-migration
    location) and have no generated Document/BookVersion, so the normal
    ``GET /documents/{id}/download`` route can't reach their file. This resolves
    ``doc_path`` to the copy already sitting in the employee's vault and serves
    it in place: ``format=pdf`` for inline viewing (with the ``encoding=base64``
    IDM-bypass used by the pdf.js viewer), ``format=original`` to download the
    stored file (e.g. the .docx when no PDF rendition exists).
    """
    book = _require_full_book(db, user, book_id)
    if is_scoped_role(user) and format != "pdf":
        raise AppError("FORBIDDEN", "This role can only view the PDF copy.", http_status=403)
    abs_path = book_service.resolve_imported_file(book, prefer=format)
    if abs_path is None:
        raise HTTPException(status_code=404, detail="imported document not available")
    if format == "pdf":
        if (b64 := maybe_base64(abs_path.read_bytes(), encoding)) is not None:
            return b64
        return FileResponse(abs_path, filename=abs_path.name, media_type="application/pdf")
    return FileResponse(abs_path, filename=abs_path.name, media_type="application/octet-stream")


@router.get("/{book_id}/versions/{version_id}/signed-document")
def get_signed_document(
    book_id: int,
    version_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(get_current_user)],
    encoding: Annotated[str | None, Query(pattern="^base64$")] = None,
) -> Response:
    """Serve a version's own signed artifact directly, for signed revisions
    that carry no generated ``Document`` row to route through (e.g. a scan
    filed straight onto the version, or after a signed-copy replacement).
    Exact-version read access; 404 when no signed rendition exists."""
    row = book_service.get_book_detail(db, book_id)
    book_service.resolve_book_read_access(db, user, row, version_id=version_id)
    version = next(v for v in row.versions if v.id == version_id)
    if not version.signed_pdf_path or not version.signed_pdf_path.lower().endswith(".pdf"):
        # `signed_pdf_path` (despite its name) can hold a retained DOCX path
        # when PDF conversion failed at sign time — never serve those bytes
        # mislabeled as application/pdf; this route only ever promises a PDF.
        raise HTTPException(status_code=404, detail="no signed rendition available")
    abs_path = book_service.resolve_attachment_path(version.signed_pdf_path)
    if abs_path is None:
        raise HTTPException(status_code=404, detail="signed rendition missing on disk")
    filename = f"{row.ref_number.replace('/', '-')}-v{version.version_no}-signed.pdf"
    if (b64 := maybe_base64(abs_path.read_bytes(), encoding)) is not None:
        return b64
    return FileResponse(
        abs_path,
        filename=filename,
        media_type="application/pdf",
        content_disposition_type="inline",
    )


@router.get("/{book_id}/revision-access", response_model=list[BookRevisionAccessRead])
def list_revision_access(
    book_id: int,
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("users.manage"))],
) -> list[BookRevisionAccessRead]:
    """Every retained revision grant on this record, for the revocation panel."""
    book_service.get_book(db, book_id)
    grants = book_service.list_revision_access(db, book_id)
    names = book_service.resolve_names_by_ids(db, {grant.user_id for grant in grants})
    names_ar = book_service.resolve_names_ar_by_ids(db, {grant.user_id for grant in grants})
    version_nos = {grant.version_id: grant.version.version_no for grant in grants}
    return [
        BookRevisionAccessRead(
            id=grant.id,
            version_id=grant.version_id,
            version_no=version_nos[grant.version_id],
            user_id=grant.user_id,
            user_name=names.get(grant.user_id),
            user_name_ar=names_ar.get(grant.user_id),
            kind=grant.kind,
            state=grant.state,
            note=grant.note,
            assigned_at=grant.assigned_at,
            decided_at=grant.decided_at,
            revoked_at=grant.revoked_at,
            revoked_by_user_id=grant.revoked_by_user_id,
            revocation_reason=grant.revocation_reason,
        )
        for grant in grants
    ]


@router.post(
    "/{book_id}/revision-access/{access_id}/revoke",
    response_model=list[BookRevisionAccessRead],
)
def revoke_revision_access(
    book_id: int,
    access_id: int,
    payload: RevokeRevisionAccessRequest,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("users.manage"))],
) -> list[BookRevisionAccessRead]:
    """Revoke a user's retained revision access, with a required reason."""
    book_service.get_book(db, book_id)
    grants = book_service.revoke_revision_access(
        db,
        book_id=book_id,
        access_id=access_id,
        reason=payload.reason,
        actor=user,
    )
    names = book_service.resolve_names_by_ids(db, {grant.user_id for grant in grants})
    names_ar = book_service.resolve_names_ar_by_ids(db, {grant.user_id for grant in grants})
    return [
        BookRevisionAccessRead(
            id=grant.id,
            version_id=grant.version_id,
            version_no=grant.version.version_no,
            user_id=grant.user_id,
            user_name=names.get(grant.user_id),
            user_name_ar=names_ar.get(grant.user_id),
            kind=grant.kind,
            state=grant.state,
            note=grant.note,
            assigned_at=grant.assigned_at,
            decided_at=grant.decided_at,
            revoked_at=grant.revoked_at,
            revoked_by_user_id=grant.revoked_by_user_id,
            revocation_reason=grant.revocation_reason,
        )
        for grant in grants
    ]


__all__ = ["categories_router", "router"]
