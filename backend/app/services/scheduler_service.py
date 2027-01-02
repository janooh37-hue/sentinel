"""Background scheduler — runs periodic email sync without blocking requests.

Uses APScheduler's ``BackgroundScheduler`` so the job lives on its own thread
inside the uvicorn process. One global scheduler instance is created in the
FastAPI lifespan and torn down on shutdown.

The interval is read from ``EmailAccount.sync_interval_minutes``:
  - 0      → scheduler disabled (job removed if present)
  - n > 0  → run every n minutes

The scheduler is rescheduled whenever the account is upserted via
``reschedule_email_sync()`` so an operator changing the interval from
Settings takes effect on the next tick without a process restart.
"""

from __future__ import annotations

import logging
import sys
from datetime import UTC, date, datetime, time, timedelta
from threading import Lock
from time import monotonic
from typing import Final
from zoneinfo import ZoneInfo

from apscheduler.events import EVENT_JOB_ERROR, EVENT_JOB_EXECUTED, JobExecutionEvent
from apscheduler.schedulers.background import BackgroundScheduler
from apscheduler.triggers.cron import CronTrigger
from apscheduler.triggers.interval import IntervalTrigger
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.api.errors import AppError
from app.config import get_settings
from app.db.models import User
from app.db.session import SessionLocal
from app.db.workforce_models import (
    AttendanceSyncState,
    DutyCover,
    WorkCrewMembership,
    WorkCrewSchedule,
    WorkShiftOverride,
)
from app.schemas.employee import (
    EMPLOYEE_STATUS_RESIGNED,
    EMPLOYEE_STATUS_TERMINATED,
    EMPLOYEE_STATUS_TRANSFERRED,
)
from app.schemas.workforce import WorkforceConfiguration
from app.services import (
    admin_notify,
    announce_service,
    attendance_evaluation_service,
    attendance_profile_service,
    attendance_queue_service,
    attendance_sync_service,
    digest_service,
    email_service,
    employee_service,
    expiry_reminder_service,
    friday_attendance,
    holiday_announcements,
    inmate_violation_whatsapp,
    notification_service,
    notify_dispatch,
    openwa_client,
    perm_service,
    portal_service,
    push_service,
    scan_inbox_service,
    settings_service,
    vehicle_reminder_service,
    workforce_leave,
    workforce_retention_service,
    workforce_schedule_service,
    workforce_seed_service,
)
from app.services.attendance_biotime_provider import BioTimeAttendanceProvider
from app.services.attendance_provider import AttendanceProvider
from app.services.workforce_access_service import organization_scope

log = logging.getLogger(__name__)

_EMAIL_SYNC_JOB_ID = "email-sync"
_SCAN_DRAIN_JOB_ID = "scan-inbox-drain"
_SCAN_DRAIN_INTERVAL_MINUTES = 1
_PUSH_NOTIFIER_JOB_ID = "push-notifier"
_PUSH_NOTIFIER_INTERVAL_MINUTES = 1
_GRANT_SWEEP_JOB_ID = "grant-sweep"
_GRANT_SWEEP_INTERVAL_MINUTES = 1
_NOTIFY_RETRY_JOB_ID = "notify-retry"
_NOTIFY_RETRY_INTERVAL_MINUTES = 1
_NOTIFY_DELIVERY_POLL_JOB_ID = "notify-delivery-poll"
_NOTIFY_DELIVERY_POLL_INTERVAL_MINUTES = 5
_OPENWA_HEALTH_JOB_ID = "openwa-health"
_OPENWA_HEALTH_INTERVAL_MINUTES = 5
_DIGEST_JOB_ID = "monthly_leave_digest"
_LEAVE_ENDING_JOB_ID = "leave-ending-reminder"
_DEPARTURE_FLIP_JOB_ID = "pending-departure-flip"
_WORKFORCE_OCCURRENCE_JOB_ID = "workforce-occurrence-generation"
_WORKFORCE_ATTENDANCE_SYNC_JOB_ID = "workforce-attendance-sync"
_WORKFORCE_QUEUE_DRAIN_JOB_ID = "workforce-evaluation-queue-drain"
_WORKFORCE_RETENTION_JOB_ID = "workforce-retention"
_WORKFORCE_PROFILE_JOB_ID = "workforce-punch-profiles"
_WORKFORCE_LEAVE_EXCUSAL_JOB_ID = "workforce-leave-excusal-reconciliation"
_VEHICLE_REMINDER_JOB_ID = "vehicle_reminders"
_EXPIRY_REMINDER_JOB_ID = "expiry_reminders"
_WORKFORCE_OCCURRENCE_INTERVAL_MINUTES = 15
_WORKFORCE_QUEUE_DRAIN_INTERVAL_MINUTES = 1
_ATTENDANCE_FAILURE_ESCALATION = 3
# Keep individual page commits, but don't wait a whole poll interval per
# backlog page. The time budget limits starting more reads, not in-flight I/O.
_MAX_LIVE_PUNCH_PAGES = 8
_ATTENDANCE_CATCHUP_SECONDS = 30
_WORKFORCE_OCCURRENCE_HISTORY = timedelta(days=7)
_WORKFORCE_OCCURRENCE_LOOK_AHEAD = timedelta(days=28)

_scheduler: BackgroundScheduler | None = None
_lock = Lock()
_attendance_sync_lock = Lock()


def _run_email_sync() -> bool:
    """Run one scheduled pass; return false for an incomplete or failed pass."""
    started = datetime.now(UTC).replace(tzinfo=None)
    try:
        with SessionLocal() as session:
            summary = email_service.sync_all_accounts(session)
    except email_service.SyncInProgressError:
        # A manual sync holds the lock — skip this tick rather than queue.
        log.info("scheduler: email sync skipped (a sync is already running)")
        return True
    except Exception:
        # Server replies and database exceptions may contain private data.
        log.error("scheduler: email sync job failed")
        return False

    if summary.failed or summary.partial:
        log.log(
            logging.ERROR if summary.repeated or summary.stale else logging.WARNING,
            "scheduler: email sync incomplete (clean=%d partial=%d failed=%d "
            "repeated=%d stale=%d imported=%d)",
            summary.clean,
            summary.partial,
            summary.failed,
            summary.repeated,
            summary.stale,
            summary.imported,
        )
        return False

    if summary.clean:
        log.info(
            "scheduler: synced %d account(s) in %ss — imported=%d",
            summary.clean,
            (datetime.now(UTC).replace(tzinfo=None) - started).total_seconds(),
            summary.imported,
        )
    else:
        log.debug("scheduler: email sync skipped (no enabled accounts)")
    return True


def _drain_scan_inbox() -> int | None:
    """Drain one batch of pending scan-inbox rows; ``None`` when the drain failed.
    Opens a short-lived session like _run_email_sync."""
    session = SessionLocal()
    try:
        return scan_inbox_service.drain_pending(session)
    except Exception:
        log.exception("scheduler: scan-inbox drain failed")
        return None
    finally:
        session.close()


def run_drain_once() -> int:
    """Drain one batch for a direct caller; a failed drain counts as zero rows."""
    return _drain_scan_inbox() or 0


def _run_scan_drain() -> bool:
    n = _drain_scan_inbox()
    if n:
        log.info("scheduler: scan-inbox drained %d item(s)", n)
    return n is not None


