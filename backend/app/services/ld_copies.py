"""Separate Ledger edits from the official Record and its approval process."""

from collections import defaultdict
from dataclasses import dataclass
from hashlib import sha256
from pathlib import Path
from secrets import token_urlsafe
from shutil import copyfile
from tempfile import TemporaryDirectory
from typing import BinaryIO, NamedTuple

from sqlalchemy import Select, and_, exists, func, or_, select, true
from sqlalchemy.orm import Session

from app.api.errors import AppError, ConflictError, NotFoundError, ValidationFailedError
from app.config import get_settings
from app.core.clock import utcnow
from app.core.level_mark import apply_level_mark
from app.core.scoped_roles import is_scoped_role
from app.db.ld_copies import (
    CopyReviewAction,
    LedgerWorkingCopy,
    LedgerWorkingCopyReview,
    LedgerWorkingCopyVersion,
)
from app.db.models import Book, BookEditSession, BookPost, BookVersion, Document, PostBook, User
from app.db.repos._locking import begin_immediate_if_idle
from app.schemas.ld_copies import (
    CopyPublishBlocker,
    LedgerCopyFork,
    LedgerCopyPublish,
    LedgerCopyPublished,
    LedgerCopyReviewRead,
    LedgerCopySource,
    LedgerCopyVersionRead,
    LedgerWorkingCopiesRead,
    LedgerWorkingCopyRead,
)
from app.services import book_post_access, book_service, perm_service, word_book_service
from app.services.book_post_common import people
from app.services.ld_copies_docx import MAX_DOCX, unsigned_source, uploaded_docx

_GENERAL_BOOK = "General Book"
# Retain the whole review history; reject a new upload instead of evicting evidence.
_MAX_POST_BYTES = 4 * MAX_DOCX


@dataclass(frozen=True, slots=True)
class _Context:
    post: BookPost
    state: str
    reviewer: bool
    editor: bool


class _Target(NamedTuple):
    copy: LedgerWorkingCopy
    book: Book
    base_no: int
    linked: bool
    history: bool


def _missing() -> NotFoundError:
    return NotFoundError("LEDGER_COPY_NOT_FOUND", "Working copy not available.")


def _changed() -> ConflictError:
    return ConflictError("LEDGER_COPY_CHANGED", "This correspondence or working copy has changed.")


def _context(db: Session, user: User, post_id: int) -> _Context:
    from app.services import ld_flow

    post = db.get(BookPost, post_id)
    flow = ld_flow.get_flow(db, post_id)
    if (
        post is None
        or flow is None
        or user.status != "active"
        or is_scoped_role(user)
        or not ld_flow.can_view(db, user, post)
    ):
        raise _missing()
    reviewer = flow.state == "review" and ld_flow.can_review(db, user, post)
    editor = reviewer or (flow.state == "returned" and post.sender_id == user.id)
    return _Context(post=post, state=flow.state, reviewer=reviewer, editor=editor)


def _copy_targets(
    db: Session, user: User, ctx: _Context, copy_id: int | None = None
) -> list[_Target]:
    linked = exists().where(
        PostBook.post_id == LedgerWorkingCopy.post_id,
        PostBook.book_id == LedgerWorkingCopy.book_id,
        PostBook.version_id == LedgerWorkingCopy.base_version_id,
    )
    history = (
        true()
        if ctx.post.sender_id == user.id or ctx.reviewer
        else exists().where(
            LedgerWorkingCopyReview.copy_id == LedgerWorkingCopy.id,
            LedgerWorkingCopyReview.actor_id == user.id,
            LedgerWorkingCopyReview.action != "release",
        )
    )
    readable = (
        or_(history, and_(linked, LedgerWorkingCopy.released_revision > 1))
        if ctx.state == "released"
        else history
    )
    query = (
        select(LedgerWorkingCopy, Book, BookVersion.version_no, linked, history)
        .join(Book, Book.id == LedgerWorkingCopy.book_id)
        .join(
            BookVersion,
            and_(
                BookVersion.id == LedgerWorkingCopy.base_version_id,
                BookVersion.book_id == Book.id,
            ),
        )
        .where(
            LedgerWorkingCopy.post_id == ctx.post.id,
            Book.id.in_(book_post_access.visible_book_ids(db, user)),
            BookVersion.template_id == _GENERAL_BOOK,
            readable,
        )
        .order_by(LedgerWorkingCopy.id)
    )
    if copy_id is not None:
        query = query.where(LedgerWorkingCopy.id == copy_id)
    return [
        _Target(copy, book, no, bool(pin), bool(audit))
        for copy, book, no, pin, audit in db.execute(query)
    ]


