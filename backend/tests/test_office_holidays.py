"""Official-hours closures, using the site's real rotation and attendance projections."""

from datetime import date, time

import pytest
from pydantic import ValidationError
from sqlalchemy import select

from app.config import Settings
from app.core import clock
from app.db.models import Leave
from app.db.workforce_models import AttendanceCase, WorkCrewSchedule
from app.services import (
    attendance_correction_service,
    office_holidays,
    workforce_dashboard_service,
    workforce_schedule_service,
)
from app.services import (
    workforce_read_service as reads,
)
from app.services.attendance_evaluation_service import evaluate_case
from app.services.workforce_access_service import organization_scope
from app.services.workforce_company_stats_service import company_attendance_stats
from tests.factories.attendance import add_punch, build_attendance_day, local, utc_naive
from tests.test_workforce_api_permissions import _client

OFFICE = "الدوام الرسمي"
MON = date(2026, 11, 30)
TUE = date(2026, 12, 1)
WED = date(2026, 12, 2)
THU = date(2026, 12, 3)
NOW = local(date(2026, 12, 4), time(12))


@pytest.fixture(autouse=True)
def fixed_calendar(monkeypatch):
    monkeypatch.setattr(clock, "utcnow", lambda: utc_naive(NOW))
    monkeypatch.setattr(clock, "organization_today", lambda: NOW.date())
    monkeypatch.setattr(office_holidays, "get_settings", lambda: Settings(_env_file=None))
    monkeypatch.delenv("GSSG_EXTRA_OFFICE_HOLIDAYS", raising=False)


def test_existing_office_absences_repaired_without_rewriting_evidence(api_db, monkeypatch):
    fixture = build_attendance_day(api_db, operational_date=THU, unit=OFFICE, posts=[("Desk", 1)])
    employee = fixture.employees[0]
    scope = organization_scope()
    cases = {case.operational_date: case for case in api_db.scalars(select(AttendanceCase))}
    with monkeypatch.context() as before_announcement:
        before_announcement.setattr(office_holidays, "_NATIONAL_DAY_2026", frozenset())
        for day in (MON, TUE, WED):
            assert evaluate_case(api_db, cases[day].id, evaluated_at=NOW).presence_state == "absent"
    api_db.commit()

    client = _client(api_db, fixture.admin)
    month = client.get(
        f"/api/v1/workforce/employees/{employee.id}/attendance",
        params={"from_date": MON.isoformat(), "to_date": THU.isoformat()},
    )
    assert month.status_code == 200, month.text
    days = month.json()["days"]
    assert [d["presence_state"] for d in days] == ["absent", "off", "off", "absent"]
    for day, row in zip((TUE, WED), days[1:3], strict=True):
        assert row["reason_code"] == "OFFICE_PUBLIC_HOLIDAY"
        assert row["absence_due_at"] is None and not row["absence_verifiable"]
        assert row["leave_kind"] is None
        register = client.get("/api/v1/workforce/attendance/day", params={"operational_date": day})
        assert register.status_code == 200 and register.json()["items"] == []
        assert reads.list_exceptions(api_db, scope=scope, operational_date=day) == []
        detail = reads.get_attendance_case(api_db, scope=scope, case_id=cases[day].id)
        assert detail["effective"]["presence_state"] == "off"
        assert [r["presence_state"] for r in detail["evaluations"]] == ["absent"]
        assert (
            reads.list_roster(api_db, scope=scope, operational_date=day)[0]["presence_state"]
            == "off"
        )
    assert api_db.scalar(select(Leave)) is None
    stats = company_attendance_stats(
        api_db, scope=scope, from_date=WED, to_date=THU, duty_unit=None, limit=None, now=NOW
    )
    for period in ("current", "previous"):
        totals = stats["summary"][period]
        assert totals["duties_due"] == totals["absence"]["days"] == 1
        assert totals["duties_excused"] == 0


def test_office_preview_assignment_and_dashboard_skip_both_closures(db_session):
    fixture = build_attendance_day(
        db_session, operational_date=THU, unit=OFFICE, posts=[("Desk", 1)]
    )
    employee_id = fixture.employees[0].id
    schedule = db_session.scalars(
        select(WorkCrewSchedule).where(WorkCrewSchedule.crew_id == fixture.crew_id)
    ).one()
    preview = reads.preview_crew_schedule(
        db_session,
        scope=organization_scope(),
        crew_id=fixture.crew_id,
        pattern_id=schedule.pattern_id,
        anchor_at=local(MON, time(7)),
        effective_from=local(MON, time(7)),
        effective_to=None,
        preview_ends_at=NOW,
        replaces_schedule_id=schedule.id,
        now=local(MON, time(1)),
    )
    assert [o["operational_date"] for o in preview["occurrences"]] == [MON, THU]
    for day in (MON, TUE, WED, THU):
        assignment = workforce_schedule_service.resolve_assignment(
            db_session, employee_id=employee_id, at=local(day, time(9))
        )
        assert assignment.presence == ("off" if day in (TUE, WED) else "scheduled")
    snapshot = workforce_dashboard_service.get_workforce_snapshot(
        db_session,
        scope=organization_scope(),
        self_employee_id=employee_id,
        include_aggregate=True,
        now=local(TUE, time(9)),
    ).value
    assert snapshot["self"]["presence_state"] == "off"
    assert snapshot["current_shift"]["scheduled"] == 0
    assert snapshot["next_shift"]["starts_at"] == utc_naive(local(THU, time(7)))


