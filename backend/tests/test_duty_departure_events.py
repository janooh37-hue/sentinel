"""Departed employees leave the duty-unit structure, and return to it on reactivation.

Resigned/Terminated record ``service_end``, Transferred ``transfer_out``; both
clear ``duty_unit``/``duty_post``. Returning to Active/Loaned restores the
latest departure's unit/post with a ``reinstatement`` event.
"""

from __future__ import annotations

from datetime import date, timedelta

import pytest
from sqlalchemy import select

from app.api.errors import ValidationFailedError
from app.db.models import Employee, User
from app.db.workforce_models import AttendanceCase, DutyAssignmentEvent
from app.schemas.duty import DutyTransferMove
from app.schemas.employee import EmployeeCreate, EmployeeUpdate
from app.services import (
    attendance_roster_query,
    duty_service,
    employee_activity_service,
    employee_service,
)
from app.services.document_service import _record_pending_resignation

TODAY = date.today()
UNIT = "السرية الثانية"
POST = "ليوان"


def _user(db) -> User:
    user = User(
        email="hr@example.ae",
        password_hash="x",
        role="admin",
        status="active",
        display_name="HR Admin",
    )
    db.add(user)
    db.commit()
    return user


def _emp(db, employee_id: str = "G8001", **kw) -> Employee:
    kw.setdefault("status", "Active")
    kw.setdefault("duty_unit", UNIT)
    kw.setdefault("duty_post", POST)
    row = Employee(id=employee_id, name_en=f"Emp {employee_id}", department="Security", **kw)
    db.add(row)
    db.commit()
    return row


def _events(db, employee_id: str = "G8001") -> list[DutyAssignmentEvent]:
    return list(
        db.scalars(
            select(DutyAssignmentEvent)
            .where(DutyAssignmentEvent.employee_id == employee_id)
            .order_by(DutyAssignmentEvent.id)
        )
    )


def _location(event: DutyAssignmentEvent) -> tuple[object, ...]:
    return (
        event.from_department,
        event.from_unit,
        event.from_post,
        event.to_department,
        event.to_unit,
        event.to_post,
    )


@pytest.mark.parametrize(
    ("status", "event_type"),
    [
        ("Resigned", "service_end"),
        ("Terminated", "service_end"),
        ("Transferred", "transfer_out"),
    ],
)
@pytest.mark.parametrize("working", ["Active", "Loaned"])
def test_immediate_departure_clears_the_post_and_logs_it(db_session, status, event_type, working):
    user = _user(db_session)
    _emp(db_session, status=working)
    payload = {"status": status, "end_date": TODAY}
    if status == "Transferred":
        payload["transfer_site"] = "Abu Dhabi"
    row = employee_service.update_employee(
        db_session, "G8001", EmployeeUpdate(**payload), actor_user_id=user.id
    )

    assert (row.duty_unit, row.duty_post) == (None, None)
    (event,) = _events(db_session)
    assert event.event_type == event_type
    assert _location(event) == ("Security", UNIT, POST, None, None, None)
    assert event.actor_user_id == user.id


@pytest.mark.parametrize("duty_unit", [UNIT, "Reception"])
def test_full_form_departure_records_the_duty_the_employee_left(db_session, duty_unit):
    """Posting fields in a departure request cannot change where the employee left."""
    user = _user(db_session)
    _emp(db_session)
    row = employee_service.update_employee(
        db_session,
        "G8001",
        EmployeeUpdate(status="Resigned", end_date=TODAY, duty_unit=duty_unit, duty_post=POST),
        actor_user_id=user.id,
    )
    assert (row.duty_unit, row.duty_post) == (None, None)
    (event,) = _events(db_session)
    assert event.event_type == "service_end"
    assert _location(event) == ("Security", UNIT, POST, None, None, None)


