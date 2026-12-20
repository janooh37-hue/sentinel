import json
from datetime import UTC, date, datetime, time, timedelta

import pytest
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.api.errors import AppError
from app.core import clock
from app.db.models import AppSetting, Employee
from app.db.workforce_models import (
    AttendanceCase,
    AttendanceEvaluation,
    AttendanceProviderPerson,
    AttendancePunch,
    AttendancePunchAssignment,
    AttendanceSyncState,
    DutyCover,
    WorkAttendancePolicy,
    WorkCrew,
    WorkCrewMembership,
    WorkCrewSchedule,
    WorkRotationPattern,
    WorkRotationStep,
    WorkShiftDefinition,
    WorkShiftOccurrence,
)
from app.schemas.workforce import WorkforceConfiguration
from app.services import (
    attendance_correction_service,
    attendance_punch_service,
    scheduler_service,
    settings_service,
    workforce_company_stats_service,
)
from app.services import (
    attendance_evaluation_service as evaluation,
)
from app.services import (
    workforce_dashboard_service as dashboard,
)
from app.services import (
    workforce_read_service as reads,
)
from app.services import (
    workforce_schedule_service as roster,
)
from app.services.workforce_access_service import organization_scope
from app.services.workforce_scope_service import WorkforceScope, WorkforceScopeEntry
from app.services.workforce_seed_service import OFFICE_CREW_CODE, SHIFT_OFFICE
from tests.conftest import make_user
from tests.factories.attendance import add_punch, local, utc_naive
from tests.test_duty_cover_lifecycle import _BASE, _client, _duty

DAY = date(2026, 8, 17)
ONE_DAY = timedelta(days=1)
ORG = organization_scope()
HOME = WorkforceScope(
    entries=(WorkforceScopeEntry(scope_kind="duty_post", duty_unit="Home", duty_post="Gate A"),)
)
HOST = WorkforceScope(
    entries=(WorkforceScopeEntry(scope_kind="duty_post", duty_unit="Host", duty_post="Gate B"),)
)
OTHER = WorkforceScope(entries=(WorkforceScopeEntry(scope_kind="duty_unit", duty_unit="Other"),))


def at(day: int, hour: int, minute: int = 0) -> datetime:
    return utc_naive(local(DAY + day * ONE_DAY, time(hour, minute)))


