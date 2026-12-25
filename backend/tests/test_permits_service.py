"""Service-level tests for the security-permit register (feature 2026-07)."""

from __future__ import annotations

import json
from datetime import date, datetime, time, timedelta

import pytest

from app.api.errors import NotFoundError, ValidationFailedError
from app.api.v1 import permits
from app.core.clock import ORGANIZATION_TIMEZONE, organization_today
from app.db.models import AuditLog, BookCategory, Permit
from app.schemas.permit import (
    PermitCreate,
    PermitPersonCreate,
    PermitUpdate,
    PermitValidityPeriod,
    PermitVehicleCreate,
    PermitVehicleUpdate,
    PermitVisitCreate,
)
from app.services import document_service
from app.services import permit_service as svc

TODAY = organization_today()


@pytest.fixture(autouse=True)
def _permit_docgen(db_session, tmp_path, monkeypatch):
    """Stub document_service so create_permit (which now generates a book) works
    in the test env without Word COM or a real data dir."""
    from app.config import Settings

    monkeypatch.setattr(
        document_service, "get_settings", lambda: Settings(data_dir=tmp_path / "data")
    )
    monkeypatch.setattr(document_service, "convert_docx_to_pdf", lambda p: None)
    if db_session.get(BookCategory, "GS") is None:
        db_session.add(BookCategory(id="GS", prefix="GS"))
        db_session.commit()


def _person(name, uae_id="784-1000-1000000-1", **kw):
    return PermitPersonCreate(name=name, uae_id=uae_id, role=kw.pop("role", "Electrician"), **kw)


def _mk(db, **over):
    # A permit requires ≥1 person (with a UAE ID), so default to one.
    start = over.pop("start_date", TODAY)
    end = over.pop("end_date", None)
    validity = over.pop("validity", None)
    if validity is None:
        end = end or start + timedelta(days=30)
        validity = {"value": (end - start).days + 1, "unit": "day"}
    payload = PermitCreate(
        company=over.pop("company", "Acme Contracting"),
        access_areas=over.pop(
            "access_areas",
            {"al_wathba_1": ["green"], "al_wathba_2": [], "work_residence": False},
        ),
        start_date=start,
        validity=validity,
        purpose=over.pop("purpose", None),
        people=over.pop("people", [_person("Worker")]),
    )
    return svc.create_permit(db, payload, actor="tester@x.ae")


def test_create_stamps_permit_no_and_defaults(db_session):
    row = _mk(db_session)
    assert row.permit_no == f"PMT-{row.id:04d}"
    assert row.status == "active"
    read = svc.to_read(row)
    assert read.duration_days == 31
    assert read.derived_status == "active"
    assert read.people_count == 1  # the default person


def test_create_persists_access_and_derives_zone_union(db_session):
    row = _mk(
        db_session,
        access_areas={
            "al_wathba_1": ["green", "red", "green"],
            "al_wathba_2": ["green"],
            "work_residence": True,
        },
    )
    read = svc.to_read(row)
    assert read.access_areas is not None
    assert read.access_areas.al_wathba_1 == ["green", "red"]
    assert read.access_areas.al_wathba_2 == ["green"]
    assert read.zones == ["green", "red", "work_residence"]


def test_update_replaces_access_and_recomputes_union(db_session):
    row = _mk(db_session)
    updated = svc.update_permit(
        db_session,
        row.id,
        PermitUpdate(
            access_areas={
                "al_wathba_1": [],
                "al_wathba_2": ["red"],
                "work_residence": False,
            }
        ),
    )
    assert updated.access_areas == {
        "al_wathba_1": [],
        "al_wathba_2": ["red"],
        "work_residence": False,
    }
    assert updated.zones == ["red"]


def test_legacy_permit_keeps_flat_zones_and_null_access(db_session):
    row = Permit(
        company="Legacy",
        zones=["green", "work_residence"],
        access_areas=None,
        start_date=TODAY,
        validity_value=11,
        validity_unit="day",
        end_date=TODAY + timedelta(days=10),
    )
    db_session.add(row)
    db_session.commit()
    read = svc.to_read(row)
    assert read.access_areas is None
    assert read.zones == ["green", "work_residence"]
    assert read.book_id is None


def test_create_requires_at_least_one_person(db_session):
    with pytest.raises(ValidationFailedError):
        svc.create_permit(
            db_session,
            PermitCreate(
                company="X",
                access_areas={"al_wathba_1": ["green"], "al_wathba_2": [], "work_residence": False},
                start_date=TODAY,
                validity={"value": 6, "unit": "day"},
                people=[],
            ),
        )


def test_vehicle_plate_is_optional(db_session):
    row = _mk(db_session)
    row = svc.add_vehicle(db_session, row.id, PermitVehicleCreate(make_model="Toyota Hilux"))
    v = svc.to_read(row).vehicles[0]
    assert v.plate_no is None
    assert v.make_model == "Toyota Hilux"


def test_person_requires_uae_id():
    from pydantic import ValidationError

    with pytest.raises(ValidationError):
        PermitPersonCreate(name="No Id")