def test_scheduled_departure_keeps_the_post_until_the_flip(db_session):
    user = _user(db_session)
    _emp(db_session)
    end = TODAY + timedelta(days=14)
    row = employee_service.update_employee(
        db_session,
        "G8001",
        EmployeeUpdate(status="Resigned", end_date=end),
        actor_user_id=user.id,
    )
    assert (row.status, row.duty_unit, row.duty_post) == ("Active", UNIT, POST)
    assert _events(db_session) == []

    assert employee_service.apply_due_departures(db_session, today=end - timedelta(days=1)) == []
    assert (row.duty_unit, row.duty_post) == (UNIT, POST)

    (moved,) = employee_service.apply_due_departures(db_session, today=end)
    assert (moved.status, moved.duty_unit, moved.duty_post) == ("Resigned", None, None)
    (event,) = _events(db_session)
    assert event.event_type == "service_end"
    assert (event.from_unit, event.from_post, event.to_unit) == (UNIT, POST, None)
    assert event.actor_user_id is None


def test_reactivation_restores_the_post_left_behind(db_session):
    user = _user(db_session)
    _emp(db_session)
    employee_service.update_employee(
        db_session,
        "G8001",
        EmployeeUpdate(status="Terminated", end_date=TODAY),
        actor_user_id=user.id,
    )
    row = employee_service.update_employee(
        db_session, "G8001", EmployeeUpdate(status="Loaned"), actor_user_id=user.id
    )

    assert (row.status, row.duty_unit, row.duty_post) == ("Loaned", UNIT, POST)
    departure, restore = _events(db_session)
    assert departure.event_type == "service_end"
    assert restore.event_type == "reinstatement"
    # Like an initial placement: no unit before, the department is unchanged.
    assert _location(restore) == ("Security", None, None, "Security", UNIT, POST)
    assert restore.actor_user_id == user.id


def test_reactivation_keeps_a_post_chosen_in_the_same_edit(db_session):
    user = _user(db_session)
    _emp(db_session)
    employee_service.update_employee(
        db_session,
        "G8001",
        EmployeeUpdate(status="Resigned", end_date=TODAY),
        actor_user_id=user.id,
    )
    row = employee_service.update_employee(
        db_session,
        "G8001",
        EmployeeUpdate(status="Active", duty_unit="السرية الأولى"),
        actor_user_id=user.id,
    )
    assert (row.duty_unit, row.duty_post) == ("السرية الأولى", None)
    departure, return_event = _events(db_session)
    assert departure.event_type == "service_end"
    assert return_event.event_type == "reinstatement"
    assert _location(return_event) == ("Security", None, None, "Security", "السرية الأولى", None)


@pytest.mark.parametrize(
    ("patch", "destination"),
    [
        (EmployeeUpdate(duty_unit="Reception"), ("الأمن", "Reception", POST)),
        (EmployeeUpdate(duty_post="Gate 2"), ("الأمن", UNIT, "Gate 2")),
        (EmployeeUpdate(department="Operations"), ("Operations", UNIT, POST)),
    ],
    ids=["unit", "post-only", "department-only"],
)
def test_direct_assignment_edit_changes_only_duties_that_have_not_started(
    db_session, monkeypatch, patch, destination
):
    from tests.factories.attendance import build_attendance_day

    day = date(2026, 8, 19)
    fixture = build_attendance_day(db_session, operational_date=day, unit=UNIT, posts=[(POST, 1)])
    (emp,) = fixture.employees
    before, after = sorted(fixture.cases, key=lambda row: row.scheduled_start_at)
    instant = before.scheduled_start_at + timedelta(minutes=1)
    monkeypatch.setattr(employee_service, "utcnow", lambda: instant)
    original = ("الأمن", UNIT, POST)

    # Some future cases were materialized before the change. Their stored
    # evidence still describes the old duty, but their roster placement should not.
    employee_service.update_employee(db_session, emp.id, patch, actor_user_id=fixture.admin.id)
    employee_service.update_employee(db_session, emp.id, patch, actor_user_id=fixture.admin.id)
    visible = attendance_roster_query.attendance_roster_rows(
        db_session,
        select(AttendanceCase)
        .where(AttendanceCase.id.in_((before.id, after.id)))
        .order_by(AttendanceCase.scheduled_start_at),
    )
    assert [(case.id, tuple(duty)) for case, duty in visible] == [
        (before.id, original),
        (after.id, destination),
    ]
    captured = (after.department_snapshot, after.duty_unit_snapshot, after.duty_post_snapshot)
    assert captured == original
    (event,) = _events(db_session, emp.id)
    assert event.event_type == "manual_change"
    assert _location(event) == (*original, *destination)
    assert (event.actor_user_id, event.effective_at) == (fixture.admin.id, instant)


