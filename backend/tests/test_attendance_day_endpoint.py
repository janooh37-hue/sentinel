"""GET /workforce/attendance/day — the register payload.

Contract under test:
  * one row per person per scheduled shift for the operational date;
  * first_punch_at / last_punch_at / punch_count come from the punches the
    evaluator would accept as evidence, so the register can print "05:47" and
    "+17m" — NOT from attendance_punch_assignments, which stays empty on this
    build because no punch carries a direction;
  * a person with no punch reports no bounds and no lateness, never a zero;
  * on_leave is true only for an excused-leave evaluation, because a person on
    approved leave leaves the coverage denominator instead of reading as a gap;
  * the shift_code filter narrows to one window.

All arrangement goes through tests.factories.attendance: seed_workforce_roster
alone creates no memberships, occurrences or cases.
"""

from __future__ import annotations

from datetime import date, datetime, time

import pytest

from app.db.models import Leave, User, UserPermission
from app.db.workforce_models import AttendanceEvaluation, AttendanceSyncState
from app.services import (
    attendance_correction_service,
    attendance_evaluation_service,
    workforce_read_service,
)
from app.services.workforce_scope_service import resolve_workforce_scope
from tests.factories.attendance import build_attendance_day, local
from tests.test_workforce_api_permissions import _client

DAY = date(2026, 8, 19)


def test_the_day_says_how_far_punches_were_read_to_whoever_may_review_it(api_db) -> None:
    fixture = build_attendance_day(api_db, operational_date=DAY, posts=[("Gate 1", 1)])
    reviewer = User(email="reviewer@test.ae", password_hash="x", status="active", role="operator")
    api_db.add(reviewer)
    api_db.flush()
    for capability in ("workforce.attendance.review", "workforce.people.view"):
        api_db.add(UserPermission(user_id=reviewer.id, capability=capability, effect="grant"))
    api_db.commit()

    def fresh_through(user) -> str | None:
        response = _client(api_db, user).get(
            "/api/v1/workforce/attendance/day", params={"operational_date": DAY.isoformat()}
        )
        assert response.status_code == 200, response.text
        return response.json()["punches_fresh_through"]

    status = _client(api_db, reviewer).get("/api/v1/workforce/integration/status")
    assert status.status_code == 403
    assert fresh_through(reviewer) == fresh_through(fixture.admin) == "2026-08-19T19:59:00Z"

    api_db.get(AttendanceSyncState, ("biotime", "punches")).fresh_through = None
    api_db.commit()
    assert fresh_through(reviewer) is None


def test_day_rows_carry_punch_bounds(db_session) -> None:
    fixture = build_attendance_day(
        db_session,
        operational_date=DAY,
        posts=[("البوابة الرئيسية", 2)],
        punches={None: [time(4, 47), time(12, 6)]},
    )
    scope = resolve_workforce_scope(db_session, fixture.admin)

    rows = workforce_read_service.list_attendance_day(db_session, scope=scope, operational_date=DAY)

    assert rows, "the factory day must produce rows"
    morning = [row for row in rows if row["shift_code"] == "morning"]
    assert morning, "19 Aug has a morning shift for this crew"
    row = morning[0]
    assert row["punch_count"] == 2
    assert row["first_punch_at"] is not None
    assert row["last_punch_at"] is not None
    assert row["first_punch_at"] < row["last_punch_at"]
    assert row["on_leave"] is False
    # 04:47 local is 13 minutes before a 05:00 start, so there is no lateness.
    assert row["late_minutes"] == 0


@pytest.mark.parametrize(
    ("arrival", "offset"),
    [
        (time(5, 30), 30),
        (time(5, 30, 59), 30),
        (time(5, 31), 31),
        (time(5, 31, 20), 31),
        (time(5, 47), 47),
    ],
)
def test_late_arrival_reports_raw_minutes_past_the_scheduled_start(
    db_session, arrival: time, offset: int
) -> None:
    fixture = build_attendance_day(
        db_session,
        operational_date=DAY,
        posts=[("التفتيش", 1)],
        punches={None: [arrival]},
    )
    scope = resolve_workforce_scope(db_session, fixture.admin)

    rows = workforce_read_service.list_attendance_day(
        db_session, scope=scope, operational_date=DAY, shift_code="morning"
    )

    assert len(rows) == 1
    # Sending the rounded-up raw offset reproduces the evaluator's post-grace minutes.
    assert rows[0]["late_minutes"] == offset
    assert rows[0]["punch_count"] == 1
    exceptions = workforce_read_service.list_exceptions(
        db_session, scope=scope, operational_date=DAY
    )
    morning = next(row for row in exceptions if row["case_id"] == rows[0]["case_id"])
    assert morning["late_minutes"] == max(0, offset - 30)
    case = workforce_read_service.get_attendance_case(
        db_session, scope=scope, case_id=rows[0]["case_id"]
    )
    assert case["effective"]["late_minutes"] == offset