def test_permit_requires_at_least_one_access_area():
    from pydantic import ValidationError

    with pytest.raises(ValidationError):
        PermitCreate(
            company="X",
            access_areas={"al_wathba_1": [], "al_wathba_2": [], "work_residence": False},
            start_date=TODAY,
            validity={"value": 4, "unit": "day"},
            people=[_person("A")],
        )


def test_work_residence_filter_and_summary(db_session):
    _mk(
        db_session,
        access_areas={"al_wathba_1": [], "al_wathba_2": [], "work_residence": True},
        people=[_person("A"), _person("B")],
    )
    _mk(
        db_session,
        access_areas={"al_wathba_1": ["green"], "al_wathba_2": [], "work_residence": False},
        people=[_person("C")],
    )
    _, total = svc.list_permits(db_session, zone="work_residence")
    assert total == 1
    s = svc.summary(db_session)
    assert s["people_work_residence"] == 2
    assert s["people_green"] == 1


def test_create_with_people_counts_active(db_session):
    row = _mk(
        db_session,
        people=[
            PermitPersonCreate(name="Ali", uae_id="784-1990-1", role="Welder"),
            _person("Bilal"),
        ],
    )
    read = svc.to_read(row)
    assert read.people_count == 2
    assert {p.name for p in read.people} == {"Ali", "Bilal"}


def test_invalid_validity_rejected():
    from pydantic import ValidationError

    with pytest.raises(ValidationError):
        PermitCreate(
            company="X",
            access_areas={"al_wathba_1": [], "al_wathba_2": ["red"], "work_residence": False},
            start_date=TODAY,
            validity={"value": 0, "unit": "day"},
            people=[_person("A")],
        )


def test_derived_status_expiring_and_expired(db_session):
    expiring = _mk(db_session, end_date=TODAY + timedelta(days=3))
    expired = _mk(
        db_session, start_date=TODAY - timedelta(days=40), end_date=TODAY - timedelta(days=1)
    )
    assert svc.to_list_item(expiring).derived_status == "expiring"
    assert svc.to_list_item(expired).derived_status == "expired"


def test_create_persists_validity_and_derives_end(db_session) -> None:
    row = _mk(
        db_session,
        start_date=date(2026, 7, 1),
        validity={"value": 1, "unit": "month"},
    )
    assert row.validity_value == 1
    assert row.validity_unit == "month"
    assert row.end_date == date(2026, 7, 31)


def test_update_start_or_validity_recomputes_end(db_session) -> None:
    row = _mk(db_session)
    updated = svc.update_permit(
        db_session,
        row.id,
        PermitUpdate(
            start_date=date(2026, 8, 6),
            validity={"value": 6, "unit": "month"},
        ),
    )
    assert updated.start_date == date(2026, 8, 6)
    assert updated.validity_value == 6
    assert updated.validity_unit == "month"
    assert updated.end_date == date(2027, 2, 5)


def _legacy_permit(db_session) -> Permit:
    row = Permit(
        company="Legacy",
        zones=["green"],
        access_areas={"al_wathba_1": ["green"], "al_wathba_2": [], "work_residence": False},
        start_date=date(2016, 1, 1),
        validity_value=3653,
        validity_unit="day",
        end_date=date(2025, 12, 31),
    )
    db_session.add(row)
    db_session.commit()
    return row


def test_legacy_permit_read_to_update_round_trip_preserves_dates(db_session) -> None:
    row = _legacy_permit(db_session)
    read = svc.to_read(row)
    payload = PermitUpdate.model_validate(
        read.model_dump(
            include={"company", "access_areas", "start_date", "validity", "purpose", "notes"}
        )
    )

    updated = svc.update_permit(db_session, row.id, payload)

    assert updated.start_date == date(2016, 1, 1)
    assert updated.end_date == date(2025, 12, 31)
    assert updated.validity_value == 3653
    assert updated.validity_unit == "day"


def test_legacy_permit_rejects_changed_over_limit_update(db_session) -> None:
    row = _legacy_permit(db_session)

    with pytest.raises(ValidationFailedError):
        svc.update_permit(
            db_session,
            row.id,
            PermitUpdate(validity={"value": 3651, "unit": "day"}),
        )
    assert row.start_date == date(2016, 1, 1)
    assert row.end_date == date(2025, 12, 31)
    assert row.validity_value == 3653


