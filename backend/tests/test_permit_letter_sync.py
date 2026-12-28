"""A permit follows its letter when the letter is edited in Word.

Runs the real path: issue the permit, open its letter for Word, change the tables in the
working file, finish the session.
"""

from __future__ import annotations

from copy import deepcopy
from datetime import date
from itertools import combinations, product
from typing import Any

import pytest
from docx import Document as open_docx
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from pydantic import ValidationError

from app.api.errors import ConflictError, ValidationFailedError
from app.api.v1.permits import update_permit
from app.core.clock import organization_today
from app.core.permit_letter_reader import LetterRoster
from app.db.models import (
    AuditLog,
    Book,
    BookCategory,
    BookEditSession,
    BookRevisionAccess,
    Permit,
    PermitVehicle,
    User,
    UserPermission,
)
from app.schemas.permit import PermitCreate, PermitUpdate, PermitVehicleUpdate, VehicleLicenceScan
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
    _finish_in_word(db, permit, user, change)


def _finish_in_word(db, permit, user, change) -> None:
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
    assert _changes(env, permit, admin) == {}


def test_a_correction_keeps_the_scan_and_a_deleted_row_leaves(env, admin):
    permit = _permit(env)
    first = permit.people[0]
    first.id_doc_path = "permits/1/id.png"
    env.commit()

    def change(people, vehicles):
        _fill(people.rows[2], "1", "علي حسن", "784-1990-9", "مصر", "لحام")
        people._tbl.remove(people.rows[3]._tr)

    _edit_in_word(env, permit, admin, change)
    # Nobody leaves a permit by themselves: a deleted row waits for a person to agree.
    assert _changes(env, permit, admin) == {
        "people_removed": ["سعيد عمر"],
        "replaced": [
            {
                "old": "علي حسن · 784-1990-1 · مصر · كهربائي",
                "new": "علي حسن · 784-1990-9 · مصر · لحام",
            }
        ],
    }
    permit_letter_sync.apply_letter(env, permit.id, user=admin)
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
    permit_letter_sync.after_word_save(
        env, permit.book_id, user=_user(env, "viewer"), opened_at=permit_service._utcnow()
    )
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
    with pytest.raises(ConflictError, match="changed or saved meanwhile"):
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
        lambda data: VehicleLicenceScan(colour="أحمر"),
    )
    for vehicle in (known, unfilled):
        permit_service.attach_vehicle_document(env, permit.id, vehicle.id, "l.png", b"x")

    env.expire_all()
    assert (book.approval_state, len(book.versions)) == ("approved", 2)
    row = permit_service.get_permit(env, permit.id)
    assert [v.colour for v in row.vehicles] == [CAR["colour"], "أحمر"]
    assert not any(permit_letter_sync.letter_changes(env, row, user=admin).model_dump().values())


def _changes(db, permit, user) -> dict[str, list[str]]:
    row = permit_service.get_permit(db, permit.id)
    found = permit_letter_sync.letter_changes(db, row, user=user).model_dump()
    return {name: values for name, values in found.items() if values and name != "token"}


def _scans(db, permit) -> dict[str | None, str | None]:
    row = permit_service.get_permit(db, permit.id)
    return {v.plate_no: v.license_doc_path for v in permit_service._active_vehicles(row)}


def test_whoever_was_added_while_word_was_open_stays_until_someone_decides(env, admin):
    permit = _permit(env)
    word_book_service.reopen_word_session(env, user=admin, book_id=permit.book_id)
    added = {"name": "خالد سالم", "uae_id": "784-1992-3", "role": "فني"}
    permit_service.update_permit(env, permit.id, PermitUpdate(people=[added]))

    _finish_in_word(env, permit, admin, lambda people, vehicles: None)  # The older letter.
    assert _state(env, permit)[0] == ["علي حسن", "سعيد عمر", "خالد سالم"]
    assert _changes(env, permit, admin) == {"people_removed": ["خالد سالم"]}

    # Nor does saving that letter once more decide it, or undo what was edited meanwhile.
    person = permit_service.get_permit(env, permit.id).people[0]
    person.role = "لحام"
    env.commit()
    _edit_in_word(env, permit, admin, lambda people, vehicles: None)
    row = permit_service.get_permit(env, permit.id)
    assert [p.name for p in row.people if p.removed_at is None][-1] == "خالد سالم"
    assert row.people[0].role == "لحام"
    assert _changes(env, permit, admin)["people_changed"] == [
        {
            "old": "علي حسن · 784-1990-1 · مصر · لحام",
            "new": "علي حسن · 784-1990-1 · مصر · كهربائي",
        }
    ]


def test_a_letter_made_again_while_word_was_open_is_not_overruled(env, admin):
    permit = _permit(env)
    word_book_service.reopen_word_session(env, user=admin, book_id=permit.book_id)
    permit_service.regenerate_permit_book(env, permit)
    _finish_in_word(env, permit, admin, _add_two)
    assert _state(env, permit)[1] == ["12345"]
    assert _changes(env, permit, admin)["vehicles_added"] == ["67890"]


def _tracked(cell, text: str, tag: str) -> None:
    """Replace a cell's text as Word does with Track Changes on."""
    paragraph = cell.paragraphs[0]
    for run in paragraph.runs[1:]:
        run._r.getparent().remove(run._r)
    old = paragraph.runs[0]
    mark = OxmlElement("w:ins")
    new = deepcopy(old._r)
    new.find(qn("w:t")).text = text
    mark.append(new)
    old._r.addnext(mark)
    if tag == "replace":
        gone = OxmlElement("w:del")
        old._r.addprevious(gone)
        gone.append(old._r)
        old._r.find(qn("w:t")).tag = qn("w:delText")


def test_tracked_changes_are_read_as_if_accepted(env, admin):
    permit = _permit(env)

    def change(people, vehicles):
        _tracked(people.rows[2].cells[4], "لحام", "replace")

    _edit_in_word(env, permit, admin, change)
    row = permit_service.get_permit(env, permit.id)
    assert [p.role for p in permit_service._active_people(row)] == ["لحام", "سائق"]