class Pilot:
    def __init__(self, db: Session) -> None:
        self.db = db
        self.actor = make_user(db, role="admin", email="duty-cover-hours@test.example")
        self.employee = Employee(
            id="G-COVER-HOURS",
            name_en="Cover Officer",
            name_ar="ضابط المناوبة",
            status="Loaned",
            department="Operations",
            duty_unit="Home",
            duty_post="Gate A",
        )
        db.add(self.employee)
        db.flush()
        self.person = AttendanceProviderPerson(
            provider="biotime",
            external_person_id="COVER-01",
            employee_id=self.employee.id,
            mapping_state="verified",
            verified_at=at(-3, 8),
            verified_by_user_id=self.actor.id,
            active=True,
            first_seen_at=at(-3, 8),
            last_seen_at=at(5, 8),
        )
        db.add_all(
            (
                self.person,
                WorkAttendancePolicy(
                    grace_minutes=10,
                    absence_after_minutes=30,
                    early_exit_grace_minutes=10,
                    match_before_minutes=30,
                    match_after_minutes=30,
                    require_checkout=True,
                    effective_from=DAY - timedelta(days=20),
                    created_by_user_id=self.actor.id,
                    approved_at=at(-3, 8),
                    approved_by_user_id=self.actor.id,
                ),
                AttendanceSyncState(provider="biotime", stream="punches", fresh_through=at(5, 8)),
            )
        )
        db.flush()
        settings_service.update_workforce_configuration(
            db,
            WorkforceConfiguration(
                integration_enabled=True,
                sync_interval_minutes=10,
                stale_after_minutes=120,
                initial_backfill_start_at=at(-1, 0).replace(tzinfo=UTC),
                evaluation_start_at=at(-1, 0).replace(tzinfo=UTC),
                nationality_fold_min_count=3,
                excusing_record_kinds=["annual", "sick"],
                provider_person_retention_days=365,
                punch_retention_days=365,
                attendance_retention_days=365,
                duty_event_retention_days=365,
                audit_retention_days=365,
            ),
            actor=self.actor.email,
        )

    def crew(
        self,
        code: str,
        *,
        hour: int,
        cycle_days: int = 1,
        home: bool = False,
        shift_code: str | None = None,
    ) -> WorkCrew:
        db = self.db
        begins = at(-2, hour)
        crew = WorkCrew(code=code, name_en=code.title())
        pattern = WorkRotationPattern(
            code=f"{code}-pattern",
            name=code,
            cycle_minutes=1440 * cycle_days,
            timezone="Asia/Dubai",
        )
        shift = WorkShiftDefinition(
            code=shift_code or f"{code}_shift",
            start_local_time=time(hour),
            duration_minutes=480,
        )
        db.add_all((crew, pattern, shift))
        db.flush()
        db.add_all(
            (
                WorkRotationStep(
                    pattern_id=pattern.id, start_offset_minutes=0, shift_definition_id=shift.id
                ),
                WorkCrewSchedule(
                    crew_id=crew.id,
                    pattern_id=pattern.id,
                    anchor_at=begins,
                    effective_from=begins,
                    version=1,
                    created_by_user_id=self.actor.id,
                ),
            )
        )
        if home:
            db.add(
                WorkCrewMembership(
                    crew_id=crew.id,
                    employee_id=self.employee.id,
                    effective_from=begins,
                    created_by_user_id=self.actor.id,
                    updated_by_user_id=self.actor.id,
                )
            )
        db.flush()
        roster.generate_occurrences(
            db, scope=ORG, crew_id=crew.id, starts_at=at(-1, 0), ends_at=at(5, 0)
        )
        return crew

    def publish(self, until: datetime) -> dict[date, AttendanceCase]:
        cases = evaluation.materialize_scheduled_cases(
            self.db,
            employee_id=self.employee.id,
            evaluation_start_at=at(-1, 0),
            horizon=until,
            now=until,
        )
        return {case.operational_date: case for case in cases}

    def cover(
        self,
        start: datetime,
        end: datetime,
        *,
        mode: str = "replacement",
        whole: bool = False,
        requested: datetime | None = None,
        crew: WorkCrew | None = None,
    ) -> DutyCover:
        cover = DutyCover(
            employee_id=self.employee.id,
            mode=mode,
            whole_days=whole,
            starts_at=start,
            ends_at=end,
            requested_end_at=requested if requested is not None else end,
            home_department="Operations",
            home_unit="Home",
            home_post="Gate A",
            to_department="Operations",
            to_unit="Host",
            to_post="Gate B",
            crew_id=crew.id if crew else None,
        )
        self.db.add(cover)
        self.db.flush()
        return cover

    def punch(self, timestamp: datetime) -> AttendancePunch:
        return add_punch(
            self.db, provider_person=self.person, occurred_at=timestamp.replace(tzinfo=UTC)
        )

    def register(self, delta: int, scope: WorkforceScope = ORG) -> list[dict]:
        return reads.list_attendance_day(
            self.db, scope=scope, operational_date=DAY + delta * ONE_DAY
        )

    def snapshot(self, timestamp: datetime, scope: WorkforceScope = ORG) -> dict:
        return dashboard.get_workforce_snapshot(
            self.db,
            scope=scope,
            self_employee_id=None,
            include_aggregate=True,
            now=timestamp.replace(tzinfo=UTC),
        ).value


