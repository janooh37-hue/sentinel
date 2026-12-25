"""GET /workforce/employees/{id}/attendance — the per-employee month.

Contract under test:
  * every scheduled day in the window appears once, with its shift code,
    presence state, late minutes and its own punch list;
  * each punch carries its device but never a direction, because this provider
    reports none;
  * a user holding only workforce.self.view may read their OWN linked employee
    and nobody else's;
  * an over-wide or inverted window is refused as a 422, never a 500.
"""

from __future__ import annotations

from datetime import date, datetime, time, timedelta

import pytest
from sqlalchemy import select

from app.api.errors import AppError, ValidationFailedError
from app.core import clock
from app.db.models import BookCategory, Leave
from app.db.workforce_models import (
    AttendanceEvaluation,
    AttendancePunchAssignment,
    AttendancePunchProfile,
    AttendanceSyncState,
    DutyAssignmentEvent,
)
from app.schemas.employee import EmployeeUpdate
from app.services import (
    attendance_correction_service,
    attendance_evaluation_service,
    employee_service,
    employee_status_history,
    perm_service,
    workforce_dashboard_service,
    workforce_read_service,
)
from app.services.workforce_scope_service import (
    WorkforceScope,
    WorkforceScopeEntry,
    resolve_workforce_scope,
)
from tests.conftest import make_user
from tests.factories.attendance import add_punch, build_attendance_day, local, utc_naive

# `api_db` is a file-backed SQLite session with check_same_thread=False and a
# monkeypatched SessionLocal, which is what lets TestClient's worker thread
# share the test's database. A conftest `db_session` cannot: SQLite objects are
# thread-affine, so API calls would raise ProgrammingError.
from tests.test_leave_submitter import _record
from tests.test_workforce_api_permissions import _client, _scope
from tests.test_workforce_duty_cover_attendance import DAY as COVER_DAY
from tests.test_workforce_duty_cover_attendance import Pilot, at

DAY = date(2026, 8, 19)


def test_receiving_post_print_serial_requires_readable_cover_in_every_month(api_db) -> None:
    pilot = Pilot(api_db)
    pilot.crew("home", hour=8, home=True)
    pilot.publish(at(1, 17))
    pilot.cover(at(0, 10), at(0, 14), mode="partial")
    reader = make_user(api_db, role="operator", email="host-print@test.ae")
    for cap in (
        "workforce.people.view",
        "workforce.attendance.review",
        "employees.view",
        "leaves.view",
    ):
        perm_service.set_user_override(api_db, reader.id, cap, "grant")
    api_db.add(
        Leave(
            employee_id=pilot.employee.id,
            leave_type="Sick Leave",
            start_date=COVER_DAY - timedelta(days=1),
            end_date=COVER_DAY + timedelta(days=1),
        )
    )
    _scope(api_db, reader, kind="duty_post", duty_unit="Host", duty_post="Gate B")
    client = _client(api_db, reader)
    path = f"/api/v1/employees/{pilot.employee.id}/statement/prints"
    period = {"from_date": COVER_DAY.isoformat(), "to_date": COVER_DAY.isoformat()}
    month = client.get(f"/api/v1/workforce/employees/{pilot.employee.id}/attendance", params=period)
    assert month.status_code == 200 and len(month.json()["days"]) == 1
    covered = client.get(
        f"/api/v1/workforce/employees/{pilot.employee.id}/attendance",
        params={**period, "from_date": (COVER_DAY - timedelta(days=1)).isoformat()},
    )
    assert covered.json()["calendar_leaves"] == {COVER_DAY.isoformat(): ["Sick Leave"]}
    for day in (COVER_DAY - timedelta(days=1), COVER_DAY):
        api_db.add(
            Leave(
                employee_id=pilot.employee.id,
                leave_type="Leave Permit",
                status="Approved",
                start_date=day,
                end_date=day,
            )
        )
    api_db.commit()
    permits = client.get(
        f"/api/v1/workforce/employees/{pilot.employee.id}/attendance",
        params={
            **period,
            "from_date": (COVER_DAY - timedelta(days=1)).isoformat(),
            "include_print_context": True,
        },
    )
    assert permits.json()["print_permits"] == {COVER_DAY.isoformat(): [None]}
    body = {"kind": "attendance", "language": "en", "options": {}, **period}
    for outside in (
        {"from_date": None},
        {"from_date": "2026-07-31"},
        {"to_date": "2026-09-01"},
        {"from_date": "2026-08-18", "to_date": "2026-08-18"},
    ):
        assert client.post(path, json={**body, **outside}).status_code == 403
    printed = client.post(path, json=body)
    assert printed.status_code == 201, printed.text
    assert printed.json()["serial"] == 1