def test_a_row_struck_out_with_tracked_changes_removes_nobody_yet(env, admin):
    permit = _permit(env)

    def change(people, vehicles):
        people.rows[3]._tr.get_or_add_trPr().append(OxmlElement("w:del"))

    _edit_in_word(env, permit, admin, change)
    assert _state(env, permit)[0] == ["علي حسن", "سعيد عمر"]
    assert "سعيد عمر" in _changes(env, permit, admin)["unread"][0]


@pytest.mark.parametrize("with_heading", [True, False])
def test_a_table_split_in_two_is_read_whole(env, admin, with_heading):
    permit = _permit(env)

    def change(people, vehicles):
        rest = deepcopy(people._tbl)
        people._tbl.addnext(rest)
        people._tbl.addnext(OxmlElement("w:p"))
        people._tbl.remove(people.rows[3]._tr)
        rows = rest.findall(qn("w:tr"))
        for row in [rows[2]] if with_heading else rows[:3]:
            rest.remove(row)

    _edit_in_word(env, permit, admin, change)
    assert _state(env, permit)[0] == ["علي حسن", "سعيد عمر"]
    assert _changes(env, permit, admin) == {}


def test_changed_headings_or_a_lost_table_are_reported_not_ignored(env, admin):
    permit = _permit(env)

    def rename(people, vehicles):
        people.rows[1].cells[2].text = "رقم الهوية الإماراتية"
        people._tbl.remove(people.rows[3]._tr)

    _edit_in_word(env, permit, admin, rename)
    assert _state(env, permit)[0] == ["علي حسن", "سعيد عمر"]
    assert _changes(env, permit, admin)["unread"]

    other = _permit(env)
    _edit_in_word(
        env, other, admin, lambda p, vehicles: vehicles._tbl.getparent().remove(vehicles._tbl)
    )
    assert _state(env, other)[1] == ["12345"]
    assert _changes(env, other, admin) == {"unread": ["الجدول الثاني: بيانات المركبات"]}


def test_a_total_line_a_repeated_heading_and_a_broken_row_are_nobody(env, admin):
    permit = _permit(env)

    def change(people, vehicles):
        people._tbl.append(deepcopy(people.rows[0]._tr))
        people._tbl.append(deepcopy(people.rows[1]._tr))
        _add_row(people, "", "", "", "", "")
        people.rows[-1].cells[0].merge(people.rows[-1].cells[4]).text = "العدد الإجمالي: 2"
        broken = deepcopy(vehicles.rows[-1]._tr)
        broken.remove(broken.findall(qn("w:tc"))[-1])
        vehicles._tbl.append(broken)

    _edit_in_word(env, permit, admin, change)
    assert _state(env, permit) == (["علي حسن", "سعيد عمر"], ["12345"])
    total, broken = _changes(env, permit, admin)["unread"]
    assert (total, "12345" in broken) == ("العدد الإجمالي: 2", True)


def test_someone_without_an_id_on_an_older_permit_does_not_block_the_rest(env, admin):
    permit = _permit(env)
    permit.people[1].uae_id = None
    env.commit()
    permit_service.regenerate_permit_book(env, permit)
    _edit_in_word(env, permit, admin, _add_two)
    assert _state(env, permit)[0] == ["علي حسن", "سعيد عمر", "خالد سالم"]
    assert _changes(env, permit, admin) == {}


def test_another_car_of_the_same_owner_does_not_take_the_scan(env, admin):
    permit = _permit(env)
    permit.vehicles[0].license_doc_path = "permits/1/12345.png"
    env.commit()

    def replace(people, vehicles):
        _fill(vehicles.rows[2], "99999", "دبي", "A", "777", "نيسان", "أبيض", "14/03/2027")

    _edit_in_word(env, permit, admin, replace)
    assert _changes(env, permit, admin) == {
        "vehicles_added": ["99999"],
        "vehicles_removed": ["12345"],
    }
    permit_letter_sync.apply_letter(env, permit.id, user=admin)
    assert _scans(env, permit) == {"99999": None}


@pytest.mark.parametrize("plate", ["99999", ""])
def test_a_car_with_other_details_is_another_car(env, admin, plate):
    """Same make, whether or not its plate is known: 12345 must not stay under its name."""
    permit = _permit(env)

    def replace(people, vehicles):
        _fill(vehicles.rows[2], plate, "", "", "999", "تويوتا", "أسود", "")

    _edit_in_word(env, permit, admin, replace)
    assert _changes(env, permit, admin)["vehicles_removed"] == ["12345"]
    assert _state(env, permit)[1] == ["12345"]


def test_plates_typed_in_another_order_keep_each_scan_with_its_car(env, admin):
    car = {"make_model": "هايلكس"}
    permit = _permit(env, vehicles=[{**car, "colour": "أبيض"}, {**car, "colour": "أحمر"}])
    for vehicle, scan in zip(permit.vehicles, ("white.png", "red.png"), strict=True):
        vehicle.license_doc_path = scan
    env.commit()

    def change(people, vehicles):
        vehicles.rows[2].cells[0].text, vehicles.rows[3].cells[0].text = "1", "2"
        vehicles._tbl.append(vehicles.rows[2]._tr)  # The white one moves last.

    _edit_in_word(env, permit, admin, change)
    assert _scans(env, permit) == {"1": "white.png", "2": "red.png"}