def test_editing_only_the_site_is_kept_in_the_history_as_a_transfer(db_session):
    user = _user(db_session)
    emp = _emp(db_session)
    here = (emp.department, emp.duty_unit, emp.duty_post)
    for _ in range(2):
        employee_service.update_employee(
            db_session, emp.id, EmployeeUpdate(site="al_wathba_1"), actor_user_id=user.id
        )
    (event,) = _events(db_session, emp.id)
    assert event.event_type == "transfer"
    assert _location(event) == (*here, *here)
    assert (event.from_site, event.to_site) == ("al_wathba_2", "al_wathba_1")


@pytest.mark.parametrize("unit", [UNIT, None])
def test_leaving_and_returning_at_another_site_keep_both_sites(db_session, unit):
    user = _user(db_session)
    emp = _emp(db_session, duty_unit=unit, duty_post=None)
    for patch in (
        EmployeeUpdate(status="Resigned", end_date=TODAY, site="al_wathba_1"),
        EmployeeUpdate(status="Active", site="al_wathba_2"),
    ):
        employee_service.update_employee(db_session, emp.id, patch, actor_user_id=user.id)
    assert [
        (event.event_type, event.from_site, event.to_site) for event in _events(db_session, emp.id)
    ] == [
        ("service_end", "al_wathba_2", "al_wathba_1"),
        ("reinstatement", "al_wathba_1", "al_wathba_2"),
    ]
    assert db_session.get(Employee, emp.id).duty_unit == unit


def test_a_departed_employee_still_names_the_unit_they_left(db_session):
    user = _user(db_session)
    emp = _emp(db_session, duty_unit="العنصر النسائي")
    employee_service.update_employee(
        db_session,
        emp.id,
        EmployeeUpdate(status="Resigned", end_date=date.today()),
        actor_user_id=user.id,
    )
    assert db_session.get(Employee, emp.id).duty_unit is None
    assert duty_service.units_left(db_session, [emp.id]) == {emp.id: "العنصر النسائي"}


def test_department_only_assignment_has_a_department_on_both_sides(db_session):
    user = _user(db_session)
    _emp(db_session, duty_unit=None, duty_post=None)

    for department in ("Operations", " Operations "):
        employee_service.update_employee(
            db_session, "G8001", EmployeeUpdate(department=department), actor_user_id=user.id
        )

    (event,) = _events(db_session)
    assert _location(event) == ("Security", None, None, "Operations", None, None)


def test_transfer_return_restores_the_post(db_session):
    user = _user(db_session)
    _emp(db_session)
    back = TODAY + timedelta(days=30)
    employee_service.update_employee(
        db_session,
        "G8001",
        EmployeeUpdate(
            status="Transferred",
            end_date=TODAY,
            transfer_site="Abu Dhabi",
            transfer_return_date=back,
        ),
        actor_user_id=user.id,
    )
    ((row, _, _),) = employee_service.apply_due_transfer_returns(db_session, today=back)

    assert (row.status, row.duty_unit, row.duty_post) == ("Active", UNIT, POST)
    departure, restore = _events(db_session)
    assert departure.event_type == "transfer_out"
    assert restore.event_type == "reinstatement"
    assert (restore.to_unit, restore.to_post, restore.actor_user_id) == (UNIT, POST, None)


