"""RED contracts for append-only workforce attendance evaluation."""

from __future__ import annotations

from datetime import UTC, date, datetime, timedelta

import pytest
from sqlalchemy import select

from app.api.errors import ConflictError
from app.db.models import Employee, Leave, User
from app.db.workforce_models import (
    AttendanceCase,
    AttendanceEvaluation,
    AttendanceEvaluationPunchSource,
    AttendanceProviderPerson,
    AttendancePunch,
    AttendanceSyncState,
    WorkAttendancePolicy,
    WorkCrew,
    WorkCrewMembership,
    WorkCrewSchedule,
    WorkRotationPattern,
    WorkShiftDefinition,
    WorkShiftOccurrence,
)
from app.services import attendance_correction_service, workforce_read_service
from app.services.attendance_evaluation_service import evaluate_case, materialize_scheduled_cases
from app.services.workforce_access_service import organization_scope

UTC_NOW = datetime(2026, 8, 17, 12, tzinfo=UTC)
SHIFT_START = datetime(2026, 8, 17, 4, tzinfo=UTC)
SHIFT_END = SHIFT_START + timedelta(hours=8)


def _seed_case(
    db_session, *, employee_id: str = "G-ATT-1", status: str = "Active"
) -> AttendanceCase:
    employee = Employee(
        id=employee_id,
        name_en="Attendance Tester",
        name_ar="مختبر الحضور",
        status=status,
        duty_unit="Gate 1",
    )
    actor = User(
        email=f"{employee_id.lower()}@attendance.test",
        password_hash="x",
        role="admin",
        status="active",
    )
    db_session.add_all((employee, actor))
    db_session.flush()
    shift = WorkShiftDefinition(
        code=f"shift-{employee_id.lower()}",
        start_local_time=SHIFT_START.time(),
        duration_minutes=480,
    )
    pattern = WorkRotationPattern(
        code=f"pattern-{employee_id.lower()}",
        name="Attendance test pattern",
        cycle_minutes=7_200,
        timezone="Asia/Dubai",
    )
    crew = WorkCrew(code=f"crew-{employee_id.lower()}", name_en="Alpha")
    db_session.add_all((shift, pattern, crew))
    db_session.flush()
    schedule = WorkCrewSchedule(
        crew_id=crew.id,
        pattern_id=pattern.id,
        anchor_at=SHIFT_START,
        effective_from=SHIFT_START - timedelta(days=1),
        version=1,
        created_by_user_id=actor.id,
    )
    db_session.add(schedule)
    db_session.flush()
    provider_person = AttendanceProviderPerson(
        provider="biotime",
        external_person_id=f"P-{employee_id}",
        employee_id=employee_id,
        mapping_state="verified",
        verified_at=UTC_NOW,
        verified_by_user_id=actor.id,
        active=True,
        first_seen_at=UTC_NOW,
        last_seen_at=UTC_NOW,
    )
    occurrence = WorkShiftOccurrence(
        crew_id=crew.id,
        crew_schedule_id=schedule.id,
        shift_definition_id=shift.id,
        starts_at=SHIFT_START,
        ends_at=SHIFT_END,
        operational_date=date(2026, 8, 17),
        pattern_code_snapshot="five-team-120h",
        crew_schedule_version_snapshot=1,
        source_anchor_at=SHIFT_START,
    )
    policy = WorkAttendancePolicy(
        grace_minutes=10,
        absence_after_minutes=30,
        early_exit_grace_minutes=10,
        match_before_minutes=30,
        match_after_minutes=30,
        require_checkout=True,
        effective_from=date(2026, 1, 1),
        created_by_user_id=actor.id,
        approved_at=UTC_NOW,
        approved_by_user_id=actor.id,
    )
    db_session.add_all(
        (
            provider_person,
            occurrence,
            policy,
            AttendanceSyncState(
                provider="biotime",
                stream="punches",
                fresh_through=UTC_NOW + timedelta(days=1),
            ),
        )
    )
    db_session.flush()
    case = AttendanceCase(
        employee_id=employee.id,
        shift_occurrence_id=occurrence.id,
        employee_status_snapshot=status,
        crew_code_snapshot=crew.code,
        crew_name_snapshot="Alpha",
        shift_code_snapshot=shift.code,
        duty_unit_snapshot=employee.duty_unit,
        scheduled_start_at=SHIFT_START,
        scheduled_end_at=SHIFT_END,
        operational_date=date(2026, 8, 17),
        organization_snapshot_state="captured",
    )
    db_session.add(case)
    db_session.flush()
    return case