@pytest.mark.parametrize("day", [TUE, WED])
def test_guard_rotation_still_requires_attendance(db_session, day):
    fixture = build_attendance_day(db_session, operational_date=day, posts=[("Gate", 1)])
    rows = reads.list_attendance_day(db_session, scope=organization_scope(), operational_date=day)
    assert rows and len(rows) == len(fixture.cases)
    assert rows[0]["presence_state"] == "absent"
    assert all(row["reason_code"] != "OFFICE_PUBLIC_HOLIDAY" for row in rows)


def test_holiday_keeps_late_imports_approved_leave_and_manual_absence(db_session):
    fixture = build_attendance_day(
        db_session, operational_date=TUE, unit=OFFICE, posts=[("Desk", 3)]
    )
    worked, excused, corrected = fixture.cases
    scope = organization_scope()
    assert evaluate_case(db_session, worked.id, evaluated_at=NOW).presence_state == "off"
    for at in (time(7), time(15)):
        add_punch(
            db_session,
            provider_person=fixture.provider_people[worked.employee_id],
            occurred_at=local(TUE, at),
        )
    db_session.add(
        Leave(
            employee_id=excused.employee_id,
            leave_type="Sick Leave",
            status="Approved",
            start_date=TUE,
            end_date=TUE,
        )
    )
    db_session.flush()
    assert (
        reads.list_attendance_day(db_session, scope=scope, operational_date=TUE)[0]["punch_count"]
        == 2
    )
    assert evaluate_case(db_session, worked.id, evaluated_at=NOW).presence_state == "completed"
    assert evaluate_case(db_session, excused.id, evaluated_at=NOW).presence_state == "excused_leave"
    attendance_correction_service.correct(
        db_session,
        scope=scope,
        case_id=corrected.id,
        actor=fixture.admin,
        if_match=attendance_correction_service.case_etag(db_session, corrected.id),
        snapshot={
            "replacement_presence_state": "absent",
            "replacement_first_in_at": None,
            "replacement_latest_in_at": None,
            "replacement_final_out_at": None,
            "replacement_late_minutes": None,
            "replacement_early_exit_minutes": None,
            "replacement_missing_checkout": False,
            "reason": "Confirmed individual assignment",
        },
    )
    rows = {
        row["case_id"]: row
        for row in reads.list_attendance_day(db_session, scope=scope, operational_date=TUE)
    }
    assert rows[worked.id]["presence_state"] == "completed" and rows[worked.id]["punch_count"] == 2
    assert rows[excused.id]["leave_kind"] == "sick"
    assert rows[corrected.id]["corrected"] and rows[corrected.id]["presence_state"] == "absent"
    assert rows[corrected.id]["reason_code"] != "OFFICE_PUBLIC_HOLIDAY"
    assert [
        row["case_id"]
        for row in reads.list_exceptions(db_session, scope=scope, operational_date=TUE)
    ] == [corrected.id]


def test_confirmed_extra_dates_are_exact_and_reversible(db_session, monkeypatch):
    # Synthetic closure, not a prediction of any religious holiday.
    day = date(2027, 1, 11)
    monkeypatch.setenv("GSSG_EXTRA_OFFICE_HOLIDAYS", '["2027-01-11","2027-01-12"]')
    fixture = build_attendance_day(
        db_session, operational_date=day, unit=OFFICE, posts=[("Desk", 1)]
    )
    case = fixture.cases[0]
    assert evaluate_case(db_session, case.id, evaluated_at=NOW).presence_state == "off"
    assert office_holidays.is_office_holiday(date(2027, 1, 12), "office_day", "office")
    assert not office_holidays.is_office_holiday(date(2028, 1, 11), "office_day", "office")
    assert not office_holidays.is_office_holiday(date(2027, 12, 1), "office_day", "office")
    assert office_holidays.is_office_holiday(TUE, "office_day", "office")
    monkeypatch.setenv("GSSG_EXTRA_OFFICE_HOLIDAYS", "[]")
    monkeypatch.setattr(clock, "utcnow", lambda: utc_naive(local(day, time(20))))
    row = reads.list_attendance_day(db_session, scope=organization_scope(), operational_date=day)[0]
    assert row["presence_state"] == "absent" and row["absence_verifiable"]


@pytest.mark.parametrize("raw", ['["2027-02-29"]', '["01/02/2027"]', "[20270101]"])
def test_invalid_holiday_dates_are_rejected(monkeypatch, raw):
    monkeypatch.setenv("GSSG_EXTRA_OFFICE_HOLIDAYS", raw)
    with pytest.raises(ValidationError):
        Settings(_env_file=None)
