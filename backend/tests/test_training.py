"""Training courses: attendance cover, missed days, certificates and access.

The missed-day cases run the real evaluator over a real roster day: a course is
18 to 20 August and the 19th, its middle day, is the one judged.
"""

from __future__ import annotations

import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, date, datetime, timedelta
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select, update

from app.api.deps import get_current_user
from app.api.errors import ConflictError, ValidationFailedError
from app.config import get_settings
from app.core.clock import organization_today
from app.db import session as session_mod
from app.db.models import Absence, AuditLog, Employee, Leave, User, UserPermission
from app.db.workforce_models import (
    AttendanceCase,
    AttendanceEvaluation,
    AttendanceSyncState,
    DutyCover,
)
from app.main import create_app
from app.schemas.leave import LeaveUpdate
from app.schemas.training import (
    TrainingCourseCreate,
    TrainingCourseUpdate,
    TrainingEnrolmentUpdate,
)
from app.services import (
    absence_service,
    attendance_correction_service,
    attendance_queue_service,
    employee_id_change_service,
    leave_service,
    perm_service,
    timesheet_service,
    training_service,
    workforce_company_stats_service,
    workforce_read_service,
)
from app.services.attendance_evaluation_service import evaluate_case, materialize_scheduled_cases
from app.services.workforce_access_service import organization_scope
from tests.conftest import make_user
from tests.factories.attendance import add_punch, build_attendance_day

FIRST, MIDDLE, LAST = date(2026, 8, 18), date(2026, 8, 19), date(2026, 8, 20)
PDF = b"%PDF-1.4 synthetic"


def _course(db, user, employees, **changes) -> training_service.TrainingCourseRead:
    values = {
        "kind": "weapons",
        "name": "Weapons workshop",
        "start_date": FIRST,
        "end_date": LAST,
        "certificate_expected": True,
        "employee_ids": employees,
    } | changes
    created = training_service.create(db, user, TrainingCourseCreate(**values))
    return training_service.read(db, created.course_id)


def _cover(db, employee_id: str) -> list[tuple[date, date]]:
    return [
        (row.start_date, row.end_date)
        for row in db.scalars(
            select(Leave)
            .where(Leave.employee_id == employee_id, Leave.deleted_at.is_(None))
            .order_by(Leave.start_date)
        )
    ]


def _codes(db, employee: Employee) -> list[str | None]:
    codes = timesheet_service._employee_month_codes(
        db, employee, date(2026, 8, 1), date(2026, 8, 31), include_overrides=False
    )
    return codes[FIRST.day - 1 : LAST.day]


def _absent_days(db, employee_id: str) -> list[date]:
    return [row.date for row in absence_service.list_for_employee(db, employee_id)]


@pytest.fixture()
def day(db_session):
    """The middle day: person one never punches, person two works a full shift."""
    fixture = build_attendance_day(
        db_session, operational_date=MIDDLE, posts=[("التفتيش", 2)], punches=None
    )
    case = fixture.cases[0]
    start = case.scheduled_start_at.replace(tzinfo=UTC)
    person = fixture.provider_people[fixture.employees[1].id]
    add_punch(db_session, provider_person=person, occurred_at=start)
    add_punch(
        db_session,
        provider_person=person,
        occurred_at=case.scheduled_end_at.replace(tzinfo=UTC),
    )
    db_session.commit()
    return fixture


def _drain(db) -> None:
    attendance_queue_service.drain_evaluation_queue(db, now=datetime.now(UTC))
    db.commit()


def _sync_catches_up(db) -> None:
    """The crew works a morning and a night shift; BioTime now covers both."""
    db.scalars(select(AttendanceSyncState)).one().fresh_through = datetime(2026, 8, 25)
    db.commit()


def _state(db, fixture, index: int) -> str:
    case = next(c for c in fixture.cases if c.employee_id == fixture.employees[index].id)
    return db.scalars(
        select(AttendanceEvaluation.presence_state)
        .where(AttendanceEvaluation.attendance_case_id == case.id)
        .order_by(AttendanceEvaluation.revision.desc())
    ).first()


def test_missed_middle_day_and_undo_reach_biotime_and_the_time_sheet(db_session, day):
    away, worked = day.employees
    course = _course(db_session, day.admin, [away.id, worked.id])
    _drain(db_session)
    assert _state(db_session, day, 0) == "excused_leave"
    assert _codes(db_session, away) == ["TR", "TR", "TR"]

    for row in course.enrolments:
        training_service.set_missed_days(db_session, day.admin, row.id, [MIDDLE])
    assert _cover(db_session, away.id) == [(FIRST, FIRST), (LAST, LAST)]
    _drain(db_session)
    # The night shift is not synced yet, so the day is not called an absence.
    assert _absent_days(db_session, away.id) == []

    _sync_catches_up(db_session)
    for case in day.cases:
        evaluate_case(db_session, case.id, evaluated_at=datetime.now(UTC))
    assert _state(db_session, day, 0) == "absent"
    assert _codes(db_session, away) == ["TR", "AB", "TR"]
    assert _state(db_session, day, 1) == "completed"
    assert _absent_days(db_session, worked.id) == []
    assert _codes(db_session, worked) == ["TR", "P", "TR"]

    mine = next(row for row in course.enrolments if row.employee_id == away.id)
    training_service.set_missed_days(db_session, day.admin, mine.id, [])
    _drain(db_session)
    assert _cover(db_session, away.id) == [(FIRST, LAST)]
    assert _state(db_session, day, 0) == "excused_leave"
    assert _codes(db_session, away) == ["TR", "TR", "TR"]