def test_moving_between_departed_statuses_adds_no_duty_event(db_session):
    user = _user(db_session)
    _emp(db_session)
    employee_service.update_employee(
        db_session,
        "G8001",
        EmployeeUpdate(status="Transferred", end_date=TODAY, transfer_site="Abu Dhabi"),
        actor_user_id=user.id,
    )
    row = employee_service.update_employee(
        db_session,
        "G8001",
        EmployeeUpdate(status="Resigned", end_date=TODAY),
        actor_user_id=user.id,
    )
    assert row.status == "Resigned"
    assert [e.event_type for e in _events(db_session)] == ["transfer_out"]


@pytest.mark.parametrize(
    "edit",
    [
        EmployeeUpdate(duty_unit=UNIT, duty_post=POST),
        EmployeeUpdate(status="Resigned", end_date=TODAY, duty_unit=UNIT, duty_post=POST),
    ],
    ids=["same-status", "transferred-to-resigned"],
)
def test_editing_a_departed_employee_cannot_post_them(db_session, edit):
    user = _user(db_session)
    _emp(db_session)
    employee_service.update_employee(
        db_session,
        "G8001",
        EmployeeUpdate(status="Transferred", end_date=TODAY, transfer_site="Abu Dhabi"),
        actor_user_id=user.id,
    )
    row = employee_service.update_employee(db_session, "G8001", edit, actor_user_id=user.id)
    assert (row.duty_unit, row.duty_post) == (None, None)
    # The departure snapshot stays the only event, so a return restores its post.
    assert [e.event_type for e in _events(db_session)] == ["transfer_out"]


def test_reactivation_without_a_departure_event_stays_unassigned(db_session):
    user = _user(db_session)
    _emp(db_session, status="Resigned", end_date=TODAY, duty_unit=None, duty_post=None)
    row = employee_service.update_employee(
        db_session, "G8001", EmployeeUpdate(status="Active"), actor_user_id=user.id
    )
    assert (row.status, row.duty_unit, row.duty_post) == ("Active", None, None)
    assert _events(db_session) == []


def test_an_unassigned_departure_is_recorded_so_an_older_post_is_never_restored(db_session):
    user = _user(db_session)
    _emp(db_session)
    employee_service.update_employee(
        db_session,
        "G8001",
        EmployeeUpdate(status="Resigned", end_date=TODAY),
        actor_user_id=user.id,
    )
    employee_service.update_employee(
        db_session, "G8001", EmployeeUpdate(status="Active"), actor_user_id=user.id
    )
    # Unassigned by hand, then departs again.
    employee_service.update_employee(
        db_session, "G8001", EmployeeUpdate(duty_unit=None, duty_post=None), actor_user_id=user.id
    )
    employee_service.update_employee(
        db_session,
        "G8001",
        EmployeeUpdate(status="Resigned", end_date=TODAY),
        actor_user_id=user.id,
    )
    row = employee_service.update_employee(
        db_session, "G8001", EmployeeUpdate(status="Active"), actor_user_id=user.id
    )
    assert (row.duty_unit, row.duty_post) == (None, None)
    events = _events(db_session)
    assert [e.event_type for e in events] == [
        "service_end",
        "reinstatement",
        "manual_change",
        "service_end",
    ]
    assert (events[2].from_unit, events[2].to_unit, events[2].to_post) == (UNIT, None, None)


def test_creating_an_already_departed_employee_leaves_no_post(db_session):
    user = _user(db_session)
    row = employee_service.create_employee(
        db_session,
        EmployeeCreate(
            id="G8002",
            name_en="Emp G8002",
            status="Resigned",
            end_date=TODAY,
            duty_unit=UNIT,
            duty_post=POST,
        ),
        actor_user_id=user.id,
    )
    assert (row.duty_unit, row.duty_post) == (None, None)
    (event,) = _events(db_session, "G8002")
    assert (event.event_type, event.from_unit, event.from_post) == ("service_end", UNIT, POST)


def test_resignation_letter_dated_today_clears_the_post(db_session):
    user = _user(db_session)
    emp = _emp(db_session)
    _record_pending_resignation(
        db_session, emp, {"resignation_date": TODAY.isoformat()}, actor_user_id=user.id
    )
    db_session.commit()
    assert (emp.status, emp.duty_unit, emp.duty_post) == ("Resigned", None, None)
    (event,) = _events(db_session)
    assert (event.event_type, event.actor_user_id) == ("service_end", user.id)


