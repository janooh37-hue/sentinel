"""Issued Friday duty is an attendance expectation, not a punch or an absence."""

from datetime import UTC, date, datetime, time, timedelta

import pytest
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.errors import ConflictError
from app.db.models import Employee, Leave, User
from app.db.workforce_models import (
    AttendanceCase,
    AttendanceEvaluation,
    AttendanceProviderPerson,
    AttendancePunch,
    AttendancePunchProfile,
    AttendanceSyncState,
    DutyCover,
    WorkAttendancePolicy,
    WorkCrew,
    WorkCrewMembership,
    WorkShiftDefinition,
    WorkShiftOverride,
)
from app.schemas.friday_duty import FridayEdit, FridayPerson, Status
from app.schemas.workforce import WorkforceConfiguration
from app.services import (
    attendance_evaluation_service,
    attendance_profile_service,
    scheduler_service,
    settings_service,
    workforce_read_service,
)
from app.services.friday_attendance import sync_friday
from app.services.office_holidays import is_office_holiday
from app.services.workforce_access_service import organization_scope
from app.services.workforce_etag import row_etag
from app.services.workforce_schedule_service import (
    cancel_shift_override,
    create_shift_override,
    generate_occurrences,
)
from app.services.workforce_seed_service import (
    OFFICE_CREW_CODE,
    SHIFT_FRIDAY_DUTY,
    SHIFT_OFFICE,
    seed_workforce_roster,
)
from tests.factories.attendance import add_punch

# Jan 1, 2027 is a Friday and a statutory office closure. The closure
# cancels issued duty, but its case still holds the scans of anyone who came in.
_DAY = date(2027, 1, 1)
_START = datetime(2027, 1, 1, 3, tzinfo=UTC)
_END = datetime(2027, 1, 1, 7, 30, tzinfo=UTC)
_OFFICE_UNIT = "الدوام الرسمي"


@pytest.fixture
def workforce(db_session: Session, admin_user: User) -> Session:
    settings_service.update_workforce_configuration(
        db_session,
        WorkforceConfiguration(
            integration_enabled=False,
            sync_interval_minutes=10,
            stale_after_minutes=90,
            initial_backfill_start_at=_START - timedelta(days=1),
            evaluation_start_at=_START - timedelta(days=1),
            nationality_fold_min_count=3,
            excusing_record_kinds=["annual", "sick"],
            provider_person_retention_days=365,
            punch_retention_days=365,
            attendance_retention_days=365,
            duty_event_retention_days=365,
            audit_retention_days=365,
        ),
        actor=admin_user.email,
    )
    db_session.commit()
    return db_session


def _person(db: Session, number: int, status: Status = "work") -> FridayPerson:
    employee = Employee(
        id=f"TEST-FRI-{number}",
        name_ar=f"موظف اختبار {number}",
        name_en=f"Test employee {number}",
        status="Active",
        department="Test Operations",
        duty_unit=_OFFICE_UNIT,
        duty_post="Original post",
    )
    db.add(employee)
    return FridayPerson(
        employee_id=employee.id,
        name_ar=employee.name_ar,
        name_en=employee.name_en,
        position_ar="موظف",
        position_en="Officer",
        department="Test Operations",
        duty_post="Original post",
        group="A",
        group_branch=None,
        branch="Test Branch",
        post="Friday post",
        status=status,
        cover=False,
        recent_count=0,
        changes=[],
        edit=FridayEdit(employee_id=employee.id),
    )


def _provider(db: Session, actor_id: int, employee_id: str) -> AttendanceProviderPerson:
    person = AttendanceProviderPerson(
        provider="biotime",
        external_person_id=employee_id,
        employee_id=employee_id,
        mapping_state="verified",
        verified_by_user_id=actor_id,
        verified_at=_START,
    )
    db.add(person)
    db.flush()
    return person


