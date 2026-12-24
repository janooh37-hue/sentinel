"""Dashboard summary service — Phase 12.

Pure read-only aggregation across employees, leaves, documents, and ledger
entries.  No new tables, no caching, no migrations: every call recomputes
from current data.  The ``today`` kwarg is exposed so tests can pin the
date deterministically.

Filters worth flagging:
- Working employees: ``status in WORKING_STATUSES`` (same rule as ``employee_service``).
  Headcount splits them: our staff (Active) vs loaned (Loaned, ملحق). On-site and
  on-leave count our staff only; a loaned employee counts only as loaned.
- Leaves: only ``status == 'Approved'`` count toward on-leave / upcoming;
  ``deleted_at`` is excluded.
- Documents: the table has no ``deleted_at`` column, so ``forms_this_month``
  is an unfiltered count of rows with ``created_at >= first-of-month``.
- Ledger: excludes ``deleted_at IS NOT NULL``.
"""

from __future__ import annotations

from calendar import monthrange
from collections import Counter
from collections.abc import Iterable
from datetime import date, datetime, timedelta

from pydantic import ValidationError
from sqlalchemy import and_, func, select
from sqlalchemy.orm import Session

from app.core.clock import organization_today
from app.core.employee_site import EMPLOYEE_SITES, EmployeeSite
from app.db.models import (
    Book,
    Document,
    Employee,
    Leave,
    LedgerEntry,
    TrainingEnrolment,
    User,
    UserDashboardLayout,
    Violation,
)
from app.schemas.dashboard import (
    DASHBOARD_QUICK_ACTION_IDS,
    DASHBOARD_WIDGET_IDS,
    DashboardApprovedRecord,
    DashboardLayout,
    DashboardLeaveItem,
    DashboardMyRecords,
    DashboardOpenViolation,
    DashboardOpenViolations,
    DashboardSiteTotals,
    DashboardSummary,
    DashboardSyncStatus,
    DashboardTotals,
    DashboardUnreadMail,
    DashboardUnreadMailItem,
    DashboardUpcomingLeaveItem,
)
from app.schemas.employee import EMPLOYEE_STATUS_ACTIVE, EMPLOYEE_STATUS_LOANED, WORKING_STATUSES
from app.services import book_service, email_service, ledger_service, perm_service
from app.services.workforce_leave import COURSE_NAME

# How many "recent" rows to surface per stream.
RECENT_LIMIT = 5

# Upcoming window includes today and today+N.
UPCOMING_WINDOW_DAYS = 7

# Only Approved leaves are considered real absences.
_APPROVED_STATUS = "Approved"
_VALID_QUICK_ACTION_IDS = frozenset(DASHBOARD_QUICK_ACTION_IDS)
_VALID_WIDGET_IDS = frozenset(DASHBOARD_WIDGET_IDS)


def get_user_layout(db: Session, user_id: int) -> DashboardLayout | None:
    """Return one user's saved layout, tolerating absent or stale stored JSON."""
    row = db.get(UserDashboardLayout, user_id)
    if row is None:
        return None
    raw = row.layout
    quick_actions = raw.get("quick_actions") if isinstance(raw, dict) else None
    if isinstance(raw, dict) and isinstance(quick_actions, list):
        raw = {
            **raw,
            "quick_actions": [
                action
                for action in quick_actions
                if isinstance(action, dict) and action.get("id") in _VALID_QUICK_ACTION_IDS
            ],
        }
    widgets = raw.get("widgets") if isinstance(raw, dict) else None
    if isinstance(raw, dict) and isinstance(widgets, list):
        raw = {
            **raw,
            "widgets": [
                widget
                for widget in widgets
                if isinstance(widget, dict) and widget.get("id") in _VALID_WIDGET_IDS
            ],
        }
    try:
        return DashboardLayout.model_validate(raw)
    except ValidationError:
        return None


def set_user_layout(
    db: Session,
    user_id: int,
    layout: DashboardLayout,
) -> DashboardLayout:
    """Persist a complete private layout for one user."""
    payload = layout.model_dump(mode="json", exclude={"widgets": {"__all__": {"zone"}}})
    row = db.get(UserDashboardLayout, user_id)
    if row is None:
        db.add(UserDashboardLayout(user_id=user_id, layout=payload))
    else:
        row.layout = payload
    db.commit()
    return DashboardLayout.model_validate(payload)


def _first_of_month(today: date) -> datetime:
    """First instant of the month containing ``today`` (naive UTC)."""
    return datetime(today.year, today.month, 1)


