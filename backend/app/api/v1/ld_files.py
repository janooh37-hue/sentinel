"""On-demand private attachments. No linked Record or Word COM path reaches this router."""

from collections.abc import Callable
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Form, Path, Query, Response, UploadFile
from pydantic import SecretStr
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api._responses import maybe_base64
from app.api.deps import get_current_user, require_capability
from app.api.errors import AppError, NotFoundError
from app.core.scoped_roles import is_scoped_role
from app.db.ld_files import LedgerFileEvent
from app.db.models import User
from app.schemas.ld_files import ArchiveListing, LedgerFileEventCreate, LedgerFileEventRead
from app.services import book_post_read, ld_chat_oversight, ld_files, ld_files_source, perm_service
from app.services.book_post_common import person

from .book_post import DB, Actor, WriteDB

router = APIRouter(prefix="/book-post/files", tags=["Books Ledger"])
BOOKS = [Depends(require_capability("books.ledger"))]
EMAIL = [Depends(require_capability("ledger.view"))]
Via = Annotated[int | None, Query(gt=0)]
FileId = Annotated[int, Path(gt=0)]
EmailIndex = Annotated[int, Path(ge=0)]
Mode = Annotated[ld_files.PreviewMode, Form()]
MemberMode = Annotated[ld_files.PreviewMode | None, Form()]
Password = Annotated[SecretStr | None, Form(max_length=256)]
Member = Annotated[str | None, Form(max_length=80)]
Encoding = Annotated[Literal["base64"] | None, Query()]
MailScope = Annotated[Literal["mine", "all"], Query()]
Headers = {"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"}
PREVIEW_RESPONSES: dict[int | str, dict[str, object]] = {
    200: {
        "model": ArchiveListing,
        "content": {
            "application/pdf": {"schema": {"type": "string", "format": "binary"}},
            "image/png": {"schema": {"type": "string", "format": "binary"}},
            "text/plain": {"schema": {"type": "string"}},
            "application/octet-stream": {"schema": {"type": "string", "format": "binary"}},
        },
    }
}


def _options(
    mode: Mode = "preview",
    password: Password = None,
    member: Member = None,
    member_mode: MemberMode = None,
    member_password: Password = None,
) -> ld_files.PreviewOptions:
    return ld_files.PreviewOptions(mode, password, member, member_mode, member_password)


Options = Annotated[ld_files.PreviewOptions, Depends(_options)]


def _preview_response(result: ld_files.Rendition, encoding: Encoding) -> Response:
    headers = {**Headers, "X-Preview-Kind": result.kind}
    if result.kind == "pdf" and (encoded := maybe_base64(result.body, encoding)) is not None:
        encoded.headers.update(headers)
        return encoded
    return Response(result.body, media_type=ld_files.MEDIA_TYPES[result.kind], headers=headers)


def _stored(
    db: Session,
    user: User,
    resolve: Callable[[Session, User], ld_files_source.Source],
    options: ld_files.PreviewOptions,
    encoding: Encoding,
) -> Response:
    source = resolve(db, user)
    user_id = user.id

    def read() -> bytes:
        data = source.read()
        # Release the read transaction during conversion. Reauthorization
        # needs a fresh identity map, including its per-user capabilities.
        db.rollback()
        db.expunge_all()
        return data

    rendition = ld_files.render(source.name, source.size, read, options)
    current = db.get(User, user_id)
    if current is None:
        raise AppError("NOT_AUTHENTICATED", "Not signed in.", http_status=401)
    if resolve(db, current).version != source.version:
        raise ld_files.preview_error("PREVIEW_CHANGED")
    return _preview_response(rendition, encoding)


@router.post("/preview", responses=PREVIEW_RESPONSES)
def preview_local(
    db: DB,
    user: Annotated[User, Depends(get_current_user)],
    file: UploadFile,
    options: Options,
    encoding: Encoding = None,
) -> Response:
    # This endpoint takes only bytes already in the caller's possession. It
    # cannot look up or retrieve any server-side object.
    if is_scoped_role(user) or not any(
        perm_service.has_capability(db, user, cap)
        for cap in ("books.ledger", "ledger.view", "ledger.send")
    ):
        raise AppError("FORBIDDEN", "Attachment preview unavailable.", http_status=403)
    db.rollback()
    return _preview_response(
        ld_files.render(
            file.filename or "", file.size, lambda: file.file.read(ld_files.MAX_INPUT + 1), options
        ),
        encoding,
    )


@router.head("/email/{entry_id}/{index}/preview", status_code=204, dependencies=EMAIL)
def check_email(
    entry_id: FileId, index: EmailIndex, db: DB, user: Actor, scope: MailScope = "mine"
) -> Response:
    ld_files_source.email(db, user, entry_id, index, scope)
    return Response(status_code=204, headers=Headers)