def _policy(db: Session, actor_id: int, shift_id: int) -> WorkAttendancePolicy:
    policy = WorkAttendancePolicy(
        shift_definition_id=shift_id,
        grace_minutes=10,
        absence_after_minutes=60,
        early_exit_grace_minutes=10,
        match_before_minutes=60,
        match_after_minutes=60,
        effective_from=_DAY,
        created_by_user_id=actor_id,
        approved_by_user_id=actor_id,
        approved_at=_START - timedelta(days=1),
    )
    db.add(policy)
    return policy


def _current_overrides(db: Session) -> dict[str, WorkShiftOverride]:
    return {
        row.employee_id: row
        for row in db.scalars(
            select(WorkShiftOverride).where(WorkShiftOverride.cancelled_at.is_(None))
        )
    }


@pytest.mark.parametrize("mode", ["partial", "replacement"])
def test_issued_friday_respects_the_effective_cover_schedule(
    workforce: Session, admin_user: User, mode: str
) -> None:
    worker = _person(workforce, 1)
    workforce.flush()
    sync_friday(workforce, _DAY, [worker], admin_user.id)
    # A later replacement on the same day displaces the morning duty. A
    # partial posting during the morning only changes its location.
    start = (_END if mode == "replacement" else _START).replace(tzinfo=None)
    finish = start + timedelta(hours=1)
    cover = DutyCover(
        employee_id=worker.employee_id,
        mode=mode,
        whole_days=False,
        starts_at=start,
        ends_at=finish,
        requested_end_at=finish,
        to_unit="Gate B",
    )
    workforce.add(cover)
    workforce.commit()
    scheduler_service._materialize_scheduled_cases(workforce, now=_END)
    (case,) = workforce.scalars(
        select(AttendanceCase).where(AttendanceCase.cover_suppressed.is_(False))
    ).all()
    if mode == "replacement":
        assert case.duty_cover_id == cover.id
        assert case.scheduled_start_at == start
    else:
        assert case.duty_cover_id is None
        assert case.shift_override_id == _current_overrides(workforce)[worker.employee_id].id


def test_issued_work_only_starts_at_seven_without_an_office_seed(
    workforce: Session, admin_user: User
) -> None:
    worker = _person(workforce, 1)
    rows = [
        worker,
        _person(workforce, 2, "off"),
        _person(workforce, 3, "rest"),
        _person(workforce, 4, "annual"),
        _person(workforce, 5, "leave"),
        _person(workforce, 6, "unassigned"),
    ]
    workforce.flush()
    assert workforce.scalar(select(WorkShiftDefinition.id)) is None
    sync_friday(workforce, _DAY, rows, admin_user.id)
    (issued,) = _current_overrides(workforce).values()
    shift = workforce.get(WorkShiftDefinition, issued.shift_definition_id)
    assert shift is not None
    policy = _policy(workforce, admin_user.id, shift.id)
    _provider(workforce, admin_user.id, worker.employee_id)
    workforce.add(AttendanceSyncState(provider="biotime", stream="punches", fresh_through=_END))
    workforce.commit()

    assert (
        scheduler_service._materialize_scheduled_cases(
            workforce, now=_START - timedelta(microseconds=1)
        )
        == 0
    )
    assert scheduler_service._materialize_scheduled_cases(workforce, now=_START) == 1
    (case,) = workforce.scalars(select(AttendanceCase)).all()
    assert case.employee_id == worker.employee_id
    assert case.shift_override_id == issued.id
    assert case.operational_date == _DAY
    assert case.scheduled_start_at == _START.replace(tzinfo=None)
    assert case.scheduled_end_at == _END.replace(tzinfo=None)
    assert case.duty_post_snapshot == "Friday post"
    assert case.department_snapshot == "Test Operations"
    assert scheduler_service._materialize_scheduled_cases(workforce, now=_START) == 0
    assert case.evaluations[-1].presence_state == "off"
    assert case.evaluations[-1].policy_id == policy.id

    assert is_office_holiday(workforce, _DAY, SHIFT_OFFICE, OFFICE_CREW_CODE)
    overdue = attendance_evaluation_service.evaluate_case(workforce, case.id, evaluated_at=_END)
    assert overdue is not None
    assert overdue.presence_state == "off"


