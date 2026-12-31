"""Duty cover HTTP, transaction, and official-letter contracts."""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import UTC, date, datetime, time, timedelta
from pathlib import Path
from threading import Barrier
from typing import Annotated, Any

import pytest
from docx import Document as DocxDocument
from docx.oxml.ns import qn
from fastapi import Depends
from fastapi.testclient import TestClient
from httpx import Response
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.api.deps import get_current_user
from app.api.errors import ConflictError
from app.config import Settings
from app.core import clock
from app.db import session as session_mod
from app.db.models import (
    Book,
    BookCategory,
    BookVersion,
    Document,
    Employee,
    Leave,
    User,
    UserWorkforceScope,
)
from app.db.workforce_models import (
    AttendanceEvaluationQueue,
    DutyAssignmentEvent,
    DutyCover,
    DutyCoverEvent,
    WorkCrew,
    WorkCrewMembership,
    WorkCrewSchedule,
    WorkRotationPattern,
    WorkRotationStep,
    WorkShiftDefinition,
    WorkShiftOverride,
)
from app.main import create_app
from app.schemas.duty import DutyCoverCreate
from app.services import artifact_service, document_service, duty_cover_service, perm_service
from tests.conftest import make_user

_BASE = "/api/v1/duty/covers"
_MANAGE = "workforce.duty_cover.manage"
_PEOPLE = "workforce.people.view"
_DAY = date(2026, 12, 8)


@dataclass
class _Clock:
    now: datetime = datetime(2026, 12, 8, 6)  # 10:00 in Dubai


@pytest.fixture()
def cover_clock(monkeypatch: pytest.MonkeyPatch) -> _Clock:
    frozen = _Clock()
    monkeypatch.setattr(clock, "utcnow", lambda: frozen.now)
    monkeypatch.setattr(clock, "organization_today", lambda: _local_date(frozen.now))
    return frozen


def _local_date(value: datetime) -> date:
    return value.replace(tzinfo=UTC).astimezone(clock.ORGANIZATION_TIMEZONE).date()


@pytest.fixture()
def admin(api_db: Session) -> User:
    return make_user(api_db, role="admin", email="cover-admin@test.ae")


def _client(user: User) -> TestClient:
    user_id = user.id
    app = create_app()

    def current_user(db: Annotated[Session, Depends(session_mod.get_db)]) -> User:
        row = db.get(User, user_id)
        assert row is not None
        return row

    app.dependency_overrides[get_current_user] = current_user
    return TestClient(app)


def _employee(
    db: Session, id_: str, *, unit: str = "الموقع الأصلي", status: str = "Active"
) -> Employee:
    employee = Employee(
        id=id_,
        name_en=f"Test {id_}",
        name_ar=f"موظف {id_}",
        status=status,
        department="العمليات",
        duty_unit=unit,
        duty_post="البوابة الأولى",
    )
    db.add(employee)
    db.flush()
    return employee


def _scoped_user(
    db: Session,
    name: str,
    *,
    unit: str | None,
    caps: tuple[str, ...],
    own_employee: str | None = None,
) -> User:
    user = make_user(db, email=f"{name}@test.ae")
    if own_employee is not None:
        user.employee_id = own_employee
    if unit is not None:
        db.add(
            UserWorkforceScope(
                user_id=user.id,
                scope_kind="duty_unit",
                duty_unit=unit,
                created_by_user_id=user.id,
            )
        )
    db.commit()
    for cap in caps:
        perm_service.set_user_override(db, user.id, cap, "grant")
    return user


def _duty(
    employee_id: str,
    *,
    start: str = "2026-12-09T08:00:00+04:00",
    end: str = "2026-12-09T12:00:00+04:00",
    mode: str = "replacement",
    whole_days: bool = False,
    crew_id: int | None = None,
) -> dict[str, Any]:
    return {
        "to_department": " العمليات ",
        "to_unit": " موقع التكليف ",
        "to_post": " البوابة الثانية ",
        "items": [
            {
                "employee_id": employee_id,
                "mode": mode,
                "whole_days": whole_days,
                "starts_at": start,
                "ends_at": end,
                "crew_id": crew_id,
            }
        ],
    }


def _cover(response: Response) -> dict[str, Any]:
    assert response.status_code == 201, response.text
    covers: list[dict[str, Any]] = response.json()["covers"]
    return covers[0]


