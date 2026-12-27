"""A permit change and its audit row are saved together, or neither is.

The audit insert is failed with a SQLite trigger, so the real commit fails the
way it would on a full disk or a locked database.
"""

from __future__ import annotations

import json
from collections.abc import Callable
from datetime import timedelta
from typing import Any

import pymupdf
import pytest
from sqlalchemy import select, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.api.errors import ValidationFailedError
from app.core.clock import organization_today
from app.db.models import (
    AuditLog,
    Book,
    BookApprovalStep,
    BookCategory,
    BookVersion,
    Employee,
    ItemPermit,
    Manager,
    Permit,
    PermitPerson,
    PermitVehicle,
    PermitVisit,
    User,
)
from app.schemas.item_permit import ItemPermitCreate, ItemPermitUpdate
from app.schemas.permit import (
    PermitCreate,
    PermitPersonCreate,
    PermitUpdate,
    PermitValidityPeriod,
    PermitVehicleCreate,
    PermitVehicleUpdate,
    PermitVisitCreate,
)
from app.services import document_service, item_permit_service, permit_service

_TABLES = (
    Permit,
    PermitPerson,
    PermitVehicle,
    PermitVisit,
    ItemPermit,
    Book,
    BookVersion,
    BookApprovalStep,
    AuditLog,
)


@pytest.fixture()
def db(db_session: Session, tmp_path: Any, monkeypatch: pytest.MonkeyPatch) -> Session:
    from app.config import Settings, get_settings

    settings = Settings(data_dir=tmp_path / "data")
    monkeypatch.setattr(get_settings(), "data_dir", settings.data_dir)
    monkeypatch.setattr(document_service, "get_settings", lambda: settings)
    monkeypatch.setattr(document_service, "convert_docx_to_pdf", lambda p: None)
    monkeypatch.setattr(permit_service, "_ocr_text", lambda _data: None)
    db_session.add(BookCategory(id="GS", prefix="GS"))
    db_session.add(Employee(id="G1", name_en="Ali", name_ar="علي"))
    db_session.add(User(email="op@x.ae", password_hash="x", role="admin", status="active"))
    signer = User(email="mgr@x.ae", password_hash="x", role="admin", status="active")
    db_session.add(signer)
    db_session.flush()
    db_session.add(Manager(name_en="Boss", user_id=signer.id))
    db_session.commit()
    return db_session


def _operator(db: Session) -> User:
    return db.scalars(select(User).where(User.email == "op@x.ae")).one()


def _permit(db: Session, **over: Any) -> Permit:
    payload: dict[str, Any] = dict(
        company="ACME",
        access_areas={"al_wathba_1": ["green"], "al_wathba_2": [], "work_residence": False},
        start_date=organization_today() - timedelta(days=1),
        validity={"value": 1, "unit": "month"},
        people=[{"name": "Ali", "uae_id": "784-1", "role": "Electrician"}],
        vehicles=[{"plate_no": "A 1"}],
    )
    payload.update(over)
    return permit_service.create_permit(db, PermitCreate(**payload), actor="op@x.ae")


def _item_permit(db: Session, **over: Any) -> ItemPermit:
    payload = ItemPermitCreate(
        employee_id="G1",
        items=[{"name": "كابل", "quantity": 1}],
        **{"send_for_approval": False, **over},
    )
    return item_permit_service.create_item_permit(db, payload, user=_operator(db))


def _snapshot(db: Session) -> dict[str, list[Any]]:
    return {
        model.__tablename__: db.execute(
            select(model.__table__).order_by(model.__table__.c.id)
        ).all()
        for model in _TABLES
    }


def _fail_audit(db: Session, action: str | None = None) -> None:
    when = f"WHEN NEW.action = '{action}'" if action else ""
    db.execute(
        text(
            f"CREATE TRIGGER fail_audit BEFORE INSERT ON audit_log {when} "
            "BEGIN SELECT RAISE(ABORT, 'audit down'); END"
        )
    )
    db.commit()


def _audit_rows(db: Session) -> list[tuple[str, dict[str, Any]]]:
    rows = db.scalars(select(AuditLog).order_by(AuditLog.id))
    return [(row.action, json.loads(row.payload)) for row in rows]


def _edit_permit(db: Session, row: Permit, text_: str) -> object:
    return permit_service.update_permit(db, row.id, PermitUpdate(company=text_))


def _edit_item_permit(db: Session, row: ItemPermit, text_: str) -> object:
    return item_permit_service.update_item_permit(
        db, row.id, ItemPermitUpdate(site=text_), user=_operator(db)
    )


def _person(name: str) -> PermitPersonCreate:
    return PermitPersonCreate(name=name, uae_id="784-2", role="Electrician")


