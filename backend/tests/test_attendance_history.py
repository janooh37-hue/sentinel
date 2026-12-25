"""GET /workforce/employees/{id}/attendance/history — the provider's own record.

Contract under test:
  * punches are grouped by the SITE's calendar day, not by UTC, so a punch after
    local midnight belongs to the day it happened here;
  * the vendor's ``emp_code`` filter is not identity: a second enrollment sharing
    the code must not leak into another person's history;
  * an employee the device never enrolled is answered without asking the provider;
  * a bounded read reports ``truncated`` instead of paging forever;
  * nothing is written to this database;
  * self-view opens only the caller's own record, and an inverted or over-wide
    range is a 422.
"""

from __future__ import annotations

from datetime import UTC, date, datetime, timedelta
from zoneinfo import ZoneInfo

from sqlalchemy import func, select

from app.api.errors import AppError
from app.api.v1.workforce import get_attendance_provider
from app.db.models import Employee
from app.db.workforce_models import AttendancePunch, AttendancePunchAssignment, DutyAssignmentEvent
from app.services import attendance_history_service, perm_service
from app.services.workforce_access_service import organization_scope
from app.services.workforce_scope_service import WorkforceScope, WorkforceScopeEntry
from tests.conftest import make_user
from tests.factories.attendance import add_punch, build_attendance_day
from tests.fakes.attendance_provider import DeterministicAttendanceProvider, person, punch

# `api_db` is a file-backed session shared with TestClient's worker thread.
from tests.test_workforce_api_permissions import _client, _scope

DUBAI = ZoneInfo("Asia/Dubai")
DAY = date(2026, 8, 19)


def _utc(year: int, month: int, day: int, hour: int, minute: int = 0) -> datetime:
    return datetime(year, month, day, hour, minute, tzinfo=UTC)


def _history(db, employee_id: str, provider, *, from_date=DAY, to_date=DAY) -> dict:
    return attendance_history_service.employee_punch_history(
        db,
        scope=organization_scope(),
        employee_id=employee_id,
        from_date=from_date,
        to_date=to_date,
        provider=provider,
        zone=DUBAI,
    )


def test_history_rejects_a_foreign_employee_before_calling_the_provider(db_session) -> None:
    fixture = build_attendance_day(db_session, operational_date=DAY, posts=[("Gate 1", 1)])
    employee = fixture.employees[0]
    employee.department = "Finance"
    db_session.commit()
    provider = DeterministicAttendanceProvider()
    scope = WorkforceScope(
        entries=(WorkforceScopeEntry(scope_kind="department", department="Operations"),)
    )

    try:
        attendance_history_service.employee_punch_history(
            db_session,
            scope=scope,
            employee_id=employee.id,
            from_date=date(2026, 8, 31),
            to_date=date(2026, 8, 1),
            provider=provider,
            zone=DUBAI,
        )
    except AppError as exc:
        assert exc.code == "FORBIDDEN"
        assert exc.http_status == 403
    else:
        raise AssertionError("foreign employee history was allowed")
    assert provider.person_punch_calls == []


def test_history_groups_punches_by_the_site_day_and_writes_nothing(db_session) -> None:
    fixture = build_attendance_day(db_session, operational_date=DAY, posts=[("Gate 1", 1)])
    employee = fixture.employees[0]
    mapping = fixture.provider_people[employee.id]
    emp = mapping.external_person_id

    # 20:30 UTC on the 18th is 00:30 local on the 19th: the site day is what counts.
    provider = DeterministicAttendanceProvider(
        people=[person(emp, employee_code=mapping.external_employee_code)],
        punches=[
            punch("e1", external_person_id=emp, occurred_at=_utc(2026, 8, 18, 20, 30)),
            punch("e2", external_person_id=emp, occurred_at=_utc(2026, 8, 19, 3, 5)),
            punch(
                "e3",
                external_person_id=emp,
                occurred_at=_utc(2026, 8, 19, 11, 40),
                device_name="Main Gate",
            ),
            punch("e4", external_person_id=emp, occurred_at=_utc(2026, 8, 20, 4, 0)),
        ],
    )
    before = db_session.scalar(select(func.count(AttendancePunch.id)))

    payload = _history(
        db_session,
        employee.id,
        provider,
        from_date=date(2026, 8, 18),
        to_date=date(2026, 8, 20),
    )

    assert payload["linked"] is True
    assert payload["external_employee_code"] == mapping.external_employee_code
    assert payload["truncated"] is False
    # Newest first, and the 20:30Z punch lands on the 19th, never the 18th.
    assert [row["operational_date"] for row in payload["days"]] == [
        date(2026, 8, 20),
        date(2026, 8, 19),
    ]
    nineteenth = payload["days"][1]
    assert nineteenth["punch_count"] == 3
    assert nineteenth["first_seen_at"] == (_utc(2026, 8, 18, 20, 30))
    assert nineteenth["last_seen_at"] == (_utc(2026, 8, 19, 11, 40))
    assert nineteenth["devices"] == ["Main Gate"]
    assert db_session.scalar(select(func.count(AttendancePunch.id))) == before