def _crew(
    db: Session,
    admin: User,
    code: str,
    *,
    at: time,
    duration: int = 480,
    anchor_day: date = _DAY,
    cadence_days: int = 1,
    member: Employee | None = None,
) -> WorkCrew:
    shift = WorkShiftDefinition(
        code=f"{code}-shift", start_local_time=at, duration_minutes=duration
    )
    pattern = WorkRotationPattern(
        code=f"{code}-pattern", name=code, timezone="Asia/Dubai", cycle_minutes=1440 * cadence_days
    )
    crew = WorkCrew(code=code, name_en=f"Crew {code}")
    db.add_all([shift, pattern, crew])
    db.flush()
    anchor = (
        datetime.combine(anchor_day, at, clock.ORGANIZATION_TIMEZONE)
        .astimezone(UTC)
        .replace(tzinfo=None)
    )
    effective_from = anchor - timedelta(days=1)
    db.add_all(
        [
            WorkRotationStep(
                pattern_id=pattern.id, shift_definition_id=shift.id, start_offset_minutes=0
            ),
            WorkCrewSchedule(
                crew_id=crew.id,
                pattern_id=pattern.id,
                anchor_at=anchor,
                effective_from=effective_from,
                version=1,
                created_by_user_id=admin.id,
            ),
        ]
    )
    if member is not None:
        db.add(
            WorkCrewMembership(
                employee_id=member.id,
                crew_id=crew.id,
                effective_from=effective_from,
                created_by_user_id=admin.id,
                updated_by_user_id=admin.id,
            )
        )
    db.flush()
    return crew


def test_assignment_events_record_both_end_bounds_and_no_active_redirect(
    api_db: Session, admin: User, cover_clock: _Clock
) -> None:
    employee = _employee(api_db, "G9001", status="Loaned")
    crew = _crew(api_db, admin, "home", at=time(7), member=employee)
    api_db.commit()
    client = _client(admin)
    first = client.post(_BASE, json=_duty(employee.id))
    first_id = _cover(first)["id"]
    next_cover = client.post(
        _BASE,
        json=_duty(employee.id, start="2026-12-09T12:00:00+04:00", end="2026-12-09T13:00:00+04:00"),
    )
    second_id = _cover(next_cover)["id"]
    assert client.post(f"{_BASE}/{first_id}/return").status_code == 409
    extension = {"ends_at": "2026-12-09T14:00:00+04:00"}
    blocked = client.post(f"{_BASE}/{first_id}/extend", json=extension)
    assert blocked.status_code == 409 and blocked.json()["error"]["code"] == "DUTY_COVER_OVERLAP"
    assert client.post(f"{_BASE}/{second_id}/cancel").status_code == 200
    extended = client.post(f"{_BASE}/{first_id}/extend", json=extension)
    assert extended.status_code == 200, extended.text

    cover_clock.now = datetime(2026, 12, 9, 6, 30)
    disjoint = _duty(
        employee.id, start="2026-12-10T08:00:00+04:00", end="2026-12-10T12:00:00+04:00"
    )
    denial = client.post(_BASE, json=disjoint)
    assert denial.status_code == 409 and denial.json()["error"]["code"] == "DUTY_COVER_OVERLAP"
    assert client.get(f"{_BASE}/manageable").json() == []
    assert client.post(f"{_BASE}/{first_id}/cancel").status_code == 409
    returned = client.post(f"{_BASE}/{first_id}/return")
    assert returned.status_code == 200, returned.text
    assert returned.json()["ends_at"] == "2026-12-09T06:30:00Z"
    assert returned.json()["requested_end_at"] == "2026-12-09T10:00:00Z"
    assert client.get(_BASE).json() == []
    assert client.post(f"{_BASE}/{first_id}/extend", json=extension).status_code == 409
    assert client.post(_BASE, json=disjoint).status_code == 201

    events = api_db.scalars(
        select(DutyCoverEvent)
        .where(DutyCoverEvent.cover_id == first_id)
        .order_by(DutyCoverEvent.id)
    ).all()
    assert [(event.kind, event.old_ends_at, event.new_ends_at) for event in events] == [
        ("created", None, datetime(2026, 12, 9, 8)),
        ("extended", datetime(2026, 12, 9, 8), datetime(2026, 12, 9, 10)),
        ("returned", datetime(2026, 12, 9, 10), cover_clock.now),
    ]
    assert [event.effective_at for event in events] == [
        datetime(2026, 12, 9, 4),
        datetime(2026, 12, 9, 8),
        cover_clock.now,
    ]
    assert {event.actor_user_id for event in events} == {admin.id}
    cancelled = api_db.scalar(
        select(DutyCoverEvent).where(
            DutyCoverEvent.cover_id == second_id, DutyCoverEvent.kind == "cancelled"
        )
    )
    assert cancelled is not None and cancelled.new_ends_at == datetime(2026, 12, 9, 8)
    assert api_db.scalar(select(func.count()).select_from(DutyAssignmentEvent)) == 0
    api_db.refresh(employee)
    assert (employee.status, employee.duty_unit, employee.duty_post) == (
        "Loaned",
        "الموقع الأصلي",
        "البوابة الأولى",
    )
    membership = api_db.scalar(
        select(WorkCrewMembership).where(WorkCrewMembership.employee_id == employee.id)
    )
    assert (
        membership is not None and membership.crew_id == crew.id and membership.effective_to is None
    )
    assert any(
        row.window_start_at == datetime(2026, 12, 8, 20)
        and row.window_end_at == datetime(2026, 12, 9, 20)
        and "DUTY_ASSIGNMENT_CHANGED" in row.reason_codes
        for row in api_db.scalars(select(AttendanceEvaluationQueue))
    )