def test_future_resignation_letter_keeps_the_post(db_session):
    emp = _emp(db_session)
    _record_pending_resignation(
        db_session, emp, {"resignation_date": (TODAY + timedelta(days=5)).isoformat()}
    )
    db_session.commit()
    assert (emp.status, emp.duty_unit, emp.duty_post) == ("Active", UNIT, POST)
    assert _events(db_session) == []


def test_departed_employee_cannot_be_posted(db_session, admin_user):
    _emp(db_session, status="Resigned", end_date=TODAY, duty_unit=None, duty_post=None)
    with pytest.raises(ValidationFailedError) as exc:
        duty_service.transfer(
            db_session,
            moves=[DutyTransferMove(employee_id="G8001", to_unit=UNIT, to_post=POST)],
            current_user=admin_user,
        )
    assert exc.value.code == "DUTY_EMPLOYEE_DEPARTED"
    assert db_session.get(Employee, "G8001").duty_unit is None
    assert _events(db_session) == []


def test_departure_and_return_show_in_the_activity_timeline(db_session):
    user = _user(db_session)
    _emp(db_session)
    employee_service.update_employee(
        db_session,
        "G8001",
        EmployeeUpdate(status="Resigned", end_date=TODAY),
        actor_user_id=user.id,
    )
    employee_service.update_employee(
        db_session, "G8001", EmployeeUpdate(status="Active"), actor_user_id=user.id
    )
    result = employee_activity_service.list_employee_activity(
        db_session, owner_user_id=user.id, employee_id="G8001", kind="duty_location"
    )
    assert [(i.event_type, i.from_unit, i.to_unit) for i in result.items] == [
        ("reinstatement", None, UNIT),
        ("service_end", UNIT, None),
    ]


def test_restore_moves_the_crew_without_a_second_reconciliation_event(db_session):
    """The reinstatement event already matches, so reconciliation adds none."""
    from app.db.workforce_models import WorkCrew, WorkCrewMembership
    from app.services import workforce_seed_service
    from tests.factories.attendance import build_attendance_day

    fixture = build_attendance_day(
        db_session, operational_date=TODAY - timedelta(days=1), unit=UNIT, posts=[(POST, 1)]
    )
    (emp,) = fixture.employees
    other = "السرية الأولى"
    emp.duty_unit = other  # enrolled in UNIT's crew, posted to another unit
    db_session.commit()
    employee_service.update_employee(
        db_session,
        emp.id,
        EmployeeUpdate(status="Resigned", end_date=TODAY),
        actor_user_id=fixture.admin.id,
    )
    employee_service.update_employee(
        db_session, emp.id, EmployeeUpdate(status="Active"), actor_user_id=fixture.admin.id
    )

    assert emp.duty_unit == other
    assert [e.event_type for e in _events(db_session, emp.id)] == ["service_end", "reinstatement"]
    latest = db_session.scalar(
        select(WorkCrewMembership)
        .where(WorkCrewMembership.employee_id == emp.id)
        .order_by(WorkCrewMembership.effective_from.desc())
    )
    crew = db_session.get(WorkCrew, latest.crew_id)
    assert crew.code == workforce_seed_service.DUTY_UNIT_TO_CREW[other]


def test_moving_to_female_staff_keeps_the_shift_crew(db_session):
    from app.db.workforce_models import WorkCrewMembership
    from tests.factories.attendance import build_attendance_day

    fixture = build_attendance_day(
        db_session, operational_date=TODAY - timedelta(days=1), unit=UNIT, posts=[(POST, 1)]
    )
    (emp,) = fixture.employees
    crews = select(WorkCrewMembership.crew_id, WorkCrewMembership.effective_to).where(
        WorkCrewMembership.employee_id == emp.id
    )
    before = db_session.execute(crews).all()
    employee_service.update_employee(
        db_session,
        emp.id,
        EmployeeUpdate(duty_unit=" female  staff "),  # the English name is not a second unit
        actor_user_id=fixture.admin.id,
    )
    assert (emp.duty_unit, emp.works_with) == ("العنصر النسائي", UNIT)
    assert db_session.execute(crews).all() == before