def test_a_second_enrollment_sharing_the_code_is_not_this_person(db_session) -> None:
    """The vendor filters by employee code; only the mapped ``emp`` is identity."""
    fixture = build_attendance_day(db_session, operational_date=DAY, posts=[("Gate 1", 1)])
    employee = fixture.employees[0]
    mapping = fixture.provider_people[employee.id]
    code = mapping.external_employee_code

    provider = DeterministicAttendanceProvider(
        people=[
            person(mapping.external_person_id, employee_code=code),
            person("duplicate-enrollment", employee_code=code),
        ],
        punches=[
            punch(
                "mine",
                external_person_id=mapping.external_person_id,
                occurred_at=_utc(2026, 8, 19, 4, 0),
            ),
            punch(
                "theirs",
                external_person_id="duplicate-enrollment",
                occurred_at=_utc(2026, 8, 19, 5, 0),
            ),
        ],
    )

    payload = _history(db_session, employee.id, provider)

    assert [row["punch_count"] for row in payload["days"]] == [1]
    assert payload["days"][0]["first_seen_at"] == (_utc(2026, 8, 19, 4, 0))


def test_an_unenrolled_employee_is_answered_without_asking_the_provider(db_session) -> None:
    """On the roster, never enrolled on a device: there is nothing to ask for."""
    build_attendance_day(db_session, operational_date=DAY, posts=[("Gate 1", 1)])
    roster_only = Employee(
        id="G-NO-DEVICE",
        name_en="Unenrolled Officer",
        name_ar="ضابط غير مسجل",
        status="Active",
        duty_unit="Gate 1",
    )
    db_session.add(roster_only)
    db_session.commit()
    provider = DeterministicAttendanceProvider()

    payload = _history(db_session, roster_only.id, provider)

    assert payload["linked"] is False
    assert payload["external_employee_code"] is None
    assert payload["days"] == []
    assert provider.person_punch_calls == []


def test_a_read_that_hits_the_page_cap_reports_itself_truncated(db_session) -> None:
    fixture = build_attendance_day(db_session, operational_date=DAY, posts=[("Gate 1", 1)])
    employee = fixture.employees[0]
    mapping = fixture.provider_people[employee.id]
    emp = mapping.external_person_id
    start = _utc(2026, 8, 19, 1, 0)

    provider = DeterministicAttendanceProvider(
        people=[person(emp, employee_code=mapping.external_employee_code)],
        punches=[
            punch(f"e{index}", external_person_id=emp, occurred_at=start + timedelta(minutes=index))
            for index in range(attendance_history_service.MAX_SUMMARY_PAGES + 5)
        ],
        page_size=1,
    )

    payload = _history(db_session, employee.id, provider)

    assert payload["truncated"] is True
    assert len(provider.person_punch_calls) == attendance_history_service.MAX_SUMMARY_PAGES
    assert payload["days"][0]["punch_count"] == attendance_history_service.MAX_SUMMARY_PAGES

    detail = attendance_history_service.employee_punch_history(
        db_session,
        scope=organization_scope(),
        employee_id=employee.id,
        from_date=DAY,
        to_date=DAY,
        provider=provider,
        zone=DUBAI,
        detail=True,
    )
    assert not detail["truncated"]
    assert [scan["occurred_at"] for scan in detail["days"][0]["punches"]] == [
        event.occurred_at for event in provider.punches
    ]


