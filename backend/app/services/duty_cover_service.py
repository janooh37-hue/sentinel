"""Temporary postings, independent of an employee's home assignment and crew."""

from __future__ import annotations

from collections.abc import Iterable, Iterator
from datetime import UTC, date, datetime, time, timedelta
from typing import cast

from sqlalchemy import and_, false, func, or_, select
from sqlalchemy.orm import Session
from sqlalchemy.sql import ColumnElement

from app.api.errors import AppError, ConflictError, NotFoundError, ValidationFailedError
from app.core import clock, leave_lifecycle
from app.core.docx_engine import GENERAL_BOOK_LANDSCAPE
from app.db.models import Book, BookVersion, Employee, Leave, User
from app.db.repos._locking import begin_immediate_if_idle
from app.db.workforce_models import (
    DutyCover,
    DutyCoverEvent,
    WorkCrew,
    WorkCrewMembership,
    WorkCrewSchedule,
    WorkShiftDefinition,
    WorkShiftOverride,
)
from app.schemas.duty import (
    DutyCoverBatchRead,
    DutyCoverCreate,
    DutyCoverCrewRead,
    DutyCoverEmployeeRead,
    DutyCoverEventKind,
    DutyCoverEventRead,
    DutyCoverExtend,
    DutyCoverItem,
    DutyCoverLetterRequest,
    DutyCoverListState,
    DutyCoverMode,
    DutyCoverOutcome,
    DutyCoverRead,
    DutyTransferResult,
)
from app.schemas.employee import WORKING_STATUSES
from app.services import (
    attendance_evaluation_service,
    book_service,
    document_service,
    duty_service,
    employee_service,
    perm_service,
)
from app.services.attendance_queue_service import enqueue_evaluation
from app.services.duty_cover_access_service import cover_scope_clause
from app.services.workforce_access_service import allows_hierarchy
from app.services.workforce_schedule_service import iter_crew_shift_plans
from app.services.workforce_scope_service import (
    WorkforceScope,
    normalize_scope_value,
    resolve_workforce_scope,
)

_LETTER_TEMPLATE = "General Book"
_LETTER_CLASSIFICATION = "12/1"  # شؤون القوة, the same register as duty transfer letters
_OPEN_LETTER_CAPS = {
    "books.view",
    f"books.servicerecords.{_LETTER_TEMPLATE}",
    f"books.category.{_LETTER_CLASSIFICATION}",
}
# SQLite trim defaults to ASCII space; hierarchy grants use Python str.strip().
_STRIP_CHARS = "\t\n\v\f\r\x1c\x1d\x1e\x1f \x85\xa0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000"


def _local(value: datetime) -> datetime:
    return value.replace(tzinfo=UTC).astimezone(clock.ORGANIZATION_TIMEZONE)


def _db_time(value: datetime) -> datetime:
    return value.astimezone(UTC).replace(tzinfo=None)


def _midnight(day: date) -> datetime:
    return _db_time(datetime.combine(day, time.min, tzinfo=clock.ORGANIZATION_TIMEZONE))


def _active_at(now: datetime) -> ColumnElement[bool]:
    return and_(DutyCover.starts_at <= now, DutyCover.ends_at > now)


def _home_scope(scope: WorkforceScope, row: DutyCover) -> bool:
    return allows_hierarchy(
        scope, department=row.home_department, duty_unit=row.home_unit, duty_post=row.home_post
    )


def _receiving_scope(scope: WorkforceScope, row: DutyCover) -> bool:
    return allows_hierarchy(
        scope, department=row.to_department, duty_unit=row.to_unit, duty_post=row.to_post
    )


def _require_home_scope(allowed: bool) -> None:
    if not allowed:
        raise AppError(
            "FORBIDDEN", "The home duty location is outside your scope.", http_status=403
        )


def _lock(db: Session) -> None:
    # The overlap/phase checks and any reference allocation must see the winner
    # of a competing mutation, not a snapshot loaded during dependency reads.
    if begin_immediate_if_idle(db):
        db.expire_all()


def _employee(db: Session, employee_id: str) -> Employee:
    row = db.get(Employee, employee_id)
    if row is None:
        raise NotFoundError("WORKFORCE_EMPLOYEE_NOT_FOUND", "Employee was not found.")
    return row


def _managed_cover(db: Session, cover_id: int, user: User) -> tuple[DutyCover, WorkforceScope]:
    _lock(db)
    row = db.get(DutyCover, cover_id)
    if row is None:
        raise NotFoundError("DUTY_COVER_NOT_FOUND", "Duty cover was not found.")
    scope = resolve_workforce_scope(db, user)
    _require_home_scope(_home_scope(scope, row))
    return row, scope


def _authorize_letter(db: Session, user: User) -> None:
    document_service.authorize_interactive_generation(
        db, user, _LETTER_TEMPLATE, classification_code=_LETTER_CLASSIFICATION
    )
    if not perm_service.has_capability(db, user, "books.servicerecords.General Book"):
        raise AppError(
            "RECORD_TYPE_FORBIDDEN",
            "You don't have access to this record type.",
            http_status=403,
        )


