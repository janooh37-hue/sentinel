"""Internal Books Ledger mail. No Outlook delivery or official book creation."""

from collections.abc import Iterator
from datetime import date
from typing import Annotated
from urllib.parse import quote

from fastapi import APIRouter, Depends, Query, Response, UploadFile
from sqlalchemy.orm import Session

from app.api.deps import get_current_user, require_capability
from app.api.errors import AppError, NotFoundError
from app.core.scoped_roles import is_scoped_role
from app.db.models import User
from app.db.repos._locking import begin_immediate_if_idle
from app.db.session import get_db
from app.schemas.book import RecipientCandidateRead
from app.schemas.book_post import (
    PostDetail,
    PostDone,
    PostDraft,
    PostFile,
    PostList,
    PostNotices,
    PostRecall,
    PostSeen,
    PostSend,
    PostSource,
    PostWarning,
)
from app.services import book_post_access as access
from app.services import book_post_activity as activity
from app.services import book_post_legacy as legacy
from app.services import book_post_read as read
from app.services import book_post_service as service
from app.services import book_send_service, book_service, ld_flow
from app.services.ld_tasks_visibility import projection_stints

router = APIRouter(
    prefix="/book-post",
    tags=["Books Ledger"],
    dependencies=[Depends(require_capability("books.ledger"))],
)
DB = Annotated[Session, Depends(get_db)]


def _actor(user: Annotated[User, Depends(get_current_user)]) -> User:
    if is_scoped_role(user):
        raise AppError("FORBIDDEN", "Books Ledger is unavailable.", http_status=403)
    return user


Actor = Annotated[User, Depends(_actor)]


def _write(db: DB) -> Iterator[Session]:
    # Serialize send vs recall and simultaneous saves/uploads from other devices.
    if begin_immediate_if_idle(db):
        db.expire_all()
    try:
        yield db
        db.commit()
    except ld_flow.RestrictedDenied as exc:
        # Preserve the audit of the denied attempt, not any workflow mutation.
        db.rollback()
        db.add_all(exc.rows)
        db.commit()
        raise
    except Exception:
        db.rollback()
        raise


WriteDB = Annotated[Session, Depends(_write)]


@router.get("")
def mailbox(
    db: DB,
    user: Actor,
    scope: read.Scope = "inbox",
    q: Annotated[str, Query(max_length=256)] = "",
    start: date | None = None,
    end: date | None = None,
    offset: Annotated[int, Query(ge=0)] = 0,
    limit: Annotated[int, Query(ge=1, le=100)] = 40,
    workspace: read.Workspace | None = None,
    department: Annotated[str | None, Query(max_length=128)] = None,
    folder_id: Annotated[int | None, Query(gt=0)] = None,
) -> PostList:
    with projection_stints(db, user):
        return read.mailbox(
            db,
            user,
            scope,
            q.strip(),
            start,
            end,
            offset,
            limit,
            workspace=workspace,
            department=department,
            folder_id=folder_id,
        )


@router.get("/people")
def people(db: DB, user: Actor) -> list[RecipientCandidateRead]:
    from app.services import ld_org

    return [
        RecipientCandidateRead(
            id=e.user.id,
            name=e.name,
            name_ar=e.name_ar,
            g_number=e.g_number,
            role=e.user.role,
            has_secret_clearance=e.cleared,
        )
        for e in book_send_service.user_directory(db, exclude_user_id=user.id)
        if ld_org.eligible(db, e.user)
    ]


@router.get("/notices")
def notices(
    db: DB, user: Actor, after_id: Annotated[int | None, Query(ge=1, le=2**63 - 1)] = None
) -> PostNotices:
    with projection_stints(db, user):
        return activity.notices(db, user, after_id=after_id)


@router.post("/notices/seen", status_code=204)
def mark_notices(db: WriteDB, user: Actor, payload: PostSeen) -> None:
    activity.seen(db, user, payload.ids)


@router.get("/source/{book_id}")
def source(book_id: int, db: DB, user: Actor) -> PostSource:
    with projection_stints(db, user):
        return PostSource(post_id=read.source_post(db, user, book_id))


@router.post("/source/{book_id}/open", status_code=204)
def open_book(book_id: int, db: WriteDB, user: Actor) -> None:
    from app.services import ld_tasks

    book_service.require_full_book_access(db, user, book_service.get_book(db, book_id))
    legacy.open_source(db, user, book_id)
    ld_tasks.opened_record(db, user, book_id)


@router.post("/drafts", status_code=201)
def new_draft(db: WriteDB, user: Actor, payload: PostDraft) -> PostDetail:
    return read.detail(db, user, service.save(db, user, payload))


