"""Aggregate-fetch for the Employee Detail page (TAMM redesign §6.6a).

Returns everything tied to an employee in one query: stats, recent
docs/leaves/violations/ledger entries, and a merged activity timeline.

Filter rules:
- Approved leaves count toward ``leaves_taken_days``; other statuses don't.
- ``LedgerEntry.deleted_at`` rows are excluded from counts and the recent list.
- Document counts, lists and timeline entries use the canonical exact-revision
  read policy, including confidentiality and retained access. A document whose
  owning Record is soft-deleted stays listed for callers who may still read it
  (``users.manage``), but carries no ``book_id`` or ``approval_state`` link.
- An explicit ``violations.view`` deny empties ``recent_violations`` and omits
  violation timeline events. ``stats.violations`` is then ``0``: the
  ``EmployeeStatsRead`` field is a plain ``int``, unlike the dashboard's
  nullable ``open_violations_count``, which reports a deny as ``null``.
- Tenure is derived from ``Employee.doj`` (the column v3 used; ``doj_company``
  is the start at this specific company, but historical data keeps it equal to
  ``doj`` for most rows — sticking with ``doj`` matches the dashboard service).
"""

from __future__ import annotations

from datetime import date, datetime
from typing import cast

from sqlalchemy import ColumnElement, func, select
from sqlalchemy.orm import Session

from app.core.employee_completeness import completeness as _completeness
from app.core.employee_completeness import missing_fields as _missing_fields
from app.core.employee_site import EmployeeSite
from app.db import models
from app.schemas import employee_detail as sx
from app.schemas.employee import EmployeeRead
from app.schemas.employee_activity import DUTY_LOCATION_EVENT_TYPES
from app.schemas.employee_completeness import CompletenessRead
from app.services import (
    absence_service,
    document_service,
    duty_cover_activity_service,
    ledger_service,
    perm_service,
    photo_service,
)
from app.services.employee_service import former_ids_by_employee

# Cap each recent-* array. The Employee Detail page paginates the per-tab
# views via dedicated endpoints; this aggregate is for the at-a-glance hero.
RECENT_LIMIT = 10
ACTIVITY_LIMIT = 20
SMS_RECENT_LIMIT = 50

# Stand-in until the leave policy service lands. v3 used a flat 30-day annual
# allowance for the on-screen counter; keep parity here.
DEFAULT_LEAVE_ALLOWANCE_DAYS = 30

# Canonical leave status that counts as "taken" — matches ``dashboard_service``.
_APPROVED_STATUS = "Approved"


def document_filters(employee_id: str) -> list[ColumnElement[bool]]:
    """SQL: the employee's committed documents (preview drafts excluded).

    Callers still pass the rows through ``document_service.readable_documents``.
    """
    return [models.Document.employee_id == employee_id, models.Document.ref_number != "DRAFT"]


def ledger_filters_for(
    db: Session, employee_id: str, user: models.User | None
) -> list[ColumnElement[bool]]:
    """SQL: live correspondence about the employee that ``user`` may see."""
    filters: list[ColumnElement[bool]] = [
        models.LedgerEntry.related_employee_id == employee_id,
        models.LedgerEntry.deleted_at.is_(None),
    ]
    ledger_visible = ledger_service.related_book_visible(db, user)
    if ledger_visible is not None:
        filters.append(ledger_visible)
    if user is not None:
        filters.append(ledger_service.email_owned_by(user.id))
    return filters


def user_display_name() -> ColumnElement[str | None]:
    """SQL: a user's display name, falling back to their email."""
    return func.coalesce(func.nullif(models.User.display_name, ""), models.User.email)


