from __future__ import annotations

import logging
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import httpx
import pytest
from apscheduler.events import EVENT_JOB_EXECUTED, JobExecutionEvent
from sqlalchemy import event, select
from sqlalchemy.orm import sessionmaker

from app.db.models import AppSetting, Employee
from app.db.workforce_models import AttendancePunch, AttendanceSyncState
from app.services import attendance_biotime_provider, attendance_queue_service, scheduler_service
from app.services.attendance_biotime_provider import BioTimeAttendanceProvider

NOW = datetime(2026, 8, 17, 12, tzinfo=UTC)
BACKFILL_START = NOW - timedelta(hours=1)
PRIVATE = "fixture-private-value"


@pytest.fixture
def scheduler_sessions(api_db, monkeypatch):
    sessions = sessionmaker(bind=api_db.get_bind(), autoflush=False, expire_on_commit=False)
    monkeypatch.setattr(scheduler_service, "SessionLocal", sessions)
    return sessions


def _provider(handler, *, retry_transient_reads=True, serials=()):
    base_url = "http://biotime.test"
    return BioTimeAttendanceProvider(
        base_url=base_url,
        username="fixture-user",
        password=PRIVATE,
        scope=attendance_biotime_provider.SiteScope(terminal_sns=frozenset(serials)),
        client=httpx.Client(base_url=base_url, transport=httpx.MockTransport(handler)),
        retry_transient_reads=retry_transient_reads,
    )


def _ok(request, *, data=()):
    if request.method == "POST":
        return httpx.Response(200, json={"token": PRIVATE})
    return httpx.Response(200, json={"data": list(data), "next": None})


def _punch_page(request):
    return _ok(request, data=[{"id": 1, "emp": 1, "punch_time": "2026-08-17 15:55:00"}])


def _run_stream(provider, *, stream="punches"):
    try:
        count, _ = scheduler_service._sync_attendance_stream(
            provider, stream=stream, now=NOW, backfill_start=BACKFILL_START, stale_after_minutes=10
        )
        return count
    finally:
        provider.close()


def test_first_contact_after_offline_setup_waits_for_scans(api_db, scheduler_sessions):
    def handler(request):
        if request.url.path == "/iclock/api/terminals/":
            return _ok(request, data=[{"sn": "clock", "last_activity": activity}])
        return _ok(request)

    activity = "2026-08-14 16:00:00"
    assert _run_stream(_provider(handler, serials=["clock"])) is None
    activity = "2026-08-17 16:00:00"
    assert _run_stream(_provider(handler, serials=["clock"])) is None
    state = api_db.get(AttendanceSyncState, ("biotime", "punches"))
    assert state.fresh_through is None and state.last_error_code == "TERMINAL_STALE"


def test_required_terminal_on_second_inventory_page(api_db, scheduler_sessions):
    def handler(request):
        if request.url.path != "/iclock/api/terminals/":
            return _ok(request)
        if request.url.params["page"] == "1":
            return httpx.Response(200, json={"data": [{"sn": "other"}], "next": "?page=2"})
        return _ok(request, data=[{"sn": "clock", "last_activity": "2026-08-17 16:00:00"}])

    assert _run_stream(_provider(handler, serials=["clock"])) == 0
    state = api_db.get(AttendanceSyncState, ("biotime", "punches"))
    assert state.fresh_through == NOW.replace(tzinfo=None)


@pytest.mark.parametrize("activity", [None, "invalid", "2026-08-14 16:00:00"])
def test_scheduler_rejects_unverified_terminal_coverage(
    api_db, scheduler_sessions, caplog, activity
):
    def handler(request):
        if request.url.path == "/iclock/api/terminals/":
            rows = [{"sn": "other", "last_activity": "2026-08-17 16:00:00"}]
            if activity is not None:
                rows.append({"sn": PRIVATE, "last_activity": activity})
            return _ok(request, data=rows)
        return _ok(request)

    assert _run_stream(_provider(handler, serials=[PRIVATE])) is None
    state = api_db.get(AttendanceSyncState, ("biotime", "punches"))
    assert state.fresh_through is None and state.last_success_at is None
    assert state.consecutive_failures == 1
    assert "phase=heartbeat" in caplog.text and PRIVATE not in caplog.text