def test_attendance_names_the_course_and_follows_a_corrected_type(db_session, day):
    person = day.employees[0]
    course = _course(db_session, day.admin, [person.id])
    _drain(db_session)

    def labels() -> tuple[set, set, set]:
        scope = organization_scope()
        found = workforce_read_service.employee_attendance_range(
            db_session,
            scope=scope,
            employee_id=person.id,
            from_date=FIRST,
            to_date=LAST,
            include_calendar_leaves=True,
        )
        register = workforce_read_service.list_attendance_day(
            db_session, scope=scope, operational_date=MIDDLE
        )
        return (
            {row["leave_label"] for row in found["days"]},
            {label for names in found["calendar_leaves"].values() for label in names},
            {row["leave_label"] for row in register if row["employee_id"] == person.id},
        )

    assert labels() == ({"Weapons Course: Weapons workshop"},) * 3
    training_service.update(
        db_session,
        day.admin,
        course.id,
        TrainingCourseUpdate(
            kind="general",
            name="الإسعافات الأولية",
            start_date=FIRST,
            end_date=LAST,
            certificate_expected=False,
        ),
    )
    _drain(db_session)
    assert labels() == ({"Training Course: الإسعافات الأولية"},) * 3
    assert _codes(db_session, person) == ["TR", "TR", "TR"]


def test_late_punch_or_correction_withdraws_the_absence(db_session, day):
    _sync_catches_up(db_session)
    away = day.employees[0]
    case = next(c for c in day.cases if c.employee_id == away.id)
    enrolment = _course(db_session, day.admin, [away.id]).enrolments[0]
    training_service.set_missed_days(db_session, day.admin, enrolment.id, [MIDDLE])
    _drain(db_session)
    assert _absent_days(db_session, away.id) == [MIDDLE]

    correction = attendance_correction_service.correct(
        db_session,
        scope=organization_scope(),
        case_id=case.id,
        snapshot={
            "replacement_presence_state": "completed",
            "replacement_first_in_at": None,
            "replacement_latest_in_at": None,
            "replacement_final_out_at": None,
            "replacement_late_minutes": 0,
            "replacement_early_exit_minutes": 0,
            "replacement_missing_checkout": False,
            "reason": "Seen on site",
        },
        if_match=attendance_correction_service.case_etag(db_session, case.id),
        actor=day.admin,
    )
    assert _absent_days(db_session, away.id) == []
    attendance_correction_service.revoke(
        db_session,
        scope=organization_scope(),
        case_id=case.id,
        adjustment_id=correction.id,
        reason="Wrong person",
        if_match=attendance_correction_service.case_etag(db_session, case.id),
        actor=day.admin,
    )
    assert _absent_days(db_session, away.id) == [MIDDLE]

    add_punch(
        db_session,
        provider_person=day.provider_people[away.id],
        occurred_at=case.scheduled_start_at.replace(tzinfo=UTC),
    )
    evaluate_case(db_session, case.id, evaluated_at=datetime.now(UTC))
    assert _absent_days(db_session, away.id) == []


def test_an_edited_absence_still_goes_when_the_person_turns_out_present(db_session, day):
    _sync_catches_up(db_session)
    away = day.employees[0]
    case = next(c for c in day.cases if c.employee_id == away.id)
    enrolment = _course(db_session, day.admin, [away.id]).enrolments[0]
    training_service.set_missed_days(db_session, day.admin, enrolment.id, [MIDDLE])
    _drain(db_session)
    # A later absence elsewhere, so the redrawn row cannot reuse its old number.
    absence_service.add_range(
        db_session, day.employees[1].id, start=date(2026, 9, 1), end=date(2026, 9, 1)
    )
    absence_service.replace_episode(
        db_session,
        away.id,
        old_start=MIDDLE,
        old_end=MIDDLE,
        start=MIDDLE,
        end=MIDDLE,
        note="Called",
        user_id=None,
    )
    add_punch(
        db_session,
        provider_person=day.provider_people[away.id],
        occurred_at=case.scheduled_start_at.replace(tzinfo=UTC),
    )
    evaluate_case(db_session, case.id, evaluated_at=datetime.now(UTC))
    assert _absent_days(db_session, away.id) == []


def _missed_and_absent(db, fixture, person):
    """The person missed the middle day of a course, and attendance agrees."""
    _sync_catches_up(db)
    course = _course(db, fixture.admin, [person.id])
    training_service.set_missed_days(db, fixture.admin, course.enrolments[0].id, [MIDDLE])
    _drain(db)
    assert _absent_days(db, person.id) == [MIDDLE]
    return course


def _judge_again(db, fixture, person) -> None:
    case = next(c for c in fixture.cases if c.employee_id == person.id)
    evaluate_case(db, case.id, evaluated_at=datetime.now(UTC))
    db.commit()


