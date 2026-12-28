"""Full-text search over records: the FTS match query and the page excerpts."""

from __future__ import annotations

from sqlalchemy import Integer, Select, column, func, literal_column, select, table
from sqlalchemy.orm import Session
from sqlalchemy.sql.elements import ColumnElement

from app.core.fts_query import and_prefix_query, has_nul
from app.db.models import Book

_BOOKS_FTS = table("books_fts", column("rowid", Integer))
_BOOKS_FTS_NAME: ColumnElement[str] = literal_column(_BOOKS_FTS.name)


def fts_query_books(q: str) -> Select[int] | None:
    """Match literal tokens (Arabic-normalized), with a prefix on the last token."""
    from app.core.book_text import normalize_ar

    # Check raw input before normalization can rewrite a NUL.
    if has_nul(q):
        return None
    match_str = and_prefix_query(normalize_ar(q.strip()))
    if match_str is None:
        return None
    return select(_BOOKS_FTS.c.rowid).where(_BOOKS_FTS_NAME.match(match_str))


def page_snippets(db: Session, matches: Select[int], rows: list[Book]) -> dict[int, str]:
    if not rows:
        return {}
    row_id: ColumnElement[int] = _BOOKS_FTS.c.rowid
    excerpt: ColumnElement[str] = func.snippet(_BOOKS_FTS_NAME, 0, "[", "]", "…", 12)
    stmt = matches.with_only_columns(row_id, excerpt).where(row_id.in_([book.id for book in rows]))
    return {book_id: snippet or "" for book_id, snippet in db.execute(stmt)}