def test_quiet_terminal_uses_oldest_configured_heartbeat_not_poll_time(api_db, scheduler_sessions):
    def handler(request):
        if request.url.path == "/iclock/api/terminals/":
            return _ok(
                request,
                data=[
                    {"sn": "a", "last_activity": "2026-08-17 15:50:00"},
                    {"sn": "b", "last_activity": "2026-08-17 15:59:00"},
                    {"sn": "unrelated", "last_activity": None},
                ],
            )
        return _ok(request)

    assert _run_stream(_provider(handler, serials=["a", "b"])) == 0
    state = api_db.get(AttendanceSyncState, ("biotime", "punches"))
    assert state.fresh_through == (NOW - timedelta(minutes=10)).replace(tzinfo=None)
    assert state.last_error_code is None


def test_scheduler_retries_before_writing_and_reports_streak_and_freshness_recovery(
    api_db, scheduler_sessions, monkeypatch, caplog
):
    fresh = NOW - timedelta(minutes=20)
    api_db.add(
        AttendanceSyncState(
            provider="biotime",
            stream="punches",
            fresh_through=fresh.replace(tzinfo=None),
            last_attempt_at=(fresh + timedelta(minutes=5)).replace(tzinfo=None),
        )
    )
    api_db.commit()
    checked_at = NOW
    reads = []
    delays = []

    class Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return checked_at

    def handler(request):
        if request.method == "POST" or request.url.path == "/personnel/api/employees/":
            return _ok(request)
        reads.append(dict(request.url.params))
        if checked_at < NOW + timedelta(minutes=30):
            raise httpx.ReadTimeout(PRIVATE, request=request)
        return _punch_page(request) if checked_at == NOW + timedelta(minutes=30) else _ok(request)

    def wait_for_retry(seconds):
        delays.append(seconds)
        # A second connection must be able to take SQLite's writer during
        # backoff, even if this is the first attempt on a window.
        with scheduler_sessions() as writer:
            writer.connection().exec_driver_sql("PRAGMA busy_timeout=0")
            writer.add(AppSetting(key=f"fixture-retry-{len(delays)}", value="1"))
            writer.commit()

    monkeypatch.setattr(attendance_biotime_provider, "sleep", wait_for_retry)
    monkeypatch.setattr(scheduler_service, "datetime", Clock)
    monkeypatch.setattr(
        scheduler_service,
        "_load_workforce_configuration",
        lambda _: SimpleNamespace(
            integration_enabled=True,
            initial_backfill_start_at=BACKFILL_START,
            punch_retention_days=30,
            stale_after_minutes=10,
        ),
    )
    monkeypatch.setattr(
        scheduler_service,
        "_resolve_verified_attendance_provider",
        lambda *, retry_transient_reads=False: _provider(
            handler, retry_transient_reads=retry_transient_reads
        ),
    )
    caplog.set_level(logging.INFO)

    for attempt in range(3):
        checked_at = NOW + timedelta(minutes=10 * attempt)
        success = scheduler_service._run_workforce_attendance_sync()
        scheduler_service._log_job_timing(
            JobExecutionEvent(
                EVENT_JOB_EXECUTED,
                scheduler_service._WORKFORCE_ATTENDANCE_SYNC_JOB_ID,
                "default",
                checked_at,
                retval=success,
            )
        )
        assert caplog.records[-1].ok is False
        api_db.expire_all()
        state = api_db.get(AttendanceSyncState, ("biotime", "punches"))
        assert state is not None
        assert state.last_error_code == "PROVIDER_SYNC_FAILED"
        assert state.consecutive_failures == attempt + 1
        assert state.fresh_through == fresh.replace(tzinfo=None)
        assert state.window_until == NOW.replace(tzinfo=None)
        assert api_db.scalar(select(AttendancePunch)) is None

    # The live window and the independent sweep each retry once per run.
    assert len(delays) == 6
    live_read, sweep_read = reads[0], reads[2]
    assert reads == [live_read, live_read, sweep_read, sweep_read] * 3
    assert sweep_read["end_time"] == "2026-08-17 15:40:00"
    failures = [record for record in caplog.records if "punches sync failed" in record.getMessage()]
    assert [record.levelno for record in failures] == [
        logging.WARNING,
        logging.WARNING,
        logging.ERROR,
    ]
    assert all("category=timeout" in record.getMessage() for record in failures)
    assert "punch freshness stale lag_seconds=1200" in caplog.text

    checked_at = NOW + timedelta(minutes=30)
    scheduler_service._run_workforce_attendance_sync()
    api_db.expire_all()
    assert state.consecutive_failures == 0 and state.last_error_code is None
    assert state.fresh_through == checked_at.replace(tzinfo=None)
    assert state.window_until is None
    assert len(api_db.scalars(select(AttendancePunch)).all()) == 1
    resumed, live, swept = reads[-3:]
    assert (resumed, swept) == (live_read, sweep_read)
    assert live["end_time"] == "2026-08-17 16:30:00"
    assert "sync recovered after_failures=3" in caplog.text
    assert "punch freshness recovered lag_seconds=0" in caplog.text

    checked_at += timedelta(minutes=10)
    assert scheduler_service._run_workforce_attendance_sync()
    api_db.expire_all()
    assert state.fresh_through == checked_at.replace(tzinfo=None)
    assert "punch freshness recovered lag_seconds=0" in caplog.text
    assert PRIVATE not in caplog.text and "biotime.test" not in caplog.text