def get_summary(
    db: Session,
    *,
    user: User | None = None,
    today: date | None = None,
    owner_user_id: int | None = None,
) -> DashboardSummary:
    """Compose the dashboard payload.

    Each section runs an independent query; SQLite handles this well at the
    parity-data scale (< 10k employees, < 100k documents) and keeping the
    queries separate makes the test surface small.

    Source-page capabilities govern each protected section independently; a denied
    section never denies the dashboard itself. Mail is always caller-owned.
    The month is chosen in the organization timezone, while its date boundaries
    use the Records page's UTC creation-day semantics, including voided rows.
    """
    if today is None:
        today = organization_today()
    can_view_leaves = user is None or perm_service.has_capability(db, user, "leaves.view")
    # Without it a course day shows its type, but neither its name nor a link.
    can_view_training = user is None or perm_service.has_capability(db, user, "training.view")
    if user is not None:
        owner_user_id = user.id

    return DashboardSummary(
        totals=_compute_totals(db, today=today, user=user),
        on_leave_today=_on_leave_today(db, today=today, name_courses=can_view_training)
        if can_view_leaves
        else [],
        upcoming_leave_ends=_upcoming_leave_ends(db, today=today, name_courses=can_view_training)
        if can_view_leaves
        else [],
        my_records=_my_records(db, user=user, today=today)
        if user is not None and perm_service.has_capability(db, user, "books.view")
        else None,
        unread_mail=_unread_mail(db, user=user)
        if user is not None and perm_service.has_capability(db, user, "ledger.view")
        else None,
        open_violations=_open_violations(db)
        if user is not None and perm_service.has_capability(db, user, "violations.view")
        else None,
        email_sync=_email_sync(db, today=today, owner_user_id=owner_user_id),
    )


# ---------------------------------------------------------------------------
# Totals
# ---------------------------------------------------------------------------


def _compute_totals(
    db: Session,
    *,
    today: date,
    user: User | None = None,
) -> DashboardTotals:
    can_view_employees = user is None or perm_service.has_capability(db, user, "employees.view")
    can_view_leaves = user is None or perm_service.has_capability(db, user, "leaves.view")
    can_view_violations = user is None or perm_service.has_capability(db, user, "violations.view")
    staff: Counter[tuple[str, str]] = Counter()
    for site, status, count in db.execute(
        select(Employee.site, Employee.status, func.count())
        .where(Employee.status.in_(WORKING_STATUSES))
        .group_by(Employee.site, Employee.status)
    ).tuples():
        staff[site, status] = count

    on_leave: Counter[str] = Counter()
    for site, count in db.execute(
        select(Employee.site, func.count(func.distinct(Leave.employee_id)))
        .select_from(Leave)
        .join(Employee, Employee.id == Leave.employee_id)
        .where(
            and_(
                Employee.status == EMPLOYEE_STATUS_ACTIVE,
                Leave.deleted_at.is_(None),
                Leave.status == _APPROVED_STATUS,
                Leave.start_date <= today,
                Leave.end_date >= today,
            )
        )
        .group_by(Employee.site)
    ).tuples():
        on_leave[site] = count

    loaned = sum(staff[site, EMPLOYEE_STATUS_LOANED] for site in EMPLOYEE_SITES)

    def staff_counts(sites: Iterable[EmployeeSite]) -> dict[str, int | None]:
        """Our staff over ``sites``, withheld where the caller lacks the source page."""
        sites = tuple(sites)
        our_staff = sum(staff[site, EMPLOYEE_STATUS_ACTIVE] for site in sites)
        away = sum(on_leave[site] for site in sites)
        return {
            "our_staff": our_staff if can_view_employees else None,
            "on_leave_today": away if can_view_leaves else None,
            "present_today": our_staff - away if can_view_employees and can_view_leaves else None,
        }

    everyone = staff_counts(EMPLOYEE_SITES)
    forms_stmt = (
        select(func.count())
        .select_from(Document)
        .where(
            Document.created_at >= _first_of_month(today),
            Document.ref_number != "DRAFT",
        )
    )
    if user is not None:
        document_visibility = book_service.document_visibility_clause(db, user)
        if document_visibility is not None:
            forms_stmt = forms_stmt.where(document_visibility)
    forms_this_month = int(db.execute(forms_stmt).scalar_one())

    open_violations_count = (
        int(
            db.execute(
                select(func.count()).select_from(Violation).where(Violation.status == "Open")
            ).scalar_one()
        )
        if can_view_violations
        else None
    )

    book_draft_stmt = (
        select(func.count())
        .select_from(Book)
        .where(and_(Book.deleted_at.is_(None), Book.approval_state == "none"))
    )
    if user is not None:
        visibility = book_service.user_visibility_clause(db, user)
        if visibility is not None:
            book_draft_stmt = book_draft_stmt.where(visibility)
    book_draft_count = int(db.execute(book_draft_stmt).scalar_one())

    return DashboardTotals(
        **everyone,
        employees_active=staff.total() if can_view_employees else None,
        loaned=loaned if can_view_employees else None,
        sites=[
            DashboardSiteTotals.model_validate({"site": site, **staff_counts([site])})
            for site in EMPLOYEE_SITES
        ],
        forms_this_month=forms_this_month,
        open_violations_count=open_violations_count,
        book_draft_count=book_draft_count,
    )