@pytest.mark.parametrize("through", ["register", "time sheet", "shorter episode"])
def test_an_absence_a_person_removes_stays_removed(db_session, day, through):
    away = day.employees[0]
    _missed_and_absent(db_session, day, away)
    # Removed, recorded by hand, removed again: the last word is the person's.
    absence_service.delete_range(db_session, away.id, MIDDLE, MIDDLE)
    absence_service.add_range(db_session, away.id, start=MIDDLE, end=MIDDLE)
    if through == "register":
        absence_service.delete_range(db_session, away.id, MIDDLE, MIDDLE)
    elif through == "time sheet":
        timesheet_service.set_cell(
            db_session, 2026, 8, away.id, MIDDLE.day, "P", user_id=day.admin.id
        )
    else:
        later = LAST + timedelta(days=5)
        absence_service.replace_episode(
            db_session,
            away.id,
            old_start=MIDDLE,
            old_end=MIDDLE,
            start=later,
            end=later,
            note=None,
            user_id=None,
        )
    _judge_again(db_session, day, away)
    assert MIDDLE not in _absent_days(db_session, away.id)


def test_a_removed_absence_stays_removed_after_a_correction_is_revoked(db_session, day):
    away = day.employees[0]
    _missed_and_absent(db_session, day, away)
    absence_service.delete_range(db_session, away.id, MIDDLE, MIDDLE)
    case = next(c for c in day.cases if c.employee_id == away.id)
    correction = attendance_correction_service.correct(
        db_session,
        scope=organization_scope(),
        case_id=case.id,
        snapshot={
            "replacement_presence_state": "completed",
            "replacement_first_in_at": None,
            "replacement_latest_in_at": None,
            "replacement_final_out_at": None,
            "replacement_late_minutes": 0,
            "replacement_early_exit_minutes": 0,
            "replacement_missing_checkout": False,
            "reason": "Seen on site",
        },
        if_match=attendance_correction_service.case_etag(db_session, case.id),
        actor=day.admin,
    )
    attendance_correction_service.revoke(
        db_session,
        scope=organization_scope(),
        case_id=case.id,
        adjustment_id=correction.id,
        reason="Wrong person",
        if_match=attendance_correction_service.case_etag(db_session, case.id),
        actor=day.admin,
    )
    assert _absent_days(db_session, away.id) == []


def test_a_rejected_permit_does_not_bring_back_a_removed_absence(db_session, day):
    away = day.employees[0]
    _missed_and_absent(db_session, day, away)
    permit = Leave(
        employee_id=away.id,
        leave_type="Annual Leave",
        start_date=MIDDLE,
        end_date=MIDDLE,
        days=1,
        status="Pending",
    )
    db_session.add(permit)
    absence_service.delete_range(db_session, away.id, MIDDLE, MIDDLE)
    leave_service.update_leave(db_session, permit.id, LeaveUpdate(status="Rejected"))
    assert _absent_days(db_session, away.id) == []


@pytest.mark.parametrize("missed_on_both", [False, True])
def test_deleting_one_of_two_courses_keeps_the_absence_the_other_needs(
    db_session, day, missed_on_both
):
    away = day.employees[0]
    first = _missed_and_absent(db_session, day, away)
    training_service.update_enrolment(
        db_session, day.admin, first.enrolments[0].id, TrainingEnrolmentUpdate(returned_on=MIDDLE)
    )
    second = _course(db_session, day.admin, [away.id], start_date=MIDDLE, end_date=MIDDLE)
    assert _absent_days(db_session, away.id) == []
    if missed_on_both:
        training_service.set_missed_days(db_session, day.admin, second.enrolments[0].id, [MIDDLE])
        _drain(db_session)
        assert _absent_days(db_session, away.id) == [MIDDLE]
        training_service.delete(db_session, day.admin, first.id)
    else:
        training_service.delete(db_session, day.admin, second.id)
        _drain(db_session)
    assert _absent_days(db_session, away.id) == [MIDDLE]


def test_ending_a_course_early_keeps_the_absence_until_a_punch(db_session, day):
    _sync_catches_up(db_session)
    away = day.employees[0]
    case = next(c for c in day.cases if c.employee_id == away.id)
    enrolment = _course(db_session, day.admin, [away.id]).enrolments[0]
    training_service.set_missed_days(db_session, day.admin, enrolment.id, [MIDDLE, LAST])
    _drain(db_session)
    read = training_service.update_enrolment(
        db_session, day.admin, enrolment.id, TrainingEnrolmentUpdate(returned_on=MIDDLE)
    )
    assert read.enrolments[0].missed_days == []
    assert _cover(db_session, away.id) == [(FIRST, FIRST)]
    assert _absent_days(db_session, away.id) == [MIDDLE]

    add_punch(
        db_session,
        provider_person=day.provider_people[away.id],
        occurred_at=case.scheduled_start_at.replace(tzinfo=UTC),
    )
    evaluate_case(db_session, case.id, evaluated_at=datetime.now(UTC))
    assert _absent_days(db_session, away.id) == []


@pytest.mark.parametrize("through", ["register", "time sheet"])
def test_an_absence_a_person_records_again_is_theirs(db_session, day, through):
    _sync_catches_up(db_session)
    away = day.employees[0]
    course = _course(db_session, day.admin, [away.id])
    training_service.set_missed_days(db_session, day.admin, course.enrolments[0].id, [MIDDLE])
    _drain(db_session)
    assert _absent_days(db_session, away.id) == [MIDDLE]
    if through == "register":
        absence_service.delete_range(db_session, away.id, MIDDLE, MIDDLE)
        absence_service.add_range(db_session, away.id, start=MIDDLE, end=MIDDLE, note="Called")
    else:
        for code in ("P", "AB"):
            timesheet_service.set_cell(
                db_session, 2026, 8, away.id, MIDDLE.day, code, user_id=day.admin.id
            )
    training_service.delete(db_session, day.admin, course.id)
    assert _absent_days(db_session, away.id) == [MIDDLE]