def test_scheduler_drains_live_backlog_before_resumable_retention_limited_replay(
    api_db, scheduler_sessions, monkeypatch, caplog
):
    checked_at = NOW
    previous = (NOW - timedelta(hours=23)).replace(tzinfo=None)
    api_db.add(AttendanceSyncState(provider="biotime", stream="punches", fresh_through=previous))
    api_db.commit()
    live_pages = []
    history = []

    def handler(request):
        if request.method == "POST" or request.url.path == "/personnel/api/employees/":
            return _ok(request)
        query = request.url.params
        page = int(query["page"])
        if query["end_time"] < "2026-08-11":
            history.append(dict(query))
            if len(history) == 1:
                return httpx.Response(503, json={"error": PRIVATE})
            return _ok(
                request,
                data=[
                    {"id": 101, "emp": 1, "punch_time": "2026-08-07 16:05:00"},
                    {"id": 102, "emp": 1, "punch_time": "2026-08-08 08:02:00"},
                ],
            )
        if query["end_time"] != "2026-08-17 16:00:00":
            return _ok(request)
        live_pages.append(page)
        return httpx.Response(
            200,
            json={
                "data": [{"id": page, "emp": 1, "punch_time": f"2026-08-17 15:{page:02}:00"}],
                "next": f"?page={page + 1}" if page < 6 else None,
            },
        )

    monkeypatch.setattr(scheduler_service, "_MAX_LIVE_PUNCH_PAGES", 4)
    monkeypatch.setattr(scheduler_service, "datetime", SimpleNamespace(now=lambda tz: checked_at))
    monkeypatch.setattr(
        scheduler_service,
        "_load_workforce_configuration",
        lambda _: SimpleNamespace(
            integration_enabled=True,
            initial_backfill_start_at=NOW - timedelta(days=365),
            punch_retention_days=10,
            stale_after_minutes=90,
        ),
    )
    monkeypatch.setattr(
        scheduler_service,
        "_resolve_verified_attendance_provider",
        lambda **_: _provider(handler),
    )
    assert scheduler_service._run_workforce_attendance_sync()
    api_db.expire_all()
    live = api_db.get(AttendanceSyncState, ("biotime", "punches"))
    assert live_pages == [1, 2, 3, 4] and not history
    assert live.fresh_through == previous and live.cursor == "5"

    checked_at += timedelta(minutes=10)
    assert not scheduler_service._run_workforce_attendance_sync()
    api_db.expire_all()
    assert live_pages == [1, 2, 3, 4, 5, 6]
    assert live.fresh_through == checked_at.replace(tzinfo=None)
    assert live.cursor is None and live.last_error_code is None
    assert history[0]["start_time"] == "2026-08-07 16:09:59"
    assert "punch_replay sync failed" in caplog.text and PRIVATE not in caplog.text

    checked_at += timedelta(minutes=10)
    assert scheduler_service._run_workforce_attendance_sync()
    api_db.expire_all()
    assert live.fresh_through == checked_at.replace(tzinfo=None)
    assert history == [history[0], history[0]]
    assert set(api_db.scalars(select(AttendancePunch.external_event_id))) == {
        "1",
        "2",
        "3",
        "4",
        "5",
        "6",
        "102",
    }