def test_female_staff_schedule_follows_whom_they_work_with(db_session):
    from app.db.workforce_models import WorkCrew, WorkCrewMembership
    from tests.factories.attendance import build_attendance_day

    fixture = build_attendance_day(
        db_session, operational_date=TODAY - timedelta(days=1), unit=UNIT, posts=[(POST, 1)]
    )
    (emp,) = fixture.employees

    def edit(**changes):
        employee_service.update_employee(
            db_session, emp.id, EmployeeUpdate(**changes), actor_user_id=fixture.admin.id
        )
        return db_session.scalar(
            select(WorkCrew.code)
            .join(WorkCrewMembership, WorkCrewMembership.crew_id == WorkCrew.id)
            .where(WorkCrewMembership.employee_id == emp.id)
            .order_by(WorkCrewMembership.effective_from.desc())
            .limit(1)
        )

    assert edit(duty_unit="العنصر النسائي") == "crew_2"
    assert edit(works_with="السرية الرابعة") == "crew_4"
    assert emp.works_with == "السرية الرابعة"
    # Leaving keeps the choice for the return, whatever duty is sent meanwhile.
    edit(status="Resigned", end_date=TODAY, duty_unit="Reception", works_with=None)
    edit(duty_unit="السرية الأولى")
    edit(status="Active")
    assert (emp.duty_unit, emp.works_with) == ("العنصر النسائي", "السرية الرابعة")
    # The return may also bring a new one.
    edit(status="Resigned", end_date=TODAY)
    edit(status="Active", works_with="السرية الأولى")
    assert (emp.duty_unit, emp.works_with) == ("العنصر النسائي", "السرية الأولى")


@pytest.mark.parametrize(
    ("corrected", "crew"),
    [("السرية الأولى", "crew_1"), (UNIT, "crew_2"), ("الدوام الرسمي", "office")],
)
def test_a_wrong_choice_is_corrected_before_the_next_shift(db_session, corrected, crew):
    from app.db.workforce_models import WorkCrew, WorkCrewMembership
    from tests.factories.attendance import build_attendance_day

    fixture = build_attendance_day(
        db_session, operational_date=TODAY - timedelta(days=1), unit=UNIT, posts=[(POST, 1)]
    )
    (emp,) = fixture.employees
    for changes in (
        {"duty_unit": "العنصر النسائي", "works_with": "السرية الرابعة"},
        {"works_with": corrected},
        {"works_with": corrected},  # saved again: nothing more to move
    ):
        employee_service.update_employee(
            db_session, emp.id, EmployeeUpdate(**changes), actor_user_id=fixture.admin.id
        )
    windows = db_session.execute(
        select(WorkCrew.code, WorkCrewMembership.effective_from, WorkCrewMembership.effective_to)
        .join(WorkCrewMembership, WorkCrewMembership.crew_id == WorkCrew.id)
        .where(WorkCrewMembership.employee_id == emp.id)
        .order_by(WorkCrewMembership.effective_from)
    ).all()
    assert emp.works_with == corrected
    assert [code for code, _, _ in windows] == ["crew_2", crew]
    assert windows[0][2] == windows[1][1] and windows[1][2] is None


def test_only_female_staff_keep_a_works_with_choice(db_session):
    actor = _user(db_session)
    company, women = "السرية الأولى", "العنصر النسائي"
    for number, unit, stored, kept in (
        ("T0701", women, women, company),
        ("T0702", UNIT, UNIT, None),
        ("T0703", " العنصر  النسائي ", women, company),
        ("T0704", "female  STAFF", women, company),
        ("T0705", "North  Gate", "North  Gate", None),
    ):
        row = employee_service.create_employee(
            db_session,
            EmployeeCreate(id=number, name_en=number, duty_unit=unit, works_with=company),
            actor_user_id=actor.id,
        )
        assert (row.duty_unit, row.works_with) == (stored, kept)
    row = employee_service.update_employee(
        db_session, "T0701", EmployeeUpdate(duty_unit=UNIT), actor_user_id=actor.id
    )
    assert row.works_with is None