def test_pre_shift_revision_replaces_selected_workers_and_preserves_attendance_evidence(
    workforce: Session, admin_user: User
) -> None:
    first, retained, replacement = (_person(workforce, n) for n in (1, 2, 3))
    workforce.flush()
    sync_friday(workforce, _DAY, [first, retained], admin_user.id)
    original = _current_overrides(workforce)
    shift_id = original[retained.employee_id].shift_definition_id
    assert shift_id is not None
    _policy(workforce, admin_user.id, shift_id)
    person = _provider(workforce, admin_user.id, retained.employee_id)
    arrival = add_punch(
        workforce, provider_person=person, occurred_at=_START - timedelta(minutes=5)
    )
    workforce.commit()

    revised = [first.model_copy(update={"status": "off"}), retained, replacement]
    sync_friday(workforce, _DAY, revised, admin_user.id)
    workforce.rollback()
    assert set(_current_overrides(workforce)) == {first.employee_id, retained.employee_id}
    sync_friday(workforce, _DAY, revised, admin_user.id)
    replaced = _current_overrides(workforce)
    assert set(replaced) == {retained.employee_id, replacement.employee_id}
    assert replaced[retained.employee_id].id == original[retained.employee_id].id
    assert original[first.employee_id].cancelled_at is not None
    sync_friday(workforce, _DAY, revised, admin_user.id)
    assert (
        _current_overrides(workforce)[replacement.employee_id].id
        == replaced[replacement.employee_id].id
    )
    revised[-1] = replacement.model_copy(update={"post": "Revised Friday post"})
    sync_friday(workforce, _DAY, revised, admin_user.id)
    assert replaced[replacement.employee_id].cancelled_at is not None
    workforce.commit()

    assert scheduler_service._materialize_scheduled_cases(workforce, now=_START) == 2
    cases = {case.employee_id: case for case in workforce.scalars(select(AttendanceCase))}
    assert set(cases) == {retained.employee_id, replacement.employee_id}
    assert cases[replacement.employee_id].duty_post_snapshot == "Revised Friday post"
    punched = cases[retained.employee_id]
    assert [source.punch_id for source in punched.evaluations[-1].punch_sources] == [arrival.id]
    workforce.commit()

    # No workforce administration action can detach the issued assignment.
    existing = replaced[retained.employee_id]
    with pytest.raises(ConflictError):
        cancel_shift_override(
            workforce,
            scope=organization_scope(),
            override_id=existing.id,
            if_match=row_etag(existing),
            actor_user_id=admin_user.id,
        )
    with pytest.raises(ConflictError) as error:
        sync_friday(workforce, _DAY, [replacement], admin_user.id)
    assert error.value.code == "FRIDAY_ATTENDANCE_CONFLICT"
    workforce.rollback()
    assert workforce.get(AttendancePunch, arrival.id) is not None
    assert [source.punch_id for source in punched.evaluations[-1].punch_sources] == [arrival.id]
    assert set(_current_overrides(workforce)) == {retained.employee_id, replacement.employee_id}


def test_revision_cannot_overwrite_an_independent_overlapping_override(
    workforce: Session, admin_user: User
) -> None:
    first, conflicted = _person(workforce, 1), _person(workforce, 2)
    workforce.flush()
    sync_friday(workforce, _DAY, [first], admin_user.id)
    other = create_shift_override(
        workforce,
        scope=organization_scope(),
        employee_id=conflicted.employee_id,
        assignment_kind="off",
        reason_kind="exceptional_off",
        starts_at=_START + timedelta(hours=1),
        ends_at=_END + timedelta(hours=1),
        reason="Independent exception",
        actor_user_id=admin_user.id,
    )
    workforce.commit()

    with pytest.raises(ConflictError) as error:
        sync_friday(workforce, _DAY, [conflicted], admin_user.id)
    assert error.value.code == "FRIDAY_ATTENDANCE_CONFLICT"
    assert set(_current_overrides(workforce)) == {first.employee_id, conflicted.employee_id}
    assert other.cancelled_at is None