@pytest.mark.parametrize(("reply", "category"), [(401, "auth"), (503, "http"), (200, "contract")])
def test_first_failed_people_read_persists_distinct_safe_diagnostics(
    api_db, scheduler_sessions, caplog, reply, category
):
    assert (
        _run_stream(
            _provider(lambda _: httpx.Response(reply, json={"detail": PRIVATE})), stream="people"
        )
        is None
    )

    state = api_db.get(AttendanceSyncState, ("biotime", "people"))
    assert state is not None
    assert (state.consecutive_failures, state.last_error_code, state.cursor) == (
        1,
        "PROVIDER_SYNC_FAILED",
        None,
    )
    assert state.last_success_at is None
    assert PRIVATE not in (state.last_error_summary or "")
    assert f"category={category} phase=auth" in caplog.text
    assert "elapsed_ms=" in caplog.text
    assert PRIVATE not in caplog.text


@pytest.mark.parametrize(
    ("failure", "category"),
    [("import", "import"), ("enqueue", "evaluation"), ("commit", "persistence")],
)
def test_import_and_persistence_failures_do_not_replay_or_advance_a_page(
    api_db, scheduler_sessions, monkeypatch, caplog, failure, category
):
    attempts = 0
    reads = 0

    def fail():
        nonlocal attempts
        attempts += 1
        raise RuntimeError(PRIVATE)

    def handler(request):
        nonlocal reads
        if request.method == "GET":
            reads += 1
        return _punch_page(request)

    if failure == "import":

        @event.listens_for(scheduler_sessions, "before_flush")
        def fail_punch_insert(session, *_):
            if any(isinstance(row, AttendancePunch) for row in session.new):
                fail()
    elif failure == "enqueue":
        monkeypatch.setattr(
            attendance_queue_service,
            "enqueue_all_freshness_boundary_crossings",
            lambda *_args, **_kwargs: fail(),
        )
    else:

        @event.listens_for(scheduler_sessions, "before_commit")
        def fail_outer_commit(session):
            if not session.in_nested_transaction():
                fail()

    assert _run_stream(_provider(handler)) is None
    state = api_db.get(AttendanceSyncState, ("biotime", "punches"))
    assert attempts == reads == 1
    assert api_db.scalar(select(AttendancePunch)) is None
    if failure == "commit":
        assert state is None
    else:
        assert state is not None
        assert state.consecutive_failures == 1
        assert state.last_error_code == "PROVIDER_SYNC_FAILED"
        assert state.fresh_through is None and state.cursor is None
        assert state.window_until == NOW.replace(tzinfo=None)
    assert f"category={category} phase={failure}" in caplog.text
    assert PRIVATE not in caplog.text
    assert not any(record.exc_info for record in caplog.records)


