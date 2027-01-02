"""RED contracts for the scoped workforce dashboard HTTP API.

These tests deliberately exercise the real SQLite metadata, service layer, and mounted
FastAPI routes.  A dashboard request must only read Sentinel's persisted attendance
projection; it must not call an attendance provider on the request path.
"""

from __future__ import annotations

import json
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import UTC, datetime, time, timedelta
from typing import Any
from zoneinfo import ZoneInfo

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select
from sqlalchemy.orm import Session, sessionmaker
from sqlalchemy.pool import StaticPool

from app.api.deps import get_current_user
from app.db.session import attach_sqlite_pragmas, get_db
from app.main import create_app
from app.services import (
    attendance_correction_service,
    perm_service,
    workforce_dashboard_service,
    workforce_read_service,
)
from app.services.workforce_access_service import organization_scope
from app.services.workforce_scope_service import resolve_workforce_scope

# The snapshot route derives its operational date from the real clock, so the
# fixture anchors to "now" instead of a fixed calendar day. A hardcoded date
# silently stops matching the moment the suite runs on a later day.
NOW = datetime.now(UTC).replace(tzinfo=None)
TODAY = datetime.now(UTC).astimezone(ZoneInfo("Asia/Dubai")).date()


@pytest.fixture()
def workforce_api_db() -> Iterator[Session]:
    """Create the actual complete SQLite schema, including workforce metadata."""
    # Importing this module is part of the red contract: its models must register
    # before Base.metadata.create_all() just like production's model re-export.
    from app.db import workforce_models  # noqa: F401
    from app.db.models import Base

    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
        future=True,
    )
    attach_sqlite_pragmas(engine, wal=False)
    Base.metadata.create_all(engine)
    TestSession = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False, future=True)
    db = TestSession()
    perm_service.seed_role_defaults(db)
    try:
        yield db
    finally:
        db.close()
        engine.dispose()


@contextmanager
def _client_for(db: Session, user: Any) -> Iterator[TestClient]:
    app = create_app()
    app.dependency_overrides[get_db] = lambda: db
    app.dependency_overrides[get_current_user] = lambda: user
    try:
        with TestClient(app, raise_server_exceptions=True) as client:
            yield client
    finally:
        app.dependency_overrides.clear()


def _create_user(
    db: Session,
    *,
    email: str,
    role: str = "operator",
    employee_id: str | None = None,
):
    from app.db.models import User

    user = User(
        email=email,
        password_hash="x",
        role=role,
        status="active",
        employee_id=employee_id,
    )
    db.add(user)
    db.commit()
    db.refresh(user)
    return user


def _grant(db: Session, user: Any, capability: str) -> None:
    from app.db.models import UserPermission

    db.add(UserPermission(user_id=user.id, capability=capability, effect="grant"))
    db.commit()


def _add_employee(
    db: Session,
    employee_id: str,
    *,
    name: str,
    department: str = "Operations",
    duty_unit: str | None = None,
    nationality: str | None = None,
    status: str = "Active",
):
    from app.db.models import Employee

    employee = Employee(
        id=employee_id,
        name_en=name,
        status=status,
        department=department,
        duty_unit=duty_unit,
        nationality=nationality,
    )
    db.add(employee)
    db.flush()
    return employee


def _seed_coverage_cases(db: Session, admin: Any, *, trusted_source: bool = False) -> None:
    """Persist two evaluated children under one department through real ORM rows."""
    from app.db.models import AppSetting
    from app.db.workforce_models import (
        AttendanceCase,
        AttendanceEvaluation,
        AttendanceSyncState,
        WorkCrew,
        WorkCrewMembership,
        WorkCrewSchedule,
        WorkRotationPattern,
        WorkShiftDefinition,
        WorkShiftOccurrence,
    )

    morning = WorkShiftDefinition(
        code="morning",
        start_local_time=time(4),
        duration_minutes=480,
    )
    pattern = WorkRotationPattern(
        code="canonical_120h",
        name="Canonical 120-hour rotation",
        cycle_minutes=7200,
        timezone="Asia/Dubai",
    )
    crew = WorkCrew(code="alpha", name_en="Alpha")
    db.add_all([morning, pattern, crew])
    db.flush()

    schedule = WorkCrewSchedule(
        crew_id=crew.id,
        pattern_id=pattern.id,
        anchor_at=NOW - timedelta(days=5),
        effective_from=NOW - timedelta(days=5),
        version=1,
        created_by_user_id=admin.id,
    )
    db.add(schedule)
    db.flush()

    occurrence = WorkShiftOccurrence(
        crew_id=crew.id,
        crew_schedule_id=schedule.id,
        shift_definition_id=morning.id,
        starts_at=NOW - timedelta(hours=4),
        ends_at=NOW + timedelta(hours=4),
        operational_date=TODAY,
        pattern_code_snapshot=pattern.code,
        crew_schedule_version_snapshot=schedule.version,
        source_anchor_at=schedule.anchor_at,
    )
    db.add(occurrence)
    db.flush()

    employees = [
        _add_employee(
            db,
            "G-COVERAGE-A",
            name="Coverage A",
            duty_unit="Gate A",
            nationality="United Arab Emirates",
        ),
        _add_employee(
            db,
            "G-COVERAGE-B",
            name="Coverage B",
            duty_unit="Gate B",
            nationality="United Arab Emirates",
        ),
    ]
    for index, employee in enumerate(employees, start=1):
        membership = WorkCrewMembership(
            crew_id=crew.id,
            employee_id=employee.id,
            effective_from=NOW - timedelta(days=5),
            created_by_user_id=admin.id,
            updated_by_user_id=admin.id,
        )
        db.add(membership)
        db.flush()
        case = AttendanceCase(
            employee_id=employee.id,
            shift_occurrence_id=occurrence.id,
            employee_status_snapshot="Active",
            crew_code_snapshot=crew.code,
            crew_name_snapshot=crew.name_en,
            shift_code_snapshot=morning.code,
            department_snapshot=employee.department,
            duty_unit_snapshot=employee.duty_unit,
            duty_post_snapshot=f"Post {chr(64 + index)}",
            scheduled_start_at=occurrence.starts_at,
            scheduled_end_at=occurrence.ends_at,
            operational_date=TODAY,
            organization_snapshot_state="captured",
        )
        db.add(case)
        db.flush()
        db.add(
            AttendanceEvaluation(
                attendance_case_id=case.id,
                revision=1,
                presence_state="on_duty",
                first_in_at=case.scheduled_start_at,
                latest_in_at=case.scheduled_start_at,
                reason_code="PUNCH_IN_ACTIVE",
                missing_checkout=False,
                sync_fresh_through=NOW + timedelta(hours=1),
                algorithm_version="v1",
                input_fingerprint=f"coverage-{index}",
                evaluated_at=NOW,
            )
        )
    db.add(
        AttendanceSyncState(
            provider="biotime",
            stream="punches",
            fresh_through=NOW + timedelta(hours=1),
            last_success_at=NOW,
            consecutive_failures=0,
            last_import_count=2,
        )
    )
    if trusted_source:
        db.add(AppSetting(key="workforce.stale_after_minutes", value=json.dumps(1440)))
    db.commit()


def test_correction_and_revocation_update_roster_and_every_dashboard_metric(
    workforce_api_db: Session,
) -> None:
    from app.db.models import AppSetting
    from app.db.workforce_models import AttendanceCase, AttendanceEvaluation

    admin = _create_user(workforce_api_db, email="correction-dashboard@test.ae", role="admin")
    _seed_coverage_cases(workforce_api_db, admin)
    workforce_api_db.add(AppSetting(key="workforce.stale_after_minutes", value=json.dumps(60)))
    workforce_api_db.commit()
    case = workforce_api_db.scalar(
        select(AttendanceCase).where(AttendanceCase.employee_id == "G-COVERAGE-A")
    )
    assert case is not None
    evaluation = workforce_api_db.scalar(
        select(AttendanceEvaluation).where(AttendanceEvaluation.attendance_case_id == case.id)
    )
    assert evaluation is not None
    scope = resolve_workforce_scope(workforce_api_db, admin)
    now = NOW.replace(tzinfo=UTC)

    correction = attendance_correction_service.correct(
        workforce_api_db,
        scope=organization_scope(),
        case_id=case.id,
        snapshot={
            "replacement_presence_state": "absent",
            "replacement_first_in_at": evaluation.first_in_at,
            "replacement_latest_in_at": evaluation.latest_in_at,
            "replacement_final_out_at": evaluation.final_out_at,
            "replacement_late_minutes": evaluation.late_minutes,
            "replacement_early_exit_minutes": evaluation.early_exit_minutes,
            "replacement_missing_checkout": evaluation.missing_checkout,
            "reason": "Confirmed post absence",
        },
        if_match=attendance_correction_service.case_etag(workforce_api_db, case.id),
        actor=admin,
    )

    corrected_roster = next(
        row
        for row in workforce_read_service.list_roster(
            workforce_api_db, scope=scope, operational_date=TODAY
        )
        if row["employee_id"] == case.employee_id
    )
    corrected_snapshot = workforce_dashboard_service.get_workforce_snapshot(
        workforce_api_db,
        scope=scope,
        self_employee_id=case.employee_id,
        include_aggregate=True,
        now=now,
    ).value
    corrected_analytics = workforce_dashboard_service.get_workforce_analytics(
        workforce_api_db, scope=scope, now=now
    ).value
    corrected_coverage = workforce_dashboard_service.get_coverage_children(
        workforce_api_db,
        scope=scope,
        operational_date=TODAY,
        parent_kind="department",
        department="Operations",
        now=now,
    )

    assert corrected_roster["presence_state"] == "absent"
    assert corrected_snapshot["self"]["presence_state"] == "absent"
    assert corrected_snapshot["self"]["shift_code"] == "morning"
    assert corrected_snapshot["current_shift"]["working"] == 1
    assert corrected_analytics["department_coverage"][0]["working"] == 1
    assert {row["duty_unit"]: row["working"] for row in corrected_coverage} == {
        "Gate A": 0,
        "Gate B": 1,
    }

    attendance_correction_service.revoke(
        workforce_api_db,
        scope=organization_scope(),
        case_id=case.id,
        adjustment_id=correction.id,
        reason="Automatic attendance restored",
        if_match=attendance_correction_service.case_etag(workforce_api_db, case.id),
        actor=admin,
    )
    workforce_api_db.flush()

    restored_roster = next(
        row
        for row in workforce_read_service.list_roster(
            workforce_api_db, scope=scope, operational_date=TODAY
        )
        if row["employee_id"] == case.employee_id
    )
    restored_snapshot = workforce_dashboard_service.get_workforce_snapshot(
        workforce_api_db,
        scope=scope,
        self_employee_id=case.employee_id,
        include_aggregate=True,
        now=now,
    ).value
    restored_analytics = workforce_dashboard_service.get_workforce_analytics(
        workforce_api_db, scope=scope, now=now
    ).value
    restored_coverage = workforce_dashboard_service.get_coverage_children(
        workforce_api_db,
        scope=scope,
        operational_date=TODAY,
        parent_kind="department",
        department="Operations",
        now=now,
    )

    assert restored_roster["presence_state"] == "on_duty"
    assert restored_snapshot["self"]["presence_state"] == "on_duty"
    assert restored_snapshot["self"]["shift_code"] == "morning"
    assert restored_snapshot["current_shift"]["working"] == 2
    assert restored_analytics["department_coverage"][0]["working"] == 2
    assert {row["duty_unit"]: row["working"] for row in restored_coverage} == {
        "Gate A": 1,
        "Gate B": 1,
    }