def test_a_leave_permit_excuses_a_missed_day(db_session, day):
    _sync_catches_up(db_session)
    away = day.employees[0]
    enrolment = _course(db_session, day.admin, [away.id]).enrolments[0]
    db_session.add(
        Leave(
            employee_id=away.id,
            leave_type="Leave Permit",
            start_date=MIDDLE,
            end_date=MIDDLE,
            days=1,
            status="Approved",
        )
    )
    db_session.commit()
    training_service.set_missed_days(db_session, day.admin, enrolment.id, [MIDDLE])
    _drain(db_session)
    assert _state(db_session, day, 0) == "absent"
    assert _absent_days(db_session, away.id) == []


@pytest.mark.parametrize("ending", ["Rejected", "deleted"])
def test_an_absence_returns_when_the_leave_explaining_it_ends(db_session, day, ending):
    _sync_catches_up(db_session)
    away = day.employees[0]
    enrolment = _course(db_session, day.admin, [away.id]).enrolments[0]
    training_service.set_missed_days(db_session, day.admin, enrolment.id, [MIDDLE])
    _drain(db_session)
    leave = Leave(
        employee_id=away.id,
        leave_type="Annual Leave" if ending == "Rejected" else "Leave Permit",
        start_date=MIDDLE,
        end_date=MIDDLE,
        days=1,
        status="Pending" if ending == "Rejected" else "Approved",
    )
    db_session.add(leave)
    # Filing the leave removes the absence it explains.
    absence_service.delete_absences_covered_by(db_session, away.id, MIDDLE, MIDDLE)
    if ending == "deleted":
        leave_service.soft_delete_leave(db_session, leave.id)
    else:
        leave_service.update_leave(db_session, leave.id, LeaveUpdate(status="Rejected"))
    assert _absent_days(db_session, away.id) == [MIDDLE]


def test_annual_leave_outranks_a_course_on_the_time_sheet(db_session, staff):
    _course(db_session, staff, ["G100"])
    db_session.add(
        Leave(
            employee_id="G100",
            leave_type="Annual Leave",
            start_date=LAST,
            end_date=LAST,
            days=1,
            status="Approved",
        )
    )
    db_session.commit()
    assert _codes(db_session, db_session.get(Employee, "G100")) == ["TR", "TR", "AL"]


def test_a_replaced_certificate_is_saved_while_the_old_file_is_open(
    db_session, staff, monkeypatch, tmp_path
):
    monkeypatch.setattr(get_settings(), "data_dir", tmp_path)
    row = _course(db_session, staff, ["G100"]).enrolments[0]

    def file(name):
        return training_service.set_certificate(
            db_session, staff, row.id, filename=name, data=PDF, expires_on=None
        ).enrolments[0]

    file("old.pdf")

    def refused(*args, **kwargs):
        raise PermissionError("in use")

    monkeypatch.setattr(Path, "unlink", refused)
    assert file("new.pdf").certificate_name == "new.pdf"


def test_undo_keeps_an_absence_somebody_else_recorded(db_session, day):
    _sync_catches_up(db_session)
    away = day.employees[0]
    enrolment = _course(db_session, day.admin, [away.id]).enrolments[0]
    training_service.set_missed_days(db_session, day.admin, enrolment.id, [MIDDLE])
    absence_service.add_range(db_session, away.id, start=MIDDLE, end=MIDDLE)
    _drain(db_session)
    training_service.set_missed_days(db_session, day.admin, enrolment.id, [])
    assert _absent_days(db_session, away.id) == [MIDDLE]


@pytest.fixture()
def staff(db_session, admin_user):
    for employee_id in ("G100", "G200"):
        db_session.add(Employee(id=employee_id, name_en=f"Person {employee_id}", status="Active"))
    db_session.commit()
    return admin_user


def test_missing_the_whole_course_leaves_no_cover_and_no_certificate_wait(db_session, staff):
    enrolment = _course(db_session, staff, ["G100"]).enrolments[0]
    assert enrolment.waiting
    read = training_service.set_missed_days(db_session, staff, enrolment.id, [FIRST, MIDDLE, LAST])
    assert _cover(db_session, "G100") == []
    assert read.enrolments[0].missed_all and not read.enrolments[0].waiting


def test_early_return_ends_the_cover_the_day_before(db_session, staff):
    enrolment = _course(db_session, staff, ["G100"]).enrolments[0]
    training_service.update_enrolment(
        db_session, staff, enrolment.id, TrainingEnrolmentUpdate(returned_on=LAST)
    )
    assert _cover(db_session, "G100") == [(FIRST, MIDDLE)]
    with pytest.raises(ValidationFailedError):
        training_service.set_missed_days(db_session, staff, enrolment.id, [LAST])
    training_service.update_enrolment(
        db_session, staff, enrolment.id, TrainingEnrolmentUpdate(returned_on=None)
    )
    assert _cover(db_session, "G100") == [(FIRST, LAST)]


def test_moving_the_course_moves_cover_and_drops_days_outside_it(db_session, staff):
    course = _course(db_session, staff, ["G100"])
    training_service.set_missed_days(db_session, staff, course.enrolments[0].id, [FIRST])
    read = training_service.update(
        db_session,
        staff,
        course.id,
        TrainingCourseUpdate(
            kind="weapons",
            name="Weapons workshop",
            start_date=MIDDLE,
            end_date=LAST + timedelta(days=1),
            certificate_expected=False,
        ),
    )
    assert read.enrolments[0].missed_days == []
    assert _cover(db_session, "G100") == [(MIDDLE, LAST + timedelta(days=1))]