def test_scheduler_reports_a_durable_evaluation_failure_without_logging_the_error(
    api_db, scheduler_sessions, monkeypatch, caplog
):
    api_db.add(Employee(id="G-FIXTURE", name_en="Fixture", name_ar="اختبار"))
    api_db.flush()
    [queued] = attendance_queue_service.enqueue_evaluation(
        api_db,
        employee_id="G-FIXTURE",
        window_start_at=BACKFILL_START,
        window_end_at=NOW,
        reason_code="PUNCH_IMPORTED",
        now=NOW,
    )
    api_db.commit()

    def fail_evaluation(*_):
        raise RuntimeError(PRIVATE)

    monkeypatch.setattr(scheduler_service, "datetime", SimpleNamespace(now=lambda tz: NOW))
    monkeypatch.setattr(attendance_queue_service, "_evaluate_row", fail_evaluation)
    assert scheduler_service.run_workforce_evaluation_queue_drain_once() == 0

    api_db.refresh(queued)
    assert queued.attempts == 1 and queued.last_error_code == "EVALUATION_FAILED"
    assert queued.available_at > NOW.replace(tzinfo=None)
    assert "code=EVALUATION_FAILED failed=1 elapsed_ms=" in caplog.text
    assert PRIVATE not in caplog.text
    assert not any(record.exc_info for record in caplog.records)


@pytest.mark.parametrize(
    ("broken", "error"),
    [
        (None, "TERMINAL_STALE"),
        ("/iclock/api/terminals/", "PROVIDER_SYNC_FAILED"),
        ("/personnel/api/employees/", "TERMINAL_STALE"),
    ],
    ids=["clock-offline", "clock-list-fails", "people-fail"],
)
def test_scheduler_imports_scans_biotime_already_holds_when_other_reads_fail(
    api_db, scheduler_sessions, monkeypatch, caplog, broken, error
):
    fresh = (NOW - timedelta(hours=3)).replace(tzinfo=None)
    api_db.add(AttendanceSyncState(provider="biotime", stream="punches", fresh_through=fresh))
    api_db.commit()
    checked_at = NOW
    pages = []

    def handler(request):
        if request.url.path == broken:
            return httpx.Response(503)
        if request.url.path == "/iclock/api/terminals/":
            return _ok(request, data=[{"sn": "clock", "last_activity": "2026-08-17 13:00:00"}])
        if request.method == "POST" or request.url.path == "/personnel/api/employees/":
            return _ok(request)
        page = int(request.url.params["page"])
        pages.append(page)
        return httpx.Response(
            200,
            json={
                "data": [
                    {
                        "id": page,
                        "emp": 1,
                        "punch_time": f"2026-08-16 0{page}:00:00",
                        "terminal_sn": "clock",
                    }
                ],
                "next": "?page=2" if page == 1 else None,
            },
        )

    monkeypatch.setattr(scheduler_service, "datetime", SimpleNamespace(now=lambda tz: checked_at))
    monkeypatch.setattr(
        scheduler_service,
        "_load_workforce_configuration",
        lambda _: SimpleNamespace(
            integration_enabled=True,
            initial_backfill_start_at=BACKFILL_START - timedelta(days=30),
            punch_retention_days=30,
            stale_after_minutes=60,
        ),
    )
    monkeypatch.setattr(
        scheduler_service,
        "_resolve_verified_attendance_provider",
        lambda **_: _provider(handler, serials=["clock"]),
    )
    caplog.set_level(logging.INFO)
    # The clock problem must still be reported as a failed run.
    assert not scheduler_service._run_workforce_attendance_sync()
    assert "punches=None swept=2" in caplog.text
    checked_at += timedelta(minutes=50)
    scheduler_service._run_workforce_attendance_sync()
    assert pages == [1, 2]
    checked_at += timedelta(minutes=10)
    scheduler_service._run_workforce_attendance_sync()
    assert pages == [1, 2, 1, 2]

    # Slow failures that spend the whole run still leave the sweep one page.
    monkeypatch.setattr(scheduler_service, "_ATTENDANCE_CATCHUP_SECONDS", 0)
    checked_at += timedelta(minutes=60)
    scheduler_service._run_workforce_attendance_sync()
    assert pages[4:] == [1]
    checked_at += timedelta(minutes=10)
    scheduler_service._run_workforce_attendance_sync()
    assert pages[4:] == [1, 2]

    api_db.expire_all()
    assert set(api_db.scalars(select(AttendancePunch.external_event_id))) == {"1", "2"}
    live = api_db.get(AttendanceSyncState, ("biotime", "punches"))
    assert live.fresh_through == fresh and live.last_error_code == error