def test_direct_mapped_unit_change_records_one_event_when_crew_moves(db_session, monkeypatch):
    from app.db.workforce_models import WorkCrew, WorkCrewMembership
    from app.services import workforce_seed_service
    from tests.factories.attendance import build_attendance_day

    fixture = build_attendance_day(
        db_session, operational_date=date(2026, 8, 19), unit=UNIT, posts=[(POST, 1)]
    )
    (employee,) = fixture.employees
    move_at = max(case.scheduled_start_at for case in fixture.cases) + timedelta(minutes=1)
    monkeypatch.setattr(employee_service, "utcnow", lambda: move_at)
    destination = "السرية الأولى"
    employee_service.update_employee(
        db_session,
        employee.id,
        EmployeeUpdate(duty_unit=destination),
        actor_user_id=fixture.admin.id,
    )

    (event,) = _events(db_session, employee.id)
    assert (event.from_unit, event.to_unit, event.effective_at) == (UNIT, destination, move_at)
    next_membership = db_session.scalar(
        select(WorkCrewMembership)
        .where(WorkCrewMembership.employee_id == employee.id)
        .order_by(WorkCrewMembership.effective_from.desc())
        .limit(1)
    )
    assert next_membership is not None and next_membership.effective_from > move_at
    assert (
        db_session.get(WorkCrew, next_membership.crew_id).code
        == (workforce_seed_service.DUTY_UNIT_TO_CREW[destination])
    )


def test_retention_keeps_the_departure_a_return_restores_from(db_session):
    """The cleared employee row leaves that event as the only copy of the post."""
    from datetime import UTC, datetime

    from app.schemas.workforce import WorkforceConfiguration
    from app.services.workforce_retention_service import purge_expired_workforce_data

    user = _user(db_session)
    _emp(db_session)
    _emp(db_session, "G8002")
    for _ in range(2):  # two departures; only the latest is restorable
        employee_service.update_employee(
            db_session,
            "G8001",
            EmployeeUpdate(status="Active", duty_unit=UNIT, duty_post=POST),
            actor_user_id=user.id,
        )
        employee_service.update_employee(
            db_session,
            "G8001",
            EmployeeUpdate(status="Resigned", end_date=TODAY),
            actor_user_id=user.id,
        )
    employee_service.update_employee(
        db_session,
        "G8002",
        EmployeeUpdate(status="Resigned", end_date=TODAY),
        actor_user_id=user.id,
    )
    employee_service.update_employee(
        db_session, "G8002", EmployeeUpdate(status="Active"), actor_user_id=user.id
    )
    latest = _events(db_session)[-1]

    now = datetime.now(UTC) + timedelta(days=400)
    configuration = WorkforceConfiguration.model_validate(
        {
            "integration_enabled": False,
            "sync_interval_minutes": 15,
            "stale_after_minutes": 30,
            "initial_backfill_start_at": now - timedelta(days=31),
            "evaluation_start_at": now - timedelta(days=30),
            "nationality_fold_min_count": 5,
            "excusing_record_kinds": ["annual"],
            "provider_person_retention_days": 90,
            "punch_retention_days": 60,
            "attendance_retention_days": 30,
            "duty_event_retention_days": 30,
            "audit_retention_days": 30,
        }
    )
    purge_expired_workforce_data(db_session, configuration=configuration, now=now)

    assert [e.id for e in _events(db_session)] == [latest.id]
    assert latest.event_type == "service_end"
    assert _events(db_session, "G8002") == []
    row = employee_service.update_employee(
        db_session, "G8001", EmployeeUpdate(status="Active"), actor_user_id=user.id
    )
    assert (row.duty_unit, row.duty_post) == (UNIT, POST)