def _can_authorize_letter(db: Session, user: User) -> bool:
    try:
        _authorize_letter(db, user)
    except AppError as exc:
        if exc.http_status in (403, 404):
            return False
        raise
    return True


def _existing_letter(db: Session, row: DutyCover, user: User) -> Book:
    book = db.get(Book, row.letter_book_id)
    if book is None or book.deleted_at is not None or book.voided_at is not None:
        raise ConflictError("DUTY_COVER_LETTER_UNAVAILABLE", "The issued letter is unavailable.")
    # A separately shared book still needs record-type visibility on this surface.
    book_service.assert_record_type_visible(db, user, book)
    book_service.require_full_book_access(db, user, book)
    return book


def _read(
    row: DutyCover,
    *,
    name_en: str,
    name_ar: str | None,
    in_home_scope: bool,
    in_receiving_scope: bool,
    can_manage: bool,
    can_issue_letter: bool,
    crew_code: str | None,
    crew_name_en: str | None,
    crew_name_ar: str | None,
    letter_ref: str | None,
    outcome: DutyCoverOutcome | None,
) -> DutyCoverRead:
    return DutyCoverRead(
        id=row.id,
        employee_id=row.employee_id,
        name_en=name_en,
        name_ar=name_ar,
        mode=cast(DutyCoverMode, row.mode),
        whole_days=row.whole_days,
        starts_at=row.starts_at.replace(tzinfo=UTC),
        ends_at=row.ends_at.replace(tzinfo=UTC),
        requested_end_at=row.requested_end_at.replace(tzinfo=UTC),
        home_department=row.home_department,
        home_unit=row.home_unit,
        home_post=row.home_post,
        to_department=row.to_department,
        to_unit=row.to_unit,
        to_post=row.to_post,
        crew_id=row.crew_id,
        in_home_scope=in_home_scope,
        in_receiving_scope=in_receiving_scope,
        can_manage=can_manage,
        can_issue_letter=can_issue_letter,
        letter_book_id=row.letter_book_id if letter_ref is not None else None,
        letter_ref=letter_ref,
        crew_code=crew_code,
        crew_name_en=crew_name_en,
        crew_name_ar=crew_name_ar,
        outcome=outcome,
        ended_at=(row.cancelled_at or row.ends_at).replace(tzinfo=UTC) if outcome else None,
    )


def _letter_available(db: Session, row: DutyCover, user: User, authorized: bool) -> bool:
    if not authorized:
        return False
    if row.letter_book_id is None:
        return row.cancelled_at is None
    try:
        _existing_letter(db, row, user)
    except AppError as exc:
        if exc.http_status in (403, 404, 409):
            return False
        raise
    return True


def _visible_covers(scope: WorkforceScope, *, can_view: bool) -> ColumnElement[bool]:
    clause = cover_scope_clause(scope, can_view=can_view)
    return clause if clause is not None else false()


def _read_covers(
    db: Session,
    user: User,
    scope: WorkforceScope,
    *,
    can_view: bool,
    can_manage: bool,
    where: ColumnElement[bool],
    now: datetime,
    state: DutyCoverListState | None = None,
) -> list[DutyCoverRead]:
    # Mutations select by authorized ID instead of a list window. Both paths
    # project the same facts, including batch letters shared by several covers.
    returned = (
        select(DutyCoverEvent.id)
        .where(DutyCoverEvent.cover_id == DutyCover.id, DutyCoverEvent.kind == "returned")
        .exists()
        if state != "open"
        else false()
    )
    # Same availability rule as _existing_letter: deleted or voided letters are gone.
    book_join = and_(
        Book.id == DutyCover.letter_book_id, Book.deleted_at.is_(None), Book.voided_at.is_(None)
    )
    can_open_letter = perm_service.effective_caps(db, user) >= _OPEN_LETTER_CAPS
    if can_open_letter:
        # The three capabilities never override a particular book's confidentiality.
        visible_book = book_service.user_visibility_clause(db, user)
        if visible_book is not None:
            book_join = and_(book_join, visible_book)
    query = (
        select(
            DutyCover,
            Employee.name_en,
            Employee.name_ar,
            WorkCrew.code,
            WorkCrew.name_en,
            WorkCrew.name_ar,
            Book.ref_number,
            returned,
        )
        .join(Employee, Employee.id == DutyCover.employee_id)
        .outerjoin(WorkCrew, WorkCrew.id == DutyCover.crew_id)
        .outerjoin(Book, book_join)
        .where(where)
    )
    if state == "open":
        query = query.where(DutyCover.cancelled_at.is_(None), DutyCover.ends_at > now).order_by(
            DutyCover.starts_at, DutyCover.id
        )
    elif state == "ended":
        cutoff = now - timedelta(days=90)
        query = query.where(
            or_(
                DutyCover.cancelled_at >= cutoff,
                and_(DutyCover.cancelled_at.is_(None), DutyCover.ends_at.between(cutoff, now)),
            )
        ).order_by(
            func.coalesce(DutyCover.cancelled_at, DutyCover.ends_at).desc(), DutyCover.id.desc()
        )
    else:
        query = query.order_by(DutyCover.id)  # creation order within a batch
    letter_authorized = None
    items = []
    for (
        row,
        name_en,
        name_ar,
        crew_code,
        crew_name_en,
        crew_name_ar,
        letter_ref,
        was_returned,
    ) in db.execute(query):
        home_hierarchy = _home_scope(scope, row)
        home = home_hierarchy
        if can_view and not home:
            home = scope.allows_employee(
                employee_id=row.employee_id,
                department=row.home_department,
                duty_unit=row.home_unit,
                duty_post=row.home_post,
            )
        receiving = can_view and _receiving_scope(scope, row)
        if not (home or receiving):
            continue
        outcome: DutyCoverOutcome | None = None
        if row.cancelled_at is not None:
            outcome = "cancelled"
        elif row.ends_at <= now:
            outcome = "returned" if was_returned else "finished"
        manage = can_manage and home_hierarchy and outcome is None
        if manage and letter_authorized is None:
            letter_authorized = _can_authorize_letter(db, user)
        issue = _letter_available(db, row, user, manage and bool(letter_authorized))
        items.append(
            _read(
                row,
                name_en=name_en,
                name_ar=name_ar,
                in_home_scope=home,
                in_receiving_scope=receiving,
                can_manage=manage,
                can_issue_letter=issue,
                crew_code=crew_code,
                crew_name_en=crew_name_en,
                crew_name_ar=crew_name_ar,
                letter_ref=letter_ref if can_open_letter or issue else None,
                outcome=outcome,
            )
        )
    return items