def test_renewal_is_a_new_permit_and_the_old_one_stays_valid(db_session, monkeypatch) -> None:
    monkeypatch.setattr(svc, "_today", lambda: date(2026, 8, 6))
    row = _mk(
        db_session,
        start_date=date(2026, 8, 1),
        validity={"value": 31, "unit": "day"},
        purpose="صيانة",
    )
    svc.add_vehicle(db_session, row.id, PermitVehicleCreate(plate_no="14/58216"))
    old_book = row.book_id

    renewed = svc.renew_permit(
        db_session, row.id, validity=PermitValidityPeriod(value=1, unit="month")
    )

    assert renewed.id != row.id
    assert renewed.renewed_from_id == row.id
    assert (renewed.start_date, renewed.end_date) == (date(2026, 9, 1), date(2026, 9, 30))
    assert renewed.purpose == "صيانة"
    assert [p.name for p in renewed.people] == ["Worker"]
    assert [v.plate_no for v in renewed.vehicles] == ["14/58216"]
    assert renewed.book_id not in (None, old_book)

    old = svc.get_permit(db_session, row.id)
    assert (old.start_date, old.end_date) == (date(2026, 8, 1), date(2026, 8, 31))
    assert old.book_id == old_book
    assert svc.to_read(old, db=db_session).derived_status == "active"
    assert svc.to_read(old, db=db_session).renewed_by_no == renewed.permit_no
    assert svc.to_read(renewed, db=db_session).renewed_from_no == old.permit_no
    # People can still be let in on the old permit until its last day.
    visit = PermitVisitCreate(occurred_at=datetime(2026, 8, 6, 8, tzinfo=ORGANIZATION_TIMEZONE))
    assert svc.record_visit(db_session, row.id, visit).permit_id == row.id


def test_a_permit_is_renewed_once_while_its_renewal_stands(db_session) -> None:
    row = _mk(db_session)
    week = PermitValidityPeriod(value=1, unit="week")
    first = svc.renew_permit(db_session, row.id, validity=week)
    with pytest.raises(ValidationFailedError) as caught:
        svc.renew_permit(db_session, row.id, validity=week)
    assert caught.value.code == "PERMIT_ALREADY_RENEWED"

    svc.revoke_permit(db_session, first.id)
    assert svc.renew_permit(db_session, row.id, validity=week).renewed_from_id == row.id


def test_renewal_letter_knows_when_its_people_differ(db_session) -> None:
    old = _mk(db_session)
    renewed = svc.renew_permit(
        db_session, old.id, validity=PermitValidityPeriod(value=1, unit="month")
    )
    assert svc._renewal_reference(db_session, renewed).same_people
    renewed = svc.add_person(db_session, renewed.id, _person("Rakesh", uae_id="784-2"))
    assert not svc._renewal_reference(db_session, renewed).same_people


def test_renewing_again_finishes_a_renewal_whose_letter_failed(db_session, monkeypatch) -> None:
    old = _mk(db_session)
    week = PermitValidityPeriod(value=1, unit="week")
    real = svc.regenerate_permit_book

    def fail(*_args, **_kwargs):
        raise RuntimeError("template is locked")

    monkeypatch.setattr(svc, "regenerate_permit_book", fail)
    with pytest.raises(RuntimeError):
        svc.renew_permit(db_session, old.id, validity=week)
    unfinished = db_session.query(Permit).filter_by(renewed_from_id=old.id).one()
    assert unfinished.book_id is None
    # A permit with no letter waits on the operator.
    listed = svc.list_permits(db_session, letter="attention")[0]
    assert unfinished.id in {row.id for row in listed}

    monkeypatch.setattr(svc, "regenerate_permit_book", real)
    month = PermitValidityPeriod(value=1, unit="month")
    # The retry follows the old permit as it stands now, and never starts in the past.
    kept = unfinished.people[0].id
    svc.add_person(db_session, old.id, _person("Rakesh", uae_id="784-2"))
    monkeypatch.setattr(svc, "_today", lambda: old.end_date + timedelta(days=30))
    renewed = svc.renew_permit(db_session, old.id, validity=month, reason="عقد جديد")
    assert renewed.id == unfinished.id
    assert renewed.start_date == old.end_date + timedelta(days=30)
    assert [p.name for p in renewed.people] == ["Worker", "Rakesh"]
    assert renewed.people[0].id == kept
    svc.remove_person(db_session, old.id, old.people[0].id)
    db_session.get(Permit, renewed.id).book_id = None
    db_session.commit()
    renewed = svc.renew_permit(db_session, old.id, validity=month, reason="عقد جديد")
    assert [p.name for p in renewed.people] == ["Rakesh"]
    assert renewed.book_id is not None
    assert (renewed.validity_unit, renewed.renewal_reason) == ("month", "عقد جديد")


def test_renewal_letter_dates_the_letter_in_force(db_session) -> None:
    from app.db.models import Book, BookVersion

    old = _mk(db_session)
    book = db_session.get(Book, old.book_id)
    # Letters are stored in local time: 21:00 here is not the next day.
    book.created_at = datetime(2026, 3, 1, 9, 0)
    book.versions.append(
        BookVersion(version_no=2, fields={}, created_at=datetime(2026, 3, 10, 21, 0))
    )
    db_session.commit()
    db_session.expire_all()
    renewed = svc.renew_permit(
        db_session, old.id, validity=PermitValidityPeriod(value=1, unit="week")
    )
    assert svc._renewal_reference(db_session, renewed).letter_date == date(2026, 3, 10)