def test_calendar_leave_on_rest_days_is_scoped_and_respects_early_return(api_db) -> None:
    fixture = build_attendance_day(api_db, operational_date=DAY, posts=[("Gate 1", 1)])
    employee = fixture.employees[0]
    viewer = make_user(api_db, role="operator", email="calendar@test.ae")
    viewer.employee_id = employee.id
    for cap in ("workforce.self.view", "employees.view", "leaves.view"):
        perm_service.set_user_override(api_db, viewer.id, cap, "grant")
    for label, status, start, end, returned in (
        ("Annual Leave", "Completed", 14, 22, 18),
        ("Sick Leave - إجازة مرضية", "Approved", 17, 18, None),
        ("National Service", "Pending", 20, 31, None),
        ("Annual Leave", "Pending", 19, 20, None),
        ("Sick Leave", "Cancelled", 19, 20, None),
        ("Leave Permit", "Approved", 19, 19, None),
    ):
        api_db.add(
            Leave(
                employee_id=employee.id,
                leave_type=label,
                status=status,
                start_date=DAY.replace(day=start),
                end_date=DAY.replace(day=end),
                return_date=DAY.replace(day=returned) if returned else None,
            )
        )
    api_db.commit()
    client = _client(api_db, viewer)
    path = f"/api/v1/workforce/employees/{employee.id}/attendance"
    params = {"from_date": "2026-08-16", "to_date": "2026-08-21"}
    result = client.get(path, params=params).json()
    assert result["calendar_leaves"] == {
        "2026-08-16": ["Annual Leave"],
        "2026-08-17": ["Annual Leave", "Sick Leave"],
        "2026-08-18": ["Sick Leave"],
        "2026-08-20": ["National Service"],
        "2026-08-21": ["National Service"],
    }
    # The factory also materializes earlier shifts. Leave alone must not create
    # a new shift after the last occurrence.
    assert not any(day["operational_date"] > DAY.isoformat() for day in result["days"])
    for cap in ("employees.view", "leaves.view"):
        perm_service.set_user_override(api_db, viewer.id, cap, "deny")
        api_db.commit()
        assert client.get(path, params=params).json()["calendar_leaves"] == {}
        perm_service.set_user_override(api_db, viewer.id, cap, "grant")


def test_print_permits_require_visible_dates_and_current_readable_hours(api_db) -> None:
    employee = build_attendance_day(api_db, operational_date=DAY, posts=[("Gate", 1)]).employees[0]
    viewer = make_user(api_db, role="operator", email="permit-reader@test.ae")
    viewer.employee_id = employee.id
    for cap in ("workforce.self.view", "employees.view", "leaves.view", "books.view"):
        perm_service.set_user_override(api_db, viewer.id, cap, "grant")
    api_db.add(BookCategory(id="HR", prefix="HR"))
    for offset, status in enumerate(("Approved", "Pending", "Cancelled")):
        day = DAY + timedelta(days=offset)
        leave = Leave(
            employee_id=employee.id,
            leave_type="Leave Permit - تصريح خروج",
            start_date=day,
            end_date=day,
            status=status,
        )
        api_db.add(leave)
        api_db.flush()
        for sequence, duration in enumerate(("3", "٨"), 1):
            book = _record(api_db, leave, None, template="Leave Permit Form", sequence=sequence)
            book.versions[-1].fields = {"duration_hours": duration, "leave_reason": "Private"}
    api_db.commit()
    client = _client(api_db, viewer)
    path = f"/api/v1/workforce/employees/{employee.id}/attendance"
    params = {"from_date": DAY.isoformat(), "to_date": (DAY + timedelta(days=2)).isoformat()}
    assert client.get(path, params=params).json()["print_permits"] == {}
    params["include_print_context"] = "true"
    paper = client.get(path, params=params).json()
    assert paper["print_permits"] == {DAY.isoformat(): [8]}
    assert paper["calendar_leaves"] == {}
    assert "Private" not in str(paper)
    perm_service.set_user_override(api_db, viewer.id, "books.view", "deny")
    assert client.get(path, params=params).json()["print_permits"] == {DAY.isoformat(): [None]}
    perm_service.set_user_override(api_db, viewer.id, "leaves.view", "deny")
    assert client.get(path, params=params).json()["print_permits"] == {}


@pytest.mark.parametrize("both_days", [True, False])
def test_print_checks_sick_night_at_range_end_without_extending_leave(api_db, both_days) -> None:
    fixture = build_attendance_day(api_db, operational_date=DAY, posts=[("Gate", 1)])
    case = next(case for case in fixture.cases if case.shift_code_snapshot == "night")
    tomorrow = DAY + timedelta(days=1)
    api_db.add(
        Leave(
            employee_id=case.employee_id,
            leave_type="Sick Leave",
            status="Approved",
            start_date=DAY,
            end_date=tomorrow if both_days else DAY,
        )
    )
    api_db.flush()
    attendance_evaluation_service.evaluate_case(
        api_db, case.id, evaluated_at=local(tomorrow, time(10))
    )
    api_db.commit()
    response = _client(api_db, fixture.admin).get(
        f"/api/v1/workforce/employees/{case.employee_id}/attendance",
        params={
            "from_date": DAY.isoformat(),
            "to_date": DAY.isoformat(),
            "include_print_context": True,
        },
    )
    paper = response.json()
    night = next(day for day in paper["days"] if day["case_id"] == case.id)
    assert night["presence_state"] == "excused_leave"
    assert night["sick_night_covered"] is both_days
    assert paper["calendar_leaves"] == {DAY.isoformat(): ["Sick Leave"]}