def test_partial_cover_keeps_single_duty_and_credits_actual_hours_at_each_post(
    db_session: Session,
) -> None:
    pilot = Pilot(db_session)
    pilot.crew("home", hour=8, home=True)
    published = pilot.publish(at(1, 17))
    case = published[DAY]
    earlier = published[DAY - ONE_DAY]
    earlier.duty_unit_snapshot, earlier.duty_post_snapshot = "Host", "Gate B"
    db_session.flush()
    pilot.punch(at(0, 9))  # Late, and there is no additional punch at either handover.
    cover = pilot.cover(at(0, 10), at(0, 14), mode="partial")
    evaluation.reconcile_duty_cover_cases(db_session, cover=cover, now=at(0, 11))
    evaluation.evaluate_case(db_session, case.id, evaluated_at=at(0, 11))

    assert pilot.snapshot(at(0, 11), HOME)["current_shift"]["scheduled"] == 0
    assert pilot.snapshot(at(0, 11), HOST)["current_shift"]["scheduled"] == 1
    assert pilot.snapshot(at(0, 14), HOME)["current_shift"]["scheduled"] == 1
    assert pilot.snapshot(at(0, 14), HOST)["current_shift"]["scheduled"] == 0
    assert pilot.snapshot(at(0, 11))["current_shift"]["scheduled"] == 1
    coverage = dashboard.get_coverage_children(
        db_session,
        scope=ORG,
        operational_date=DAY,
        parent_kind="department",
        department="Operations",
        now=at(0, 11).replace(tzinfo=UTC),
    )
    assert [(row["duty_unit"], row["scheduled"]) for row in coverage] == [("Host", 1)]
    assert dashboard.on_site_employee_ids_at_duty_path(
        db_session, duty_unit="Home", duty_post="Gate A", now=at(0, 9, 30)
    ) == {pilot.employee.id}
    assert (
        dashboard.on_site_employee_ids_at_duty_path(
            db_session, duty_unit="Home", duty_post="Gate A", now=at(0, 11)
        )
        == set()
    )
    assert (
        dashboard.on_site_employee_ids_at_duty_path(
            db_session, duty_unit="Host", duty_post="Gate B", now=at(0, 11)
        )
        == set()
    )

    pilot.punch(at(0, 16, 20))
    evaluation.evaluate_case(db_session, case.id, evaluated_at=at(0, 17))
    (row,) = pilot.register(0)
    assert row["case_id"] == case.id and row["punch_count"] == 2
    assert row["presence_state"] == "completed" and row["late_minutes"] == 60
    assert [
        (part["duty_post"], part["scheduled_hours"], part["credited_hours"])
        for part in row["duty_segments"]
    ] == [
        ("Gate A", 2, 1),
        ("Gate B", 4, 4),
        ("Gate A", 2, 2),
    ]
    (received,) = pilot.register(0, HOST)
    assert received["case_id"] == case.id and received["duty_post"] == "Gate B"
    assert [segment["duty_post"] for segment in received["duty_segments"]] == ["Gate B"]
    assert pilot.register(1, HOST) == []
    assert pilot.register(0, OTHER) == []
    review = reads.get_attendance_case_snapshot(db_session, scope=HOST, case_id=case.id)
    assert review.body["duty_post_snapshot"] == "Gate B"
    employee_days = reads.employee_attendance_range(
        db_session,
        scope=HOST,
        employee_id=pilot.employee.id,
        from_date=DAY - ONE_DAY,
        to_date=DAY + ONE_DAY,
    )
    assert [day["case_id"] for day in employee_days["days"]] == [case.id]
    assert employee_days["habits"] == []
    correction = attendance_correction_service.correct(
        db_session,
        scope=HOST,
        case_id=case.id,
        if_match=review.etag,
        actor=pilot.actor,
        snapshot={
            "replacement_presence_state": "absent",
            "replacement_first_in_at": None,
            "replacement_latest_in_at": None,
            "replacement_final_out_at": None,
            "replacement_late_minutes": None,
            "replacement_early_exit_minutes": None,
            "replacement_missing_checkout": False,
            "reason": "Rejected evidence after review",
        },
    )
    assert correction.attendance_case_id == case.id
    assert all(segment["credited_hours"] == 0 for segment in pilot.register(0)[0]["duty_segments"])