def _target(db: Session, user: User, ctx: _Context, copy_id: int) -> _Target:
    targets = _copy_targets(db, user, ctx, copy_id)
    if not targets:
        raise _missing()
    return targets[0]


def _sources(db: Session, user: User, post: BookPost) -> Select[str, BookVersion, str | None]:
    return (
        select(Book.ref_number, BookVersion, Document.docx_path)
        .select_from(PostBook)
        .join(Book, Book.id == PostBook.book_id)
        .join(
            BookVersion, and_(BookVersion.id == PostBook.version_id, BookVersion.book_id == Book.id)
        )
        .join(Document, Document.id == BookVersion.document_id)
        .where(
            PostBook.post_id == post.id,
            Book.id.in_(book_post_access.visible_book_ids(db, user)),
            BookVersion.template_id == _GENERAL_BOOK,
            Document.template_id == _GENERAL_BOOK,
            Document.docx_path.is_not(None),
        )
    )


def _source_path(stored_path: str | None) -> Path | None:
    if not stored_path or Path(stored_path).suffix.lower() != ".docx":
        return None
    return book_service.resolve_attachment_path(stored_path)


def _source_read(book_id: int, version_id: int, version_no: int, ref: str) -> LedgerCopySource:
    return LedgerCopySource(book_id=book_id, version_id=version_id, version_no=version_no, ref=ref)


def _can_publish(db: Session, user: User, ctx: _Context, target: _Target) -> bool:
    copy = target.copy
    if not (
        ctx.state == "released"
        and target.linked
        and target.history
        and copy.revision > 1
        and copy.released_revision == copy.revision
        and copy.published_version_no is None
        and perm_service.has_capability(db, user, "books.submit")
    ):
        return False
    try:
        book_service.require_revise_access(db, user, target.book)
    except AppError:
        return False
    return True


def _current_record(db: Session, book_id: int) -> BookVersion | None:
    return db.scalar(
        select(BookVersion)
        .where(BookVersion.book_id == book_id)
        .order_by(BookVersion.version_no.desc())
        .limit(1)
    )


def _publish_blocker(
    db: Session, target: _Target, current: BookVersion | None
) -> CopyPublishBlocker | None:
    if current is None or current.id != target.copy.base_version_id:
        return "record_changed"
    if current.status == "pending" or target.book.approval_state == "pending":
        return "record_pending"
    if (
        db.scalar(
            select(BookEditSession.id).where(
                BookEditSession.book_id == target.book.id, BookEditSession.state == "active"
            )
        )
        is not None
    ):
        return "word_session"
    return None


def _published_id(db: Session, copy: LedgerWorkingCopy) -> int | None:
    if copy.published_version_no is None:
        return None
    return db.scalar(
        select(BookVersion.id).where(
            BookVersion.book_id == copy.book_id, BookVersion.version_no == copy.published_version_no
        )
    )