_PERMIT_MUTATIONS: dict[str, Callable[[Session, Permit], object]] = {
    "create": lambda db, p: _permit(db, company="Other"),
    "update": lambda db, p: permit_service.update_permit(db, p.id, PermitUpdate(company="New")),
    "renew": lambda db, p: permit_service.renew_permit(
        db, p.id, validity=PermitValidityPeriod(value=1, unit="week")
    ),
    "revoke": lambda db, p: permit_service.revoke_permit(db, p.id, reason="closed"),
    "delete": lambda db, p: permit_service.soft_delete_permit(db, p.id),
    "add_people": lambda db, p: permit_service.add_people(db, p.id, [_person("B"), _person("C")]),
    "remove_person": lambda db, p: permit_service.remove_person(db, p.id, p.people[0].id),
    "add_vehicle": lambda db, p: permit_service.add_vehicle(
        db, p.id, PermitVehicleCreate(plate_no="B 2")
    ),
    "update_vehicle": lambda db, p: permit_service.update_vehicle(
        db, p.id, p.vehicles[0].id, PermitVehicleUpdate(colour="أبيض")
    ),
    "remove_vehicle": lambda db, p: permit_service.remove_vehicle(db, p.id, p.vehicles[0].id),
    "record_visit": lambda db, p: permit_service.record_visit(db, p.id, PermitVisitCreate()),
    "attach_document": lambda db, p: permit_service.attach_document(db, p.id, "new.pdf", b"new"),
    "remove_document": lambda db, p: permit_service.remove_document(db, p.id),
    "attach_person_document": lambda db, p: permit_service.attach_person_document(
        db, p.id, p.people[0].id, "id.jpg", b"id"
    ),
    "attach_vehicle_document": lambda db, p: permit_service.attach_vehicle_document(
        db, p.id, p.vehicles[0].id, "licence.pdf", b"licence"
    ),
}


@pytest.mark.parametrize("mutation", list(_PERMIT_MUTATIONS))
def test_permit_change_is_not_saved_without_its_audit_row(db: Session, mutation: str) -> None:
    permit = _permit(db)
    permit = permit_service.attach_document(db, permit.id, "paper.pdf", b"paper")
    before = _snapshot(db)
    _fail_audit(db)

    with pytest.raises(IntegrityError):
        _PERMIT_MUTATIONS[mutation](db, permit)
    db.rollback()  # what closing the request's session does

    assert _snapshot(db) == before


_ITEM_MUTATIONS: dict[str, Callable[[Session, int], object]] = {
    "create": lambda db, _id: _item_permit(db),
    "update": lambda db, pid: item_permit_service.update_item_permit(
        db, pid, ItemPermitUpdate(site="مبنى آخر"), user=_operator(db)
    ),
    "delete": lambda db, pid: item_permit_service.soft_delete_item_permit(
        db, pid, user=_operator(db)
    ),
}


@pytest.mark.parametrize("mutation", list(_ITEM_MUTATIONS))
def test_item_permit_change_is_not_saved_without_its_audit_row(db: Session, mutation: str) -> None:
    permit_id = _item_permit(db).id
    before = _snapshot(db)
    _fail_audit(db)

    with pytest.raises(IntegrityError):
        _ITEM_MUTATIONS[mutation](db, permit_id)
    db.rollback()

    assert _snapshot(db) == before


@pytest.mark.parametrize(("make", "prefix"), [(_permit, "permit"), (_item_permit, "item_permit")])
def test_letter_is_not_saved_without_its_link_and_audit_row(
    db: Session, make: Callable[[Session], Any], prefix: str
) -> None:
    _fail_audit(db, f"{prefix}.book_generated")

    with pytest.raises(IntegrityError):
        make(db)
    db.rollback()

    row = db.scalars(select(Permit if prefix == "permit" else ItemPermit)).one()
    assert row.book_id is None
    assert db.scalars(select(Book)).all() == []
    assert _audit_rows(db)[1:] == [(f"{prefix}.book_generate_failed", {"error": "IntegrityError"})]


@pytest.mark.parametrize(("make", "prefix"), [(_permit, "permit"), (_item_permit, "item_permit")])
def test_failed_letter_keeps_the_permit_and_records_why(
    db: Session, monkeypatch: pytest.MonkeyPatch, make: Callable[[Session], Any], prefix: str
) -> None:
    def _broken(*_args: Any, **_kwargs: Any) -> None:
        raise RuntimeError("Ali's letter did not render")

    monkeypatch.setattr(document_service, "generate_document", _broken)

    with pytest.raises(RuntimeError, match="did not render"):
        make(db)
    db.rollback()

    actions = _audit_rows(db)
    assert [action for action, _ in actions] == [
        f"{prefix}.created",
        f"{prefix}.book_generate_failed",
    ]
    assert actions[-1][1] == {"error": "RuntimeError"}  # never the message: it can name people