def test_org_next_shift_spans_contiguous_temporary_handovers(
    db_session: Session,
) -> None:
    pilot = Pilot(db_session)
    pilot.crew("home", hour=8, home=True)
    pilot.publish(at(1, 17))
    cover = pilot.cover(at(0, 10), at(0, 14), mode="partial")
    evaluation.reconcile_duty_cover_cases(db_session, cover=cover, now=at(0, 7))

    shift = pilot.snapshot(at(0, 7))["next_shift"]

    assert (shift["starts_at"], shift["ends_at"], shift["scheduled"]) == (
        at(0, 8),
        at(0, 16),
        1,
    )


def test_next_shift_keeps_incoming_partial_assignment_for_receiving_scope(
    db_session: Session,
) -> None:
    pilot = Pilot(db_session)
    pilot.crew("home", hour=8, home=True)
    pilot.publish(at(1, 17))
    cover = pilot.cover(at(0, 10), at(0, 14), mode="partial")
    evaluation.reconcile_duty_cover_cases(db_session, cover=cover, now=at(0, 9))

    snapshot = pilot.snapshot(at(0, 9), HOST)

    assert snapshot["current_shift"]["scheduled"] == 0
    assert (
        snapshot["next_shift"]["starts_at"],
        snapshot["next_shift"]["ends_at"],
        snapshot["next_shift"]["scheduled"],
    ) == (at(0, 10), at(0, 14), 1)


@pytest.mark.parametrize("membership", ["none", "future", "incoming_tomorrow"])
def test_scoped_next_shift_is_not_displaced_by_256_earlier_unrelated_occurrences(
    db_session: Session,
    membership: str,
) -> None:
    pilot = Pilot(db_session)
    pilot.crew("home", hour=8, home=True)
    home_schedule = db_session.scalar(select(WorkCrewSchedule))
    shift = db_session.scalar(select(WorkShiftDefinition))
    assert home_schedule is not None and shift is not None
    noise = WorkCrew(code="noise", name_en="Noise", name_ar="ضجيج")
    db_session.add(noise)
    db_session.flush()
    noise_schedule = WorkCrewSchedule(
        crew_id=noise.id,
        pattern_id=home_schedule.pattern_id,
        anchor_at=home_schedule.anchor_at,
        effective_from=home_schedule.effective_from,
        version=1,
        created_by_user_id=pilot.actor.id,
    )
    db_session.add(noise_schedule)
    if membership == "incoming_tomorrow":
        other = Employee(
            id="G-NOISE",
            name_en="Future visitor",
            status="Active",
            department="Operations",
            duty_unit="Host",
            duty_post="Gate B",
        )
        db_session.add(other)
        db_session.flush()
        db_session.add(
            WorkCrewMembership(
                crew_id=noise.id,
                employee_id=other.id,
                effective_from=at(-1, 0),
                created_by_user_id=pilot.actor.id,
                updated_by_user_id=pilot.actor.id,
            )
        )
        db_session.add(
            DutyCover(
                employee_id=other.id,
                mode="partial",
                whole_days=False,
                starts_at=at(1, 8),
                ends_at=at(1, 12),
                requested_end_at=at(1, 12),
                home_department="Operations",
                home_unit="Host",
                home_post="Gate B",
                to_department="Operations",
                to_unit="Home",
                to_post="Gate A",
            )
        )
    if membership == "future":
        home_member = db_session.scalar(select(WorkCrewMembership))
        assert home_member is not None
        home_member.effective_to = at(1, 8)
        db_session.add(
            WorkCrewMembership(
                crew_id=noise.id,
                employee_id=pilot.employee.id,
                effective_from=at(1, 8),
                created_by_user_id=pilot.actor.id,
                updated_by_user_id=pilot.actor.id,
            )
        )
    db_session.flush()
    start = at(0, 7)
    db_session.add_all(
        WorkShiftOccurrence(
            crew_id=noise.id,
            crew_schedule_id=noise_schedule.id,
            shift_definition_id=shift.id,
            starts_at=start + timedelta(seconds=index + 1),
            ends_at=start + timedelta(seconds=index + 1, hours=1),
            operational_date=DAY,
            pattern_code_snapshot="noise",
            crew_schedule_version_snapshot=noise_schedule.version,
            source_anchor_at=noise_schedule.anchor_at,
        )
        for index in range(256)
    )
    db_session.flush()

    payload = pilot.snapshot(at(0, 7), HOME)["next_shift"]

    assert (payload["starts_at"], payload["ends_at"], payload["scheduled"]) == (
        at(0, 8),
        at(0, 16),
        1,
    )