def test_another_table_is_not_more_people(env, admin):
    permit = _permit(env, vehicles=[])

    def change(people, vehicles):
        other = deepcopy(people._tbl)
        for row in other.findall(qn("w:tr"))[:2]:
            other.remove(row)
        people._tbl.addnext(other)
        people._tbl.addnext(OxmlElement("w:p"))
        table = type(people)(other, people._parent)
        _fill(table.rows[0], "م", "رقم اللوحة", "النوع", "اللون", "المالك")
        _fill(table.rows[1], "1", "55555", "نيسان", "أبيض", "علي")

    word_book_service.reopen_word_session(env, user=admin, book_id=permit.book_id)
    session = env.query(BookEditSession).filter_by(book_id=permit.book_id, state="active").one()
    letter = open_docx(session.working_path)
    change(letter.tables[1], None)
    letter.save(session.working_path)
    session.last_put_at = permit_service._utcnow()
    env.commit()
    word_book_service.finish_word_session(env, user=admin, book_id=permit.book_id)
    assert _state(env, permit)[0] == ["علي حسن", "سعيد عمر"]
    assert _changes(env, permit, admin)["unread"] == ["م · رقم اللوحة · النوع · اللون · المالك"]


def test_a_dash_is_not_an_id(env, admin):
    permit = _permit(env)

    def change(people, vehicles):
        people.rows[3].cells[2].text = "-"
        _add_row(people, "3", "خالد", "-", "مصر", "فني")

    _edit_in_word(env, permit, admin, change)
    assert _changes(env, permit, admin) == {"unread": ["خالد"]}
    row = permit_service.get_permit(env, permit.id)
    assert [p.uae_id for p in row.people] == [PERSON["uae_id"], OTHER["uae_id"]]


def test_a_plate_known_on_one_side_keeps_the_vehicle_and_its_scan(env, admin):
    crane = {"make_model": "رافعة", "colour": "أصفر"}
    typed, scanned = _permit(env, vehicles=[crane]), _permit(env, vehicles=[crane])
    for permit in (typed, scanned):
        permit.vehicles[0].license_doc_path = "permits/crane.png"
    env.commit()

    def type_plate(people, vehicles):
        vehicles.rows[2].cells[0].text = "5"

    _edit_in_word(env, typed, admin, type_plate)
    assert _scans(env, typed) == {"5": "permits/crane.png"}

    _edit_in_word(env, scanned, admin, lambda people, vehicles: None)
    scanned.vehicles[0].plate_no = "5"
    env.commit()
    assert _changes(env, scanned, admin) == {}


def test_vehicles_that_look_alike_are_kept_and_never_guessed(env, admin):
    crane = {"make_model": "رافعة"}
    permit = _permit(env, vehicles=[crane, crane])
    for number, vehicle in enumerate(permit.vehicles):
        vehicle.license_doc_path = f"permits/{number}.png"
    env.commit()
    kept = [v.id for v in permit.vehicles]

    def active() -> list[int]:
        row = permit_service.get_permit(env, permit.id)
        return [v.id for v in permit_service._active_vehicles(row)]

    _edit_in_word(env, permit, admin, lambda people, vehicles: None)
    assert active() == kept

    _edit_in_word(
        env, permit, admin, lambda p, vehicles: vehicles._tbl.remove(vehicles.rows[-1]._tr)
    )
    assert active() == kept
    assert _changes(env, permit, admin) == {"unread": ["رافعة"]}


def test_an_edit_sent_again_is_refused_and_adds_nothing_twice(env):
    permit = _permit(env)
    edit: dict[str, Any] = {"vehicles": [{"make_model": "رافعة"}]}
    for _ in range(2):
        read = permit_service.to_read(permit).model_dump(mode="json")
        seen = read["updated_at"] or read["created_at"]
        payload = PermitUpdate(**edit, seen_at=seen)
        permit_service.update_permit(env, permit.id, payload)
        with pytest.raises(ConflictError, match="changed or saved meanwhile"):
            permit_service.update_permit(env, permit.id, payload)
        env.expire_all()
    assert _state(env, permit)[1] == ["12345", None, None]


def test_a_scan_is_not_attached_to_an_entry_that_changed_since(env, monkeypatch):
    permit = _permit(env)
    person, car = permit.people[0], permit.vehicles[0]
    monkeypatch.setattr(permit_service, "_store_entity_file", lambda *a: "permits/x.png")
    seen = permit.updated_at or permit.created_at
    changed = PermitUpdate(vehicles=[{"id": car.id, "plate_no": "99999"}], seen_at=seen)
    permit_service.update_permit(env, permit.id, changed)
    for attach, entry in (
        (permit_service.attach_person_document, person),
        (permit_service.attach_vehicle_document, car),
    ):
        with pytest.raises(ConflictError, match="changed or saved meanwhile"):
            attach(env, permit.id, entry.id, "x.png", b"x", fill=False, seen_at=seen)
        now = permit_service.to_read(permit_service.get_permit(env, permit.id)).updated_at
        attach(env, permit.id, entry.id, "x.png", b"x", fill=False, seen_at=now)


def test_an_edit_whose_letter_fails_is_answered_as_saved(env, admin, monkeypatch):
    permit = _permit(env)

    def fail(*_: Any, **__: Any) -> None:
        raise RuntimeError("Word is closed")

    monkeypatch.setattr(permit_service, "regenerate_letter_book", fail)
    payload = PermitUpdate(company="NEW", people=[{**OTHER, "name": "خالد", "uae_id": "784-7"}])
    saved = update_permit(permit.id, payload, env, admin).model_dump(mode="json")
    assert (saved["company"], saved["people"][-1]["name"]) == ("NEW", "خالد")
    assert saved["letter_error"]["code"] == "PERMIT_LETTER_FAILED"


def test_a_scan_the_form_has_read_is_only_attached(env, monkeypatch):
    permit = _permit(env, vehicles=[{**CAR, "colour": None}])
    book = env.get(Book, permit.book_id)
    book.approval_state = "approved"
    env.commit()
    monkeypatch.setattr(permit_service, "_store_entity_file", lambda *a: "permits/l.png")
    monkeypatch.setattr(
        permit_service, "scan_vehicle_licence", lambda data: VehicleLicenceScan(colour="أحمر")
    )
    permit_service.attach_vehicle_document(
        env, permit.id, permit.vehicles[0].id, "l.png", b"x", fill=False
    )
    env.expire_all()
    vehicle = permit_service.get_permit(env, permit.id).vehicles[0]
    assert (vehicle.license_doc_path, vehicle.colour) == ("permits/l.png", None)
    assert (book.approval_state, len(book.versions)) == ("approved", 1)