def test_dubai_whole_days_include_last_night_but_not_rest_or_exact_carry(
    api_db: Session, admin: User, cover_clock: _Clock
) -> None:
    whole = _employee(api_db, "G9001")
    exact = _employee(api_db, "G9002")
    rest = _employee(api_db, "G9003")
    partial = _employee(api_db, "G9004")
    night = _crew(api_db, admin, "night", at=time(21), member=partial)
    alternate = _crew(api_db, admin, "alternate", at=time(21), cadence_days=2)
    api_db.add(WorkCrew(code="unpublished", name_en="Unpublished"))
    api_db.commit()
    client = _client(admin)
    dubai_start = "2026-12-08T00:00:00+04:00"
    dubai_end = "2026-12-10T00:00:00+04:00"
    for person, crew_id, mode, last_hours in [
        (whole, night.id, "replacement", "01:00:00Z"),
        (rest, alternate.id, "replacement", "20:00:00Z"),
        (partial, None, "partial", "01:00:00Z"),
    ]:
        response = client.post(
            _BASE,
            json=_duty(
                person.id,
                start=dubai_start,
                end=dubai_end,
                whole_days=True,
                crew_id=crew_id,
                mode=mode,
            ),
        )
        data = _cover(response)
        assert data["starts_at"] == "2026-12-07T20:00:00Z"
        assert data["requested_end_at"] == "2026-12-09T20:00:00Z"
        expected_day = "09" if person is rest else "10"
        assert data["ends_at"] == f"2026-12-{expected_day}T{last_hours}"
    expected_exact = "2026-12-10T02:00:00+04:00"
    exact_response = client.post(
        _BASE,
        json=_duty(
            exact.id, start="2026-12-09T22:00:00+04:00", end=expected_exact, crew_id=night.id
        ),
    )
    assert _cover(exact_response)["ends_at"] == "2026-12-09T22:00:00Z"
    assert [row["id"] for row in client.get(f"{_BASE}/crews").json()] == [alternate.id, night.id]


def test_crew_cover_requires_continuous_published_versions_for_create_and_extend(
    api_db: Session, admin: User, cover_clock: _Clock
) -> None:
    employee = _employee(api_db, "G9001")
    crew = _crew(api_db, admin, "receiving", at=time(7), cadence_days=2)
    first = api_db.scalar(select(WorkCrewSchedule).where(WorkCrewSchedule.crew_id == crew.id))
    assert first is not None
    boundary = datetime(2026, 12, 9, 3)
    first.effective_to = boundary
    next_version = WorkCrewSchedule(
        crew_id=crew.id,
        pattern_id=first.pattern_id,
        anchor_at=first.anchor_at,
        effective_from=boundary + timedelta(days=1),
        effective_to=boundary + timedelta(days=2),
        version=2,
        created_by_user_id=admin.id,
    )
    api_db.add(next_version)
    api_db.commit()
    client = _client(admin)
    payload = _duty(
        employee.id,
        start="2026-12-09T00:00:00+04:00",
        end="2026-12-11T00:00:00+04:00",
        whole_days=True,
        crew_id=crew.id,
    )
    missing_day = client.post(_BASE, json=payload)
    assert missing_day.status_code == 422
    assert missing_day.json()["error"]["code"] == "DUTY_COVER_INVALID_CREW"

    next_version.effective_from = boundary
    api_db.commit()
    booked = client.post(_BASE, json=payload)
    cover_id = _cover(booked)["id"]
    beyond_schedule = client.post(
        f"{_BASE}/{cover_id}/extend", json={"ends_at": "2026-12-12T00:00:00+04:00"}
    )
    assert beyond_schedule.status_code == 422
    assert beyond_schedule.json()["error"]["code"] == "DUTY_COVER_INVALID_CREW"
    assert client.get(_BASE).json()[0]["requested_end_at"] == "2026-12-10T20:00:00Z"