def test_current_office_holiday_does_not_project_duty_after_a_partial_cover(
    db_session: Session,
) -> None:
    pilot = Pilot(db_session)
    db_session.add(
        AppSetting(
            key="office_holidays.2026",
            value=json.dumps(
                {DAY.isoformat(): {"en": "Site closure", "ar": "إغلاق الموقع"}},
                ensure_ascii=False,
            ),
        )
    )
    pilot.crew(OFFICE_CREW_CODE, hour=8, home=True, shift_code=SHIFT_OFFICE)
    cover = pilot.cover(at(0, 10), at(0, 14), mode="partial")
    evaluation.reconcile_duty_cover_cases(db_session, cover=cover, now=at(0, 11))

    payload = pilot.snapshot(at(0, 11), HOME)["next_shift"]

    assert (payload["starts_at"], payload["ends_at"], payload["scheduled"]) == (
        at(1, 8),
        at(1, 16),
        1,
    )


def test_replacement_suppresses_disjoint_home_duty_and_receiving_rest_preserves_overnight(
    db_session: Session,
) -> None:
    pilot = Pilot(db_session)
    home_crew = pilot.crew("home", hour=8, home=True)
    receiving = pilot.crew("host", hour=22, cycle_days=2)
    home_cases = pilot.publish(at(3, 17))
    old_home = home_cases[DAY]
    old_punch = pilot.punch(at(0, 8))
    old_punch.direction = "in"
    db_session.flush()
    original = attendance_punch_service.resolve_assignment(
        db_session, punch_id=old_punch.id, now=at(0, 9)
    )
    assert original is not None and original.attendance_case_id == old_home.id
    cover = pilot.cover(at(0, 0), at(3, 6), crew=receiving, whole=True, requested=at(3, 0))
    evaluation.reconcile_duty_cover_cases(db_session, cover=cover, now=at(0, 9))

    (night,) = pilot.register(0)
    assert (night["scheduled_start_at"], night["scheduled_end_at"], night["duty_post"]) == (
        at(0, 22),
        at(1, 6),
        "Gate B",
    )
    assert night["punch_count"] == 0
    assert db_session.get(AttendancePunchAssignment, old_punch.id) is None
    assert (
        pilot.register(0, HOME) == [] and pilot.register(0, HOST)[0]["case_id"] == night["case_id"]
    )
    assert reads.list_roster(db_session, scope=HOME, operational_date=DAY)[0]["cover_outgoing"]
    assert pilot.register(1) == []  # The host rests, even though the home crew works at 08:00.
    (resting,) = reads.list_roster(db_session, scope=HOME, operational_date=DAY + ONE_DAY)
    assert resting["cover_outgoing"] and resting["scheduled_start_at"] is None
    assert pilot.register(2)[0]["scheduled_end_at"] == at(3, 6)
    assert pilot.register(3)[0]["case_id"] == home_cases[DAY + 3 * ONE_DAY].id
    assert pilot.snapshot(at(0, 9))["next_shift"]["starts_at"] == at(0, 22)
    assert pilot.snapshot(at(0, 9), HOST)["next_shift"]["scheduled"] == 1
    assert pilot.snapshot(at(0, 9), HOST)["current_shift"]["scheduled"] == 0
    assert pilot.snapshot(at(0, 22), HOST)["current_shift"]["scheduled"] == 1
    assert pilot.snapshot(at(1, 6), HOST)["current_shift"]["scheduled"] == 0
    assert pilot.snapshot(at(0, 9), HOME)["next_shift"]["starts_at"] == at(3, 8)
    assert (
        roster.resolve_assignment(db_session, employee_id=pilot.employee.id, at=at(1, 10)).presence
        == "off"
    )
    assert (
        roster.resolve_assignment(db_session, employee_id=pilot.employee.id, at=at(3, 5, 59)).cover
        is cover
    )
    assert (
        roster.resolve_assignment(db_session, employee_id=pilot.employee.id, at=at(3, 6)).cover
        is None
    )
    for stamp in (at(0, 22), at(1, 6)):
        punch = pilot.punch(stamp)
        assignment = attendance_punch_service.resolve_assignment(
            db_session, punch_id=punch.id, now=at(1, 7)
        )
        assert assignment is not None and assignment.attendance_case_id == night["case_id"]
    assert pilot.register(0)[0]["duty_segments"][0]["credited_hours"] == 8
    assert (
        dashboard.on_site_employee_ids_at_duty_path(
            db_session, duty_unit="Host", duty_post="Gate B", now=at(0, 23)
        )
        == set()
    )
    with pytest.raises(AppError) as error:
        reads.get_attendance_case(db_session, scope=HOME, case_id=night["case_id"])
    assert error.value.http_status == 403
    assert db_session.scalar(select(WorkCrewMembership.crew_id)) == home_crew.id
    assert (pilot.employee.duty_unit, pilot.employee.duty_post, pilot.employee.status) == (
        "Home",
        "Gate A",
        "Loaned",
    )
    assert (
        db_session.scalar(
            select(func.count(AttendanceEvaluation.id)).where(
                AttendanceEvaluation.attendance_case_id == old_home.id
            )
        )
        == 1
    )
    stats = workforce_company_stats_service.company_attendance_stats(
        db_session,
        scope=ORG,
        from_date=DAY,
        to_date=DAY + 3 * ONE_DAY,
        now=at(4, 12).replace(tzinfo=UTC),
        duty_unit=None,
        limit=10,
    )
    assert {row["duty_unit"]: row["totals"]["duties_scheduled"] for row in stats["companies"]} == {
        "Home": 1,
        "Host": 2,
    }