# ---------------------------------------------------------------------------
# Leave sections
# ---------------------------------------------------------------------------


def _on_leave_today(db: Session, *, today: date, name_courses: bool) -> list[DashboardLeaveItem]:
    stmt = (
        select(
            Leave.id,
            Leave.leave_type,
            Leave.start_date,
            Leave.end_date,
            TrainingEnrolment.course_id.label("training_course_id"),
            COURSE_NAME.label("training_course_name"),
            Employee.id.label("employee_id"),
            Employee.name_en.label("employee_name_en"),
            Employee.name_ar.label("employee_name_ar"),
        )
        .join(Employee, Employee.id == Leave.employee_id)
        .outerjoin(TrainingEnrolment, TrainingEnrolment.id == Leave.training_enrolment_id)
        .where(
            Leave.deleted_at.is_(None),
            Leave.status == _APPROVED_STATUS,
            Leave.start_date <= today,
            Leave.end_date >= today,
        )
        .order_by(Leave.end_date.asc(), Leave.id.asc())
    )

    return [
        DashboardLeaveItem(
            employee_id=r.employee_id,
            employee_name_en=r.employee_name_en,
            employee_name_ar=r.employee_name_ar,
            leave_id=r.id,
            training_course_id=r.training_course_id if name_courses else None,
            training_course_name=r.training_course_name if name_courses else None,
            leave_type=r.leave_type,
            start_date=r.start_date,
            end_date=r.end_date,
        )
        for r in db.execute(stmt).all()
    ]


def _upcoming_leave_ends(
    db: Session, *, today: date, name_courses: bool
) -> list[DashboardUpcomingLeaveItem]:
    horizon = date.fromordinal(today.toordinal() + UPCOMING_WINDOW_DAYS)
    stmt = (
        select(
            Leave.id,
            Leave.leave_type,
            Leave.start_date,
            Leave.end_date,
            TrainingEnrolment.course_id.label("training_course_id"),
            COURSE_NAME.label("training_course_name"),
            Employee.id.label("employee_id"),
            Employee.name_en.label("employee_name_en"),
            Employee.name_ar.label("employee_name_ar"),
        )
        .join(Employee, Employee.id == Leave.employee_id)
        .outerjoin(TrainingEnrolment, TrainingEnrolment.id == Leave.training_enrolment_id)
        .where(
            Leave.deleted_at.is_(None),
            Leave.status == _APPROVED_STATUS,
            Leave.end_date >= today,
            Leave.end_date <= horizon,
        )
        .order_by(Leave.end_date.asc(), Leave.id.asc())
    )

    return [
        DashboardUpcomingLeaveItem(
            employee_id=r.employee_id,
            employee_name_en=r.employee_name_en,
            employee_name_ar=r.employee_name_ar,
            leave_id=r.id,
            training_course_id=r.training_course_id if name_courses else None,
            training_course_name=r.training_course_name if name_courses else None,
            leave_type=r.leave_type,
            start_date=r.start_date,
            end_date=r.end_date,
            days_remaining=(r.end_date - today).days,
        )
        for r in db.execute(stmt).all()
    ]