def _punch(
    db_session, case: AttendanceCase, *, event_id: str, at: datetime, direction: str
) -> AttendancePunch:
    person = db_session.scalar(
        select(AttendanceProviderPerson).where(
            AttendanceProviderPerson.employee_id == case.employee_id
        )
    )
    assert person is not None
    punch = AttendancePunch(
        provider="biotime",
        external_event_id=event_id,
        provider_person_id=person.id,
        occurred_at=at,
        direction=direction,
        imported_at=UTC_NOW,
        normalized_payload_hash=f"hash-{event_id}",
    )
    db_session.add(punch)
    db_session.flush()
    return punch


@pytest.mark.parametrize("status", ["Active", "Loaned"])
def test_evaluator_keeps_presence_precedence_grace_boundaries_and_exception_facts_orthogonal(
    db_session, status
):
    case = _seed_case(db_session, status=status)
    _punch(
        db_session,
        case,
        event_id="in-at-grace",
        at=SHIFT_START + timedelta(minutes=10),
        direction="in",
    )

    active = evaluate_case(db_session, case.id, evaluated_at=SHIFT_START + timedelta(minutes=20))
    assert active.presence_state == "on_duty"
    assert active.reason_code == "PUNCH_IN_ACTIVE"
    assert active.late_minutes == 0
    assert active.early_exit_minutes is None
    assert active.missing_checkout is False

    _punch(
        db_session,
        case,
        event_id="out-early",
        at=SHIFT_END - timedelta(minutes=11),
        direction="out",
    )
    completed = evaluate_case(db_session, case.id, evaluated_at=SHIFT_END + timedelta(minutes=31))
    assert completed.presence_state == "completed"
    assert completed.reason_code == "PUNCH_OUT_RECORDED"
    assert completed.late_minutes == 0
    assert completed.early_exit_minutes == 1
    assert completed.missing_checkout is False


def test_late_arrival_and_missing_checkout_coexist_with_completed_presence(db_session):
    case = _seed_case(db_session, employee_id="G-ATT-MISSING")
    _punch(
        db_session,
        case,
        event_id="in-late-no-out",
        at=SHIFT_START + timedelta(minutes=11),
        direction="in",
    )

    evaluated = evaluate_case(db_session, case.id, evaluated_at=SHIFT_END + timedelta(minutes=31))

    assert evaluated.presence_state == "completed"
    assert evaluated.reason_code == "SHIFT_ENDED"
    assert evaluated.late_minutes == 1
    assert evaluated.missing_checkout is True
    assert evaluated.early_exit_minutes is None


def test_no_punch_needs_the_shift_end_on_both_clock_and_watermark(db_session):
    case = _seed_case(db_session)
    sync = db_session.get(AttendanceSyncState, ("biotime", "punches"))
    assert sync is not None
    just_before_end = SHIFT_END - timedelta(microseconds=1)
    sync.fresh_through = SHIFT_END
    pending = evaluate_case(db_session, case.id, evaluated_at=just_before_end)
    assert pending is not None and pending.presence_state == "scheduled"

    sync.fresh_through = just_before_end
    stale = evaluate_case(db_session, case.id, evaluated_at=SHIFT_END)
    assert stale is not None and (stale.presence_state, stale.reason_code) == (
        "unknown",
        "SYNC_STALE",
    )
    sync.fresh_through = SHIFT_END
    absent = evaluate_case(db_session, case.id, evaluated_at=SHIFT_END)
    assert absent is not None and absent.presence_state == "absent"