def test_whole_day_partial_does_not_move_prior_night_and_carries_selected_last_night(
    db_session: Session,
) -> None:
    pilot = Pilot(db_session)
    pilot.crew("home", hour=22, home=True)
    pilot.publish(at(1, 23))
    cover = pilot.cover(at(0, 0), at(1, 6), mode="partial", whole=True, requested=at(1, 0))
    evaluation.reconcile_duty_cover_cases(db_session, cover=cover, now=at(0, 12))
    assert pilot.register(-1)[0]["duty_post"] == "Gate A"
    assert pilot.register(0, HOST)[0]["duty_segments"][0]["ends_at"] == at(1, 6)
    assert pilot.register(0, HOME) == []
    assert pilot.register(1)[0]["duty_post"] == "Gate A"
    assert (
        roster.resolve_assignment(db_session, employee_id=pilot.employee.id, at=at(0, 2)).cover
        is None
    )
    assert (
        roster.resolve_assignment(db_session, employee_id=pilot.employee.id, at=at(1, 5, 59)).cover
        is cover
    )
    assert (
        roster.resolve_assignment(db_session, employee_id=pilot.employee.id, at=at(1, 6)).cover
        is None
    )


def test_manual_extension_early_return_and_same_start_cancellation_restore_home(
    db_session: Session,
) -> None:
    pilot = Pilot(db_session)
    pilot.crew("home", hour=8, home=True)
    home = pilot.publish(at(1, 17))
    cover = pilot.cover(at(0, 17), at(0, 20))
    evaluation.reconcile_duty_cover_cases(db_session, cover=cover, now=at(0, 12))
    (manual,) = pilot.register(0)
    assert manual["scheduled_start_at"] == at(0, 17) and manual["shift_code"] == "duty_cover"
    previous = cover.ends_at
    cover.ends_at = cover.requested_end_at = at(1, 12)
    db_session.flush()
    evaluation.reconcile_duty_cover_cases(
        db_session, cover=cover, now=at(0, 16), previous_end_at=previous
    )
    assert pilot.register(0)[0]["scheduled_end_at"] == at(1, 12)
    assert pilot.register(1) == []

    previous = cover.ends_at
    cover.ends_at = at(0, 18)
    db_session.flush()
    evaluation.reconcile_duty_cover_cases(
        db_session, cover=cover, now=at(0, 18), previous_end_at=previous
    )
    assert [(row["case_id"], row["scheduled_end_at"]) for row in pilot.register(0)] == [
        (manual["case_id"], at(0, 18))
    ]
    assert pilot.register(1)[0]["case_id"] == home[DAY + ONE_DAY].id
    for stamp in (at(0, 17), at(0, 18, 20)):
        punch = pilot.punch(stamp)
        attendance_punch_service.resolve_assignment(db_session, punch_id=punch.id, now=at(0, 19))
    assert pilot.register(0)[0]["duty_segments"][0]["credited_hours"] == 1  # no overtime

    pending = pilot.cover(at(1, 8), at(1, 15))
    evaluation.reconcile_duty_cover_cases(db_session, cover=pending, now=at(1, 7))
    assert (
        pilot.register(1)[0]["case_id"] != home[DAY + ONE_DAY].id
    )  # same start, separate evidence
    pending.cancelled_at = at(1, 7, 30)
    db_session.flush()
    evaluation.reconcile_duty_cover_cases(
        db_session, cover=pending, now=pending.cancelled_at, previous_end_at=pending.ends_at
    )
    assert [row["case_id"] for row in pilot.register(1)] == [home[DAY + ONE_DAY].id]
    assert pilot.publish(at(1, 17)) == {}