@pytest.mark.parametrize(
    "payload",
    [
        {"people": [{"name": "عمر", "uae_id": PERSON["uae_id"], "role": "فني"}]},
        {"people": [{"name": n, "uae_id": "784-9", "role": "فني"} for n in ("خالد", "عمر")]},
        {"vehicles": [{**CAR, "colour": "أسود"}]},
    ],
)
def test_a_number_already_on_the_permit_does_not_overwrite_whoever_has_it(env, payload):
    permit = _permit(env)
    with pytest.raises(ValidationFailedError, match="already on the permit"):
        permit_service.update_permit(env, permit.id, PermitUpdate(**payload))
    env.rollback()
    assert _state(env, permit) == (["علي حسن", "سعيد عمر"], ["12345"])
    assert permit_service.get_permit(env, permit.id).vehicles[0].colour == CAR["colour"]


def _scanned(db, permit) -> dict[str, tuple[str | None, str | None]]:
    row = permit_service.get_permit(db, permit.id)
    return {p.name: (p.uae_id, p.id_doc_path) for p in permit_service._active_people(row)}


def test_someone_typed_over_a_row_waits_and_the_old_number_stays_in_the_history(env, admin):
    permit = _permit(env)

    def change(people, vehicles):
        _fill(people.rows[2], "1", "علي حسن", "784-2000-5", "مصر", "طباخ")
        vehicles.rows[2].cells[0].text = "99999"

    _edit_in_word(env, permit, admin, change)
    assert _state(env, permit)[1] == ["12345"]
    replaced = _changes(env, permit, admin)["replaced"]
    assert [r["old"].split(" · ")[:2] for r in replaced] == [
        ["علي حسن", "784-1990-1"],
        ["12345", "دبي"],
    ]
    permit_letter_sync.apply_letter(env, permit.id, user=admin)
    entry = env.query(AuditLog).filter_by(action="permit.updated_from_letter").one()
    assert "784-1990-1" in entry.payload and "12345" in entry.payload


def test_ids_swapped_between_two_people_keep_each_card_with_its_holder(env, admin):
    permit = _permit(env)
    for person, card in zip(permit.people, ("ali.png", "saeed.png"), strict=True):
        person.id_doc_path = card
    env.commit()
    before = _scanned(env, permit)

    def swap(people, vehicles):
        first, second = people.rows[2].cells[2], people.rows[3].cells[2]
        first.text, second.text = second.text, first.text

    _edit_in_word(env, permit, admin, swap)
    assert _scanned(env, permit) == before
    permit_letter_sync.apply_letter(env, permit.id, user=admin)
    assert _scanned(env, permit) == {
        "علي حسن": (OTHER["uae_id"], "ali.png"),
        "سعيد عمر": (PERSON["uae_id"], "saeed.png"),
    }


def test_a_repeated_id_never_hands_over_whoever_has_it(env, admin):
    permit = _permit(env)

    def change(people, vehicles):
        new = deepcopy(people.rows[2]._tr)
        people.rows[2]._tr.addprevious(new)
        _fill(people.rows[2], "1", "خالد", PERSON["uae_id"], "مصر", "فني")

    _edit_in_word(env, permit, admin, change)
    assert _changes(env, permit, admin) == {"unread": ["خالد"]}
    permit_letter_sync.apply_letter(env, permit.id, user=admin)
    assert _state(env, permit)[0] == ["علي حسن", "سعيد عمر"]


def test_only_the_changes_that_were_shown_are_applied(env, admin):
    permit = _permit(env)
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(permit_letter_sync, "after_word_save", lambda *a, **k: None)
        _edit_in_word(env, permit, admin, _add_two)
        row = permit_service.get_permit(env, permit.id)
        seen = permit_letter_sync.letter_changes(env, row, user=admin).token
        _edit_in_word(env, permit, admin, lambda p, vehicles: p._tbl.remove(p.rows[3]._tr))
    with pytest.raises(ConflictError):
        permit_letter_sync.apply_letter(env, permit.id, user=admin, token=seen)
    assert _state(env, permit) == (["علي حسن", "سعيد عمر"], ["12345"])
    now = permit_letter_sync.letter_changes(env, row, user=admin)
    assert now.people_removed == ["سعيد عمر"]
    permit_letter_sync.apply_letter(env, permit.id, user=admin, token=now.token)
    assert _state(env, permit) == (["علي حسن", "خالد سالم"], ["12345", "67890"])


def test_two_people_of_one_name_are_told_apart_by_their_ids(env, admin):
    permit = _permit(env, people=[PERSON, {**OTHER, "name": PERSON["name"]}])

    def change(people, vehicles):
        people.rows[3].cells[4].text = "لحام"

    _edit_in_word(env, permit, admin, change)
    row = permit_service.get_permit(env, permit.id)
    assert [(p.uae_id, p.role) for p in row.people] == [
        (PERSON["uae_id"], PERSON["role"]),
        (OTHER["uae_id"], "لحام"),
    ]


@pytest.mark.parametrize(("nationality", "waits"), [("مصر", False), ("سوريا", True)])
def test_a_missing_id_is_filled_in_unless_it_may_be_a_namesake(env, admin, nationality, waits):
    permit = _permit(env)
    permit.people[0].uae_id = None
    env.commit()
    permit_service.regenerate_permit_book(env, permit)

    def change(people, vehicles):
        _fill(people.rows[2], "1", PERSON["name"], "784-2001-9", nationality, PERSON["role"])

    _edit_in_word(env, permit, admin, change)
    assert bool(_changes(env, permit, admin)) == waits
    assert _scanned(env, permit)[PERSON["name"]][0] == (None if waits else "784-2001-9")


