"""Direct Record links refer to an existing grant, never create one."""

from collections.abc import Iterable

from sqlalchemy import Select, select
from sqlalchemy.orm import Session

from app.api.errors import ValidationFailedError
from app.db.models import Book, BookVersion, User
from app.schemas.ld_chat import ChatRecord, ChatRecordList
from app.services.book_post_access import visible_book_ids


def _general(db: Session, user: User, peer: User | None = None) -> Select[int]:
    stmt = visible_book_ids(db, user).where(Book.confidentiality == "general")
    return stmt.where(Book.id.in_(visible_book_ids(db, peer))) if peer is not None else stmt


def _current_version() -> Select[int]:
    return (
        select(BookVersion.id)
        .where(BookVersion.book_id == Book.id)
        .order_by(BookVersion.version_no.desc())
        .limit(1)
        .correlate(Book)
    )


def candidates(
    db: Session, user: User, peer: User, q: str, offset: int, limit: int
) -> ChatRecordList:
    query = _general(db, user, peer)
    if q:
        query = query.where(
            Book.ref_number.icontains(q, autoescape=True)
            | Book.subject.icontains(q, autoescape=True)
        )
    rows = db.execute(
        select(Book.id, Book.ref_number, Book.subject, BookVersion.id, BookVersion.version_no)
        .outerjoin(BookVersion, BookVersion.id == _current_version().scalar_subquery())
        .where(Book.id.in_(query))
        .order_by(Book.id.desc())
        .offset(offset)
        .limit(limit + 1)
    ).all()
    return ChatRecordList(
        items=[
            ChatRecord(
                book_id=book_id,
                reference=reference,
                title=title,
                version_id=version_id,
                version_no=version_no,
            )
            for book_id, reference, title, version_id, version_no in rows[:limit]
        ],
        next_offset=offset + limit if len(rows) > limit else None,
    )


def pin(
    db: Session, user: User, peer: User, ids: list[int], previous: dict[str, int | None]
) -> dict[str, int | None]:
    if not ids:
        return {}
    authorized: dict[int, int | None] = dict(
        db.execute(
            _general(db, user, peer)
            .where(Book.id.in_(ids))
            .add_columns(_current_version().scalar_subquery())
        )
        .tuples()
        .all()
    )
    if len(authorized) != len(set(ids)):
        raise ValidationFailedError("CHAT_RECORD_RESTRICTED", "A linked Record cannot be shared.")
    return {str(book_id): previous.get(str(book_id), authorized[book_id]) for book_id in ids}


class RecordProjection:
    """Authorizes a whole page once; individual pins still must match the book."""

    def __init__(
        self,
        db: Session,
        user: User,
        pins: Iterable[dict[str, int | None]],
        peer: User | None = None,
    ) -> None:
        book_ids: set[int] = set()
        version_ids: set[int] = set()
        for versions in pins:
            book_ids.update(map(int, versions))
            version_ids.update(
                version_id for version_id in versions.values() if version_id is not None
            )
        self._books = (
            {
                book_id: (reference, title)
                for book_id, reference, title in db.execute(
                    _general(db, user, peer)
                    .where(Book.id.in_(book_ids))
                    .add_columns(Book.ref_number, Book.subject)
                ).tuples()
            }
            if book_ids
            else {}
        )
        self._versions = (
            {
                (book_id, version_id): version_no
                for book_id, version_id, version_no in db.execute(
                    select(BookVersion.book_id, BookVersion.id, BookVersion.version_no).where(
                        BookVersion.id.in_(version_ids)
                    )
                ).tuples()
            }
            if self._books and version_ids
            else {}
        )

    def links(self, versions: dict[str, int | None]) -> list[ChatRecord]:
        links: list[ChatRecord] = []
        for key, version_id in versions.items():
            book_id = int(key)
            if book_id not in self._books:
                continue
            version_no = (
                self._versions.get((book_id, version_id)) if version_id is not None else None
            )
            if version_id is not None and version_no is None:
                continue
            reference, title = self._books[book_id]
            links.append(
                ChatRecord(
                    book_id=book_id,
                    reference=reference,
                    title=title,
                    version_id=version_id,
                    version_no=version_no,
                )
            )
        return links