def test_failed_new_letter_leaves_the_pending_one_waiting(
    db: Session, monkeypatch: pytest.MonkeyPatch
) -> None:
    manager_id = db.scalars(select(Manager.id)).one()
    permit = _permit(db, manager_id=manager_id, send_for_approval=True)

    def _broken(*_args: Any, **_kwargs: Any) -> None:
        raise RuntimeError("no renderer")

    monkeypatch.setattr(document_service, "generate_document", _broken)
    with pytest.raises(RuntimeError):
        permit_service.add_vehicle(db, permit.id, PermitVehicleCreate(plate_no="B 2"))
    db.rollback()

    assert db.get_one(Book, permit.book_id).approval_state == "pending"
    assert [s.state for s in db.scalars(select(BookApprovalStep))] == ["pending"]
    assert [action for action, _ in _audit_rows(db)][-2:] == [
        "permit.vehicle_added",
        "permit.book_generate_failed",
    ]


@pytest.mark.parametrize("kind", ["permit", "item_permit"])
def test_letter_is_not_sent_without_its_audit_row(db: Session, kind: str) -> None:
    manager_id = db.scalars(select(Manager.id)).one()
    make = _permit if kind == "permit" else _item_permit
    row = make(db, manager_id=manager_id, send_for_approval=False)
    permit_id, book_id = row.id, row.book_id
    _fail_audit(db, f"{kind}.book_submitted")

    with pytest.raises(IntegrityError):
        if kind == "permit":
            permit_service.submit_permit_book(db, permit_id, actor="op@x.ae")
        else:
            item_permit_service.submit_item_permit_book(db, permit_id, user=_operator(db))
    db.commit()  # nothing from the refused send may be left to save

    assert db.get_one(Book, book_id).approval_state == "none"
    assert db.scalars(select(BookApprovalStep)).all() == []
    assert f"{kind}.book_submitted" not in [action for action, _ in _audit_rows(db)]


def _write_pdf(docx_path: Any) -> Any:
    path = docx_path.with_suffix(".pdf")
    with pymupdf.open() as pdf:
        pdf.new_page()
        pdf.save(path)
    return path


def _no_pdf(_docx_path: Any) -> None:
    return None


@pytest.mark.parametrize("kind", ["permit", "item_permit"])
def test_letter_saved_without_a_pdf_is_recorded_as_failed(
    db: Session, monkeypatch: pytest.MonkeyPatch, kind: str
) -> None:
    make = _permit if kind == "permit" else _item_permit
    edit = _edit_permit if kind == "permit" else _edit_item_permit
    generated, failed = f"{kind}.book_generated", f"{kind}.book_generate_failed"

    def _letter_rows_added_by(step: Callable[[], object]) -> list[tuple[str, dict[str, Any]]]:
        seen = len(_audit_rows(db))
        step()
        return [row for row in _audit_rows(db)[seen:] if row[0] in (generated, failed)]

    rows: list[Any] = []
    added = _letter_rows_added_by(lambda: rows.append(make(db)))  # the fixture makes no PDF
    book_id = rows[0].book_id
    ok = (generated, {"book_id": book_id})
    no_pdf = [ok, (failed, {"error": "GENERATION_PDF_FAILED"})]
    assert added == no_pdf

    # Each new version is judged on its own file, not on the one before it.
    monkeypatch.setattr(document_service, "convert_docx_to_pdf", _write_pdf)
    assert _letter_rows_added_by(lambda: edit(db, rows[0], "A")) == [ok]
    monkeypatch.setattr(document_service, "convert_docx_to_pdf", _no_pdf)
    assert _letter_rows_added_by(lambda: edit(db, rows[0], "B")) == no_pdf


@pytest.mark.parametrize("kind", ["permit", "item_permit"])
def test_refused_send_is_recorded_once_whether_automatic_or_by_hand(db: Session, kind: str) -> None:
    manager = Manager(name_en="No Login")
    db.add(manager)
    db.commit()
    make = _permit if kind == "permit" else _item_permit
    refused = (f"{kind}.book_submit_failed", {"error": "APPROVER_REQUIRED"})

    row = make(db, manager_id=manager.id, send_for_approval=True)
    permit_id, book_id = row.id, row.book_id
    assert [r for r in _audit_rows(db) if "submit" in r[0]] == [refused]

    with pytest.raises(ValidationFailedError, match="No signing manager"):
        if kind == "permit":
            permit_service.submit_permit_book(db, permit_id, actor="op@x.ae")
        else:
            item_permit_service.submit_item_permit_book(db, permit_id, user=_operator(db))
    db.rollback()  # what closing the request's session does

    assert [r for r in _audit_rows(db) if "submit" in r[0]] == [refused, refused]
    assert db.get_one(Book, book_id).approval_state == "none"
