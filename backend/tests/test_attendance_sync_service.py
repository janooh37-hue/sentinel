from __future__ import annotations

from dataclasses import dataclass, field, replace
from datetime import UTC, date, datetime, time, timedelta

import pytest
from sqlalchemy import event, func, select

from app.db.models import Employee, User
from app.db.workforce_models import (
    AttendanceCase,
    AttendanceEvaluationQueue,
    AttendanceProviderPerson,
    AttendancePunch,
    AttendanceSyncState,
    WorkAttendancePolicy,
    WorkShiftDefinition,
    WorkShiftOverride,
)
from app.services import attendance_queue_service, workforce_read_service
from app.services.attendance_provider import ProviderPage, ProviderPerson, ProviderPunch
from app.services.attendance_sync_service import (
    MAX_PUNCH_WINDOW,
    ProviderContractDriftError,
    ProviderSyncFailedError,
    TerminalStaleError,
    reconcile_punches,
    sweep_recent_punches,
    sync_people,
    sync_punches,
)
from app.services.workforce_access_service import organization_scope

NOW = datetime(2026, 8, 17, 12, tzinfo=UTC)
WINDOW_START = NOW - timedelta(hours=8)
WINDOW_END = NOW - timedelta(hours=2)
LATER = NOW + timedelta(hours=4)


@dataclass
class _ScriptedAttendanceProvider:
    """Deterministic protocol fake; it has no network transport or wall clock."""

    people_pages: dict[str | None, ProviderPage[ProviderPerson]] = field(default_factory=dict)
    punch_pages: dict[str | None, ProviderPage[ProviderPunch]] = field(default_factory=dict)
    people_calls: list[str | None] = field(default_factory=list)
    punch_calls: list[tuple[str | None, datetime | None, datetime]] = field(default_factory=list)
    code: str = "biotime"

    def punch_coverage(self):
        return None

    def test_connection(self):  # pragma: no cover - sync must not need a health probe.
        raise AssertionError("sync must only call the requested list operation")

    def list_people(self, *, cursor: str | None) -> ProviderPage[ProviderPerson]:
        self.people_calls.append(cursor)
        return self.people_pages[cursor]

    def list_punches(
        self,
        *,
        cursor: str | None,
        since: datetime | None,
        until: datetime,
    ) -> ProviderPage[ProviderPunch]:
        self.punch_calls.append((cursor, since, until))
        return self.punch_pages[cursor]


def _provider_person(db_session, *, external_id: str = "bio-1") -> AttendanceProviderPerson:
    row = AttendanceProviderPerson(
        provider="biotime",
        external_person_id=external_id,
        mapping_state="unmapped",
        active=True,
        first_seen_at=WINDOW_START,
        last_seen_at=WINDOW_START,
    )
    db_session.add(row)
    db_session.commit()
    return row


def _punch(
    *,
    event_id: str,
    external_person_id: str = "bio-1",
    occurred_at: datetime = WINDOW_START + timedelta(minutes=30),
    direction: str = "in",
    device_name: str | None = None,
) -> ProviderPunch:
    return ProviderPunch(
        external_event_id=event_id,
        external_person_id=external_person_id,
        occurred_at=occurred_at,
        direction=direction,
        device_id="gate-a",
        device_name=device_name,
        source_updated_at=occurred_at,
    )


def _state(db_session, stream: str) -> AttendanceSyncState:
    return db_session.get(AttendanceSyncState, {"provider": "biotime", "stream": stream})


def _as_utc(value: datetime | None) -> datetime | None:
    if value is None:
        return None
    return value if value.tzinfo is not None else value.replace(tzinfo=UTC)


