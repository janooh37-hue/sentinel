"""Two people adding to the same record at the same moment both keep their file."""

from __future__ import annotations

import asyncio
import io
import threading
import time
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest
from fastapi import UploadFile
from sqlalchemy.orm import Session, sessionmaker

from app.api import dav
from app.api.v1 import books
from app.core import signature
from app.db.models import Book, BookCategory, User
from app.services import book_service
from tests.conftest import make_user


def _at_once(db: Session, send: Callable[[Session, User, UploadFile], object]) -> None:
    """Run the same upload from two threads, each with its own session."""
    factory = sessionmaker(bind=db.get_bind(), autoflush=False, expire_on_commit=False)
    user_id = make_user(db, role="admin", email="uploads@test.ae").id
    db.commit()
    gate = threading.Barrier(2)

    def upload(body: bytes) -> None:
        with factory() as own:
            user = own.get_one(User, user_id)
            own.commit()
            gate.wait(5)
            send(own, user, UploadFile(filename="scan.pdf", file=io.BytesIO(body)))

    with ThreadPoolExecutor(2) as pool:
        for done in [pool.submit(upload, body) for body in (b"first", b"second")]:
            done.result(20)
    db.expire_all()


def _slowly(monkeypatch: pytest.MonkeyPatch, module: object, name: str) -> None:
    """Widen the gap between reading the record and writing the file."""
    real = getattr(module, name)

    def slow(*args: object, **kwargs: object) -> object:
        result = real(*args, **kwargs)
        time.sleep(0.05)
        return result

    monkeypatch.setattr(module, name, slow)


def _stored(paths: list[str] | None, resolve: Callable[[str], Path | None]) -> set[bytes]:
    files = [resolve(path) for path in paths or []]
    return {file.read_bytes() for file in files if file is not None}


def test_two_uploads_to_one_record_are_both_kept(api_db: Session, monkeypatch) -> None:
    api_db.add(BookCategory(id="GS", name_en="General", prefix="GS"))
    api_db.flush()
    book = Book(category_id="GS", ref_number="GS-1", subject="x")
    api_db.add(book)
    api_db.commit()
    book_id = book.id
    _slowly(monkeypatch, book_service, "get_book")
    _at_once(api_db, lambda db, user, file: books.add_book_attachment(book_id, db, user, file))
    stored = _stored(
        api_db.get_one(Book, book_id).attachment_paths, book_service.resolve_attachment_path
    )
    assert stored == {b"first", b"second"}


def test_overlapping_word_saves_run_in_order(monkeypatch) -> None:
    running: list[bytes] = []
    finished: list[bytes] = []

    def handle(_token, _filename, _request, body: bytes, _db) -> bytes:
        running.append(body)
        assert running == [body], "two saves of one document overlapped"
        time.sleep(0.03 if body == b"older" else 0)
        running.remove(body)
        finished.append(body)
        return body

    class Save:
        def __init__(self, content: bytes) -> None:
            self.content = content

        async def body(self) -> bytes:
            return self.content

    async def both() -> None:
        await asyncio.gather(
            *(dav.dav_handler("t", "a.docx", Save(c), None) for c in (b"older", b"newer"))
        )

    monkeypatch.setattr(dav, "_handle", handle)
    asyncio.run(both())
    assert finished == [b"older", b"newer"]
    assert "t" not in dav._turns


def test_signature_writes_from_any_upload_route_do_not_overlap(tmp_path, monkeypatch) -> None:
    """Employee, manager and account uploads hold different record locks for one file."""
    active = 0
    overlaps: list[int] = []

    def slow_write(self: Path, data: bytes) -> int:
        nonlocal active
        active += 1
        overlaps.append(active)
        time.sleep(0.03)
        active -= 1
        return len(data)

    monkeypatch.setattr(Path, "write_bytes", slow_write)
    target = tmp_path / "G1" / "signature.png"
    with ThreadPoolExecutor(3) as pool:
        list(pool.map(lambda body: signature.write_png(target, body), (b"a", b"b", b"c")))
    assert overlaps == [1, 1, 1]
