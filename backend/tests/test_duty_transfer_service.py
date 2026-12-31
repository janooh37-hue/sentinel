# backend/tests/test_duty_transfer_service.py
import types
from datetime import UTC, date, datetime, timedelta

import pytest
from sqlalchemy import select

from app.api.errors import AppError, ValidationFailedError
from app.db.models import BookCategory, Employee
from app.db.workforce_models import AttendanceCase, DutyAssignmentEvent
from app.schemas.duty import DutyTransferMove
from app.schemas.employee import EmployeeUpdate
from app.services import attendance_roster_query, duty_service, employee_service, perm_service
from tests.conftest import make_user
from tests.factories.attendance import build_attendance_day


def _seed(db, **kw):
    base = dict(
        id="G3309",
        name_en="Majid",
        name_ar="ماجد",
        position_ar="حارس أمن",
        duty_unit="السرية الخامسة",
        duty_post="تفتيش",
    )
    base.update(kw)
    emp = Employee(**base)
    db.add(emp)
    if db.get(BookCategory, "GS") is None:
        db.add(BookCategory(id="GS", prefix="GS"))
    db.commit()
    return emp


def test_transfer_forwards_letter_metadata_and_moves(db_session, admin_user, monkeypatch):
    _seed(db_session)
    captured = {}

    def fake_generate(
        db,
        *,
        employee_id,
        template_id,
        fields,
        manager_id,
        current_user,
        commit,
        classification_code,
    ):
        captured["template_id"] = template_id
        captured["manager_id"] = manager_id
        captured["fields"] = fields
        captured["classification_code"] = classification_code
        return types.SimpleNamespace(book_id=7, ref_number="1/12/GSSG/106", document_id=9)

    monkeypatch.setattr(duty_service.document_service, "generate_document", fake_generate)

    result = duty_service.transfer(
        db_session,
        moves=[DutyTransferMove(employee_id="G3309", to_unit="السرية الثانية", to_post="ليوان")],
        recipient_id=3,
        manager_id=5,
        cc=["مدراء الأفرع"],
        current_user=admin_user,
    )

    assert captured["template_id"] == "General Book"
    # Transfer letters file under شؤون القوة (Force affairs) — tab 12.
    assert captured["classification_code"] == "12/1"
    assert captured["fields"]["subject"] == "النقل"
    assert captured["fields"]["recipient_id"] == 3
    assert captured["manager_id"] == 5
    assert captured["fields"]["cc"] == ["مدراء الأفرع"]
    # من column captured the PRE-move location
    assert "السرية الخامسة - تفتيش" in captured["fields"]["body"]
    # Employee actually moved
    moved = db_session.get(Employee, "G3309")
    assert moved.duty_unit == "السرية الثانية" and moved.duty_post == "ليوان"
    assert result.book_id == 7 and result.moved == ["G3309"]


def test_dated_baseline_direct_edit_and_transfer_keep_their_own_duty_windows(
    db_session, monkeypatch
):
    day = date(2026, 8, 19)
    fixture = build_attendance_day(db_session, operational_date=day, posts=[("Gate 1", 1)])
    (employee,) = fixture.employees
    later, before_edit, earlier = db_session.scalars(
        select(AttendanceCase)
        .where(AttendanceCase.employee_id == employee.id)
        .order_by(AttendanceCase.scheduled_start_at.desc())
        .limit(3)
    ).all()
    baseline = DutyAssignmentEvent(
        employee_id=employee.id,
        event_type="baseline",
        to_department=employee.department,
        to_unit=employee.duty_unit,
        to_post=employee.duty_post,
        effective_at=earlier.scheduled_start_at - timedelta(days=1),
    )
    db_session.add(baseline)
    db_session.add(BookCategory(id="GS", prefix="GS"))

    # Legacy direct edits left no effective assignment date. Do not use today's
    # row to move a historical case into a different hierarchy.
    employee.duty_unit = "Legacy direct unit"
    employee.updated_at = before_edit.scheduled_start_at - timedelta(minutes=1)
    db_session.commit()

    def roster_hierarchies():
        return [
            (case.id, tuple(duty))
            for case, duty in attendance_roster_query.attendance_roster_rows(
                db_session,
                select(AttendanceCase)
                .where(AttendanceCase.id.in_((earlier.id, before_edit.id, later.id)))
                .order_by(AttendanceCase.scheduled_start_at),
            )
        ]

    baseline_hierarchy = ("الأمن", "السرية الثانية", "Gate 1")
    old_duties = [(earlier.id, baseline_hierarchy), (before_edit.id, baseline_hierarchy)]
    assert roster_hierarchies() == [*old_duties, (later.id, baseline_hierarchy)]

    # A new edit dates the complete assignment; a later transfer can supersede it.
    monkeypatch.setattr(
        employee_service, "utcnow", lambda: before_edit.scheduled_start_at + timedelta(minutes=1)
    )
    employee_service.update_employee(
        db_session,
        employee.id,
        EmployeeUpdate(department="Operations"),
        actor_user_id=fixture.admin.id,
    )

    assert roster_hierarchies() == [
        *old_duties,
        (later.id, ("Operations", "Legacy direct unit", "Gate 1")),
    ]

    transfer_at = later.scheduled_start_at - timedelta(minutes=1)

    class TransferClock(datetime):
        @classmethod
        def now(cls, tz=None):
            return transfer_at.replace(tzinfo=UTC).astimezone(tz) if tz else transfer_at

    def generate(db, **_):
        db.commit()
        return types.SimpleNamespace(book_id=7, ref_number="1/12/GSSG/106", document_id=9)

    monkeypatch.setattr(duty_service, "datetime", TransferClock)
    monkeypatch.setattr(duty_service.document_service, "generate_document", generate)
    duty_service.transfer(
        db_session,
        moves=[DutyTransferMove(employee_id=employee.id, to_unit="Reception")],
        current_user=fixture.admin,
    )

    assert roster_hierarchies() == [*old_duties, (later.id, ("Operations", "Reception", None))]