def test_search_takes_other_spellings_of_names_and_plates(db_session) -> None:
    row = _mk(
        db_session,
        company="شركة الواحة",
        people=[_person("أحمد فاطمة", uae_id="784-1990-1234567-1")],
    )
    svc.add_vehicle(db_session, row.id, PermitVehicleCreate(plate_no="A 45213"))
    _mk(db_session, company="Other")
    for q in ("احمد", "فاطمه", "الواحه", " أَحمد ", "A45213", "a-45213", "45213"):
        rows, _ = svc.list_permits(db_session, q=q)
        assert [r.id for r in rows] == [row.id], q
    assert svc.list_permits(db_session, q="B45213")[1] == 0


def test_renewal_copies_scans_to_its_own_files(db_session, tmp_path, monkeypatch) -> None:
    from app.config import get_settings

    monkeypatch.setattr(get_settings(), "data_dir", tmp_path)
    row = _mk(db_session, people=[_person("With"), _person("Without")])
    svc.attach_person_document(db_session, row.id, row.people[0].id, "id.jpg", b"scan")

    renewed = svc.renew_permit(
        db_session, row.id, validity=PermitValidityPeriod(value=1, unit="week")
    )

    old_path = svc.get_person_document_file(db_session, row.id, row.people[0].id)
    new_path = svc.get_person_document_file(db_session, renewed.id, renewed.people[0].id)
    assert new_path.read_bytes() == b"scan"
    assert new_path != old_path
    assert renewed.people[1].id_doc_path is None


def test_renew_audit_names_the_permit_it_renews(db_session, monkeypatch) -> None:
    monkeypatch.setattr(svc, "_today", lambda: date(2026, 8, 6))
    row = _mk(
        db_session,
        start_date=date(2026, 8, 1),
        validity={"value": 31, "unit": "day"},
    )

    renewed = svc.renew_permit(
        db_session,
        row.id,
        validity=PermitValidityPeriod(value=1, unit="week"),
        reason="contract extension",
    )

    audit = db_session.query(AuditLog).filter_by(action="permit.renewed").one()
    assert audit.entity_id == str(renewed.id)
    assert json.loads(audit.payload) == {
        "renewed_from": row.permit_no,
        "start_date": "2026-09-01",
        "end_date": "2026-09-07",
        "reason": "contract extension",
    }


def test_renew_expired_starts_today(db_session, monkeypatch) -> None:
    monkeypatch.setattr(svc, "_today", lambda: date(2026, 8, 6))
    row = _mk(
        db_session,
        start_date=date(2026, 1, 1),
        validity={"value": 31, "unit": "day"},
    )
    renewed = svc.renew_permit(
        db_session, row.id, validity=PermitValidityPeriod(value=1, unit="week")
    )
    assert renewed.start_date == date(2026, 8, 6)
    assert renewed.end_date == date(2026, 8, 12)


def test_revoke_then_blocks_edits(db_session):
    row = _mk(db_session)
    revoked = svc.revoke_permit(db_session, row.id, reason="site closed")
    assert revoked.status == "revoked"
    assert svc.to_read(revoked).derived_status == "revoked"
    with pytest.raises(ValidationFailedError):
        svc.update_permit(db_session, row.id, PermitUpdate(company="New"))
    with pytest.raises(ValidationFailedError):
        svc.revoke_permit(db_session, row.id)


def test_add_and_remove_person(db_session):
    row = _mk(db_session)  # starts with 1 default person
    svc.add_person(db_session, row.id, _person("Ali"))
    row = svc.add_person(db_session, row.id, _person("Bilal"))
    assert svc.to_read(row).people_count == 3
    pid = svc.to_read(row).people[0].id
    row = svc.remove_person(db_session, row.id, pid)
    read = svc.to_read(row)
    assert read.people_count == 2  # soft-removed person no longer counted


def test_remove_missing_person_404(db_session):
    row = _mk(db_session)
    with pytest.raises(NotFoundError):
        svc.remove_person(db_session, row.id, 9999)


def test_list_filters_by_state_and_zone(db_session):
    _mk(
        db_session,
        access_areas={"al_wathba_1": [], "al_wathba_2": ["red"], "work_residence": False},
        end_date=TODAY + timedelta(days=30),
    )
    _mk(
        db_session,
        access_areas={"al_wathba_1": ["green"], "al_wathba_2": [], "work_residence": False},
        end_date=TODAY + timedelta(days=2),
    )  # expiring
    rows, total = svc.list_permits(db_session, state="expiring")
    assert total == 1
    rows, total = svc.list_permits(db_session, zone="red")
    assert total == 1 and "red" in rows[0].zones


def test_search_finds_people_ids_and_plates(db_session):
    row = _mk(db_session, people=[_person("سالم خلفان", uae_id="784-1990-1234567-1")])
    svc.add_vehicle(db_session, row.id, PermitVehicleCreate(plate_no="14/58216"))
    _mk(db_session, company="Other", people=[_person("Rakesh", uae_id="784-1985-7654321-2")])

    for q in ("خلفان", "784-1990-1234567-1", "784199012345671", "58216", "١٤٥٨٢١٦"):
        found, total = svc.list_permits(db_session, q=q)
        assert ([r.id for r in found], total) == ([row.id], 1), q

    svc.remove_person(db_session, row.id, row.people[0].id)
    assert svc.list_permits(db_session, q="خلفان")[1] == 0


