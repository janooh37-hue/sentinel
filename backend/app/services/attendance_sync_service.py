"""Page-atomic import of normalized attendance provider facts.

Callers supply the provider and own the transaction. The only retry is inside the
provider read; the importer applies a fetched page once.
"""

from __future__ import annotations

import json
from collections.abc import Callable, Sequence
from datetime import UTC, datetime, timedelta
from hashlib import sha256
from itertools import batched

from sqlalchemy import select
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from app.db.workforce_models import (
    AttendanceProviderPerson,
    AttendancePunch,
    AttendanceSyncState,
)
from app.services.attendance_biotime_provider import BioTimeContractError
from app.services.attendance_provider import (
    DEFAULT_STALE_AFTER_MINUTES,
    AttendanceProvider,
    ProviderPage,
    ProviderPerson,
    ProviderPunch,
)

#: Leave room for the provider bind even under SQLite's 999-variable limit.
_LOOKUP_BATCH_SIZE = 900


class ProviderContractDriftError(RuntimeError):
    """A supposedly immutable provider event changed under its stable identity."""

    code = "PROVIDER_CONTRACT_DRIFT"
    category = "contract"
    phase = "import"
    http_status: int | None = None
    state_recorded = False

    def __init__(self) -> None:
        super().__init__("Provider contract drift detected for an immutable event")


class ProviderSyncFailedError(RuntimeError):
    """A sync failure with only safe diagnostics, not vendor or database text."""

    code = "PROVIDER_SYNC_FAILED"

    def __init__(
        self,
        stream: str,
        *,
        category: str = "provider",
        phase: str = "read",
        http_status: int | None = None,
    ) -> None:
        self.stream = stream
        self.category = category
        self.phase = phase
        self.http_status = http_status
        self.state_recorded = False
        super().__init__(f"Provider {stream} page import failed")


class TerminalStaleError(ProviderSyncFailedError):
    """API access alone does not establish coverage for automatic absences."""

    code = "TERMINAL_STALE"

    def __init__(self) -> None:
        super().__init__("punches", category="terminal", phase="heartbeat")

    def __str__(self) -> str:
        return "Attendance terminal coverage is incomplete. Check connectivity and pending uploads."