def get_employee_detail(
    db: Session, employee_id: str, *, user: models.User | None = None
) -> sx.EmployeeDetailRead | None:
    """``user`` hides documents/ledger rows about Records they cannot open;
    ``None`` (internal callers) hides nothing."""
    emp = db.get(models.Employee, employee_id)
    if emp is None:
        return None

    tenure_years = _tenure_years(emp.doj)
    can_view_violations = user is None or perm_service.has_capability(db, user, "violations.view")
    can_view_absences = user is None or (
        perm_service.has_capability(db, user, "leaves.view")
        and absence_service.may_read(db, user, emp)
    )
    doc_filters = document_filters(emp.id)
    ledger_filters = ledger_filters_for(db, emp.id, user)

    doc_rows = document_service.readable_documents(
        db,
        db.scalars(
            select(models.Document)
            .where(*doc_filters)
            .order_by(models.Document.created_at.desc(), models.Document.id.desc())
        ),
        user=user,
    )
    doc_count = len(doc_rows)

    # Scoped to the current calendar year so the value is comparable to
    # ``leaves_allowed_days`` (a 30-day annual allowance). Summing the
    # employee's entire tenure here would be misleading on the UI.
    current_year = date.today().year
    leave_days = int(
        db.execute(
            select(func.coalesce(func.sum(models.Leave.days), 0))
            .where(models.Leave.employee_id == emp.id)
            .where(models.Leave.status == _APPROVED_STATUS)
            .where(models.Leave.deleted_at.is_(None))
            .where(models.Leave.training_enrolment_id.is_(None))
            .where(func.extract("year", models.Leave.start_date) == current_year)
        ).scalar_one()
    )

    violation_count = (
        int(
            db.execute(
                select(func.count(models.Violation.id)).where(
                    models.Violation.employee_id == emp.id
                )
            ).scalar_one()
        )
        if can_view_violations
        else 0
    )
    # Absence rows are day-level facts; the stat is the current calendar year,
    # same scoping as ``leaves_taken_days``.
    absence_days = (
        int(
            db.execute(
                select(func.count(models.Absence.id))
                .where(models.Absence.employee_id == emp.id)
                .where(func.extract("year", models.Absence.date) == current_year)
            ).scalar_one()
        )
        if can_view_absences
        else None
    )

    ledger_count = int(
        db.execute(select(func.count(models.LedgerEntry.id)).where(*ledger_filters)).scalar_one()
    )

    stats = sx.EmployeeStatsRead(
        documents=doc_count,
        leaves_taken_days=leave_days,
        leaves_allowed_days=DEFAULT_LEAVE_ALLOWANCE_DAYS,
        violations=violation_count,
        absence_days=absence_days,
        ledger_count=ledger_count,
        tenure_years=tenure_years,
    )

    recent_docs = []
    for document, version in doc_rows[:RECENT_LIMIT]:
        # A soft-deleted Record cannot be opened, so it is never a link target.
        record = version.book if version is not None else None
        if record is not None and record.deleted_at is not None:
            record = None
        recent_docs.append(
            sx.RecentDocumentRead(
                id=document.id,
                template_id=document.template_id,
                ref_number=document.ref_number,
                created_at=document.created_at,
                book_id=record.id if record is not None else None,
                approval_state=record.approval_state if record is not None else None,
            )
        )

    recent_leaves = [
        sx.RecentLeaveRead.model_validate(lv)
        for lv in db.scalars(
            select(models.Leave)
            .where(models.Leave.employee_id == emp.id)
            .where(models.Leave.deleted_at.is_(None))
            .where(models.Leave.training_enrolment_id.is_(None))
            .order_by(models.Leave.start_date.desc())
            .limit(RECENT_LIMIT)
        )
    ]

    recent_violations = (
        [
            sx.RecentViolationRead.model_validate(v)
            for v in db.scalars(
                select(models.Violation)
                .where(models.Violation.employee_id == emp.id)
                .order_by(models.Violation.date.desc())
                .limit(RECENT_LIMIT)
            )
        ]
        if can_view_violations
        else []
    )
    leave_documents = document_service.documents_for_leaves(
        db, [leave.id for leave in recent_leaves], user=user
    )
    violation_documents = document_service.documents_for_violations(
        db, [violation.id for violation in recent_violations], user=user
    )
    recent_leaves = [
        leave.model_copy(update={"linked_documents": leave_documents.get(leave.id, [])})
        for leave in recent_leaves
    ]
    recent_violations = [
        violation.model_copy(update={"linked_documents": violation_documents.get(violation.id, [])})
        for violation in recent_violations
    ]

    recent_absences = (
        [
            sx.RecentAbsenceRead.model_validate(a)
            for a in db.scalars(
                select(models.Absence)
                .where(models.Absence.employee_id == emp.id)
                .order_by(models.Absence.date.desc())
                .limit(RECENT_LIMIT)
            )
        ]
        if can_view_absences
        else []
    )

    recent_ledger = [
        sx.RecentLedgerRead.model_validate(le)
        for le in db.scalars(
            select(models.LedgerEntry)
            .where(*ledger_filters)
            .order_by(models.LedgerEntry.created_at.desc())
            .limit(RECENT_LIMIT)
        )
    ]

    recent_duty_events = list(
        db.scalars(
            select(models.DutyAssignmentEvent)
            .where(models.DutyAssignmentEvent.employee_id == emp.id)
            .where(models.DutyAssignmentEvent.event_type.in_(DUTY_LOCATION_EVENT_TYPES))
            .order_by(models.DutyAssignmentEvent.effective_at.desc())
            .limit(ACTIVITY_LIMIT)
        )
    )

    recent_status_events = list(
        db.execute(
            select(
                models.EmployeeStatusEvent,
                user_display_name(),
            )
            .outerjoin(models.User, models.EmployeeStatusEvent.actor_user_id == models.User.id)
            .where(models.EmployeeStatusEvent.employee_id == emp.id)
            .order_by(
                models.EmployeeStatusEvent.created_at.desc(), models.EmployeeStatusEvent.id.desc()
            )
            .limit(ACTIVITY_LIMIT)
        ).tuples()
    )
    recent_covers, _ = duty_cover_activity_service.list_events(
        db, user=user, employee_id=emp.id, limit=ACTIVITY_LIMIT
    )

    activity = _build_activity(
        recent_docs,
        recent_leaves,
        recent_violations,
        recent_ledger,
        recent_absences,
        recent_duty_events,
        recent_status_events,
        recent_covers,
    )

    recent_sms = [
        sx.NotifyMessageRead.model_validate(m)
        for m in db.scalars(
            select(models.OutboundMessage)
            .where(models.OutboundMessage.employee_id == emp.id)
            .order_by(models.OutboundMessage.id.desc())
            .limit(SMS_RECENT_LIMIT)
        )
    ]

    _ver = photo_service.get_photo_version(db, emp.id)
    _filled, _tracked = _completeness(emp)
    return sx.EmployeeDetailRead(
        employee=EmployeeRead.model_validate(emp).model_copy(
            update={
                "has_photo": _ver is not None,
                "photo_version": _ver,
                "former_ids": former_ids_by_employee(db, [emp.id])[emp.id],
            }
        ),
        stats=stats,
        recent_documents=recent_docs,
        recent_leaves=recent_leaves,
        recent_violations=recent_violations,
        recent_absences=recent_absences,
        recent_ledger=recent_ledger,
        recent_activity=activity,
        recent_sms=recent_sms,
        missing_fields=_missing_fields(emp),
        completeness=CompletenessRead(filled=_filled, tracked=_tracked),
    )


