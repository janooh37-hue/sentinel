"""Recording past Fridays: scans, penalties, dated groups and the employee calendar."""

from datetime import UTC, date, datetime, timedelta

import pytest
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.errors import ConflictError, ValidationFailedError
from app.config import OfficeHolidayName
from app.core.duty import OFFICE_UNIT
from app.db import models as m
from app.db.workforce_models import (
    AttendanceCase,
    AttendanceProviderPerson,
    AttendancePunch,
    AttendancePunchAssignment,
    AttendanceSyncState,
    DutyAssignmentEvent,
    DutyCover,
    WorkAttendancePolicy,
    WorkCrew,
    WorkCrewMembership,
)
from app.schemas.friday_duty import FridayGroupsWrite, FridayMemberWrite, FridayWeek, FridayWrite
from app.schemas.training import TrainingCourseCreate
from app.schemas.workforce import (
    OfficeHolidayCalendarWrite,
    OfficeHolidayChange,
    WorkforceConfiguration,
)
from app.services import (
    absence_service,
    attendance_correction_service,
    attendance_evaluation_service,
    friday_roster_attendance,
    office_holidays,
    scheduler_service,
    settings_service,
    training_service,
    workforce_read_service,
)
from app.services import friday_duty_service as service
from app.services.workforce_access_service import organization_scope
from app.services.workforce_scope_service import WorkforceScope, WorkforceScopeEntry
from tests.factories.attendance import add_punch

DAY = date(2026, 12, 11)  # Group A's Friday.
WEEK = timedelta(weeks=1)
NOW = datetime(2026, 12, 23, 8)
OWN, ABSENT, OTHER, REST = "G9200", "G9201", "G9202", "G9203"


def _at(day: date, hour: int, minute: int = 0) -> datetime:
    """A Dubai wall time as aware UTC."""
    return datetime(day.year, day.month, day.day, hour, minute, tzinfo=UTC) - timedelta(hours=4)


def _set_now(monkeypatch: pytest.MonkeyPatch, now: datetime) -> None:
    monkeypatch.setattr(service, "utcnow", lambda: now)
    monkeypatch.setattr(friday_roster_attendance, "utcnow", lambda: now)
    today = (now + timedelta(hours=4)).date()
    monkeypatch.setattr(service, "organization_today", lambda: today)
    monkeypatch.setattr(friday_roster_attendance, "organization_today", lambda: today)


