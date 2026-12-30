"""Authorize persisted originals before loading bytes and again before returning a rendition."""

from collections.abc import Callable
from dataclasses import dataclass
from os import fstat, stat_result
from pathlib import Path

from sqlalchemy.orm import Session

from app.api.errors import AppError, NotFoundError
from app.core.scoped_roles import is_scoped_role
from app.db.models import User
from app.services import book_post_read, book_post_service, ledger_service, perm_service
from app.services.ld_files import MAX_INPUT, preview_error
from app.services.mail_scope import resolve_mail_scope


@dataclass(frozen=True, slots=True)
class Source:
    name: str
    size: int
    # Post and Direct file rows are immutable, with never-reused ids. Email
    # indexes can change on sync, so check the exact filesystem version too.
    version: tuple[object, ...]
    read: Callable[[], bytes]


def require_source_user(db: Session, user: User, capability: str) -> None:
    if (
        user.status != "active"
        or is_scoped_role(user)
        or not perm_service.has_capability(db, user, capability)
    ):
        raise AppError("FORBIDDEN", "Attachment unavailable.", http_status=403)


def internal(db: Session, user: User, post_id: int, file_id: int, via: int | None) -> Source:
    require_source_user(db, user, "books.ledger")
    post = book_post_read.context(db, user, post_id, via)
    file = book_post_service.attachment(db, post, file_id, user=user)
    return Source(file.name, file.size, (file.id,), lambda: file.data)


def direct(db: Session, user: User, thread_id: int, file_id: int) -> Source:
    from app.services import ld_chat

    require_source_user(db, user, "books.ledger")
    file, _ = ld_chat.get_file(db, user, thread_id, file_id)
    return Source(
        file.name,
        file.size,
        (file.id,),
        lambda: ld_chat.get_file(db, user, thread_id, file_id, with_data=True)[0].data,
    )


def _version(stat: stat_result) -> tuple[int, ...]:
    return (stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns)


def _read_email(path: Path, version: tuple[int, ...]) -> bytes:
    try:
        with path.open("rb") as stream:
            if _version(fstat(stream.fileno())) != version:
                raise preview_error("PREVIEW_CHANGED")
            data = stream.read(MAX_INPUT + 1)
            if _version(fstat(stream.fileno())) != version:
                raise preview_error("PREVIEW_CHANGED")
    except OSError:
        raise NotFoundError("LEDGER_ATTACHMENT_NOT_FOUND", "Attachment not found.") from None
    return data


def email(db: Session, user: User, entry_id: int, index: int, scope: str) -> Source:
    require_source_user(db, user, "ledger.view")
    row = ledger_service.get_entry(db, entry_id, owner_user_id=resolve_mail_scope(user, scope))
    paths = row.attachment_paths
    if not 0 <= index < len(paths):
        raise NotFoundError("LEDGER_ATTACHMENT_NOT_FOUND", "Attachment not found.")
    relative = paths[index]
    try:
        path = ledger_service.resolve_attachment_path(relative)
        stat = path.stat() if path is not None else None
    except OSError:
        raise NotFoundError("LEDGER_ATTACHMENT_NOT_FOUND", "Attachment not found.") from None
    if path is None or stat is None:
        raise NotFoundError("LEDGER_ATTACHMENT_NOT_FOUND", "Attachment not found.")
    version = _version(stat)
    return Source(
        relative.rsplit("/", 1)[-1],
        stat.st_size,
        (relative, *version),
        lambda: _read_email(path, version),
    )