def _edit(db, user, course, **changes):
    values = {
        "kind": course.kind,
        "name": course.name,
        "start_date": course.start_date,
        "end_date": course.end_date,
        "certificate_expected": course.certificate_expected,
    } | changes
    return training_service.update(db, user, course.id, TrainingCourseUpdate(**values))


@pytest.mark.parametrize("through", ["return", "dates"])
def test_undoing_an_edit_brings_back_the_missed_day_and_keeps_a_persons_absence(
    db_session, staff, through
):
    course = _course(db_session, staff, ["G100"])
    row = course.enrolments[0].id
    training_service.set_missed_days(db_session, staff, row, [LAST])
    absence_service.add_range(db_session, "G100", start=LAST, end=LAST, note="Called")
    if through == "return":
        for returned in (LAST, None):
            read = training_service.update_enrolment(
                db_session, staff, row, TrainingEnrolmentUpdate(returned_on=returned)
            )
    else:
        assert _edit(db_session, staff, course, end_date=MIDDLE).enrolments[0].missed_days == []
        read = _edit(db_session, staff, course)
    assert read.enrolments[0].missed_days == [LAST]
    assert _cover(db_session, "G100") == [(FIRST, MIDDLE)]
    assert _absent_days(db_session, "G100") == [LAST]


def test_shortening_and_restoring_a_course_keeps_an_early_return(db_session, staff):
    course = _course(db_session, staff, ["G100"])
    training_service.update_enrolment(
        db_session, staff, course.enrolments[0].id, TrainingEnrolmentUpdate(returned_on=LAST)
    )
    _edit(db_session, staff, course, end_date=FIRST)
    assert _cover(db_session, "G100") == [(FIRST, FIRST)]
    assert _edit(db_session, staff, course).enrolments[0].returned_on == LAST
    assert _cover(db_session, "G100") == [(FIRST, MIDDLE)]


def test_an_edit_is_audited_with_what_it_replaced(db_session, staff):
    course = _course(db_session, staff, ["G100"])
    _edit(db_session, staff, course, name="Renamed")
    entry = db_session.scalars(select(AuditLog).where(AuditLog.action == "training.updated")).one()
    assert "Weapons workshop" in str(entry.payload) and "Renamed" in str(entry.payload)


@pytest.mark.parametrize("through", ["return", "dates"])
def test_a_day_outside_the_course_gets_no_first_absence(db_session, day, through):
    away = day.employees[0]
    course = _course(db_session, day.admin, [away.id])
    row = course.enrolments[0].id
    training_service.set_missed_days(db_session, day.admin, row, [MIDDLE])
    # The course ends before attendance has judged the day.
    if through == "return":
        training_service.update_enrolment(
            db_session, day.admin, row, TrainingEnrolmentUpdate(returned_on=MIDDLE)
        )
    else:
        _edit(db_session, day.admin, course, end_date=FIRST)
    _sync_catches_up(db_session)
    for case in day.cases:
        evaluate_case(db_session, case.id, evaluated_at=datetime.now(UTC))
    db_session.commit()
    assert _state(db_session, day, 0) == "absent"
    assert _absent_days(db_session, away.id) == []
    # Back inside the course, the verdict already given counts.
    if through == "return":
        training_service.update_enrolment(
            db_session, day.admin, row, TrainingEnrolmentUpdate(returned_on=None)
        )
    else:
        _edit(db_session, day.admin, course)
    assert _absent_days(db_session, away.id) == [MIDDLE]


def test_deleting_a_course_leaves_no_absence_to_an_earlier_one(db_session, day):
    away = day.employees[0]
    first = _course(db_session, day.admin, [away.id]).enrolments[0].id
    training_service.set_missed_days(db_session, day.admin, first, [MIDDLE])
    # Back at work that day, before attendance judged it: the first course is done with it.
    training_service.update_enrolment(
        db_session, day.admin, first, TrainingEnrolmentUpdate(returned_on=MIDDLE)
    )
    second = _course(db_session, day.admin, [away.id], start_date=MIDDLE, end_date=MIDDLE)
    training_service.set_missed_days(db_session, day.admin, second.enrolments[0].id, [MIDDLE])
    _sync_catches_up(db_session)
    _judge_again(db_session, day, away)
    for case in day.cases:
        evaluate_case(db_session, case.id, evaluated_at=datetime.now(UTC))
    assert _absent_days(db_session, away.id) == [MIDDLE]
    training_service.delete(db_session, day.admin, second.id)
    assert _absent_days(db_session, away.id) == []


def test_a_number_change_preview_does_not_count_a_course_as_leaves(db_session, staff):
    enrolment = _course(db_session, staff, ["G100"]).enrolments[0]
    training_service.set_missed_days(db_session, staff, enrolment.id, [MIDDLE])
    impact = employee_id_change_service.preview(db_session, "G100", "G900").impact
    assert next(item.count for item in impact if item.key == "leaves") == 0