def test_range_returns_one_entry_per_scheduled_day_with_its_punches(db_session) -> None:
    fixture = build_attendance_day(
        db_session,
        operational_date=DAY,
        posts=[("البوابة الرئيسية", 1)],
        punches={None: [time(4, 52), time(12, 40)]},
    )
    employee_id = fixture.employees[0].id
    scope = resolve_workforce_scope(db_session, fixture.admin)

    payload = workforce_read_service.employee_attendance_range(
        db_session,
        scope=scope,
        employee_id=employee_id,
        from_date=date(2026, 8, 1),
        to_date=date(2026, 8, 31),
    )

    assert payload["employee_id"] == employee_id
    assert payload["days"], "a rostered employee has scheduled days in August"
    keys = [(day["operational_date"], day["shift_code"]) for day in payload["days"]]
    assert len(keys) == len(set(keys)), "one entry per day per shift, never duplicated"
    for day in payload["days"]:
        assert day["shift_code"] in {"morning", "noon", "night", "office_day"}
        assert isinstance(day["punches"], list)

    punched = [day for day in payload["days"] if day["punch_count"] > 0]
    assert punched, "the punches the factory attached must appear"
    assert punched[0]["punches"][0]["device_name"] == "Main Gate Turnstile"
    assert "direction" not in punched[0]["punches"][0], (
        "this provider reports no direction, so the payload must not imply one"
    )


def test_each_day_publishes_the_grace_and_both_judgment_boundaries(db_session) -> None:
    """A client must judge by the policy, never by a constant of its own.

    Absence is due at shift end; pairing waits for the later checkout boundary.
    """
    fixture = build_attendance_day(
        db_session,
        operational_date=DAY,
        posts=[("البوابة الرئيسية", 1)],
        punches={None: [time(4, 52)]},
    )
    scope = resolve_workforce_scope(db_session, fixture.admin)

    payload = workforce_read_service.employee_attendance_range(
        db_session,
        scope=scope,
        employee_id=fixture.employees[0].id,
        from_date=DAY,
        to_date=DAY,
    )

    assert payload["days"], "the factory rosters this employee on the day under test"
    for day in payload["days"]:
        assert day["grace_minutes"] == 30
        assert day["absence_due_at"] == day["scheduled_end_at"]
        assert day["judgment_due_at"] == day["scheduled_end_at"] + timedelta(minutes=120)


def test_self_view_reads_own_record_only(api_db) -> None:
    """workforce.self.view is a self-scoped grant, not a roster grant."""
    fixture = build_attendance_day(api_db, operational_date=DAY, posts=[("البوابة الرئيسية", 2)])
    mine, theirs = fixture.employees[0], fixture.employees[1]

    viewer = make_user(api_db, role="operator", email="self-view@test.ae")
    viewer.employee_id = mine.id
    perm_service.set_user_override(api_db, viewer.id, "workforce.self.view", "grant")
    api_db.commit()

    client = _client(api_db, viewer)
    params = {"from_date": "2026-08-01", "to_date": "2026-08-31"}

    ok = client.get(f"/api/v1/workforce/employees/{mine.id}/attendance", params=params)
    assert ok.status_code == 200, ok.text
    assert ok.json()["employee_id"] == mine.id

    denied = client.get(f"/api/v1/workforce/employees/{theirs.id}/attendance", params=params)
    assert denied.status_code == 403, denied.text


def test_foreign_range_denies_before_loading_punch_habits(db_session, monkeypatch) -> None:
    fixture = build_attendance_day(
        db_session, operational_date=DAY, posts=[("البوابة الرئيسية", 1)]
    )
    target = fixture.employees[0]
    target.department = "Finance"
    db_session.add(
        AttendancePunchProfile(
            employee_id=target.id,
            shift_code="morning",
            sample_days=10,
            arrival_early_offset=-30,
            arrival_typical_offset=5,
            departure_typical_offset=0,
            departure_late_offset=30,
            suggested_shift_code=None,
            window_days=30,
        )
    )
    db_session.commit()
    scope = WorkforceScope(
        entries=(WorkforceScopeEntry(scope_kind="department", department="Operations"),)
    )
    original_scalars = db_session.scalars
    profile_queries = []

    def recording_scalars(statement, *args, **kwargs):
        if "attendance_punch_profiles" in str(statement):
            profile_queries.append(statement)
        return original_scalars(statement, *args, **kwargs)

    monkeypatch.setattr(db_session, "scalars", recording_scalars)
    with pytest.raises(AppError) as denied:
        workforce_read_service.employee_attendance_range(
            db_session,
            scope=scope,
            employee_id=target.id,
            from_date=date(2026, 8, 1),
            to_date=date(2026, 8, 31),
        )
    assert denied.value.code == "FORBIDDEN"
    assert profile_queries == []