def list_copies(db: Session, user: User, post_id: int) -> LedgerWorkingCopiesRead:
    ctx = _context(db, user, post_id)
    targets = _copy_targets(db, user, ctx)
    sources = []
    if ctx.editor:
        already_forked = {(target.copy.book_id, target.copy.base_version_id) for target in targets}
        for ref, version, path in db.execute(_sources(db, user, ctx.post).order_by(PostBook.id)):
            if (version.book_id, version.id) not in already_forked and _source_path(path):
                sources.append(_source_read(version.book_id, version.id, version.version_no, ref))
    if not targets:
        return LedgerWorkingCopiesRead(post_revision=ctx.post.revision, sources=sources, copies=[])

    history_ids = [target.copy.id for target in targets if target.history]
    released_ids = [target.copy.id for target in targets if not target.history]
    versions: dict[int, list[LedgerWorkingCopyVersion]] = defaultdict(list)
    reviews: dict[int, list[LedgerWorkingCopyReview]] = defaultdict(list)
    actors: set[int] = set()
    for draft_version in db.scalars(
        select(LedgerWorkingCopyVersion)
        .join(LedgerWorkingCopy, LedgerWorkingCopy.id == LedgerWorkingCopyVersion.copy_id)
        .where(
            or_(
                LedgerWorkingCopyVersion.copy_id.in_(history_ids),
                and_(
                    LedgerWorkingCopyVersion.copy_id.in_(released_ids),
                    LedgerWorkingCopyVersion.number == LedgerWorkingCopy.released_revision,
                ),
            )
        )
        .order_by(LedgerWorkingCopyVersion.number.desc())
    ):
        versions[draft_version.copy_id].append(draft_version)
        actors.add(draft_version.editor_id)
    if history_ids:
        for review in db.scalars(
            select(LedgerWorkingCopyReview)
            .where(LedgerWorkingCopyReview.copy_id.in_(history_ids))
            .order_by(LedgerWorkingCopyReview.id)
        ):
            reviews[review.copy_id].append(review)
            actors.add(review.actor_id)
    names = people(db, actors)
    result = []
    for target in targets:
        copy = target.copy
        can_publish = _can_publish(db, user, ctx, target)
        blocked = (
            _publish_blocker(db, target, _current_record(db, copy.book_id)) if can_publish else None
        )
        result.append(
            LedgerWorkingCopyRead(
                id=copy.id,
                source=_source_read(
                    copy.book_id, copy.base_version_id, target.base_no, target.book.ref_number
                ),
                can_edit=ctx.editor and target.linked,
                can_publish=can_publish,
                publish_blocked=blocked,
                linked=target.linked,
                versions=[
                    LedgerCopyVersionRead(
                        number=v.number,
                        size=v.size,
                        editor=names[v.editor_id],
                        created_at=v.created_at,
                    )
                    for v in versions[copy.id]
                ],
                reviews=[
                    LedgerCopyReviewRead(
                        action=r.action,
                        actor=names[r.actor_id],
                        copy_revision=r.copy_revision,
                        post_revision=r.post_revision,
                        created_at=r.created_at,
                    )
                    for r in reviews[copy.id]
                ],
                published_version_no=copy.published_version_no,
                published_version_id=_published_id(db, copy),
            )
        )
    return LedgerWorkingCopiesRead(post_revision=ctx.post.revision, sources=sources, copies=result)


def _write_version(
    db: Session, ctx: _Context, user: User, copy: LedgerWorkingCopy, data: bytes
) -> None:
    from app.services import ld_flow

    digest = sha256(data).hexdigest()
    if (
        copy.revision
        and db.scalar(
            select(LedgerWorkingCopyVersion.sha256).where(
                LedgerWorkingCopyVersion.copy_id == copy.id,
                LedgerWorkingCopyVersion.number == copy.revision,
            )
        )
        == digest
    ):
        raise ConflictError(
            "LEDGER_COPY_UNCHANGED", "This document matches the current working copy."
        )
    used = (
        db.scalar(
            select(func.coalesce(func.sum(LedgerWorkingCopyVersion.size), 0))
            .join(LedgerWorkingCopy, LedgerWorkingCopy.id == LedgerWorkingCopyVersion.copy_id)
            .where(LedgerWorkingCopy.post_id == ctx.post.id)
        )
        or 0
    )
    if used + len(data) > _MAX_POST_BYTES:
        raise ValidationFailedError(
            "LEDGER_COPY_STORAGE_LIMIT", "Working copy history for this correspondence is full."
        )
    copy.revision += 1
    db.add(
        LedgerWorkingCopyVersion(
            copy_id=copy.id,
            number=copy.revision,
            editor_id=user.id,
            size=len(data),
            sha256=digest,
            data=data,
        )
    )
    ld_flow.record_edit(db, ctx.post, user, action="copy_edit")
    db.flush()