def test_a_person_with_no_punch_reports_no_bounds(db_session) -> None:
    fixture = build_attendance_day(db_session, operational_date=DAY, posts=[("التفتيش", 1)])
    scope = resolve_workforce_scope(db_session, fixture.admin)

    rows = workforce_read_service.list_attendance_day(db_session, scope=scope, operational_date=DAY)

    assert rows
    assert rows[0]["punch_count"] == 0
    assert rows[0]["first_punch_at"] is None
    assert rows[0]["last_punch_at"] is None
    assert rows[0]["late_minutes"] is None, "absent is not the same as on time"


def test_shift_code_filter_narrows_the_day(db_session) -> None:
    fixture = build_attendance_day(
        db_session, operational_date=DAY, posts=[("البوابة الرئيسية", 2)]
    )
    scope = resolve_workforce_scope(db_session, fixture.admin)

    everything = workforce_read_service.list_attendance_day(
        db_session, scope=scope, operational_date=DAY
    )
    codes = {row["shift_code"] for row in everything}
    assert codes == {"morning", "night"}, "19 Aug is the rotation's double day"
    assert len(everything) == 2 * len(fixture.employees)

    narrowed = workforce_read_service.list_attendance_day(
        db_session, scope=scope, operational_date=DAY, shift_code="morning"
    )

    assert narrowed
    assert {row["shift_code"] for row in narrowed} == {"morning"}
    assert len(narrowed) == len(everything) // 2


def test_double_shift_rows_publish_their_exact_case_ids(db_session) -> None:
    fixture = build_attendance_day(
        db_session, operational_date=DAY, posts=[("البوابة الرئيسية", 1)]
    )
    scope = resolve_workforce_scope(db_session, fixture.admin)

    rows = workforce_read_service.list_attendance_day(db_session, scope=scope, operational_date=DAY)

    employee = fixture.employees[0]
    expected = {
        case.shift_code_snapshot: case.id
        for case in fixture.cases
        if case.employee_id == employee.id
    }
    assert expected.keys() == {"morning", "night"}
    actual = {
        row["shift_code"]: row["case_id"] for row in rows if row["employee_id"] == employee.id
    }
    assert actual == expected


def test_rows_group_by_the_duty_hierarchy_the_register_prints(db_session) -> None:
    fixture = build_attendance_day(
        db_session,
        operational_date=DAY,
        posts=[("البوابة الرئيسية", 2), ("برج المراقبة", 1)],
    )
    scope = resolve_workforce_scope(db_session, fixture.admin)

    rows = workforce_read_service.list_attendance_day(
        db_session, scope=scope, operational_date=DAY, shift_code="morning"
    )

    assert {row["duty_unit"] for row in rows} == {"السرية الثانية"}
    assert {row["duty_post"] for row in rows} == {"البوابة الرئيسية", "برج المراقبة"}
    assert all(row["name_en"] for row in rows), "the register prints names"


@pytest.mark.parametrize("correction", ["none", "departure", "clear"])
def test_day_rows_expose_latest_and_corrected_final_out(api_db, correction) -> None:
    fixture = build_attendance_day(api_db, operational_date=DAY, posts=[("Gate 1", 1)])
    case = next(case for case in fixture.cases if case.shift_code_snapshot == "morning")
    latest = AttendanceEvaluation(
        attendance_case_id=case.id,
        revision=2,
        presence_state="completed",
        reason_code="SHIFT_COMPLETED",
        final_out_at=datetime(2026, 8, 19, 9),
        algorithm_version="read-contract",
        input_fingerprint="latest-final-out",
    )
    api_db.add(latest)
    api_db.flush()
    expected = "2026-08-19T09:00:00Z"
    if correction != "none":
        departure = datetime(2026, 8, 19, 9, 30) if correction == "departure" else None
        attendance_correction_service.correct(
            api_db,
            scope=resolve_workforce_scope(api_db, fixture.admin),
            case_id=case.id,
            snapshot={
                "replacement_presence_state": "completed",
                "replacement_first_in_at": None,
                "replacement_latest_in_at": None,
                "replacement_final_out_at": departure,
                "replacement_late_minutes": None,
                "replacement_early_exit_minutes": None,
                "replacement_missing_checkout": False,
                "reason": "Verified departure against the supervisor register",
            },
            if_match=attendance_correction_service.case_etag(api_db, case.id),
            actor=fixture.admin,
        )
        expected = "2026-08-19T09:30:00Z" if departure else None
    api_db.commit()

    response = _client(api_db, fixture.admin).get(
        "/api/v1/workforce/attendance/day", params={"operational_date": DAY.isoformat()}
    )

    assert response.status_code == 200, response.text
    row = next(row for row in response.json()["items"] if row["case_id"] == case.id)
    assert row["final_out_at"] == expected
    assert row["leave_kind"] is None
    assert row["leave_label"] is None