def _resolve_verified_attendance_provider(
    *, retry_transient_reads: bool = False, interactive: bool = False
) -> BioTimeAttendanceProvider | None:
    """Return the installed BioTime adapter when the environment configures one.

    The adapter's transport, envelope, cursor, timezone, and direction handling
    were verified against the installed build before it was written, so an
    enabled configuration no longer risks manufacturing attendance facts from
    guessed semantics. An unset environment still resolves to ``None``, which
    the API reports as `not_configured` rather than silently choosing a fake.
    """
    from app.services.attendance_biotime_provider import build_provider_from_settings

    try:
        return build_provider_from_settings(
            get_settings(),
            retry_transient_reads=retry_transient_reads,
            interactive=interactive,
        )
    except Exception as exc:
        # A malformed URL or timezone must disable sync, never crash the
        # scheduler thread that also runs email and scan-inbox jobs. The type
        # tells a bad setup from a defect without printing a credential.
        log.error(
            "scheduler: attendance provider configuration is unusable (%s)", type(exc).__name__
        )
        return None


def _load_workforce_configuration(session: Session) -> WorkforceConfiguration | None:
    """Read the complete validated configuration, treating absent/incomplete as disabled."""
    try:
        return settings_service.get_workforce_configuration(session)
    except ValueError:
        log.warning("scheduler: workforce jobs skipped (invalid configuration)")
        return None


def _local_day_horizon(now: datetime) -> datetime:
    """The last instant of ``now``'s site-local day, in UTC.

    The register is read a day at a time, so the whole local day - not just the
    part that has already happened - has to be materialized for every shift of
    that day to appear.
    """
    zone = ZoneInfo(workforce_seed_service.SITE_TIMEZONE)
    local_end = datetime.combine(now.astimezone(zone).date(), time.max, tzinfo=zone)
    return local_end.astimezone(UTC)


def _materialize_scheduled_cases(
    session: Session, *, now: datetime, commit_each: bool = False
) -> int:
    """Create every case scheduled for the site's current local day, then evaluate.

    Occurrences alone leave the register empty: the case is what carries one
    person's scheduled shift, and nothing else in the product creates one for a
    scheduled employee who has not punched - which is exactly the employee an
    attendance register exists to show. Manual covers and work overrides also
    need a case even when the person has no permanent roster membership.
    """
    configuration = _load_workforce_configuration(session)
    if configuration is None:
        return 0
    now_utc = now.replace(tzinfo=UTC) if now.tzinfo is None else now.astimezone(UTC)
    horizon = _local_day_horizon(now_utc)
    retention_cutoff = now_utc - timedelta(days=configuration.attendance_retention_days)
    created = 0
    member_ids = set(session.scalars(select(WorkCrewMembership.employee_id).distinct()))
    configured_start: datetime | None = configuration.evaluation_start_at
    if configured_start is None:
        earliest = retention_cutoff
        supplemental_ids: set[str] = set()
    else:
        earliest = max(configured_start, retention_cutoff)
        cutoff = earliest.replace(tzinfo=None)
        coverage_ids = session.scalars(
            select(DutyCover.employee_id).where(
                DutyCover.mode == "replacement",
                DutyCover.cancelled_at.is_(None),
                DutyCover.starts_at <= horizon.replace(tzinfo=None),
                DutyCover.ends_at > cutoff,
            )
        )
        override_ids = session.scalars(
            select(WorkShiftOverride.employee_id).where(
                WorkShiftOverride.assignment_kind == "work",
                WorkShiftOverride.cancelled_at.is_(None),
                WorkShiftOverride.starts_at <= horizon.replace(tzinfo=None),
                WorkShiftOverride.ends_at > cutoff,
                func.coalesce(WorkShiftOverride.correlation_id, "").not_like(
                    f"{workforce_schedule_service.FRIDAY_ROSTER_CORRELATION_PREFIX}%"
                ),
            )
        )
        supplemental_ids = set(coverage_ids).union(override_ids)
    for employee_id in sorted(member_ids | supplemental_ids):
        try:
            # Catches drift left by any past direct edit (a duty-unit change
            # made before this reconciliation existed, or made through any
            # other path) without requiring another edit or a manual repair
            # script. Scoped per employee: a legitimately blocked employee
            # (recorded evidence, a conflicting future membership, a retired
            # mapped crew) must not roll back materialization for everyone
            # else on this tick - they simply keep materializing under their
            # existing membership until the block clears.
            if employee_id in member_ids:
                workforce_schedule_service.reconcile_duty_crew_membership(
                    session, employee_id=employee_id, effective_at=now
                )
        except AppError:
            log.exception(
                "scheduler: duty crew reconciliation blocked for employee %s; "
                "materializing under existing membership",
                employee_id,
            )
        cases = attendance_evaluation_service.materialize_scheduled_cases(
            session,
            employee_id=employee_id,
            horizon=horizon,
            evaluation_start_at=earliest,
            now=now,
        )
        for case in cases:
            attendance_evaluation_service.evaluate_case(
                session,
                case.id,
                evaluated_at=now,
                evaluation_start_at=configuration.evaluation_start_at,
            )
        created += len(cases)
        if commit_each:
            session.commit()
    # Friday duty is issued as a dated override and may not have any crew
    # membership. Wait for its start so a pre-shift revision cannot leave a
    # stale case or move evidence to another employee.
    for case in friday_attendance.materialize_started_fridays(
        session,
        now=now,
        evaluation_start_at=configuration.evaluation_start_at,
        retain_since=now - timedelta(days=configuration.attendance_retention_days),
    ):
        attendance_evaluation_service.evaluate_case(
            session,
            case.id,
            evaluated_at=now,
            evaluation_start_at=configuration.evaluation_start_at,
        )
        created += 1
        if commit_each:
            session.commit()
    return created


def _run_workforce_occurrence_generation() -> None:
    """Materialize the schedule, then the cases whose shift has already started."""
    now = datetime.now(UTC)
    starts_at = now - _WORKFORCE_OCCURRENCE_HISTORY
    ends_at = now + _WORKFORCE_OCCURRENCE_LOOK_AHEAD
    session = SessionLocal()
    try:
        crew_ids = session.scalars(select(WorkCrewSchedule.crew_id).distinct()).all()
        generated = 0
        for crew_id in crew_ids:
            generated += len(
                workforce_schedule_service.generate_occurrences(
                    session,
                    scope=organization_scope(),
                    crew_id=crew_id,
                    starts_at=starts_at,
                    ends_at=ends_at,
                )
            )
            session.commit()
        # Cases follow the occurrences in this run; each employee's case and
        # evaluation remain atomic without holding SQLite's writer for the run.
        materialized = _materialize_scheduled_cases(session, now=now, commit_each=True)
        if generated or materialized:
            log.info(
                "scheduler: generated %d workforce shift occurrence(s), materialized %d case(s)",
                generated,
                materialized,
            )
    except Exception:
        session.rollback()
        log.exception("scheduler: workforce occurrence generation failed")
    finally:
        session.close()


def run_workforce_evaluation_queue_drain_once() -> int:
    """Drain one durable evaluation batch and commit its atomic queue mutation."""
    started = monotonic()
    try:
        with SessionLocal() as session:
            result = attendance_queue_service.drain_evaluation_queue(session, now=datetime.now(UTC))
            session.commit()
    except Exception:
        log.error(
            "scheduler: workforce evaluation queue drain failed category=persistence elapsed_ms=%d",
            int((monotonic() - started) * 1000),
        )
        return 0
    if result.failed:
        log.warning(
            "scheduler: workforce evaluation failed code=EVALUATION_FAILED failed=%d elapsed_ms=%d",
            result.failed,
            int((monotonic() - started) * 1000),
        )
    return result.completed