def list_covers(
    db: Session,
    user: User,
    *,
    can_view: bool,
    can_manage: bool,
    employee_id: str | None,
    state: DutyCoverListState = "open",
) -> list[DutyCoverRead]:
    scope = resolve_workforce_scope(db, user)
    visible = _visible_covers(scope, can_view=can_view)
    if employee_id is not None:
        visible = and_(visible, DutyCover.employee_id == employee_id)
    return _read_covers(
        db,
        user,
        scope,
        can_view=can_view,
        can_manage=can_manage,
        where=visible,
        state=state,
        now=clock.utcnow(),
    )


def list_cover_events(
    db: Session, user: User, cover_id: int, *, can_view: bool
) -> list[DutyCoverEventRead]:
    visible = _visible_covers(resolve_workforce_scope(db, user), can_view=can_view)
    cover = db.scalar(select(DutyCover).where(DutyCover.id == cover_id, visible))
    if cover is None:
        raise NotFoundError("DUTY_COVER_NOT_FOUND", "Duty cover was not found.")
    rows = db.execute(
        select(DutyCoverEvent, func.coalesce(func.nullif(User.display_name, ""), User.email))
        .outerjoin(User, User.id == DutyCoverEvent.actor_user_id)
        .where(DutyCoverEvent.cover_id == cover.id)
        .order_by(DutyCoverEvent.occurred_at, DutyCoverEvent.id)
    )
    events = [
        DutyCoverEventRead(
            kind=cast(DutyCoverEventKind, event.kind),
            occurred_at=event.occurred_at.replace(tzinfo=UTC),
            effective_at=event.effective_at.replace(tzinfo=UTC),
            old_ends_at=event.old_ends_at.replace(tzinfo=UTC) if event.old_ends_at else None,
            new_ends_at=event.new_ends_at.replace(tzinfo=UTC),
            actor_name=actor_name,
        )
        for event, actor_name in rows.tuples()
    ]
    if (
        cover.cancelled_at is None
        and cover.ends_at <= clock.utcnow()
        and not any(event.kind in ("returned", "cancelled") for event in events)
    ):
        end = cover.ends_at.replace(tzinfo=UTC)
        events.append(
            DutyCoverEventRead(
                kind="finished",
                occurred_at=end,
                effective_at=end,
                old_ends_at=None,
                new_ends_at=end,
                actor_name=None,
            )
        )
    return events


def _manageable_filter(db: Session, user: User) -> ColumnElement[bool] | None:
    """A roster search never grants access through the employee's self or receiving post."""
    scope = resolve_workforce_scope(db, user)
    grants = scope.persisted_entries
    if not grants:
        return None
    active_cover = (
        select(DutyCover.id)
        .where(
            DutyCover.employee_id == Employee.id,
            DutyCover.cancelled_at.is_(None),
            _active_at(clock.utcnow()),
        )
        .exists()
    )
    eligible = and_(Employee.status.in_(WORKING_STATUSES), ~active_cover)
    if scope.is_organization:
        return eligible
    columns = (Employee.department, Employee.duty_unit, Employee.duty_post)
    paths = (
        and_(
            *(
                func.trim(column, _STRIP_CHARS) == value
                for column, value in zip(
                    columns, (entry.department, entry.duty_unit, entry.duty_post), strict=True
                )
                if value is not None
            )
        )
        for entry in grants
    )
    return and_(eligible, or_(*paths))