def test_a_judged_absence_outlives_purged_attendance(db_session, day):
    away = day.employees[0]
    _missed_and_absent(db_session, day, away)
    leave = Leave(
        employee_id=away.id,
        leave_type="Duty Leave",
        start_date=MIDDLE,
        end_date=MIDDLE,
        days=1,
        status="Approved",
    )
    db_session.add(leave)
    # Stands in for the retention purge.
    db_session.execute(
        update(AttendanceCase)
        .where(AttendanceCase.employee_id == away.id, AttendanceCase.operational_date == MIDDLE)
        .values(operational_date=date(2020, 1, 1))
    )
    db_session.commit()
    leave_service.soft_delete_leave(db_session, leave.id)
    assert _absent_days(db_session, away.id) == [MIDDLE]


def test_a_later_start_does_not_excuse_somebody_already_back(db_session, staff):
    course = _course(db_session, staff, ["G100", "G200"])
    training_service.update_enrolment(
        db_session, staff, course.enrolments[0].id, TrainingEnrolmentUpdate(returned_on=MIDDLE)
    )
    moved = TrainingCourseUpdate(
        kind="weapons",
        name="Weapons workshop",
        start_date=MIDDLE,
        end_date=LAST,
        certificate_expected=True,
    )
    with pytest.raises(ConflictError) as refused:
        training_service.update(db_session, staff, course.id, moved)
    assert refused.value.code == "TRAINING_RETURN_BEFORE_START"
    assert refused.value.details["employees"] == "G100"
    db_session.rollback()
    assert _cover(db_session, "G100") == [(FIRST, FIRST)]


def test_one_person_cannot_be_on_two_courses_at_once(db_session, staff):
    first = _course(db_session, staff, ["G100"])
    with pytest.raises(ConflictError) as clash:
        _course(db_session, staff, ["G200", "G100"], start_date=LAST, end_date=LAST)
    assert clash.value.details["employees"] == "G100"
    db_session.rollback()
    # Leaving the first course early frees the last day.
    training_service.update_enrolment(
        db_session, staff, first.enrolments[0].id, TrainingEnrolmentUpdate(returned_on=LAST)
    )
    _course(db_session, staff, ["G100"], start_date=LAST, end_date=LAST)


def test_undoing_an_early_return_cannot_double_book(db_session, staff):
    first = _course(db_session, staff, ["G100"])
    row = first.enrolments[0].id
    training_service.update_enrolment(
        db_session, staff, row, TrainingEnrolmentUpdate(returned_on=LAST)
    )
    _course(db_session, staff, ["G100"], start_date=LAST, end_date=LAST)
    # The first course stays editable: its person really left before the second.
    training_service.update(
        db_session,
        staff,
        first.id,
        TrainingCourseUpdate(
            kind="general",
            name="Renamed",
            start_date=FIRST,
            end_date=LAST,
            certificate_expected=False,
        ),
    )
    with pytest.raises(ConflictError):
        training_service.update_enrolment(
            db_session, staff, row, TrainingEnrolmentUpdate(returned_on=None)
        )
    db_session.rollback()
    assert _cover(db_session, "G100") == [(FIRST, MIDDLE), (LAST, LAST)]


def test_extending_a_course_explains_only_the_absences_it_newly_covers(db_session, staff):
    course = _course(db_session, staff, ["G100"], end_date=MIDDLE)
    db_session.add_all(Absence(employee_id="G100", date=day) for day in (MIDDLE, LAST))
    db_session.commit()
    training_service.update(
        db_session,
        staff,
        course.id,
        TrainingCourseUpdate(
            kind="weapons",
            name="Weapons workshop",
            start_date=FIRST,
            end_date=LAST,
            certificate_expected=True,
        ),
    )
    assert _absent_days(db_session, "G100") == [MIDDLE]


def test_a_missed_day_is_not_reported_as_a_deleted_leave(db_session, staff):
    enrolment = _course(db_session, staff, ["G100"]).enrolments[0]
    training_service.set_missed_days(db_session, staff, enrolment.id, [MIDDLE])
    person = db_session.get(Employee, "G100")
    issues = timesheet_service._leave_change_issues(
        db_session,
        [(person, None)],
        leaves_by_employee=timesheet_service._leaves_by_employee(
            db_session, date(2026, 8, 1), date(2026, 8, 31)
        ),
        month_start=date(2026, 8, 1),
        month_end=date(2026, 8, 31),
    )
    assert issues == []


def test_absence_goes_when_its_shift_is_replaced(db_session, day):
    _sync_catches_up(db_session)
    away = day.employees[0]
    enrolment = _course(db_session, day.admin, [away.id]).enrolments[0]
    training_service.set_missed_days(db_session, day.admin, enrolment.id, [MIDDLE])
    _drain(db_session)
    assert _absent_days(db_session, away.id) == [MIDDLE]
    db_session.add(
        DutyCover(
            employee_id=away.id,
            mode="replacement",
            whole_days=True,
            starts_at=datetime(2026, 8, 17, 20),
            requested_end_at=datetime(2026, 8, 20, 20),
            ends_at=datetime(2026, 8, 20, 20),
            to_unit="Other",
        )
    )
    db_session.flush()
    materialize_scheduled_cases(
        db_session,
        employee_id=away.id,
        horizon=datetime(2026, 8, 21, tzinfo=UTC),
        evaluation_start_at=datetime(2026, 8, 18, tzinfo=UTC),
    )
    assert _absent_days(db_session, away.id) == []


def test_an_absence_is_refused_on_an_attended_course_day_only(db_session, staff):
    enrolment = _course(db_session, staff, ["G100"]).enrolments[0]
    training_service.set_missed_days(db_session, staff, enrolment.id, [MIDDLE])
    result = absence_service.add_range(db_session, "G100", start=FIRST, end=LAST)
    assert result.skipped_on_leave == [FIRST, LAST]
    assert _absent_days(db_session, "G100") == [MIDDLE]