def test_exact_partial_and_manual_replacement_validate_their_work_basis(
    api_db: Session, admin: User, cover_clock: _Clock
) -> None:
    employee = _employee(api_db, "G9001")
    office = _crew(api_db, admin, "office", at=time(7), member=employee)
    api_db.add(
        WorkShiftOverride(
            employee_id=employee.id,
            assignment_kind="off",
            reason_kind="exceptional_off",
            starts_at=datetime(2026, 12, 10, 8),
            ends_at=datetime(2026, 12, 10, 12),
            reason="Test off duty",
            created_by_user_id=admin.id,
        )
    )
    api_db.commit()
    client = _client(admin)

    def reject(payload: dict[str, object], code: str) -> None:
        response = client.post(_BASE, json=payload)
        assert response.status_code == 422 and response.json()["error"]["code"] == code

    reject(_duty(employee.id, mode="partial", crew_id=office.id), "DUTY_COVER_INVALID_CREW")
    reject(
        _duty(employee.id, mode="partial", end="2026-12-09T16:00:00+04:00"),
        "DUTY_COVER_PARTIAL_SHIFT",
    )
    reject(_duty(employee.id, crew_id=office.id + 100), "DUTY_COVER_INVALID_CREW")
    reject(_duty(employee.id, end="2026-12-09T14:00:00"), "VALIDATION_ERROR")
    reject(
        _duty(
            employee.id,
            mode="partial",
            start="2026-12-10T08:00:00+04:00",
            end="2026-12-10T09:00:00+04:00",
        ),
        "DUTY_COVER_PARTIAL_SHIFT",
    )
    reject(
        _duty(
            employee.id,
            whole_days=True,
            start="2026-12-09T01:00:00+04:00",
            end="2026-12-10T00:00:00+04:00",
        ),
        "DUTY_COVER_INVALID_WINDOW",
    )
    reject(
        _duty(
            employee.id,
            whole_days=True,
            start="2026-12-09T00:00:00+04:00",
            end="2026-12-10T00:00:00+04:00",
        ),
        "DUTY_COVER_CREW_REQUIRED",
    )
    response = client.post(_BASE, json=_duty(employee.id, mode="partial"))
    assert _cover(response)["ends_at"] == "2026-12-09T08:00:00Z"


def test_effective_leave_blocks_create_and_extension_but_non_excusing_permit_does_not(
    api_db: Session, admin: User, cover_clock: _Clock
) -> None:
    employee = _employee(api_db, "G9001")
    departed = _employee(api_db, "G9002", status="Resigned")
    future_day = date(2026, 12, 10)
    api_db.add_all(
        [
            Leave(
                employee_id=employee.id,
                leave_type="Leave Permit",
                status="Approved",
                start_date=_DAY,
                end_date=future_day,
            ),
            Leave(
                employee_id=employee.id,
                leave_type="National Service",
                status="Pending",
                start_date=future_day,
                end_date=future_day,
            ),
        ]
    )
    api_db.commit()
    client = _client(admin)
    denied = client.post(_BASE, json=_duty(departed.id))
    assert denied.status_code == 422
    assert denied.json()["error"]["code"] == "DUTY_COVER_EMPLOYEE_INELIGIBLE"
    denied_leave = client.post(_BASE, json=_duty(employee.id, end="2026-12-10T12:00:00+04:00"))
    assert denied_leave.status_code == 409
    assert denied_leave.json()["error"]["code"] == "DUTY_COVER_LEAVE_CONFLICT"
    allowed = client.post(_BASE, json=_duty(employee.id))
    cover_id = _cover(allowed)["id"]
    denied_extension = client.post(
        f"{_BASE}/{cover_id}/extend", json={"ends_at": "2026-12-10T09:00:00+04:00"}
    )
    assert denied_extension.status_code == 409
    assert denied_extension.json()["error"]["code"] == "DUTY_COVER_LEAVE_CONFLICT"
    row = api_db.get(DutyCover, cover_id)
    assert row is not None and row.ends_at == datetime(2026, 12, 9, 8)
    assert api_db.scalar(select(func.count()).select_from(DutyCoverEvent)) == 1


def test_service_picker_searches_beyond_first_page_without_exposing_other_posts(
    api_db: Session, cover_clock: _Clock
) -> None:
    unit = "الموقع الأصلي"
    api_db.add_all(
        [
            Employee(
                id=f"G{i:04}",
                name_en=f"Officer {i:04}",
                name_ar=f"موظف {i}",
                status="Active",
                duty_unit=unit,
            )
            for i in range(320)
        ]
    )
    target = _employee(api_db, "G9401", unit=f"\t{unit}\u00a0", status="Loaned")
    target.name_en, target.name_ar = "Zayed Ahmed", "زايد أحمد"
    hidden = _employee(api_db, "G9402", unit="Second")
    hidden.name_en, hidden.name_ar = target.name_en, target.name_ar
    api_db.commit()
    manager = _client(_scoped_user(api_db, "search", unit=unit, caps=(_MANAGE,)))
    url = f"{_BASE}/manageable"
    first = manager.get(url).json()
    assert len(first) == 30 and all(item["employee_id"] != target.id for item in first)
    match = manager.get(f"{url}/{target.id}").json()
    assert (match["home_unit"], match["home_post"]) == (unit, target.duty_post)
    for query in ("zayed", "زايد احمد", target.id):
        assert manager.get(url, params={"q": query}).json() == [match]
    assert manager.get(f"{url}/{hidden.id}").status_code == 404
    assert manager.get(f"{url}/unknown-person").status_code == 404
    denied = _client(make_user(api_db, email="denied-picker@test.ae"))
    assert denied.get(f"{url}/{target.id}").status_code == 403