def destination_posts(db: Session) -> dict[str, list[str]]:
    """Return known working locations, never employee identities or staffing counts."""
    paths: dict[str, set[str]] = {}
    for raw_unit, raw_post in db.execute(
        select(Employee.duty_unit, Employee.duty_post)
        .where(Employee.status.in_(WORKING_STATUSES), Employee.duty_unit.is_not(None))
        .distinct()
    ):
        unit = normalize_scope_value(raw_unit)
        if unit:
            posts = paths.setdefault(unit, set())
            post = normalize_scope_value(raw_post)
            if post:
                posts.add(post)
    return {unit: sorted(posts) for unit, posts in sorted(paths.items())}


def _picker_row(employee: Employee) -> DutyCoverEmployeeRead:
    unit = normalize_scope_value(employee.duty_unit)
    return DutyCoverEmployeeRead(
        employee_id=employee.id,
        name_en=employee.name_en,
        name_ar=employee.name_ar,
        home_department=normalize_scope_value(employee.department),
        home_unit=unit,
        home_post=normalize_scope_value(employee.duty_post) if unit else None,
    )


def manageable_employees(db: Session, user: User, *, q: str | None) -> list[DutyCoverEmployeeRead]:
    eligible = _manageable_filter(db, user)
    if eligible is None:
        return []
    rows, _ = employee_service.list_employees(
        db, q=q, eligible=eligible, identity_only=True, limit=30
    )
    return [_picker_row(employee) for employee in rows]


def manageable_employee(db: Session, user: User, employee_id: str) -> DutyCoverEmployeeRead:
    eligible = _manageable_filter(db, user)
    row = (
        db.scalar(select(Employee).where(Employee.id == employee_id, eligible))
        if eligible is not None
        else None
    )
    if row is None:
        raise NotFoundError(
            "DUTY_COVER_EMPLOYEE_INELIGIBLE", "Employee is not available for temporary duty cover."
        )
    return _picker_row(row)


def list_crews(db: Session, user: User) -> list[DutyCoverCrewRead]:
    # Receiving crews may be outside the manager's home scope. This picker has
    # no memberships or locations, only names of selectable crews.
    now = clock.utcnow()
    if not resolve_workforce_scope(db, user).persisted_entries:
        return []
    schedule = (
        select(WorkCrewSchedule.id)
        .where(
            WorkCrewSchedule.crew_id == WorkCrew.id,
            or_(WorkCrewSchedule.effective_to.is_(None), WorkCrewSchedule.effective_to > now),
        )
        .exists()
    )
    rows = db.execute(
        select(WorkCrew.id, WorkCrew.code, WorkCrew.name_en, WorkCrew.name_ar)
        .where(WorkCrew.active.is_(True), schedule)
        .order_by(WorkCrew.code)
    )
    return [
        DutyCoverCrewRead(id=id_, code=code, name_en=en, name_ar=ar) for id_, code, en, ar in rows
    ]


def _check_window(starts: datetime, ends: datetime, *, whole_days: bool) -> None:
    if ends <= starts or (whole_days and any(_local(t).time() != time.min for t in (starts, ends))):
        raise ValidationFailedError(
            "DUTY_COVER_INVALID_WINDOW",
            "Choose a non-empty period; whole days must start and end at midnight.",
        )


def _check_eligible(employee: Employee, ends: datetime) -> None:
    if employee.status not in WORKING_STATUSES or (
        employee.pending_status is not None
        and employee.end_date is not None
        and ends > _midnight(employee.end_date)
    ):
        raise ValidationFailedError(
            "DUTY_COVER_EMPLOYEE_INELIGIBLE", "The employee must be working throughout the cover."
        )


def _check_conflicts(
    db: Session,
    *,
    employee_id: str,
    starts: datetime,
    ends: datetime,
    active_at: datetime | None = None,
) -> None:
    window_overlap = and_(DutyCover.starts_at < ends, DutyCover.ends_at > starts)
    blocked = window_overlap if active_at is None else or_(window_overlap, _active_at(active_at))
    overlaps = select(DutyCover.id).where(
        DutyCover.employee_id == employee_id,
        DutyCover.cancelled_at.is_(None),
        blocked,
    )
    if db.scalar(overlaps.limit(1)) is not None:
        raise ConflictError(
            "DUTY_COVER_OVERLAP",
            "Finish or return from active cover first; cover periods cannot overlap.",
        )
    leave = db.execute(
        select(Leave.leave_type, Leave.status).where(
            Leave.employee_id == employee_id,
            Leave.deleted_at.is_(None),
            Leave.start_date <= _local(ends - timedelta(microseconds=1)).date(),
            Leave.end_date >= _local(starts).date(),
        )
    )
    if any(
        leave_lifecycle.excusing_kind(kind, status, deleted=False) is not None
        for kind, status in leave
    ):
        raise ConflictError("DUTY_COVER_LEAVE_CONFLICT", "The cover overlaps an excusing leave.")