def test_transfer_all_unassigned_skips_book(db_session, admin_user, monkeypatch):
    # Two employees with NO current duty place.
    for eid in ("G100", "G200"):
        db_session.add(Employee(id=eid, name_en=eid, name_ar=eid, duty_unit=None, duty_post=None))
    db_session.commit()

    called = {"n": 0}

    def fake_generate(*a, **k):
        called["n"] += 1
        raise AssertionError("generate_document must NOT be called for an all-unassigned move")

    monkeypatch.setattr(duty_service.document_service, "generate_document", fake_generate)

    result = duty_service.transfer(
        db_session,
        moves=[
            DutyTransferMove(employee_id="G100", to_unit="السرية الأولى", to_post="ليوان"),
            DutyTransferMove(employee_id="G200", to_unit="السرية الثانية", to_post=None),
        ],
        current_user=admin_user,
    )

    assert called["n"] == 0
    assert result.book_id is None and result.ref is None and result.document_id is None
    assert result.moved == ["G100", "G200"]
    # Each unassigned employee lands on ITS OWN destination.
    a = db_session.get(Employee, "G100")
    assert a.duty_unit == "السرية الأولى" and a.duty_post == "ليوان"
    b = db_session.get(Employee, "G200")
    assert b.duty_unit == "السرية الثانية" and b.duty_post is None


def test_transfer_mixed_assignment_mints_book(db_session, admin_user, monkeypatch):
    db_session.add(Employee(id="G100", name_en="a", name_ar="a", duty_unit=None, duty_post=None))
    _seed(db_session, id="G300", name_en="b", name_ar="b", duty_unit="السرية الثالثة")

    captured = {}

    def fake_generate(
        db,
        *,
        employee_id,
        template_id,
        fields,
        manager_id,
        current_user,
        commit,
        classification_code,
    ):
        captured["fields"] = fields
        return types.SimpleNamespace(book_id=11, ref_number="R-11", document_id=22)

    monkeypatch.setattr(duty_service.document_service, "generate_document", fake_generate)

    result = duty_service.transfer(
        db_session,
        moves=[
            DutyTransferMove(employee_id="G100", to_unit="السرية الأولى", to_post=None),
            DutyTransferMove(employee_id="G300", to_unit="السرية الرابعة", to_post="ليوان"),
        ],
        current_user=admin_user,
    )

    assert "fields" in captured  # book path taken (≥1 already placed)
    assert result.book_id == 11
    assert result.ref == "R-11"
    assert result.document_id == 22