def _api(db, user, provider: object | None = None):
    """A client whose provider is a double, so no test ever reaches the vendor."""
    client = _client(db, user)
    client.app.dependency_overrides[get_attendance_provider] = lambda: (
        provider if provider is not None else DeterministicAttendanceProvider()
    )
    return client


def test_self_view_reads_only_the_callers_own_record(api_db) -> None:
    fixture = build_attendance_day(api_db, operational_date=DAY, posts=[("Gate 1", 2)])
    mine, other = fixture.employees[0], fixture.employees[1]
    mapping = fixture.provider_people[mine.id]
    viewer = make_user(api_db, role="operator", email="own-history@test.ae")
    viewer.employee_id = mine.id
    perm_service.set_user_override(api_db, viewer.id, "workforce.self.view", "grant")
    api_db.commit()

    provider = DeterministicAttendanceProvider(
        people=[person(mapping.external_person_id, employee_code=mapping.external_employee_code)],
        punches=[
            punch(
                "e1",
                external_person_id=mapping.external_person_id,
                occurred_at=_utc(2026, 8, 19, 4, 0),
            )
        ],
    )
    client = _api(api_db, viewer, provider)
    params = {"from_date": "2026-08-01", "to_date": "2026-08-31"}

    own = client.get(f"/api/v1/workforce/employees/{mine.id}/attendance/history", params=params)
    assert own.status_code == 200, own.text
    body = own.json()
    assert body["linked"] is True
    assert [day["operational_date"] for day in body["days"]] == ["2026-08-19"]
    assert body["days"][0]["punch_count"] == 1

    foreign = client.get(
        f"/api/v1/workforce/employees/{other.id}/attendance/history", params=params
    )
    assert foreign.status_code == 403, foreign.text


def test_an_inverted_or_over_wide_range_is_refused(api_db) -> None:
    fixture = build_attendance_day(api_db, operational_date=DAY, posts=[("Gate 1", 1)])
    client = _api(api_db, fixture.admin)
    target = fixture.employees[0].id

    inverted = client.get(
        f"/api/v1/workforce/employees/{target}/attendance/history",
        params={"from_date": "2026-08-31", "to_date": "2026-08-01"},
    )
    assert inverted.status_code == 422, inverted.text
    assert inverted.json()["error"]["code"] == "WORKFORCE_HISTORY_RANGE_INVALID"

    too_wide = client.get(
        f"/api/v1/workforce/employees/{target}/attendance/history",
        params={"from_date": "2024-01-01", "to_date": "2026-08-01"},
    )
    assert too_wide.status_code == 422, too_wide.text
    assert too_wide.json()["error"]["code"] == "WORKFORCE_HISTORY_RANGE_INVALID"


def test_detail_accepts_a_full_month_but_longer_ranges_are_summary_only(api_db) -> None:
    fixture = build_attendance_day(api_db, operational_date=DAY, posts=[("Gate 1", 1)])
    provider = DeterministicAttendanceProvider()
    client = _api(api_db, fixture.admin, provider)
    url = f"/api/v1/workforce/employees/{fixture.employees[0].id}/attendance/history"
    dates = {"from_date": "2026-08-01", "to_date": "2026-09-01"}

    rejected = client.get(url, params={**dates, "detail": True})
    assert rejected.status_code == 422
    assert rejected.json()["error"]["code"] == "WORKFORCE_HISTORY_RANGE_INVALID"
    assert not provider.person_punch_calls

    assert client.get(url, params=dates).status_code == 200
    month = client.get(url, params={**dates, "to_date": "2026-08-31", "detail": True})
    assert month.status_code == 200