def test_roster_reader_needs_both_review_and_people_view(api_db) -> None:
    fixture = build_attendance_day(api_db, operational_date=DAY, posts=[("التفتيش", 1)])
    target = fixture.employees[0]

    half = make_user(api_db, role="operator", email="half-capability@test.ae")
    _scope(api_db, half, kind="organization")
    perm_service.set_user_override(api_db, half.id, "workforce.people.view", "grant")
    api_db.commit()

    response = _client(api_db, half).get(
        f"/api/v1/workforce/employees/{target.id}/attendance",
        params={"from_date": "2026-08-01", "to_date": "2026-08-31"},
    )
    assert response.status_code == 403, response.text

    perm_service.set_user_override(api_db, half.id, "workforce.attendance.review", "grant")
    api_db.commit()

    allowed = _client(api_db, half).get(
        f"/api/v1/workforce/employees/{target.id}/attendance",
        params={"from_date": "2026-08-01", "to_date": "2026-08-31"},
    )
    assert allowed.status_code == 200, allowed.text


@pytest.mark.parametrize(
    ("from_date", "to_date"),
    [
        (date(2026, 1, 1), date(2026, 12, 31)),  # wider than 92 days
        (date(2026, 8, 31), date(2026, 8, 1)),  # inverted
    ],
)
def test_invalid_windows_are_rejected(db_session, from_date: date, to_date: date) -> None:
    fixture = build_attendance_day(db_session, operational_date=DAY, posts=[("التفتيش", 1)])
    scope = resolve_workforce_scope(db_session, fixture.admin)

    with pytest.raises(ValidationFailedError):
        workforce_read_service.employee_attendance_range(
            db_session,
            scope=scope,
            employee_id=fixture.employees[0].id,
            from_date=from_date,
            to_date=to_date,
        )


def test_over_wide_window_is_a_422_through_the_api(api_db) -> None:
    """The bound must surface as 422, not as a 500 from the catch-all handler."""
    fixture = build_attendance_day(api_db, operational_date=DAY, posts=[("التفتيش", 1)])

    response = _client(api_db, fixture.admin).get(
        f"/api/v1/workforce/employees/{fixture.employees[0].id}/attendance",
        params={"from_date": "2026-01-01", "to_date": "2026-12-31"},
    )

    assert response.status_code == 422, response.text
    assert response.json()["error"]["code"] == "ATTENDANCE_RANGE_TOO_WIDE"


@pytest.mark.parametrize(
    ("leave_type", "leave_kind", "leave_label"),
    [
        ("Duty Leave - إجازة مهمة رسمية", "duty", "Duty Leave"),
        ("Hajj Leave - إجازة حج", "other", "Hajj Leave"),
    ],
)
def test_employee_days_expose_case_and_primary_leave(
    api_db, leave_type, leave_kind, leave_label
) -> None:
    fixture = build_attendance_day(api_db, operational_date=DAY, posts=[("Gate 1", 1)])
    employee = fixture.employees[0]
    api_db.add(
        Leave(
            employee_id=employee.id,
            leave_type=leave_type,
            status="Approved",
            start_date=DAY,
            end_date=DAY,
        )
    )
    api_db.flush()
    for case in fixture.cases:
        attendance_evaluation_service.evaluate_case(
            api_db, case.id, evaluated_at=local(DAY, time(23, 59))
        )
    api_db.commit()

    response = _client(api_db, fixture.admin).get(
        f"/api/v1/workforce/employees/{employee.id}/attendance",
        params={"from_date": DAY.isoformat(), "to_date": DAY.isoformat()},
    )

    assert response.status_code == 200, response.text
    days = response.json()["days"]
    assert {day["case_id"] for day in days} == {case.id for case in fixture.cases}
    assert {(day["leave_kind"], day["leave_label"]) for day in days} == {(leave_kind, leave_label)}