def test_issued_friday_cannot_overlap_a_regular_crew_assignment(
    workforce: Session, admin_user: User
) -> None:
    worker = _person(workforce, 1)
    workforce.flush()
    scope = organization_scope()
    seed_workforce_roster(workforce, scope=scope, actor_user_id=admin_user.id)
    crew_id = workforce.scalar(select(WorkCrew.id).where(WorkCrew.code == "crew_2"))
    assert crew_id is not None
    (morning,) = generate_occurrences(
        workforce,
        scope=scope,
        crew_id=crew_id,
        starts_at=_START - timedelta(hours=2),
        ends_at=_END,
    )
    workforce.add(
        WorkCrewMembership(
            employee_id=worker.employee_id,
            crew_id=crew_id,
            effective_from=morning.starts_at,
            created_by_user_id=admin_user.id,
            updated_by_user_id=admin_user.id,
        )
    )
    workforce.flush()
    # This regular shift has not yet materialized an attendance case.
    with pytest.raises(ConflictError) as error:
        sync_friday(workforce, _DAY, [worker], admin_user.id)
    assert error.value.code == "FRIDAY_ATTENDANCE_CONFLICT"
    assert not _current_overrides(workforce)


def test_short_fridays_do_not_retrain_weekday_office_checkout_habits(
    workforce: Session, admin_user: User
) -> None:
    worker = _person(workforce, 1)
    workforce.flush()
    person = _provider(workforce, admin_user.id, worker.employee_id)

    # Install Friday before the office definition to expose a nearest-start tie.
    for week in range(5):
        offset = timedelta(weeks=week)
        sync_friday(workforce, _DAY + offset, [worker], admin_user.id)
        add_punch(workforce, provider_person=person, occurred_at=_START + offset)
        add_punch(workforce, provider_person=person, occurred_at=_END + offset)
        monday = _START + offset + timedelta(days=3)
        add_punch(workforce, provider_person=person, occurred_at=monday)
        add_punch(workforce, provider_person=person, occurred_at=monday + timedelta(hours=8))
    office = WorkShiftDefinition(code=SHIFT_OFFICE, start_local_time=time(7), duration_minutes=480)
    workforce.add(office)
    workforce.flush()
    # An office-specific policy also covers the shorter work window without
    # inventing an approved policy or requiring a site-wide default.
    policy = _policy(workforce, admin_user.id, office.id)
    workforce.flush()

    now = _START + timedelta(weeks=5)
    assert scheduler_service._materialize_scheduled_cases(workforce, now=now) == 5
    assert {row.policy_id for row in workforce.scalars(select(AttendanceEvaluation))} == {policy.id}
    (register_row,) = workforce_read_service.list_attendance_day(
        workforce, scope=organization_scope(), operational_date=_DAY + timedelta(weeks=1)
    )
    assert (register_row["punch_count"], register_row["grace_minutes"]) == (2, policy.grace_minutes)
    attendance_profile_service.rebuild_profiles(workforce, now=now)

    learned = {
        entry.shift_code: (entry.sample_days, entry.departure_typical_offset)
        for entry in workforce.scalars(select(AttendancePunchProfile))
    }
    assert learned == {SHIFT_OFFICE: (5, 0), SHIFT_FRIDAY_DUTY: (5, 0)}


def test_leave_granted_after_issuance_supersedes_the_work_expectation(
    workforce: Session, admin_user: User
) -> None:
    worker = _person(workforce, 1)
    workforce.flush()
    sync_friday(workforce, _DAY, [worker], admin_user.id)
    workforce.add(
        Leave(
            employee_id=worker.employee_id,
            leave_type="Annual Leave",
            start_date=_DAY,
            end_date=_DAY,
            days=1,
            status="Approved",
        )
    )
    workforce.flush()

    assert scheduler_service._materialize_scheduled_cases(workforce, now=_END) == 1
    evaluation = workforce.scalar(select(AttendanceEvaluation))
    assert evaluation is not None
    assert evaluation.presence_state == "excused_leave"
    assert len(evaluation.leave_sources) == 1