def _tenure_years(doj: date | None) -> float:
    if doj is None:
        return 0.0
    days = (date.today() - doj).days
    if days < 0:
        return 0.0
    return round(days / 365.25, 1)


def _build_activity(
    docs: list[sx.RecentDocumentRead],
    leaves: list[sx.RecentLeaveRead],
    violations: list[sx.RecentViolationRead],
    ledger: list[sx.RecentLedgerRead],
    absences: list[sx.RecentAbsenceRead],
    duty_events: list[models.DutyAssignmentEvent],
    status_events: list[tuple[models.EmployeeStatusEvent, str | None]],
    cover_events: list[duty_cover_activity_service.DutyCoverActivityFact],
) -> list[sx.ActivityItemRead]:
    items: list[sx.ActivityItemRead] = []
    for d in docs:
        items.append(
            sx.ActivityItemRead(
                when=d.created_at,
                kind="document",
                summary=f"Generated {d.template_id}",
                ref_id=d.id,
            )
        )
    # Date-only events (leaves, violations) use 00:00 so they sort AFTER any
    # timestamped event on the same day (documents, ledger entries) when items
    # are sorted newest-first. A doc created at 14:00 today appears above a
    # leave that simply started today.
    for lv in leaves:
        items.append(
            sx.ActivityItemRead(
                when=datetime.combine(lv.start_date, datetime.min.time()),
                kind="leave",
                summary=f"{lv.leave_type} ({lv.days}d)",
                ref_id=lv.id,
            )
        )
    for v in violations:
        items.append(
            sx.ActivityItemRead(
                when=datetime.combine(v.date, datetime.min.time()),
                kind="violation",
                summary=v.description or v.violation_type,
                ref_id=v.id,
            )
        )
    for le in ledger:
        items.append(
            sx.ActivityItemRead(
                when=le.created_at,
                kind="ledger",
                summary=le.subject,
                ref_id=le.id,
            )
        )
    for a in absences:
        items.append(
            sx.ActivityItemRead(
                when=datetime.combine(a.date, datetime.min.time()),
                kind="absence",
                summary=a.note or "Absence",
                ref_id=a.id,
            )
        )
    for event in duty_events:
        items.append(
            sx.ActivityItemRead(
                when=event.effective_at,
                kind="duty_location",
                summary=event.event_type,
                ref_id=event.id,
                event_type=event.event_type,
                from_department=event.from_department,
                from_unit=event.from_unit,
                from_post=event.from_post,
                to_department=event.to_department,
                to_unit=event.to_unit,
                to_post=event.to_post,
                from_site=cast("EmployeeSite | None", event.from_site),
                to_site=cast("EmployeeSite | None", event.to_site),
                reason=event.reason,
            )
        )
    for status_event, actor_name in status_events:
        items.append(
            sx.ActivityItemRead(
                when=status_event.created_at,
                kind="status",
                summary=status_event.to_status,
                ref_id=status_event.id,
                from_status=status_event.from_status,
                to_status=status_event.to_status,
                effective_date=status_event.effective_date,
                site=status_event.site,
                return_date=status_event.return_date,
                status_event_kind=status_event.kind,
                status_source=status_event.source,
                actor_name=actor_name,
            )
        )
    items.extend(
        sx.ActivityItemRead(
            when=event.occurred_at,
            kind="duty_cover",
            summary=event.cover.event_kind,
            ref_id=event.source_id,
            duty_cover=event.cover,
            actor_name=event.actor_name,
        )
        for event in cover_events
    )
    items.sort(key=lambda x: x.when, reverse=True)
    return items[:ACTIVITY_LIMIT]