def test_transfer_moves_each_employee_to_its_own_destination(db_session, admin_user, monkeypatch):
    """A swap in one letter: two employees exchange units."""
    _seed(db_session, id="G500", name_ar="أ", duty_unit="السرية الأولى", duty_post="ليوان")
    _seed(db_session, id="G600", name_ar="ب", duty_unit="السرية الثانية", duty_post="تفتيش")

    captured = {}

    def fake_generate(
        db,
        *,
        employee_id,
        template_id,
        fields,
        manager_id,
        current_user,
        commit,
        classification_code,
    ):
        captured["fields"] = fields
        return types.SimpleNamespace(book_id=1, ref_number="R-1", document_id=2)

    monkeypatch.setattr(duty_service.document_service, "generate_document", fake_generate)

    duty_service.transfer(
        db_session,
        moves=[
            DutyTransferMove(employee_id="G500", to_unit="السرية الثانية", to_post="تفتيش"),
            DutyTransferMove(employee_id="G600", to_unit="السرية الأولى", to_post="ليوان"),
        ],
        current_user=admin_user,
    )

    # Both destinations appear in the single letter body.
    body = captured["fields"]["body"]
    assert "السرية الأولى - ليوان" in body
    assert "السرية الثانية - تفتيش" in body
    # And each employee actually landed on its own destination.
    assert db_session.get(Employee, "G500").duty_unit == "السرية الثانية"
    assert db_session.get(Employee, "G500").duty_post == "تفتيش"
    assert db_session.get(Employee, "G600").duty_unit == "السرية الأولى"
    assert db_session.get(Employee, "G600").duty_post == "ليوان"


def test_transfer_between_sites_moves_the_site_and_names_it(db_session, admin_user, monkeypatch):
    """Both sites have a السرية الثانية, so the letter must say which one."""
    _seed(db_session, id="G500", duty_unit="السرية الثانية", duty_post=None)
    _seed(db_session, id="G600", duty_unit="السرية الأولى", duty_post=None, site="al_wathba_1")
    bodies = []

    def fake_generate(db, *, fields, **_):
        bodies.append(fields["body"])
        return types.SimpleNamespace(book_id=1, ref_number="R-1", document_id=2)

    monkeypatch.setattr(duty_service.document_service, "generate_document", fake_generate)
    duty_service.transfer(
        db_session,
        moves=[
            DutyTransferMove(employee_id="G500", to_unit="السرية الثانية", to_site="al_wathba_1"),
            DutyTransferMove(employee_id="G600", to_unit="السرية الثالثة"),
        ],
        current_user=admin_user,
    )

    assert ">الوثبة 2 - السرية الثانية<" in bodies[0]
    assert ">الوثبة 1 - السرية الثانية<" in bodies[0]
    assert ">السرية الأولى<" in bodies[0] and ">السرية الثالثة<" in bodies[0]
    assert db_session.get(Employee, "G500").site == "al_wathba_1"
    assert db_session.get(Employee, "G600").site == "al_wathba_1"
    moves = db_session.execute(
        select(
            DutyAssignmentEvent.employee_id,
            DutyAssignmentEvent.from_site,
            DutyAssignmentEvent.to_site,
        ).order_by(DutyAssignmentEvent.employee_id)
    ).all()
    assert moves == [("G500", "al_wathba_2", "al_wathba_1"), ("G600", None, None)]


def test_transfer_rejects_a_duplicate_employee(db_session, admin_user, monkeypatch):
    """Two destinations for one person is ambiguous — refuse, don't guess."""
    _seed(db_session, id="G700")

    def fake_generate(*a, **k):
        raise AssertionError("generate_document must NOT be called for an invalid request")

    monkeypatch.setattr(duty_service.document_service, "generate_document", fake_generate)

    with pytest.raises(ValidationFailedError) as err:
        duty_service.transfer(
            db_session,
            moves=[
                DutyTransferMove(employee_id="G700", to_unit="السرية الأولى", to_post=None),
                DutyTransferMove(employee_id="G700", to_unit="السرية الثانية", to_post=None),
            ],
            current_user=admin_user,
        )

    assert err.value.code == "DUTY_DUPLICATE_EMPLOYEE"
    # Nothing moved.
    assert db_session.get(Employee, "G700").duty_unit == "السرية الخامسة"


@pytest.mark.parametrize("capability", ["books.service.General Book", "books.writecategory.12/1"])
def test_transfer_refuses_a_user_denied_the_letter_record_type(db_session, monkeypatch, capability):
    """The letter is a General Book: a denied user moves nobody and mints nothing."""
    _seed(db_session, id="G800")
    operator = make_user(db_session, email="denied@test.ae")
    perm_service.set_user_override(db_session, operator.id, capability, "deny")

    def fake_generate(*a, **k):
        raise AssertionError("generate_document must NOT be called for a denied user")

    monkeypatch.setattr(duty_service.document_service, "generate_document", fake_generate)

    with pytest.raises(AppError) as err:
        duty_service.transfer(
            db_session,
            moves=[DutyTransferMove(employee_id="G800", to_unit="السرية الأولى", to_post=None)],
            current_user=operator,
        )

    assert err.value.code == "RECORD_TYPE_FORBIDDEN"
    assert db_session.get(Employee, "G800").duty_unit == "السرية الخامسة"