def test_editing_a_kept_absence_note_does_not_drop_it(db_session, staff):
    enrolment = _course(db_session, staff, ["G100"]).enrolments[0]
    training_service.set_missed_days(db_session, staff, enrolment.id, [MIDDLE])
    absence_service.add_range(db_session, "G100", start=MIDDLE, end=MIDDLE)
    training_service.set_missed_days(db_session, staff, enrolment.id, [])
    absence_service.replace_episode(
        db_session,
        "G100",
        old_start=MIDDLE,
        old_end=MIDDLE,
        start=MIDDLE,
        end=LAST,
        note="Called",
        user_id=None,
    )
    (kept,) = absence_service.list_for_employee(db_session, "G100")
    assert (kept.date, kept.note) == (MIDDLE, "Called")


def test_national_service_may_be_longer_than_a_course(db_session, staff):
    end = FIRST + timedelta(days=training_service.MAX_COURSE_DAYS + 10)
    payload = _national_service(["G100"]).model_copy(update={"end_date": end})
    assert training_service.create(db_session, staff, payload).leave_ids
    with pytest.raises(ValidationFailedError):
        _course(db_session, staff, ["G200"], end_date=end)


def test_two_courses_saved_at_once_cannot_share_a_person(api_db, monkeypatch):
    """The second writer must wait, then see the first one's enrolment."""
    user = make_user(api_db, role="admin")
    for employee_id in ("G100", "G200", "G300"):
        api_db.add(Employee(id=employee_id, name_en=employee_id, status="Active"))
    api_db.commit()
    courses = [_course(api_db, user, [employee_id]).id for employee_id in ("G100", "G200")]
    # Hold the first writer after its overlap check, while the second one starts.
    checked, reject = threading.Event(), training_service._reject_overlap

    def slow_check(*args, **kwargs):
        reject(*args, **kwargs)
        checked.set()
        time.sleep(0.3)

    monkeypatch.setattr(training_service, "_reject_overlap", slow_check)

    def add(course_id: int, wait: bool) -> str:
        if wait:
            checked.wait(5)
        with session_mod.SessionLocal() as db:
            try:
                training_service.add_employees(db, db.get(User, user.id), course_id, ["G300"])
            except ConflictError as error:
                return error.code
        return "saved"

    with ThreadPoolExecutor(2) as pool:
        results = list(pool.map(add, courses, (False, True)))
    assert results == ["saved", "TRAINING_OVERLAP"]


def _national_service(employees, **changes) -> TrainingCourseCreate:
    return TrainingCourseCreate(
        kind="national_service", start_date=FIRST, end_date=LAST, employee_ids=employees, **changes
    )


def test_bulk_national_service_names_who_already_has_it_and_keeps_notes(db_session, staff):
    created = training_service.create(
        db_session, staff, _national_service(["G100"], notes=" Call-up 12 ")
    )
    assert db_session.get(Leave, created.leave_ids[0]).notes == "Call-up 12"
    with pytest.raises(ConflictError) as clash:
        training_service.create(db_session, staff, _national_service(["G200", "G100"]))
    assert clash.value.code == "LEAVE_DUPLICATE"
    assert clash.value.details["employees"] == "G100"
    assert _cover(db_session, "G200") == []


def test_missing_every_day_clears_the_pass(db_session, staff):
    enrolment = _course(db_session, staff, ["G100"]).enrolments[0]
    training_service.update_enrolment(
        db_session, staff, enrolment.id, TrainingEnrolmentUpdate(passed=True)
    )
    read = training_service.set_missed_days(db_session, staff, enrolment.id, [FIRST, MIDDLE, LAST])
    assert not read.enrolments[0].passed
    with pytest.raises(ValidationFailedError):
        training_service.update_enrolment(
            db_session, staff, enrolment.id, TrainingEnrolmentUpdate(passed=True)
        )


def test_a_course_moved_to_the_future_has_nobody_passed(db_session, staff):
    today = organization_today()
    course = _course(db_session, staff, ["G100"], start_date=today, end_date=today)
    training_service.update_enrolment(
        db_session, staff, course.enrolments[0].id, TrainingEnrolmentUpdate(passed=True)
    )
    later = today + timedelta(days=7)
    moved = TrainingCourseUpdate(
        kind="weapons",
        name="Weapons workshop",
        start_date=later,
        end_date=later,
        certificate_expected=True,
    )
    read = training_service.update(db_session, staff, course.id, moved)
    assert not read.enrolments[0].passed


def test_a_renewal_without_an_expiry_replaces_the_old_certificate(
    db_session, staff, monkeypatch, tmp_path
):
    monkeypatch.setattr(get_settings(), "data_dir", tmp_path)
    old = _course(db_session, staff, ["G100"]).enrolments[0]

    def file(enrolment_id, expires_on):
        return training_service.set_certificate(
            db_session, staff, enrolment_id, filename="c.pdf", data=PDF, expires_on=expires_on
        ).enrolments[0]

    first = file(old.id, LAST)
    today = organization_today()
    assert len(training_service.expiring_certificates(db_session, until=today)) == 1
    assert file(old.id, LAST).certificate_version != first.certificate_version
    day = LAST + timedelta(days=30)
    renewed = _course(db_session, staff, ["G100"], start_date=day, end_date=day).enrolments[0]
    file(renewed.id, None)
    assert training_service.expiring_certificates(db_session, until=today) == []