def _run_workforce_evaluation_queue_drain() -> None:
    completed = run_workforce_evaluation_queue_drain_once()
    if completed:
        log.info("scheduler: evaluated %d workforce queue item(s)", completed)


def _reconcile_leave_excusals(session: Session, *, now: datetime) -> int:
    """Requeue retained cases whose latest evaluation misses an excusing leave.

    Bounded by what the system still keeps and judges: no earlier than the
    evaluation start nor the attendance retention window, through today's site
    date. Dormant without a validated configuration. Flushes, never commits.
    """
    configuration = _load_workforce_configuration(session)
    if configuration is None:
        return 0
    zone = ZoneInfo(workforce_seed_service.SITE_TIMEZONE)
    today = now.astimezone(zone).date()
    since = max(
        configuration.evaluation_start_at.astimezone(zone).date(),
        today - timedelta(days=configuration.attendance_retention_days),
    )
    return workforce_leave.enqueue_unreflected_leave_excusals(
        session,
        since=since,
        until=today,
        now=now,
        evaluation_start_at=configuration.evaluation_start_at,
    )


def _run_workforce_leave_excusal_reconciliation() -> None:
    """Once per process start: apply excusing leaves no mutation re-evaluated.

    Idempotent - a case is queued only while its latest evaluation still misses
    a covering excusing leave - so every restart is safe and cheap once caught up.
    """
    session = SessionLocal()
    try:
        queued = _reconcile_leave_excusals(session, now=datetime.now(UTC))
        session.commit()
        if queued:
            log.info("scheduler: requeued %d case(s) for unapplied excusing leave", queued)
    except Exception:
        session.rollback()
        log.exception("scheduler: workforce leave excusal reconciliation failed")
    finally:
        session.close()


def _run_workforce_retention() -> None:
    """Purge one FK-safe retention batch only with complete validated policy."""
    session = SessionLocal()
    try:
        configuration = _load_workforce_configuration(session)
        if configuration is None:
            log.info("scheduler: workforce retention skipped (configuration unavailable)")
            return
        result = workforce_retention_service.purge_expired_workforce_data(
            session,
            configuration=configuration,
            now=datetime.now(UTC),
        )
        session.commit()
        if any(vars(result).values()):
            log.info("scheduler: workforce retention %s", result)
    except Exception:
        session.rollback()
        log.exception("scheduler: workforce retention failed")
    finally:
        session.close()


def _run_workforce_profile_rebuild() -> None:
    """Relearn every punch habit from the rolling window of stored punches.

    The habits only sharpen as the punch record grows, so this is the loop that
    makes attribution and direction improve without anyone tuning a constant.
    """
    session = SessionLocal()
    try:
        result = attendance_profile_service.rebuild_profiles(session, now=datetime.now(UTC))
        session.commit()
        log.info(
            "scheduler: workforce punch profiles %d for %d employee(s) from %d pair(s)",
            result.profiles,
            result.employees,
            result.pairs,
        )
        for employee_id, rostered, observed in result.mismatches:
            log.warning(
                "scheduler: %s is rostered %s but punches like %s",
                employee_id,
                rostered,
                observed,
            )
    except Exception:
        session.rollback()
        log.exception("scheduler: workforce punch profile rebuild failed")
    finally:
        session.close()


def _punch_freshness_lag(fresh_through: datetime | None, *, at: datetime) -> float | None:
    """Both the scheduler clock and the persisted watermark are UTC."""
    if fresh_through is None:
        return None
    return max(0.0, (at.replace(tzinfo=UTC) - fresh_through.replace(tzinfo=UTC)).total_seconds())


def _report_punch_freshness(
    *,
    previous_lag: float | None,
    checked_before: bool,
    lag: float | None,
    stale_after_minutes: int,
) -> None:
    threshold = stale_after_minutes * 60
    was_stale = checked_before and (previous_lag is None or previous_lag > threshold)
    if lag is None or lag > threshold:
        log.log(
            logging.INFO if was_stale else logging.WARNING,
            "scheduler: workforce punch freshness %s lag_seconds=%s stale_after_seconds=%d",
            "unknown" if lag is None else "stale",
            int(lag) if lag is not None else None,
            threshold,
        )
    elif was_stale:
        log.info("scheduler: workforce punch freshness recovered lag_seconds=%d", int(lag))


def _sync_attendance_stream(
    provider: AttendanceProvider,
    *,
    stream: str,
    now: datetime,
    backfill_start: datetime,
    stale_after_minutes: int,
) -> tuple[int | None, bool]:
    """Commit one page or recorded failure; signal outstanding work."""
    started = monotonic()
    failure: (
        attendance_sync_service.ProviderSyncFailedError
        | attendance_sync_service.ProviderContractDriftError
        | None
    ) = None
    phase = "state"
    try:
        with SessionLocal() as session:
            key = (provider.code, stream)
            state = session.get(AttendanceSyncState, key)
            previous_failures = state.consecutive_failures if state is not None else 0
            frozen_until = state.window_until if state is not None else None
            previous_lag = None
            checked_before = state is not None and state.last_attempt_at is not None
            if stream == "punches" and state is not None and state.last_attempt_at is not None:
                previous_lag = _punch_freshness_lag(state.fresh_through, at=state.last_attempt_at)
            try:
                if stream == "people":
                    imported = attendance_sync_service.sync_people(
                        session, provider=provider, now=now
                    )
                elif stream == attendance_sync_service.PUNCH_SWEEP_STREAM:
                    imported = attendance_sync_service.sweep_recent_punches(
                        session, provider=provider, now=now, backfill_start=backfill_start
                    )
                elif stream == attendance_sync_service.PUNCH_REPLAY_STREAM:
                    imported = attendance_sync_service.reconcile_punches(
                        session, provider=provider, now=now, backfill_start=backfill_start
                    )
                else:
                    imported = attendance_sync_service.sync_punches(
                        session,
                        provider=provider,
                        now=now,
                        backfill_start=backfill_start,
                        stale_after_minutes=stale_after_minutes,
                    )
            except (
                attendance_sync_service.ProviderSyncFailedError,
                attendance_sync_service.ProviderContractDriftError,
            ) as exc:
                if not exc.state_recorded:
                    phase = exc.phase
                    raise
                failure = exc
                imported = None

            state = session.get(AttendanceSyncState, key)
            failures = state.consecutive_failures if state is not None else 0
            freshness = state.fresh_through if state is not None else None
            unfinished = state is not None and state.window_until is not None
            phase = "commit"
            session.commit()
    except Exception:
        # Closing an uncommitted session rolls it back. Never log SQL, vendor
        # exceptions, or tracebacks that could expose request or row details.
        log.error(
            "scheduler: workforce attendance %s sync failed category=persistence phase=%s elapsed_ms=%d",
            stream,
            phase,
            int((monotonic() - started) * 1000),
        )
        return None, False

    elapsed_ms = int((monotonic() - started) * 1000)
    if failure is not None:
        log.log(
            logging.ERROR if failures >= _ATTENDANCE_FAILURE_ESCALATION else logging.WARNING,
            "scheduler: workforce attendance %s sync failed code=%s category=%s phase=%s "
            "http_status=%s consecutive_failures=%d elapsed_ms=%d",
            stream,
            failure.code,
            failure.category,
            failure.phase,
            failure.http_status,
            failures,
            elapsed_ms,
        )
    elif previous_failures:
        log.info(
            "scheduler: workforce attendance %s sync recovered after_failures=%d elapsed_ms=%d",
            stream,
            previous_failures,
            elapsed_ms,
        )
    if stream != "punches":
        return imported, imported is not None and unfinished

    lag = _punch_freshness_lag(freshness, at=now)
    _report_punch_freshness(
        previous_lag=previous_lag,
        checked_before=checked_before,
        lag=lag,
        stale_after_minutes=stale_after_minutes,
    )
    # A resumed page can finish a pre-outage window. Open today's window
    # immediately, even if the old checkpoint is just inside the stale limit.
    more = (
        unfinished
        or (lag is not None and lag > stale_after_minutes * 60)
        or (frozen_until is not None and frozen_until.replace(tzinfo=UTC) < now)
    )
    return imported, imported is not None and more