@pytest.mark.parametrize("fresh_until", [16, 17])
def test_replacement_conflicts_with_worked_home_duty_before_case_materialization(
    api_db: Session,
    monkeypatch: pytest.MonkeyPatch,
    fresh_until: int,
) -> None:
    pilot = Pilot(api_db)
    pilot.crew("home", hour=8, home=True)
    pilot.punch(at(0, 8))
    pilot.punch(at(0, 16))
    stream = api_db.scalars(select(AttendanceSyncState)).one()
    stream.fresh_through = at(0, fresh_until)
    api_db.commit()
    assert api_db.scalar(select(func.count(AttendanceCase.id))) == 0
    monkeypatch.setattr(clock, "utcnow", lambda: at(0, 17))
    body = _duty(pilot.employee.id, start=f"{DAY}T18:00:00+04:00", end=f"{DAY}T22:00:00+04:00")
    response = _client(pilot.actor).post(_BASE, json=body)
    assert response.status_code == 409, response.text
    assert response.json()["error"]["code"] == "DUTY_COVER_HOME_ATTENDANCE_CONFLICT"
    api_db.expire_all()
    assert api_db.scalar(select(func.count(AttendanceCase.id))) == 0
    assert api_db.scalar(select(func.count(DutyCover.id))) == 0
    assert api_db.scalar(select(func.count(AttendancePunch.id))) == 2


def test_replacement_allows_unworked_home_duty_before_case_materialization(
    db_session: Session,
) -> None:
    pilot = Pilot(db_session)
    pilot.crew("home", hour=8, home=True)
    assert db_session.scalar(select(func.count(AttendanceCase.id))) == 0
    cover = pilot.cover(at(0, 18), at(0, 22))
    evaluation.reconcile_duty_cover_cases(db_session, cover=cover, now=at(0, 17))

    (receiving,) = pilot.register(0, HOST)
    assert (receiving["scheduled_start_at"], receiving["duty_post"]) == (at(0, 18), "Gate B")
    suppressed = list(
        db_session.scalars(select(AttendanceCase).where(AttendanceCase.cover_suppressed.is_(True)))
    )
    assert [(row.scheduled_start_at, row.scheduled_end_at) for row in suppressed] == [
        (at(0, 8), at(0, 16))
    ]