def test_expiry_sort_puts_the_soonest_usable_permit_first(db_session):
    late = _mk(db_session, end_date=TODAY + timedelta(days=60))
    soon = _mk(db_session, end_date=TODAY + timedelta(days=2))
    past = _mk(
        db_session, start_date=TODAY - timedelta(days=20), end_date=TODAY - timedelta(days=5)
    )
    revoked = _mk(db_session, end_date=TODAY + timedelta(days=1))
    svc.revoke_permit(db_session, revoked.id)

    rows, _ = svc.list_permits(db_session, sort="expiry")
    assert [r.id for r in rows] == [soon.id, late.id, past.id, revoked.id]


def test_attention_and_pending_follow_the_letter_and_the_renewal(db_session):
    from app.db.models import Book

    ending = _mk(db_session, end_date=TODAY + timedelta(days=3))
    pending = _mk(db_session)
    returned = _mk(db_session)
    settled = _mk(db_session)
    for row, state in (
        (ending, "approved"),
        (pending, "pending"),
        (returned, "returned"),
        (settled, "approved"),
    ):
        db_session.get(Book, row.book_id).approval_state = state
    db_session.commit()

    def ids(letter: str) -> set[int]:
        return {row.id for row in svc.list_permits(db_session, letter=letter)[0]}

    assert ids("attention") == {ending.id, returned.id}
    assert ids("pending") == {pending.id}
    totals = svc.summary(db_session)
    assert (totals["attention"], totals["pending"]) == (2, 1)

    renewed = svc.renew_permit(
        db_session, ending.id, validity=PermitValidityPeriod(value=1, unit="month")
    )
    db_session.get(Book, renewed.book_id).approval_state = "pending"
    db_session.commit()
    assert ids("attention") == {returned.id}


def test_list_hides_the_state_of_a_letter_the_reader_cannot_open(db_session):
    from app.db.models import Book, User

    row = _mk(db_session, end_date=TODAY + timedelta(days=40))
    book = db_session.get(Book, row.book_id)
    book.approval_state = "pending"
    book.confidentiality = "secret"
    reader = User(email="r@x.ae", password_hash="x", role="viewer", status="active")
    db_session.add(reader)
    db_session.commit()

    assert svc.list_permits(db_session, letter="pending", user=reader)[1] == 0
    assert svc.summary(db_session, user=reader)["pending"] == 0
    assert svc.to_list_items(db_session, [row], user=reader)[0].approval_state is None


def test_list_items_show_who_which_plate_and_missing_scans(db_session, tmp_path, monkeypatch):
    from app.config import get_settings
    from app.db.models import User

    monkeypatch.setattr(get_settings(), "data_dir", tmp_path)
    row = _mk(db_session, people=[_person("Ali"), _person("Bilal")])
    svc.add_vehicle(db_session, row.id, PermitVehicleCreate(plate_no="A 1"))
    svc.attach_person_document(db_session, row.id, row.people[0].id, "id.jpg", b"scan")
    admin = User(email="adm@x.ae", password_hash="x", role="admin", status="active")
    db_session.add(admin)
    db_session.commit()

    item = svc.to_list_items(db_session, [svc.get_permit(db_session, row.id)], user=admin)[0]
    assert (item.first_person, item.first_plate) == ("Ali", "A 1")
    assert (item.missing_ids, item.missing_licences) == (1, 1)


def test_adding_several_people_writes_one_letter_version(db_session, monkeypatch):
    row = _mk(db_session)
    written: list[int] = []
    monkeypatch.setattr(
        svc, "regenerate_permit_book", lambda _db, permit, **_: written.append(permit.id)
    )
    row = svc.add_people(db_session, row.id, [_person("A"), _person("B"), _person("C")])
    assert len(row.people) == 4
    assert written == [row.id]


def test_revoking_a_renewed_permit_can_end_its_renewal(db_session):
    week = PermitValidityPeriod(value=1, unit="week")
    row = _mk(db_session)
    renewal = svc.renew_permit(db_session, row.id, validity=week)
    svc.revoke_permit(db_session, row.id)
    assert svc.get_permit(db_session, renewal.id).status == "active"

    other = _mk(db_session)
    renewal = svc.renew_permit(db_session, other.id, validity=week)
    later = svc.renew_permit(db_session, renewal.id, validity=week)
    svc.revoke_permit(db_session, other.id, reason="site closed", include_renewal=True)
    ended = [svc.get_permit(db_session, p) for p in (renewal.id, later.id)]
    assert [(p.status, p.revoke_reason) for p in ended] == [("revoked", "site closed")] * 2