def _run_workforce_attendance_sync() -> bool:
    """Prioritize live attendance; replay at most one historical page when caught up."""
    if not _attendance_sync_lock.acquire(blocking=False):
        log.info("scheduler: workforce attendance sync skipped (already running)")
        return True
    started = monotonic()
    try:
        with SessionLocal() as session:
            configuration = _load_workforce_configuration(session)
        if configuration is None or not configuration.integration_enabled:
            log.info("scheduler: workforce attendance sync skipped (not configured)")
            return True
        provider = _resolve_verified_attendance_provider(retry_transient_reads=True)
        if provider is None:
            log.warning("scheduler: workforce attendance sync skipped (provider unavailable)")
            return False
        now = datetime.now(UTC)
        try:
            people, _ = _sync_attendance_stream(
                provider,
                stream="people",
                now=now,
                backfill_start=configuration.initial_backfill_start_at,
                stale_after_minutes=configuration.stale_after_minutes,
            )
            live_total = 0
            swept_total = 0
            replayed: int | None = 0
            deadline = started + _ATTENDANCE_CATCHUP_SECONDS
            for _ in range(_MAX_LIVE_PUNCH_PAGES):
                count, more = _sync_attendance_stream(
                    provider,
                    stream="punches",
                    now=now,
                    backfill_start=configuration.initial_backfill_start_at,
                    stale_after_minutes=configuration.stale_after_minutes,
                )
                if count is None:
                    break
                live_total += count
                if not more or monotonic() >= deadline:
                    break
            punches = live_total if count is not None else None
            floor = max(
                configuration.initial_backfill_start_at,
                now - timedelta(days=configuration.punch_retention_days),
            )
            # Runs whatever the other streams returned: an offline clock must
            # not hide scans that BioTime already received. One page is always
            # tried, or slow failures above could use up every run.
            while True:
                count, unswept = _sync_attendance_stream(
                    provider,
                    stream=attendance_sync_service.PUNCH_SWEEP_STREAM,
                    now=now,
                    backfill_start=floor,
                    stale_after_minutes=configuration.stale_after_minutes,
                )
                swept_total += count or 0
                if count is None or not unswept or monotonic() >= deadline:
                    break
            swept = swept_total if count is not None else None
            if (
                punches is not None
                and people is not None
                and not more
                and monotonic() < deadline
                and floor < now - attendance_sync_service.MAX_PUNCH_WINDOW
            ):
                replayed, _ = _sync_attendance_stream(
                    provider,
                    stream=attendance_sync_service.PUNCH_REPLAY_STREAM,
                    now=now,
                    backfill_start=floor,
                    stale_after_minutes=configuration.stale_after_minutes,
                )
        finally:
            provider.close()
        if any(count is not None for count in (people, punches, swept)):
            log.info(
                "scheduler: workforce attendance sync people=%s punches=%s swept=%s replayed=%s "
                "elapsed_ms=%d",
                people,
                punches,
                swept,
                replayed,
                int((monotonic() - started) * 1000),
            )
    except Exception:
        log.error(
            "scheduler: workforce attendance sync job failed elapsed_ms=%d",
            int((monotonic() - started) * 1000),
        )
        return False
    else:
        return None not in (people, punches, swept, replayed)
    finally:
        _attendance_sync_lock.release()


def _run_grant_sweep() -> None:
    with SessionLocal() as session:
        try:
            n = perm_service.sweep_expired_grants(session)
            if n:
                log.info("scheduler: revoked %d expired permission grant(s)", n)
        except Exception:
            log.exception("scheduler: grant sweep failed")


def _run_notify_retry() -> None:
    with SessionLocal() as session:
        try:
            n = notify_dispatch.retry_queued(session)
            n += announce_service.fail_interrupted_sends(session)
            n += inmate_violation_whatsapp.retry_due(session)
            if n:
                log.info("scheduler: %d queued WhatsApp message(s) finalized", n)
        except Exception:
            log.exception("scheduler: notify retry failed")


def _run_notify_delivery_poll() -> None:
    with SessionLocal() as session:
        try:
            n = notify_dispatch.poll_deliveries(session)
            if n:
                log.info("scheduler: %d message(s) reached a terminal delivery state", n)
        except Exception:
            log.exception("scheduler: delivery poll failed")


def _run_openwa_health() -> None:
    if not get_settings().openwa_enabled:
        return
    try:
        ok = openwa_client.health()
        notify_dispatch.record_health(ok)
        if portal_session := get_settings().openwa_portal_session:
            notify_dispatch.record_portal_health(openwa_client.health(portal_session))
    except Exception:
        log.exception("scheduler: openwa health check failed")


def _run_monthly_digest() -> None:
    """Send the annual-leave digest to every mapped unit's supervisors."""
    cfg = get_settings()
    if not (cfg.openwa_enabled or cfg.sms_enabled):
        return
    try:
        with SessionLocal() as session, digest_service.SEND_LOCK:
            result = digest_service.send_all_digests(session, month=date.today(), sent_by=None)
        log.info(
            "scheduler: monthly leave digest sent=%d skips=%d",
            result.sent,
            len(result.skips),
        )
    except Exception:
        log.exception("scheduler: monthly leave digest failed")


# The notification title is always the app name, in both languages, because the
# installed PWA already shows it as the grey header — keeping it as the bold line
# is what the operator asked for. All the useful, specific detail lives in the
# body. ``_KIND_META`` only holds each kind's section deep-link now.
_APP_NAME = "GSSG Manager"
_KIND_META: dict[str, str] = {
    # Open to every assignee, with or without Records.
    "approval": "/books/approvals",
    "review": "/books/approvals",
    "decision": "/books/approvals?tab=sent",
    "scan": "/scan-inbox",
    "email": "/ledger/email",
    "scanback": "/scan-back",
    "inbox": "/ledger?tab=books&box=inbox",
    "monthly_review": notification_service.MONTHLY_TASKS_URL,
    "monthly_approval": notification_service.MONTHLY_TASKS_URL,
    "portal_phone": "/employee-requests",
}


def _localized(en: str, ar: str) -> dict[str, tuple[str, str]]:
    """Title is the app name in both languages; body is the localized copy."""
    return {"en": (_APP_NAME, en), "ar": (_APP_NAME, ar)}


def _attachments_line(n: int) -> tuple[str, str]:
    """The email body's attachment ("size") line, EN/AR. Empty when none."""
    if not n:
        return "", ""
    en = "1 attachment" if n == 1 else f"{n} attachments"
    ar = "مرفق واحد" if n == 1 else f"{n} مرفقات"
    return en, ar