def test_earliest_in_stays_when_a_later_in_reopens_the_duty(db_session):
    case = _seed_case(db_session)
    first_in = SHIFT_START + timedelta(minutes=10, seconds=1)
    for label, at, direction in (
        ("out-before-in", SHIFT_START + timedelta(minutes=5), "out"),
        ("first-in", first_in, "in"),
        ("first-out", SHIFT_START + timedelta(hours=2), "out"),
        ("second-in", SHIFT_START + timedelta(hours=3), "in"),
    ):
        _punch(db_session, case, event_id=label, at=at, direction=direction)

    active = evaluate_case(db_session, case.id, evaluated_at=SHIFT_START + timedelta(hours=4))
    assert active is not None and active.presence_state == "on_duty"
    assert active.first_in_at == first_in.replace(tzinfo=None)
    assert active.final_out_at is None
    assert active.late_minutes == 0

    _punch(db_session, case, event_id="final-out", at=SHIFT_END, direction="out")
    completed = evaluate_case(db_session, case.id, evaluated_at=SHIFT_END)
    assert completed is not None and completed.presence_state == "completed"
    assert completed.first_in_at == active.first_in_at
    assert completed.final_out_at == SHIFT_END.replace(tzinfo=None)


def test_evaluation_start_cutoff_leaves_pre_go_live_occurrence_without_case_or_revision(db_session):
    case = _seed_case(db_session)
    case.scheduled_start_at = SHIFT_START - timedelta(days=1)
    case.scheduled_end_at = SHIFT_END - timedelta(days=1)
    case.operational_date = date(2026, 8, 16)
    _punch(db_session, case, event_id="pre-go-live", at=case.scheduled_start_at, direction="in")

    skipped = evaluate_case(
        db_session,
        case.id,
        evaluated_at=UTC_NOW,
        evaluation_start_at=SHIFT_START,
    )
    assert skipped is None
    assert (
        db_session.scalar(
            select(AttendanceEvaluation).where(AttendanceEvaluation.attendance_case_id == case.id)
        )
        is None
    )


@pytest.mark.parametrize("status", ["Active", "Loaned"])
def test_working_employee_materializes_attendance_case(db_session, status):
    seed = _seed_case(db_session, status=status)
    occurrence = db_session.get(WorkShiftOccurrence, seed.shift_occurrence_id)
    assert occurrence is not None
    actor = db_session.scalar(select(User))
    assert actor is not None
    db_session.add(
        WorkCrewMembership(
            crew_id=occurrence.crew_id,
            employee_id=seed.employee_id,
            effective_from=SHIFT_START - timedelta(days=1),
            created_by_user_id=actor.id,
            updated_by_user_id=actor.id,
        )
    )
    db_session.delete(seed)
    db_session.flush()
    (case,) = materialize_scheduled_cases(db_session, employee_id=seed.employee_id, horizon=UTC_NOW)
    assert case.employee_status_snapshot == status
    assert case.shift_occurrence_id == occurrence.id
    roster = workforce_read_service.list_roster(
        db_session, scope=organization_scope(), operational_date=case.operational_date
    )
    assert [row["employee_id"] for row in roster] == [case.employee_id]
    _punch(db_session, case, event_id="working-in", at=SHIFT_START, direction="in")
    evaluation = evaluate_case(
        db_session, case.id, evaluated_at=SHIFT_START + timedelta(minutes=20)
    )
    assert (evaluation.presence_state, evaluation.reason_code) == ("on_duty", "PUNCH_IN_ACTIVE")