def _aware_utc(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value.replace(tzinfo=UTC)
    return value.astimezone(UTC)


def _naive_utc(value: datetime) -> datetime:
    return _aware_utc(value).replace(tzinfo=None)


def _state(db: Session, *, provider: str, stream: str) -> AttendanceSyncState:
    state = db.get(AttendanceSyncState, {"provider": provider, "stream": stream})
    if state is None:
        state = AttendanceSyncState(provider=provider, stream=stream, consecutive_failures=0)
        db.add(state)
    return state


def _normalize_direction(value: str | None) -> str:
    normalized = (value or "").strip().lower()
    return normalized if normalized in {"in", "out"} else "unknown"


def _normalized_punch_hash(punch: ProviderPunch) -> str:
    """Hash only the normalized immutable contract fields, never a vendor payload."""

    payload = {
        "device_id": punch.device_id,
        "device_name": punch.device_name,
        "direction": _normalize_direction(punch.direction),
        "external_event_id": punch.external_event_id,
        "external_person_id": punch.external_person_id,
        "occurred_at": _aware_utc(punch.occurred_at).isoformat(),
        "source_updated_at": (
            _aware_utc(punch.source_updated_at).isoformat()
            if punch.source_updated_at is not None
            else None
        ),
    }
    encoded = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return sha256(encoded.encode("utf-8")).hexdigest()


def _advance_fresh_through(
    state: AttendanceSyncState, fresh_through: datetime | None
) -> tuple[datetime | None, datetime | None]:
    previous = state.fresh_through
    if fresh_through is None:
        return previous, previous
    candidate = _naive_utc(fresh_through)
    if previous is None or _aware_utc(candidate) > _aware_utc(previous):
        state.fresh_through = candidate
    return previous, state.fresh_through


def _finish_success(state: AttendanceSyncState, *, now: datetime, imported_count: int) -> None:
    state.last_success_at = _naive_utc(now)
    state.last_import_count = imported_count
    state.last_error_code = None
    state.last_error_summary = None
    state.consecutive_failures = 0


def _record_failure(
    db: Session,
    state: AttendanceSyncState,
    error: ProviderSyncFailedError | ProviderContractDriftError,
    *,
    stream: str,
) -> None:
    if db.is_active:
        try:
            # A transport failure while waiting for a terminal's offline buffer
            # must not let the next empty page certify the outage.
            if state.last_error_code != TerminalStaleError.code:
                state.last_error_code = error.code
                state.last_error_summary = str(error)
            state.consecutive_failures += 1
            db.flush()
        except SQLAlchemyError:
            # There is no failure update to commit if the transaction itself broke.
            pass
        else:
            error.state_recorded = True
            return
    raise ProviderSyncFailedError(stream, category="persistence", phase="record_failure") from None


def _validate_page[T](page: ProviderPage[T]) -> None:
    """Reject cursor states which cannot be safely resumed by a bounded importer."""

    if page.exhausted and page.next_cursor is not None:
        raise ValueError("Provider page marked exhausted with a next cursor")
    if not page.exhausted and page.next_cursor is None:
        raise ValueError("Provider page is not exhausted but has no next cursor")


def _read_page[T](read: Callable[[], ProviderPage[T]], *, stream: str) -> ProviderPage[T]:
    try:
        page = read()
    except BioTimeContractError as exc:
        raise ProviderSyncFailedError(
            stream, category=exc.category, phase=exc.phase, http_status=exc.http_status
        ) from None
    except Exception:
        raise ProviderSyncFailedError(stream) from None
    try:
        _validate_page(page)
    except ValueError:
        raise ProviderSyncFailedError(stream, category="contract") from None
    return page


def _provider_people_by_external_id(
    db: Session, *, provider: str, external_person_ids: set[str]
) -> dict[str, AttendanceProviderPerson]:
    return {
        row.external_person_id: row
        for ids in batched(external_person_ids, _LOOKUP_BATCH_SIZE)
        for row in db.scalars(
            select(AttendanceProviderPerson).where(
                AttendanceProviderPerson.provider == provider,
                AttendanceProviderPerson.external_person_id.in_(ids),
            )
        )
    }


def _punch_hashes_by_external_id(
    db: Session, *, provider: str, external_event_ids: set[str]
) -> dict[str, str]:
    return {
        external_event_id: payload_hash
        for ids in batched(external_event_ids, _LOOKUP_BATCH_SIZE)
        for external_event_id, payload_hash in db.execute(
            select(
                AttendancePunch.external_event_id, AttendancePunch.normalized_payload_hash
            ).where(
                AttendancePunch.provider == provider,
                AttendancePunch.external_event_id.in_(ids),
            )
        ).tuples()
    }


def _upsert_person(
    db: Session,
    *,
    people: dict[str, AttendanceProviderPerson],
    provider: str,
    person: ProviderPerson,
    seen_at: datetime,
) -> None:
    # The per-item read used to flush the previous item only with autoflush.
    # Otherwise a new duplicate still fails the page's uniqueness check.
    if db.autoflush:
        db.flush()
    row = people.get(person.external_person_id)
    if row is None:
        row = AttendanceProviderPerson(
            provider=provider,
            external_person_id=person.external_person_id,
            external_employee_code=person.external_employee_code,
            display_name_snapshot=person.display_name_snapshot,
            mapping_state="unmapped",
            active=person.active,
            first_seen_at=seen_at,
            last_seen_at=seen_at,
        )
        db.add(row)
        if db.autoflush:
            people[person.external_person_id] = row
        return

    # Provider refreshes only provider-owned snapshots.  No import can infer, clear, or replace a
    # Sentinel mapping; verified state and its audit fields are therefore left untouched.
    row.external_employee_code = person.external_employee_code
    row.display_name_snapshot = person.display_name_snapshot
    row.active = person.active
    row.last_seen_at = seen_at


def _provider_person_for_punch(
    db: Session,
    *,
    people: dict[str, AttendanceProviderPerson],
    provider: str,
    external_person_id: str,
    seen_at: datetime,
) -> AttendanceProviderPerson:
    row = people.get(external_person_id)
    if row is not None:
        row.last_seen_at = seen_at
        return row

    # A punch may arrive before its people page.  Preserve the immutable fact under an explicit,
    # unmapped mirror instead of dropping it or trusting an employee-code heuristic.
    row = AttendanceProviderPerson(
        provider=provider,
        external_person_id=external_person_id,
        mapping_state="unmapped",
        active=True,
        first_seen_at=seen_at,
        last_seen_at=seen_at,
    )
    db.add(row)
    db.flush()
    people[external_person_id] = row
    return row


def _enqueue_imported_punch(
    db: Session, *, punch: AttendancePunch, now: datetime, previous_fresh: datetime | None
) -> None:
    """Allocate the known punch once, then queue the presently selected case."""

    from app.services.attendance_punch_service import (
        match_margins,
        select_punch_case,
        store_punch_assignment,
    )
    from app.services.attendance_queue_service import enqueue_evaluation

    case = select_punch_case(db, punch=punch)
    if case is not None:
        store_punch_assignment(db, punch_id=punch.id, case=case, current=None, now=now)
        employee_id = case.employee_id
        start, end = case.scheduled_start_at, case.scheduled_end_at
    else:
        # Ordinary directionless scans intentionally have no assignment. A
        # late upload cannot rely on an already crossed evaluation boundary.
        if (
            punch.direction != "unknown"
            or previous_fresh is None
            or _aware_utc(punch.occurred_at) > _aware_utc(previous_fresh)
        ):
            return
        person = db.get(AttendanceProviderPerson, punch.provider_person_id)
        if (
            not person
            or not person.active
            or person.mapping_state != "verified"
            or not person.employee_id
        ):
            return
        employee_id = person.employee_id
        before, after = match_margins(db)
        edge = timedelta(microseconds=1)
        start = punch.occurred_at - after - edge
        end = punch.occurred_at + before + edge
    enqueue_evaluation(
        db,
        employee_id=employee_id,
        window_start_at=_aware_utc(start),
        window_end_at=_aware_utc(end),
        reason_code="PUNCH_IMPORTED",
        now=now,
    )


def sync_people(db: Session, *, provider: AttendanceProvider, now: datetime) -> int:
    """Import exactly one provider people page and atomically advance its cursor."""

    provider_code = provider.code
    persisted_now = _naive_utc(now)
    state = _state(db, provider=provider_code, stream="people")
    state.last_attempt_at = persisted_now
    cursor = state.cursor
    try:
        # No flush or import savepoint before the read and any transport retry.
        page = _read_page(lambda: provider.list_people(cursor=cursor), stream="people")
        with db.begin_nested():
            people = _provider_people_by_external_id(
                db,
                provider=provider_code,
                external_person_ids={person.external_person_id for person in page.items},
            )
            for person in page.items:
                _upsert_person(
                    db, people=people, provider=provider_code, person=person, seen_at=persisted_now
                )
            state.cursor = None if page.exhausted else page.next_cursor
            _advance_fresh_through(state, page.fresh_through)
            _finish_success(state, now=now, imported_count=len(page.items))
            db.flush()
    except ProviderSyncFailedError as exc:
        _record_failure(db, state, exc, stream="people")
        raise
    except Exception:
        failure = ProviderSyncFailedError("people", category="import", phase="import")
        _record_failure(db, state, failure, stream="people")
        raise failure from None
    return len(page.items)


#: One window is paged to exhaustion before the next one opens, so an initial
#: backfill of months walks forward in bounded steps instead of asking the
#: provider for its whole history in a single frozen window.
MAX_PUNCH_WINDOW = timedelta(days=7)
PUNCH_REPLAY_STREAM = "punch_replay"
PUNCH_SWEEP_STREAM = "punch_sweep"
PUNCH_SWEEP_INTERVAL = timedelta(hours=1)


def _terminal_contact(provider: AttendanceProvider) -> datetime | None:
    try:
        contact = provider.punch_coverage()
    except BioTimeContractError as exc:
        raise ProviderSyncFailedError(
            "punches", category=exc.category, phase="heartbeat", http_status=exc.http_status
        ) from None
    return _aware_utc(contact) if contact is not None else None


def _retract_unverified_coverage(
    db: Session, state: AttendanceSyncState, *, contact: datetime, now: datetime
) -> bool:
    """Repair a legacy checkpoint that certified empty pages past the last heartbeat."""
    from app.services.attendance_queue_service import enqueue_all_freshness_boundary_crossings

    previous = state.fresh_through
    if previous is None or _aware_utc(previous) <= contact:
        return False
    with db.begin_nested():
        state.fresh_through = _naive_utc(contact)
        state.cursor = state.window_since = state.window_until = None
        # Re-evaluate the same boundaries the premature advance crossed. The
        # evaluator appends revisions and never changes manual corrections.
        enqueue_all_freshness_boundary_crossings(
            db, previous_fresh_through=contact, fresh_through=previous, now=now
        )
    return True


def _open_or_resume_punch_window(
    state: AttendanceSyncState,
    *,
    now: datetime,
    backfill_start: datetime,
    contact: datetime | None,
) -> tuple[datetime, datetime] | None:
    """Resume exact frozen bounds; only a new window can overlap prior reads."""
    if (state.window_since is None) != (state.window_until is None):
        raise ValueError("Attendance punch sync state has an incomplete frozen window")
    if state.window_since is not None and state.window_until is not None:
        return _aware_utc(state.window_since), _aware_utc(state.window_until)

    since = (
        _aware_utc(state.fresh_through)
        if state.fresh_through is not None
        else _aware_utc(backfill_start)
    )
    until = min(_aware_utc(now), since + MAX_PUNCH_WINDOW)
    if contact is not None:
        until = min(until, contact)
    if until <= since:
        return None
    if (
        contact is not None
        and state.fresh_through is not None
        and state.last_error_code != TerminalStaleError.code
    ):
        # BioTime filters by scan time, not upload time. A clock can upload
        # an hour's backlog alongside a current scan, so also replay quiet
        # gaps. `sweep_recent_punches` finds anything uploaded later than that.
        overlap = since - timedelta(minutes=DEFAULT_STALE_AFTER_MINUTES)
        if state.last_event_at is not None:
            overlap = min(overlap, _aware_utc(state.last_event_at))
        since = min(since, max(_aware_utc(backfill_start), until - MAX_PUNCH_WINDOW, overlap))
    state.window_since = _naive_utc(since)
    state.window_until = _naive_utc(until)
    return since, until


def _import_punch_facts(
    db: Session, *, provider: str, items: Sequence[ProviderPunch], seen_at: datetime
) -> list[AttendancePunch]:
    """Live and historical pages share the same immutable event identities."""
    hashes = _punch_hashes_by_external_id(
        db, provider=provider, external_event_ids={p.external_event_id for p in items}
    )
    people = _provider_people_by_external_id(
        db,
        provider=provider,
        external_person_ids={
            p.external_person_id for p in items if p.external_event_id not in hashes
        },
    )
    imported: list[AttendancePunch] = []
    for item in items:
        event_id = item.external_event_id
        payload_hash = _normalized_punch_hash(item)
        existing_hash = hashes.get(event_id)
        if existing_hash is not None:
            if existing_hash != payload_hash:
                # A constraint failure on an earlier item still takes precedence.
                db.flush()
                raise ProviderContractDriftError()
            continue

        person = _provider_person_for_punch(
            db,
            people=people,
            provider=provider,
            external_person_id=item.external_person_id,
            seen_at=seen_at,
        )
        punch = AttendancePunch(
            provider=provider,
            external_event_id=event_id,
            provider_person_id=person.id,
            occurred_at=_naive_utc(item.occurred_at),
            direction=_normalize_direction(item.direction),
            device_id=item.device_id,
            device_name=item.device_name,
            source_updated_at=(
                _naive_utc(item.source_updated_at) if item.source_updated_at is not None else None
            ),
            imported_at=seen_at,
            normalized_payload_hash=payload_hash,
        )
        db.add(punch)
        hashes[event_id] = payload_hash
        imported.append(punch)
    return imported


def sweep_recent_punches(
    db: Session, *, provider: AttendanceProvider, now: datetime, backfill_start: datetime
) -> int:
    """Re-read one page of the week behind live coverage, at most once an hour.

    A clock can upload an outage's backlog long after coverage passed those
    hours, then drop again. BioTime still holds the scans, so this must not wait
    for the clock: it runs through TERMINAL_STALE and never certifies coverage.
    """
    live = db.get(AttendanceSyncState, (provider.code, "punches"))
    if live is None or live.fresh_through is None:
        return 0
    if live.last_error_code != TerminalStaleError.code and (
        live.last_error_code or live.window_until
    ):
        return 0
    state = _state(db, provider=provider.code, stream=PUNCH_SWEEP_STREAM)
    if state.window_until is None:
        if state.last_success_at and _aware_utc(
            state.last_success_at
        ) + PUNCH_SWEEP_INTERVAL > _aware_utc(now):
            return 0
        until = _aware_utc(live.fresh_through)
        since = max(_aware_utc(backfill_start), until - MAX_PUNCH_WINDOW)
        if until <= since:
            return 0
        state.window_since, state.window_until = _naive_utc(since), _naive_utc(until)
    count, exhausted = _import_replay_page(
        db, provider=provider, state=state, live=live, now=now, floor=backfill_start
    )
    if exhausted:
        state.window_since = state.window_until = None
    db.flush()
    return count


def reconcile_punches(
    db: Session, *, provider: AttendanceProvider, now: datetime, backfill_start: datetime
) -> int:
    """Replay one older page, newest weeks first, without certifying live coverage.

    The scheduler supplies the later of the configured start and retention cutoff.
    A finished sweep rests for a week; `sweep_recent_punches` covers recent scans.
    """
    live = db.get(AttendanceSyncState, (provider.code, "punches"))
    if live is None or live.fresh_through is None or live.last_error_code or live.window_until:
        return 0
    floor = _aware_utc(backfill_start)
    upper = _aware_utc(live.fresh_through) - MAX_PUNCH_WINDOW
    if upper <= floor:
        return 0
    state = _state(db, provider=provider.code, stream=PUNCH_REPLAY_STREAM)
    if state.window_until is None:
        if state.last_success_at and _aware_utc(
            state.last_success_at
        ) + MAX_PUNCH_WINDOW > _aware_utc(now):
            return 0
        state.window_until = _naive_utc(upper)
        state.window_since = _naive_utc(max(floor, upper - MAX_PUNCH_WINDOW))
    assert state.window_since is not None
    since = _aware_utc(state.window_since)
    if _aware_utc(state.window_until) <= floor:
        state.last_attempt_at = _naive_utc(now)
        state.cursor = state.window_since = state.window_until = None
        _finish_success(state, now=now, imported_count=0)
        return 0
    count, exhausted = _import_replay_page(
        db, provider=provider, state=state, live=live, now=now, floor=floor
    )
    if exhausted:
        if since > floor:
            state.window_until = state.window_since
            state.window_since = _naive_utc(max(floor, since - MAX_PUNCH_WINDOW))
        else:
            state.window_since = state.window_until = None
    db.flush()
    return count


def _import_replay_page(
    db: Session,
    *,
    provider: AttendanceProvider,
    state: AttendanceSyncState,
    live: AttendanceSyncState,
    now: datetime,
    floor: datetime,
) -> tuple[int, bool]:
    """Import one page of a frozen replay window and queue the days it changes."""
    assert state.window_since is not None and state.window_until is not None
    since, until = _aware_utc(state.window_since), _aware_utc(state.window_until)
    stream = state.stream
    persisted_now = _naive_utc(now)
    state.last_attempt_at = persisted_now
    phase = "import"
    try:
        page = _read_page(
            lambda: provider.list_punches(cursor=state.cursor, since=since, until=until),
            stream=stream,
        )
        # Keep pagination frozen if retention moved between pages, but never
        # resurrect expired facts or accept rows outside the requested period.
        lower = max(since, _aware_utc(floor))
        items = [p for p in page.items if lower <= _aware_utc(p.occurred_at) <= until]
        with db.begin_nested():
            imported = _import_punch_facts(
                db, provider=provider.code, items=items, seen_at=persisted_now
            )
            state.cursor = page.next_cursor
            _finish_success(state, now=now, imported_count=len(imported))
            db.flush()
            phase = "enqueue"
            for punch in imported:
                _enqueue_imported_punch(db, punch=punch, now=now, previous_fresh=live.fresh_through)
            db.flush()
    except (ProviderSyncFailedError, ProviderContractDriftError) as exc:
        _record_failure(db, state, exc, stream=stream)
        raise
    except Exception:
        failure = ProviderSyncFailedError(
            stream,
            category="evaluation" if phase == "enqueue" else "import",
            phase=phase,
        )
        _record_failure(db, state, failure, stream=stream)
        raise failure from None
    return len(imported), page.exhausted


def sync_punches(
    db: Session,
    *,
    provider: AttendanceProvider,
    now: datetime,
    backfill_start: datetime,
    stale_after_minutes: int = DEFAULT_STALE_AFTER_MINUTES,
) -> int:
    """Import one frozen punch page, retaining the cursor on immutable-contract drift."""

    provider_code = provider.code
    persisted_now = _naive_utc(now)
    state = _state(db, provider=provider_code, stream="punches")
    state.last_attempt_at = persisted_now
    phase = "heartbeat"
    try:
        contact = _terminal_contact(provider)
        if contact is not None and (
            _retract_unverified_coverage(db, state, contact=contact, now=now)
            or contact < _aware_utc(now) - timedelta(minutes=stale_after_minutes)
        ):
            raise TerminalStaleError()
        window = _open_or_resume_punch_window(
            state, now=now, backfill_start=backfill_start, contact=contact
        )
        if window is None:
            if state.last_error_code == TerminalStaleError.code:
                raise TerminalStaleError()
            _finish_success(state, now=now, imported_count=0)
            db.flush()
            return 0
        since, until = window
        cursor = state.cursor
        phase = "import"
        # The ORM has staged the frozen window but has not flushed it. Only
        # open the page savepoint after the provider has finished reading.
        page = _read_page(
            lambda: provider.list_punches(cursor=cursor, since=since, until=until),
            stream="punches",
        )
        if (
            state.last_error_code == TerminalStaleError.code
            and contact is not None
            and not page.items
        ):
            # Contact can resume before buffered transactions arrive. Search
            # past filtered pages and whole quiet weeks without certifying
            # absences. At the live edge retry from the last verified point.
            state.cursor = page.next_cursor
            if page.exhausted:
                end = min(contact, _aware_utc(now))
                if until < end and until - since >= MAX_PUNCH_WINDOW:
                    state.window_since = _naive_utc(until)
                    state.window_until = _naive_utc(min(end, until + MAX_PUNCH_WINDOW))
                else:
                    state.window_since = state.window_until = None
            raise TerminalStaleError()
        with db.begin_nested():
            imported_punches = _import_punch_facts(
                db, provider=provider_code, items=page.items, seen_at=persisted_now
            )
            for punch in imported_punches:
                if state.last_event_at is None or _aware_utc(punch.occurred_at) > _aware_utc(
                    state.last_event_at
                ):
                    state.last_event_at = punch.occurred_at

            covered = page.fresh_through
            if covered is not None and contact is not None:
                covered = min(_aware_utc(covered), contact)
            previous_fresh_through, fresh_through = _advance_fresh_through(state, covered)
            state.cursor = None if page.exhausted else page.next_cursor
            if page.exhausted:
                state.window_since = None
                state.window_until = None
            imported_count = len(imported_punches)
            _finish_success(state, now=now, imported_count=imported_count)
            # Flush import constraints and generated IDs before classifying enqueue failures.
            db.flush()
            phase = "enqueue"
            for punch in imported_punches:
                _enqueue_imported_punch(
                    db, punch=punch, now=now, previous_fresh=previous_fresh_through
                )
            if page.exhausted:
                from app.services.attendance_queue_service import (
                    enqueue_all_freshness_boundary_crossings,
                )

                enqueue_all_freshness_boundary_crossings(
                    db,
                    previous_fresh_through=previous_fresh_through,
                    fresh_through=fresh_through,
                    now=now,
                )
            phase = "import"
            db.flush()
    except (ProviderSyncFailedError, ProviderContractDriftError) as exc:
        # The nested page is rolled back first; only the frozen window and
        # sanitized failure metadata survive outside the savepoint.
        _record_failure(db, state, exc, stream="punches")
        raise
    except Exception:
        failure = ProviderSyncFailedError(
            "punches", category="evaluation" if phase == "enqueue" else "import", phase=phase
        )
        _record_failure(db, state, failure, stream="punches")
        raise failure from None
    return imported_count