def test_a_renewal_without_a_letter_does_not_count_as_renewed(db_session):
    from app.db.models import Permit

    row = _mk(db_session)
    unfinished = svc.renew_permit(
        db_session, row.id, validity=PermitValidityPeriod(value=1, unit="week")
    )
    db_session.get(Permit, unfinished.id).book_id = None
    db_session.commit()
    row = svc.get_permit(db_session, row.id)
    assert svc.to_read(row, db=db_session).renewed_by_id is None
    assert not svc.to_read(row, db=db_session).letter_missing
    unlettered = svc.to_read(svc.get_permit(db_session, unfinished.id), db=db_session)
    assert unlettered.letter_missing
    # The app does not show it as the renewal, so it ends with the permit it renews.
    svc.revoke_permit(db_session, row.id)
    assert svc.get_permit(db_session, unfinished.id).status == "revoked"


def test_a_renewal_does_not_link_to_a_deleted_permit(db_session):
    row = _mk(db_session)
    renewal = svc.renew_permit(
        db_session, row.id, validity=PermitValidityPeriod(value=1, unit="week")
    )
    svc.soft_delete_permit(db_session, row.id)
    read = svc.to_read(svc.get_permit(db_session, renewal.id), db=db_session)
    assert (read.renewed_from_id, read.renewed_from_no) == (None, None)


def test_company_filter_joins_arabic_spellings(db_session):
    row = _mk(db_session, company="شركة الأمانة")
    rows, _ = svc.list_permits(db_session, company="شركه الامانه")
    assert [r.id for r in rows] == [row.id]


def test_soft_delete_hides_from_list(db_session):
    row = _mk(db_session)
    svc.soft_delete_permit(db_session, row.id)
    _, total = svc.list_permits(db_session)
    assert total == 0
    with pytest.raises(NotFoundError):
        svc.get_permit(db_session, row.id)


def test_summary_validity_boundaries_and_people(db_session, count_queries):
    cutoff = TODAY + timedelta(days=svc.EXPIRING_WITHIN_DAYS)
    row = _mk(
        db_session,
        end_date=cutoff,
        access_areas={"al_wathba_1": ["green", "red"], "work_residence": True},
        people=[_person("A"), _person("B"), _person("C")],
    )
    svc.remove_person(db_session, row.id, row.people[0].id)
    _mk(db_session, end_date=TODAY)
    _mk(db_session, end_date=cutoff + timedelta(days=1))
    _mk(db_session, start_date=TODAY - timedelta(days=2), end_date=TODAY - timedelta(days=1))
    _mk(db_session, start_date=TODAY + timedelta(days=1), end_date=cutoff)
    future = _mk(db_session, start_date=TODAY + timedelta(days=1))
    svc.revoke_permit(db_session, future.id)
    svc.soft_delete_permit(db_session, _mk(db_session).id)

    with count_queries() as queries:
        counts = svc.summary(db_session)
    assert queries.count <= 2
    assert counts == {
        "active": 1,
        "expiring": 2,
        "expired": 1,
        "upcoming": 1,
        "revoked": 1,
        "people_active": 4,
        "people_green": 4,
        "people_red": 2,
        "people_work_residence": 2,
        # Both ending soon plus every unexpired draft letter.
        "attention": 4,
        "pending": 0,
    }
    assert svc.summary(db_session, zone="red") == {
        **dict.fromkeys(counts, 0),
        "expiring": 1,
        "people_active": 2,
        "people_green": 2,
        "people_red": 2,
        "people_work_residence": 2,
        "attention": 1,
    }


def test_detailed_selection_precedes_limit_and_preserves_order(db_session, admin_user, monkeypatch):
    first, second, deleted, other = [_mk(db_session).id for _ in range(4)]
    svc.soft_delete_permit(db_session, deleted)
    ids = f"{first}, {deleted},{second},{first},999999"
    rows = permits.list_permits_detailed(db_session, admin_user, ids=ids)
    assert [row.id for row in rows] == [first, second]
    monkeypatch.setattr(permits, "LIST_MAX_LIMIT", 2)
    rows = permits.list_permits_detailed(db_session, admin_user, ids=f"{first},{second}")
    assert [row.id for row in rows] == [first, second]
    for invalid in (None, "", "bad", "1,0", str(2**63), f"{first},{second},{other}"):
        with pytest.raises(ValidationFailedError):
            permits.list_permits_detailed(db_session, admin_user, ids=invalid)


def test_summary_headcount_by_derived_zone_union(db_session):
    _mk(
        db_session,
        access_areas={
            "al_wathba_1": ["green"],
            "al_wathba_2": ["green", "red"],
            "work_residence": False,
        },
        people=[_person("A"), _person("B")],
    )
    _mk(
        db_session,
        access_areas={
            "al_wathba_1": [],
            "al_wathba_2": ["red"],
            "work_residence": False,
        },
        people=[_person("C")],
    )
    summary = svc.summary(db_session)
    assert summary["people_green"] == 2
    assert summary["people_red"] == 3


def test_summary_scoped_to_zone_counts_only_that_zones_permits(db_session):
    red = {"al_wathba_1": [], "al_wathba_2": ["red"], "work_residence": False}
    _mk(db_session, access_areas=red)
    _mk(
        db_session,
        access_areas=red,
        start_date=TODAY - timedelta(days=60),
        end_date=TODAY - timedelta(days=1),
    )
    _mk(db_session)  # green only

    red_summary = svc.summary(db_session, zone="red")
    assert (red_summary["active"], red_summary["expired"]) == (1, 1)
    assert svc.summary(db_session)["active"] == 2