def _home_shifts(
    db: Session,
    employee_id: str,
    *,
    starts: datetime,
    ends: datetime,
    longest_shift: timedelta,
) -> Iterator[tuple[datetime, datetime]]:
    """Find home work starting in a window without materializing roster rows."""
    overrides = db.scalars(
        select(WorkShiftOverride).where(
            WorkShiftOverride.employee_id == employee_id,
            WorkShiftOverride.cancelled_at.is_(None),
            WorkShiftOverride.starts_at < ends + longest_shift,
            WorkShiftOverride.ends_at > starts,
        )
    ).all()
    for override in overrides:
        if override.assignment_kind == "work" and starts <= override.starts_at < ends:
            yield override.starts_at, override.ends_at
    memberships = db.scalars(
        select(WorkCrewMembership).where(
            WorkCrewMembership.employee_id == employee_id,
            WorkCrewMembership.effective_from < ends,
            or_(
                WorkCrewMembership.effective_to.is_(None), WorkCrewMembership.effective_to > starts
            ),
        )
    )
    for membership in memberships:
        for plan in iter_crew_shift_plans(
            db,
            crew_id=membership.crew_id,
            starts_at=max(starts, membership.effective_from),
            ends_at=min(ends, membership.effective_to or ends),
        ):
            if not any(
                override.starts_at < plan.ends_at and override.ends_at > plan.starts_at
                for override in overrides
            ):
                yield plan.starts_at, plan.ends_at


def _check_exact_partial(
    db: Session, employee_id: str, *, starts: datetime, ends: datetime, longest_shift: timedelta
) -> None:
    if any(
        ends <= shift_end
        for _, shift_end in _home_shifts(
            db,
            employee_id,
            starts=starts - longest_shift,
            ends=starts + timedelta(microseconds=1),
            longest_shift=longest_shift,
        )
    ):
        return
    raise ValidationFailedError(
        "DUTY_COVER_PARTIAL_SHIFT", "Exact partial cover must fit within one home shift."
    )


def _check_crew(db: Session, crew_id: int, starts: datetime, ends: datetime) -> None:
    versions = db.execute(
        select(WorkCrewSchedule.effective_from, WorkCrewSchedule.effective_to)
        .join(WorkCrew, WorkCrewSchedule.crew_id == WorkCrew.id)
        .where(
            WorkCrew.id == crew_id,
            WorkCrew.active.is_(True),
            WorkCrewSchedule.effective_from < ends,
            or_(WorkCrewSchedule.effective_to.is_(None), WorkCrewSchedule.effective_to > starts),
        )
        .order_by(WorkCrewSchedule.effective_from)
    )
    covered_until = starts
    for effective_from, effective_to in versions:
        if effective_from > covered_until:
            break
        if effective_to is None or effective_to >= ends:
            return
        covered_until = max(covered_until, effective_to)
    raise ValidationFailedError(
        "DUTY_COVER_INVALID_CREW", "Choose a receiving crew with a roster for the entire period."
    )


def _actual_end(
    db: Session,
    *,
    employee_id: str,
    mode: str,
    whole_days: bool,
    crew_id: int | None,
    starts: datetime,
    requested_end: datetime,
) -> datetime:
    _check_window(starts, requested_end, whole_days=whole_days)
    if mode == "partial":
        if crew_id is not None:
            raise ValidationFailedError(
                "DUTY_COVER_INVALID_CREW", "Partial cover uses the home shift."
            )
        longest_shift = timedelta(
            minutes=db.scalar(select(func.max(WorkShiftDefinition.duration_minutes))) or 0
        )
        if not whole_days:
            _check_exact_partial(
                db, employee_id, starts=starts, ends=requested_end, longest_shift=longest_shift
            )
            return requested_end
        final_day = requested_end - timedelta(days=1)
        finish = max(
            (
                shift_end
                for _, shift_end in _home_shifts(
                    db,
                    employee_id,
                    starts=final_day,
                    ends=requested_end,
                    longest_shift=longest_shift,
                )
            ),
            default=None,
        )
        if finish is None and not (
            starts < final_day
            and next(
                _home_shifts(
                    db, employee_id, starts=starts, ends=final_day, longest_shift=longest_shift
                ),
                None,
            )
            is not None
        ):
            raise ValidationFailedError(
                "DUTY_COVER_PARTIAL_SHIFT", "Choose a period containing a home shift."
            )
        return max(requested_end, finish or requested_end)
    if crew_id is None:
        if whole_days:
            raise ValidationFailedError(
                "DUTY_COVER_CREW_REQUIRED", "Without a receiving roster, enter exact cover hours."
            )
        return requested_end
    _check_crew(db, crew_id, starts, requested_end)
    if not whole_days:
        return requested_end
    plans = iter_crew_shift_plans(
        db, crew_id=crew_id, starts_at=requested_end - timedelta(days=1), ends_at=requested_end
    )
    return max(requested_end, max((plan.ends_at for plan in plans), default=requested_end))