def _add_case(
    db_session,
    *,
    employee_id: str,
    starts_at: datetime,
    ends_at: datetime,
    suffix: str,
) -> AttendanceCase:
    """Persist a case against an auditable schedule source."""

    actor_id = db_session.scalar(select(User.id))
    assert actor_id is not None
    shift = WorkShiftDefinition(
        code=f"fixture-{suffix}",
        start_local_time=starts_at.time().replace(tzinfo=None),
        duration_minutes=int((ends_at - starts_at).total_seconds() // 60),
    )
    db_session.add(shift)
    db_session.flush()
    override = WorkShiftOverride(
        employee_id=employee_id,
        assignment_kind="work",
        reason_kind="other",
        starts_at=starts_at,
        ends_at=ends_at,
        shift_definition_id=shift.id,
        reason="Attendance sync test fixture",
        created_by_user_id=actor_id,
    )
    db_session.add(override)
    db_session.flush()
    case = AttendanceCase(
        employee_id=employee_id,
        shift_override_id=override.id,
        scheduled_start_at=starts_at,
        scheduled_end_at=ends_at,
        operational_date=starts_at.date(),
        employee_status_snapshot="Active",
        organization_snapshot_state="captured",
        crew_code_snapshot=f"crew-{suffix}",
        crew_name_snapshot=f"Crew {suffix}",
        shift_code_snapshot="day",
    )
    db_session.add(case)
    db_session.flush()
    return case


def _add_approved_policy(db_session, admin_user) -> None:
    policy = WorkAttendancePolicy(
        shift_definition_id=None,
        grace_minutes=15,
        absence_after_minutes=30,
        early_exit_grace_minutes=15,
        match_before_minutes=30,
        match_after_minutes=30,
        require_checkout=True,
        effective_from=date(2026, 8, 1),
        effective_to=None,
        created_by_user_id=admin_user.id,
        approved_by_user_id=admin_user.id,
        approved_at=WINDOW_START,
    )
    db_session.add(policy)
    db_session.commit()


def test_first_punch_window_opens_at_the_configured_backfill_start(db_session):
    """A never-synced stream must import history, not a moment of it."""
    provider = _ScriptedAttendanceProvider(
        punch_pages={
            None: ProviderPage(items=[], next_cursor=None, exhausted=True, fresh_through=NOW)
        }
    )
    backfill_start = NOW - timedelta(days=2)

    sync_punches(db_session, provider=provider, now=NOW, backfill_start=backfill_start)

    assert provider.punch_calls == [(None, backfill_start, NOW)]


def test_next_punch_window_resumes_at_freshness_and_stays_bounded(db_session):
    """Freshness is the resume point, and one window never spans the whole history."""
    fresh = NOW - timedelta(days=30)
    db_session.add(
        AttendanceSyncState(
            provider="biotime",
            stream="punches",
            cursor=None,
            fresh_through=fresh.replace(tzinfo=None),
        )
    )
    db_session.commit()
    provider = _ScriptedAttendanceProvider(
        punch_pages={
            None: ProviderPage(items=[], next_cursor=None, exhausted=True, fresh_through=None)
        }
    )

    sync_punches(db_session, provider=provider, now=NOW, backfill_start=NOW - timedelta(days=365))

    assert provider.punch_calls == [(None, fresh, fresh + MAX_PUNCH_WINDOW)]


def test_clock_returns_after_more_than_a_week_without_certifying_a_quiet_week(db_session):
    from tests.fakes.attendance_provider import DeterministicAttendanceProvider

    contact = NOW - timedelta(days=9)
    db_session.add(
        AttendanceSyncState(
            provider="biotime",
            stream="punches",
            fresh_through=contact.replace(tzinfo=None),
            last_error_code="TERMINAL_STALE",
        )
    )
    db_session.commit()
    provider = DeterministicAttendanceProvider(coverage=NOW, punches=[_punch(event_id="later")])
    with pytest.raises(ProviderSyncFailedError):
        sync_punches(db_session, provider=provider, now=NOW, backfill_start=contact)
    db_session.commit()
    assert _as_utc(_state(db_session, "punches").fresh_through) == contact
    assert sync_punches(db_session, provider=provider, now=NOW, backfill_start=contact) == 1
    assert _as_utc(_state(db_session, "punches").fresh_through) == NOW
    assert provider.punch_calls[-1][1] == contact + MAX_PUNCH_WINDOW


def test_late_device_upload_behind_newer_punch_is_reconciled_once(db_session):
    from tests.fakes.attendance_provider import DeterministicAttendanceProvider

    before = NOW.replace(hour=23, minute=55)
    recent = _punch(event_id="recent", occurred_at=before - timedelta(minutes=1))
    provider = DeterministicAttendanceProvider(coverage=before, punches=[recent])
    start = before - timedelta(days=4)

    def poll(at):
        provider.coverage = at
        count = sync_punches(db_session, provider=provider, now=at, backfill_start=start)
        count += sweep_recent_punches(db_session, provider=provider, now=at, backfill_start=start)
        db_session.commit()
        return count

    assert poll(before) == 1
    delayed = _punch(event_id="delayed", occurred_at=before - timedelta(days=3))
    provider.punches = [recent, delayed]
    assert poll(before + timedelta(minutes=50)) == 0
    assert poll(before + timedelta(minutes=60)) == 1
    assert provider.punch_calls[-1][1] == start
    assert poll(before + timedelta(minutes=120)) == 0
    assert set(db_session.scalars(select(AttendancePunch.external_event_id))) == {
        "recent",
        "delayed",
    }
    assert _as_utc(_state(db_session, "punches").last_event_at) == recent.occurred_at


def test_buffered_batch_behind_a_newer_scan_arrives_on_the_next_poll(db_session):
    from tests.fakes.attendance_provider import DeterministicAttendanceProvider

    first = NOW - timedelta(minutes=10)
    start = NOW - timedelta(hours=3)
    recent = _punch(event_id="recent", occurred_at=first - timedelta(seconds=5))
    source = DeterministicAttendanceProvider(coverage=first, punches=[recent])
    assert sync_punches(db_session, provider=source, now=first, backfill_start=start) == 1
    db_session.commit()

    source.coverage = NOW
    source.punches = [
        recent,
        *(
            replace(
                _punch(
                    event_id=f"late-{i}",
                    external_person_id=f"clock-{i % 20}",
                    occurred_at=NOW - timedelta(minutes=57 - i * 2),
                ),
                source_updated_at=NOW - timedelta(minutes=5),
            )
            for i in range(21)
        ),
    ]
    assert sync_punches(db_session, provider=source, now=NOW, backfill_start=start) == 21
    db_session.commit()
    source.coverage = NOW + timedelta(minutes=10)
    assert sync_punches(db_session, provider=source, now=source.coverage, backfill_start=start) == 0
    assert db_session.scalar(select(func.count()).select_from(AttendancePunch)) == 22
    assert _as_utc(_state(db_session, "punches").last_event_at) == recent.occurred_at


@pytest.mark.parametrize("clock_stays", [True, False], ids=["clock-stays", "clock-drops-again"])
def test_arrival_uploaded_after_an_overnight_outage_joins_its_departure(db_session, clock_stays):
    """The night's backlog arrives behind live coverage, and the clock may drop right after."""
    from tests.factories.attendance import build_attendance_day, local, utc_naive
    from tests.fakes.attendance_provider import DeterministicAttendanceProvider

    day = date(2026, 8, 19)
    fixture = build_attendance_day(db_session, operational_date=day, posts=[("Gate", 1)])
    case = next(case for case in fixture.cases if case.shift_code_snapshot == "morning")
    offline_at = local(day - timedelta(days=1), time(22))
    live = _state(db_session, "punches")
    live.fresh_through, live.last_error_code = utc_naive(offline_at), "TERMINAL_STALE"
    db_session.commit()

    person_id = fixture.provider_people[case.employee_id].external_person_id
    # One scan newer than the backlog puts the last seen event past the missing hours.
    first_batch = _punch(event_id="ahead", occurred_at=local(day, time(6, 11)))
    arrival, departure = (
        _punch(
            event_id=event_id,
            external_person_id=person_id,
            occurred_at=local(day, at),
            direction="unknown",
        )
        for event_id, at in (("arrival", time(5)), ("departure", time(13, 5)))
    )
    provider = DeterministicAttendanceProvider(punches=[first_batch])
    start = NOW - timedelta(days=30)
    at, drops_at = local(day, time(9, 45)), local(day, time(20, 5))
    # The backlog lands in BioTime after the last poll that sees the clock.
    backlog_at = local(day, time(11, 55)) if clock_stays else drops_at
    while at < local(day, time(23)):
        if at == backlog_at:
            provider.punches = [first_batch, arrival, departure]
        if clock_stays or at < drops_at:
            provider.coverage = at
        try:
            sync_punches(db_session, provider=provider, now=at, backfill_start=start)
        except TerminalStaleError:
            assert not clock_stays
        coverage = live.fresh_through
        sweep_recent_punches(db_session, provider=provider, now=at, backfill_start=start)
        assert live.fresh_through == coverage
        db_session.commit()
        at += timedelta(minutes=10)
    assert live.last_error_code == (None if clock_stays else "TERMINAL_STALE")
    attendance_queue_service.drain_evaluation_queue(db_session, now=at)

    month = workforce_read_service.employee_attendance_range(
        db_session,
        scope=organization_scope(),
        employee_id=case.employee_id,
        from_date=day,
        to_date=day,
    )
    calendar_day = next(row for row in month["days"] if row["case_id"] == case.id)
    assert calendar_day["punch_count"] == 2
    assert _as_utc(calendar_day["first_in_at"]) == arrival.occurred_at
    assert _as_utc(calendar_day["final_out_at"]) == departure.occurred_at


def test_historical_drift_rolls_back_only_the_failed_page_and_resumes_it(db_session):
    from tests.fakes.attendance_provider import DeterministicAttendanceProvider

    floor = NOW - timedelta(days=11)
    original = _punch(event_id="original", occurred_at=floor + timedelta(days=1))
    source = DeterministicAttendanceProvider(punches=[original])
    assert sync_punches(db_session, provider=source, now=NOW, backfill_start=floor) == 1
    assert sync_punches(db_session, provider=source, now=NOW, backfill_start=floor) == 0
    db_session.commit()

    a = _punch(event_id="a", occurred_at=floor + timedelta(hours=1))
    b = _punch(event_id="b", occurred_at=floor + timedelta(hours=2))
    c = _punch(event_id="c", occurred_at=floor + timedelta(hours=3))
    source.punches = [a, b, c, replace(original, device_name="drift")]
    source.page_size = 2
    assert reconcile_punches(db_session, provider=source, now=NOW, backfill_start=floor) == 2
    db_session.commit()
    with pytest.raises(ProviderContractDriftError) as failure:
        reconcile_punches(db_session, provider=source, now=NOW, backfill_start=floor)
    assert failure.value.state_recorded
    db_session.commit()
    failed = source.punch_calls[-1]
    assert set(db_session.scalars(select(AttendancePunch.external_event_id))) == {
        "original",
        "a",
        "b",
    }
    live = _state(db_session, "punches")
    assert live.last_error_code is None and _as_utc(live.fresh_through) == NOW

    source.punches = [a, b, c, original]
    later = NOW + timedelta(minutes=10)
    assert reconcile_punches(db_session, provider=source, now=later, backfill_start=floor) == 1
    db_session.commit()
    assert source.punch_calls[-1] == failed
    assert set(db_session.scalars(select(AttendancePunch.external_event_id))) == {
        "original",
        "a",
        "b",
        "c",
    }
    calls = len(source.punch_calls)
    assert reconcile_punches(db_session, provider=source, now=later, backfill_start=floor) == 0
    assert len(source.punch_calls) == calls
    assert (
        reconcile_punches(
            db_session, provider=source, now=later + timedelta(days=8), backfill_start=floor
        )
        == 0
    )
    assert source.punch_calls[-1] == (None, floor, NOW - MAX_PUNCH_WINDOW)


def test_a_stream_fresh_through_now_asks_the_provider_for_nothing(db_session):
    """An empty window would break the persisted window invariant, so none opens."""
    db_session.add(
        AttendanceSyncState(
            provider="biotime",
            stream="punches",
            cursor=None,
            fresh_through=NOW.replace(tzinfo=None),
        )
    )
    db_session.commit()
    provider = _ScriptedAttendanceProvider(punch_pages={})

    imported = sync_punches(
        db_session, provider=provider, now=NOW, backfill_start=NOW - timedelta(days=1)
    )

    assert imported == 0
    assert provider.punch_calls == []
    state = _state(db_session, "punches")
    assert state.window_since is None and state.window_until is None
    assert state.last_error_code is None


def test_people_and_punch_streams_keep_independent_cursors(db_session):
    db_session.add_all(
        [
            AttendanceSyncState(provider="biotime", stream="people", cursor="people-1"),
            AttendanceSyncState(
                provider="biotime",
                stream="punches",
                cursor="punch-1",
                window_since=WINDOW_START,
                window_until=WINDOW_END,
            ),
        ]
    )
    db_session.commit()
    provider = _ScriptedAttendanceProvider(
        people_pages={
            "people-1": ProviderPage(
                items=[], next_cursor="people-2", exhausted=False, fresh_through=None
            )
        },
        punch_pages={
            "punch-1": ProviderPage(
                items=[], next_cursor="punch-2", exhausted=False, fresh_through=None
            )
        },
    )

    sync_people(db_session, provider=provider, now=NOW)
    sync_punches(db_session, provider=provider, now=NOW, backfill_start=WINDOW_START)

    assert provider.people_calls == ["people-1"]
    assert provider.punch_calls == [("punch-1", WINDOW_START, WINDOW_END)]
    assert _state(db_session, "people").cursor == "people-2"
    punch_state = _state(db_session, "punches")
    assert punch_state.cursor == "punch-2"
    assert _as_utc(punch_state.window_since) == WINDOW_START
    assert _as_utc(punch_state.window_until) == WINDOW_END


def test_punch_sync_reuses_frozen_window_and_idempotently_replays_pages(db_session):
    _provider_person(db_session)
    db_session.add(
        AttendanceSyncState(
            provider="biotime",
            stream="punches",
            cursor=None,
            window_since=WINDOW_START,
            window_until=WINDOW_END,
            fresh_through=WINDOW_START,
        )
    )
    db_session.commit()
    first = _punch(event_id="event-1")
    second = _punch(
        event_id="event-2",
        external_person_id="punch-before-people",
        occurred_at=WINDOW_START + timedelta(hours=1),
    )
    provider = _ScriptedAttendanceProvider(
        punch_pages={
            None: ProviderPage(
                items=[first], next_cursor="page-2", exhausted=False, fresh_through=None
            ),
            "page-2": ProviderPage(
                items=[first, second, replace(second, direction=" In ")],
                next_cursor=None,
                exhausted=True,
                fresh_through=WINDOW_END,
            ),
        }
    )

    assert sync_punches(db_session, provider=provider, now=NOW, backfill_start=WINDOW_START) == 1
    assert sync_punches(db_session, provider=provider, now=LATER, backfill_start=WINDOW_START) == 1

    assert provider.punch_calls == [
        (None, WINDOW_START, WINDOW_END),
        ("page-2", WINDOW_START, WINDOW_END),
    ]
    rows = db_session.execute(
        select(
            AttendancePunch.external_event_id,
            AttendanceProviderPerson.external_person_id,
            AttendanceProviderPerson.last_seen_at,
        )
        .join(AttendanceProviderPerson)
        .order_by(AttendancePunch.external_event_id)
    )
    assert [
        (event_id, person_id, _as_utc(last_seen_at)) for event_id, person_id, last_seen_at in rows
    ] == [("event-1", "bio-1", NOW), ("event-2", "punch-before-people", LATER)]
    state = _state(db_session, "punches")
    assert state.cursor is None
    assert state.window_since is None and state.window_until is None
    assert _as_utc(state.fresh_through) == WINDOW_END


@pytest.mark.parametrize("conflict_in_same_page", [False, True])
def test_hash_drift_rolls_back_the_entire_page_and_preserves_cursor(
    db_session, conflict_in_same_page
):
    _provider_person(db_session)
    db_session.add(
        AttendanceSyncState(
            provider="biotime",
            stream="punches",
            cursor=None,
            window_since=WINDOW_START,
            window_until=WINDOW_END,
            fresh_through=WINDOW_START,
        )
    )
    db_session.commit()
    original_event = _punch(event_id="immutable-event", device_name="original-device")
    new_event = _punch(
        event_id="new-event",
        external_person_id="not-yet-mirrored",
        occurred_at=WINDOW_START + timedelta(hours=1),
        device_name="would-be-imported",
    )
    conflicting_event = replace(
        new_event if conflict_in_same_page else original_event, device_name="changed-device"
    )
    provider = _ScriptedAttendanceProvider(
        punch_pages={
            None: ProviderPage(
                items=[original_event],
                next_cursor="page-2",
                exhausted=False,
                fresh_through=None,
            ),
            "page-2": ProviderPage(
                items=[new_event, conflicting_event],
                next_cursor=None,
                exhausted=True,
                fresh_through=WINDOW_END,
            ),
        }
    )

    sync_punches(db_session, provider=provider, now=NOW, backfill_start=WINDOW_START)
    original = db_session.scalar(
        select(AttendancePunch).where(AttendancePunch.external_event_id == "immutable-event")
    )
    original_hash = original.normalized_payload_hash
    with pytest.raises(ProviderContractDriftError):
        sync_punches(db_session, provider=provider, now=NOW, backfill_start=WINDOW_START)

    db_session.expire_all()
    assert db_session.scalar(select(func.count()).select_from(AttendancePunch)) == 1
    persisted = db_session.scalar(
        select(AttendancePunch).where(AttendancePunch.external_event_id == "immutable-event")
    )
    assert persisted.normalized_payload_hash == original_hash
    assert db_session.scalar(select(func.count()).select_from(AttendanceProviderPerson)) == 1
    state = _state(db_session, "punches")
    assert state.cursor == "page-2"
    assert _as_utc(state.fresh_through) == WINDOW_START
    assert _as_utc(state.last_event_at) == original_event.occurred_at
    assert state.last_error_code == "PROVIDER_CONTRACT_DRIFT"
    assert "changed-device" not in (state.last_error_summary or "")


def test_people_sync_does_not_auto_map_an_exact_employee_code(db_session):
    db_session.add(Employee(id="G100", name_en="Matching code", name_ar="مطابق"))
    db_session.commit()
    provider = _ScriptedAttendanceProvider(
        people_pages={
            None: ProviderPage(
                items=[
                    ProviderPerson(
                        external_person_id="person-100",
                        external_employee_code="G100",
                        display_name_snapshot="Matching code",
                        active=True,
                        source_updated_at=NOW,
                    )
                ],
                next_cursor=None,
                exhausted=True,
                fresh_through=NOW,
            )
        }
    )

    sync_people(db_session, provider=provider, now=NOW)

    imported = db_session.scalar(
        select(AttendanceProviderPerson).where(
            AttendanceProviderPerson.external_person_id == "person-100"
        )
    )
    assert imported.mapping_state == "unmapped"
    assert imported.employee_id is None


def test_people_sync_refreshes_provider_fields_without_overwriting_verified_mapping(
    db_session, admin_user
):
    db_session.add_all(
        [
            Employee(id="G200", name_en="Verified", name_ar="موثق"),
            Employee(id="G201", name_en="Different", name_ar="آخر"),
        ]
    )
    db_session.flush()
    mapped = AttendanceProviderPerson(
        provider="biotime",
        external_person_id="person-200",
        external_employee_code="G200",
        display_name_snapshot="Old snapshot",
        employee_id="G200",
        mapping_state="verified",
        verified_by_user_id=admin_user.id,
        verified_at=WINDOW_START,
        active=True,
        first_seen_at=WINDOW_START,
        last_seen_at=WINDOW_START,
    )
    db_session.add(mapped)
    db_session.commit()
    provider = _ScriptedAttendanceProvider(
        people_pages={
            None: ProviderPage(
                items=[
                    ProviderPerson(
                        external_person_id="person-200",
                        external_employee_code=None,
                        display_name_snapshot="First snapshot on page",
                        active=True,
                        source_updated_at=NOW,
                    ),
                    ProviderPerson(
                        external_person_id="person-200",
                        external_employee_code="G201",
                        display_name_snapshot="New provider snapshot",
                        active=False,
                        source_updated_at=NOW,
                    ),
                ],
                next_cursor=None,
                exhausted=True,
                fresh_through=NOW,
            )
        }
    )

    assert sync_people(db_session, provider=provider, now=NOW) == 2

    db_session.refresh(mapped)
    assert mapped.mapping_state == "verified"
    assert mapped.employee_id == "G200"
    assert mapped.verified_by_user_id == admin_user.id
    assert _as_utc(mapped.verified_at) == WINDOW_START
    assert mapped.external_employee_code == "G201"
    assert mapped.display_name_snapshot == "New provider snapshot"
    assert mapped.active is False


def test_people_sync_rolls_back_a_page_with_a_duplicate_new_identity(db_session):
    existing = _provider_person(db_session)
    db_session.add(
        AttendanceSyncState(
            provider="biotime", stream="people", cursor="people-2", fresh_through=WINDOW_START
        )
    )
    db_session.commit()
    person = ProviderPerson(
        external_person_id="unseen",
        external_employee_code="G500",
        display_name_snapshot="New person",
        active=True,
        source_updated_at=NOW,
    )
    provider = _ScriptedAttendanceProvider(
        people_pages={
            "people-2": ProviderPage(
                items=[
                    replace(person, external_person_id=existing.external_person_id),
                    person,
                    replace(person, active=False),
                ],
                next_cursor=None,
                exhausted=True,
                fresh_through=NOW,
            )
        }
    )

    with pytest.raises(ProviderSyncFailedError):
        sync_people(db_session, provider=provider, now=NOW)

    assert _as_utc(existing.last_seen_at) == WINDOW_START
    assert db_session.scalar(select(func.count()).select_from(AttendanceProviderPerson)) == 1
    state = _state(db_session, "people")
    assert (state.cursor, _as_utc(state.fresh_through)) == ("people-2", WINDOW_START)
    assert state.last_error_code == "PROVIDER_SYNC_FAILED"


def _queued(db_session) -> list[tuple[str, datetime, datetime]]:
    return [
        (row.employee_id, _as_utc(row.window_start_at), _as_utc(row.window_end_at))
        for row in db_session.scalars(
            select(AttendanceEvaluationQueue).order_by(AttendanceEvaluationQueue.id)
        )
    ]


def _daily_cases(
    db_session, employee_ids: list[str], first_start: datetime, days: int
) -> list[AttendanceCase]:
    db_session.add_all(
        Employee(id=employee_id, name_en=employee_id, name_ar=f"موظف {employee_id}")
        for employee_id in employee_ids
    )
    db_session.flush()
    return [
        _add_case(
            db_session,
            employee_id=employee_id,
            starts_at=first_start + timedelta(days=day),
            ends_at=first_start + timedelta(days=day, hours=8),
            suffix=f"{employee_id}-{day}",
        )
        for employee_id in employee_ids
        for day in range(days)
    ]


def _resume_punch_window(db_session, fresh_through: datetime, until: datetime) -> None:
    db_session.add(
        AttendanceSyncState(
            provider="biotime",
            stream="punches",
            window_since=fresh_through,
            window_until=until,
            fresh_through=fresh_through,
        )
    )
    db_session.commit()


def test_first_completed_punch_window_queues_all_history_across_batches(
    db_session, admin_user, monkeypatch
):
    """A never-fresh stream has no lower bound, and batching drops no employee's case."""
    monkeypatch.setattr(attendance_queue_service, "FRESHNESS_BATCH_SIZE", 2)
    _add_approved_policy(db_session, admin_user)
    backfill_start = NOW - timedelta(days=10)
    cases = _daily_cases(db_session, ["G310", "G311"], backfill_start + timedelta(days=1), 3)
    db_session.commit()
    provider = _ScriptedAttendanceProvider(
        punch_pages={
            None: ProviderPage(
                items=[],
                next_cursor=None,
                exhausted=True,
                fresh_through=backfill_start + MAX_PUNCH_WINDOW,
            )
        }
    )

    sync_punches(db_session, provider=provider, now=NOW, backfill_start=backfill_start)

    assert _queued(db_session) == [
        (
            case.employee_id,
            case.scheduled_start_at,
            case.scheduled_end_at + timedelta(minutes=30),
        )
        for case in cases
    ]


def test_freshness_crosses_once_on_the_exhausted_page_despite_a_repeated_cursor(
    db_session, admin_user
):
    _add_approved_policy(db_session, admin_user)
    _daily_cases(db_session, ["G320"], NOW - timedelta(hours=4), 1)
    old_fresh = NOW - timedelta(hours=4, minutes=15)
    _resume_punch_window(db_session, old_fresh, NOW)
    provider = _ScriptedAttendanceProvider(
        punch_pages={
            None: ProviderPage(items=[], next_cursor="page-2", exhausted=False, fresh_through=None),
            "page-2": ProviderPage(
                items=[], next_cursor="page-2", exhausted=False, fresh_through=None
            ),
        }
    )

    # The second page hands back the cursor that fetched it.
    for _ in range(2):
        sync_punches(db_session, provider=provider, now=NOW, backfill_start=old_fresh)
    assert _queued(db_session) == []
    assert _state(db_session, "punches").cursor == "page-2"

    provider.punch_pages["page-2"] = ProviderPage(
        items=[], next_cursor=None, exhausted=True, fresh_through=NOW
    )
    sync_punches(db_session, provider=provider, now=NOW, backfill_start=old_fresh)
    expected = [("G320", NOW - timedelta(hours=4), NOW + timedelta(hours=4, minutes=30))]
    assert _queued(db_session) == expected

    # The next window's exhausted page replays freshness that did not advance.
    provider.punch_pages[None] = provider.punch_pages["page-2"]
    sync_punches(db_session, provider=provider, now=LATER, backfill_start=old_fresh)

    assert provider.punch_calls == [
        (None, old_fresh, NOW),
        ("page-2", old_fresh, NOW),
        ("page-2", old_fresh, NOW),
        (None, NOW, LATER),
    ]
    assert _queued(db_session) == expected
    state = _state(db_session, "punches")
    assert (state.cursor, _as_utc(state.fresh_through)) == (None, NOW)


def test_quiet_completed_punch_page_never_loads_settled_history(db_session, admin_user):
    _add_approved_policy(db_session, admin_user)
    _daily_cases(db_session, ["G330", "G331", "G332"], NOW - timedelta(days=10, hours=4), 10)
    running_id = _add_case(
        db_session,
        employee_id="G330",
        starts_at=NOW - timedelta(hours=4),
        ends_at=NOW + timedelta(hours=4),
        suffix="running",
    ).id
    quiet_from, quiet_to = NOW - timedelta(hours=1), NOW - timedelta(minutes=50)
    _resume_punch_window(db_session, quiet_from, quiet_to)
    db_session.expunge_all()
    provider = _ScriptedAttendanceProvider(
        punch_pages={
            None: ProviderPage(items=[], next_cursor=None, exhausted=True, fresh_through=quiet_to)
        }
    )
    loaded: list[int] = []

    def record_load(target: AttendanceCase, context: object) -> None:
        loaded.append(target.id)

    event.listen(AttendanceCase, "load", record_load)
    try:
        sync_punches(db_session, provider=provider, now=quiet_to, backfill_start=quiet_from)
    finally:
        event.remove(AttendanceCase, "load", record_load)

    # Only the duty still running can cross; ten settled days per employee stay unread.
    assert loaded == [running_id]
    assert _queued(db_session) == []


def test_completed_empty_punch_page_enqueues_each_crossed_freshness_boundary(
    db_session, admin_user
):
    employees = [
        Employee(id="G300", name_en="Queue start", name_ar="بداية"),
        Employee(id="G301", name_en="Queue absence", name_ar="غياب"),
        Employee(id="G302", name_en="Queue end", name_ar="نهاية"),
        Employee(id="G303", name_en="Queue checkout", name_ar="مغادرة"),
    ]
    db_session.add_all(employees)
    db_session.flush()
    _add_approved_policy(db_session, admin_user)
    _add_case(
        db_session,
        employee_id=employees[0].id,
        starts_at=NOW - timedelta(hours=4),
        ends_at=NOW + timedelta(hours=5),
        suffix="start",
    )
    _add_case(
        db_session,
        employee_id=employees[1].id,
        starts_at=NOW - timedelta(hours=3, minutes=30),
        ends_at=NOW + timedelta(hours=5),
        suffix="absence",
    )
    _add_case(
        db_session,
        employee_id=employees[2].id,
        starts_at=NOW - timedelta(hours=8),
        ends_at=NOW - timedelta(hours=1),
        suffix="end",
    )
    _add_case(
        db_session,
        employee_id=employees[3].id,
        starts_at=NOW - timedelta(hours=9),
        ends_at=NOW - timedelta(hours=2, minutes=30),
        suffix="checkout",
    )
    old_fresh = NOW - timedelta(hours=4, minutes=15)
    new_fresh = NOW
    db_session.add(
        AttendanceSyncState(
            provider="biotime",
            stream="punches",
            cursor=None,
            window_since=old_fresh,
            window_until=new_fresh,
            fresh_through=old_fresh,
        )
    )
    db_session.commit()
    provider = _ScriptedAttendanceProvider(
        punch_pages={
            None: ProviderPage(items=[], next_cursor=None, exhausted=True, fresh_through=new_fresh)
        }
    )

    sync_punches(db_session, provider=provider, now=new_fresh, backfill_start=old_fresh)

    queued = db_session.scalars(
        select(AttendanceEvaluationQueue).where(
            AttendanceEvaluationQueue.employee_id.in_([employee.id for employee in employees])
        )
    ).all()
    assert len(queued) == 4
    assert {row.employee_id for row in queued} == {employee.id for employee in employees}