def _my_records(db: Session, *, user: User, today: date) -> DashboardMyRecords:
    start = today.replace(day=1)
    end = today.replace(day=monthrange(today.year, today.month)[1])
    # Records compares created_at's calendar day (not approval/signed dates).
    base = select(Book).where(Book.deleted_at.is_(None), Book.created_by_user_id == user.id)
    visibility = book_service.user_visibility_clause(db, user)
    if visibility is not None:
        base = base.where(visibility)
    in_month = and_(
        Book.created_at >= datetime.combine(start, datetime.min.time()),
        Book.created_at < datetime.combine(end + timedelta(days=1), datetime.min.time()),
    )
    # The visibility filter is the costly part, so one read answers both counts.
    is_draft = and_(Book.voided_at.is_(None), ~Book.versions.any())
    counts: dict[str | None, int] = {}
    drafts = 0
    for state, created, unsubmitted in db.execute(
        base.with_only_columns(
            Book.approval_state,
            func.count().filter(in_month),
            func.count().filter(is_draft),
        ).group_by(Book.approval_state)
    ).tuples():
        counts[state] = created
        drafts += unsubmitted
    latest_approved = (
        base.where(in_month)
        .with_only_columns(
            Book.id.label("book_id"),
            Book.ref_number,
            Book.subject,
            Book.employee_id,
            Employee.name_en.label("employee_name_en"),
            Employee.name_ar.label("employee_name_ar"),
            Book.created_at,
        )
        .outerjoin(Employee, Employee.id == Book.employee_id)
        .where(Book.approval_state == "approved")
        .order_by(Book.created_at.desc(), Book.id.desc())
        .limit(RECENT_LIMIT)
    )
    latest = db.execute(latest_approved).mappings() if counts.get("approved") else ()
    return DashboardMyRecords(
        month=start.strftime("%Y-%m"),
        from_date=start,
        to_date=end,
        approved=counts.get("approved", 0),
        pending=counts.get("pending", 0),
        awaiting_scan=counts.get("awaiting_scan", 0),
        returned=counts.get("returned", 0),
        rejected=counts.get("rejected", 0),
        not_submitted=counts.get("none", 0),
        drafts=drafts,
        latest_approved=[DashboardApprovedRecord.model_validate(row) for row in latest],
    )


def _unread_mail(db: Session, *, user: User) -> DashboardUnreadMail:
    stmt = select(LedgerEntry).where(ledger_service.unread_email_clause(user.id))
    visible = ledger_service.related_book_visible(db, user)
    if visible is not None:
        stmt = stmt.where(visible)
    count = db.scalar(select(func.count()).select_from(stmt.subquery())) or 0
    latest = db.scalars(
        stmt.order_by(LedgerEntry.created_at.desc(), LedgerEntry.id.desc()).limit(RECENT_LIMIT)
    )
    return DashboardUnreadMail(
        count=count,
        latest=[DashboardUnreadMailItem.model_validate(row) for row in latest],
    )


def _open_violations(db: Session) -> DashboardOpenViolations:
    rows = db.execute(
        select(
            Violation.id,
            Violation.employee_id,
            Employee.name_en.label("employee_name_en"),
            Employee.name_ar.label("employee_name_ar"),
            Violation.violation_type.label("title"),
            Violation.date,
        )
        .join(Employee, Employee.id == Violation.employee_id)
        .where(Violation.status == "Open")
        .order_by(Violation.date.desc(), Violation.id.desc())
        .limit(RECENT_LIMIT)
    ).mappings()
    count = (
        db.scalar(select(func.count()).select_from(Violation).where(Violation.status == "Open"))
        or 0
    )
    return DashboardOpenViolations(
        count=count,
        latest=[DashboardOpenViolation.model_validate(row) for row in rows],
    )


# ---------------------------------------------------------------------------
# Email sync status
# ---------------------------------------------------------------------------


def _email_sync(
    db: Session, *, today: date, owner_user_id: int | None = None
) -> DashboardSyncStatus:
    """Compose the email-sync widget payload, scoped to the current user.

    ``account`` is the caller's own mailbox (Phase-1 owner-aware
    ``email_service.get_account``); ``enabled`` requires both: an account row
    exists AND its ``sync_interval_minutes > 0``. ``last_synced_at`` comes
    straight off ``EmailAccount.last_synced_at`` (set by the scheduler / manual
    sync). ``incoming_today`` counts that owner's incoming email entries with
    ``entry_date == today`` (non-deleted), regardless of read-state. ``None``
    owner (legacy/no-user callers) falls back to the lowest-id account and an
    unscoped count.
    """
    account = email_service.get_account(db, owner_user_id)

    incoming_stmt = (
        select(func.count())
        .select_from(LedgerEntry)
        .where(
            and_(
                LedgerEntry.channel == "email",
                LedgerEntry.direction == "incoming",
                LedgerEntry.entry_date == today,
                LedgerEntry.deleted_at.is_(None),
            )
        )
    )
    if owner_user_id is not None:
        incoming_stmt = incoming_stmt.where(LedgerEntry.owner_user_id == owner_user_id)
    incoming_today = int(db.execute(incoming_stmt).scalar_one())

    if account is None:
        return DashboardSyncStatus(
            last_synced_at=None,
            enabled=False,
            interval_minutes=0,
            incoming_today=incoming_today,
        )

    return DashboardSyncStatus(
        last_synced_at=account.last_synced_at,
        enabled=bool(account.enabled and account.sync_interval_minutes > 0),
        interval_minutes=account.sync_interval_minutes,
        incoming_today=incoming_today,
    )


__all__ = [
    "RECENT_LIMIT",
    "UPCOMING_WINDOW_DAYS",
    "get_summary",
]
