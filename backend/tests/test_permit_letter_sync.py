"""A permit follows its letter when the letter is edited in Word.

Runs the real path: issue the permit, open its letter for Word, change the tables in the
working file, finish the session.
"""

from __future__ import annotations

from copy import deepcopy
from datetime import date

import pytest
from docx import Document as open_docx
from pydantic import ValidationError

from app.api.errors import ValidationFailedError
from app.core.clock import organization_today
from app.db.models import AuditLog, Book, BookCategory, BookEditSession, User
from app.schemas.permit import PermitCreate, PermitUpdate
from app.services import (
    artifact_service,
    document_service,
    permit_letter_sync,
    permit_service,
    word_book_service,
)

PERSON = {"name": "علي حسن", "uae_id": "784-1990-1", "nationality": "مصر", "role": "كهربائي"}
OTHER = {"name": "سعيد عمر", "uae_id": "784-1991-2", "nationality": "الهند", "role": "سائق"}
CAR = {
    "plate_no": "12345",
    "plate_emirate": "دبي",
    "plate_category": "A",
    "traffic_no": "777",
    "make_model": "تويوتا",
    "colour": "أبيض",
    "reg_expiry": "2027-03-14",
}


@pytest.fixture()
def env(db_session, tmp_path, monkeypatch):
    from app.config import Settings

    settings = Settings(data_dir=tmp_path / "data")
    for module in (document_service, artifact_service, word_book_service):
        monkeypatch.setattr(module, "get_settings", lambda: settings)
        monkeypatch.setattr(module, "convert_docx_to_pdf", lambda p: None, raising=False)
    db_session.add(BookCategory(id="GS", prefix="GS"))
    db_session.commit()
    return db_session


@pytest.fixture()
def admin(env):
    return _user(env, "admin")


def _user(db, role: str) -> User:
    user = User(email=f"{role}@test.ae", password_hash="x", status="active", role=role)
    db.add(user)
    db.commit()
    return user


def _permit(db, **changes):
    values = {
        "company": "ACME",
        "access_areas": {"al_wathba_1": ["green"]},
        "start_date": organization_today(),
        "validity": {"value": 1, "unit": "month"},
        "people": [PERSON, OTHER],
        "vehicles": [CAR],
        "send_for_approval": False,
    }
    return permit_service.create_permit(db, PermitCreate(**(values | changes)))


def _edit_in_word(db, permit, user, change) -> None:
    word_book_service.reopen_word_session(db, user=user, book_id=permit.book_id)
    session = db.query(BookEditSession).filter_by(book_id=permit.book_id, state="active").one()
    letter = open_docx(session.working_path)
    _info, people, vehicles = letter.tables
    change(people, vehicles)
    letter.save(session.working_path)
    session.last_put_at = permit_service._utcnow()
    db.commit()
    word_book_service.finish_word_session(db, user=user, book_id=permit.book_id)


def _add_row(table, *cells) -> None:
    table._tbl.append(deepcopy(table.rows[-1]._tr))
    _fill(table.rows[-1], *cells)


def _fill(row, *cells) -> None:
    for cell, text in zip(row.cells, cells, strict=True):
        cell.text = text


def _add_two(people, vehicles) -> None:
    _add_row(people, "3", "خالد سالم", "784-1992-3", "باكستان", "فني")
    _add_row(vehicles, "67890", "ابوظبي", "B", "888", "نيسان", "أسود", "٢٠٢٨/٠١/٣١")  # noqa: RUF001


def _state(db, permit):
    row = permit_service.get_permit(db, permit.id)
    return (
        [p.name for p in permit_service._active_people(row)],
        [v.plate_no for v in permit_service._active_vehicles(row)],
    )


def test_rows_added_in_word_join_the_permit_without_a_new_letter(env, admin):
    permit = _permit(env)
    _edit_in_word(env, permit, admin, _add_two)

    row = permit_service.get_permit(env, permit.id)
    assert _state(env, permit) == (["علي حسن", "سعيد عمر", "خالد سالم"], ["12345", "67890"])
    added = row.vehicles[-1]
    assert (added.plate_emirate, added.reg_expiry) == ("أبوظبي", date(2028, 1, 31))
    # The issued letter and the Word revision, and nothing made by the update.
    assert len(env.get(Book, permit.book_id).versions) == 2
    env.rollback()  # History is saved with the change, not left waiting for another commit.
    assert env.query(AuditLog).filter_by(action="permit.updated_from_letter").count() == 1