def test_started_assignment_materialization_omits_future_occurrences_and_preserves_prior_snapshot(
    db_session,
):
    case = _seed_case(db_session)
    source = db_session.get(WorkShiftOccurrence, case.shift_occurrence_id)
    assert source is not None
    future = WorkShiftOccurrence(
        crew_id=source.crew_id,
        crew_schedule_id=source.crew_schedule_id,
        shift_definition_id=source.shift_definition_id,
        starts_at=SHIFT_START + timedelta(days=1),
        ends_at=SHIFT_END + timedelta(days=1),
        operational_date=date(2026, 8, 18),
        pattern_code_snapshot="five-team-120h",
        crew_schedule_version_snapshot=source.crew_schedule_version_snapshot,
        source_anchor_at=SHIFT_START,
    )
    db_session.add(future)
    db_session.flush()

    materialize_scheduled_cases(db_session, employee_id=case.employee_id, horizon=UTC_NOW)
    cases = db_session.scalars(
        select(AttendanceCase).where(AttendanceCase.employee_id == case.employee_id)
    ).all()
    assert [row.shift_occurrence_id for row in cases] == [case.shift_occurrence_id]

    employee = db_session.get(Employee, case.employee_id)
    assert employee is not None
    original_snapshot = (case.crew_name_snapshot, case.department_snapshot, case.duty_unit_snapshot)
    employee.department = "Changed after shift start"
    employee.duty_unit = "Changed unit"
    db_session.flush()
    materialize_scheduled_cases(db_session, employee_id=case.employee_id, horizon=UTC_NOW)
    preserved = db_session.get(AttendanceCase, case.id)
    assert (
        preserved.crew_name_snapshot,
        preserved.department_snapshot,
        preserved.duty_unit_snapshot,
    ) == original_snapshot


def test_unchanged_fingerprint_returns_existing_revision_and_changed_source_appends_never_rewrites(
    db_session,
):
    case = _seed_case(db_session)
    first_punch = _punch(
        db_session, case, event_id="in-1", at=SHIFT_START + timedelta(minutes=11), direction="in"
    )

    first = evaluate_case(db_session, case.id, evaluated_at=SHIFT_START + timedelta(minutes=40))
    same = evaluate_case(db_session, case.id, evaluated_at=SHIFT_START + timedelta(minutes=40))
    assert same.id == first.id
    assert same.revision == 1

    _punch(db_session, case, event_id="out-1", at=SHIFT_END, direction="out")
    changed = evaluate_case(db_session, case.id, evaluated_at=SHIFT_END + timedelta(minutes=31))
    assert changed.revision == 2
    assert db_session.get(AttendanceEvaluation, first.id).presence_state == "on_duty"
    assert db_session.get(AttendancePunch, first_punch.id).direction == "in"
    assert db_session.scalars(
        select(AttendanceEvaluationPunchSource).where(
            AttendanceEvaluationPunchSource.evaluation_id == first.id
        )
    ).all()


@pytest.mark.parametrize(
    ("leave_type", "status"),
    [
        ("Annual Leave", "Approved"),
        ("Sick Leave", "Approved"),
        ("National Service", "Pending"),
        ("National Service", "Completed"),
        ("Duty Leave", "Approved"),
        ("Compassionate Leave", "Approved"),
        ("Administrative Leave", "Approved"),
        ("Hajj Leave", "Approved"),
        ("Emergency Leave", "Approved"),
        ("Others", "Approved"),
        ("Maternity Leave", "Approved"),
        ("Unpaid Leave", "Approved"),
    ],
)
def test_arrival_during_excusing_leave_keeps_both_canonical_source_links(
    db_session, leave_type, status
):
    case = _seed_case(db_session)
    punch = _punch(
        db_session,
        case,
        event_id="source-in",
        at=SHIFT_START + timedelta(minutes=51),
        direction="in",
    )
    leave = Leave(
        employee_id=case.employee_id,
        leave_type=leave_type,
        start_date=date(2026, 8, 17),
        end_date=date(2026, 8, 17),
        days=1,
        status=status,
    )
    db_session.add(leave)
    db_session.flush()

    evaluated = evaluate_case(db_session, case.id, evaluated_at=SHIFT_START + timedelta(hours=1))
    assert (evaluated.presence_state, evaluated.reason_code) == ("on_duty", "PUNCH_ON_DAY_OFF")
    assert evaluated.first_in_at == punch.occurred_at.replace(tzinfo=None)
    assert evaluated.late_minutes is None
    assert [(link.punch_id, link.ordinal) for link in evaluated.punch_sources] == [(punch.id, 1)]
    assert [(link.leave_id, link.is_primary) for link in evaluated.leave_sources] == [
        (leave.id, True)
    ]