def test_a_renamed_heading_loses_nothing_silently(env, admin):
    permit = _permit(env)

    def change(people, vehicles):
        people.rows[1].cells[4].text = "الوظيفة"
        _add_row(people, "3", "خالد", "784-1992-3", "مصر", "فني")

    _edit_in_word(env, permit, admin, change)
    assert _state(env, permit)[0] == ["علي حسن", "سعيد عمر"]
    assert _changes(env, permit, admin)["unread"] == ["الوظيفة"]
    # Asked for, it still takes nobody without the job that could not be read.
    permit_letter_sync.apply_letter(env, permit.id, user=admin)
    assert _state(env, permit)[0] == ["علي حسن", "سعيد عمر"]


@pytest.mark.parametrize("colour", ["أبيض", None])
def test_plates_swapped_between_two_cars_wait_for_a_person(env, admin, colour):
    other = {**CAR, "plate_no": "67890", "make_model": "نيسان", "traffic_no": "888"}
    permit = _permit(env, vehicles=[CAR, other])

    def swap(people, vehicles):
        first, second = vehicles.rows[2].cells[0], vehicles.rows[3].cells[0]
        first.text, second.text = second.text, first.text

    for car, licence in zip(permit.vehicles, ("toyota.png", "nissan.png"), strict=True):
        car.license_doc_path = licence
        car.colour = colour
    env.commit()
    permit_service.regenerate_permit_book(env, permit)

    def cars() -> list[tuple[str | None, ...]]:
        env.expire_all()
        row = permit_service.get_permit(env, permit.id)
        return [(v.plate_no, v.make_model, v.license_doc_path) for v in row.vehicles]

    before = [("12345", "تويوتا", "toyota.png"), ("67890", "نيسان", "nissan.png")]
    _edit_in_word(env, permit, admin, swap)
    assert cars() == before
    changes = _changes(env, permit, admin)
    permit_letter_sync.apply_letter(env, permit.id, user=admin)
    if colour:
        assert len(changes["replaced"]) == 2
        # Each licence stays with its car, whose plate is now the other one.
        assert cars() == [("67890", "تويوتا", "toyota.png"), ("12345", "نيسان", "nissan.png")]
    else:
        # Cars that are not described in full may be others, so nothing is taken.
        assert changes == {"unread": ["67890", "12345"]}
        assert cars() == before


def test_two_new_rows_with_one_id_both_wait(env, admin):
    permit = _permit(env)

    def change(people, vehicles):
        _add_row(people, "3", "خالد", "784-1992-3", "مصر", "فني")
        _add_row(people, "4", "عمر", "784-1992-3", "مصر", "فني")

    _edit_in_word(env, permit, admin, change)
    assert _changes(env, permit, admin) == {"unread": ["خالد", "عمر"]}
    assert _state(env, permit)[0] == ["علي حسن", "سعيد عمر"]


def test_an_edit_cannot_give_someone_the_number_of_another(env):
    permit = _permit(env, vehicles=[CAR, {**CAR, "plate_no": "67890"}])
    _ali, saeed = permit.people
    car = permit.vehicles[1]
    for payload in (
        PermitUpdate(people=[{"id": saeed.id, **OTHER, "uae_id": "784 1990 1"}]),
        PermitUpdate(people=[{**OTHER, "name": "خالد", "uae_id": "٧٨٤-١٩٩٠-١"}]),  # noqa: RUF001
        PermitUpdate(vehicles=[{"id": car.id, "plate_no": CAR["plate_no"]}]),
    ):
        with pytest.raises(ValidationFailedError, match="already on the permit"):
            permit_service.update_permit(env, permit.id, payload)
        env.rollback()
    # A number that an older permit has twice does not stop an unrelated edit.
    saeed.uae_id = PERSON["uae_id"]
    env.commit()
    payload = PermitUpdate(people=[{"id": saeed.id, **OTHER, "uae_id": PERSON["uae_id"]}])
    permit_service.update_permit(env, permit.id, payload)


def test_a_repeated_id_column_loses_nothing_silently(env, admin):
    permit = _permit(env)

    def change(people, vehicles):
        people.rows[1].cells[4].text = people.rows[1].cells[2].text
        _add_row(people, "3", "خالد", "784-1992-3", "مصر", "784-1992-4")

    _edit_in_word(env, permit, admin, change)
    assert _state(env, permit)[0] == ["علي حسن", "سعيد عمر"]
    assert _changes(env, permit, admin)["unread"]
    permit_letter_sync.apply_letter(env, permit.id, user=admin)
    assert _state(env, permit)[0] == ["علي حسن", "سعيد عمر"]


def test_a_letter_cannot_give_two_people_one_id(env, admin):
    permit = _permit(env)

    def change(people, vehicles):
        people.rows[3].cells[2].text = PERSON["uae_id"]

    _edit_in_word(env, permit, admin, change)
    with pytest.raises(ValidationFailedError, match="already on the permit"):
        permit_letter_sync.apply_letter(env, permit.id, user=admin)
    env.rollback()
    assert [p.uae_id for p in permit.people] == [PERSON["uae_id"], OTHER["uae_id"]]


def test_a_letter_is_read_only_by_someone_who_may_open_its_current_paper(env, admin, monkeypatch):
    permit = _permit(env)
    with monkeypatch.context() as patch:
        patch.setattr(permit_letter_sync, "after_word_save", lambda *a, **k: None)
        _edit_in_word(env, permit, admin, _add_two)
    editor = _user(env, "manager")
    for capability, effect in (("permits.edit", "grant"), ("books.view", "deny")):
        env.add(UserPermission(user_id=editor.id, capability=capability, effect=effect))
    env.commit()
    shown = permit_letter_sync.letter_changes(env, permit, user=admin).token

    assert _changes(env, permit, editor) == {}
    with pytest.raises(ConflictError):
        permit_letter_sync.apply_letter(env, permit.id, user=editor, token=shown)
    permit_letter_sync.apply_letter(env, permit.id, user=editor)
    assert _state(env, permit)[0] == ["علي حسن", "سعيد عمر"]

    # Whoever the current paper was sent to may read it. An older revision is not enough.
    versions = env.get(Book, permit.book_id).versions
    access = BookRevisionAccess(
        version_id=versions[0].id,
        user_id=editor.id,
        kind="reviewer",
        state="approved",
        decided_at=permit_service._utcnow(),
    )
    env.add(access)
    env.commit()
    assert _changes(env, permit, editor) == {}
    access.version_id = versions[-1].id
    env.commit()
    assert _changes(env, permit, editor)["people_added"] == ["خالد سالم"]