@router.post("/email/{entry_id}/{index}/preview", dependencies=EMAIL, responses=PREVIEW_RESPONSES)
def preview_email(
    entry_id: FileId,
    index: EmailIndex,
    db: DB,
    user: Actor,
    options: Options,
    scope: MailScope = "mine",
    encoding: Encoding = None,
) -> Response:
    return _stored(
        db,
        user,
        lambda session, actor: ld_files_source.email(session, actor, entry_id, index, scope),
        options,
        encoding,
    )


OVERSIGHT = [*BOOKS, Depends(require_capability("books.routing_admin"))]


@router.head("/oversight/{thread_id}/{file_id}/preview", status_code=204, dependencies=OVERSIGHT)
def check_oversight(thread_id: FileId, file_id: FileId, db: DB, user: Actor) -> Response:
    ld_chat_oversight.file_source(db, user, thread_id, file_id)
    return Response(status_code=204, headers=Headers)


@router.post(
    "/oversight/{thread_id}/{file_id}/preview", dependencies=OVERSIGHT, responses=PREVIEW_RESPONSES
)
def preview_oversight(
    thread_id: FileId,
    file_id: FileId,
    db: DB,
    user: Actor,
    options: Options,
    encoding: Encoding = None,
) -> Response:
    user_id = user.id
    response = _stored(
        db,
        user,
        lambda session, actor: ld_chat_oversight.file_source(session, actor, thread_id, file_id),
        options,
        encoding,
    )
    current = db.get(User, user_id)
    if current is None:
        raise AppError("NOT_AUTHENTICATED", "Not signed in.", http_status=401)
    ld_chat_oversight.require_owner(db, current)
    ld_chat_oversight.log_file(db, current, thread_id, file_id, "preview")
    return response


@router.head("/direct/{thread_id}/{file_id}/preview", status_code=204, dependencies=BOOKS)
def check_direct(thread_id: FileId, file_id: FileId, db: DB, user: Actor) -> Response:
    ld_files_source.direct(db, user, thread_id, file_id)
    return Response(status_code=204, headers=Headers)


@router.post(
    "/direct/{thread_id}/{file_id}/preview", dependencies=BOOKS, responses=PREVIEW_RESPONSES
)
def preview_direct(
    thread_id: FileId,
    file_id: FileId,
    db: DB,
    user: Actor,
    options: Options,
    encoding: Encoding = None,
) -> Response:
    return _stored(
        db,
        user,
        lambda session, actor: ld_files_source.direct(session, actor, thread_id, file_id),
        options,
        encoding,
    )


@router.head("/{post_id}/{file_id}/preview", status_code=204, dependencies=BOOKS)
def check_internal(
    post_id: FileId, file_id: FileId, db: DB, user: Actor, via: Via = None
) -> Response:
    ld_files_source.internal(db, user, post_id, file_id, via)
    return Response(status_code=204, headers=Headers)


@router.post("/{post_id}/{file_id}/preview", dependencies=BOOKS, responses=PREVIEW_RESPONSES)
def preview_internal(
    post_id: FileId,
    file_id: FileId,
    db: DB,
    user: Actor,
    options: Options,
    via: Via = None,
    encoding: Encoding = None,
) -> Response:
    return _stored(
        db,
        user,
        lambda session, actor: ld_files_source.internal(session, actor, post_id, file_id, via),
        options,
        encoding,
    )


@router.post("/{post_id}/{file_id}/event", status_code=204, dependencies=BOOKS)
def file_event(
    post_id: FileId,
    file_id: FileId,
    db: WriteDB,
    user: Actor,
    payload: LedgerFileEventCreate,
    via: Via = None,
) -> Response:
    source = ld_files_source.internal(db, user, post_id, file_id, via)
    actor = person(db, user.id)
    db.add(
        LedgerFileEvent(
            post_id=post_id,
            file_id=file_id,
            file_name=source.name,
            user_id=user.id,
            name=actor.name,
            name_ar=actor.name_ar,
            action=payload.action,
        )
    )
    return Response(status_code=204, headers=Headers)


@router.get("/{post_id}/events", dependencies=BOOKS)
def file_events(
    post_id: FileId,
    db: DB,
    user: Actor,
    response: Response,
    offset: Annotated[int, Query(ge=0)] = 0,
    limit: Annotated[int, Query(ge=1, le=500)] = 100,
) -> list[LedgerFileEventRead]:
    if book_post_read.get(db, user, post_id).sender_id != user.id:
        raise NotFoundError("POST_NOT_FOUND", "Correspondence not found.")
    response.headers.update(Headers)
    return [
        LedgerFileEventRead.model_validate(event)
        for event in db.scalars(
            select(LedgerFileEvent)
            .where(LedgerFileEvent.post_id == post_id)
            .order_by(LedgerFileEvent.id.desc())
            .offset(offset)
            .limit(limit)
        )
    ]