def test_receiving_suggestions_require_permanent_roster_access(
    api_db: Session, admin: User
) -> None:
    _employee(api_db, "GX1", unit="North").duty_post = " Gate A "
    _employee(api_db, "GX2", unit="North").duty_post = "Gate A"
    _employee(api_db, "GX3", unit="North", status="Resigned").duty_post = "Old"
    _employee(api_db, "GX4", unit="West").duty_post = None
    api_db.commit()
    url = f"{_BASE}/destination-posts"
    assert _client(admin).get(url).json() == {"North": ["Gate A"], "West": []}
    manager = _scoped_user(api_db, "suggest", unit="North", caps=(_MANAGE,))
    perm_service.set_user_override(api_db, manager.id, "documents.duty_transfer", "deny")
    assert _client(manager).get(url).status_code == 403


def test_scope_allows_home_management_and_receiving_read_without_redirect(
    api_db: Session, cover_clock: _Clock
) -> None:
    employee = _employee(api_db, "G9001")
    _employee(api_db, "G9002", unit="موقع التكليف")
    _employee(api_db, "G9003", status="Transferred")
    api_db.commit()
    home = _scoped_user(api_db, "home", unit="الموقع الأصلي", caps=(_MANAGE,))
    receiver = _scoped_user(api_db, "receiving", unit="موقع التكليف", caps=(_MANAGE, _PEOPLE))
    self_only = _scoped_user(
        api_db, "self", unit=None, caps=(_MANAGE, _PEOPLE), own_employee=employee.id
    )
    plain = make_user(api_db, email="cover-plain@test.ae")

    home_client = _client(home)
    receiver_client = _client(receiver)
    self_client = _client(self_only)
    plain_client = _client(plain)
    assert plain_client.get(_BASE).status_code == 403
    assert plain_client.get(f"{_BASE}/crews").status_code == 403
    assert plain_client.get(f"{_BASE}/manageable").status_code == 403
    assert plain_client.post(_BASE, json=_duty(employee.id)).status_code == 403
    assert self_client.post(_BASE, json=_duty(employee.id)).status_code == 403
    home_people = home_client.get(f"{_BASE}/manageable").json()
    assert [row["employee_id"] for row in home_people] == [employee.id]
    receiving_people = receiver_client.get(f"{_BASE}/manageable").json()
    assert [row["employee_id"] for row in receiving_people] == ["G9002"]
    assert self_client.get(f"{_BASE}/manageable").json() == []
    assert self_client.get(f"{_BASE}/crews").json() == []

    response = home_client.post(_BASE, json=_duty(employee.id))
    cover_id = _cover(response)["id"]
    visible_home = home_client.get(_BASE).json()[0]
    assert visible_home["can_manage"] and visible_home["in_home_scope"]
    assert not visible_home["in_receiving_scope"]
    incoming = receiver_client.get(_BASE, params={"employee_id": employee.id}).json()[0]
    assert incoming["name_en"] == employee.name_en and incoming["name_ar"] == employee.name_ar
    assert incoming["in_receiving_scope"] and not incoming["in_home_scope"]
    assert not incoming["can_manage"] and not incoming["can_issue_letter"]
    assert self_client.get(_BASE).json()[0]["can_manage"] is False
    assert receiver_client.get(_BASE, params={"employee_id": "G9002"}).json() == []
    for action in ("extend", "return", "cancel", "letter"):
        payload = {"ends_at": "2026-12-09T13:00:00+04:00"} if action == "extend" else None
        denied = receiver_client.post(f"{_BASE}/{cover_id}/{action}", json=payload)
        assert denied.status_code == 403, denied.text
    assert receiver_client.post(_BASE, json=_duty(employee.id)).status_code == 403


