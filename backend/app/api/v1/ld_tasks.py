"""Department work and private bulk operations in Books Ledger."""

from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session

from app.api.deps import require_capability
from app.api.errors import NotFoundError
from app.api.v1.book_post import DB, Actor, WriteDB
from app.db.models import BookPost, User
from app.schemas.ld_tasks import (
    LedgerBulkOptions,
    LedgerBulkRequest,
    LedgerBulkResult,
    LedgerBulkSelection,
    LedgerPersonalArchive,
    LedgerWorkAction,
    LedgerWorkRead,
)
from app.services import ld_tasks, ld_tasks_bulk

router = APIRouter(
    prefix="/book-post/tasks",
    tags=["Books Ledger"],
    dependencies=[Depends(require_capability("books.ledger"))],
)


def _post(db: Session, user: User, post_id: int) -> BookPost:
    post = ld_tasks.authorized_post(db, user, post_id)
    if post is None:
        raise NotFoundError("POST_NOT_FOUND", "Correspondence not found.")
    return post


@router.post("/bulk/options")
def bulk_options(db: DB, user: Actor, payload: LedgerBulkSelection) -> LedgerBulkOptions:
    return ld_tasks_bulk.bulk_options(db, user, payload)


@router.post("/bulk")
def bulk(db: WriteDB, user: Actor, payload: LedgerBulkRequest) -> LedgerBulkResult:
    return ld_tasks_bulk.bulk(db, user, payload)


@router.get("/{post_id}")
def work(post_id: int, db: DB, user: Actor) -> LedgerWorkRead:
    return ld_tasks.work_read(db, user, _post(db, user, post_id))


@router.post("/{post_id}/action")
def transition(post_id: int, db: WriteDB, user: Actor, payload: LedgerWorkAction) -> LedgerWorkRead:
    post = _post(db, user, post_id)
    ld_tasks.act(db, user, post, payload)
    return ld_tasks.work_read(db, user, post)


@router.post("/{post_id}/archive")
def personal_archive(
    post_id: int, db: WriteDB, user: Actor, payload: LedgerPersonalArchive
) -> LedgerWorkRead:
    post = _post(db, user, post_id)
    ld_tasks.archive_personally(db, user, post, payload.value)
    return ld_tasks.work_read(db, user, post)