def test_deleted_sick_leave_is_absent_from_dashboard_leave_composition(
    workforce_api_db: Session,
) -> None:
    from app.db.models import Leave

    admin = _create_user(workforce_api_db, email="deleted-leave-dashboard@test.ae", role="admin")
    employee = _add_employee(workforce_api_db, "G-DELETED-SICK", name="Deleted sick leave")
    workforce_api_db.add(
        Leave(
            employee_id=employee.id,
            leave_type="Sick Leave",
            start_date=TODAY,
            end_date=TODAY,
            days=1,
            status="Approved",
            deleted_at=NOW,
        )
    )
    workforce_api_db.commit()

    with _client_for(workforce_api_db, admin) as client:
        response = client.get("/api/v1/workforce/dashboard/snapshot")

    assert response.status_code == 200, response.text
    assert response.json()["leave_today"]["sick"] == 0


def test_snapshot_counts_completed_annual_only_until_resumption(workforce_api_db: Session) -> None:
    from app.db.models import Leave

    admin = _create_user(workforce_api_db, email="early-return@test.ae", role="admin")
    for offset in (0, 1):
        employee = _add_employee(workforce_api_db, f"G-RETURN-{offset}", name="Annual leave")
        workforce_api_db.add(
            Leave(
                employee_id=employee.id,
                leave_type="Annual Leave",
                start_date=TODAY - timedelta(days=1),
                end_date=TODAY + timedelta(days=1),
                return_date=TODAY + timedelta(days=offset),
                days=3,
                status="Completed",
            )
        )
    workforce_api_db.commit()
    with _client_for(workforce_api_db, admin) as client:
        response = client.get("/api/v1/workforce/dashboard/snapshot")
    assert response.status_code == 200, response.text
    assert response.json()["leave_today"]["annual"] == 1


def test_approved_unknown_request_leave_does_not_enter_dashboard_annual_bucket(
    workforce_api_db: Session,
) -> None:
    from app.db.models import Leave

    admin = _create_user(workforce_api_db, email="typed-leave-dashboard@test.ae", role="admin")
    unknown = _add_employee(workforce_api_db, "G-UNKNOWN-LEAVE", name="Unknown request leave")
    annual = _add_employee(workforce_api_db, "G-ANNUAL-LEAVE", name="Annual leave")
    workforce_api_db.add_all(
        [
            Leave(
                employee_id=unknown.id,
                leave_type="Compassionate Leave",
                start_date=TODAY,
                end_date=TODAY,
                days=1,
                status="Approved",
            ),
            Leave(
                employee_id=annual.id,
                leave_type="Annual Leave",
                start_date=TODAY,
                end_date=TODAY,
                days=1,
                status="Approved",
            ),
        ]
    )
    workforce_api_db.commit()

    with _client_for(workforce_api_db, admin) as client:
        response = client.get("/api/v1/workforce/dashboard/snapshot")

    assert response.status_code == 200, response.text
    assert response.json()["leave_today"]["annual"] == 1


def _contains_value(value: Any, needle: str) -> bool:
    if isinstance(value, str):
        return value == needle
    if isinstance(value, dict):
        return any(_contains_value(item, needle) for item in value.values())
    if isinstance(value, list):
        return any(_contains_value(item, needle) for item in value)
    return False


# NOTE: `test_dashboard_totals_rename_false_presence_and_count_lifecycle_live_leave`
# is deliberately not ported. It asserts `DashboardTotals.active_not_on_current_leave`,
# a field belonging to the rejected dashboard rework (schemas/dashboard.py +
# dashboard_service.py), which this branch excludes. Its subject is the dashboard
# totals rename, not workforce attendance; every workforce assertion in this file
# is kept below.


def test_snapshot_keeps_self_data_but_omits_aggregate_without_dashboard_capability(
    workforce_api_db: Session,
) -> None:
    employee = _add_employee(workforce_api_db, "G-SELF", name="Self employee")
    user = _create_user(
        workforce_api_db,
        email="self-only@test.ae",
        employee_id=employee.id,
    )
    _grant(workforce_api_db, user, "workforce.self.view")

    with _client_for(workforce_api_db, user) as client:
        response = client.get("/api/v1/workforce/dashboard/snapshot")

    assert response.status_code == 200
    payload = response.json()
    assert payload["self"]["employee_id"] == employee.id
    assert "aggregate" not in payload
    assert not _contains_value(payload, "Self employee")


def test_aggregate_dashboard_routes_require_dashboard_capability(
    workforce_api_db: Session,
) -> None:
    user = _create_user(workforce_api_db, email="not-a-manager@test.ae")

    with _client_for(workforce_api_db, user) as client:
        analytics = client.get("/api/v1/workforce/dashboard/analytics")
        coverage = client.get(
            "/api/v1/workforce/dashboard/coverage",
            params={"operational_date": TODAY.isoformat(), "parent_kind": "organization"},
        )

    assert analytics.status_code == 403
    assert coverage.status_code == 403


def test_dashboard_scope_filters_can_narrow_but_never_widen_a_manager_scope(
    workforce_api_db: Session,
) -> None:
    from app.db.workforce_models import UserWorkforceScope

    manager = _create_user(workforce_api_db, email="scoped-manager@test.ae", role="manager")
    _grant(workforce_api_db, manager, "workforce.dashboard.view")
    _seed_coverage_cases(workforce_api_db, manager)
    workforce_api_db.add(
        UserWorkforceScope(
            user_id=manager.id,
            scope_kind="department",
            department="Operations",
            created_by_user_id=manager.id,
        )
    )
    workforce_api_db.commit()

    with _client_for(workforce_api_db, manager) as client:
        response = client.get(
            "/api/v1/workforce/dashboard/coverage",
            params={"operational_date": TODAY.isoformat(), "parent_kind": "organization"},
        )

    assert response.status_code == 200
    assert [row["department"] for row in response.json()["items"]] == ["Operations"]


@pytest.mark.parametrize(
    ("scope_kind", "duty_post"),
    [("duty_unit", None), ("duty_post", "Post A")],
)
def test_narrow_scope_managers_can_traverse_coverage_ancestors_without_leakage(
    workforce_api_db: Session,
    scope_kind: str,
    duty_post: str | None,
) -> None:
    from app.db.workforce_models import UserWorkforceScope

    manager = _create_user(workforce_api_db, email=f"{scope_kind}-coverage@test.ae", role="manager")
    _grant(workforce_api_db, manager, "workforce.dashboard.view")
    _seed_coverage_cases(workforce_api_db, manager)
    workforce_api_db.add(
        UserWorkforceScope(
            user_id=manager.id,
            scope_kind=scope_kind,
            department="Operations",
            duty_unit="Gate A",
            duty_post=duty_post,
            created_by_user_id=manager.id,
        )
    )
    workforce_api_db.commit()

    with _client_for(workforce_api_db, manager) as client:
        organization = client.get(
            "/api/v1/workforce/dashboard/coverage",
            params={"operational_date": TODAY.isoformat(), "parent_kind": "organization"},
        )
        department = client.get(
            "/api/v1/workforce/dashboard/coverage",
            params={
                "operational_date": TODAY.isoformat(),
                "parent_kind": "department",
                "department": "Operations",
            },
        )
        unit = client.get(
            "/api/v1/workforce/dashboard/coverage",
            params={
                "operational_date": TODAY.isoformat(),
                "parent_kind": "duty_unit",
                "department": "Operations",
                "duty_unit": "Gate A",
            },
        )

    assert organization.status_code == 200
    assert department.status_code == 200
    assert unit.status_code == 200
    assert [row["department"] for row in organization.json()["items"]] == ["Operations"]
    assert [row["duty_unit"] for row in department.json()["items"]] == ["Gate A"]
    assert [row["duty_post"] for row in unit.json()["items"]] == ["Post A"]
    rendered = json.dumps([organization.json(), department.json(), unit.json()])
    assert "Gate B" not in rendered
    assert "Post B" not in rendered
    assert "G-COVERAGE-A" not in rendered
    assert "Coverage A" not in rendered
    assert "G-COVERAGE-B" not in rendered
    assert "Coverage B" not in rendered