def _record(
    db: Session,
    row: DutyCover,
    user: User,
    *,
    kind: str,
    now: datetime,
    previous_end: datetime | None = None,
) -> None:
    event_end = row.starts_at if kind == "cancelled" else row.ends_at
    effective_at = now
    if previous_end is None:
        effective_at = row.starts_at
    elif kind == "extended":
        effective_at = previous_end
    db.add(
        DutyCoverEvent(
            cover_id=row.id,
            kind=kind,
            occurred_at=now,
            effective_at=effective_at,
            old_ends_at=previous_end,
            new_ends_at=event_end,
            actor_user_id=user.id,
        )
    )
    db.flush()
    attendance_evaluation_service.reconcile_duty_cover_cases(
        db, cover=row, now=now, previous_end_at=previous_end
    )
    changed_start = row.starts_at if previous_end is None else min(previous_end, event_end)
    changed_end = max(previous_end or event_end, event_end)
    if row.mode == "replacement":
        # Replacement can affect a home duty with disjoint hours on the same
        # operational date. Reconcile around the entire changed Dubai day(s).
        changed_start = _midnight(_local(changed_start).date())
        last_day = _local(changed_end - timedelta(microseconds=1)).date()
        changed_end = _midnight(last_day + timedelta(days=1))
    enqueue_evaluation(
        db,
        employee_id=row.employee_id,
        window_start_at=changed_start,
        window_end_at=changed_end,
        reason_code="DUTY_ASSIGNMENT_CHANGED",
        now=now,
    )


def _apply(
    db: Session,
    row: DutyCover,
    scope: WorkforceScope,
    user: User,
    *,
    kind: str,
    now: datetime,
    previous_end: datetime | None = None,
) -> DutyCoverRead:
    _record(db, row, user, kind=kind, now=now, previous_end=previous_end)
    (result,) = _read_covers(
        db,
        user,
        scope,
        can_view=perm_service.has_capability(db, user, "workforce.people.view"),
        can_manage=True,
        where=DutyCover.id == row.id,
        now=now,
    )
    db.commit()
    return result


def _destination_department(
    db: Session, *, unit: str, post: str | None, department: str | None
) -> str | None:
    """Use the current roster's exact path, never a neighboring post.

    Free-text paths and paths without a recorded department keep an explicit
    department as entered; omission stays null. A unit-only destination can
    resolve a department from the unit, but it is never assigned to a post.
    """
    locations = db.execute(
        select(Employee.duty_unit, Employee.duty_post, Employee.department)
        .where(Employee.status.in_(WORKING_STATUSES), Employee.duty_unit.is_not(None))
        .distinct()
    )
    matches = {
        normalize_scope_value(raw_department)
        for raw_unit, raw_post, raw_department in locations
        if normalize_scope_value(raw_unit) == unit
        and (post is None or normalize_scope_value(raw_post) == post)
    }
    if not any(matches) or (department is not None and department in matches):
        return department
    if department is None and len(matches) == 1:
        return next(iter(matches))
    raise ValidationFailedError(
        "DUTY_COVER_INVALID_DEPARTMENT",
        "Choose a department recorded for this duty location.",
    )


def _create_one(
    db: Session,
    item: DutyCoverItem,
    scope: WorkforceScope,
    *,
    now: datetime,
    to_department: str | None,
    to_unit: str,
    to_post: str | None,
) -> DutyCover:
    employee = _employee(db, item.employee_id)
    home_department = normalize_scope_value(employee.department)
    home_unit = normalize_scope_value(employee.duty_unit)
    home_post = normalize_scope_value(employee.duty_post) if home_unit is not None else None
    _require_home_scope(
        allows_hierarchy(
            scope, department=home_department, duty_unit=home_unit, duty_post=home_post
        )
    )
    if (to_unit, to_post) == (home_unit, home_post) and (
        to_department is None or to_department == home_department
    ):
        raise ValidationFailedError(
            "DUTY_COVER_INVALID_LOCATION", "Choose a different duty location."
        )
    starts = _db_time(item.starts_at)
    requested_end = _db_time(item.ends_at)
    ends = _actual_end(
        db,
        employee_id=employee.id,
        mode=item.mode,
        whole_days=item.whole_days,
        crew_id=item.crew_id,
        starts=starts,
        requested_end=requested_end,
    )
    if ends <= now:
        raise ValidationFailedError("DUTY_COVER_INVALID_WINDOW", "Cover must end in the future.")
    _check_eligible(employee, ends)
    _check_conflicts(db, employee_id=employee.id, starts=starts, ends=ends, active_at=now)
    row = DutyCover(
        employee_id=employee.id,
        mode=item.mode,
        whole_days=item.whole_days,
        starts_at=starts,
        ends_at=ends,
        requested_end_at=requested_end,
        home_department=home_department,
        home_unit=home_unit,
        home_post=home_post,
        to_department=to_department,
        to_unit=to_unit,
        to_post=to_post,
        crew_id=item.crew_id,
    )
    db.add(row)
    db.flush()
    return row