@pytest.mark.parametrize("correction", ["none", "different_out", "clear_out"])
def test_employee_days_expose_correction_aware_in_and_out(api_db, correction) -> None:
    fixture = build_attendance_day(api_db, operational_date=DAY, posts=[("Gate 1", 1)])
    employee = fixture.employees[0]
    case = next(case for case in fixture.cases if case.shift_code_snapshot == "morning")
    api_db.add(
        AttendanceEvaluation(
            attendance_case_id=case.id,
            revision=2,
            presence_state="completed",
            reason_code="SHIFT_COMPLETED",
            first_in_at=datetime(2026, 8, 19, 1, 10),
            final_out_at=datetime(2026, 8, 19, 9),
            algorithm_version="read-contract",
            input_fingerprint="employee-in-out",
        )
    )
    api_db.flush()
    if correction != "none":
        corrected_out = datetime(2026, 8, 19, 8, 50) if correction == "different_out" else None
        attendance_correction_service.correct(
            api_db,
            scope=resolve_workforce_scope(api_db, fixture.admin),
            case_id=case.id,
            snapshot={
                "replacement_presence_state": "completed",
                "replacement_first_in_at": datetime(2026, 8, 19, 1, 2),
                "replacement_latest_in_at": None,
                "replacement_final_out_at": corrected_out,
                "replacement_late_minutes": None,
                "replacement_early_exit_minutes": 4 if corrected_out else None,
                "replacement_missing_checkout": False,
                "reason": "Arrival verified against the gate register",
            },
            if_match=attendance_correction_service.case_etag(api_db, case.id),
            actor=fixture.admin,
        )
    api_db.commit()

    response = _client(api_db, fixture.admin).get(
        f"/api/v1/workforce/employees/{employee.id}/attendance",
        params={"from_date": DAY.isoformat(), "to_date": DAY.isoformat()},
    )

    assert response.status_code == 200, response.text
    day = next(day for day in response.json()["days"] if day["case_id"] == case.id)
    assert day["first_in_at"] == (
        "2026-08-19T01:10:00Z" if correction == "none" else "2026-08-19T01:02:00Z"
    )
    assert (
        day["final_out_at"]
        == {
            "none": "2026-08-19T09:00:00Z",
            "different_out": "2026-08-19T08:50:00Z",
            "clear_out": None,
        }[correction]
    )
    assert day["corrected"] is (correction != "none")
    assert (
        day["early_exit_minutes"] == {"none": 0, "different_out": 4, "clear_out": None}[correction]
    )


@pytest.mark.parametrize("corrected", [False, True])
def test_worked_leave_shows_primary_label_and_respects_corrections_in_day_and_month(
    api_db, corrected
) -> None:
    fixture = build_attendance_day(api_db, operational_date=DAY, posts=[("Gate 1", 1)])
    employee = fixture.employees[0]
    case = next(case for case in fixture.cases if case.shift_code_snapshot == "morning")
    if corrected:
        attendance_correction_service.correct(
            api_db,
            scope=resolve_workforce_scope(api_db, fixture.admin),
            case_id=case.id,
            snapshot={
                "replacement_presence_state": "absent",
                "replacement_first_in_at": None,
                "replacement_latest_in_at": None,
                "replacement_final_out_at": None,
                "replacement_late_minutes": None,
                "replacement_early_exit_minutes": None,
                "replacement_missing_checkout": False,
                "reason": "Supervisor verified absence",
            },
            if_match=attendance_correction_service.case_etag(api_db, case.id),
            actor=fixture.admin,
        )
    for label in ("Annual Leave", "Sick Leave - إجازة مرضية"):
        api_db.add(
            Leave(
                employee_id=employee.id,
                leave_type=label,
                status="Approved",
                start_date=DAY,
                end_date=DAY,
            )
        )
    add_punch(
        api_db,
        provider_person=fixture.provider_people[employee.id],
        occurred_at=local(DAY, time(6)),
    )
    api_db.flush()
    result = attendance_evaluation_service.evaluate_case(
        api_db, case.id, evaluated_at=local(DAY, time(18))
    )
    assert {source.leave.leave_type for source in result.leave_sources} == {
        "Annual Leave",
        "Sick Leave - إجازة مرضية",
    }
    api_db.commit()

    client = _client(api_db, fixture.admin)
    register = client.get(
        "/api/v1/workforce/attendance/day", params={"operational_date": DAY.isoformat()}
    )
    month = client.get(
        f"/api/v1/workforce/employees/{employee.id}/attendance",
        params={"from_date": DAY.isoformat(), "to_date": DAY.isoformat()},
    )
    assert register.status_code == month.status_code == 200
    assert set(month.json()["calendar_leaves"][DAY.isoformat()]) == {"Annual Leave", "Sick Leave"}
    for rows in (register.json()["items"], month.json()["days"]):
        row = next(row for row in rows if row["case_id"] == case.id)
        assert row["corrected"] is corrected
        assert row["presence_state"] == ("absent" if corrected else "completed")
        assert row["first_in_at"] == (None if corrected else "2026-08-19T02:00:00Z")
        assert row["punch_count"] == 1
        assert row["reason_code"] == "PUNCH_ON_DAY_OFF"
        assert row["leave_label"] == "Sick Leave" and row["leave_kind"] is None
        assert not row.get("on_leave")