def test_upcoming_permits_are_not_usable_even_when_ending_soon(db_session):
    start = TODAY + timedelta(days=5)
    long = _mk(db_session, start_date=start)
    short = _mk(db_session, start_date=start, end_date=start)
    assert svc.to_read(long).derived_status == svc.to_list_item(short).derived_status == "upcoming"
    for state in ("valid", "active", "expiring"):
        assert svc.list_permits(db_session, state=state) == ([], 0)
    rows, total = svc.list_permits(db_session, state="upcoming")
    assert total == 2 and {r.id for r in rows} == {short.id, long.id}
    counts = svc.summary(db_session)
    assert counts["upcoming"] == 2 and counts["people_active"] == 0


@pytest.mark.parametrize(
    ("offset", "code"),
    [(5, "PERMIT_NOT_YET_ACTIVE"), (-1, "PERMIT_EXPIRED"), (0, "PERMIT_REVOKED")],
)
def test_unusable_permit_rejects_visit_even_with_in_window_timestamp(db_session, offset, code):
    day = TODAY + timedelta(days=offset)
    row = _mk(db_session, start_date=day, end_date=day)
    if offset == 0:
        svc.revoke_permit(db_session, row.id)
    for stamp in (None, datetime.combine(day, time.min, ORGANIZATION_TIMEZONE)):
        with pytest.raises(ValidationFailedError) as exc:
            svc.record_visit(db_session, row.id, PermitVisitCreate(occurred_at=stamp))
        assert (exc.value.http_status, exc.value.code) == (422, code)
    assert not svc.list_visits(db_session, row.id)


def test_gate_visit_uses_inclusive_local_day(db_session):
    row = _mk(db_session, end_date=TODAY)
    midnight = datetime.combine(TODAY, time.min, ORGANIZATION_TIMEZONE)
    for stamp in (midnight, midnight + timedelta(days=1, microseconds=-1)):
        svc.record_visit(db_session, row.id, PermitVisitCreate(occurred_at=stamp))
    for stamp in (midnight - timedelta(seconds=1), midnight + timedelta(days=1)):
        with pytest.raises(ValidationFailedError):
            svc.record_visit(db_session, row.id, PermitVisitCreate(occurred_at=stamp))
    assert len(svc.list_visits(db_session, row.id)) == 2


def test_record_visit_hook(db_session):
    row = _mk(db_session)
    visit = svc.record_visit(
        db_session,
        row.id,
        PermitVisitCreate(direction="in", uae_id="784-1", gate="Gate 3", source="gate"),
    )
    assert visit.direction == "in" and visit.source == "gate"
    assert len(svc.list_visits(db_session, row.id)) == 1


def test_attach_and_fetch_document(db_session, tmp_path, monkeypatch):
    from app.config import get_settings

    monkeypatch.setattr(get_settings(), "data_dir", tmp_path)
    row = _mk(db_session)
    updated = svc.attach_document(db_session, row.id, "issued permit.pdf", b"%PDF-1.4 fake")
    assert updated.document_path
    assert svc.to_read(updated).document_name == "issued permit.pdf"
    assert svc.to_list_item(updated).has_document is True
    # File is readable back.
    path = svc.get_document_file(db_session, row.id)
    assert path.read_bytes() == b"%PDF-1.4 fake"
    # Remove clears it.
    cleared = svc.remove_document(db_session, row.id)
    assert cleared.document_path is None
    with pytest.raises(NotFoundError):
        svc.get_document_file(db_session, row.id)


def test_attach_document_rejects_empty(db_session, tmp_path, monkeypatch):
    from app.config import get_settings

    monkeypatch.setattr(get_settings(), "data_dir", tmp_path)
    row = _mk(db_session)
    with pytest.raises(ValidationFailedError):
        svc.attach_document(db_session, row.id, "x.pdf", b"")


def test_create_with_vehicles_counts_active(db_session):
    row = svc.create_permit(
        db_session,
        PermitCreate(
            company="X",
            access_areas={
                "al_wathba_1": ["green", "red"],
                "al_wathba_2": [],
                "work_residence": False,
            },
            start_date=TODAY,
            validity={"value": 11, "unit": "day"},
            people=[_person("Driver")],
            vehicles=[
                PermitVehicleCreate(
                    plate_no="A 12345",
                    plate_emirate="Dubai",
                    make_model="Toyota Hilux",
                    colour="White",
                    vehicle_type="Sedan",
                    plate_category="Private",
                    traffic_no="123",
                    reg_expiry=date(2027, 1, 1),
                ),
                PermitVehicleCreate(plate_no="B 67890"),
            ],
        ),
    )
    read = svc.to_read(row)
    assert read.vehicle_count == 2
    assert svc.to_list_item(row).vehicle_count == 2
    assert {v.plate_no for v in read.vehicles} == {"A 12345", "B 67890"}
    vehicle = next(v for v in read.vehicles if v.plate_no == "A 12345")
    assert vehicle.colour == "White"
    assert vehicle.vehicle_type == "Sedan"
    assert vehicle.plate_category == "Private"
    assert vehicle.traffic_no == "123"
    assert vehicle.reg_expiry == date(2027, 1, 1)