def test_the_list_carries_everybody_on_a_course(db_session, staff):
    _course(db_session, staff, ["G100", "G200"])
    (item,) = training_service.list_courses(db_session, include_national_service=False)
    assert {person.employee_id for person in item.employees} == {"G100", "G200"}


def test_company_statistics_count_a_split_course_once(db_session, day):
    person = day.employees[0]
    enrolment = _course(db_session, day.admin, [person.id]).enrolments[0]
    training_service.set_missed_days(db_session, day.admin, enrolment.id, [MIDDLE])
    stats = workforce_company_stats_service.company_attendance_stats(
        db_session,
        scope=organization_scope(),
        from_date=FIRST,
        to_date=LAST,
        duty_unit=None,
        limit=10,
        now=datetime.now(UTC),
    )
    assert stats["overall"]["leaves"]["other"] == {"days": 2, "count": 1}


def test_deleting_and_removing_withdraw_the_cover(db_session, staff):
    course = _course(db_session, staff, ["G100", "G200"])
    training_service.remove_employee(db_session, staff, course.enrolments[0].id)
    assert _cover(db_session, "G100") == []
    with pytest.raises(ConflictError):
        training_service.remove_employee(db_session, staff, course.enrolments[1].id)
    training_service.add_employees(db_session, staff, course.id, ["G100"])
    assert _cover(db_session, "G100") == [(FIRST, LAST)]
    training_service.delete(db_session, staff, course.id)
    assert _cover(db_session, "G100") == _cover(db_session, "G200") == []


def test_future_days_cannot_be_missed_or_passed(db_session, staff):
    start = organization_today() + timedelta(days=1)
    enrolment = _course(db_session, staff, ["G100"], start_date=start, end_date=start).enrolments[0]
    with pytest.raises(ValidationFailedError):
        training_service.set_missed_days(db_session, staff, enrolment.id, [start])
    with pytest.raises(ValidationFailedError):
        training_service.update_enrolment(
            db_session, staff, enrolment.id, TrainingEnrolmentUpdate(passed=True)
        )


def test_course_is_not_a_leave_and_national_service_is_listed_beside_it(db_session, staff):
    _course(db_session, staff, ["G100"])
    created = training_service.create(
        db_session,
        staff,
        TrainingCourseCreate(
            kind="national_service",
            start_date=FIRST,
            end_date=LAST,
            employee_ids=["G200"],
        ),
    )
    rows, total = leave_service.list_leaves(db_session)
    assert total == 1 and rows[0].id == created.leave_ids[0]
    assert leave_service.list_for_employee(db_session, "G100") == []
    listed = training_service.list_courses(db_session, include_national_service=True)
    assert {(item.kind, item.waiting_count) for item in listed} == {
        ("weapons", 1),
        ("national_service", 1),
    }
    cover = db_session.scalars(select(Leave).where(Leave.employee_id == "G100")).one()
    with pytest.raises(ValidationFailedError):
        leave_service.soft_delete_leave(db_session, cover.id)


def _client(db, role: str) -> TestClient:
    user = make_user(db, role=role, email=f"{role}@training.test")
    app = create_app()
    app.dependency_overrides[get_current_user] = lambda: user
    client = TestClient(app)
    client.user = user
    return client


def test_certificate_round_trip_expiry_and_access(api_db, monkeypatch, tmp_path):
    (tmp_path / "logs").mkdir()
    monkeypatch.setattr(get_settings(), "data_dir", tmp_path)
    api_db.add(Employee(id="G100", name_en="Person", status="Active"))
    perm_service.seed_role_defaults(api_db)
    api_db.commit()
    manager = _client(api_db, "manager")
    course_id = manager.post(
        "/api/v1/training/courses",
        json={
            "kind": "general",
            "name": "First aid",
            "start_date": FIRST.isoformat(),
            "end_date": LAST.isoformat(),
            "employee_ids": ["G100"],
        },
    ).json()["course_id"]
    enrolment = manager.get(f"/api/v1/training/courses/{course_id}").json()["enrolments"][0]
    url = f"/api/v1/training/enrolments/{enrolment['id']}/certificate"

    bad = manager.post(url, files={"file": ("x.pdf", b"not a pdf", "application/pdf")})
    assert bad.status_code == 422
    soon = (organization_today() + timedelta(days=5)).isoformat()
    filed = manager.post(
        url, files={"file": ("شهادة.pdf", PDF, "application/pdf")}, data={"expires_on": soon}
    )
    assert filed.status_code == 200, filed.text
    assert filed.json()["enrolments"][0]["waiting"] is False

    operator = _client(api_db, "operator")
    assert operator.get(url).content == PDF
    assert operator.post(url, files={"file": ("x.pdf", PDF, "application/pdf")}).status_code == 403
    expiring = operator.get("/api/v1/expiry", params={"type": "training"}).json()
    assert [(row["course_id"], row["bucket"]) for row in expiring] == [(course_id, "critical")]

    api_db.add(UserPermission(user_id=operator.user.id, capability="training.view", effect="deny"))
    api_db.commit()
    operator.user._effective_caps_cache = None  # one instance stands in for every request
    assert operator.get("/api/v1/training/courses").status_code == 403
    assert operator.get(url).status_code == 403
    assert operator.get("/api/v1/expiry", params={"type": "training"}).json() == []