def test_an_edit_made_on_a_permit_never_edited_is_not_repeated(env):
    permit = _permit(env)
    assert permit.updated_at is None
    payload = PermitUpdate(vehicles=[{"make_model": "رافعة"}], seen_at=None)
    permit_service.update_permit(env, permit.id, payload)
    with pytest.raises(ConflictError):
        permit_service.update_permit(env, permit.id, payload)
    assert _state(env, permit)[1] == ["12345", None]


def test_an_edit_of_a_name_keeps_the_other_details(env):
    permit = _permit(env)
    edit = PermitUpdate(people=[{"id": permit.people[0].id, "name": "علي حسين"}])
    person = permit_service.update_permit(env, permit.id, edit).people[0]
    assert (person.name, person.uae_id, person.nationality, person.role) == (
        "علي حسين",
        PERSON["uae_id"],
        PERSON["nationality"],
        PERSON["role"],
    )


@pytest.mark.parametrize(
    ("changes", "kept"),
    [
        ({"make_model": "نيسان"}, True),  # Another car under the same plate, or a mistake.
        ({"make_model": "نيسان", "traffic_no": "888", "colour": "أسود"}, True),
        ({"traffic_no": "888", "colour": "أسود"}, True),
        ({"traffic_no": "888"}, False),
        ({"make_model": "تويوتا هايلكس"}, False),
        ({"colour": "أسود"}, False),
        ({"reg_expiry": "2028-01-31"}, False),
    ],
)
def test_update_never_gives_a_scan_to_another_car_of_the_same_plate(env, admin, changes, kept):
    permit = _permit(env)
    permit.vehicles[0].license_doc_path = "toyota.png"
    env.commit()

    def change(people, vehicles):
        car = {**CAR, **changes}
        _fill(vehicles.rows[2], *(car[name] for name in CAR))
        _add_row(people, "3", "خالد سالم", "784-1992-3", "باكستان", "فني")

    _edit_in_word(env, permit, admin, change)
    changed = _changes(env, permit, admin)
    permit_letter_sync.apply_letter(env, permit.id, user=admin)
    env.expire_all()
    (car,) = permit_service._active_vehicles(permit_service.get_permit(env, permit.id))
    now = {name: str(getattr(car, name)) for name in CAR}
    assert car.license_doc_path == "toyota.png"
    assert now == (CAR if kept else {**CAR, **changes})
    if kept:
        assert changed["unread"] == ["12345"]
        assert "replaced" not in changed
    assert "خالد سالم" in _state(env, permit)[0]


def _with_cards(env, permit) -> None:
    permit.people[0].id_doc_path = "ali.png"
    permit.vehicles[0].license_doc_path = "toyota.png"
    env.commit()


def test_a_namesake_typed_over_someone_does_not_get_his_card(env, admin):
    permit = _permit(env)
    _with_cards(env, permit)

    def change(people, vehicles):
        _fill(people.rows[2], "1", "علي حسن", "784-2000-5", "سوريا", "طباخ")

    _edit_in_word(env, permit, admin, change)
    assert _changes(env, permit, admin) == {"unread": ["علي حسن"]}
    permit_letter_sync.apply_letter(env, permit.id, user=admin)
    assert _scanned(env, permit)["علي حسن"] == (PERSON["uae_id"], "ali.png")


def test_nobody_is_replaced_while_a_row_cannot_be_read(env, admin):
    permit = _permit(env)
    _with_cards(env, permit)

    def change(people, vehicles):
        # Each unread row is still on the paper, beside another entry much like it.
        _add_row(people, "3", "علي حسن", "784-2000-5", "مصر", "كهربائي")
        cells = people.rows[2]._tr.findall(qn("w:tc"))
        people.rows[2]._tr.remove(cells[-1])
        _add_row(vehicles, "99999", *(CAR[name] for name in list(CAR)[1:]))
        vehicles.rows[2].cells[6].text = "2027/03"

    _edit_in_word(env, permit, admin, change)
    changes = _changes(env, permit, admin)
    assert changes.keys() == {"unread"} and len(changes["unread"]) == 4
    permit_letter_sync.apply_letter(env, permit.id, user=admin)
    assert _scanned(env, permit)["علي حسن"] == (PERSON["uae_id"], "ali.png")
    (car,) = permit_service._active_vehicles(permit_service.get_permit(env, permit.id))
    assert (car.plate_no, car.license_doc_path) == ("12345", "toyota.png")


def test_a_plate_is_never_on_two_cars_when_one_lacks_its_emirate(env, admin):
    red = {"make_model": "تويوتا", "colour": "أحمر", "traffic_no": "555"}
    permit = _permit(env, vehicles=[CAR, red])

    def move_plate(people, vehicles):
        vehicles.rows[2].cells[0].text = ""
        vehicles.rows[3].cells[0].text = CAR["plate_no"]

    _edit_in_word(env, permit, admin, move_plate)
    assert _state(env, permit)[1] == [CAR["plate_no"], None]
    assert _changes(env, permit, admin)
    with pytest.raises(ValidationFailedError, match="already on the permit"):
        permit_letter_sync.apply_letter(env, permit.id, user=admin)
    env.rollback()
    # The same plate number of another emirate is another plate.
    other = PermitUpdate(vehicles=[{"plate_no": CAR["plate_no"], "plate_emirate": "عجمان"}])
    permit_service.update_permit(env, permit.id, other)