def test_coverage_normalizes_legacy_snapshot_whitespace_before_scope_intersection(
    workforce_api_db: Session,
) -> None:
    from app.db.workforce_models import AttendanceCase, UserWorkforceScope

    manager = _create_user(workforce_api_db, email="whitespace-coverage@test.ae", role="manager")
    _grant(workforce_api_db, manager, "workforce.dashboard.view")
    _seed_coverage_cases(workforce_api_db, manager)
    for case in workforce_api_db.scalars(select(AttendanceCase)).all():
        case.department_snapshot = f" {case.department_snapshot} "
        case.duty_unit_snapshot = f" {case.duty_unit_snapshot} "
        case.duty_post_snapshot = f" {case.duty_post_snapshot} "
    workforce_api_db.add(
        UserWorkforceScope(
            user_id=manager.id,
            scope_kind="duty_post",
            department="Operations",
            duty_unit="Gate A",
            duty_post="Post A",
            created_by_user_id=manager.id,
        )
    )
    workforce_api_db.commit()

    with _client_for(workforce_api_db, manager) as client:
        organization = client.get(
            "/api/v1/workforce/dashboard/coverage",
            params={"operational_date": TODAY.isoformat(), "parent_kind": "organization"},
        )
        department = client.get(
            "/api/v1/workforce/dashboard/coverage",
            params={
                "operational_date": TODAY.isoformat(),
                "parent_kind": "department",
                "department": " Operations ",
            },
        )
        unit = client.get(
            "/api/v1/workforce/dashboard/coverage",
            params={
                "operational_date": TODAY.isoformat(),
                "parent_kind": "duty_unit",
                "department": " Operations ",
                "duty_unit": " Gate A ",
            },
        )

    assert organization.status_code == 200
    assert department.status_code == 200
    assert unit.status_code == 200
    assert [row["department"] for row in organization.json()["items"]] == ["Operations"]
    assert [row["duty_unit"] for row in department.json()["items"]] == ["Gate A"]
    assert [row["duty_post"] for row in unit.json()["items"]] == ["Post A"]


def test_coverage_children_are_bounded_paginated_and_never_person_records(
    workforce_api_db: Session,
) -> None:
    admin = _create_user(workforce_api_db, email="coverage-admin@test.ae", role="admin")
    _seed_coverage_cases(workforce_api_db, admin)

    with _client_for(workforce_api_db, admin) as client:
        rejected_limit = client.get(
            "/api/v1/workforce/dashboard/coverage",
            params={
                "operational_date": TODAY.isoformat(),
                "parent_kind": "department",
                "department": "Operations",
                "limit": 501,
            },
        )
        root = client.get(
            "/api/v1/workforce/dashboard/coverage",
            params={"operational_date": TODAY.isoformat(), "parent_kind": "organization"},
        )
        first = client.get(
            "/api/v1/workforce/dashboard/coverage",
            params={
                "operational_date": TODAY.isoformat(),
                "parent_kind": "department",
                "department": "Operations",
                "limit": 1,
            },
        )

        assert first.status_code == 200
        first_page = first.json()
        second = client.get(
            "/api/v1/workforce/dashboard/coverage",
            params={
                "operational_date": TODAY.isoformat(),
                "parent_kind": "department",
                "department": "Operations",
                "limit": 1,
                "cursor": first_page["next_cursor"],
            },
        )

    assert rejected_limit.status_code == 422
    assert root.status_code == 200
    assert [row["kind"] for row in root.json()["items"]] == ["department"]
    assert set(first_page) == {"items", "next_cursor"}
    assert len(first_page["items"]) == 1
    assert first_page["next_cursor"]
    assert second.status_code == 200
    assert len(second.json()["items"]) == 1
    assert second.json()["next_cursor"] is None
    rendered = json.dumps([first_page, second.json()])
    assert "G-COVERAGE-A" not in rendered
    assert "G-COVERAGE-B" not in rendered
    assert "Coverage A" not in rendered
    assert "Coverage B" not in rendered


def test_coverage_requires_the_matching_parent_filters(workforce_api_db: Session) -> None:
    admin = _create_user(workforce_api_db, email="coverage-validation@test.ae", role="admin")
    _seed_coverage_cases(workforce_api_db, admin)

    with _client_for(workforce_api_db, admin) as client:
        organization_with_parent = client.get(
            "/api/v1/workforce/dashboard/coverage",
            params={
                "operational_date": TODAY.isoformat(),
                "parent_kind": "organization",
                "department": "Operations",
            },
        )
        department_without_parent = client.get(
            "/api/v1/workforce/dashboard/coverage",
            params={"operational_date": TODAY.isoformat(), "parent_kind": "department"},
        )
        post_without_unit = client.get(
            "/api/v1/workforce/dashboard/coverage",
            params={
                "operational_date": TODAY.isoformat(),
                "parent_kind": "duty_unit",
                "department": "Operations",
            },
        )

    assert organization_with_parent.status_code == 422
    assert department_without_parent.status_code == 422
    assert post_without_unit.status_code == 422


def test_analytics_folds_small_nationality_groups_without_person_leakage(
    workforce_api_db: Session,
) -> None:
    from app.db.models import AppSetting

    admin = _create_user(workforce_api_db, email="analytics-admin@test.ae", role="admin")
    _add_employee(
        workforce_api_db,
        "G-NAT-1",
        name="UAE one",
        nationality="United Arab Emirates",
    )
    _add_employee(
        workforce_api_db,
        "G-NAT-2",
        name="UAE two",
        nationality="United Arab Emirates",
    )
    _add_employee(workforce_api_db, "G-NAT-3", name="Small group", nationality="Canada")
    _add_employee(workforce_api_db, "G-NAT-4", name="Missing nationality", nationality=None)
    workforce_api_db.add(
        AppSetting(key="workforce.nationality_fold_min_count", value=json.dumps(2))
    )
    workforce_api_db.commit()

    with _client_for(workforce_api_db, admin) as client:
        response = client.get("/api/v1/workforce/dashboard/analytics")

    assert response.status_code == 200
    payload = response.json()
    # With a floor of 2, the single Canadian cannot be published as "Other: 1" —
    # that bucket is itself below the threshold and identifies one person, so it
    # is suppressed. The disclosable UAE group is kept intact.
    assert payload["nationality_distribution"] == [
        {"nationality": "United Arab Emirates", "count": 2},
        {"nationality": "Not recorded", "count": 1},
    ]
    rendered = json.dumps(payload)
    assert "Canada" not in rendered
    assert "Small group" not in rendered
    assert "G-NAT-3" not in rendered


def test_stale_source_and_queued_recalculation_suppress_attendance_judgments(
    workforce_api_db: Session,
) -> None:
    from app.db.models import AppSetting
    from app.db.workforce_models import AttendanceEvaluationQueue, AttendanceSyncState

    admin = _create_user(workforce_api_db, email="health-admin@test.ae", role="admin")
    _seed_coverage_cases(workforce_api_db, admin)
    workforce_api_db.add(AppSetting(key="workforce.stale_after_minutes", value=json.dumps(30)))
    punches = workforce_api_db.get(
        AttendanceSyncState, {"provider": "biotime", "stream": "punches"}
    )
    assert punches is not None
    punches.fresh_through = NOW - timedelta(hours=1)
    workforce_api_db.add(
        AttendanceEvaluationQueue(
            employee_id="G-COVERAGE-A",
            window_start_at=NOW - timedelta(hours=1),
            window_end_at=NOW + timedelta(hours=1),
            reason_codes=["PUNCH_IMPORTED"],
            available_at=NOW,
            attempts=0,
        )
    )
    workforce_api_db.commit()

    with _client_for(workforce_api_db, admin) as client:
        response = client.get("/api/v1/workforce/dashboard/snapshot")

    assert response.status_code == 200
    current_shift = response.json()["current_shift"]
    assert current_shift["scheduled"] == 2
    assert current_shift["evaluated_count"] == 0
    assert current_shift["pending_or_error_excluded_count"] == 1
    assert current_shift["working"] is None
    assert current_shift["verified_roster_gap"] is None
    assert current_shift["verified_coverage_percent"] is None
    assert current_shift["staffing_status"] is None
    assert response.json()["sync_health"]["punches"]["state"] == "stale"
    assert response.json()["aggregate"]["on_site"] is None


def test_queued_recalculation_withholds_on_site_with_healthy_source(
    workforce_api_db: Session,
) -> None:
    from app.db.models import AppSetting
    from app.db.workforce_models import AttendanceEvaluationQueue

    admin = _create_user(workforce_api_db, email="queued-on-site@test.ae", role="admin")
    _seed_coverage_cases(workforce_api_db, admin)
    workforce_api_db.add(AppSetting(key="workforce.stale_after_minutes", value=json.dumps(30)))
    workforce_api_db.add(
        AttendanceEvaluationQueue(
            employee_id="G-COVERAGE-A",
            window_start_at=NOW - timedelta(hours=1),
            window_end_at=NOW + timedelta(hours=1),
            reason_codes=["LEAVE_CHANGED"],
            available_at=NOW,
            attempts=0,
        )
    )
    workforce_api_db.commit()

    with _client_for(workforce_api_db, admin) as client:
        response = client.get("/api/v1/workforce/dashboard/snapshot")

    assert response.status_code == 200
    body = response.json()
    assert body["sync_health"]["punches"]["state"] == "healthy"
    assert body["current_shift"]["pending_or_error_excluded_count"] == 1
    assert body["current_shift"]["working"] == 1
    assert body["aggregate"]["on_site"] is None


