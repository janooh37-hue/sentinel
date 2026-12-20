from __future__ import annotations

from datetime import datetime
from pathlib import Path
from types import SimpleNamespace

import pytest
from sqlalchemy.orm import Session

from app.api.errors import ConflictError, NotFoundError
from app.db.models import Book, BookCategory, BookPost, BookVersion, PostDelivery, User
from app.schemas import book_post
from app.services import book_post_access, book_service
from tests.conftest import make_user


def _draft(db: Session, sender: User) -> BookPost:
    post = BookPost(
        sender_id=sender.id, subject="Reference", body_html="", body_text="", kind="new"
    )
    db.add(post)
    db.flush()
    return post


def _directed_book(db: Session, sender: User) -> Book:
    db.add(BookCategory(id="HR", prefix="HR"))
    book = Book(
        category_id="HR",
        ref_number="HR-1",
        confidentiality="directed",
        created_by_user_id=sender.id,
    )
    db.add(book)
    db.flush()
    return book


def _signed_version(db: Session, book: Book, version_no: int, file: Path) -> BookVersion:
    file.write_bytes(f"%PDF-test-paper-{version_no}".encode())
    version = BookVersion(
        book_id=book.id,
        version_no=version_no,
        template_id="General Book",
        status="approved",
        fields={"subject": f"Paper {version_no}"},
        signed_pdf_path=file.name,
    )
    db.add(version)
    db.flush()
    return version


def test_directed_permit_is_for_the_pinned_version_and_dies_with_delivery(
    db_session: Session, admin_user: User, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(book_service, "get_settings", lambda: SimpleNamespace(data_dir=tmp_path))
    db = db_session
    reader = make_user(db, email="post-reader@test.ae")
    book = _directed_book(db, admin_user)
    original = _signed_version(db, book, 1, tmp_path / "first.pdf")
    post = _draft(db, admin_user)
    book_post_access.bind(db, admin_user, post, [book.id])
    revision = _signed_version(db, book, 2, tmp_path / "second.pdf")
    book_post_access.bind(db, admin_user, post, [book.id])

    (warning,) = book_post_access.warnings(db, admin_user, post, [reader.id])
    assert warning.eligible and warning.version_id == original.id
    delivery = PostDelivery(post_id=post.id, user_id=reader.id)
    stale = book_post.PostPermit(book_id=book.id, version_id=revision.id, user_id=reader.id)
    with pytest.raises(ConflictError):
        book_post_access.grant(db, admin_user, post, [delivery], [stale])
    confirmed = book_post.PostPermit(book_id=book.id, version_id=original.id, user_id=reader.id)
    book_post_access.grant(db, admin_user, post, [delivery], [confirmed])
    post.ref = "POST-TEST"
    db.add(delivery)
    db.flush()

    forward = _draft(db, admin_user)
    forward.kind = "forward"
    forward.parent_id = post.id
    book_post_access.bind(db, admin_user, forward, [book.id])
    assert book_post_access.links(db, admin_user, forward)[0].version_id == original.id
    (link,) = book_post_access.links(db, reader, post)
    assert (link.access, link.version_id, link.subject) == ("limited", original.id, "Paper 1")
    assert book_post_access.paper(db, reader, post, book.id, original.id) == tmp_path / "first.pdf"
    with pytest.raises(NotFoundError):
        book_post_access.paper(db, reader, post, book.id, revision.id)
    with pytest.raises(NotFoundError):
        book_post_access.bind(db, reader, _draft(db, reader), [book.id])

    delivery.revoked_at = datetime(2026, 1, 1)
    db.flush()
    (restricted,) = book_post_access.links(db, reader, post)
    assert restricted.access == "restricted"
    assert (
        restricted.book_id is restricted.version_id is restricted.ref is restricted.subject is None
    )
    with pytest.raises(NotFoundError):
        book_post_access.paper(db, reader, post, book.id, original.id)


def test_unversioned_directed_pin_cannot_float_to_first_revision(
    db_session: Session, admin_user: User, tmp_path: Path
) -> None:
    db = db_session
    reader = make_user(db, email="post-unversioned-reader@test.ae")
    book = _directed_book(db, admin_user)
    post = _draft(db, admin_user)
    book_post_access.bind(db, admin_user, post, [book.id])

    (warning,) = book_post_access.warnings(db, admin_user, post, [reader.id])
    assert warning.version_id == 0 and not warning.eligible
    revision = _signed_version(db, book, 1, tmp_path / "first.pdf")
    assert book_post_access.links(db, admin_user, post)[0].access == "restricted"
    with pytest.raises(ConflictError):
        book_post_access.warnings(db, admin_user, post, [reader.id])

    book_post_access.bind(db, admin_user, post, [book.id])
    (rebound,) = book_post_access.warnings(db, admin_user, post, [reader.id])
    assert rebound.version_id == revision.id and rebound.eligible