def test_history_authorization_precedes_range_validation_and_provider_calls(api_db) -> None:
    fixture = build_attendance_day(api_db, operational_date=DAY, posts=[("Gate 1", 1)])
    target = fixture.employees[0]
    target.department = "Finance"
    manager = make_user(api_db, role="operator", email="history-scope@test.ae")
    for capability in ("workforce.people.view", "workforce.attendance.review"):
        perm_service.set_user_override(api_db, manager.id, capability, "grant")
    _scope(api_db, manager, kind="department", department="Operations")
    api_db.commit()
    provider = DeterministicAttendanceProvider()
    client = _api(api_db, manager, provider)
    invalid = {"from_date": "2026-08-31", "to_date": "2026-08-01"}

    foreign = client.get(
        f"/api/v1/workforce/employees/{target.id}/attendance/history", params=invalid
    )
    assert foreign.status_code == 403, foreign.text
    assert foreign.json()["error"]["code"] == "FORBIDDEN"

    missing = _api(api_db, fixture.admin, provider).get(
        "/api/v1/workforce/employees/G-MISSING/attendance/history", params=invalid
    )
    assert missing.status_code == 404, missing.text
    assert missing.json()["error"]["code"] == "WORKFORCE_EMPLOYEE_NOT_FOUND"
    assert provider.person_punch_calls == []


def test_detail_merges_transactions_not_timestamps_and_respects_calendar_bounds(api_db) -> None:
    fixture = build_attendance_day(api_db, operational_date=DAY, posts=[("Desk", 1)])
    employee = fixture.employees[0]
    mapping = fixture.provider_people[employee.id]
    when = _utc(2026, 8, 19, 4, 1)
    shared = add_punch(api_db, provider_person=mapping, occurred_at=when, device_name="Desk")
    shared.direction = "in"
    add_punch(api_db, provider_person=mapping, occurred_at=_utc(2026, 8, 18, 20))
    add_punch(api_db, provider_person=mapping, occurred_at=_utc(2026, 8, 19, 20))
    api_db.commit()

    def scan(key, at, direction=None):
        return punch(
            key,
            external_person_id=mapping.external_person_id,
            occurred_at=at,
            device_name="Desk",
            direction=direction,
        )

    provider = DeterministicAttendanceProvider(
        people=[person(mapping.external_person_id, employee_code=mapping.external_employee_code)],
        punches=[
            scan(shared.external_event_id, when, "in"),
            scan("distinct", when),
            scan("distinct", when),
            scan("intermediate", when + timedelta(seconds=10)),
            scan("exit", when + timedelta(hours=4), "out"),
        ],
        page_size=2,
    )
    client = _api(api_db, fixture.admin, provider)
    url = f"/api/v1/workforce/employees/{employee.id}/attendance/history"
    params = {"from_date": DAY.isoformat(), "to_date": DAY.isoformat()}
    response = client.get(url, params={**params, "detail": True})
    assert response.status_code == 200, response.text
    (day,) = response.json()["days"]
    assert day["punch_count"] == 5
    assert [p["direction"] for p in day["punches"]] == [
        "unknown",
        "in",
        "unknown",
        "unknown",
        "out",
    ]
    assert [p["occurred_at"] for p in day["punches"]] == [
        "2026-08-18T20:00:00Z",
        "2026-08-19T04:01:00Z",
        "2026-08-19T04:01:00Z",
        "2026-08-19T04:01:10Z",
        "2026-08-19T08:01:00Z",
    ]
    summary = client.get(url, params=params).json()["days"][0]
    assert summary["punch_count"] == 5
    assert summary.get("punches") is None


def test_offline_verified_scans_need_neither_roster_nor_provider_code(api_db) -> None:
    fixture = build_attendance_day(api_db, operational_date=DAY, posts=[("Desk", 2)])
    mine, other = fixture.employees
    mapping = fixture.provider_people[mine.id]
    for employee in (mine, other):
        row = add_punch(
            api_db,
            provider_person=fixture.provider_people[employee.id],
            occurred_at=_utc(2025, 1, 1, 19),
            device_name=employee.id,
        )
        row.direction = "out"
    api_db.commit()
    client = _api(api_db, fixture.admin)
    url = f"/api/v1/workforce/employees/{mine.id}/attendance/history"
    params = {"from_date": "2025-01-01", "to_date": "2025-01-01", "detail": True}

    class Offline:
        code = "biotime"

        def list_person_punches(self, **kwargs):
            raise RuntimeError("private response")

    for dependency in (Offline, lambda: None):
        client.app.dependency_overrides[get_attendance_provider] = dependency
        response = client.get(url, params=params)
        assert response.status_code == 200, response.text
        assert response.json()["provider_unavailable"]
        assert "private response" not in response.text
        assert response.json()["days"][0]["punches"] == [
            {"occurred_at": "2025-01-01T19:00:00Z", "direction": "out", "device_name": mine.id}
        ]
        mapping.external_employee_code = None
        api_db.commit()

    mapping.active = False
    api_db.commit()
    assert client.get(url, params=params).json()["days"] == []