def test_add_and_remove_vehicle(db_session):
    row = _mk(db_session)
    row = svc.add_vehicle(db_session, row.id, PermitVehicleCreate(plate_no="C 111"))
    assert svc.to_read(row).vehicle_count == 1
    vid = svc.to_read(row).vehicles[0].id
    row = svc.remove_vehicle(db_session, row.id, vid)
    assert svc.to_read(row).vehicle_count == 0
    with pytest.raises(NotFoundError):
        svc.remove_vehicle(db_session, row.id, 9999)


def test_update_vehicle_sets_emirate(db_session):
    row = _mk(db_session)
    row = svc.add_vehicle(db_session, row.id, PermitVehicleCreate(plate_no="C 111"))
    vid = svc.to_read(row).vehicles[0].id
    row = svc.update_vehicle(db_session, row.id, vid, PermitVehicleUpdate(plate_emirate="دبي"))
    v = svc.to_read(row).vehicles[0]
    assert v.plate_emirate == "دبي"
    # A partial patch must leave the fields it didn't set untouched.
    assert v.plate_no == "C 111"


def test_update_vehicle_unknown_id_raises(db_session):
    row = _mk(db_session)
    with pytest.raises(NotFoundError):
        svc.update_vehicle(db_session, row.id, 9999, PermitVehicleUpdate(plate_emirate="دبي"))


def test_attach_person_and_vehicle_documents(db_session, tmp_path, monkeypatch):
    from app.config import get_settings

    monkeypatch.setattr(get_settings(), "data_dir", tmp_path)
    row = svc.create_permit(
        db_session,
        PermitCreate(
            company="X",
            access_areas={"al_wathba_1": [], "al_wathba_2": ["red"], "work_residence": False},
            start_date=TODAY,
            validity={"value": 11, "unit": "day"},
            people=[_person("Ali")],
            vehicles=[PermitVehicleCreate(plate_no="A 1")],
        ),
    )
    pid = svc.to_read(row).people[0].id
    vid = svc.to_read(row).vehicles[0].id

    row = svc.attach_person_document(db_session, row.id, pid, "uae-id.jpg", b"\xff\xd8ID")
    assert svc.to_read(row).people[0].id_doc_name == "uae-id.jpg"
    assert svc.get_person_document_file(db_session, row.id, pid).read_bytes() == b"\xff\xd8ID"

    row = svc.attach_vehicle_document(db_session, row.id, vid, "mulkiya.pdf", b"%PDF-lic")
    assert svc.to_read(row).vehicles[0].license_doc_name == "mulkiya.pdf"
    assert svc.get_vehicle_document_file(db_session, row.id, vid).read_bytes() == b"%PDF-lic"

    # Unknown ids raise.
    with pytest.raises(NotFoundError):
        svc.attach_person_document(db_session, row.id, 9999, "x.jpg", b"x")


def test_attached_licence_fills_the_plate_number_not_its_code(db_session, tmp_path, monkeypatch):
    from app.config import get_settings

    monkeypatch.setattr(get_settings(), "data_dir", tmp_path)
    monkeypatch.setattr(
        svc, "_ocr_text", lambda _data: "Traffic Plate No. 14 / 58216\nVeh. Type PICK UP"
    )
    row = _mk(db_session)
    row = svc.add_vehicle(db_session, row.id, PermitVehicleCreate(colour="أبيض"))
    row = svc.attach_vehicle_document(db_session, row.id, row.vehicles[0].id, "l.pdf", b"%PDF-")
    assert row.vehicles[0].plate_no == "14/58216"
    # The letter's table has no such column, so the scan does not fill it.
    assert row.vehicles[0].vehicle_type is None


def test_safe_filename_strips_traversal_and_bidi():
    assert "/" not in svc._safe_filename("../../etc/passwd")
    assert svc._safe_filename("   ") == "permit"


def test_mutations_write_audit_rows(db_session):
    row = _mk(db_session)
    svc.renew_permit(db_session, row.id, validity=PermitValidityPeriod(value=3, unit="month"))
    actions = {a.action for a in db_session.query(AuditLog).all()}
    assert "permit.created" in actions
    assert "permit.renewed" in actions


def test_access_update_audit_lists_access_areas_field(db_session):
    row = _mk(db_session)
    svc.update_permit(
        db_session,
        row.id,
        PermitUpdate(
            access_areas={
                "al_wathba_1": [],
                "al_wathba_2": ["red"],
                "work_residence": False,
            }
        ),
    )
    audit = (
        db_session.query(AuditLog)
        .filter_by(action="permit.updated", entity_id=str(row.id))
        .order_by(AuditLog.id.desc())
        .first()
    )
    assert audit is not None
    assert json.loads(audit.payload)["fields"] == ["access_areas"]