@pytest.mark.parametrize("direction", ["out", "unknown"])
def test_exit_only_is_not_timed_as_a_late_arrival_in_day_or_month(api_db, direction) -> None:
    fixture = build_attendance_day(api_db, operational_date=DAY, posts=[("Gate 1", 1)])
    employee = fixture.employees[0]
    case = next(case for case in fixture.cases if case.shift_code_snapshot == "morning")
    punch = add_punch(
        api_db,
        provider_person=fixture.provider_people[employee.id],
        occurred_at=local(DAY, time(12, 58)),
    )
    punch.direction = direction
    api_db.flush()
    attendance_evaluation_service.evaluate_case(api_db, case.id, evaluated_at=local(DAY, time(18)))
    api_db.commit()

    client = _client(api_db, fixture.admin)
    register = client.get(
        "/api/v1/workforce/attendance/day",
        params={"operational_date": DAY.isoformat(), "shift_code": "morning"},
    )
    month = client.get(
        f"/api/v1/workforce/employees/{employee.id}/attendance",
        params={"from_date": DAY.isoformat(), "to_date": DAY.isoformat()},
    )
    assert register.status_code == month.status_code == 200
    for rows in (register.json()["items"], month.json()["days"]):
        row = next(row for row in rows if row["case_id"] == case.id)
        assert row["punch_count"] == 1
        assert row["first_in_at"] is None
        assert row["final_out_at"] == "2026-08-19T08:58:00Z"
        assert row["late_minutes"] is None


def test_legacy_overnight_absence_is_hidden_in_register_and_month_until_end(
    api_db, monkeypatch: pytest.MonkeyPatch
) -> None:
    fixture = build_attendance_day(api_db, operational_date=DAY, posts=[("Gate 1", 1)])
    employee = fixture.employees[0]
    case = next(case for case in fixture.cases if case.shift_code_snapshot == "night")
    just_before_end = case.scheduled_end_at - timedelta(microseconds=1)
    now = just_before_end
    monkeypatch.setattr(clock, "utcnow", lambda: now)
    api_db.add(
        AttendanceEvaluation(
            attendance_case_id=case.id,
            revision=2,
            presence_state="absent",
            reason_code="NO_IN_AFTER_THRESHOLD",
            sync_fresh_through=just_before_end,
            evaluated_at=case.scheduled_start_at + timedelta(hours=1),
            algorithm_version="workforce-attendance-v4",
            input_fingerprint="legacy-premature-absence",
        )
    )
    sync = api_db.get(AttendanceSyncState, ("biotime", "punches"))
    assert sync is not None
    sync.fresh_through = just_before_end
    api_db.commit()

    client = _client(api_db, fixture.admin)

    def projected_states() -> list[tuple[str, bool]]:
        register = client.get(
            "/api/v1/workforce/attendance/day",
            params={"operational_date": DAY.isoformat(), "shift_code": "night"},
        )
        month = client.get(
            f"/api/v1/workforce/employees/{employee.id}/attendance",
            params={"from_date": DAY.isoformat(), "to_date": DAY.isoformat()},
        )
        assert register.status_code == month.status_code == 200
        return [
            (row["presence_state"], row["absence_verifiable"])
            for rows in (register.json()["items"], month.json()["days"])
            for row in rows
            if row["case_id"] == case.id
        ]

    assert projected_states() == [("scheduled", False)] * 2
    now = case.scheduled_end_at
    assert projected_states() == [("unknown", False)] * 2
    sync.fresh_through = now
    api_db.commit()
    assert projected_states() == [("absent", True)] * 2
    detail = client.get(f"/api/v1/workforce/attendance/cases/{case.id}").json()
    assert detail["effective"]["presence_state"] == "absent"
    assert detail["early_exit_grace_minutes"] == 30
    scope = resolve_workforce_scope(api_db, fixture.admin)
    exceptions = workforce_read_service.list_exceptions(
        api_db, scope=scope, operational_date=DAY, presence="absent"
    )
    assert case.id in {item["case_id"] for item in exceptions}
    roster = workforce_read_service.list_roster(api_db, scope=scope, operational_date=DAY)
    assert next(row for row in roster if row["shift_code"] == "night")["presence_state"] == "absent"

    now = just_before_end
    sync.fresh_through = just_before_end
    attendance_correction_service.correct(
        api_db,
        scope=resolve_workforce_scope(api_db, fixture.admin),
        case_id=case.id,
        snapshot={
            "replacement_presence_state": "absent",
            "replacement_first_in_at": None,
            "replacement_latest_in_at": None,
            "replacement_final_out_at": None,
            "replacement_late_minutes": None,
            "replacement_early_exit_minutes": None,
            "replacement_missing_checkout": None,
            "reason": "Supervisor confirmed nonattendance",
        },
        if_match=attendance_correction_service.case_etag(api_db, case.id),
        actor=fixture.admin,
    )
    api_db.commit()
    assert projected_states() == [("absent", False)] * 2


@pytest.mark.parametrize("non_shift", ["منتهي الخدمة", "غير محدد"])
def test_non_shift_category_does_not_hide_valid_duty_history(db_session, non_shift) -> None:
    fixture = build_attendance_day(db_session, operational_date=DAY, posts=[("Gate 1", 1)])
    employee = fixture.employees[0]
    morning = next(case for case in fixture.cases if case.shift_code_snapshot == "morning")
    other = next(case for case in fixture.cases if case != morning)
    other.shift_code_snapshot = non_shift
    employee.duty_unit = non_shift
    db_session.flush()
    scope = resolve_workforce_scope(db_session, fixture.admin)

    rows = workforce_read_service.list_attendance_day(db_session, scope=scope, operational_date=DAY)
    month = workforce_read_service.employee_attendance_range(
        db_session, scope=scope, employee_id=employee.id, from_date=DAY, to_date=DAY
    )
    assert [row["case_id"] for row in rows] == [morning.id]
    assert [row["case_id"] for row in month["days"]] == [morning.id]