def create(db: Session, payload: DutyCoverCreate, user: User) -> DutyCoverBatchRead:
    """Assign every item to the same receiving location, all or nothing."""
    _lock(db)
    now = clock.utcnow()
    scope = resolve_workforce_scope(db, user)
    if payload.letter is not None:
        _authorize_letter(db, user)
    to_unit = normalize_scope_value(payload.to_unit)
    if to_unit is None:
        raise ValidationFailedError("DUTY_COVER_INVALID_LOCATION", "Choose a receiving duty unit.")
    to_post = normalize_scope_value(payload.to_post)
    to_department = _destination_department(
        db, unit=to_unit, post=to_post, department=normalize_scope_value(payload.to_department)
    )
    seen: set[str] = set()
    created: list[DutyCover] = []
    for item in payload.items:
        if item.employee_id in seen:
            raise ValidationFailedError(
                "DUTY_COVER_DUPLICATE_EMPLOYEE",
                "Each employee can appear once.",
                employee_id=item.employee_id,
            )
        seen.add(item.employee_id)
        try:
            row = _create_one(
                db,
                item,
                scope,
                now=now,
                to_department=to_department,
                to_unit=to_unit,
                to_post=to_post,
            )
            _record(db, row, user, kind="created", now=now)
        except AppError as exc:
            # The whole request rolls back; name the row the operator must fix.
            exc.details.setdefault("employee_id", item.employee_id)
            raise
        created.append(row)
    letter = None
    if payload.letter is not None:
        letter = _generate_letter(db, created, payload.letter, user)
        db.flush()  # sessions disable autoflush; make the linked book visible to the projection
    covers = _read_covers(
        db,
        user,
        scope,
        can_view=perm_service.has_capability(db, user, "workforce.people.view"),
        can_manage=True,
        where=DutyCover.id.in_([row.id for row in created]),
        now=now,
    )
    db.commit()
    return DutyCoverBatchRead(covers=covers, letter=letter)


def extend(db: Session, cover_id: int, payload: DutyCoverExtend, user: User) -> DutyCoverRead:
    row, scope = _managed_cover(db, cover_id, user)
    now = clock.utcnow()
    previous_end = row.ends_at
    if row.cancelled_at is not None or previous_end <= now:
        raise ConflictError("DUTY_COVER_STATE", "An ended or cancelled cover cannot be extended.")
    requested_end = _db_time(payload.ends_at)
    if requested_end <= row.requested_end_at:
        raise ValidationFailedError("DUTY_COVER_INVALID_WINDOW", "The new end must be later.")
    ends = _actual_end(
        db,
        employee_id=row.employee_id,
        mode=row.mode,
        whole_days=row.whole_days,
        crew_id=row.crew_id,
        starts=row.starts_at,
        requested_end=requested_end,
    )
    if ends <= previous_end:
        raise ValidationFailedError("DUTY_COVER_INVALID_WINDOW", "The new end must be later.")
    employee = _employee(db, row.employee_id)
    _check_eligible(employee, ends)
    _check_conflicts(db, employee_id=row.employee_id, starts=previous_end, ends=ends)
    row.requested_end_at = requested_end
    row.ends_at = ends
    return _apply(db, row, scope, user, kind="extended", now=now, previous_end=previous_end)


def return_early(db: Session, cover_id: int, user: User) -> DutyCoverRead:
    row, scope = _managed_cover(db, cover_id, user)
    now = clock.utcnow()
    previous_end = row.ends_at
    if row.cancelled_at is not None or not row.starts_at < now < previous_end:
        raise ConflictError("DUTY_COVER_STATE", "Only active cover may end early.")
    row.ends_at = now
    return _apply(
        db,
        row,
        scope,
        user,
        kind="returned",
        now=now,
        previous_end=previous_end,
    )


def cancel(db: Session, cover_id: int, user: User) -> DutyCoverRead:
    row, scope = _managed_cover(db, cover_id, user)
    now = clock.utcnow()
    if row.cancelled_at is not None or row.starts_at <= now:
        raise ConflictError("DUTY_COVER_STATE", "Only cover that has not started may be cancelled.")
    row.cancelled_at = now
    return _apply(
        db,
        row,
        scope,
        user,
        kind="cancelled",
        now=now,
        previous_end=row.ends_at,
    )


_LETTER_SUBJECT = "تكليف مؤقت بالعمل"
_LETTER_COLUMNS = (
    "م",
    "الرقم الوظيفي",
    "الاسم",
    "المسمى الوظيفي",
    "جهة العمل",
    "من تاريخ",
    "إلى تاريخ",
    "الوقت",
    "جهة التكليف",
)
# Landscape widths: dates, hours and typical names and places stay on one line.
_LETTER_WIDTHS = (3, 7, 15, 10, 16, 9, 9, 14, 17)
_LETTER_FONT_PT = 12  # the intro and the table share one size


def _shift_hours(db: Session, row: DutyCover, end: datetime) -> str:
    """The working hours a whole-day cover follows, in reading order."""
    shifts: Iterable[tuple[datetime, datetime]]
    if row.crew_id is not None:
        shifts = (
            (plan.starts_at, plan.ends_at)
            for plan in iter_crew_shift_plans(
                db, crew_id=row.crew_id, starts_at=row.starts_at, ends_at=end
            )
        )
    else:
        longest_shift = timedelta(
            minutes=db.scalar(select(func.max(WorkShiftDefinition.duration_minutes))) or 0
        )
        shifts = _home_shifts(
            db, row.employee_id, starts=row.starts_at, ends=end, longest_shift=longest_shift
        )
    # Rotating crews list each distinct shift on its own line, earliest first.
    return "\n".join(
        dict.fromkeys(f"من {_local(s):%H:%M} إلى {_local(e):%H:%M}" for s, e in sorted(shifts))
    )