@pytest.mark.parametrize("leave_type", ["Annual Leave", "Sick Leave"])
def test_lone_directionless_departure_is_not_a_leave_clock_in(db_session, leave_type):
    case = _seed_case(db_session)
    db_session.add(
        Leave(
            employee_id=case.employee_id,
            leave_type=leave_type,
            start_date=case.operational_date,
            end_date=case.operational_date,
            days=1,
            status="Approved",
        )
    )
    _punch(db_session, case, event_id="closing", at=SHIFT_END, direction="unknown")
    result = evaluate_case(db_session, case.id, evaluated_at=SHIFT_END)
    assert result.presence_state == "excused_leave" and result.first_in_at is None


def test_overlapping_annual_and_duty_leave_keep_annual_as_primary_source(db_session):
    case = _seed_case(db_session)
    duty, annual = [
        Leave(
            employee_id=case.employee_id,
            leave_type=leave_type,
            start_date=case.operational_date,
            end_date=case.operational_date,
            days=1,
            status="Approved",
        )
        for leave_type in ("Duty Leave", "Annual Leave")
    ]
    db_session.add_all((duty, annual))
    db_session.flush()

    evaluated = evaluate_case(db_session, case.id, evaluated_at=UTC_NOW)

    assert (evaluated.presence_state, evaluated.reason_code) == ("excused_leave", "LEAVE_ANNUAL")
    assert {(link.leave_id, link.is_primary) for link in evaluated.leave_sources} == {
        (duty.id, False),
        (annual.id, True),
    }


@pytest.mark.parametrize("leave_type", ["Leave Permit", "Passport Release", "Duty Resumption"])
def test_non_excusing_record_does_not_change_attendance_verdict(db_session, leave_type):
    case = _seed_case(db_session)
    baseline = evaluate_case(db_session, case.id, evaluated_at=UTC_NOW)
    assert baseline.presence_state == "absent"
    db_session.add(
        Leave(
            employee_id=case.employee_id,
            leave_type=leave_type,
            start_date=case.operational_date,
            end_date=case.operational_date,
            days=1,
            status="Approved",
        )
    )
    db_session.flush()

    evaluated = evaluate_case(db_session, case.id, evaluated_at=UTC_NOW)

    assert (evaluated.presence_state, evaluated.reason_code) == (
        baseline.presence_state,
        baseline.reason_code,
    )
    assert evaluated.leave_sources == []
    _punch(db_session, case, event_id="late", at=SHIFT_START + timedelta(hours=1), direction="in")
    worked = evaluate_case(db_session, case.id, evaluated_at=SHIFT_END + timedelta(hours=1))
    assert worked.late_minutes == 50 and worked.missing_checkout
    assert worked.leave_sources == []