def test_a_newer_captured_duty_outranks_a_legacy_transfer_for_scope(db_session) -> None:
    fixture = build_attendance_day(
        db_session, operational_date=DAY - timedelta(days=1), posts=[("Desk", 1)]
    )
    (employee,) = fixture.employees
    transferred_at = utc_naive(local(DAY - timedelta(days=60), time(9)))
    db_session.add(
        DutyAssignmentEvent(
            employee_id=employee.id,
            event_type="transfer",
            from_unit="Alpha",
            to_department="Security",
            to_unit="Beta",
            to_post="Gate 1",
            effective_at=transferred_at,
            created_at=transferred_at,
            actor_user_id=fixture.admin.id,
        )
    )
    # A legacy direct edit has no transfer record. The directory already held
    # this placement before the next pair of shifts was due.
    employee.duty_unit = "Reception"
    employee.updated_at = utc_naive(local(DAY - timedelta(days=1), time(12)))
    db_session.commit()
    morning, night = attendance_evaluation_service.materialize_scheduled_cases(
        db_session,
        employee_id=employee.id,
        evaluation_start_at=local(DAY, time()),
        horizon=local(DAY, time(23)),
    )
    # A later clear changes the night duty, not the frozen morning placement.
    employee.duty_unit = employee.duty_post = None
    db_session.add(
        DutyAssignmentEvent(
            employee_id=employee.id,
            event_type="manual_change",
            from_unit="Reception",
            to_department="Security",
            to_unit=None,
            effective_at=night.scheduled_start_at,
            actor_user_id=fixture.admin.id,
        )
    )
    db_session.commit()
    old = WorkforceScope(entries=(WorkforceScopeEntry(scope_kind="duty_unit", duty_unit="Beta"),))
    current = WorkforceScope(
        entries=(WorkforceScopeEntry(scope_kind="duty_unit", duty_unit="Reception"),)
    )
    assert (
        workforce_read_service.list_attendance_day(db_session, scope=old, operational_date=DAY)
        == []
    )
    with pytest.raises(AppError) as denied:
        workforce_read_service.get_attendance_case(db_session, scope=old, case_id=morning.id)
    assert denied.value.code == "FORBIDDEN"
    rows = workforce_read_service.list_attendance_day(
        db_session, scope=current, operational_date=DAY
    )
    assert [(row["case_id"], row["duty_unit"], row["duty_post"]) for row in rows] == [
        (morning.id, "Reception", "Desk")
    ]


def test_administrative_categories_are_not_attendance_even_with_real_shifts(api_db) -> None:
    fixture = build_attendance_day(api_db, operational_date=DAY, posts=[("Gate 1", 5)])
    kept, *excluded = fixture.employees
    for employee, unit in zip(excluded, (None, " \t ", "غير محدد", "منتهي الخدمة"), strict=True):
        for case in fixture.cases:
            if case.employee_id == employee.id:
                case.duty_unit_snapshot = unit
    api_db.commit()

    client = _client(api_db, fixture.admin)
    params = {"operational_date": DAY.isoformat()}
    for path in ("roster", "attendance/day", "attendance/exceptions"):
        response = client.get(f"/api/v1/workforce/{path}", params=params)
        assert response.status_code == 200, response.text
        assert {row["employee_id"] for row in response.json()["items"]} == {kept.id}


@pytest.mark.parametrize(("status", "returned"), [("Resigned", False), ("Terminated", True)])
def test_departure_effective_date_does_not_remove_earlier_duty(
    db_session, status, returned
) -> None:
    fixture = build_attendance_day(db_session, operational_date=DAY, posts=[("Gate 1", 1)])
    employee = fixture.employees[0]
    employee_status_history.record_status_event(
        db_session,
        employee.id,
        from_status="Active",
        to_status=status,
        effective_date=DAY,
        kind=employee_status_history.KIND_APPLIED,
        source=employee_status_history.SOURCE_SCHEDULER,
    )
    # In either current state, the old workplace only applies on dates when
    # the worker was actually eligible.
    if returned:
        employee_status_history.record_status_event(
            db_session,
            employee.id,
            from_status=status,
            to_status="Active",
            effective_date=DAY + timedelta(days=1),
            kind=employee_status_history.KIND_CHANGED,
            source=employee_status_history.SOURCE_MANUAL,
        )
        employee.duty_unit = "Reception"
    else:
        employee.status = status
        employee.duty_unit = None
        employee.end_date = DAY
    db_session.flush()
    scope = resolve_workforce_scope(db_session, fixture.admin)
    history = workforce_read_service.employee_attendance_range(
        db_session,
        scope=scope,
        employee_id=employee.id,
        from_date=DAY - timedelta(days=3),
        to_date=DAY,
    )["days"]
    assert history
    assert all(row["operational_date"] < DAY for row in history)
    assert not workforce_read_service.list_attendance_day(
        db_session, scope=scope, operational_date=DAY
    )


