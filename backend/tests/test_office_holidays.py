"""Official-hours closures, using the site's real rotation and attendance projections."""

import json
from datetime import date, time

import pytest
from pydantic import ValidationError
from pydantic_settings import SettingsError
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
NATIONAL_DAY = {"en": "National Day", "ar": "اليوم الوطني"}


@pytest.fixture(autouse=True)
def fixed_calendar(monkeypatch):
    monkeypatch.setattr(clock, "utcnow", lambda: utc_naive(NOW))
    monkeypatch.setattr(clock, "organization_today", lambda: NOW.date())
    monkeypatch.setattr(office_holidays, "get_settings", lambda: Settings(_env_file=None))
    monkeypatch.delenv("GSSG_EXTRA_OFFICE_HOLIDAYS", raising=False)


def test_existing_office_absences_repaired_without_rewriting_evidence(api_db, monkeypatch):
    with monkeypatch.context() as before_announcement:
        before_announcement.setattr(office_holidays, "_CONFIRMED_HOLIDAYS", {})
        fixture = build_attendance_day(
            api_db, operational_date=THU, unit=OFFICE, posts=[("Desk", 1)]
        )
        cases = {case.operational_date: case for case in api_db.scalars(select(AttendanceCase))}
        for day in (MON, TUE, WED, THU):
            assert evaluate_case(api_db, cases[day].id, evaluated_at=NOW).presence_state == "absent"
    employee = fixture.employees[0]
    scope = organization_scope()
    api_db.commit()

    client = _client(api_db, fixture.admin)
    month = client.get(
        f"/api/v1/workforce/employees/{employee.id}/attendance",
        params={"from_date": MON.isoformat(), "to_date": THU.isoformat()},
    )
    assert month.status_code == 200, month.text
    assert month.json()["office_holidays"] == {
        "2026-12-02": NATIONAL_DAY,
        "2026-12-03": NATIONAL_DAY,
    }
    days = month.json()["days"]
    assert [d["presence_state"] for d in days] == ["absent", "absent", "off", "off"]
    assert [d["holiday_name"] for d in days] == [None, None, NATIONAL_DAY, NATIONAL_DAY]
    for day, row in zip((WED, THU), days[2:], strict=True):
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
    for period, due in (("current", 0), ("previous", 2)):
        totals = stats["summary"][period]
        assert totals["duties_due"] == totals["absence"]["days"] == due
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
    assert [o["operational_date"] for o in preview["occurrences"]] == [MON, TUE]
    for day in (MON, TUE, WED, THU):
        assignment = workforce_schedule_service.resolve_assignment(
            db_session, employee_id=employee_id, at=local(day, time(9))
        )
        assert assignment.presence == ("off" if day in (WED, THU) else "scheduled")
    workforce_schedule_service.generate_occurrences(
        db_session,
        scope=organization_scope(),
        crew_id=fixture.crew_id,
        starts_at=NOW,
        ends_at=local(date(2026, 12, 8), time(0)),
    )
    db_session.flush()
    snapshot = workforce_dashboard_service.get_workforce_snapshot(
        db_session,
        scope=organization_scope(),
        self_employee_id=employee_id,
        include_aggregate=True,
        now=local(WED, time(9)),
    ).value
    assert snapshot["self"]["presence_state"] == "off"
    assert snapshot["self"]["holiday_name"].model_dump() == NATIONAL_DAY
    assert snapshot["current_shift"]["scheduled"] == 0
    assert snapshot["next_shift"]["starts_at"] == utc_naive(local(date(2026, 12, 7), time(7)))


@pytest.mark.parametrize("day", [WED, THU])
def test_guard_rotation_still_requires_attendance(db_session, day):
    fixture = build_attendance_day(
        db_session, operational_date=day, unit="السرية الثالثة", posts=[("Gate", 1)]
    )
    rows = reads.list_attendance_day(db_session, scope=organization_scope(), operational_date=day)
    assert rows and len(rows) == len(fixture.cases)
    assert rows[0]["presence_state"] == "absent"
    assert all(row["reason_code"] != "OFFICE_PUBLIC_HOLIDAY" for row in rows)
    assert all(row["holiday_name"] is None for row in rows)