def _email_push(
    new_items: list[notification_service.ActionableItem], section_url: str
) -> tuple[dict[str, tuple[str, str]], str]:
    """Email push — name the sender, subject, a content preview and attachment
    count (single), or summarize the burst and name the latest (several)."""
    n = len(new_items)
    if n == 1:
        it = new_items[0]
        sender = it.requester or "Unknown sender"
        subject = it.subject or "(no subject)"
        att_en, att_ar = _attachments_line(it.attachments)
        en_lines = [f"New email · {sender}", subject]
        ar_lines = [f"بريد جديد · {sender}", subject]
        if it.preview:
            en_lines.append(it.preview)
            ar_lines.append(it.preview)
        if att_en:
            en_lines.append(att_en)
            ar_lines.append(att_ar)
        return _localized("\n".join(en_lines), "\n".join(ar_lines)), it.url
    latest = new_items[0]
    who = latest.requester or "Unknown sender"
    subj = latest.subject or "(no subject)"
    return (
        _localized(
            f"{n} new emails\nLatest · {who} — {subj}",
            f"""{n} رسائل بريد جديدة
الأحدث · {who} — {subj}""",
        ),
        section_url,
    )


def _doc_push(
    kind: str,
    new_items: list[notification_service.ActionableItem],
    section_url: str,
) -> tuple[dict[str, tuple[str, str]], str]:
    """Approval / review push — name the record, who it's from, deep-link to it
    (single); count the queue (several)."""
    n = len(new_items)
    is_sign = kind == "approval"
    if n == 1:
        it = new_items[0]
        subj = f" — {it.subject}" if it.subject else ""
        from_en = f"\nFrom {it.requester}" if it.requester else ""
        requester_ar = it.requester_ar or it.requester
        from_ar = f"\nمن {requester_ar}" if requester_ar else ""
        head_en = "Signature needed" if is_sign else "Review needed"
        head_ar = "بانتظار توقيعك" if is_sign else "بانتظار مراجعتك"
        return (
            _localized(
                f"{head_en} · {it.label}{subj}{from_en}",
                f"{head_ar} · {it.label}{subj}{from_ar}",
            ),
            it.url,
        )
    noun_en = "documents awaiting your signature" if is_sign else "documents awaiting your review"
    noun_ar = "مستندات بانتظار توقيعك" if is_sign else "مستندات بانتظار مراجعتك"
    return _localized(f"{n} {noun_en}", f"{n} {noun_ar}"), section_url


def _decision_push(
    new_items: list[notification_service.ActionableItem], section_url: str
) -> tuple[dict[str, tuple[str, str]], str]:
    """Tell the submitter what the signing manager decided, never an action request."""
    if len(new_items) == 1:
        item = new_items[0]
        verdicts = {
            "approved": ("Approved", "تمت الموافقة"),
            "rejected": ("Rejected", "مرفوض"),
            "returned": ("Returned to you", "مُعاد إليك"),
        }
        en, ar = verdicts[item.verdict or ""]
        if item.verdict == "approved" and item.is_report:
            en, ar = "Reviewed", "تمت المراجعة"
        subject = f" — {item.subject}" if item.subject else ""
        by_en = f"\nBy {item.requester}" if item.requester else ""
        requester_ar = item.requester_ar or item.requester
        by_ar = f"\nبواسطة {requester_ar}" if requester_ar else ""
        return (
            _localized(
                f"{en} · {item.label}{subject}{by_en}",
                f"{ar} · \u2066{item.label}\u2069{subject}{by_ar}",
            ),
            item.url,
        )
    count = len(new_items)
    return (
        _localized(
            f"{count} decisions on your records",
            f"قرارات على معاملاتك · \u2066{count}\u2069",
        ),
        section_url,
    )


def _inbox_push(
    new_items: list[notification_service.ActionableItem], section_url: str
) -> tuple[dict[str, tuple[str, str]], str]:
    """Direct sends expose record details only for a single general record."""
    n = len(new_items)
    if n == 1:
        it = new_items[0]
        if it.confidential:
            return _localized("New record sent to you", "لديك معاملة جديدة"), it.url
        subject = f" — {it.subject}" if it.subject else ""
        from_en = f"\nFrom {it.requester}" if it.requester else ""
        requester_ar = it.requester_ar or it.requester
        from_ar = f"\nمن {requester_ar}" if requester_ar else ""
        return (
            _localized(
                f"New record sent to you · {it.label}{subject}{from_en}",
                f"لديك معاملة جديدة · {it.label}{subject}{from_ar}",
            ),
            it.url,
        )
    return (
        _localized(
            f"{n} new records sent to you",
            f"لديك معاملات جديدة · \u2066{n}\u2069",
        ),
        section_url,
    )


def _monthly_push(
    kind: str,
    new_items: list[notification_service.ActionableItem],
    section_url: str,
) -> tuple[dict[str, tuple[str, str]], str]:
    """Monthly report handoffs are recorded review/approval, not Book signing."""
    approval = kind == "monthly_approval"
    stage_en = "approval" if approval else "review"
    stage_ar = "اعتمادك" if approval else "مراجعتك"
    if len(new_items) == 1:
        item = new_items[0]
        return (
            _localized(
                f"Monthly inmate violations report · {item.label}\nAwaiting your {stage_en}",
                f"""تقرير مخالفات النزلاء الشهري · \u2066{item.label}\u2069
بانتظار {stage_ar}""",
            ),
            item.url,
        )
    count = len(new_items)
    return (
        _localized(
            f"{count} monthly inmate violations reports awaiting your {stage_en}",
            f"تقارير مخالفات النزلاء الشهرية بانتظار {stage_ar} · \u2066{count}\u2069",
        ),
        section_url,
    )


def _scan_push(
    new_items: list[notification_service.ActionableItem], section_url: str
) -> tuple[dict[str, tuple[str, str]], str]:
    """Scan-inbox push — a scanned document is waiting to be reviewed/routed."""
    n = len(new_items)
    if n == 1:
        label = new_items[0].label
        return (
            _localized(
                f"New scan to review · {label}\nWaiting in your scan inbox",
                f"""ملف ممسوح جديد للمراجعة · {label}
بانتظار المراجعة في صندوق الوارد""",
            ),
            new_items[0].url,
        )
    return (
        _localized(
            f"{n} scanned documents awaiting your review",
            f"{n} مستندات ممسوحة بانتظار مراجعتك",
        ),
        section_url,
    )


def _ar_records_waiting(n: int) -> str:
    """Arabic count-noun agreement for n>=2 stranded records, matching the CLDR
    Arabic plural rule and word-for-word the same phrasing as ar.json's
    ``scanBack.gate.title_*`` family — two/few/many/other. Not a general-purpose
    pluralizer; only this one phrase, only for the push body's n>=2 case."""
    if n == 2:
        return "سجلان بانتظار نسختهما الموقّعة"
    if 3 <= n % 100 <= 10:
        return f"{n} سجلات بانتظار نسختها الموقّعة"
    if 11 <= n % 100 <= 99:
        return f"{n} سجلاً بانتظار نسخته الموقّعة"
    return f"{n} سجل بانتظار نسخته الموقّعة"


def _scanback_push(
    new_items: list[notification_service.ActionableItem], section_url: str
) -> tuple[dict[str, tuple[str, str]], str]:
    """Scan-back push — a printed paper was signed but never scanned into the app.

    Deliberately NOT routed through `_doc_push`: that copy says "Signature
    needed", which is the opposite ask. Here the signature already exists on
    paper; what's missing is the upload.
    """
    n = len(new_items)
    if n == 1:
        it = new_items[0]
        subj = f" — {it.subject}" if it.subject else ""
        return (
            _localized(
                f"Signed copy not filed · {it.label}{subj}\nScan it into the record",
                f"""لم تُرفع النسخة الموقّعة · {it.label}{subj}
امسحها وأرفقها بالسجل""",
            ),
            it.url,
        )
    return (
        _localized(
            f"{n} records waiting for their signed copy",
            _ar_records_waiting(n),
        ),
        section_url,
    )