def fork(db: Session, user: User, post_id: int, data: LedgerCopyFork) -> LedgerWorkingCopiesRead:
    ctx = _context(db, user, post_id)
    if not ctx.editor:
        raise _missing()
    if ctx.post.revision != data.post_revision:
        raise _changed()
    row = db.execute(
        _sources(db, user, ctx.post).where(
            PostBook.book_id == data.book_id, PostBook.version_id == data.version_id
        )
    ).one_or_none()
    if row is None:
        raise _missing()
    _ref, version, path = row
    source = _source_path(path)
    if source is None:
        raise _missing()
    if (
        db.scalar(
            select(LedgerWorkingCopy.id).where(
                LedgerWorkingCopy.post_id == post_id,
                LedgerWorkingCopy.book_id == data.book_id,
                LedgerWorkingCopy.base_version_id == data.version_id,
            )
        )
        is not None
    ):
        raise _changed()
    with source.open("rb") as stream:
        original = unsigned_source(stream, manager_sig_embedded=version.manager_sig_embedded)
    copy = LedgerWorkingCopy(
        post_id=post_id, book_id=data.book_id, base_version_id=data.version_id, revision=0
    )
    db.add(copy)
    db.flush()
    _write_version(db, ctx, user, copy, original)
    return list_copies(db, user, post_id)


def save(
    db: Session,
    user: User,
    post_id: int,
    copy_id: int,
    *,
    post_revision: int,
    revision: int,
    filename: str,
    stream: BinaryIO,
) -> LedgerWorkingCopiesRead:
    ctx = _context(db, user, post_id)
    target = _target(db, user, ctx, copy_id)
    if not ctx.editor or not target.linked:
        raise _missing()
    if ctx.post.revision != post_revision or target.copy.revision != revision:
        raise _changed()
    _write_version(db, ctx, user, target.copy, uploaded_docx(stream, filename))
    return list_copies(db, user, post_id)


def _readable_version(
    db: Session, user: User, post_id: int, copy_id: int, number: int
) -> Select[int]:
    ctx = _context(db, user, post_id)
    target = _target(db, user, ctx, copy_id)
    if not target.history and number != target.copy.released_revision:
        raise _missing()
    return select(LedgerWorkingCopyVersion.number).where(
        LedgerWorkingCopyVersion.copy_id == copy_id, LedgerWorkingCopyVersion.number == number
    )


def check_version(db: Session, user: User, post_id: int, copy_id: int, number: int) -> None:
    if db.scalar(_readable_version(db, user, post_id, copy_id, number)) is None:
        raise _missing()


def download(db: Session, user: User, post_id: int, copy_id: int, number: int) -> bytes:
    query = _readable_version(db, user, post_id, copy_id, number)
    content = db.scalar(query.with_only_columns(LedgerWorkingCopyVersion.data))
    if content is None:
        raise _missing()
    return content


def reviewed(db: Session, post: BookPost, actor: User, action: CopyReviewAction) -> None:
    """Called by routing, in its transaction; never touch the official Record here."""
    copies = list(
        db.scalars(
            select(LedgerWorkingCopy)
            .join(
                PostBook,
                and_(
                    PostBook.post_id == LedgerWorkingCopy.post_id,
                    PostBook.book_id == LedgerWorkingCopy.book_id,
                    PostBook.version_id == LedgerWorkingCopy.base_version_id,
                ),
            )
            .where(LedgerWorkingCopy.post_id == post.id)
        )
    )
    if not copies:
        return
    allowed = set(
        db.scalars(
            book_post_access.visible_book_ids(db, actor).where(
                Book.id.in_({copy.book_id for copy in copies})
            )
        )
    )
    if action == "approve" and any(copy.book_id not in allowed for copy in copies):
        raise ConflictError(
            "LEDGER_COPY_REVIEW_RESTRICTED", "A required reviewer cannot inspect a working copy."
        )
    for copy in copies:
        if action == "release":
            copy.released_revision = copy.revision
        if copy.book_id in allowed:
            db.add(
                LedgerWorkingCopyReview(
                    copy_id=copy.id,
                    copy_revision=copy.revision,
                    post_revision=post.revision,
                    actor_id=actor.id,
                    action=action,
                )
            )