@pytest.mark.parametrize("times", [[time(8, 40)], [time(8, 40), time(13, 30)]])
def test_previously_scored_holiday_work_keeps_hours_without_penalties(
    db_session, monkeypatch, times
):
    with monkeypatch.context() as before_announcement:
        before_announcement.setattr(office_holidays, "_CONFIRMED_HOLIDAYS", {})
        fixture = build_attendance_day(
            db_session,
            operational_date=THU,
            unit=OFFICE,
            posts=[("Desk", 1)],
            punches={None: times},
        )
        [case] = fixture.cases
        previous = evaluate_case(db_session, case.id, evaluated_at=NOW)
        assert previous.late_minutes and (previous.missing_checkout or previous.early_exit_minutes)
    scope = organization_scope()
    [row] = reads.list_attendance_day(db_session, scope=scope, operational_date=THU)
    [day] = reads.employee_attendance_range(
        db_session, scope=scope, employee_id=case.employee_id, from_date=THU, to_date=THU
    )["days"]
    for entry in (row, day):
        assert entry["presence_state"] == "completed"
        assert entry["holiday_name"].model_dump() == NATIONAL_DAY
        assert entry["first_in_at"] == utc_naive(local(THU, times[0]))
        assert entry["final_out_at"] == (
            utc_naive(local(THU, times[1])) if len(times) == 2 else None
        )
        assert entry["late_minutes"] is None and not entry["early_exit_minutes"]
        assert entry["judgment_due_at"] is None
    assert not reads.list_exceptions(db_session, scope=scope, operational_date=THU)
    detail = reads.get_attendance_case(db_session, scope=scope, case_id=case.id)
    assert not detail["effective"]["missing_checkout"]
    assert detail["evaluations"][0]["late_minutes"] == previous.late_minutes
    totals = company_attendance_stats(
        db_session, scope=scope, from_date=THU, to_date=THU, duty_unit=None, limit=None, now=NOW
    )["summary"]["current"]
    assert totals["duties_due"] == 1 and totals["late"]["count"] == 0
    assert totals["single_punch"] == 0