def test_snapshot_reports_bilingual_crews_for_current_and_next_shift(
    workforce_api_db: Session,
) -> None:
    from app.db.workforce_models import (
        WorkCrew,
        WorkCrewMembership,
        WorkCrewSchedule,
        WorkRotationPattern,
        WorkShiftDefinition,
        WorkShiftOccurrence,
    )

    admin = _create_user(workforce_api_db, email="crews-admin@test.ae", role="admin")
    _seed_coverage_cases(workforce_api_db, admin)

    pattern = workforce_api_db.scalar(select(WorkRotationPattern))
    morning = workforce_api_db.scalar(
        select(WorkShiftDefinition).where(WorkShiftDefinition.code == "morning")
    )
    assert pattern is not None
    assert morning is not None

    bravo = WorkCrew(code="bravo", name_en="Second Company", name_ar="السرية الثانية")
    workforce_api_db.add(bravo)
    workforce_api_db.flush()

    bravo_schedule = WorkCrewSchedule(
        crew_id=bravo.id,
        pattern_id=pattern.id,
        anchor_at=NOW - timedelta(days=5),
        effective_from=NOW - timedelta(days=5),
        version=1,
        created_by_user_id=admin.id,
    )
    workforce_api_db.add(bravo_schedule)
    workforce_api_db.flush()

    bravo_employee = _add_employee(
        workforce_api_db, "G-COVERAGE-C", name="Coverage C", duty_unit="السرية الثانية"
    )
    workforce_api_db.add(
        WorkCrewMembership(
            crew_id=bravo.id,
            employee_id=bravo_employee.id,
            effective_from=NOW - timedelta(days=5),
            created_by_user_id=admin.id,
            updated_by_user_id=admin.id,
        )
    )
    workforce_api_db.add(
        WorkShiftOccurrence(
            crew_id=bravo.id,
            crew_schedule_id=bravo_schedule.id,
            shift_definition_id=morning.id,
            starts_at=NOW + timedelta(hours=6),
            ends_at=NOW + timedelta(hours=14),
            operational_date=TODAY,
            pattern_code_snapshot=pattern.code,
            crew_schedule_version_snapshot=bravo_schedule.version,
            source_anchor_at=bravo_schedule.anchor_at,
        )
    )
    workforce_api_db.commit()

    with _client_for(workforce_api_db, admin) as client:
        response = client.get("/api/v1/workforce/dashboard/snapshot")

    assert response.status_code == 200
    body = response.json()
    assert body["current_shift"]["crews"] == [
        {"code": "alpha", "name_en": "Alpha", "name_ar": None}
    ]
    assert body["next_shift"]["crews"] == [
        {"code": "bravo", "name_en": "Second Company", "name_ar": "السرية الثانية"}
    ]
    assert "shift_name" not in body["next_shift"]


@pytest.mark.parametrize("scope", ["department", "self"])
def test_snapshot_scopes_simultaneous_next_shift_occurrences(
    workforce_api_db: Session, scope: str
) -> None:
    from app.db.workforce_models import (
        UserWorkforceScope,
        WorkCrew,
        WorkCrewMembership,
        WorkCrewSchedule,
        WorkShiftDefinition,
        WorkShiftOccurrence,
    )

    db = workforce_api_db
    admin = _create_user(db, email="next-shift-admin@test.ae", role="admin")
    _seed_coverage_cases(db, admin)
    alpha_schedule = db.scalar(select(WorkCrewSchedule))
    morning = db.scalar(select(WorkShiftDefinition))
    assert alpha_schedule is not None
    assert morning is not None

    outsider = _add_employee(db, "G-OTHER-CREW", name="Finance employee", department="Finance")
    finance = WorkCrew(code="finance", name_en="Finance Company", name_ar="سرية المالية")
    long_shift = WorkShiftDefinition(
        code="extended", start_local_time=morning.start_local_time, duration_minutes=720
    )
    db.add_all([finance, long_shift])
    db.flush()
    finance_schedule = WorkCrewSchedule(
        crew_id=finance.id,
        pattern_id=alpha_schedule.pattern_id,
        anchor_at=alpha_schedule.anchor_at,
        effective_from=alpha_schedule.effective_from,
        version=1,
        created_by_user_id=admin.id,
    )
    db.add(finance_schedule)
    db.add(
        WorkCrewMembership(
            crew_id=finance.id,
            employee_id=outsider.id,
            effective_from=finance_schedule.effective_from,
            created_by_user_id=admin.id,
            updated_by_user_id=admin.id,
        )
    )
    db.flush()

    starts_at = NOW + timedelta(hours=6)
    starts_at_utc = starts_at.replace(tzinfo=UTC)
    operational_date = starts_at_utc.astimezone(ZoneInfo("Asia/Dubai")).date()
    for schedule, shift in ((finance_schedule, long_shift), (alpha_schedule, morning)):
        db.add(
            WorkShiftOccurrence(
                crew_id=schedule.crew_id,
                crew_schedule_id=schedule.id,
                shift_definition_id=shift.id,
                starts_at=starts_at,
                ends_at=starts_at + timedelta(minutes=shift.duration_minutes),
                operational_date=operational_date,
                pattern_code_snapshot="canonical_120h",
                crew_schedule_version_snapshot=schedule.version,
                source_anchor_at=schedule.anchor_at,
            )
        )
    db.commit()

    reader = _create_user(
        db,
        email=f"next-shift-{scope}@test.ae",
        employee_id="G-COVERAGE-A" if scope == "self" else None,
    )
    if scope == "department":
        db.add(
            UserWorkforceScope(
                user_id=reader.id,
                scope_kind="department",
                department="Operations",
                created_by_user_id=admin.id,
            )
        )
        _grant(db, reader, "workforce.dashboard.view")
    else:
        _grant(db, reader, "workforce.self.view")

    with _client_for(db, reader) as client:
        response = client.get("/api/v1/workforce/dashboard/snapshot")

    assert response.status_code == 200, response.text
    next_shift = response.json()["next_shift"]
    assert next_shift["crews"] == [{"code": "alpha", "name_en": "Alpha", "name_ar": None}]
    assert next_shift["shift_code"] == "morning"
    assert datetime.fromisoformat(next_shift["starts_at"]) == starts_at_utc
    assert datetime.fromisoformat(next_shift["ends_at"]) == starts_at_utc + timedelta(hours=8)
    assert next_shift["scheduled"] == (1 if scope == "self" else 2)


def test_office_hours_group_is_not_reported_as_an_on_duty_crew(
    workforce_api_db: Session,
) -> None:
    from app.db.workforce_models import (
        WorkCrew,
        WorkCrewMembership,
        WorkCrewSchedule,
        WorkRotationPattern,
        WorkShiftDefinition,
        WorkShiftOccurrence,
    )
    from app.services.workforce_seed_service import OFFICE_CREW_CODE

    admin = _create_user(workforce_api_db, email="office-admin@test.ae", role="admin")
    _seed_coverage_cases(workforce_api_db, admin)

    pattern = workforce_api_db.scalar(select(WorkRotationPattern))
    morning = workforce_api_db.scalar(
        select(WorkShiftDefinition).where(WorkShiftDefinition.code == "morning")
    )
    assert pattern is not None
    assert morning is not None

    office = WorkCrew(code=OFFICE_CREW_CODE, name_en="Official Hours", name_ar="الدوام الرسمي")
    workforce_api_db.add(office)
    workforce_api_db.flush()

    office_schedule = WorkCrewSchedule(
        crew_id=office.id,
        pattern_id=pattern.id,
        anchor_at=NOW - timedelta(days=5),
        effective_from=NOW - timedelta(days=5),
        version=1,
        created_by_user_id=admin.id,
    )
    workforce_api_db.add(office_schedule)
    workforce_api_db.flush()

    office_employee = _add_employee(workforce_api_db, "G-COVERAGE-OFFICE", name="Coverage Office")
    workforce_api_db.add(
        WorkCrewMembership(
            crew_id=office.id,
            employee_id=office_employee.id,
            effective_from=NOW - timedelta(days=5),
            created_by_user_id=admin.id,
            updated_by_user_id=admin.id,
        )
    )
    workforce_api_db.add(
        WorkShiftOccurrence(
            crew_id=office.id,
            crew_schedule_id=office_schedule.id,
            shift_definition_id=morning.id,
            starts_at=NOW - timedelta(hours=4),
            ends_at=NOW + timedelta(hours=4),
            operational_date=TODAY,
            pattern_code_snapshot=pattern.code,
            crew_schedule_version_snapshot=office_schedule.version,
            source_anchor_at=office_schedule.anchor_at,
        )
    )
    workforce_api_db.commit()

    with _client_for(workforce_api_db, admin) as client:
        response = client.get("/api/v1/workforce/dashboard/snapshot")

    assert response.status_code == 200
    body = response.json()
    assert body["current_shift"]["crews"] == [
        {"code": "alpha", "name_en": "Alpha", "name_ar": None}
    ]
    assert all(entry["code"] != OFFICE_CREW_CODE for entry in body["current_shift"]["crews"])