@pytest.mark.parametrize("evidence", ["completed", "reviewed", "punches_pending"])
def test_replacement_does_not_discard_confirmed_home_attendance(
    db_session: Session, evidence: str
) -> None:
    pilot = Pilot(db_session)
    pilot.crew("home", hour=8, home=True)
    home = pilot.publish(at(1, 17))
    extending = evidence == "reviewed"
    case = home[DAY + ONE_DAY] if extending else home[DAY]
    now = at(0, 17)
    cover = None
    if extending:
        cover = pilot.cover(at(0, 18), at(0, 22))
        evaluation.reconcile_duty_cover_cases(db_session, cover=cover, now=now)
        evaluation.evaluate_case(db_session, case.id, evaluated_at=now)
        attendance_correction_service.correct(
            db_session,
            scope=HOME,
            case_id=case.id,
            if_match=attendance_correction_service.case_etag(db_session, case.id),
            actor=pilot.actor,
            snapshot={
                "replacement_presence_state": "excused_leave",
                "replacement_first_in_at": None,
                "replacement_latest_in_at": None,
                "replacement_final_out_at": None,
                "replacement_late_minutes": None,
                "replacement_early_exit_minutes": None,
                "replacement_missing_checkout": False,
                "reason": "Confirmed excused duty",
            },
        )
    else:
        pilot.punch(at(0, 8))
        pilot.punch(at(0, 16))
        if evidence == "completed":
            verdict = evaluation.evaluate_case(db_session, case.id, evaluated_at=now)
            assert verdict is not None and verdict.presence_state == "completed"

    with pytest.raises(AppError) as error, db_session.begin_nested():
        if cover is None:
            cover = pilot.cover(at(0, 18), at(0, 22))
            evaluation.reconcile_duty_cover_cases(db_session, cover=cover, now=now)
        else:
            old_end = cover.ends_at
            cover.ends_at = cover.requested_end_at = at(1, 18)
            db_session.flush()
            evaluation.reconcile_duty_cover_cases(
                db_session, cover=cover, now=now, previous_end_at=old_end
            )
    assert (error.value.http_status, error.value.code) == (
        409,
        "DUTY_COVER_HOME_ATTENDANCE_CONFLICT",
    )
    assert [row["case_id"] for row in pilot.register(1 if extending else 0)] == [case.id]
    assert [row.ends_at for row in db_session.scalars(select(DutyCover))] == (
        [at(0, 22)] if extending else []
    )


def test_replacement_can_displace_an_unworked_disjoint_home_shift(db_session: Session) -> None:
    pilot = Pilot(db_session)
    pilot.crew("home", hour=8, home=True)
    home = pilot.publish(at(0, 17))[DAY]
    verdict = evaluation.evaluate_case(db_session, home.id, evaluated_at=at(0, 17))
    assert verdict is not None and verdict.presence_state == "absent"
    cover = pilot.cover(at(0, 18), at(0, 22))
    evaluation.reconcile_duty_cover_cases(db_session, cover=cover, now=at(0, 17))
    (receiving,) = pilot.register(0)
    assert receiving["scheduled_start_at"] == at(0, 18) and receiving["duty_post"] == "Gate B"


def test_unrostered_manual_cover_is_a_real_shift_not_a_day_of_fabricated_work(
    db_session: Session,
) -> None:
    pilot = Pilot(db_session)
    cover = pilot.cover(at(0, 9), at(0, 12))
    assert (
        scheduler_service._materialize_scheduled_cases(
            db_session, now=at(0, 18).replace(tzinfo=UTC)
        )
        == 1
    )
    (day,) = pilot.register(0, HOST)
    assert (day["scheduled_start_at"], day["scheduled_end_at"], day["punch_count"]) == (
        at(0, 9),
        at(0, 12),
        0,
    )
    assert db_session.get(AttendanceCase, day["case_id"]).duty_cover_id == cover.id
    assert day["duty_segments"][0]["credited_hours"] == 0
    assert (
        roster.resolve_assignment(db_session, employee_id=pilot.employee.id, at=at(0, 11)).presence
        == "scheduled"
    )
    assert (
        roster.resolve_assignment(db_session, employee_id=pilot.employee.id, at=at(0, 12)).presence
        != "scheduled"
    )