def test_destination_department_infers_only_the_named_path_and_keeps_unit_only_scope(
    api_db: Session, admin: User, cover_clock: _Clock
) -> None:
    named = _employee(api_db, "G9001")
    unit_only = _employee(api_db, "G9002")
    free_text = _employee(api_db, "G9003")
    matching_post = _employee(api_db, "G9004", unit=" \tموقع التكليف ")
    matching_post.department = " الحراسة "
    matching_post.duty_post = " البوابة الثانية "
    neighboring_post = _employee(api_db, "G9005", unit="موقع التكليف")
    neighboring_post.department = "الدعم"
    api_db.commit()
    department_reader = _scoped_user(api_db, "receiving-dept", unit=None, caps=(_PEOPLE,))
    post_reader = _scoped_user(api_db, "receiving-post", unit=None, caps=(_PEOPLE,))
    api_db.add_all(
        [
            UserWorkforceScope(
                user_id=department_reader.id,
                scope_kind="department",
                department="الحراسة",
                created_by_user_id=admin.id,
            ),
            UserWorkforceScope(
                user_id=post_reader.id,
                scope_kind="duty_post",
                department="الحراسة",
                duty_unit="موقع التكليف",
                duty_post="البوابة الثانية",
                created_by_user_id=admin.id,
            ),
        ]
    )
    api_db.commit()
    client = _client(admin)
    posted = client.post(_BASE, json={**_duty(named.id), "to_department": None})
    assert _cover(posted)["to_department"] == "الحراسة"
    posted = client.post(
        _BASE, json={**_duty(unit_only.id), "to_department": "الحراسة", "to_post": None}
    )
    assert _cover(posted)["to_post"] is None
    posted = client.post(
        _BASE, json={**_duty(free_text.id), "to_department": None, "to_post": "بوابة جديدة"}
    )
    assert _cover(posted)["to_department"] is None

    departmental_covers = _client(department_reader).get(_BASE).json()
    assert {row["employee_id"] for row in departmental_covers if row["in_receiving_scope"]} == {
        named.id,
        unit_only.id,
    }
    single_post = _client(post_reader).get(_BASE).json()
    assert [row["employee_id"] for row in single_post] == [named.id]


@pytest.mark.parametrize("other_department", ["الدعم", None])
def test_known_destination_requires_matching_department_when_records_are_mixed(
    api_db: Session, admin: User, cover_clock: _Clock, other_department: str | None
) -> None:
    employee = _employee(api_db, "G9001")
    known = _employee(api_db, "G9002", unit="موقع التكليف")
    known.department = "الحراسة"
    known.duty_post = "البوابة الثانية"
    other = _employee(api_db, "G9003", unit="موقع التكليف")
    other.department = other_department
    other.duty_post = known.duty_post
    api_db.commit()
    client = _client(admin)
    for department in (None, "قسم غير مطابق"):
        response = client.post(_BASE, json={**_duty(employee.id), "to_department": department})
        assert response.status_code == 422
        assert response.json()["error"]["code"] == "DUTY_COVER_INVALID_DEPARTMENT"
    valid = client.post(_BASE, json={**_duty(employee.id), "to_department": known.department})
    assert _cover(valid)["to_department"] == known.department


def test_competing_creates_can_commit_only_one_overlapping_window(
    api_db: Session, admin: User, cover_clock: _Clock
) -> None:
    employee = _employee(api_db, "G9001")
    api_db.commit()
    admin_id = admin.id
    payload = DutyCoverCreate.model_validate(_duty(employee.id))
    loaded = Barrier(2, timeout=4)

    def create() -> int:
        with session_mod.SessionLocal() as db:
            actor = db.get(User, admin_id)
            assert actor is not None
            loaded.wait()
            try:
                return duty_cover_service.create(db, payload, actor).covers[0].id
            except ConflictError as exc:
                assert exc.code == "DUTY_COVER_OVERLAP"
                return 0

    with ThreadPoolExecutor(max_workers=2) as pool:
        result = sorted(pool.map(lambda _: create(), range(2)))
    assert result[0] == 0 and result[1] > 0
    assert api_db.scalar(select(func.count()).select_from(DutyCoverEvent)) == 1


@pytest.mark.parametrize(
    "denied_capability",
    [
        "documents.generate",
        "books.view",
        "books.service.General Book",
        "books.servicerecords.General Book",
        "books.writecategory.12/1",
    ],
)
def test_letter_permission_is_independent_of_assignment(
    api_db: Session, cover_clock: _Clock, denied_capability: str
) -> None:
    employee = _employee(api_db, "G9001")
    api_db.add(BookCategory(id="GS", prefix="GS"))
    api_db.commit()
    home = _scoped_user(api_db, "letter-denied", unit="الموقع الأصلي", caps=(_MANAGE,))
    perm_service.set_user_override(api_db, home.id, denied_capability, "deny")
    if denied_capability == "books.view":  # Books Ledger alone can also write.
        perm_service.set_user_override(api_db, home.id, "books.ledger", "deny")
    client = _client(home)
    created = client.post(_BASE, json=_duty(employee.id))
    cover = _cover(created)
    assert cover["can_issue_letter"] is False
    rejected = client.post(f"{_BASE}/{cover['id']}/letter")
    assert rejected.status_code == 403, rejected.text
    assert api_db.scalar(select(func.count()).select_from(Book)) == 0