def test_holiday_keeps_late_imports_approved_leave_and_manual_absence(api_db):
    fixture = build_attendance_day(api_db, operational_date=WED, unit=OFFICE, posts=[("Desk", 3)])
    worked, excused, corrected = fixture.cases
    scope = organization_scope()
    assert evaluate_case(api_db, worked.id, evaluated_at=NOW).presence_state == "off"
    for at in (time(7), time(15)):
        add_punch(
            api_db,
            provider_person=fixture.provider_people[worked.employee_id],
            occurred_at=local(WED, at),
        )
    api_db.add(
        Leave(
            employee_id=excused.employee_id,
            leave_type="Sick Leave",
            status="Approved",
            start_date=WED,
            end_date=WED,
        )
    )
    api_db.flush()
    pending = reads.list_attendance_day(api_db, scope=scope, operational_date=WED)[0]
    assert pending["punch_count"] == 2 and pending["holiday_name"].model_dump() == NATIONAL_DAY
    assert evaluate_case(api_db, worked.id, evaluated_at=NOW).presence_state == "completed"
    assert evaluate_case(api_db, excused.id, evaluated_at=NOW).presence_state == "excused_leave"
    attendance_correction_service.correct(
        api_db,
        scope=scope,
        case_id=corrected.id,
        actor=fixture.admin,
        if_match=attendance_correction_service.case_etag(api_db, corrected.id),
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
    api_db.commit()
    client = _client(api_db, fixture.admin)
    register = client.get("/api/v1/workforce/attendance/day", params={"operational_date": WED})
    assert register.status_code == 200, register.text
    rows = {row["case_id"]: row for row in register.json()["items"]}
    for case in (worked, excused, corrected):
        row = rows[case.id]
        assert row["holiday_name"] == NATIONAL_DAY
        month = client.get(
            f"/api/v1/workforce/employees/{case.employee_id}/attendance",
            params={"from_date": WED, "to_date": WED},
        )
        assert month.status_code == 200, month.text
        day = month.json()["days"][0]
        for key in ("holiday_name", "presence_state", "corrected", "first_in_at", "final_out_at"):
            assert day[key] == row[key]
        detail = client.get(f"/api/v1/workforce/attendance/cases/{case.id}")
        assert detail.status_code == 200, detail.text
        assert detail.json()["holiday_name"] == NATIONAL_DAY
    assert rows[worked.id]["first_in_at"] and rows[worked.id]["final_out_at"]
    assert rows[worked.id]["presence_state"] == "completed" and rows[worked.id]["punch_count"] == 2
    assert rows[excused.id]["leave_kind"] == "sick"
    assert rows[corrected.id]["corrected"] and rows[corrected.id]["presence_state"] == "absent"
    assert rows[corrected.id]["reason_code"] != "OFFICE_PUBLIC_HOLIDAY"
    assert [
        row["case_id"] for row in reads.list_exceptions(api_db, scope=scope, operational_date=WED)
    ] == [corrected.id]


@pytest.mark.parametrize(("month", "start", "end"), [(3, 19, 22), (5, 26, 29), (12, 2, 3)])
def test_announced_holidays_only_cover_the_confirmed_office_dates(db_session, month, start, end):
    for day in range(start - 1, end + 2):
        observed = date(2026, month, day)
        assert office_holidays.is_office_holiday(db_session, observed, "office_day", "office") == (
            start <= day <= end
        )
        assert not office_holidays.is_office_holiday(db_session, observed, "morning", "crew_1")
        assert office_holidays.is_office_holiday(
            db_session, observed.replace(year=2027), "office_day", "office"
        ) == (month == 12 and start <= day <= end)


@pytest.mark.parametrize(
    ("month", "days", "en", "ar"),
    [
        (1, [1], "New Year's Day", "رأس السنة الميلادية"),
        (6, [15], "Hijri New Year", "رأس السنة الهجرية"),
        (8, [28], "Prophet Muhammad's Birthday", "المولد النبوي الشريف"),
        (3, range(19, 23), "Eid Al Fitr", "عيد الفطر"),
        (5, [26], "Arafat Day", "يوم عرفة"),
        (5, range(27, 30), "Eid Al Adha", "عيد الأضحى"),
        (12, [2, 3], "National Day", "اليوم الوطني"),
    ],
)
def test_named_office_calendar(db_session, month, days, en, ar):
    for day in days:
        observed = date(2026, month, day)
        name = office_holidays.office_holiday_name(db_session, observed, "office_day", "office")
        assert name is not None and (name.en, name.ar) == (en, ar)
        assert (
            office_holidays.office_holiday_name(db_session, observed, "office_day", "crew_1")
            is None
        )
        assert (
            office_holidays.office_holiday_name(db_session, observed, "morning", "office") is None
        )


def test_observed_dates_include_weekends_without_moving_them_or_creating_a_federal_day(db_session):
    holidays = office_holidays.confirmed_office_holidays(
        db_session, date(2026, 6, 1), date(2027, 1, 10)
    )
    assert sorted(holidays) == [date(2026, 6, 15), date(2026, 8, 28), WED, THU, date(2027, 1, 1)]


def test_confirmed_extra_dates_are_exact_and_reversible(db_session, monkeypatch):
    # Synthetic closure, not a prediction of any religious holiday.
    day = date(2027, 1, 11)
    names = {"en": "Site closure", "ar": "إغلاق الموقع"}
    monkeypatch.setenv(
        "GSSG_EXTRA_OFFICE_HOLIDAYS",
        json.dumps({"2027-01-11": names, "2027-01-12": names}, ensure_ascii=False),
    )
    fixture = build_attendance_day(
        db_session, operational_date=day, unit=OFFICE, posts=[("Desk", 1)]
    )
    case = fixture.cases[0]
    assert evaluate_case(db_session, case.id, evaluated_at=NOW).presence_state == "off"
    month = reads.employee_attendance_range(
        db_session,
        scope=organization_scope(),
        employee_id=case.employee_id,
        from_date=day,
        to_date=day,
    )
    assert month["days"][0]["holiday_name"].model_dump() == names
    assert office_holidays.is_office_holiday(db_session, date(2027, 1, 12), "office_day", "office")
    assert not office_holidays.is_office_holiday(
        db_session, date(2028, 1, 11), "office_day", "office"
    )
    assert not office_holidays.is_office_holiday(
        db_session, date(2027, 12, 1), "office_day", "office"
    )
    assert office_holidays.is_office_holiday(db_session, WED, "office_day", "office")
    assert not office_holidays.is_office_holiday(db_session, TUE, "office_day", "office")
    monkeypatch.setenv("GSSG_EXTRA_OFFICE_HOLIDAYS", "{}")
    monkeypatch.setattr(clock, "utcnow", lambda: utc_naive(local(day, time(20))))
    row = reads.list_attendance_day(db_session, scope=organization_scope(), operational_date=day)[0]
    assert row["presence_state"] == "absent" and row["absence_verifiable"]
    assert row["holiday_name"] is None


@pytest.mark.parametrize(
    "value",
    [
        ["2027-01-11"],
        {"2027-02-29": NATIONAL_DAY},
        {"20270111": NATIONAL_DAY},
        {"2027-01-11T00:00:00": NATIONAL_DAY},
        {"01/02/2027": NATIONAL_DAY},
        {"2027-01-11": "Closure"},
        {"2027-01-11": None},
        {"2027-01-11": {"en": "Closure"}},
        {"2027-01-11": {"ar": "إغلاق"}},
        {"2027-01-11": {**NATIONAL_DAY, "ar": "   "}},
        {"2027-01-11": {**NATIONAL_DAY, "en": ""}},
        {"2027-01-11": {**NATIONAL_DAY, "ar": 1}},
        {"2027-01-11": {**NATIONAL_DAY, "other": "unknown"}},
    ],
)
def test_invalid_holiday_entries_are_rejected(monkeypatch, value):
    monkeypatch.setenv("GSSG_EXTRA_OFFICE_HOLIDAYS", json.dumps(value, ensure_ascii=False))
    with pytest.raises(ValidationError):
        Settings(_env_file=None)


def test_malformed_holiday_json_is_rejected(monkeypatch):
    monkeypatch.setenv("GSSG_EXTRA_OFFICE_HOLIDAYS", '{"2027-01-11":')
    with pytest.raises(SettingsError):
        Settings(_env_file=None)