def test_current_department_cannot_recover_previous_duty_through_device_replay(api_db) -> None:
    fixture = build_attendance_day(api_db, operational_date=DAY, posts=[("Desk", 1)])
    (employee,) = fixture.employees
    mapping = fixture.provider_people[employee.id]
    old = employee.department
    employee.department = "New"
    manager = make_user(api_db, role="operator", email="new-department@test.ae")
    for capability in ("workforce.people.view", "workforce.attendance.review"):
        perm_service.set_user_override(api_db, manager.id, capability, "grant")
    _scope(api_db, manager, kind="department", department="New")
    api_db.add(
        DutyAssignmentEvent(
            employee_id=employee.id,
            event_type="transfer",
            from_department=old,
            to_department="New",
            effective_at=datetime(2026, 8, 21),
            actor_user_id=fixture.admin.id,
        )
    )
    morning = next(c for c in fixture.cases if c.shift_code_snapshot == "morning")
    assigned = add_punch(api_db, provider_person=mapping, occurred_at=_utc(2026, 8, 19, 2))
    api_db.add(
        AttendancePunchAssignment(
            punch_id=assigned.id, attendance_case_id=morning.id, algorithm_version="history"
        )
    )
    add_punch(api_db, provider_person=mapping, occurred_at=_utc(2026, 8, 19, 3))
    add_punch(api_db, provider_person=mapping, occurred_at=_utc(2026, 8, 21, 0))
    api_db.commit()
    provider = DeterministicAttendanceProvider(
        people=[person(mapping.external_person_id, employee_code=mapping.external_employee_code)],
        punches=[
            punch(key, external_person_id=mapping.external_person_id, occurred_at=at)
            for key, at in [
                (assigned.external_event_id, _utc(2026, 8, 19, 2)),
                ("old", _utc(2026, 8, 19, 4)),
                ("before", _utc(2026, 8, 20, 23, 59)),
                ("after", _utc(2026, 8, 21, 1)),
            ]
        ],
    )
    client = _api(api_db, manager, provider)
    url = f"/api/v1/workforce/employees/{employee.id}/attendance/history"
    for detail in (True, False):
        response = client.get(
            url, params={"from_date": "2026-08-19", "to_date": "2026-08-21", "detail": detail}
        )
        assert response.status_code == 200, response.text
        (day,) = response.json()["days"]
        assert day["first_seen_at"] == "2026-08-21T00:00:00Z"
        assert day["punch_count"] == 2


def test_unexpected_provider_history_failure_is_sanitized(api_db) -> None:
    fixture = build_attendance_day(api_db, operational_date=DAY, posts=[("Gate 1", 1)])

    class FailingProvider:
        code = "biotime"

        def list_person_punches(self, **_kwargs):
            raise RuntimeError("secret vendor URL and personal response")

    client = _api(api_db, fixture.admin, FailingProvider())
    response = client.get(
        f"/api/v1/workforce/employees/{fixture.employees[0].id}/attendance/history",
        params={"from_date": "2026-08-19", "to_date": "2026-08-19"},
    )

    assert response.status_code == 502, response.text
    assert response.json()["error"] == {
        "code": "PROVIDER_UNAVAILABLE",
        "message": "The attendance provider could not be read.",
        "details": {},
    }
    assert "secret vendor" not in response.text


def test_provider_read_does_not_hold_a_database_connection(api_db) -> None:
    fixture = build_attendance_day(api_db, operational_date=DAY, posts=[("Gate 1", 1)])
    held: list[bool] = []

    class SlowProvider:
        code = "biotime"

        def list_person_punches(self, **_kwargs):
            held.append(api_db.in_transaction())
            raise RuntimeError("timed out")

    client = _api(api_db, fixture.admin, SlowProvider())
    client.get(
        f"/api/v1/workforce/employees/{fixture.employees[0].id}/attendance/history",
        params={"from_date": "2026-08-19", "to_date": "2026-08-19"},
    )

    assert held == [False]