@pytest.mark.parametrize("correction", ["none", "arrival", "clear"])
def test_day_rows_expose_correction_aware_first_in(api_db, correction) -> None:
    fixture = build_attendance_day(api_db, operational_date=DAY, posts=[("Gate 1", 1)])
    case = next(case for case in fixture.cases if case.shift_code_snapshot == "morning")
    api_db.add(
        AttendanceEvaluation(
            attendance_case_id=case.id,
            revision=2,
            presence_state="completed",
            reason_code="SHIFT_COMPLETED",
            first_in_at=datetime(2026, 8, 19, 1, 10),
            algorithm_version="read-contract",
            input_fingerprint="latest-first-in",
        )
    )
    api_db.flush()
    expected = "2026-08-19T01:10:00Z"
    if correction != "none":
        arrival = datetime(2026, 8, 19, 1, 2) if correction == "arrival" else None
        attendance_correction_service.correct(
            api_db,
            scope=resolve_workforce_scope(api_db, fixture.admin),
            case_id=case.id,
            snapshot={
                "replacement_presence_state": "completed",
                "replacement_first_in_at": arrival,
                "replacement_latest_in_at": None,
                "replacement_final_out_at": None,
                "replacement_late_minutes": None,
                "replacement_early_exit_minutes": None,
                "replacement_missing_checkout": False,
                "reason": "Arrival verified against the gate register",
            },
            if_match=attendance_correction_service.case_etag(api_db, case.id),
            actor=fixture.admin,
        )
        expected = "2026-08-19T01:02:00Z" if arrival else None
    api_db.commit()

    response = _client(api_db, fixture.admin).get(
        "/api/v1/workforce/attendance/day", params={"operational_date": DAY.isoformat()}
    )

    assert response.status_code == 200, response.text
    row = next(row for row in response.json()["items"] if row["case_id"] == case.id)
    assert row["first_in_at"] == expected
    assert row["corrected"] is (correction != "none")


@pytest.mark.parametrize(("offset", "expected"), [(15, []), (30, []), (31, [1])])
def test_corrected_arrivals_in_exceptions_use_the_register_allowance(api_db, offset, expected):
    fixture = build_attendance_day(api_db, operational_date=DAY, posts=[("Gate 1", 1)])
    case = next(c for c in fixture.cases if c.shift_code_snapshot == "morning")
    scope = resolve_workforce_scope(api_db, fixture.admin)
    arrival = datetime(2026, 8, 19, 1, offset)
    attendance_correction_service.correct(
        api_db,
        scope=scope,
        case_id=case.id,
        snapshot={
            "replacement_presence_state": "completed",
            "replacement_first_in_at": arrival,
            "replacement_latest_in_at": arrival,
            "replacement_final_out_at": case.scheduled_end_at,
            "replacement_late_minutes": offset,
            "replacement_early_exit_minutes": 0,
            "replacement_missing_checkout": False,
            "reason": "Checked against the signed register",
        },
        if_match=attendance_correction_service.case_etag(api_db, case.id),
        actor=fixture.admin,
    )
    api_db.commit()
    exceptions = workforce_read_service.list_exceptions(api_db, scope=scope, operational_date=DAY)
    assert [e["late_minutes"] for e in exceptions if e["case_id"] == case.id] == expected


def test_day_rows_expose_primary_duty_and_other_leave_labels(api_db) -> None:
    fixture = build_attendance_day(api_db, operational_date=DAY, posts=[("Gate 1", 2)])
    duty, hajj = fixture.employees
    api_db.add_all(
        [
            Leave(
                employee_id=duty.id,
                leave_type="Duty Leave - إجازة مهمة رسمية",
                status="Approved",
                start_date=DAY,
                end_date=DAY,
            ),
            Leave(
                employee_id=duty.id,
                leave_type="Hajj Leave - إجازة حج",
                status="Approved",
                start_date=DAY,
                end_date=DAY,
            ),
            Leave(
                employee_id=hajj.id,
                leave_type="Hajj Leave - إجازة حج",
                status="Approved",
                start_date=DAY,
                end_date=DAY,
            ),
        ]
    )
    api_db.flush()
    for case in fixture.cases:
        attendance_evaluation_service.evaluate_case(
            api_db, case.id, evaluated_at=local(DAY, time(23, 59))
        )
    api_db.commit()

    response = _client(api_db, fixture.admin).get(
        "/api/v1/workforce/attendance/day", params={"operational_date": DAY.isoformat()}
    )

    assert response.status_code == 200, response.text
    rows = response.json()["items"]
    assert rows
    for row in rows:
        expected = (
            ("duty", "Duty Leave") if row["employee_id"] == duty.id else ("other", "Hajj Leave")
        )
        assert (row["leave_kind"], row["leave_label"]) == expected
        assert row["on_leave"] is True