def _ar_phones_waiting(n: int) -> str:
    if n == 2:
        return "جوالان لموظفين بانتظار موافقتك"
    if 3 <= n % 100 <= 10:
        return f"{n} جوالات لموظفين بانتظار موافقتك"
    if 11 <= n % 100 <= 99:
        return f"{n} جوالًا لموظفين بانتظار موافقتك"
    return f"{n} جوال لموظفين بانتظار موافقتك"


def _phone_push(
    new_items: list[notification_service.ActionableItem], section_url: str
) -> tuple[dict[str, tuple[str, str]], str]:
    """An employee cannot open their page until the office approves the phone."""
    n = len(new_items)
    if n == 1:
        it = new_items[0]
        return (
            _localized(
                f"Phone waiting for approval · {it.requester}\nAsk for the number it shows first",
                f"""جوال بانتظار موافقتك · {it.requester_ar}
اسأل أولًا عن الرقم الظاهر عليه""",
            ),
            it.url,
        )
    return (
        _localized(f"{n} employee phones waiting for approval", _ar_phones_waiting(n)),
        section_url,
    )


def _build_push(
    kind: str,
    new_items: list[notification_service.ActionableItem],
    section_url: str,
) -> tuple[dict[str, tuple[str, str]], str]:
    """Localized {lang: (title, body)} pairs + the click deep-link URL.

    Title is always the app name; the body is specific, professional copy that
    says exactly what arrived. Dispatches per kind.
    """
    if kind == "email":
        return _email_push(new_items, section_url)
    if kind == "inbox":
        return _inbox_push(new_items, section_url)
    if kind == "decision":
        return _decision_push(new_items, section_url)
    if kind == "scan":
        return _scan_push(new_items, section_url)
    if kind == "scanback":
        return _scanback_push(new_items, section_url)
    if kind in {"monthly_review", "monthly_approval"}:
        return _monthly_push(kind, new_items, section_url)
    if kind == "portal_phone":
        return _phone_push(new_items, section_url)
    return _doc_push(kind, new_items, section_url)


def _notify_user(session: Session, user: User) -> None:
    """Push each NEW owned actionable item once, deep-linked, in the device's
    language. State lives in the durable ``push_sent`` ledger, so restarts no
    longer replay still-open items."""
    already_by_kind = push_service.sent_refs_by_kind(session, user.id)
    items = notification_service.actionable_items(
        session, user, announced_emails=already_by_kind.get("email", frozenset())
    )
    by_kind: dict[str, list[notification_service.ActionableItem]] = {}
    for it in items:
        by_kind.setdefault(it.kind, []).append(it)
    for kind, section_url in _KIND_META.items():
        current = by_kind.get(kind, [])
        current_refs = {it.ref for it in current}
        already = already_by_kind.get(kind, set())
        new_items = [it for it in current if it.ref not in already]
        # Forget items that are no longer actionable (lets a recurring one re-fire).
        if not already <= current_refs:
            push_service.prune_sent(session, user.id, kind, current_refs)
        if not new_items:
            continue
        # A request may have pushed one of these itself since the list was read.
        pushed = push_service.sent_refs_by_kind(session, user.id).get(kind, set())
        new_items = [it for it in new_items if it.ref not in pushed]
        if not new_items:
            continue
        if kind == "inbox" and not perm_service.has_capability(session, user, "books.ledger"):
            section_url = new_items[0].url  # Their only way in is a record sent to them.
        messages, url = _build_push(kind, new_items, section_url)
        push_service.send_to_user(session, user.id, messages, url)
        push_service.mark_sent(session, user.id, kind, [it.ref for it in new_items])


def _run_push_notifier() -> None:
    """Notify each active user about genuinely-new actionable items only.

    Per-item, durable dedup (``push_sent``): a still-open item is pushed once,
    never re-sent on the next tick or after a restart. Each push carries a
    deep-link URL so the click opens the exact item, and is localized to the
    subscribing device's language (Arabic on Arabic phones).
    """
    with SessionLocal() as session:
        users = list(session.scalars(select(User).where(User.status == "active")))
        for user in users:
            user_id = user.id
            try:
                _notify_user(session, user)
            except Exception:
                session.rollback()  # or every later user fails on the same session
                log.exception("scheduler: push notifier failed for user %s", user_id)


def _run_leave_ending_reminder() -> None:
    """Daily 09:00 Asia/Dubai — remind Approved Annual Leaves ending in 2 days."""
    with SessionLocal() as session:
        try:
            n = notify_dispatch.send_ending_reminders(session)
            if n:
                log.info("scheduler: %d leave-ending reminder(s) sent", n)
        except Exception:
            log.exception("scheduler: leave-ending reminder failed")


def _reconcile_department_tasks() -> None:
    """Return orphaned assignments to the queue. Reads always check membership live."""
    from app.db.repos._locking import begin_immediate_if_idle
    from app.services import ld_tasks

    with SessionLocal() as session:
        begin_immediate_if_idle(session)
        ld_tasks.reconcile_departures(session)
        session.commit()


def _run_vehicle_reminders() -> None:
    """Daily 09:10 Asia/Dubai — send due vehicle licence and maintenance pushes."""
    with SessionLocal() as session:
        try:
            n = vehicle_reminder_service.send_due_reminders(
                session,
                today=datetime.now(ZoneInfo("Asia/Dubai")).date(),
            )
            if n:
                log.info("scheduler: %d vehicle reminder(s) sent", n)
        except Exception:
            log.exception("scheduler: vehicle reminders failed")


def _run_expiry_reminders() -> bool:
    """09:20 Asia/Dubai — expiry threshold pushes, counts only.

    Runs again each hour until 16:20: a person already told today is skipped, and one
    missed because the server or the internet was down still gets the day's reminder.
    """
    with SessionLocal() as session:
        try:
            result = expiry_reminder_service.send_due_reminders(
                session,
                today=datetime.now(ZoneInfo("Asia/Dubai")).date(),
            )
        except Exception:
            log.exception("scheduler: expiry reminders failed")
            return False
    if result.failed:
        log.error(
            "scheduler: expiry reminders incomplete sent=%d failed=%d",
            result.sent,
            result.failed,
        )
        return False
    if result.sent:
        log.info("scheduler: %d expiry reminder(s) sent", result.sent)
    return True


_DEPARTURE_LABELS: Final[dict[str, tuple[str, str]]] = {
    EMPLOYEE_STATUS_RESIGNED: ("Resigned", "مستقيل"),
    EMPLOYEE_STATUS_TERMINATED: ("Terminated", "مفصول"),
    EMPLOYEE_STATUS_TRANSFERRED: ("Transferred", "منقول"),
}


def _isolate(s: str) -> str:
    """Wrap a fragment so it can't scramble the Arabic text around it.

    A G-number like ``G9600`` mixes a strong-L letter with digits, so the bidi
    algorithm won't unify it the way it does a pure-digit date — parenthesised
    mid-sentence it flips.

    U+2068 FIRST STRONG ISOLATE, not U+2066 LRI: this wraps values whose
    direction isn't known here (``name_ar`` falls back to a Latin name), and
    FSI takes its direction from the first strong character instead of forcing
    LTR. Closed by U+2069 PDI. Same pair as ``frontend/src/lib/bidi.ts`` — the
    controls are invisible in an editor, so verify by codepoint, not by eye.
    """
    return f"⁨{s}⁩"