@pytest.fixture
def people(
    db_session: Session, admin_user: m.User, monkeypatch: pytest.MonkeyPatch
) -> dict[str, AttendanceProviderPerson]:
    _set_now(monkeypatch, NOW)
    settings_service.update_workforce_configuration(
        db_session,
        WorkforceConfiguration(
            integration_enabled=False,
            sync_interval_minutes=10,
            stale_after_minutes=90,
            initial_backfill_start_at=datetime(2026, 8, 19, tzinfo=UTC),
            evaluation_start_at=datetime(2026, 8, 20, tzinfo=UTC),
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
    db_session.add(
        WorkAttendancePolicy(
            grace_minutes=30,
            absence_after_minutes=60,
            early_exit_grace_minutes=5,
            match_before_minutes=120,
            match_after_minutes=120,
            effective_from=date(2026, 8, 20),
            created_by_user_id=admin_user.id,
            approved_by_user_id=admin_user.id,
            approved_at=datetime(2026, 8, 20),
        )
    )
    db_session.add(AttendanceSyncState(provider="biotime", stream="punches", fresh_through=NOW))
    result = {}
    for index, employee_id in enumerate((OWN, ABSENT, OTHER, REST)):
        db_session.add(
            m.Employee(
                id=employee_id,
                name_en=f"Sample {index}",
                status="Active",
                duty_unit="الدوام الرسمي",
                duty_post="Sample post",
                department="Sample branch",
            )
        )
        db_session.add(
            m.FridayMember(
                employee_id=employee_id, group_code="A" if index < 2 else "B", ordinal=index
            )
        )
        db_session.flush()
        person = AttendanceProviderPerson(
            provider="biotime",
            external_person_id=employee_id,
            employee_id=employee_id,
            mapping_state="verified",
            verified_by_user_id=admin_user.id,
            verified_at=datetime(2026, 1, 1),
        )
        db_session.add(person)
        result[employee_id] = person
    db_session.flush()
    db_session.commit()
    return result


def _scan(db: Session, person: AttendanceProviderPerson, day: date, *times: tuple[int, int]):
    for hour, minute in times:
        add_punch(db, provider_person=person, occurred_at=_at(day, hour, minute))
    db.commit()


def _row(week: FridayWeek, employee_id: str):
    return next(row for row in week.rows if row.employee_id == employee_id)


def _save(db: Session, actor: m.User, week: FridayWeek, *, finalize: bool = True) -> FridayWeek:
    return service.save_week(
        db,
        actor,
        week.day,
        FridayWrite(token=week.token, rows=[row.edit for row in week.rows], finalize=finalize),
    )


def _regroup(db: Session, actor: m.User, day: date, employee_id: str, group: str | None):
    week = service.week(db, day, revise=True)
    return service.set_groups(
        db,
        actor,
        day,
        FridayGroupsWrite(
            token=week.token,
            members=[
                FridayMemberWrite(
                    employee_id=row.employee_id,
                    group=group if row.employee_id == employee_id else row.group,
                    branch=row.group_branch,
                )
                for row in week.rows
            ],
        ),
    )


def _calendar(db: Session, employee_id: str, day: date):
    return workforce_read_service.employee_attendance_range(
        db, scope=organization_scope(), employee_id=employee_id, from_date=day, to_date=day
    )


def _visible_cases(db: Session, day: date) -> set[str]:
    return set(
        db.scalars(
            select(AttendanceCase.employee_id).where(
                AttendanceCase.operational_date == day,
                AttendanceCase.cover_suppressed.is_(False),
            )
        )
    )


def test_recording_judges_everyone_who_was_due_or_came(db_session, admin_user, people):
    _scan(db_session, people[OWN], DAY, (7, 46), (11, 5))
    _scan(db_session, people[OTHER], DAY, (6, 58), (11, 36))
    week = service.week(db_session, DAY)
    assert week.recording and week.editable and week.state == "proposal"
    assert {row.employee_id: row.status for row in week.rows} == {
        OWN: "work",
        ABSENT: "work",
        OTHER: "work",
        REST: "off",
    }
    late = _row(week, OWN).attendance
    assert (late.first_in, late.final_out) == ("07:46", "11:05")
    assert (late.late_minutes, late.early_exit_minutes) == (16, 20)
    assert _row(week, ABSENT).attendance.state == "missing"
    # Coming without a stated reason earns nothing.
    assert _row(week, OTHER).edit.reason is None and not _row(week, OTHER).cover

    recorded = _save(db_session, admin_user, week)
    assert recorded.state == "final" and recorded.recording
    # The register's verdict matches what the manager saw before recording.
    for employee_id in (OWN, ABSENT, OTHER):
        assert _row(recorded, employee_id).attendance == _row(week, employee_id).attendance
    assert _visible_cases(db_session, DAY) == {OWN, ABSENT, OTHER}
    (day,) = _calendar(db_session, ABSENT, DAY)["days"]
    assert day["shift_code"] == "friday_duty" and day["presence_state"] == "absent"
    off = _calendar(db_session, REST, DAY)
    assert off["days"] == [] and off["friday_duty"][DAY].status == "off"
    assert service.week(db_session, DAY + 2 * WEEK).rows[2].status == "off"


def test_a_scan_outage_is_not_an_absence(db_session, admin_user, people):
    db_session.get(AttendanceSyncState, ("biotime", "punches")).fresh_through = _at(
        DAY, 8, 50
    ).replace(tzinfo=None)
    db_session.commit()
    week = service.week(db_session, DAY)
    assert _row(week, ABSENT).attendance.state == "pending"
    assert _row(_save(db_session, admin_user, week), ABSENT).attendance.state == "pending"


@pytest.mark.parametrize(
    ("reason", "next_two"), [("cover", ["rest", "rest"]), ("penalty", ["work", "off"])]
)
def test_only_cover_earns_two_fridays_off(
    db_session, admin_user, people, monkeypatch, reason, next_two
):
    _set_now(monkeypatch, datetime(2026, 12, 10, 6))
    week = service.week(db_session, DAY)
    edit = _row(week, OTHER).edit
    edit.working, edit.reason = True, reason
    issued = _save(db_session, admin_user, week)
    assert _row(issued, OTHER).status == "work" and _row(issued, OTHER).edit.reason == reason
    # A penalty leaves the person on their own group's Friday.
    assert [
        _row(service.week(db_session, DAY + n * WEEK), OTHER).status for n in (1, 2)
    ] == next_two


def test_taking_someone_off_a_recorded_friday_hides_their_case_until_restored(
    db_session, admin_user, people
):
    _scan(db_session, people[OWN], DAY, (6, 55), (11, 32))
    _save(db_session, admin_user, service.week(db_session, DAY))
    before = db_session.scalar(
        select(AttendanceCase.id).where(AttendanceCase.employee_id == ABSENT)
    )

    revision = service.week(db_session, DAY, revise=True)
    _row(revision, ABSENT).edit.working = False
    corrected = _save(db_session, admin_user, revision)
    assert corrected.revision == 2 and _visible_cases(db_session, DAY) == {OWN}
    assert _calendar(db_session, ABSENT, DAY)["friday_duty"][DAY].status == "off"
    now = NOW.replace(tzinfo=UTC)
    scheduler_service._materialize_scheduled_cases(db_session, now=now)
    attendance_evaluation_service.materialize_scheduled_cases(
        db_session, employee_id=ABSENT, horizon=now, now=now
    )
    assert _visible_cases(db_session, DAY) == {OWN}

    revision = service.week(db_session, DAY, revise=True)
    _row(revision, ABSENT).edit.working = None
    restored = _save(db_session, admin_user, revision)
    assert _row(restored, ABSENT).attendance.state == "missing"
    assert _visible_cases(db_session, DAY) == {OWN, ABSENT}
    assert before == db_session.scalar(
        select(AttendanceCase.id).where(AttendanceCase.employee_id == ABSENT)
    )


def test_taking_someone_off_a_friday_withdraws_their_missed_course_day(
    db_session, admin_user, people
):
    created = training_service.create(
        db_session,
        admin_user,
        TrainingCourseCreate(
            kind="general", name="First aid", start_date=DAY, end_date=DAY, employee_ids=[ABSENT]
        ),
    )
    row = training_service.read(db_session, created.course_id).enrolments[0]
    training_service.set_missed_days(db_session, admin_user, row.id, [DAY])
    _scan(db_session, people[OWN], DAY, (6, 55), (11, 32))
    _save(db_session, admin_user, service.week(db_session, DAY))

    def absences() -> list[date]:
        return [item.date for item in absence_service.list_for_employee(db_session, ABSENT)]

    assert absences() == [DAY]
    for working, expected in ((False, []), (None, [DAY])):
        revision = service.week(db_session, DAY, revise=True)
        _row(revision, ABSENT).edit.working = working
        _save(db_session, admin_user, revision)
        assert absences() == expected


def test_correcting_a_recorded_friday_keeps_people_who_moved_or_left(
    db_session, admin_user, people
):
    _scan(db_session, people[OWN], DAY, (6, 55), (11, 32))
    _save(db_session, admin_user, service.week(db_session, DAY))
    db_session.get(m.Employee, OWN).duty_unit = "السرية الأولى"
    absent = db_session.get(m.Employee, ABSENT)
    absent.status, absent.end_date = "Resigned", DAY + timedelta(days=3)
    db_session.commit()
    revision = service.week(db_session, DAY, revise=True)
    assert not revision.removed_ids
    _save(db_session, admin_user, revision)
    assert _visible_cases(db_session, DAY) == {OWN, ABSENT}


def test_a_group_move_never_changes_earlier_fridays(db_session, admin_user, people):
    _regroup(db_session, admin_user, DAY, OWN, "B")
    assert _row(service.week(db_session, DAY - WEEK * 2), OWN).group == "A"
    assert _row(service.week(db_session, DAY), OWN).group == "B"
    # A correction further back keeps the later move and its history consistent.
    _regroup(db_session, admin_user, DAY - 3 * WEEK, OWN, None)
    history = _row(service.week(db_session, DAY, revise=True), OWN).group_history
    assert [(move.from_group, move.to_group, move.day) for move in history] == [
        (None, "B", DAY),
        ("A", None, DAY - 3 * WEEK),
    ]
    assert _row(service.week(db_session, DAY - WEEK * 2), OWN).group is None
    assert db_session.get(m.FridayMember, OWN).group_code == "B"
    # Undoing the move restores the person's previous group from that Friday on.
    _regroup(db_session, admin_user, DAY - 3 * WEEK, OWN, "A")
    _regroup(db_session, admin_user, DAY, OWN, "A")
    assert db_session.scalars(select(m.FridayGroupChange)).all() == []
    assert db_session.get(m.FridayMember, OWN).group_code == "A"


def test_closed_fridays_cannot_be_recorded(db_session, admin_user, people, monkeypatch):
    holiday = service.week(db_session, date(2026, 8, 28))
    assert holiday.holiday and not holiday.editable and not holiday.recording
    with pytest.raises(ConflictError):
        _save(db_session, admin_user, holiday)
    db_session.rollback()
    assert not service.week(db_session, service.FIRST_RECORDED - WEEK).editable
    _set_now(monkeypatch, _at(DAY, 9).replace(tzinfo=None))
    assert not service.week(db_session, DAY).editable


def test_a_scan_outranks_rest_but_not_leave(db_session, admin_user, people):
    first = service.week(db_session, DAY)
    edit = _row(first, OTHER).edit
    edit.working, edit.reason = True, "cover"
    _save(db_session, admin_user, first)
    assert _row(service.week(db_session, DAY + WEEK), OTHER).status == "rest"
    _scan(db_session, people[OTHER], DAY + WEEK, (7, 0), (11, 30))
    assert _row(service.week(db_session, DAY + WEEK), OTHER).status == "work"
    db_session.add(
        m.Leave(
            employee_id=OTHER, leave_type="Sick Leave", start_date=DAY + WEEK, end_date=DAY + WEEK
        )
    )
    db_session.commit()
    week = service.week(db_session, DAY + WEEK)
    assert _row(week, OTHER).status == "leave"
    _row(week, OTHER).edit.working = True
    with pytest.raises(ValidationFailedError):
        _save(db_session, admin_user, week)


def test_an_unissued_plan_never_covers_the_recorded_friday(
    db_session, admin_user, people, monkeypatch
):
    _set_now(monkeypatch, datetime(2026, 12, 10, 6))
    _save(db_session, admin_user, service.week(db_session, DAY))
    revision = service.week(db_session, DAY, revise=True)
    _row(revision, OWN).edit.working = False
    _save(db_session, admin_user, revision, finalize=False)
    _set_now(monkeypatch, NOW)
    assert service.week(db_session, DAY).state == "final"
    assert _row(service.week(db_session, DAY, revise=True), OWN).status == "work"


def test_fridays_before_attendance_began_show_scans_without_a_case(db_session, admin_user, people):
    early = date(2026, 5, 15)
    _scan(db_session, people[OWN], early, (7, 10), (11, 31))
    week = service.week(db_session, early)
    assert week.group == "A"
    _save(db_session, admin_user, week)
    assert _visible_cases(db_session, early) == set()
    friday = _calendar(db_session, OWN, early)["friday_duty"][early]
    assert friday.attendance.state == "present" and friday.attendance.first_in == "07:10"


def test_only_managers_read_scan_times_and_past_fridays_are_listed(db_session, admin_user, people):
    overview = service.overview(db_session, DAY, DAY + WEEK)
    assert [(week.state, week.recording) for week in overview.weeks] == [("proposal", True)] * 2
    assert overview.assignments == []
    assert service.overview(db_session, DAY, DAY, issued_only=True).weeks == []
    _scan(db_session, people[OWN], DAY, (6, 55), (11, 32))
    _save(db_session, admin_user, service.week(db_session, DAY))
    assert all(row.attendance is None for row in service.issued(db_session, DAY).rows)
    stored = db_session.scalars(select(m.FridayEntry)).all()
    assert all("attendance" not in entry.snapshot for entry in stored)


def test_calendar_offers_only_leaves_with_a_readable_paper(db_session, admin_user, people):
    with_paper = m.Leave(
        employee_id=OWN,
        leave_type="Sick Leave",
        start_date=DAY,
        end_date=DAY,
        certificate_path="certificates/sample.pdf",
    )
    db_session.add_all(
        [
            with_paper,
            m.Leave(employee_id=ABSENT, leave_type="Annual Leave", start_date=DAY, end_date=DAY),
        ]
    )
    db_session.commit()

    def papers(employee_id: str, *, leaves: bool = True):
        return workforce_read_service.employee_attendance_range(
            db_session,
            scope=organization_scope(),
            employee_id=employee_id,
            from_date=DAY,
            to_date=DAY,
            include_calendar_leaves=leaves,
            paper_reader=admin_user,
        )["leave_papers"]

    assert papers(OWN) == {DAY: [with_paper.id]}
    assert papers(OWN, leaves=False) == {}
    assert papers(ABSENT) == {}


def _posting(db: Session, employee_id: str, start: datetime, end: datetime, **extra) -> DutyCover:
    start, end = start.replace(tzinfo=None), end.replace(tzinfo=None)
    cover = DutyCover(
        employee_id=employee_id,
        mode="replacement",
        whole_days=False,
        starts_at=start,
        ends_at=end,
        requested_end_at=end,
        to_unit="Gate B",
        **extra,
    )
    db.add(cover)
    db.commit()
    return cover


def _tick(db: Session) -> None:
    scheduler_service._materialize_scheduled_cases(db, now=NOW.replace(tzinfo=UTC))
    db.commit()


@pytest.mark.parametrize("day", [DAY, date(2026, 5, 15)])
def test_a_reader_outside_the_office_never_sees_its_fridays(db_session, admin_user, people, day):
    _scan(db_session, people[OWN], day, (7, 46), (11, 5))
    _save(db_session, admin_user, service.week(db_session, day))
    employee = db_session.get(m.Employee, OWN)
    employee.duty_unit, employee.department = "Unit X", "Dept X"
    db_session.commit()
    scope = WorkforceScope(
        entries=(
            WorkforceScopeEntry(scope_kind="duty_unit", department="Dept X", duty_unit="Unit X"),
        )
    )
    calendar = workforce_read_service.employee_attendance_range(
        db_session, scope=scope, employee_id=OWN, from_date=day, to_date=day
    )
    assert calendar["days"] == [] and calendar["friday_duty"] == {}


@pytest.mark.parametrize("day", [DAY, date(2026, 5, 15)])
def test_correcting_one_person_never_drops_another_whose_scan_is_gone(
    db_session, admin_user, people, day
):
    _scan(db_session, people[OTHER], day, (6, 58), (11, 36))
    week = service.week(db_session, day)
    _row(week, OTHER).edit.reason = "cover"
    _save(db_session, admin_user, week)
    people[OTHER].active = False
    db_session.commit()
    for case_id in db_session.scalars(
        select(AttendanceCase.id).where(AttendanceCase.employee_id == OTHER)
    ).all():
        attendance_evaluation_service.evaluate_case(
            db_session, case_id, evaluated_at=NOW.replace(tzinfo=UTC)
        )
    revision = service.week(db_session, day, revise=True)
    _row(revision, ABSENT).edit.working = False
    corrected = _save(db_session, admin_user, revision)
    assert _row(corrected, OTHER).status == "work" and _row(corrected, OTHER).cover
    assert _row(service.week(db_session, day + WEEK), OTHER).status == "rest"


def test_later_cover_does_not_erase_a_recorded_absence(db_session, admin_user, people):
    _save(db_session, admin_user, service.week(db_session, DAY))
    _save(db_session, admin_user, service.week(db_session, DAY + WEEK))
    revision = service.week(db_session, DAY, revise=True)
    edit = _row(revision, OTHER).edit
    edit.working, edit.reason = True, "cover"
    _save(db_session, admin_user, revision)
    revision = service.week(db_session, DAY + WEEK, revise=True)
    assert _row(_save(db_session, admin_user, revision), OTHER).attendance.state == "missing"
    assert OTHER in _visible_cases(db_session, DAY + WEEK)


def test_an_old_draft_never_brings_back_people_who_left(
    db_session, admin_user, people, monkeypatch
):
    _set_now(monkeypatch, datetime(2026, 12, 1, 6))
    _save(db_session, admin_user, service.week(db_session, DAY), finalize=False)
    absent = db_session.get(m.Employee, ABSENT)
    absent.status, absent.end_date = "Resigned", date(2026, 12, 5)
    db_session.get(m.Employee, OWN).duty_unit = "Other unit"
    db_session.commit()
    _set_now(monkeypatch, NOW)
    assert [row.employee_id for row in service.week(db_session, DAY).rows] == [OTHER, REST]


def test_a_finished_friday_lists_whoever_was_in_the_office_then(db_session, admin_user, people):
    _scan(db_session, people[OWN], DAY, (6, 58), (11, 36))
    own = db_session.get(m.Employee, OWN)
    own.status, own.end_date = "Resigned", DAY + timedelta(days=4)
    db_session.get(m.Employee, ABSENT).duty_unit = "Other unit"
    for employee_id, before, after in (
        (ABSENT, OFFICE_UNIT, "Other unit"),
        (REST, "Other unit", OFFICE_UNIT),
    ):
        db_session.add(
            DutyAssignmentEvent(
                employee_id=employee_id,
                event_type="transfer",
                from_unit=before,
                to_unit=after,
                effective_at=datetime(2026, 12, 15),
                actor_user_id=admin_user.id,
            )
        )
    db_session.commit()
    week = service.week(db_session, DAY)
    assert [row.employee_id for row in week.rows] == [OWN, ABSENT, OTHER]
    recorded = _save(db_session, admin_user, week)
    assert _row(recorded, OWN).attendance.state == "present"
    # The next Friday follows today's office.
    upcoming = service.week(db_session, DAY + 2 * WEEK)
    assert [row.employee_id for row in upcoming.rows] == [OTHER, REST]


@pytest.mark.parametrize("crew_code", ["crew_1", "office"])
def test_female_staff_who_left_owe_a_past_friday_only_from_the_office_crew(
    db_session, admin_user, people, crew_code
):
    women = "العنصر النسائي"
    crew = db_session.scalar(select(WorkCrew).where(WorkCrew.code == crew_code))
    if crew is None:
        crew = WorkCrew(code=crew_code, name_en=crew_code, name_ar=crew_code)
        db_session.add(crew)
        db_session.flush()
    db_session.query(WorkCrewMembership).filter_by(employee_id=OWN).delete()
    db_session.add_all(
        [
            WorkCrewMembership(
                employee_id=OWN,
                crew_id=crew.id,
                effective_from=datetime(2026, 1, 1),
                created_by_user_id=admin_user.id,
                updated_by_user_id=admin_user.id,
            ),
            DutyAssignmentEvent(
                employee_id=OWN,
                event_type="transfer",
                from_unit=women,
                to_unit="السرية الأولى",
                effective_at=datetime(2026, 12, 15),
                actor_user_id=admin_user.id,
            ),
        ]
    )
    db_session.get(m.Employee, OWN).duty_unit = "السرية الأولى"
    db_session.commit()
    listed = OWN in [row.employee_id for row in service.week(db_session, DAY).rows]
    assert listed is (crew_code == "office")


def test_a_replacement_posting_is_flagged_instead_of_blocking_the_friday(
    db_session, admin_user, people
):
    cover = _posting(db_session, OWN, _at(DAY, 7), _at(DAY, 15))
    _tick(db_session)
    week = service.week(db_session, DAY)
    assert _row(week, OWN).status == "off" and "assignment" in _row(week, OWN).changes
    _save(db_session, admin_user, week)
    cover.cancelled_at = NOW
    db_session.commit()
    now = NOW.replace(tzinfo=UTC)
    attendance_evaluation_service.materialize_scheduled_cases(
        db_session, employee_id=OWN, horizon=now, now=now
    )
    db_session.commit()
    recorded = _save(db_session, admin_user, service.week(db_session, DAY, revise=True))
    assert _row(recorded, OWN).attendance.state == "missing"
    assert OWN in _visible_cases(db_session, DAY)


def test_a_posting_after_issue_is_not_an_absence(db_session, admin_user, people, monkeypatch):
    _set_now(monkeypatch, datetime(2026, 12, 10, 6))
    _save(db_session, admin_user, service.week(db_session, DAY))
    crew = WorkCrew(code="resting", name_en="Resting", name_ar="Resting")
    db_session.add(crew)
    db_session.flush()
    _posting(db_session, OWN, _at(DAY, 0), _at(DAY, 23), crew_id=crew.id)
    _set_now(monkeypatch, NOW)
    _tick(db_session)
    calendar = _calendar(db_session, OWN, DAY)
    assert calendar["days"] == [] and calendar["friday_duty"] == {}
    assert _row(service.week(db_session, DAY), OWN).attendance is None


def test_leave_entered_later_excuses_a_friday_without_a_case(db_session, admin_user, people):
    early = date(2026, 5, 15)
    _save(db_session, admin_user, service.week(db_session, early))
    db_session.add(
        m.Leave(employee_id=OWN, leave_type="Sick Leave", start_date=early, end_date=early)
    )
    db_session.commit()
    assert _calendar(db_session, OWN, early)["friday_duty"][early].attendance.state == "leave"
    assert _row(service.week(db_session, early), OWN).attendance.state == "leave"


def test_cover_issued_before_reasons_existed_keeps_its_rest(
    db_session, admin_user, people, monkeypatch
):
    _set_now(monkeypatch, datetime(2026, 12, 10, 6))
    week = service.week(db_session, DAY)
    _row(week, OTHER).edit.working = True
    _save(db_session, admin_user, week)
    entry = db_session.scalar(select(m.FridayEntry).where(m.FridayEntry.employee_id == OTHER))
    edit = {key: value for key, value in entry.snapshot["edit"].items() if key != "reason"}
    entry.snapshot = {
        **{key: value for key, value in entry.snapshot.items() if key != "on_record"},
        "edit": edit,
    }
    _scan(db_session, people[OTHER], DAY, (6, 58), (11, 36))
    _set_now(monkeypatch, NOW)
    corrected = _save(db_session, admin_user, service.week(db_session, DAY, revise=True))
    assert _row(corrected, OTHER).cover
    assert _row(service.week(db_session, DAY + WEEK), OTHER).status == "rest"


def test_leavers_get_a_case_and_stay_off_later_fridays(db_session, admin_user, people):
    _scan(db_session, people[OWN], DAY, (6, 58), (11, 36))
    own = db_session.get(m.Employee, OWN)
    own.status, own.end_date = "Resigned", DAY + timedelta(days=4)
    db_session.commit()
    _save(db_session, admin_user, service.week(db_session, DAY))
    (day,) = _calendar(db_session, OWN, DAY)["days"]
    assert day["presence_state"] == "completed"
    db_session.get(m.Employee, ABSENT).duty_unit = "Other unit"
    db_session.commit()
    overview = service.overview(db_session, DAY, DAY + 2 * WEEK)
    assert {row.employee_id for row in overview.assignments if row.day == DAY + 2 * WEEK} == {
        OTHER,
        REST,
    }


def test_an_unassigned_scanner_is_recorded_without_joining_a_group(db_session, admin_user, people):
    db_session.delete(db_session.get(m.FridayMember, OTHER))
    db_session.commit()
    _scan(db_session, people[OTHER], DAY, (6, 58), (11, 36))
    week = service.week(db_session, DAY)
    assert _row(week, OTHER).status == "work" and _row(week, OTHER).group is None
    _row(week, OTHER).edit.reason = "penalty"
    recorded = _save(db_session, admin_user, week)
    assert _row(recorded, OTHER).edit.reason == "penalty"
    assert _row(service.week(db_session, DAY + 2 * WEEK), OTHER).status == "unassigned"


def test_a_departure_waits_for_complete_scans(db_session, admin_user, people):
    _scan(db_session, people[OWN], DAY, (6, 55), (8, 30))
    db_session.get(AttendanceSyncState, ("biotime", "punches")).fresh_through = _at(DAY, 9).replace(
        tzinfo=None
    )
    db_session.commit()
    before = _row(service.week(db_session, DAY), OWN).attendance
    assert before.first_in == "06:55" and before.final_out is None
    assert before.early_exit_minutes == 0
    recorded = _save(db_session, admin_user, service.week(db_session, DAY))
    assert _row(recorded, OWN).attendance.early_exit_minutes == 0


def test_a_corrected_arrival_within_grace_is_not_late(db_session, admin_user, people):
    _save(db_session, admin_user, service.week(db_session, DAY))
    case_id = db_session.scalar(select(AttendanceCase.id).where(AttendanceCase.employee_id == OWN))
    attendance_correction_service.correct(
        db_session,
        scope=organization_scope(),
        case_id=case_id,
        snapshot={
            "replacement_presence_state": "completed",
            "replacement_first_in_at": _at(DAY, 7, 5),
            "replacement_latest_in_at": _at(DAY, 7, 5),
            "replacement_final_out_at": _at(DAY, 11, 30),
            "replacement_late_minutes": 5,
            "replacement_early_exit_minutes": 0,
            "replacement_missing_checkout": False,
            "reason": "Terminal was down",
        },
        if_match=attendance_correction_service.case_etag(db_session, case_id),
        actor=admin_user,
    )
    db_session.commit()
    reading = _row(service.week(db_session, DAY), OWN).attendance
    assert (reading.first_in, reading.late_minutes) == ("07:05", 0)


def test_a_correction_keeps_where_a_transferred_person_worked(db_session, admin_user, people):
    _save(db_session, admin_user, service.week(db_session, DAY))
    own = db_session.get(m.Employee, OWN)
    own.duty_unit, own.department, own.duty_post = "Unit X", "Dept X", "Post X"
    db_session.commit()
    revision = service.week(db_session, DAY, revise=True)
    _row(revision, ABSENT).edit.working = False
    row = _row(_save(db_session, admin_user, revision), OWN)
    assert (row.department, row.duty_post, row.post) == (
        "Sample branch",
        "Sample post",
        "Sample post",
    )


def test_a_correction_keeps_the_excused_case_of_someone_on_later_leave(
    db_session, admin_user, people
):
    _save(db_session, admin_user, service.week(db_session, DAY))
    leave = m.Leave(employee_id=OWN, leave_type="Sick Leave", start_date=DAY, end_date=DAY)
    db_session.add(leave)
    db_session.commit()
    revision = service.week(db_session, DAY, revise=True)
    assert _row(revision, OWN).status == "leave"
    edit = _row(revision, OTHER).edit
    edit.working, edit.reason = True, "penalty"
    _save(db_session, admin_user, revision)
    assert _visible_cases(db_session, DAY) == {OWN, ABSENT, OTHER}


def test_an_unissued_plan_does_not_outrank_the_scans(db_session, admin_user, people, monkeypatch):
    _set_now(monkeypatch, datetime(2026, 12, 9, 6))
    plan = service.week(db_session, DAY)
    _row(plan, OWN).edit.working = False
    _row(plan, REST).edit.working = True
    _save(db_session, admin_user, plan, finalize=False)
    _scan(db_session, people[OWN], DAY, (6, 58), (11, 36))
    _set_now(monkeypatch, NOW)
    week = service.week(db_session, DAY)
    assert _row(week, OWN).status == "work"
    assert _row(week, REST).status == "off" and not _row(week, REST).cover


def test_coming_in_on_leave_is_not_late(db_session, admin_user, people):
    early = date(2026, 5, 15)
    db_session.add(
        m.Leave(employee_id=OWN, leave_type="Sick Leave", start_date=early, end_date=early)
    )
    _scan(db_session, people[OWN], early, (9, 0), (10, 0))
    reading = _row(service.week(db_session, early), OWN).attendance
    assert reading.state == "present"
    assert (reading.late_minutes, reading.early_exit_minutes) == (0, 0)


def test_a_first_recording_uses_the_post_held_that_day(db_session, admin_user, people):
    own = db_session.get(m.Employee, OWN)
    db_session.add(
        DutyAssignmentEvent(
            employee_id=OWN,
            event_type="transfer",
            from_department=own.department,
            from_unit=own.duty_unit,
            from_post=own.duty_post,
            to_unit="Unit X",
            effective_at=datetime(2026, 12, 15),
            actor_user_id=admin_user.id,
        )
    )
    own.duty_unit, own.department, own.duty_post = "Unit X", "Dept X", "Post X"
    db_session.commit()
    _save(db_session, admin_user, service.week(db_session, DAY))
    case = db_session.scalar(select(AttendanceCase).where(AttendanceCase.employee_id == OWN))
    assert (case.department_snapshot, case.duty_post_snapshot) == ("Sample branch", "Sample post")


def test_group_changes_on_a_past_friday_leave_other_branches_alone(db_session, admin_user, people):
    member = db_session.get(m.FridayMember, OWN)
    member.branch = "East"
    db_session.commit()
    _save(db_session, admin_user, service.week(db_session, DAY))
    member.branch = "West"
    db_session.commit()
    _regroup(db_session, admin_user, DAY, ABSENT, "B")
    assert db_session.get(m.FridayMember, OWN).branch == "West"
    # Leaving the rotation later keeps the branch on the Fridays before it.
    _regroup(db_session, admin_user, DAY + 4 * WEEK, OWN, None)
    row = _row(service.week(db_session, DAY + 2 * WEEK), OWN)
    assert (row.group, row.branch) == ("A", "West")


def test_later_leave_keeps_a_recorded_cover_and_its_rest(db_session, admin_user, people):
    week = service.week(db_session, DAY)
    edit = _row(week, OTHER).edit
    edit.working, edit.reason = True, "cover"
    _save(db_session, admin_user, week)
    leave = m.Leave(employee_id=OTHER, leave_type="Sick Leave", start_date=DAY, end_date=DAY)
    db_session.add(leave)
    db_session.commit()
    _save(db_session, admin_user, service.week(db_session, DAY, revise=True))
    assert _row(service.week(db_session, DAY + WEEK), OTHER).status == "rest"
    leave.deleted_at = NOW
    db_session.commit()
    again = _save(db_session, admin_user, service.week(db_session, DAY, revise=True))
    assert _row(again, OTHER).status == "work" and _row(again, OTHER).cover
    assert OTHER in _visible_cases(db_session, DAY)


def test_a_correction_keeps_the_worked_duty_of_someone_who_moved_before_the_friday(
    db_session, admin_user, people, monkeypatch
):
    _set_now(monkeypatch, datetime(2026, 12, 8, 6))
    _save(db_session, admin_user, service.week(db_session, DAY))
    db_session.get(m.Employee, OWN).duty_unit = "Unit X"
    absent = db_session.get(m.Employee, ABSENT)
    absent.status, absent.end_date = "Resigned", DAY - timedelta(days=1)
    _scan(db_session, people[OWN], DAY, (6, 58), (11, 36))
    _set_now(monkeypatch, NOW)
    _tick(db_session)
    # Someone who had already left is neither absent nor kept on the roster.
    assert _calendar(db_session, ABSENT, DAY)["friday_duty"] == {}
    assert _row(service.week(db_session, DAY), ABSENT).attendance is None
    revision = service.week(db_session, DAY, revise=True)
    assert revision.removed_ids == [ABSENT]
    edit = _row(revision, OTHER).edit
    edit.working, edit.reason = True, "penalty"
    _save(db_session, admin_user, revision)
    assert _visible_cases(db_session, DAY) == {OWN, OTHER}


def test_who_was_in_the_office_follows_the_duty_history(db_session, admin_user, people):
    for event, extra in (
        ("reinstatement", {"employee_id": ABSENT}),
        (
            "manual_change",
            {"employee_id": OTHER, "from_unit": OFFICE_UNIT, "to_post": "New post"},
        ),
    ):
        db_session.add(
            DutyAssignmentEvent(
                event_type=event,
                to_unit=OFFICE_UNIT,
                effective_at=datetime(2026, 12, 15),
                actor_user_id=admin_user.id,
                **extra,
            )
        )
    db_session.delete(db_session.get(m.FridayMember, OTHER))
    _scan(db_session, people[OTHER], DAY, (6, 58), (11, 36))
    assert [row.employee_id for row in service.week(db_session, DAY).rows] == [OWN, REST, OTHER]


def test_undoing_a_move_restores_the_branch_and_keeps_a_removal(db_session, admin_user, people):
    db_session.get(m.FridayMember, OWN).branch = "East"
    _scan(db_session, people[OWN], DAY, (6, 58), (11, 36))
    week = service.week(db_session, DAY)
    _row(week, OWN).edit.working = False
    _save(db_session, admin_user, week)
    _regroup(db_session, admin_user, DAY, OWN, None)
    _regroup(db_session, admin_user, DAY, OWN, "A")
    assert db_session.get(m.FridayMember, OWN).branch == "East"
    _regroup(db_session, admin_user, DAY, OWN, "B")
    assert _row(service.week(db_session, DAY, revise=True), OWN).status == "off"


def test_a_removed_duty_keeps_its_scans_in_the_punch_log(db_session, admin_user, people):
    _scan(db_session, people[OWN], DAY, (7, 2))
    _save(db_session, admin_user, service.week(db_session, DAY))
    punch = db_session.scalar(select(AttendancePunch))
    case_id = db_session.scalar(select(AttendanceCase.id).where(AttendanceCase.employee_id == OWN))
    db_session.add(
        AttendancePunchAssignment(
            punch_id=punch.id, attendance_case_id=case_id, algorithm_version="test"
        )
    )
    db_session.commit()

    def log():
        rows = workforce_read_service.list_attendance_punches(
            db_session, scope=organization_scope(), operational_date=DAY, limit=10
        )
        return [(row["employee_id"], row["case_id"]) for row in rows]

    assert log() == [(OWN, case_id)]
    revision = service.week(db_session, DAY, revise=True)
    _row(revision, OWN).edit.working = False
    _save(db_session, admin_user, revision)
    assert log() == [(OWN, None)]


def test_a_removal_without_scans_survives_leave_added_and_deleted(db_session, admin_user, people):
    _save(db_session, admin_user, service.week(db_session, DAY))
    revision = service.week(db_session, DAY, revise=True)
    _row(revision, ABSENT).edit.working = False
    _save(db_session, admin_user, revision)
    leave = m.Leave(employee_id=ABSENT, leave_type="Sick Leave", start_date=DAY, end_date=DAY)
    db_session.add(leave)
    db_session.commit()
    _save(db_session, admin_user, service.week(db_session, DAY, revise=True))
    leave.deleted_at = NOW
    db_session.commit()
    _save(db_session, admin_user, service.week(db_session, DAY, revise=True))
    assert _visible_cases(db_session, DAY) == {OWN}


@pytest.mark.parametrize("returned", [DAY - timedelta(days=3), DAY + timedelta(days=3)])
def test_a_return_entered_late_counts_from_its_real_date(db_session, admin_user, people, returned):
    entered = datetime(2026, 12, 15)
    db_session.add_all(
        [
            DutyAssignmentEvent(
                employee_id=OTHER,
                event_type="reinstatement",
                to_unit=OFFICE_UNIT,
                effective_at=entered,
                actor_user_id=admin_user.id,
            ),
            m.EmployeeStatusEvent(
                employee_id=OTHER,
                from_status="Transferred",
                to_status="Active",
                effective_date=returned,
                kind="changed",
                source="manual",
                created_at=entered,
            ),
        ]
    )
    db_session.commit()
    listed = {row.employee_id for row in service.week(db_session, DAY).rows}
    assert (OTHER in listed) == (returned <= DAY)


@pytest.mark.parametrize("group", ["A", "B"])
def test_a_branch_can_still_change_before_someone_leaves_the_rotation(
    db_session, admin_user, people, group
):
    db_session.get(m.FridayMember, OWN).branch = "East"
    db_session.commit()
    _regroup(db_session, admin_user, DAY + 2 * WEEK, OWN, None)
    week = service.week(db_session, DAY)
    saved = service.set_groups(
        db_session,
        admin_user,
        DAY,
        FridayGroupsWrite(
            token=week.token,
            members=[
                FridayMemberWrite(
                    employee_id=row.employee_id,
                    group=group if row.employee_id == OWN else row.group,
                    branch="West" if row.employee_id == OWN else row.group_branch,
                )
                for row in week.rows
            ],
        ),
    )
    assert (_row(saved, OWN).group, _row(saved, OWN).group_branch) == (group, "West")
    assert _row(service.week(db_session, DAY + 2 * WEEK), OWN).group is None


def test_a_correction_must_be_withdrawn_before_a_removal(db_session, admin_user, people):
    _save(db_session, admin_user, service.week(db_session, DAY))
    case_id = db_session.scalar(select(AttendanceCase.id).where(AttendanceCase.employee_id == OWN))
    attendance_correction_service.correct(
        db_session,
        scope=organization_scope(),
        case_id=case_id,
        snapshot={
            "replacement_presence_state": "completed",
            "replacement_first_in_at": _at(DAY, 7),
            "replacement_latest_in_at": _at(DAY, 7),
            "replacement_final_out_at": _at(DAY, 11, 30),
            "replacement_late_minutes": 0,
            "replacement_early_exit_minutes": 0,
            "replacement_missing_checkout": False,
            "reason": "Terminal was down",
        },
        if_match=attendance_correction_service.case_etag(db_session, case_id),
        actor=admin_user,
    )
    db_session.commit()
    revision = service.week(db_session, DAY, revise=True)
    _row(revision, OWN).edit.working = False
    with pytest.raises(ConflictError) as error:
        _save(db_session, admin_user, revision)
    assert error.value.code == "FRIDAY_CORRECTION_CONFLICT"


def test_a_removal_planned_before_leave_was_entered_still_applies(db_session, admin_user, people):
    _save(db_session, admin_user, service.week(db_session, DAY))
    draft = service.week(db_session, DAY, revise=True)
    _row(draft, OWN).edit.working = False
    _save(db_session, admin_user, draft, finalize=False)
    db_session.add(m.Leave(employee_id=OWN, leave_type="Sick Leave", start_date=DAY, end_date=DAY))
    db_session.commit()
    _save(db_session, admin_user, service.week(db_session, DAY))
    assert _visible_cases(db_session, DAY) == {ABSENT}


def test_the_week_says_whether_recording_reaches_the_register(db_session, people):
    assert service.week(db_session, DAY).in_register
    assert not service.week(db_session, date(2026, 5, 15)).in_register


def _declare_holiday(db: Session, actor: m.User, day: date, name: OfficeHolidayName | None) -> None:
    office_holidays.update_calendar(
        db,
        day.year,
        OfficeHolidayCalendarWrite(changes=[OfficeHolidayChange(day=day.isoformat(), name=name)]),
        office_holidays.calendar_etag(office_holidays.calendar_for_year(db, day.year)),
        actor=actor.email,
    )
    # The route commits nothing itself, so neither may this.
    db.rollback()


def test_a_holiday_declared_later_cancels_the_duty_until_it_is_withdrawn(
    db_session, admin_user, people
):
    _scan(db_session, people[OWN], DAY, (9, 0), (10, 0))
    first = service.week(db_session, DAY)
    edit = _row(first, OTHER).edit
    edit.working, edit.reason = True, "cover"
    _save(db_session, admin_user, first)
    assert _calendar(db_session, ABSENT, DAY)["days"][0]["presence_state"] == "absent"
    assert _row(service.week(db_session, DAY + WEEK), OTHER).status == "rest"

    _declare_holiday(db_session, admin_user, DAY, OfficeHolidayName(en="Closure", ar="عطلة"))
    (day,) = _calendar(db_session, ABSENT, DAY)["days"]
    assert day["presence_state"] == "off" and day["holiday_name"].en == "Closure"
    # Whoever came in keeps their scans, without being late or leaving early.
    (came,) = _calendar(db_session, OWN, DAY)["days"]
    assert came["presence_state"] == "completed" and came["punch_count"] == 2
    assert not came["late_minutes"] and not came["early_exit_minutes"]
    week = service.week(db_session, DAY)
    assert week.state == "final" and week.holiday and not week.editable
    seen = service.overview(db_session, DAY, DAY)
    assert seen.weeks[0].holiday and seen.weeks[0].working == 0
    assert {(row.status, row.cover) for row in seen.assignments} == {("off", False)}
    # A cancelled cover earns no Fridays off.
    assert _row(service.week(db_session, DAY + WEEK), OTHER).status == "work"
    case_id = db_session.scalar(
        select(AttendanceCase.id).where(AttendanceCase.employee_id == ABSENT)
    )
    judged = attendance_evaluation_service.evaluate_case(
        db_session, case_id, evaluated_at=NOW.replace(tzinfo=UTC)
    )
    assert judged is not None and judged.presence_state == "off"
    db_session.commit()

    _declare_holiday(db_session, admin_user, DAY, None)
    assert _calendar(db_session, ABSENT, DAY)["days"][0]["presence_state"] == "absent"
    assert _row(service.week(db_session, DAY), ABSENT).attendance.state == "missing"
    assert service.week(db_session, DAY).editable


def test_a_lone_scan_out_on_a_holiday_is_not_an_early_exit(db_session, admin_user, people):
    _scan(db_session, people[OWN], DAY, (10, 30))
    _save(db_session, admin_user, service.week(db_session, DAY))
    assert _calendar(db_session, OWN, DAY)["days"][0]["early_exit_minutes"]
    _declare_holiday(db_session, admin_user, DAY, OfficeHolidayName(en="Closure", ar="عطلة"))
    (day,) = _calendar(db_session, OWN, DAY)["days"]
    assert day["presence_state"] == "completed" and not day["early_exit_minutes"]
    (register,) = workforce_read_service.list_attendance_day(
        db_session, scope=organization_scope(), operational_date=DAY
    )
    assert register["employee_id"] == OWN and not register["early_exit_minutes"]


def test_a_cancelled_later_friday_does_not_block_a_cover(
    db_session, admin_user, people, monkeypatch
):
    _set_now(monkeypatch, _at(DAY, 6).replace(tzinfo=None))
    _save(db_session, admin_user, service.week(db_session, DAY + WEEK))
    draft = service.week(db_session, DAY)
    edit = _row(draft, OTHER).edit
    edit.working, edit.reason = True, "cover"
    with pytest.raises(ConflictError) as error:
        _save(db_session, admin_user, draft)
    assert error.value.code == "FRIDAY_REST_CONFLICT"
    db_session.rollback()
    _declare_holiday(db_session, admin_user, DAY + WEEK, OfficeHolidayName(en="Closure", ar="عطلة"))
    draft = service.week(db_session, DAY)
    edit = _row(draft, OTHER).edit
    edit.working, edit.reason = True, "cover"
    assert _save(db_session, admin_user, draft).state == "final"
    # Withdrawing the closure returns that duty on a Friday now owed as rest.
    _declare_holiday(db_session, admin_user, DAY + WEEK, None)
    issued = service.week(db_session, DAY + WEEK)
    assert [row.employee_id for row in issued.rows if "rest" in row.changes] == [OTHER]
    assert _row(service.week(db_session, DAY + WEEK, revise=True), OTHER).status == "rest"


def test_a_later_holiday_withdraws_a_missed_course_day(db_session, admin_user, people):
    created = training_service.create(
        db_session,
        admin_user,
        TrainingCourseCreate(
            kind="general", name="First aid", start_date=DAY, end_date=DAY, employee_ids=[ABSENT]
        ),
    )
    row = training_service.read(db_session, created.course_id).enrolments[0]
    training_service.set_missed_days(db_session, admin_user, row.id, [DAY])
    _save(db_session, admin_user, service.week(db_session, DAY))

    def absences() -> list[date]:
        return [item.date for item in absence_service.list_for_employee(db_session, ABSENT)]

    assert absences() == [DAY]
    _declare_holiday(db_session, admin_user, DAY, OfficeHolidayName(en="Closure", ar="عطلة"))
    assert absences() == []
    # Judging the duty again during the closure must not lose it for good.
    case_id = db_session.scalar(
        select(AttendanceCase.id).where(AttendanceCase.employee_id == ABSENT)
    )
    attendance_evaluation_service.evaluate_case(
        db_session, case_id, evaluated_at=NOW.replace(tzinfo=UTC)
    )
    db_session.commit()
    assert absences() == []
    _declare_holiday(db_session, admin_user, DAY, None)
    assert absences() == [DAY]


def test_a_withdrawn_holiday_restores_an_absence_first_judged_before_scans_arrived(
    db_session, admin_user, people
):
    created = training_service.create(
        db_session,
        admin_user,
        TrainingCourseCreate(
            kind="general", name="First aid", start_date=DAY, end_date=DAY, employee_ids=[ABSENT]
        ),
    )
    row = training_service.read(db_session, created.course_id).enrolments[0]
    training_service.set_missed_days(db_session, admin_user, row.id, [DAY])
    _save(db_session, admin_user, service.week(db_session, DAY))
    _declare_holiday(db_session, admin_user, DAY, OfficeHolidayName(en="Closure", ar="عطلة"))
    case_id = db_session.scalar(
        select(AttendanceCase.id).where(AttendanceCase.employee_id == ABSENT)
    )
    judged = attendance_evaluation_service.evaluate_case(
        db_session, case_id, evaluated_at=NOW.replace(tzinfo=UTC)
    )
    assert judged is not None and judged.presence_state == "off"
    judged.sync_fresh_through = _at(DAY, 6, 30).replace(tzinfo=None)
    db_session.commit()
    _declare_holiday(db_session, admin_user, DAY, None)
    assert [item.date for item in absence_service.list_for_employee(db_session, ABSENT)] == [DAY]