@pytest.mark.parametrize(
    ("starts_at", "ends_at", "whole_days", "printed_start", "printed_end", "printed_hours"),
    [
        (
            "2026-12-09T00:00:00+04:00",
            "2026-12-10T00:00:00+04:00",
            True,
            "09-12-2026",
            "09-12-2026",
            "من 21:00 إلى 05:00",
        ),
        (
            "2026-12-09T08:15:05.125+04:00",
            "2026-12-09T08:15:40+04:00",
            False,
            "09-12-2026",
            "09-12-2026",
            "من 08:15 إلى 08:15",
        ),
        (
            "2026-12-09T16:00:00+04:00",
            "2026-12-10T00:00:00+04:00",
            False,
            "09-12-2026",
            "09-12-2026",
            "من 16:00 إلى 24:00",
        ),
        (
            "2026-12-09T21:00:00+04:00",
            "2026-12-10T05:00:00+04:00",
            False,
            "09-12-2026",
            "10-12-2026",
            "من 21:00 أول يوم\nإلى 05:00 آخر يوم",
        ),
    ],
    ids=["last-day-inclusive", "same-minute-exact", "midnight-exact", "overnight-exact"],
)
def test_issue_real_general_book_once_without_permanent_transfer(
    api_db: Session,
    admin: User,
    cover_clock: _Clock,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    starts_at: str,
    ends_at: str,
    whole_days: bool,
    printed_start: str,
    printed_end: str,
    printed_hours: str,
) -> None:
    settings = Settings(data_dir=tmp_path / "data")
    monkeypatch.setattr(document_service, "get_settings", lambda: settings)
    monkeypatch.setattr(artifact_service, "get_settings", lambda: settings)
    monkeypatch.setattr(document_service, "convert_docx_to_pdf", lambda _path: None)
    employee = _employee(api_db, "G9001")
    home = _crew(api_db, admin, "home", at=time(7), member=employee)
    night = _crew(api_db, admin, "night", at=time(21))
    api_db.add(BookCategory(id="GS", prefix="GS"))
    api_db.commit()
    supervisor = _scoped_user(api_db, "letters", unit="الموقع الأصلي", caps=(_MANAGE,))
    perm_service.set_user_override(api_db, supervisor.id, "documents.duty_transfer", "deny")
    client = _client(supervisor)
    created = client.post(
        _BASE,
        json=_duty(
            employee.id,
            start=starts_at,
            end=ends_at,
            whole_days=whole_days,
            crew_id=night.id if whole_days else None,
        ),
    )
    cover = _cover(created)
    assert cover["can_issue_letter"], created.text
    assert api_db.scalar(select(func.count()).select_from(Book)) == 0
    cover_id = cover["id"]
    issue = client.post(f"{_BASE}/{cover_id}/letter")
    assert issue.status_code == 200, issue.text
    result = issue.json()
    retry = client.post(f"{_BASE}/{cover_id}/letter", json={"cc": ["نسخة"]})
    assert retry.status_code == 200 and retry.json() == result
    assert client.get(_BASE).json()[0]["letter_book_id"] == result["book_id"]
    book = api_db.get(Book, result["book_id"])
    document = api_db.get(Document, result["document_id"])
    assert book is not None and document is not None
    assert book.ref_number == result["ref"] and book.classification_code == "12/1"
    assert api_db.scalar(select(func.count()).select_from(Book)) == 1
    assert api_db.scalar(select(func.count()).select_from(BookVersion)) == 1
    assert api_db.scalar(select(func.count()).select_from(DutyAssignmentEvent)) == 0
    assert api_db.scalar(select(func.count()).select_from(DutyCoverEvent)) == 1
    api_db.refresh(employee)
    assert employee.status == "Active" and employee.duty_unit == "الموقع الأصلي"
    membership = api_db.scalar(
        select(WorkCrewMembership).where(WorkCrewMembership.employee_id == employee.id)
    )
    assert (
        membership is not None and membership.crew_id == home.id and membership.effective_to is None
    )
    docx = DocxDocument(str(settings.data_dir / document.docx_path))
    text = "\n".join(p.text for p in docx.paragraphs)
    assert "تقرر تكليف المذكور بالجدول أدناه" in text and "بتوقيت" not in text
    assert [[cell.text for cell in row.cells] for row in docx.tables[-1].rows][1] == [
        "1",
        employee.id,
        employee.name_ar,
        "",
        "الموقع الأصلي - البوابة الأولى",
        printed_start,
        printed_end,
        printed_hours,
        "موقع التكليف - البوابة الثانية",
    ]

    perm_service.set_user_override(
        api_db, supervisor.id, "books.servicerecords.General Book", "deny"
    )
    hidden = client.get(_BASE).json()[0]
    assert hidden["can_issue_letter"] is False
    assert hidden["letter_book_id"] is None
    denied_reopen = client.post(f"{_BASE}/{cover_id}/letter")
    assert denied_reopen.status_code == 403
    assert denied_reopen.json()["error"]["code"] == "RECORD_TYPE_FORBIDDEN"
    assert api_db.scalar(select(func.count()).select_from(Book)) == 1


