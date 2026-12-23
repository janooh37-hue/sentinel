"""Recording past Fridays: scans, penalties, dated groups and the employee calendar."""

from datetime import UTC, date, datetime, timedelta

import pytest
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.errors import ConflictError, ValidationFailedError
from app.db import models as m
from app.db.workforce_models import (
    AttendanceCase,
    AttendanceProviderPerson,
    AttendanceSyncState,
    WorkAttendancePolicy,
)
from app.schemas.friday_duty import FridayGroupsWrite, FridayMemberWrite, FridayWeek, FridayWrite
from app.schemas.workforce import WorkforceConfiguration
from app.services import (
    attendance_evaluation_service,
    friday_roster_attendance,
    scheduler_service,
    settings_service,
    workforce_read_service,
)
from app.services import friday_duty_service as service
from app.services.workforce_access_service import organization_scope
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