def test_an_entry_without_a_number_is_not_taken_over_while_its_row_cannot_be_read(env, admin):
    permit = _permit(env, vehicles=[{"make_model": "رافعة", "reg_expiry": "2027-03-14"}])
    permit.people[0].uae_id = None
    _with_cards(env, permit)
    permit_service.regenerate_permit_book(env, permit)

    def change(people, vehicles):
        _add_row(people, "3", "علي حسن", "784-2000-5", "مصر", "كهربائي")
        cells = people.rows[2]._tr.findall(qn("w:tc"))
        people.rows[2]._tr.remove(cells[-1])
        _add_row(vehicles, "777", "", "", "", "رافعة", "", "2027/03/14")
        vehicles.rows[2].cells[6].text = "2027/03"

    _edit_in_word(env, permit, admin, change)
    permit_letter_sync.apply_letter(env, permit.id, user=admin)
    assert _scanned(env, permit)["علي حسن"] == (None, "ali.png")
    (crane,) = permit_service._active_vehicles(permit_service.get_permit(env, permit.id))
    assert (crane.plate_no, crane.license_doc_path) == (None, "toyota.png")


@pytest.mark.parametrize("expiry", [None, "2028/01/31"])
@pytest.mark.parametrize("make", ["تويوتا", None])
def test_swapped_plates_with_other_corrections_move_no_licence(env, admin, make, expiry):
    white = {**CAR, "make_model": make}
    black = {**white, "plate_no": "67890", "colour": "أسود"}
    permit = _permit(env, vehicles=[white, black])
    for car, licence in zip(permit.vehicles, ("white.png", "black.png"), strict=True):
        car.license_doc_path = licence
    env.commit()

    def swap(people, vehicles):
        for row, plate in zip(vehicles.rows[2:], ("67890", "12345"), strict=True):
            row.cells[0].text = plate
            if expiry:
                row.cells[6].text = expiry

    _edit_in_word(env, permit, admin, swap)
    permit_letter_sync.apply_letter(env, permit.id, user=admin)
    env.expire_all()
    cars = permit_service._active_vehicles(permit_service.get_permit(env, permit.id))
    assert {(v.colour, v.license_doc_path) for v in cars} == {
        ("أبيض", "white.png"),
        ("أسود", "black.png"),
    }
    assert len({v.plate_no for v in cars}) == 2


def test_one_make_is_not_another_whose_name_contains_it(env, admin):
    permit = _permit(env, vehicles=[{**CAR, "make_model": "MG"}])
    _with_cards(env, permit)

    def change(people, vehicles):
        vehicles.rows[2].cells[4].text = "Mercedes-AMG"

    _edit_in_word(env, permit, admin, change)
    permit_letter_sync.apply_letter(env, permit.id, user=admin)
    (car,) = permit_service._active_vehicles(permit_service.get_permit(env, permit.id))
    assert (car.make_model, car.license_doc_path) == ("MG", "toyota.png")


def test_someone_new_without_an_id_does_not_become_an_unread_namesake(env, admin):
    permit = _permit(env)
    _with_cards(env, permit)

    def change(people, vehicles):
        _add_row(people, "3", "علي حسن", "", "سوريا", "طباخ")
        cells = people.rows[2]._tr.findall(qn("w:tc"))
        people.rows[2]._tr.remove(cells[-1])

    _edit_in_word(env, permit, admin, change)
    permit_letter_sync.apply_letter(env, permit.id, user=admin)
    person = permit_service.get_permit(env, permit.id).people[0]
    assert (person.uae_id, person.nationality, person.id_doc_path) == (
        PERSON["uae_id"],
        PERSON["nationality"],
        "ali.png",
    )


def test_a_second_number_heading_is_not_taken_for_the_row_number(env, admin):
    permit = _permit(env)

    def change(people, vehicles):
        people.rows[1].cells[4].text = "م"
        _add_row(people, "3", "خالد", "784-1992-3", "مصر", "فني")

    _edit_in_word(env, permit, admin, change)
    assert _changes(env, permit, admin) == {"unread": ["م"]}


def test_a_plate_is_the_same_however_it_is_written(env):
    permit = _permit(env, vehicles=[{**CAR, "plate_no": "1"}, {**CAR, "plate_emirate": "عجمان"}])
    same = PermitUpdate(vehicles=[{"plate_no": "١", "plate_emirate": "Dubai"}])  # noqa: RUF001
    second = permit.vehicles[1]
    second.plate_no = "1"
    env.commit()
    with pytest.raises(ValidationFailedError, match="already on the permit"):
        permit_service.update_permit(env, permit.id, same)
    env.rollback()
    with pytest.raises(ValidationFailedError, match="already on the permit"):
        change = PermitVehicleUpdate(plate_emirate="دبي")
        permit_service.update_vehicle(env, permit.id, second.id, change)
    env.rollback()


def test_the_paper_of_a_permit_that_moved_does_not_open_the_way_for_its_scans(env, monkeypatch):
    permit = _permit(env)
    seen = permit.created_at
    monkeypatch.setattr(permit_service, "_check_size", lambda data: None)
    edit = PermitUpdate(people=[{"id": permit.people[0].id, "name": "عمر"}])
    permit_service.update_permit(env, permit.id, edit)
    with pytest.raises(ConflictError):
        permit_service.attach_document(env, permit.id, "p.pdf", b"x", seen_at=seen)
    assert permit_service.get_permit(env, permit.id).document_path is None


