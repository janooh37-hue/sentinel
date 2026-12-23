"""Two people adding to the same record at the same moment both keep their file."""

from __future__ import annotations

import asyncio
import io
import threading
import time
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from datetime import date
from pathlib import Path

import pytest
from fastapi import UploadFile
from sqlalchemy.orm import Session, sessionmaker

from app.api import dav
from app.api.v1 import books
from app.core import signature
from app.core.extraction import ocr
from app.db import session as session_mod
from app.db.models import (
    Book,
    BookCategory,
    BookVersion,
    Permit,
    PermitPerson,
    PermitVehicle,
    User,
)
from app.schemas.permit import PermitVehicleUpdate, VehicleLicenceScan
from app.services import book_service, permit_service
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


def _general_book(db: Session, state: str) -> int:
    db.add(BookCategory(id="GS", name_en="General", prefix="GS"))
    db.flush()
    book = Book(category_id="GS", ref_number="GS-1", subject="x", approval_state=state)
    book.versions.append(BookVersion(version_no=1, template_id="General Book", status=state))
    db.add(book)
    db.commit()
    return book.id


def _while_reading_barcodes(monkeypatch, change: Callable[[Book], None], book_id: int) -> None:
    def decode(_data: bytes) -> list[object]:
        with session_mod.SessionLocal() as other:
            change(other.get_one(Book, book_id))
            other.commit()
        return []

    monkeypatch.setattr(ocr, "decode_codes_from_bytes", decode)


def test_rejection_during_a_signed_upload_stands(api_db: Session, monkeypatch) -> None:
    book_id = _general_book(api_db, "pending")

    def reject(book: Book) -> None:
        book.approval_state = book.versions[0].status = "rejected"

    _while_reading_barcodes(monkeypatch, reject, book_id)
    book = book_service.add_attachment(api_db, book_id, "scan.pdf", b"%PDF-", as_signed=True)
    assert (book.approval_state, book.versions[0].status) == ("rejected", "rejected")
    assert book.versions[0].signed_pdf_path is None
    assert len(book.attachment_paths) == 1  # the paper itself is kept


def test_paper_filed_during_an_upload_is_kept(api_db: Session, monkeypatch) -> None:
    book_id = _general_book(api_db, "approved")
    _while_reading_barcodes(
        monkeypatch, lambda book: setattr(book, "attachment_paths", ["inbox.pdf"]), book_id
    )
    book = book_service.add_attachment(api_db, book_id, "scan.pdf", b"%PDF-")
    assert len(book.attachment_paths) == 2 and book.attachment_paths[0] == "inbox.pdf"


def test_edits_during_a_licence_scan_win_over_the_scan(api_db: Session, monkeypatch) -> None:
    letter = _general_book(api_db, "none")
    permit = Permit(
        company="X",
        start_date=date(2026, 12, 1),
        end_date=date(2026, 12, 11),
        validity_value=11,
        validity_unit="day",
        book_id=letter,
    )
    permit.people = [PermitPerson(name=name, role="Electrician") for name in ("Ali", "Omar")]
    permit.vehicles = [PermitVehicle()]
    api_db.add(permit)
    api_db.commit()
    permit_id, vehicle_id, omar = permit.id, permit.vehicles[0].id, permit.people[1].id
    printed: list[tuple[str | None, list[str]]] = []

    def regenerate(_db, row, **_kwargs) -> None:
        here = [p.name for p in row.people if p.removed_at is None]
        printed.append((row.vehicles[0].plate_no, here))

    monkeypatch.setattr(permit_service, "regenerate_permit_book", regenerate)

    def scan(_data: bytes) -> VehicleLicenceScan:
        with session_mod.SessionLocal() as other:
            typed = PermitVehicleUpdate(plate_no="B 777")
            permit_service.update_vehicle(other, permit_id, vehicle_id, typed)
            permit_service.remove_person(other, permit_id, omar)
        return VehicleLicenceScan(colour="white")

    monkeypatch.setattr(permit_service, "_extract_plate", lambda _data: "A 12345")
    monkeypatch.setattr(permit_service, "scan_vehicle_licence", scan)
    permit_service.attach_vehicle_document(api_db, permit_id, vehicle_id, "l.pdf", b"%PDF-")
    assert printed[-1] == ("B 777", ["Ali"])