@pytest.mark.parametrize("corrected", [False, True])
def test_snapshot_self_exposes_punch_bounds_and_effective_final_out(
    workforce_api_db: Session, corrected: bool
) -> None:
    from app.db.workforce_models import (
        AttendanceCase,
        AttendanceEvaluation,
        AttendanceProviderPerson,
        AttendancePunch,
        AttendancePunchAssignment,
        WorkAttendancePolicy,
    )

    admin = _create_user(workforce_api_db, email="self-punches@test.ae", role="admin")
    _seed_coverage_cases(workforce_api_db, admin)
    admin.employee_id = "G-COVERAGE-A"
    cases = list(workforce_api_db.scalars(select(AttendanceCase).order_by(AttendanceCase.id)))
    case = cases[0]
    first_at = case.scheduled_start_at - timedelta(minutes=10)
    last_at = NOW - timedelta(minutes=20)
    final_out = NOW - timedelta(minutes=30)
    corrected_out = NOW - timedelta(minutes=5)
    person = AttendanceProviderPerson(
        provider="biotime",
        external_person_id="self-punches",
        employee_id=case.employee_id,
        mapping_state="verified",
        verified_by_user_id=admin.id,
        verified_at=NOW,
        active=True,
    )
    workforce_api_db.add_all(
        [
            person,
            WorkAttendancePolicy(
                grace_minutes=15,
                absence_after_minutes=60,
                early_exit_grace_minutes=15,
                match_before_minutes=30,
                match_after_minutes=30,
                effective_from=TODAY,
                created_by_user_id=admin.id,
                approved_by_user_id=admin.id,
                approved_at=NOW,
            ),
            AttendanceEvaluation(
                attendance_case_id=case.id,
                revision=2,
                presence_state="on_duty",
                reason_code="PUNCH_IN_ACTIVE",
                first_in_at=NOW - timedelta(hours=2),
                latest_in_at=NOW - timedelta(hours=1),
                final_out_at=final_out,
                missing_checkout=False,
                algorithm_version="v1",
                input_fingerprint="self-latest-evaluation",
                evaluated_at=NOW,
            ),
        ]
    )
    workforce_api_db.flush()
    for index, occurred_at in enumerate(
        [
            last_at,
            first_at,
            first_at - timedelta(hours=2),
            last_at + timedelta(minutes=1),
        ]
    ):
        punch = AttendancePunch(
            provider="biotime",
            external_event_id=f"self-{index}",
            provider_person_id=person.id,
            occurred_at=occurred_at,
            direction="unknown",
            normalized_payload_hash=f"self-{index}",
        )
        workforce_api_db.add(punch)
        workforce_api_db.flush()
        if index == 3:
            workforce_api_db.add(
                AttendancePunchAssignment(
                    punch_id=punch.id,
                    attendance_case_id=cases[1].id,
                    algorithm_version="v1",
                )
            )
    workforce_api_db.commit()
    if corrected:
        attendance_correction_service.correct(
            workforce_api_db,
            scope=organization_scope(),
            case_id=case.id,
            snapshot={
                "replacement_presence_state": "completed",
                "replacement_first_in_at": first_at + timedelta(minutes=2),
                "replacement_latest_in_at": first_at + timedelta(minutes=2),
                "replacement_final_out_at": corrected_out,
                "replacement_late_minutes": 0,
                "replacement_early_exit_minutes": 0,
                "replacement_missing_checkout": False,
                "reason": "Confirmed checkout",
            },
            if_match=attendance_correction_service.case_etag(workforce_api_db, case.id),
            actor=admin,
        )
        workforce_api_db.commit()

    with _client_for(workforce_api_db, admin) as client:
        response = client.get("/api/v1/workforce/dashboard/snapshot")

    assert response.status_code == 200, response.text
    block = response.json()["self"]
    assert datetime.fromisoformat(block["first_punch_at"]).replace(tzinfo=None) == first_at
    assert datetime.fromisoformat(block["last_punch_at"]).replace(tzinfo=None) == last_at
    assert datetime.fromisoformat(block["final_out_at"]).replace(tzinfo=None) == (
        corrected_out if corrected else final_out
    )
    assert datetime.fromisoformat(block["first_in_at"]).replace(tzinfo=None) == (
        first_at + timedelta(minutes=2) if corrected else NOW - timedelta(hours=2)
    )
    assert block["corrected"] is corrected
    assert block["grace_minutes"] == 15
    expected_early = int((case.scheduled_end_at - final_out).total_seconds() // 60) - 15
    assert block["early_exit_minutes"] == (0 if corrected else expected_early)
    assert block["leave_kind"] is None


def test_snapshot_self_preserves_corrected_arrival_and_cleared_departure_with_two_punches(
    workforce_api_db: Session,
) -> None:
    from app.db.workforce_models import (
        AttendanceCase,
        AttendanceEvaluation,
        AttendanceProviderPerson,
        AttendancePunch,
        WorkAttendancePolicy,
    )

    admin = _create_user(workforce_api_db, email="self-cleared-out@test.ae", role="admin")
    _seed_coverage_cases(workforce_api_db, admin)
    admin.employee_id = "G-COVERAGE-A"
    case = workforce_api_db.scalar(
        select(AttendanceCase).where(AttendanceCase.employee_id == admin.employee_id)
    )
    assert case is not None
    start_at = (
        datetime.combine(TODAY, time(7), tzinfo=ZoneInfo("Asia/Dubai"))
        .astimezone(UTC)
        .replace(tzinfo=None)
    )
    raw_in = start_at + timedelta(minutes=10)
    raw_out = start_at + timedelta(hours=8)
    case.scheduled_start_at = start_at
    case.scheduled_end_at = raw_out
    evaluation = workforce_api_db.scalar(
        select(AttendanceEvaluation).where(AttendanceEvaluation.attendance_case_id == case.id)
    )
    assert evaluation is not None
    evaluation.presence_state = "completed"
    evaluation.first_in_at = raw_in
    evaluation.latest_in_at = raw_in
    evaluation.final_out_at = raw_out
    person = AttendanceProviderPerson(
        provider="biotime",
        external_person_id="self-cleared-out",
        employee_id=case.employee_id,
        mapping_state="verified",
        verified_by_user_id=admin.id,
        verified_at=NOW,
        active=True,
    )
    workforce_api_db.add_all(
        [
            person,
            WorkAttendancePolicy(
                grace_minutes=15,
                absence_after_minutes=60,
                early_exit_grace_minutes=15,
                match_before_minutes=30,
                match_after_minutes=30,
                effective_from=TODAY,
                created_by_user_id=admin.id,
                approved_by_user_id=admin.id,
                approved_at=NOW,
            ),
        ]
    )
    workforce_api_db.flush()
    workforce_api_db.add_all(
        AttendancePunch(
            provider="biotime",
            external_event_id=f"self-cleared-out-{index}",
            provider_person_id=person.id,
            occurred_at=occurred_at,
            direction="unknown",
            normalized_payload_hash=f"self-cleared-out-{index}",
        )
        for index, occurred_at in enumerate([raw_in, raw_out])
    )
    workforce_api_db.commit()
    attendance_correction_service.correct(
        workforce_api_db,
        scope=organization_scope(),
        case_id=case.id,
        snapshot={
            "replacement_presence_state": "on_duty",
            "replacement_first_in_at": start_at,
            "replacement_latest_in_at": start_at,
            "replacement_final_out_at": None,
            "replacement_late_minutes": 0,
            "replacement_early_exit_minutes": None,
            "replacement_missing_checkout": False,
            "reason": "Confirmed 07:00 arrival; checkout was not recorded",
        },
        if_match=attendance_correction_service.case_etag(workforce_api_db, case.id),
        actor=admin,
    )
    workforce_api_db.commit()

    with _client_for(workforce_api_db, admin) as client:
        response = client.get("/api/v1/workforce/dashboard/snapshot")

    assert response.status_code == 200, response.text
    block = response.json()["self"]
    assert datetime.fromisoformat(block["first_punch_at"]).replace(tzinfo=None) == raw_in
    assert datetime.fromisoformat(block["last_punch_at"]).replace(tzinfo=None) == raw_out
    assert datetime.fromisoformat(block["first_in_at"]).replace(tzinfo=None) == start_at
    assert block["final_out_at"] is None
    assert block["corrected"] is True
    assert block["presence_state"] == "on_duty"


def test_snapshot_self_without_case_has_explicit_nullable_punch_fields(
    workforce_api_db: Session,
) -> None:
    employee = _add_employee(workforce_api_db, "G-NO-CASE", name="No case")
    block = workforce_dashboard_service.get_workforce_snapshot(
        workforce_api_db,
        scope=None,
        self_employee_id=employee.id,
        include_aggregate=False,
        now=NOW.replace(tzinfo=UTC),
    ).value["self"]

    assert {
        key: block[key]
        for key in (
            "first_punch_at",
            "last_punch_at",
            "first_in_at",
            "final_out_at",
            "corrected",
            "leave_kind",
        )
    } == {
        "first_punch_at": None,
        "last_punch_at": None,
        "first_in_at": None,
        "final_out_at": None,
        "corrected": False,
        "leave_kind": None,
    }


@pytest.mark.parametrize("has_case", [False, True])
def test_snapshot_self_duty_leave_kind_and_other_leave_bucket(
    workforce_api_db: Session, has_case: bool
) -> None:
    from app.db.models import Leave
    from app.db.workforce_models import AttendanceCase, AttendanceEvaluation

    admin = _create_user(workforce_api_db, email="self-duty@test.ae", role="admin")
    if has_case:
        _seed_coverage_cases(workforce_api_db, admin)
        employee_id = "G-COVERAGE-A"
        case = workforce_api_db.scalar(
            select(AttendanceCase).where(AttendanceCase.employee_id == employee_id)
        )
        evaluation = workforce_api_db.scalar(
            select(AttendanceEvaluation).where(AttendanceEvaluation.attendance_case_id == case.id)
        )
        evaluation.presence_state = "excused_leave"
        evaluation.reason_code = "LEAVE_DUTY"
    else:
        employee_id = _add_employee(
            workforce_api_db, "G-DUTY-NO-CASE", name="Duty leave without case"
        ).id
    admin.employee_id = employee_id
    workforce_api_db.add(
        Leave(
            employee_id=employee_id,
            leave_type="Duty Leave",
            start_date=TODAY,
            end_date=TODAY,
            days=1,
            status="Approved",
        )
    )
    workforce_api_db.commit()

    with _client_for(workforce_api_db, admin) as client:
        response = client.get("/api/v1/workforce/dashboard/snapshot")

    assert response.status_code == 200, response.text
    assert response.json()["self"]["leave_kind"] == "duty"
    assert response.json()["leave_today"] == {
        "annual": 0,
        "sick": 0,
        "national_service": 0,
        "other": 1,
    }


@pytest.mark.parametrize(
    ("automatic_presence", "corrected_presence", "expected"),
    [
        ("on_duty", None, 2),
        ("on_duty", "absent", 1),
        ("absent", "on_duty", 2),
        ("on_duty", "completed", 1),
    ],
)
def test_snapshot_on_site_counts_distinct_scoped_people_with_effective_presence(
    workforce_api_db: Session,
    automatic_presence: str,
    corrected_presence: str | None,
    expected: int,
) -> None:
    from app.db.models import Employee
    from app.db.workforce_models import (
        AttendanceCase,
        AttendanceEvaluation,
        UserWorkforceScope,
    )

    manager = _create_user(workforce_api_db, email="on-site-manager@test.ae", role="manager")
    _grant(workforce_api_db, manager, "workforce.dashboard.view")
    _seed_coverage_cases(workforce_api_db, manager, trusted_source=True)
    workforce_api_db.add(
        UserWorkforceScope(
            user_id=manager.id,
            scope_kind="department",
            department="Operations",
            created_by_user_id=manager.id,
        )
    )
    outside = workforce_api_db.get(Employee, "G-COVERAGE-B")
    outside.department = "Support"
    outside_case = workforce_api_db.scalar(
        select(AttendanceCase).where(AttendanceCase.employee_id == outside.id)
    )
    outside_case.department_snapshot = "Support"
    case = workforce_api_db.scalar(
        select(AttendanceCase).where(AttendanceCase.employee_id == "G-COVERAGE-A")
    )
    evaluation = workforce_api_db.scalar(
        select(AttendanceEvaluation).where(AttendanceEvaluation.attendance_case_id == case.id)
    )
    evaluation.presence_state = automatic_presence
    for employee_id, presence, offset in [
        ("G-SITE", "on_duty", timedelta()),
        ("G-SITE", "on_duty", timedelta(minutes=1)),
        ("G-ABSENT", "absent", timedelta()),
        ("G-COMPLETED", "completed", timedelta()),
        ("G-ENDED", "on_duty", -timedelta(hours=10)),
        ("G-FUTURE", "on_duty", timedelta(hours=10)),
    ]:
        if workforce_api_db.get(Employee, employee_id) is None:
            _add_employee(workforce_api_db, employee_id, name=employee_id, duty_unit="North Gate")
        extra_case = AttendanceCase(
            employee_id=employee_id,
            shift_occurrence_id=case.shift_occurrence_id,
            employee_status_snapshot="Active",
            shift_code_snapshot=case.shift_code_snapshot,
            organization_snapshot_state="captured",
            department_snapshot="Operations",
            duty_unit_snapshot="North Gate",
            scheduled_start_at=case.scheduled_start_at + offset,
            scheduled_end_at=case.scheduled_end_at + offset,
            operational_date=TODAY,
        )
        workforce_api_db.add(extra_case)
        workforce_api_db.flush()
        workforce_api_db.add(
            AttendanceEvaluation(
                attendance_case_id=extra_case.id,
                revision=1,
                presence_state=presence,
                first_in_at=extra_case.scheduled_start_at,
                reason_code="PUNCH_IN_ACTIVE" if presence == "on_duty" else "NO_PUNCH",
                missing_checkout=False,
                algorithm_version="v1",
                input_fingerprint=f"on-site-{extra_case.id}",
                evaluated_at=NOW,
            )
        )
    workforce_api_db.commit()
    if corrected_presence:
        attendance_correction_service.correct(
            workforce_api_db,
            scope=organization_scope(),
            case_id=case.id,
            snapshot={
                "replacement_presence_state": corrected_presence,
                "replacement_first_in_at": case.scheduled_start_at,
                "replacement_latest_in_at": None,
                "replacement_final_out_at": None,
                "replacement_late_minutes": None,
                "replacement_early_exit_minutes": None,
                "replacement_missing_checkout": False,
                "reason": "Verified current presence",
            },
            if_match=attendance_correction_service.case_etag(workforce_api_db, case.id),
            actor=manager,
        )
        workforce_api_db.commit()

    with _client_for(workforce_api_db, manager) as client:
        response = client.get("/api/v1/workforce/dashboard/snapshot")

    assert response.status_code == 200, response.text
    assert response.json()["aggregate"]["on_site"] == expected


@pytest.mark.parametrize(
    ("automatic_checkout", "corrected", "corrected_checkout", "expected"),
    [
        pytest.param(True, False, False, 1, id="automatic-checkout"),
        pytest.param(False, True, True, 1, id="correction-sets-checkout"),
        pytest.param(True, True, False, 2, id="correction-clears-checkout"),
    ],
)
def test_snapshot_on_site_uses_effective_checkout(
    workforce_api_db: Session,
    automatic_checkout: bool,
    corrected: bool,
    corrected_checkout: bool,
    expected: int,
) -> None:
    from app.db.workforce_models import AttendanceCase, AttendanceEvaluation

    admin = _create_user(workforce_api_db, email="on-site-checkout@test.ae", role="admin")
    _seed_coverage_cases(workforce_api_db, admin, trusted_source=True)
    case = workforce_api_db.scalar(
        select(AttendanceCase).where(AttendanceCase.employee_id == "G-COVERAGE-A")
    )
    assert case is not None
    evaluation = workforce_api_db.scalar(
        select(AttendanceEvaluation).where(AttendanceEvaluation.attendance_case_id == case.id)
    )
    assert evaluation is not None
    checkout_at = NOW - timedelta(minutes=30)
    evaluation.first_in_at = case.scheduled_start_at
    evaluation.latest_in_at = case.scheduled_start_at
    evaluation.final_out_at = checkout_at if automatic_checkout else None
    workforce_api_db.commit()

    if corrected:
        attendance_correction_service.correct(
            workforce_api_db,
            scope=organization_scope(),
            case_id=case.id,
            snapshot={
                "replacement_presence_state": "on_duty",
                "replacement_first_in_at": evaluation.first_in_at,
                "replacement_latest_in_at": evaluation.latest_in_at,
                "replacement_final_out_at": checkout_at if corrected_checkout else None,
                "replacement_late_minutes": None,
                "replacement_early_exit_minutes": None,
                "replacement_missing_checkout": False,
                "reason": "Verified current checkout",
            },
            if_match=attendance_correction_service.case_etag(workforce_api_db, case.id),
            actor=admin,
        )
        workforce_api_db.commit()

    value = workforce_dashboard_service.get_workforce_snapshot(
        workforce_api_db,
        scope=organization_scope(),
        self_employee_id=case.employee_id,
        include_aggregate=True,
        now=NOW.replace(tzinfo=UTC),
    ).value

    assert value["self"]["presence_state"] == "on_duty"
    assert value["self"]["final_out_at"] == (checkout_at if expected == 1 else None)
    assert value["aggregate"]["on_site"] == expected


@pytest.mark.parametrize("before_start", [False, True])
def test_snapshot_on_site_does_not_count_fallback_cases_outside_shift(
    workforce_api_db: Session, before_start: bool
) -> None:
    admin = _create_user(workforce_api_db, email="on-site-boundary@test.ae", role="admin")
    _seed_coverage_cases(workforce_api_db, admin, trusted_source=True)
    now = NOW - timedelta(hours=4, microseconds=1) if before_start else NOW + timedelta(hours=4)

    value = workforce_dashboard_service.get_workforce_snapshot(
        workforce_api_db,
        scope=organization_scope(),
        self_employee_id=None,
        include_aggregate=True,
        now=now.replace(tzinfo=UTC),
    ).value

    assert value["aggregate"]["on_site"] == 0


@pytest.mark.parametrize(
    ("today_case", "automatic_checkout", "corrected_checkout", "expected"),
    [
        pytest.param(False, False, None, 1, id="overnight-only"),
        pytest.param(True, False, None, 1, id="overlapping-today-case"),
        pytest.param(False, False, True, 0, id="overnight-correction-sets-checkout"),
        pytest.param(False, True, False, 1, id="overnight-correction-clears-checkout"),
    ],
)
def test_snapshot_on_site_includes_running_previous_date_cases(
    workforce_api_db: Session,
    today_case: bool,
    automatic_checkout: bool,
    corrected_checkout: bool | None,
    expected: int,
) -> None:
    from app.db.workforce_models import AttendanceCase, AttendanceEvaluation

    admin = _create_user(workforce_api_db, email="on-site-overnight@test.ae", role="admin")
    _seed_coverage_cases(workforce_api_db, admin, trusted_source=True)
    midnight = datetime.combine(TODAY, time(), tzinfo=ZoneInfo("Asia/Dubai"))
    now = midnight + timedelta(hours=2)
    starts_at = (midnight - timedelta(hours=2)).astimezone(UTC).replace(tzinfo=None)
    ends_at = (midnight + timedelta(hours=6)).astimezone(UTC).replace(tzinfo=None)
    case = workforce_api_db.scalar(
        select(AttendanceCase).where(AttendanceCase.employee_id == "G-COVERAGE-A")
    )
    assert case is not None
    case.operational_date = TODAY - timedelta(days=1)
    case.scheduled_start_at = starts_at
    case.scheduled_end_at = ends_at
    checkout_at = starts_at + timedelta(hours=3)
    for evaluation in workforce_api_db.scalars(select(AttendanceEvaluation)):
        if evaluation.attendance_case_id == case.id:
            evaluation.first_in_at = starts_at
            evaluation.latest_in_at = starts_at
            evaluation.final_out_at = checkout_at if automatic_checkout else None
        else:
            evaluation.presence_state = "absent"
    if today_case:
        overlapping = AttendanceCase(
            employee_id=case.employee_id,
            shift_occurrence_id=case.shift_occurrence_id,
            employee_status_snapshot="Active",
            shift_code_snapshot=case.shift_code_snapshot,
            organization_snapshot_state="captured",
            department_snapshot=case.department_snapshot,
            scheduled_start_at=starts_at + timedelta(hours=3),
            scheduled_end_at=ends_at,
            operational_date=TODAY,
        )
        workforce_api_db.add(overlapping)
        workforce_api_db.flush()
        workforce_api_db.add(
            AttendanceEvaluation(
                attendance_case_id=overlapping.id,
                revision=1,
                presence_state="on_duty",
                first_in_at=overlapping.scheduled_start_at,
                reason_code="PUNCH_IN_ACTIVE",
                missing_checkout=False,
                algorithm_version="v1",
                input_fingerprint="on-site-overlapping-today",
                evaluated_at=now.astimezone(UTC).replace(tzinfo=None),
            )
        )
    workforce_api_db.commit()

    if corrected_checkout is not None:
        attendance_correction_service.correct(
            workforce_api_db,
            scope=organization_scope(),
            case_id=case.id,
            snapshot={
                "replacement_presence_state": "on_duty",
                "replacement_first_in_at": starts_at,
                "replacement_latest_in_at": starts_at,
                "replacement_final_out_at": checkout_at if corrected_checkout else None,
                "replacement_late_minutes": None,
                "replacement_early_exit_minutes": None,
                "replacement_missing_checkout": False,
                "reason": "Verified overnight checkout",
            },
            if_match=attendance_correction_service.case_etag(workforce_api_db, case.id),
            actor=admin,
        )
        workforce_api_db.commit()

    value = workforce_dashboard_service.get_workforce_snapshot(
        workforce_api_db,
        scope=organization_scope(),
        self_employee_id=None,
        include_aggregate=True,
        now=now,
    ).value

    assert value["aggregate"]["on_site"] == expected


@pytest.mark.parametrize("corrected", [False, True])
@pytest.mark.parametrize("hour", [2, 6], ids=["running-overnight", "overnight-ended"])
def test_snapshot_self_and_current_shift_prefer_running_overnight_case(
    workforce_api_db: Session, corrected: bool, hour: int
) -> None:
    from app.db.models import AppSetting
    from app.db.workforce_models import AttendanceCase, AttendanceEvaluation, AttendanceSyncState

    admin = _create_user(workforce_api_db, email="current-overnight@test.ae", role="admin")
    _seed_coverage_cases(workforce_api_db, admin)
    midnight = datetime.combine(TODAY, time(), tzinfo=ZoneInfo("Asia/Dubai"))
    now = midnight + timedelta(hours=hour)
    naive_now = now.astimezone(UTC).replace(tzinfo=None)
    starts_at = (midnight - timedelta(hours=2)).astimezone(UTC).replace(tzinfo=None)
    ends_at = starts_at + timedelta(hours=8)
    overnight = workforce_api_db.scalar(
        select(AttendanceCase).where(AttendanceCase.employee_id == "G-COVERAGE-A")
    )
    later = workforce_api_db.scalar(
        select(AttendanceCase).where(AttendanceCase.employee_id == "G-COVERAGE-B")
    )
    assert overnight is not None and later is not None
    overnight.operational_date = TODAY - timedelta(days=1)
    overnight.scheduled_start_at = starts_at
    overnight.scheduled_end_at = ends_at
    later.employee_id = overnight.employee_id
    later.scheduled_start_at = starts_at + timedelta(days=1)
    later.scheduled_end_at = ends_at + timedelta(days=1)
    for evaluation in workforce_api_db.scalars(select(AttendanceEvaluation)):
        if evaluation.attendance_case_id == overnight.id:
            evaluation.first_in_at = starts_at
            evaluation.latest_in_at = starts_at
        else:
            evaluation.presence_state = "scheduled"
            evaluation.first_in_at = None
            evaluation.latest_in_at = None
    workforce_api_db.add(AppSetting(key="workforce.stale_after_minutes", value=json.dumps(60)))
    for sync in workforce_api_db.scalars(select(AttendanceSyncState)):
        sync.fresh_through = naive_now
        sync.last_success_at = naive_now
    workforce_api_db.commit()
    corrected_in = starts_at + timedelta(minutes=10)
    corrected_out = starts_at + timedelta(hours=3)
    if corrected:
        attendance_correction_service.correct(
            workforce_api_db,
            scope=organization_scope(),
            case_id=overnight.id,
            snapshot={
                "replacement_presence_state": "completed",
                "replacement_first_in_at": corrected_in,
                "replacement_latest_in_at": corrected_in,
                "replacement_final_out_at": corrected_out,
                "replacement_late_minutes": 0,
                "replacement_early_exit_minutes": 0,
                "replacement_missing_checkout": False,
                "reason": "Confirmed overnight attendance times",
            },
            if_match=attendance_correction_service.case_etag(workforce_api_db, overnight.id),
            actor=admin,
        )
        workforce_api_db.commit()

    value = workforce_dashboard_service.get_workforce_snapshot(
        workforce_api_db,
        scope=organization_scope(),
        self_employee_id=overnight.employee_id,
        include_aggregate=True,
        now=now,
    ).value

    running = hour == 2
    selected = overnight if running else later
    expected_presence = ("completed" if corrected else "on_duty") if running else "scheduled"
    assert value["self"]["scheduled_start_at"] == selected.scheduled_start_at
    assert value["self"]["scheduled_end_at"] == selected.scheduled_end_at
    assert value["self"]["presence_state"] == expected_presence
    assert value["self"]["first_in_at"] == (
        (corrected_in if corrected else starts_at) if running else None
    )
    assert value["self"]["final_out_at"] == (corrected_out if running and corrected else None)
    assert value["self"]["corrected"] is (running and corrected)
    assert value["current_shift"]["starts_at"] == selected.scheduled_start_at
    assert value["current_shift"]["ends_at"] == selected.scheduled_end_at
    assert value["current_shift"]["scheduled"] == 1
    assert value["current_shift"]["working"] == (1 if running else 0)


@pytest.mark.parametrize("corrected", [False, True])
@pytest.mark.parametrize(
    "arrival_offset", [None, 1, -30, 0], ids=["cleared", "future", "arrived", "now"]
)
def test_snapshot_on_site_requires_effective_arrival(
    workforce_api_db: Session, corrected: bool, arrival_offset: int | None
) -> None:
    from app.db.workforce_models import AttendanceCase, AttendanceEvaluation

    admin = _create_user(workforce_api_db, email="on-site-arrival@test.ae", role="admin")
    _seed_coverage_cases(workforce_api_db, admin, trusted_source=True)
    case = workforce_api_db.scalar(
        select(AttendanceCase).where(AttendanceCase.employee_id == "G-COVERAGE-A")
    )
    assert case is not None
    evaluation = workforce_api_db.scalar(
        select(AttendanceEvaluation).where(AttendanceEvaluation.attendance_case_id == case.id)
    )
    assert evaluation is not None
    arrival_at = NOW + timedelta(minutes=arrival_offset) if arrival_offset is not None else None
    evaluation.first_in_at = case.scheduled_start_at if corrected else arrival_at
    workforce_api_db.commit()
    if corrected:
        attendance_correction_service.correct(
            workforce_api_db,
            scope=organization_scope(),
            case_id=case.id,
            snapshot={
                "replacement_presence_state": "on_duty",
                "replacement_first_in_at": arrival_at,
                "replacement_latest_in_at": arrival_at,
                "replacement_final_out_at": None,
                "replacement_late_minutes": None,
                "replacement_early_exit_minutes": None,
                "replacement_missing_checkout": False,
                "reason": "Verified arrival time",
            },
            if_match=attendance_correction_service.case_etag(workforce_api_db, case.id),
            actor=admin,
        )
        workforce_api_db.commit()

    value = workforce_dashboard_service.get_workforce_snapshot(
        workforce_api_db,
        scope=organization_scope(),
        self_employee_id=case.employee_id,
        include_aggregate=True,
        now=NOW.replace(tzinfo=UTC),
    ).value

    assert value["self"]["first_in_at"] == arrival_at
    assert value["aggregate"]["on_site"] == (
        2 if arrival_offset is not None and arrival_offset <= 0 else 1
    )


@pytest.mark.parametrize(
    ("leave_type", "status", "bucket"),
    [
        ("Annual Leave", "Approved", "annual"),
        ("Sick Leave", "Approved", "sick"),
        ("National Service", "Pending", "national_service"),
        ("Duty Leave", "Approved", "other"),
        ("Administrative Leave", "Approved", "other"),
    ],
)
def test_clock_in_during_leave_counts_as_work_without_changing_leave_record(
    workforce_api_db: Session, leave_type: str, status: str, bucket: str
) -> None:
    from app.db.models import Leave

    admin = _create_user(workforce_api_db, email="leave-clock-in@test.ae", role="admin")
    _seed_coverage_cases(workforce_api_db, admin, trusted_source=True)
    employee_id = "G-COVERAGE-A"
    workforce_api_db.add(
        Leave(
            employee_id=employee_id,
            leave_type=leave_type,
            start_date=TODAY,
            end_date=TODAY,
            status=status,
            days=1,
        )
    )
    workforce_api_db.commit()
    value = workforce_dashboard_service.get_workforce_snapshot(
        workforce_api_db,
        scope=organization_scope(),
        self_employee_id=employee_id,
        include_aggregate=True,
        now=NOW.replace(tzinfo=UTC),
    ).value
    assert value["current_shift"]["excused"] == 0
    assert value["current_shift"]["working"] == 2
    assert value["aggregate"]["on_site"] == 2
    assert value["leave_today"][bucket] == 1


@pytest.mark.parametrize("leave_offset", [0, -1], ids=["leave-today", "leave-yesterday"])
@pytest.mark.parametrize("today_case", [False, True], ids=["overnight-only", "mixed-case-dates"])
def test_snapshot_current_shift_resolves_leave_on_each_case_date(
    workforce_api_db: Session, leave_offset: int, today_case: bool
) -> None:
    from app.db.models import Leave
    from app.db.workforce_models import AttendanceCase, AttendanceEvaluation

    admin = _create_user(workforce_api_db, email="overnight-leave-date@test.ae", role="admin")
    _seed_coverage_cases(workforce_api_db, admin, trusted_source=True)
    midnight = datetime.combine(TODAY, time(), tzinfo=ZoneInfo("Asia/Dubai"))
    now = midnight + timedelta(hours=2)
    overnight = workforce_api_db.scalar(
        select(AttendanceCase).where(AttendanceCase.employee_id == "G-COVERAGE-A")
    )
    later = workforce_api_db.scalar(
        select(AttendanceCase).where(AttendanceCase.employee_id == "G-COVERAGE-B")
    )
    assert overnight is not None and later is not None
    overnight.operational_date = TODAY - timedelta(days=1)
    overnight.scheduled_start_at = (
        (midnight - timedelta(hours=2)).astimezone(UTC).replace(tzinfo=None)
    )
    overnight.scheduled_end_at = overnight.scheduled_start_at + timedelta(hours=8)
    later.employee_id = overnight.employee_id
    later.scheduled_start_at = (
        (midnight + timedelta(hours=1 if today_case else 22)).astimezone(UTC).replace(tzinfo=None)
    )
    later.scheduled_end_at = later.scheduled_start_at + timedelta(hours=8)
    leave_date = TODAY + timedelta(days=leave_offset)
    workforce_api_db.add(
        Leave(
            employee_id=overnight.employee_id,
            leave_type="Annual Leave",
            start_date=leave_date,
            end_date=leave_date,
            days=1,
            status="Approved",
        )
    )
    for evaluation in workforce_api_db.scalars(select(AttendanceEvaluation)):
        case = overnight if evaluation.attendance_case_id == overnight.id else later
        on_leave = case.operational_date == leave_date
        evaluation.presence_state = "excused_leave" if on_leave else "on_duty"
        evaluation.reason_code = "LEAVE_ANNUAL" if on_leave else "PUNCH_IN_ACTIVE"
        evaluation.first_in_at = case.scheduled_start_at
        evaluation.latest_in_at = case.scheduled_start_at
    workforce_api_db.commit()

    value = workforce_dashboard_service.get_workforce_snapshot(
        workforce_api_db,
        scope=organization_scope(),
        self_employee_id=overnight.employee_id,
        include_aggregate=True,
        now=now,
    ).value

    scheduled = 2 if today_case else 1
    excused = int(leave_offset == -1) + int(today_case and leave_offset == 0)
    working = scheduled - excused
    assert value["current_shift"]["scheduled"] == scheduled
    assert value["current_shift"]["excused"] == excused
    assert value["current_shift"]["expected"] == working
    assert value["current_shift"]["evaluated_count"] == scheduled
    assert value["current_shift"]["working"] == working
    assert value["current_shift"]["verified_coverage_percent"] is None
    assert value["aggregate"]["on_site"] == working
    assert value["self"]["presence_state"] == ("excused_leave" if leave_offset == -1 else "on_duty")
    assert value["self"]["leave_kind"] == ("annual" if leave_offset == -1 else None)
    assert value["leave_today"]["annual"] == int(leave_offset == 0)


@pytest.mark.parametrize(
    "missing_count", [0, 1, 2], ids=["evaluated", "partly-unevaluated", "unevaluated"]
)
@pytest.mark.parametrize("queued", [False, True], ids=["unqueued", "queued"])
def test_snapshot_treats_missing_evaluations_as_pending_cases(
    workforce_api_db: Session, missing_count: int, queued: bool
) -> None:
    from app.db.workforce_models import AttendanceEvaluation, AttendanceEvaluationQueue

    admin = _create_user(workforce_api_db, email="missing-evaluation@test.ae", role="admin")
    _seed_coverage_cases(workforce_api_db, admin, trusted_source=True)
    evaluations = list(
        workforce_api_db.scalars(select(AttendanceEvaluation).order_by(AttendanceEvaluation.id))
    )
    for evaluation in evaluations[:missing_count]:
        workforce_api_db.delete(evaluation)
    if queued:
        workforce_api_db.add(
            AttendanceEvaluationQueue(
                employee_id="G-COVERAGE-A",
                window_start_at=NOW - timedelta(hours=1),
                window_end_at=NOW + timedelta(hours=1),
                reason_codes=["CASE_MATERIALIZED"],
                available_at=NOW,
                attempts=0,
            )
        )
    workforce_api_db.commit()

    value = workforce_dashboard_service.get_workforce_snapshot(
        workforce_api_db,
        scope=organization_scope(),
        self_employee_id=None,
        include_aggregate=True,
        now=NOW.replace(tzinfo=UTC),
    ).value

    excluded = max(missing_count, int(queued))
    assert value["sync_health"]["punches"]["state"] == "healthy"
    assert value["current_shift"]["evaluated_count"] == 2 - excluded
    assert value["current_shift"]["pending_or_error_excluded_count"] == excluded
    assert value["current_shift"]["working"] == 2 - excluded
    assert value["aggregate"]["on_site"] == (None if excluded else 2)


def test_snapshot_completeness_counts_scoped_mappings_and_active_schedules_only(
    workforce_api_db: Session,
) -> None:
    from app.db.workforce_models import (
        AttendanceProviderPerson,
        UserWorkforceScope,
        WorkCrew,
        WorkCrewMembership,
    )

    admin = _create_user(workforce_api_db, email="completeness-admin@test.ae", role="admin")
    manager = _create_user(workforce_api_db, email="completeness-manager@test.ae", role="manager")
    workforce_api_db.add(
        UserWorkforceScope(
            user_id=manager.id,
            scope_kind="department",
            department="Operations",
            created_by_user_id=admin.id,
        )
    )
    active = _add_employee(
        workforce_api_db, "G-ACTIVE", name="Active insider", duty_unit="North Gate"
    )
    _add_employee(
        workforce_api_db, "G-UNSCHEDULED", name="Unscheduled insider", duty_unit="North Gate"
    )
    _add_employee(workforce_api_db, "G-LEFT", name="Unscheduled leaver", status="Resigned")
    inactive = _add_employee(
        workforce_api_db, "G-RESIGNED", name="Resigned insider", status="Resigned"
    )
    outsider = _add_employee(
        workforce_api_db, "G-OUTSIDE", name="Finance outsider", department="Finance"
    )
    crew = WorkCrew(code="COMPLETENESS", name_en="Completeness", name_ar="الاكتمال")
    workforce_api_db.add(crew)
    workforce_api_db.flush()
    for employee in (active, inactive, outsider):
        workforce_api_db.add(
            WorkCrewMembership(
                crew_id=crew.id,
                employee_id=employee.id,
                effective_from=NOW - timedelta(days=5),
                created_by_user_id=admin.id,
                updated_by_user_id=admin.id,
            )
        )
    for number, (employee_id, state) in enumerate(
        [
            (inactive.id, "verified"),
            (active.id, "unmapped"),
            (active.id, "conflict"),
            (active.id, "conflict"),
            (outsider.id, "verified"),
            (None, "unmapped"),
        ]
    ):
        workforce_api_db.add(
            AttendanceProviderPerson(
                provider="synthetic",
                external_person_id=f"P-{number}",
                employee_id=employee_id,
                mapping_state=state,
                verified_by_user_id=admin.id if state == "verified" else None,
                verified_at=NOW if state == "verified" else None,
            )
        )
    workforce_api_db.commit()
    scope = resolve_workforce_scope(workforce_api_db, manager)

    # The caller's own record sits outside the aggregate scope and must not widen it.
    aggregate = workforce_dashboard_service.get_workforce_snapshot(
        workforce_api_db,
        scope=scope,
        self_employee_id=outsider.id,
        include_aggregate=True,
        now=NOW.replace(tzinfo=UTC),
    ).value
    self_only = workforce_dashboard_service.get_workforce_snapshot(
        workforce_api_db,
        scope=scope,
        self_employee_id=active.id,
        include_aggregate=False,
        now=NOW.replace(tzinfo=UTC),
    ).value

    assert aggregate["mapping_completeness"] == {"verified": 1, "unmapped": 1, "conflict": 2}
    assert aggregate["schedule_completeness"] == {"scheduled": 1, "unscheduled": 1}
    assert aggregate["aggregate"]["active_employees"] == 2
    assert aggregate["self"]["employee_id"] == outsider.id
    assert "aggregate" not in self_only
    assert self_only["mapping_completeness"] == {"verified": 0, "unmapped": 0, "conflict": 0}
    assert self_only["schedule_completeness"] == {"scheduled": 0, "unscheduled": 0}