def test_batch_keeps_operator_order_and_issues_one_letter_for_every_row(
    api_db: Session,
    admin: User,
    cover_clock: _Clock,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    settings = Settings(data_dir=tmp_path / "data")
    monkeypatch.setattr(document_service, "get_settings", lambda: settings)
    monkeypatch.setattr(artifact_service, "get_settings", lambda: settings)
    monkeypatch.setattr(document_service, "convert_docx_to_pdf", lambda _path: None)
    first = _employee(api_db, "G9001")
    second = _employee(api_db, "G9002", unit="موقع آخر")
    second.position_ar = "حارس أمن"
    night = _crew(api_db, admin, "night", at=time(21))
    api_db.add(BookCategory(id="GS", prefix="GS"))
    api_db.commit()
    payload = _duty(second.id, whole_days=True, crew_id=night.id)
    payload["items"] = [
        {
            **payload["items"][0],
            "starts_at": "2026-12-09T00:00:00+04:00",
            "ends_at": "2026-12-11T00:00:00+04:00",
        },
        _duty(first.id)["items"][0],
    ]
    payload["letter"] = {"cc": ["مدير العمليات"]}

    response = _client(admin).post(_BASE, json=payload)

    assert response.status_code == 201, response.text
    body = response.json()
    assert [row["employee_id"] for row in body["covers"]] == [second.id, first.id]
    letter = body["letter"]
    assert {row["letter_book_id"] for row in body["covers"]} == {letter["book_id"]}
    assert api_db.scalar(select(func.count()).select_from(Book)) == 1
    document = api_db.get(Document, letter["document_id"])
    assert document is not None
    docx = DocxDocument(str(settings.data_dir / document.docx_path))
    assert "تقرر تكليف المذكورين" in "\n".join(p.text for p in docx.paragraphs)
    section = docx.sections[0]
    width, height = int(section.page_width), int(section.page_height)
    assert width > height
    for part in (
        section.first_page_header,
        section.header,
        section.first_page_footer,
        section.footer,
    ):
        for anchor in part._element.iter(qn("wp:anchor")):
            if any(parent.tag == qn("w:tc") for parent in anchor.iterancestors()):
                continue  # laid out inside its table cell
            extent = anchor.find(qn("wp:extent"))
            for axis, size, limit in (("H", "cx", width), ("V", "cy", height)):
                position = anchor.find(qn(f"wp:position{axis}"))
                offset = position.find(qn("wp:posOffset"))
                if position.get("relativeFrom") == "page" and offset is not None:
                    # Letterhead artwork stays on the landscape page.
                    assert int(offset.text) + int(extent.get(size)) <= limit
    rows = [[cell.text for cell in row.cells] for row in docx.tables[-1].rows]
    assert rows[1:] == [
        [
            "1",
            second.id,
            second.name_ar,
            "حارس أمن",
            "موقع آخر - البوابة الأولى",
            "09-12-2026",
            "10-12-2026",
            "من 21:00 إلى 05:00",
            "موقع التكليف - البوابة الثانية",
        ],
        [
            "2",
            first.id,
            first.name_ar,
            "",
            "الموقع الأصلي - البوابة الأولى",
            "09-12-2026",
            "09-12-2026",
            "من 08:00 إلى 12:00",
            "موقع التكليف - البوابة الثانية",
        ],
    ]


def test_batch_saves_nothing_when_any_row_fails_and_names_that_row(
    api_db: Session, admin: User, cover_clock: _Clock
) -> None:
    allowed = _employee(api_db, "G9001")
    departed = _employee(api_db, "G9002", status="Resigned")
    api_db.commit()
    client = _client(admin)
    payload = _duty(allowed.id)
    payload["items"] = [
        *payload["items"],
        _duty(departed.id)["items"][0],
    ]

    failed = client.post(_BASE, json=payload)

    assert failed.status_code == 422
    assert failed.json()["error"]["code"] == "DUTY_COVER_EMPLOYEE_INELIGIBLE"
    assert failed.json()["error"]["details"]["employee_id"] == departed.id
    assert api_db.scalar(select(func.count()).select_from(DutyCover)) == 0
    assert api_db.scalar(select(func.count()).select_from(DutyCoverEvent)) == 0

    payload["items"] = [payload["items"][0], payload["items"][0]]
    repeated = client.post(_BASE, json=payload)
    assert repeated.status_code == 422
    assert repeated.json()["error"]["code"] == "DUTY_COVER_DUPLICATE_EMPLOYEE"
    assert repeated.json()["error"]["details"]["employee_id"] == allowed.id
    assert api_db.scalar(select(func.count()).select_from(DutyCover)) == 0