@pytest.mark.parametrize("make", ["تويوتا", None])
@pytest.mark.parametrize(
    ("first", "second", "typed"),
    [
        ({}, {}, {3: ""}),
        ({}, {}, {6: ""}),
        ({"reg_expiry": None}, {"reg_expiry": None}, {6: "2028/01/31"}),
        ({"traffic_no": None}, {"traffic_no": None}, {3: "999"}),
        ({"reg_expiry": None}, {}, {6: "2028/01/31"}),
        ({"colour": None}, {}, {}),
        ({}, {"traffic_no": "888", "colour": "أبيض"}, {6: "2028/01/31"}),
        ({}, {"traffic_no": "888", "colour": "أبيض"}, {5: "أخضر"}),
    ],
)
def test_no_swap_of_plates_crosses_two_licences(env, admin, make, first, second, typed):
    base = {**CAR, "make_model": make}
    cars = [{**base, **first}, {**base, "plate_no": "67890", "colour": "أحمر", **second}]
    permit = _permit(env, vehicles=cars)
    for car, licence in zip(permit.vehicles, ("first.png", "second.png"), strict=True):
        car.license_doc_path = licence
    env.commit()

    def swap(people, vehicles):
        for row, plate in zip(vehicles.rows[2:], ("67890", "12345"), strict=True):
            row.cells[0].text = plate
            for index, text in typed.items():
                row.cells[index].text = text

    _edit_in_word(env, permit, admin, swap)
    permit_letter_sync.apply_letter(env, permit.id, user=admin)
    env.expire_all()
    now = permit_service._active_vehicles(permit_service.get_permit(env, permit.id))
    # Either nothing was taken, or each car got its new plate and kept its licence.
    for car, was in zip(now, cars, strict=True):
        assert (car.colour, car.traffic_no) == (was["colour"], was["traffic_no"])
    assert [v.license_doc_path for v in now] == ["first.png", "second.png"]
    assert {v.plate_no for v in now} == {"12345", "67890"}


@pytest.mark.parametrize("colour", ["أبيض", None])
def test_swapped_plates_of_twins_do_not_exchange_their_expiry_dates(env, admin, colour):
    twin = {**CAR, "colour": colour}
    dates = [CAR["reg_expiry"], "2027-08-27"]
    permit = _permit(env, vehicles=[twin, {**twin, "plate_no": "67890", "reg_expiry": dates[1]}])

    def swap(people, vehicles):
        for row, plate in zip(vehicles.rows[2:], ("67890", "12345"), strict=True):
            row.cells[0].text = plate

    def expiries() -> list[str]:
        env.expire_all()
        row = permit_service.get_permit(env, permit.id)
        return [str(v.reg_expiry) for v in row.vehicles]

    _edit_in_word(env, permit, admin, swap)
    assert expiries() == dates
    assert _changes(env, permit, admin)
    permit_letter_sync.apply_letter(env, permit.id, user=admin)
    assert expiries() == dates


def test_twins_are_renewed_to_one_date_letter_by_letter(env, admin):
    plates = ("12345", "67890", "555")
    permit = _permit(env, vehicles=[{**CAR, "plate_no": plate} for plate in plates])
    for renewed in range(1, 4):

        def renew(people, vehicles, renewed=renewed):
            vehicles.rows[1 + renewed].cells[6].text = "2028/03/14"

        _edit_in_word(env, permit, admin, renew)  # Applies by itself: nobody is asked.
        env.expire_all()
        cars = permit_service.get_permit(env, permit.id).vehicles
        assert [str(v.reg_expiry) for v in cars] == ["2028-03-14"] * renewed + [
            CAR["reg_expiry"]
        ] * (3 - renewed)


def test_no_entry_ever_takes_over_what_describes_another_car():
    """Each pair of cars, with their plates swapped and cells left blank, filled in or
    renewed. In the pairs that are taken, no entry gets the colour or owner of the other."""
    details = [
        {"make_model": "Toyota", "colour": colour, "traffic_no": owner, "reg_expiry": expiry}
        for colour, owner, expiry in product(
            ("white", "red", None), ("7", "8", None), ("2027", None)
        )
    ]
    typed: list[dict[str, str | None]] = [
        {},
        {"traffic_no": None},
        {"colour": None},
        {"reg_expiry": "2028"},
        {"traffic_no": None, "reg_expiry": "2028"},
        {"make_model": "Toyota Hilux"},
    ]
    taken = 0
    for cars, (first, second) in product(combinations(details, 2), product(typed, repeat=2)):
        entries = [PermitVehicle(plate_no=n, **car) for n, car in zip("12", cars, strict=True)]
        rows = [{"plate_no": "2", **cars[0], **first}, {"plate_no": "1", **cars[1], **second}]
        letter = LetterRoster(people=[], vehicles=rows)
        plan = permit_letter_sync._plan(Permit(vehicles=entries, people=[]), letter)
        for entry, row in plan.vehicles.pairs:
            taken += 1
            if row is not rows[entries.index(entry)]:
                changed = permit_letter_sync._differences(entry, row).keys()
                assert not changed & {"colour", "traffic_no"}, (cars, first, second)
    assert taken > 1000


def test_an_ordinary_correction_beside_a_similar_car_is_still_taken(env, admin):
    twin = {**CAR, "plate_no": "67890"}
    truck = {**CAR, "plate_no": "555", "make_model": "مان", "colour": "أحمر"}
    permit = _permit(env, vehicles=[CAR, twin, truck])

    def change(people, vehicles):
        vehicles.rows[2].cells[6].text = "2028/01/31"  # A renewed licence.
        vehicles.rows[4].cells[5].text = "أخضر"

    _edit_in_word(env, permit, admin, change)
    permit_letter_sync.apply_letter(env, permit.id, user=admin)
    env.expire_all()
    first, second, third = permit_service.get_permit(env, permit.id).vehicles
    assert [str(v.reg_expiry) for v in (first, second)] == ["2028-01-31", CAR["reg_expiry"]]
    assert third.colour == "أخضر"


def test_two_plates_of_an_older_permit_get_their_emirates_one_after_the_other(env):
    permit = _permit(env, vehicles=[{"plate_no": "5", "make_model": "أ"}, CAR])
    first, second = permit.vehicles
    second.plate_no, second.plate_emirate, second.plate_category = "5", None, None
    env.commit()

    def give(vehicle, emirate):
        change = PermitVehicleUpdate(plate_emirate=emirate)
        permit_service.update_vehicle(env, permit.id, vehicle.id, change)

    give(first, "دبي")
    with pytest.raises(ValidationFailedError, match="already on the permit"):
        give(second, "دبي")
    env.rollback()
    give(second, "عجمان")
    assert (first.plate_emirate, second.plate_emirate) == ("دبي", "عجمان")