def _run_pending_departure_flip() -> None:
    """Daily 09:05 Asia/Dubai — apply scheduled departures that have come due.

    An employee whose resignation, termination or transfer was dated in the
    future stayed Active through their notice period; today they become what
    ``pending_status`` says. Admins get one in-app notification per flip.
    Afterwards, temporary transfers whose return date has come are returned to
    Active (its own try/except) with an "ended" notice.

    Employees are never messaged by this job.
    """
    with SessionLocal() as session:
        try:
            moved = employee_service.apply_due_departures(session)
        except Exception:
            log.exception("scheduler: pending-departure flip failed")
            moved = []
        try:
            returned = employee_service.apply_due_transfer_returns(session)
        except Exception:
            log.exception("scheduler: transfer-return job failed")
            returned = []
        if not moved and not returned:
            return
        log.info(
            "scheduler: %d scheduled departure(s) applied, %d transfer(s) ended",
            len(moved),
            len(returned),
        )
        try:
            admins = admin_notify.active_admins(session)
        except Exception:
            log.exception("scheduler: could not list admins for departure notice")
            return
        for emp in moved:
            labels = _DEPARTURE_LABELS.get(emp.status)
            if labels is None:
                # Never say "Terminated" about a real person on a fallback.
                log.warning(
                    "scheduler: unexpected status %r for %s, no departure notice",
                    emp.status,
                    emp.id,
                )
                continue
            status_en, status_ar = labels
            name_ar = emp.name_ar or emp.name_en
            ref = _isolate(f"({emp.id})")
            if emp.status == EMPLOYEE_STATUS_TRANSFERRED:
                # The site is required on entry; a hand-edited row without one
                # still reads as a transfer, just without the destination.
                site_en = f" to {emp.transfer_site}" if emp.transfer_site else ""
                site_ar = f" إلى {_isolate(emp.transfer_site)}" if emp.transfer_site else ""
                messages = {
                    "en": (
                        "GSSG Manager",
                        f"Transfer applied\n{emp.name_en} ({emp.id}) transferred{site_en}",
                    ),
                    "ar": (
                        "GSSG Manager",
                        f"تم تطبيق النقل\n{_isolate(name_ar)} {ref} نُقل{site_ar}",
                    ),
                }
            else:
                messages = {
                    "en": (
                        "GSSG Manager",
                        f"Departure applied\n{emp.name_en} ({emp.id}) is now {status_en}",
                    ),
                    "ar": (
                        "GSSG Manager",
                        f"تم تطبيق المغادرة\n{_isolate(name_ar)} {ref} الآن {status_ar}",
                    ),
                }
            url = f"/employees/{emp.id}"
            for admin in admins:
                try:
                    push_service.send_to_user(session, admin.id, messages, url)
                except Exception:
                    log.exception("scheduler: departure notice failed for admin %s", admin.id)
        for emp, _returned_on, _site in returned:
            name_ar = emp.name_ar or emp.name_en
            ref = _isolate(f"({emp.id})")
            messages = {
                "en": (
                    "GSSG Manager",
                    f"Transfer ended\n{emp.name_en} ({emp.id}) returned to Active",
                ),
                "ar": (
                    "GSSG Manager",
                    f"انتهى النقل\n{_isolate(name_ar)} {ref} عاد إلى الخدمة",
                ),
            }
            url = f"/employees/{emp.id}"
            for admin in admins:
                try:
                    push_service.send_to_user(session, admin.id, messages, url)
                except Exception:
                    log.exception("scheduler: transfer-end notice failed for admin %s", admin.id)


def _disabled_in_environment() -> bool:
    """Tests trigger lifespan via TestClient; dev .env can disable jobs too."""
    return "pytest" in sys.modules or get_settings().disable_scheduler


def _log_job_timing(event: JobExecutionEvent) -> None:
    """One ``scheduler_job_timing`` line per job run (performance plan, Phase 0).

    Measured from the scheduled fire time, so it includes the (normally
    millisecond) dispatch delay. APScheduler dispatches its "submitted" event
    after the job may already have finished, so that is not a usable start."""
    log.info(
        "scheduler_job_timing",
        extra={
            "job": event.job_id,
            # A handled failure returns False. None and zero counts are not failures.
            "ok": event.exception is None and event.retval is not False,
            "run_ms": round(
                (datetime.now(UTC) - event.scheduled_run_time).total_seconds() * 1000, 1
            ),
        },
    )