def _letter_period(db: Session, row: DutyCover) -> tuple[str, str, str]:
    """First date, last date (inclusive), and working hours of one cover."""
    end = min(row.ends_at, row.requested_end_at)  # an early return shortens the period
    start = _local(row.starts_at)
    last_day = _local(end - timedelta(microseconds=1))
    if row.whole_days:
        hours = _shift_hours(db, row, end)
    else:
        finish = _local(end)
        # The end is exclusive. Midnight belongs to the end of the last printed day.
        until = "24:00" if finish.time() == time.min else f"{finish:%H:%M}"
        if start.date() == last_day.date():
            hours = f"من {start:%H:%M} إلى {until}"
        else:
            hours = f"من {start:%H:%M} أول يوم\nإلى {until} آخر يوم"
    return f"{start:%d-%m-%Y}", f"{last_day:%d-%m-%Y}", hours


def _letter_body(db: Session, rows: list[DutyCover]) -> str:
    employees = {
        employee.id: employee
        for employee in db.scalars(
            select(Employee).where(Employee.id.in_({row.employee_id for row in rows}))
        )
    }
    table_rows = [
        (
            str(number),
            row.employee_id,
            (employees[row.employee_id].name_ar or employees[row.employee_id].name_en).strip(),
            (employees[row.employee_id].position_ar or "").strip(),
            duty_service.location_label(row.home_unit, row.home_post),
            *_letter_period(db, row),
            duty_service.location_label(row.to_unit, row.to_post),
        )
        for number, row in enumerate(rows, start=1)
    ]
    intro = (
        "ولغايات تنظيمية في العمل تقرر تكليف المذكور بالجدول أدناه بالعمل مؤقتاً في الجهة "
        "المبينة بجانب اسمه خلال الفترة المحددة، على أن يعود إلى جهة عمله بانتهاء فترة التكليف."
        if len(rows) == 1
        else "ولغايات تنظيمية في العمل تقرر تكليف المذكورين بالجدول أدناه بالعمل مؤقتاً في "
        "الجهات المبينة بجانب أسمائهم خلال الفترات المحددة لكل منهم، على أن يعودوا إلى جهات "
        "عملهم بانتهاء فترة التكليف."
    )
    table = duty_service.letter_table(
        _LETTER_COLUMNS, table_rows, widths=_LETTER_WIDTHS, font_size_pt=_LETTER_FONT_PT
    )
    spacer = duty_service.LETTER_SPACER
    paragraph = f'<p style="font-size:{_LETTER_FONT_PT}pt">{intro}</p>'
    # A half-height gap before the closing keeps short letters on one page.
    return f'{spacer}{paragraph}{spacer}{table}<p style="font-size:6pt">&nbsp;</p>'


def _generate_letter(
    db: Session, rows: list[DutyCover], request: DutyCoverLetterRequest, user: User
) -> DutyTransferResult:
    """Issue one General Book listing ``rows`` in order, and link each row to it."""
    fields: dict[str, object] = {
        "subject": _LETTER_SUBJECT,
        "date": clock.organization_today().strftime("%d-%m-%Y"),
        "body": _letter_body(db, rows),
        # The nine-column table needs the width; portrait crowds it.
        "page_orientation": GENERAL_BOOK_LANDSCAPE,
        **request.model_dump(exclude_none=True, exclude={"manager_id"}),
    }
    # The cover lock remains held until the reference, book, and links commit
    # together. Retries return that same book, even after an extension.
    generated = document_service.generate_document(
        db,
        employee_id=None,
        template_id=_LETTER_TEMPLATE,
        fields=fields,
        manager_id=request.manager_id,
        current_user=user,
        record_access_user=user,
        classification_code=_LETTER_CLASSIFICATION,
        defer_commit=True,
    )
    assert generated.book_id is not None  # the authorized General Book category exists
    for row in rows:
        row.letter_book_id = generated.book_id
    return DutyTransferResult(
        book_id=generated.book_id,
        ref=generated.ref_number,
        document_id=generated.document_id,
        moved=[],
    )


def issue_letter(
    db: Session, cover_id: int, payload: DutyCoverLetterRequest | None, user: User
) -> DutyTransferResult:
    row, _ = _managed_cover(db, cover_id, user)
    _authorize_letter(db, user)
    if row.letter_book_id is not None:
        book = _existing_letter(db, row, user)
        document_id = db.scalar(
            select(BookVersion.document_id)
            .where(BookVersion.book_id == book.id)
            .order_by(BookVersion.version_no.desc())
            .limit(1)
        )
        db.commit()
        return DutyTransferResult(
            book_id=book.id, ref=book.ref_number, document_id=document_id, moved=[]
        )
    if row.cancelled_at is not None or row.ends_at <= clock.utcnow():
        raise ConflictError(
            "DUTY_COVER_STATE", "An ended or cancelled cover cannot be issued a letter."
        )
    result = _generate_letter(db, [row], payload or DutyCoverLetterRequest(), user)
    db.commit()
    return result