def test_an_unchanged_word_save_changes_nothing(env, admin):
    permit = _permit(env)
    before = permit_service.get_permit(env, permit.id).updated_at
    _edit_in_word(env, permit, admin, lambda people, vehicles: None)
    row = permit_service.get_permit(env, permit.id)
    assert row.updated_at == before
    assert permit_letter_sync.letter_changes(env, row, user=admin).model_dump() == {
        key: []
        for key in (
            "people_added", "people_changed", "people_removed",
            "vehicles_added", "vehicles_changed", "vehicles_removed", "unread",
        )
    }  # fmt: skip


def test_a_correction_keeps_the_scan_and_a_deleted_row_leaves(env, admin):
    permit = _permit(env)
    first = permit.people[0]
    first.id_doc_path = "permits/1/id.png"
    env.commit()

    def change(people, vehicles):
        _fill(people.rows[2], "1", "علي حسن", "784-1990-9", "مصر", "لحام")
        people._tbl.remove(people.rows[3]._tr)

    _edit_in_word(env, permit, admin, change)
    (person,) = permit_service._active_people(permit_service.get_permit(env, permit.id))
    assert (person.id, person.uae_id, person.role) == (first.id, "784-1990-9", "لحام")
    assert person.id_doc_path == "permits/1/id.png"


def test_a_row_that_cannot_be_read_waits_for_a_person_to_decide(env, admin):
    permit = _permit(env)

    def change(people, vehicles):
        _fill(people.rows[3], "2", "سعيد", "", "الهند", "سائق")
        _add_two(people, vehicles)

    _edit_in_word(env, permit, admin, change)
    assert _state(env, permit) == (["علي حسن", "سعيد عمر"], ["12345"])

    row = permit_service.get_permit(env, permit.id)
    changes = permit_letter_sync.letter_changes(env, row, user=admin)
    assert changes.people_added == ["خالد سالم"]
    assert changes.people_removed == []
    assert len(changes.unread) == 1

    permit_letter_sync.apply_letter(env, permit.id, user=admin)
    assert _state(env, permit) == (["علي حسن", "سعيد عمر", "خالد سالم"], ["12345", "67890"])


def test_an_approved_letter_stays_approved_when_the_permit_is_updated(env, admin, monkeypatch):
    permit = _permit(env)
    with monkeypatch.context() as patch:  # A letter edited before permits followed Word.
        patch.setattr(permit_letter_sync, "after_word_save", lambda *a, **k: None)
        _edit_in_word(env, permit, admin, _add_two)
    book = env.get(Book, permit.book_id)
    book.approval_state = "approved"
    env.commit()

    permit_letter_sync.apply_letter(env, permit.id, user=admin)
    env.refresh(book)
    assert _state(env, permit)[1] == ["12345", "67890"]
    assert (book.approval_state, len(book.versions)) == ("approved", 2)


def test_a_failed_read_does_not_fail_the_word_save(env, admin, monkeypatch):
    permit = _permit(env)

    def broken(path):
        raise ValueError("unreadable")

    monkeypatch.setattr(permit_letter_sync, "read_permit_letter", broken)
    _edit_in_word(env, permit, admin, _add_two)
    assert len(env.get(Book, permit.book_id).versions) == 2
    assert _state(env, permit)[1] == ["12345"]


def test_a_word_save_by_someone_who_may_not_edit_permits_leaves_the_permit(env, admin):
    permit = _permit(env)
    permit_letter_sync.after_word_save(env, permit.book_id, user=_user(env, "viewer"))
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(permit_letter_sync.perm_service, "has_capability", lambda *a: False)
        _edit_in_word(env, permit, admin, _add_two)
    assert _state(env, permit)[1] == ["12345"]
    row = permit_service.get_permit(env, permit.id)
    assert permit_letter_sync.letter_changes(env, row, user=admin).vehicles_added == ["67890"]