def start() -> None:
    """Boot the scheduler. Idempotent — calling twice is a no-op."""
    global _scheduler
    if _disabled_in_environment():
        log.info("scheduler: disabled (pytest or GSSG_DISABLE_SCHEDULER)")
        return
    with _lock:
        if _scheduler is not None and _scheduler.running:
            return
        _scheduler = BackgroundScheduler(
            daemon=True,
            timezone="UTC",
            job_defaults={"coalesce": True, "max_instances": 1, "misfire_grace_time": 60},
        )
        _scheduler.add_listener(_log_job_timing, EVENT_JOB_EXECUTED | EVENT_JOB_ERROR)
        _scheduler.start()
        log.info("scheduler started")
    reschedule_email_sync()
    with _lock:
        if _scheduler is not None and _scheduler.running:
            _scheduler.add_job(
                _run_workforce_occurrence_generation,
                trigger=IntervalTrigger(minutes=_WORKFORCE_OCCURRENCE_INTERVAL_MINUTES),
                id=_WORKFORCE_OCCURRENCE_JOB_ID,
                replace_existing=True,
            )
            log.info(
                "scheduler: workforce occurrence generation every %d min",
                _WORKFORCE_OCCURRENCE_INTERVAL_MINUTES,
            )
            _scheduler.add_job(
                _run_workforce_evaluation_queue_drain,
                trigger=IntervalTrigger(minutes=_WORKFORCE_QUEUE_DRAIN_INTERVAL_MINUTES),
                id=_WORKFORCE_QUEUE_DRAIN_JOB_ID,
                replace_existing=True,
            )
            log.info(
                "scheduler: workforce evaluation queue drain every %d min",
                _WORKFORCE_QUEUE_DRAIN_INTERVAL_MINUTES,
            )
            _scheduler.add_job(
                _run_workforce_retention,
                trigger=CronTrigger(hour=3, minute=0, timezone="Asia/Dubai"),
                id=_WORKFORCE_RETENTION_JOB_ID,
                replace_existing=True,
            )
            log.info("scheduler: workforce retention daily at 03:00 Asia/Dubai")
            _scheduler.add_job(
                _run_workforce_profile_rebuild,
                trigger=CronTrigger(hour=3, minute=20, timezone="Asia/Dubai"),
                id=_WORKFORCE_PROFILE_JOB_ID,
                replace_existing=True,
            )
            log.info("scheduler: workforce punch profiles daily at 03:20 Asia/Dubai")
            _scheduler.add_job(
                _run_workforce_leave_excusal_reconciliation,
                trigger="date",
                run_date=datetime.now(UTC),
                id=_WORKFORCE_LEAVE_EXCUSAL_JOB_ID,
                replace_existing=True,
            )
            log.info("scheduler: workforce leave excusal reconciliation once at start")
            if not get_settings().dev_mode:
                _scheduler.add_job(
                    holiday_announcements.refresh_scheduled,
                    trigger=IntervalTrigger(hours=12),
                    next_run_time=datetime.now(UTC),
                    id="workforce-uae-holiday-news",
                    replace_existing=True,
                )
            _scheduler.add_job(
                _run_scan_drain,
                trigger=IntervalTrigger(minutes=_SCAN_DRAIN_INTERVAL_MINUTES),
                id=_SCAN_DRAIN_JOB_ID,
                replace_existing=True,
            )
            log.info("scheduler: scan-inbox drain every %d min", _SCAN_DRAIN_INTERVAL_MINUTES)
            _scheduler.add_job(
                _run_push_notifier,
                trigger=IntervalTrigger(minutes=_PUSH_NOTIFIER_INTERVAL_MINUTES),
                id=_PUSH_NOTIFIER_JOB_ID,
                replace_existing=True,
            )
            log.info("scheduler: push notifier every %d min", _PUSH_NOTIFIER_INTERVAL_MINUTES)
            _scheduler.add_job(
                _run_grant_sweep,
                trigger=IntervalTrigger(minutes=_GRANT_SWEEP_INTERVAL_MINUTES),
                id=_GRANT_SWEEP_JOB_ID,
                replace_existing=True,
            )
            log.info("scheduler: grant sweep every %d min", _GRANT_SWEEP_INTERVAL_MINUTES)
            if get_settings().portal_host:
                _scheduler.add_job(
                    portal_service.cleanup_request_files,
                    trigger=IntervalTrigger(hours=1),
                    id="portal-file-cleanup",
                    replace_existing=True,
                )
            _scheduler.add_job(
                _run_notify_retry,
                trigger=IntervalTrigger(minutes=_NOTIFY_RETRY_INTERVAL_MINUTES),
                id=_NOTIFY_RETRY_JOB_ID,
                replace_existing=True,
            )
            log.info("scheduler: notify retry every %d min", _NOTIFY_RETRY_INTERVAL_MINUTES)
            _scheduler.add_job(
                _run_notify_delivery_poll,
                trigger=IntervalTrigger(minutes=_NOTIFY_DELIVERY_POLL_INTERVAL_MINUTES),
                id=_NOTIFY_DELIVERY_POLL_JOB_ID,
                replace_existing=True,
            )
            log.info(
                "scheduler: delivery poll every %d min",
                _NOTIFY_DELIVERY_POLL_INTERVAL_MINUTES,
            )
            _scheduler.add_job(
                _run_openwa_health,
                trigger=IntervalTrigger(minutes=_OPENWA_HEALTH_INTERVAL_MINUTES),
                id=_OPENWA_HEALTH_JOB_ID,
                replace_existing=True,
            )
            log.info("scheduler: openwa health every %d min", _OPENWA_HEALTH_INTERVAL_MINUTES)
            _scheduler.add_job(
                _run_monthly_digest,
                trigger=CronTrigger(day=1, hour=8, minute=0, timezone="Asia/Dubai"),
                id=_DIGEST_JOB_ID,
                replace_existing=True,
            )
            log.info("scheduler: monthly leave digest on the 1st at 08:00 Asia/Dubai")
            _scheduler.add_job(
                _run_leave_ending_reminder,
                trigger=CronTrigger(hour=9, minute=0, timezone="Asia/Dubai"),
                id=_LEAVE_ENDING_JOB_ID,
                replace_existing=True,
            )
            log.info("scheduler: leave-ending reminder daily at 09:00 Asia/Dubai")
            _scheduler.add_job(
                _run_pending_departure_flip,
                trigger=CronTrigger(hour=9, minute=5, timezone="Asia/Dubai"),
                id=_DEPARTURE_FLIP_JOB_ID,
                replace_existing=True,
            )
            log.info("scheduler: pending-departure flip daily at 09:05 Asia/Dubai")
            _scheduler.add_job(
                _reconcile_department_tasks,
                trigger=IntervalTrigger(minutes=15),
                id="ledger_department_tasks",
                replace_existing=True,
            )
            _scheduler.add_job(
                _run_vehicle_reminders,
                trigger=CronTrigger(hour=9, minute=10, timezone="Asia/Dubai"),
                id=_VEHICLE_REMINDER_JOB_ID,
                replace_existing=True,
            )
            log.info("scheduler: vehicle reminders daily at 09:10 Asia/Dubai")
            _scheduler.add_job(
                _run_expiry_reminders,
                trigger=CronTrigger(hour="9-16", minute=20, timezone="Asia/Dubai"),
                id=_EXPIRY_REMINDER_JOB_ID,
                replace_existing=True,
            )
            log.info("scheduler: expiry reminders at 09:20 Asia/Dubai, retried hourly to 16:20")
    reschedule_workforce_sync()


def shutdown() -> None:
    """Tear down — called from the FastAPI lifespan."""
    global _scheduler
    with _lock:
        if _scheduler is None:
            return
        try:
            _scheduler.shutdown(wait=False)
        except Exception:
            log.exception("scheduler shutdown failed")
        _scheduler = None
        log.info("scheduler stopped")


def reschedule_email_sync() -> None:
    """Re-read the configured interval and add/replace/remove the job.

    Safe to call from any thread (e.g. from the upsert_account route).
    """
    with _lock:
        if _scheduler is None or not _scheduler.running:
            return

        interval_minutes = 0
        session = SessionLocal()
        try:
            intervals = [
                int(a.sync_interval_minutes)
                for a in email_service.list_enabled_accounts(session)
                if a.sync_interval_minutes and a.sync_interval_minutes > 0
            ]
            interval_minutes = min(intervals) if intervals else 0
        finally:
            session.close()

        # Existing job — remove first so we can re-add with the new interval.
        existing = _scheduler.get_job(_EMAIL_SYNC_JOB_ID)
        if existing is not None:
            _scheduler.remove_job(_EMAIL_SYNC_JOB_ID)

        if interval_minutes <= 0:
            log.info("scheduler: email sync disabled")
            return

        _scheduler.add_job(
            _run_email_sync,
            trigger=IntervalTrigger(minutes=interval_minutes),
            id=_EMAIL_SYNC_JOB_ID,
            replace_existing=True,
            next_run_time=datetime.now(UTC),  # fire once on (re)schedule
        )
        log.info("scheduler: email sync every %d min", interval_minutes)


def reschedule_workforce_sync() -> None:
    """Apply the validated workforce integration cadence without guessing a provider."""
    with _lock:
        if _scheduler is None or not _scheduler.running:
            return

        configuration = None
        session = SessionLocal()
        try:
            configuration = _load_workforce_configuration(session)
        except Exception:
            log.error("scheduler: workforce sync configuration lookup failed")
        finally:
            session.close()

        existing = _scheduler.get_job(_WORKFORCE_ATTENDANCE_SYNC_JOB_ID)
        if existing is not None:
            _scheduler.remove_job(_WORKFORCE_ATTENDANCE_SYNC_JOB_ID)

        if configuration is None or not configuration.integration_enabled:
            log.info("scheduler: workforce attendance sync disabled (not configured)")
            return
        if _resolve_verified_attendance_provider() is None:
            log.info("scheduler: workforce attendance sync disabled (provider unavailable)")
            return

        _scheduler.add_job(
            _run_workforce_attendance_sync,
            trigger=IntervalTrigger(minutes=configuration.sync_interval_minutes),
            id=_WORKFORCE_ATTENDANCE_SYNC_JOB_ID,
            replace_existing=True,
            next_run_time=datetime.now(UTC),
        )
        log.info(
            "scheduler: workforce attendance sync every %d min",
            configuration.sync_interval_minutes,
        )


__all__ = [
    "_run_leave_ending_reminder",
    "_run_monthly_digest",
    "_run_notify_delivery_poll",
    "_run_notify_retry",
    "_run_openwa_health",
    "_run_pending_departure_flip",
    "_run_push_notifier",
    "reschedule_email_sync",
    "reschedule_workforce_sync",
    "run_drain_once",
    "run_workforce_evaluation_queue_drain_once",
    "shutdown",
    "start",
]