def test_self_absence_uses_the_verified_feed_after_the_original_revision(api_db) -> None:
    day = DAY - timedelta(days=1)  # Crew 2 has one noon shift, ending at 21:00.
    fixture = build_attendance_day(api_db, operational_date=day, posts=[("Gate 1", 1)])
    (case,) = fixture.cases
    evaluation = api_db.scalar(
        select(AttendanceEvaluation).where(AttendanceEvaluation.attendance_case_id == case.id)
    )
    evaluation.sync_fresh_through = case.scheduled_start_at + timedelta(hours=1)
    api_db.commit()
    snapshot = workforce_dashboard_service.get_workforce_snapshot(
        api_db,
        scope=resolve_workforce_scope(api_db, fixture.admin),
        self_employee_id=case.employee_id,
        include_aggregate=False,
        now=local(day, time(22)),
    ).value
    assert snapshot["self"]["presence_state"] == "absent"
    assert evaluation.sync_fresh_through < case.scheduled_end_at


def test_editing_duty_unit_keeps_started_duty_and_raw_punches(
    api_db, monkeypatch: pytest.MonkeyPatch
) -> None:
    fixture = build_attendance_day(api_db, operational_date=DAY, posts=[("Gate 1", 1)])
    employee = fixture.employees[0]
    former_unit = employee.duty_unit
    morning, night = fixture.cases
    punch = add_punch(
        api_db,
        provider_person=fixture.provider_people[employee.id],
        occurred_at=local(DAY, time(21, 2)),
    )
    api_db.add(
        AttendancePunchAssignment(
            punch_id=punch.id,
            attendance_case_id=night.id,
            algorithm_version="duty-history-test",
        )
    )
    at = utc_naive(local(DAY, time(16)))
    monkeypatch.setattr(employee_service, "utcnow", lambda: at)
    employee_service.update_employee(
        api_db, employee.id, EmployeeUpdate(duty_unit=None), actor_user_id=fixture.admin.id
    )

    client = _client(api_db, fixture.admin)
    params = {"operational_date": DAY.isoformat()}
    register = client.get("/api/v1/workforce/attendance/day", params=params)
    punch_log = client.get("/api/v1/workforce/attendance/punches", params=params)
    assert register.status_code == punch_log.status_code == 200
    assert [(item["case_id"], item["duty_unit"]) for item in register.json()["items"]] == [
        (morning.id, former_unit)
    ]
    assert [item["case_id"] for item in punch_log.json()["items"]] == [night.id]
    assert night.duty_unit_snapshot == former_unit
    event = api_db.scalar(
        select(DutyAssignmentEvent).where(DutyAssignmentEvent.employee_id == employee.id)
    )
    assert event is not None and (event.from_unit, event.to_unit) == (former_unit, None)


@pytest.mark.parametrize(("out_local", "early"), [(time(12, 29, 59), 1), (time(12, 30), 0)])
def test_confirmed_early_checkout_uses_policy_before_window_closes(api_db, out_local, early):
    fixture = build_attendance_day(api_db, operational_date=DAY, posts=[("Gate 1", 1)])
    employee = fixture.employees[0]
    case = next(case for case in fixture.cases if case.shift_code_snapshot == "morning")
    provider_person = fixture.provider_people[employee.id]
    arrival = add_punch(api_db, provider_person=provider_person, occurred_at=local(DAY, time(5)))
    departure = add_punch(
        api_db, provider_person=provider_person, occurred_at=local(DAY, out_local)
    )
    arrival.direction = "in"
    departure.direction = "out"
    api_db.flush()
    evaluated_at = local(DAY, time(12, 31))
    evaluation = attendance_evaluation_service.evaluate_case(
        api_db, case.id, evaluated_at=evaluated_at
    )
    assert evaluation is not None and evaluation.early_exit_minutes == early
    api_db.commit()

    client = _client(api_db, fixture.admin)
    register = client.get(
        "/api/v1/workforce/attendance/day",
        params={"operational_date": DAY.isoformat(), "shift_code": "morning"},
    )
    month = client.get(
        f"/api/v1/workforce/employees/{employee.id}/attendance",
        params={"from_date": DAY.isoformat(), "to_date": DAY.isoformat()},
    )
    exceptions = client.get(
        "/api/v1/workforce/attendance/exceptions", params={"operational_date": DAY.isoformat()}
    )
    assert register.status_code == month.status_code == exceptions.status_code == 200
    for rows in (register.json()["items"], month.json()["days"]):
        row = next(item for item in rows if item["case_id"] == case.id)
        assert row["early_exit_minutes"] == early
    assert [
        row["early_exit_minutes"] for row in exceptions.json()["items"] if row["case_id"] == case.id
    ] == ([early] if early else [])