@router.put("/drafts/{post_id}")
def save_draft(post_id: int, db: WriteDB, user: Actor, payload: PostDraft) -> PostDetail:
    return read.detail(db, user, service.save(db, user, payload, post_id))


@router.delete("/drafts/{post_id}", status_code=204)
def discard(post_id: int, revision: int, db: WriteDB, user: Actor) -> None:
    post = service.draft(db, user, post_id, revision)
    if post.ref is not None:
        # Correction is still a submitted conversation; discard recalls it,
        # never deleting its immutable submission and review history.
        ld_flow.recall(db, user, post, [])
    else:
        db.delete(post)


@router.post("/drafts/{post_id}/files", status_code=201)
def upload(post_id: int, revision: int, db: WriteDB, user: Actor, file: UploadFile) -> PostFile:
    return PostFile.model_validate(
        service.upload(
            db,
            service.draft(db, user, post_id, revision),
            file.filename or "",
            file.file,
            actor=user,
        )
    )


@router.delete("/drafts/{post_id}/files/{file_id}", status_code=204)
def remove_file(post_id: int, file_id: int, revision: int, db: WriteDB, user: Actor) -> None:
    post = service.draft(db, user, post_id, revision)
    service.remove_file(db, post, file_id, actor=user)


@router.get("/drafts/{post_id}/check")
def check_links(post_id: int, db: DB, user: Actor) -> list[PostWarning]:
    post = service.draft(db, user, post_id)
    return ld_flow.check(db, user, post)


@router.post("/drafts/{post_id}/send")
def send(post_id: int, db: WriteDB, user: Actor, payload: PostSend) -> PostDetail:
    post = service.draft(db, user, post_id, payload.revision)
    service.send(db, user, post, payload)
    return read.detail(db, user, post)


@router.get("/{post_id}")
def detail(post_id: int, db: DB, user: Actor) -> PostDetail:
    with projection_stints(db, user):
        return read.detail(db, user, read.get(db, user, post_id))


@router.post("/{post_id}/open")
def open_post(post_id: int, db: WriteDB, user: Actor) -> PostDetail:
    from app.services import ld_tasks

    with projection_stints(db, user):
        post = read.get(db, user, post_id)
        ld_flow.opened(db, user, post)
        activity.opened(db, user, post)
        ld_tasks.opened_post(db, user, post)
        db.flush()
        return read.detail(db, user, post)


@router.post("/{post_id}/done", status_code=204)
def done(post_id: int, db: WriteDB, user: Actor, payload: PostDone) -> None:
    activity.done(db, user, read.get(db, user, post_id), payload.value)


@router.post("/{post_id}/recall", status_code=204)
def recall(post_id: int, db: WriteDB, user: Actor, payload: PostRecall) -> None:
    ld_flow.recall(db, user, read.get(db, user, post_id), payload.user_ids)


@router.get("/{post_id}/files/{file_id}")
def download(post_id: int, file_id: int, db: DB, user: Actor, via: int | None = None) -> Response:
    file = service.attachment(db, read.context(db, user, post_id, via), file_id, user=user)
    return Response(
        file.data,
        media_type="application/octet-stream",
        headers={
            "Content-Disposition": f"attachment; filename*=UTF-8''{quote(file.name, safe='')}",
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
        },
    )


@router.post("/{post_id}/records/{book_id}/open", status_code=204)
def open_record(
    post_id: int, book_id: int, db: WriteDB, user: Actor, via: int | None = None
) -> None:
    post = read.context(db, user, post_id, via)
    if not any(
        link.book_id == book_id and link.access == "full" for link in access.links(db, user, post)
    ):
        raise NotFoundError("POST_LINK_NOT_FOUND", "Linked book not available.")
    activity.opened(
        db,
        user,
        read.get(db, user, via) if via and via != post_id else post,
        book_id=book_id,
        document_only=True,
    )


@router.post("/{post_id}/paper/{book_id}/{version_id}/open")
def open_paper(
    post_id: int, book_id: int, version_id: int, db: WriteDB, user: Actor, via: int | None = None
) -> int:
    post = read.context(db, user, post_id, via)
    pages = access.page_count(access.paper(db, user, post, book_id, version_id))
    activity.opened(db, user, post, book_id=book_id, document_only=True)
    return pages


@router.get("/{post_id}/paper/{book_id}/{version_id}/{page}")
def paper_page(
    post_id: int,
    book_id: int,
    version_id: int,
    page: int,
    db: DB,
    user: Actor,
    via: int | None = None,
) -> Response:
    path = access.paper(db, user, read.context(db, user, post_id, via), book_id, version_id)
    return Response(
        access.render_page(path, page),
        media_type="image/png",
        headers={"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"},
    )