def test_adjustments_have_one_effective_leaf_reject_stale_versions_and_preserve_raw_evidence(
    db_session,
):
    case = _seed_case(db_session)
    actor = db_session.scalar(select(User))
    assert actor is not None
    raw = _punch(db_session, case, event_id="in-1", at=SHIFT_START, direction="in")
    automatic = evaluate_case(db_session, case.id, evaluated_at=SHIFT_START + timedelta(minutes=31))
    assert automatic is not None
    snapshot = {
        "replacement_presence_state": automatic.presence_state,
        "replacement_first_in_at": automatic.first_in_at,
        "replacement_latest_in_at": automatic.latest_in_at,
        "replacement_final_out_at": automatic.final_out_at,
        "replacement_late_minutes": automatic.late_minutes,
        "replacement_early_exit_minutes": automatic.early_exit_minutes,
        "replacement_missing_checkout": automatic.missing_checkout,
        "reason": "verified paper checkout",
    }
    first_snapshot = {
        **snapshot,
        "replacement_presence_state": "completed",
        "replacement_missing_checkout": False,
    }

    first = attendance_correction_service.correct(
        db_session,
        scope=organization_scope(),
        case_id=case.id,
        if_match=attendance_correction_service.case_etag(db_session, case.id),
        snapshot=first_snapshot,
        actor=actor,
    )
    second = attendance_correction_service.correct(
        db_session,
        scope=organization_scope(),
        case_id=case.id,
        if_match=attendance_correction_service.case_etag(db_session, case.id),
        snapshot={
            **snapshot,
            "replacement_presence_state": "on_duty",
            "reason": "later correction",
        },
        actor=actor,
    )
    assert second.supersedes_adjustment_id == first.id
    assert (
        attendance_correction_service.active_corrections(db_session, [case.id])[case.id].id
        == second.id
    )
    assert db_session.get(AttendancePunch, raw.id).direction == "in"

    with pytest.raises(ConflictError) as stale:
        attendance_correction_service.correct(
            db_session,
            scope=organization_scope(),
            case_id=case.id,
            if_match='"stale"',
            snapshot={
                **snapshot,
                "replacement_presence_state": "absent",
                "reason": "stale reviewer",
            },
            actor=actor,
        )
    assert stale.value.code == "ATTENDANCE_CASE_VERSION_CONFLICT"


def test_revoking_active_adjustment_reveals_latest_active_predecessor(db_session):
    case = _seed_case(db_session)
    actor = db_session.scalar(select(User))
    assert actor is not None
    _punch(db_session, case, event_id="in-revoke", at=SHIFT_START, direction="in")
    automatic = evaluate_case(db_session, case.id, evaluated_at=SHIFT_START + timedelta(minutes=31))
    assert automatic is not None
    snapshot = {
        "replacement_presence_state": automatic.presence_state,
        "replacement_first_in_at": automatic.first_in_at,
        "replacement_latest_in_at": automatic.latest_in_at,
        "replacement_final_out_at": automatic.final_out_at,
        "replacement_late_minutes": automatic.late_minutes,
        "replacement_early_exit_minutes": automatic.early_exit_minutes,
        "replacement_missing_checkout": automatic.missing_checkout,
        "reason": "initial correction",
    }

    predecessor = attendance_correction_service.correct(
        db_session,
        scope=organization_scope(),
        case_id=case.id,
        if_match=attendance_correction_service.case_etag(db_session, case.id),
        snapshot={**snapshot, "replacement_presence_state": "completed"},
        actor=actor,
    )
    current = attendance_correction_service.correct(
        db_session,
        scope=organization_scope(),
        case_id=case.id,
        if_match=attendance_correction_service.case_etag(db_session, case.id),
        snapshot={
            **snapshot,
            "replacement_presence_state": "on_duty",
            "reason": "replacement correction",
        },
        actor=actor,
    )

    attendance_correction_service.revoke(
        db_session,
        scope=organization_scope(),
        case_id=case.id,
        adjustment_id=current.id,
        reason="Replacement correction was wrong",
        if_match=attendance_correction_service.case_etag(db_session, case.id),
        actor=actor,
    )
    assert (
        attendance_correction_service.active_corrections(db_session, [case.id])[case.id].id
        == predecessor.id
    )
