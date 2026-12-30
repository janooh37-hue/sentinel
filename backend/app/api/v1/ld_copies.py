"""Working copies of version-pinned General Books inside routed correspondence."""

from typing import Annotated

from fastapi import APIRouter, Depends, Query, Response, UploadFile

from app.api.deps import require_capability, require_paper_author
from app.schemas.ld_copies import (
    LedgerCopyFork,
    LedgerCopyPublish,
    LedgerCopyPublished,
    LedgerWorkingCopiesRead,
)
from app.services import ld_copies
from app.services.ld_copies_docx import DOCX_MEDIA

from .book_post import DB, Actor, WriteDB

router = APIRouter(
    prefix="/book-post/copies",
    tags=["Books Ledger"],
    dependencies=[Depends(require_capability("books.ledger"))],
)


@router.get("/{post_id}")
def list_working_copies(post_id: int, db: DB, user: Actor) -> LedgerWorkingCopiesRead:
    return ld_copies.list_copies(db, user, post_id)


@router.post("/{post_id}", status_code=201)
def fork_working_copy(
    post_id: int, payload: LedgerCopyFork, db: WriteDB, user: Actor
) -> LedgerWorkingCopiesRead:
    return ld_copies.fork(db, user, post_id, payload)


@router.post("/{post_id}/{copy_id}/versions", status_code=201)
def upload_working_copy(
    post_id: int,
    copy_id: int,
    file: UploadFile,
    db: WriteDB,
    user: Actor,
    post_revision: Annotated[int, Query(gt=0)],
    revision: Annotated[int, Query(gt=0)],
) -> LedgerWorkingCopiesRead:
    return ld_copies.save(
        db,
        user,
        post_id,
        copy_id,
        post_revision=post_revision,
        revision=revision,
        filename=file.filename or "",
        stream=file.file,
    )


@router.head("/{post_id}/{copy_id}/versions/{number}", status_code=204)
def check_working_copy(post_id: int, copy_id: int, number: int, db: DB, user: Actor) -> Response:
    ld_copies.check_version(db, user, post_id, copy_id, number)
    return Response(status_code=204, headers={"Cache-Control": "no-store"})


@router.get("/{post_id}/{copy_id}/versions/{number}")
def download_working_copy(post_id: int, copy_id: int, number: int, db: DB, user: Actor) -> Response:
    return Response(
        ld_copies.download(db, user, post_id, copy_id, number),
        media_type=DOCX_MEDIA,
        headers={
            "Content-Disposition": f'attachment; filename="working-copy-{copy_id}-v{number}.docx"',
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
        },
    )


@router.post(
    "/{post_id}/{copy_id}/publish",
    status_code=201,
    dependencies=[
        # The service allows it only on a paper the person may revise.
        Depends(require_paper_author),
        Depends(require_capability("books.submit")),
    ],
)
def publish_working_copy(
    post_id: int, copy_id: int, payload: LedgerCopyPublish, db: DB, user: Actor
) -> LedgerCopyPublished:
    return ld_copies.publish(db, user, post_id, copy_id, payload)