def test_one_edit_saves_the_whole_roster_with_one_letter(env):
    permit = _permit(env)
    first, second = permit.people
    payload = PermitUpdate(
        purpose="صيانة",
        people=[{"id": first.id, **PERSON, "role": "لحام"}, {**OTHER, "name": "خالد"}],
        vehicles=[{"plate_no": "67890"}, {"id": permit.vehicles[0].id, "colour": "أسود"}],
        remove_people=[second.id],
    )
    row = permit_service.update_permit(env, permit.id, payload)
    assert [(p.name, p.role) for p in permit_service._active_people(row)] == [
        ("علي حسن", "لحام"),
        ("خالد", "سائق"),
    ]
    car, added = permit_service._active_vehicles(row)
    assert (car.colour, car.make_model, added.plate_no) == ("أسود", "تويوتا", "67890")
    assert len(env.get(Book, permit.book_id).versions) <= 2


def test_an_edit_of_an_entry_removed_meanwhile_saves_nothing(env):
    permit = _permit(env)
    gone = permit.people[1].id
    permit_service.remove_person(env, permit.id, gone)
    payload = PermitUpdate(company="NEW", people=[{"id": gone, **OTHER}])
    with pytest.raises(ValidationFailedError, match="Someone changed"):
        permit_service.update_permit(env, permit.id, payload)
    env.rollback()
    assert permit_service.get_permit(env, permit.id).company == "ACME"


def test_an_edit_cannot_remove_everyone_or_add_someone_unidentified(env):
    permit = _permit(env, people=[PERSON])
    with pytest.raises(ValidationFailedError, match="at least one person"):
        permit_service.update_permit(
            env, permit.id, PermitUpdate(remove_people=[permit.people[0].id])
        )
    env.rollback()
    with pytest.raises(ValidationError):
        PermitUpdate(people=[{"name": "بلا هوية"}])


def test_a_vehicle_without_a_plate_stays_the_same_vehicle(env, admin):
    permit = _permit(env, vehicles=[{"make_model": "رافعة", "colour": "أصفر"}])
    _edit_in_word(env, permit, admin, lambda people, vehicles: None)
    row = permit_service.get_permit(env, permit.id)
    changes = permit_letter_sync.letter_changes(env, row, user=admin)
    assert not any(changes.model_dump().values())


def test_suggestions_offer_the_most_used_wording_first(env):
    _permit(env, people=[PERSON, OTHER, {**OTHER, "uae_id": "784-3"}])
    found = permit_service.suggestions(env)
    assert found.role == ["سائق", "كهربائي"]
    assert found.make_model == ["تويوتا"]


def test_a_licence_upload_keeps_a_word_letter_and_its_approval(env, admin, monkeypatch):
    permit = _permit(env, vehicles=[CAR, {**CAR, "plate_no": "555", "colour": None}])
    known, unfilled = permit.vehicles

    def change(people, vehicles):
        vehicles.rows[2].cells[4].text = ""  # The make, which the permit already knows.

    _edit_in_word(env, permit, admin, change)
    row = permit_service.get_permit(env, permit.id)
    assert permit_service._active_vehicles(row)[0].make_model == CAR["make_model"]

    book = env.get(Book, permit.book_id)
    book.approval_state = "approved"
    env.commit()
    monkeypatch.setattr(
        permit_service, "_store_entity_file", lambda *a: "permits/licence.png", raising=True
    )
    monkeypatch.setattr(
        permit_service,
        "scan_vehicle_licence",
        lambda data: permit_service.VehicleLicenceScan(colour="أحمر"),
    )
    for vehicle in (known, unfilled):
        permit_service.attach_vehicle_document(env, permit.id, vehicle.id, "l.png", b"x")

    env.expire_all()
    assert (book.approval_state, len(book.versions)) == ("approved", 2)
    row = permit_service.get_permit(env, permit.id)
    assert [v.colour for v in row.vehicles] == [CAR["colour"], "أحمر"]
    assert not any(permit_letter_sync.letter_changes(env, row, user=admin).model_dump().values())