def _publication_target(
    db: Session, user: User, post_id: int, copy_id: int, data: LedgerCopyPublish
) -> tuple[_Target, BookVersion]:
    ctx = _context(db, user, post_id)
    target = _target(db, user, ctx, copy_id)
    if not _can_publish(db, user, ctx, target):
        raise _missing()
    if ctx.post.revision != data.post_revision or target.copy.revision != data.revision:
        raise _changed()
    current = _current_record(db, target.book.id)
    if (blocker := _publish_blocker(db, target, current)) is not None:
        raise ConflictError(
            f"LEDGER_COPY_{blocker.upper()}", "The official Record cannot be revised yet."
        )
    assert current is not None
    return target, current


def publish(
    db: Session, user: User, post_id: int, copy_id: int, data: LedgerCopyPublish
) -> LedgerCopyPublished:
    """Own the official revision transaction; don't hold SQLite during Word COM."""
    target, _ = _publication_target(db, user, post_id, copy_id, data)
    actor_id, book_id, level = user.id, target.book.id, target.book.confidentiality
    content = db.scalar(
        select(LedgerWorkingCopyVersion.data).where(
            LedgerWorkingCopyVersion.copy_id == copy_id,
            LedgerWorkingCopyVersion.number == data.revision,
        )
    )
    if content is None:
        raise _missing()
    # This endpoint owns the Session boundary. The initial lookup leaves no
    # changes; drop its snapshot and cached permissions before slow rendering.
    db.expunge_all()
    db.rollback()
    editing_dir = get_settings().data_dir / "editing"
    editing_dir.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(prefix="ledger-copy-", dir=editing_dir) as stage:
        working = Path(stage) / "working.docx"
        working.write_bytes(content)
        if not apply_level_mark(working, level):
            raise ValidationFailedError(
                "LEDGER_COPY_BAD_DOCX", "The working copy cannot be opened."
            )
        session = BookEditSession(
            book_id=book_id,
            user_id=actor_id,
            token=token_urlsafe(32),
            working_path=str(working),
            state="active",
            last_put_at=utcnow(),
        )
        try:
            preview: Path | None = word_book_service.render_edit_session_preview(session)
        except AppError as exc:
            if exc.code != "PREVIEW_UNAVAILABLE":
                raise
            # Official Word finish already permits an unavailable PDF when
            # there are no included papers; it enforces that same rule below.
            preview = None

        def reuse_conversion(destination: Path) -> Path | None:
            if preview is None:
                return None
            output = destination.with_suffix(".pdf")
            copyfile(preview, output)
            return output

        begin_immediate_if_idle(db)
        actor = db.get(User, actor_id)
        if actor is None:
            raise _missing()
        target, current = _publication_target(db, actor, post_id, copy_id, data)
        if target.book.confidentiality != level:
            raise _changed()
        # The existing finish service creates a distinct version and resets only
        # the live approval state. The transient Word session and provenance
        # commit together; the token never leaves this server.
        next_version_no = current.version_no + 1
        db.add(session)
        target.copy.published_version_no = next_version_no
        db.flush()
        word_book_service.finish_word_session(
            db, user=actor, book_id=book_id, converter=reuse_conversion
        )
        version_id = _published_id(db, target.copy)
    assert version_id is not None
    return LedgerCopyPublished(book_id=book_id, version_id=version_id, version_no=next_version_no)
