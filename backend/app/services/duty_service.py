"""Internal-transfer service.

``transfer`` moves one or more employees, each to its OWN destination duty
unit/post, and mints an official **General Book** transfer letter as the audit
record. One letter therefore covers a whole transfer round: the selected
employees may come from different units and each row carries its own
destination, which is exactly what the letter's fixed intro promises (إلى
الجهات المبينة بجانب أسمائهم) — a straight swap is expressible. The letter body
is server-built HTML — a formal Arabic intro paragraph, a red-header 5-column
``<table>`` (الرقم الوظيفي · المسمى الوظيفي · الاسم · من · إلى) with one row per
moved employee, and two closing lines — which the General Book renderer
(``core/arabic_rtl.html_to_docx`` via ``_pp_general_book``) turns into a real,
variable-length RTL Word table. Subject constant: ``النقل``.

When every selected employee is currently unassigned, the move is initial placement and no book/email is produced.
``recipient_id``, ``manager_id``, and ``cc`` are forwarded into the General Book
pipeline's ``fields`` dict; the adapter resolves the addressee name and joins CC.

Transaction note: ``document_service.generate_document`` owns its own commit. We
stage the employee ``duty_unit``/``duty_post`` mutations on the same session
*before* calling it (after building the FROM column from their current values),
so the doc/Book/Document rows AND the employee moves land in that single commit
together. The General Book's signing path is ``chain`` → the Book lands
``approval_state="none"`` (not auto-approved), consistent with every other
General Book.
"""

from __future__ import annotations

import html
from collections.abc import Iterable, Mapping, Sequence
from datetime import UTC, datetime, timedelta
from typing import Any, Final

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.errors import ValidationFailedError
from app.core.attendance_verdict import is_attendance_unit
from app.core.duty import works_with_after
from app.core.employee_site import SITE_NAMES_AR, EmployeeSite
from app.db.models import Employee, User
from app.db.workforce_models import DUTY_DEPARTURE_EVENT_TYPES, DutyAssignmentEvent
from app.schemas.duty import DutyTransferMove, DutyTransferResult
from app.schemas.employee import (
    EMPLOYEE_STATUS_RESIGNED,
    EMPLOYEE_STATUS_TERMINATED,
    EMPLOYEE_STATUS_TRANSFERRED,
    WORKING_STATUSES,
)
from app.services import auth_service, book_service, document_service, workforce_schedule_service

# Event types written when an employee's status crosses the working boundary.
# They carry no actor when the scheduler or the 0121 backfill writes them.
EVENT_SERVICE_END: Final = "service_end"
EVENT_TRANSFER_OUT: Final = "transfer_out"
EVENT_REINSTATEMENT: Final = "reinstatement"

_UNSPECIFIED = "غير محدد"
_SUBJECT = "النقل"

_INTRO = (
    "ولغايات تنظيمية في العمل تم نقل المذكورين بالجدول المرفق إلى الجهات "
    "المبينة بجانب أسمائهم إعتباراً من تاريخه ."
)

_COLS = ["الرقم الوظيفي", "المسمى الوظيفي", "الاسم", "من", "إلى"]
_TH = (
    "border:1px solid #000000;background:#C00000;color:#ffffff;"
    "padding:4px 9px;text-align:center;font-weight:bold"
)
_TD = "border:1px solid #000000;padding:4px 9px;text-align:center"
LETTER_SPACER = "<p>&nbsp;</p>"


def _event_hierarchy(
    department: str | None, unit: str | None, post: str | None
) -> tuple[str | None, str | None, str | None]:
    """Return a hierarchy-prefix-safe snapshot for a duty event.

    The department is recorded when the employee has one and left absent when
    they do not: most of this roster is placed by duty unit alone, and the unit
    and post are the placement worth keeping.  Only a post with no unit is
    dropped, because that is not a hierarchy path.
    """

    department = (department or "").strip() or None
    unit = (unit or "").strip() or None
    post = (post or "").strip() or None
    return department, unit, post if unit is not None else None


def _record_assignment_event(
    db: Session,
    *,
    employee: Employee,
    to_department: str | None,
    to_unit: str | None,
    to_post: str | None,
    event_type: str,
    actor_user_id: int | None,
    effective_at: datetime,
    reason: str | None = "Duty transfer",
    previous_duty: tuple[str | None, str | None, str | None] | None = None,
    new_site: str | None = None,
    previous_site: str | None = None,
) -> bool:
    """Append a dated assignment snapshot, skipping unchanged manual edits.

    ``new_site`` is given only when the employee changes site, with ``previous_site``
    when the record already holds the new one."""
    source = _event_hierarchy(
        *(previous_duty or (employee.department, employee.duty_unit, employee.duty_post))
    )
    destination = _event_hierarchy(to_department, to_unit, to_post)
    if event_type == "manual_change" and source == destination:
        return False
    from_department, from_unit, from_post = source
    to_department, event_unit, event_post = destination
    db.add(
        DutyAssignmentEvent(
            employee_id=employee.id,
            event_type=event_type,
            from_department=from_department,
            from_unit=from_unit,
            from_post=from_post,
            to_department=to_department,
            to_unit=event_unit,
            to_post=event_post,
            from_site=(previous_site or employee.site) if new_site else None,
            to_site=new_site,
            effective_at=effective_at,
            actor_user_id=actor_user_id,
            reason=reason,
        )
    )
    return True


def _enqueue_assignment_reevaluation(
    db: Session, *, employee_id: str, effective_at: datetime
) -> None:
    """Stage the current duty-hierarchy reevaluation in the caller transaction."""

    from app.services.attendance_queue_service import enqueue_evaluation

    instant = effective_at.replace(tzinfo=UTC)
    enqueue_evaluation(
        db,
        employee_id=employee_id,
        window_start_at=instant - timedelta(days=1),
        window_end_at=instant + timedelta(days=1),
        reason_code="DUTY_ASSIGNMENT_CHANGED",
        now=datetime.now(UTC),
    )


def record_new_employee_placement(db: Session, *, employee: Employee, actor_user_id: int) -> None:
    """Journal the home unit someone is added with, as a first placement does."""
    if (employee.duty_unit or "").strip():
        _record_assignment_event(
            db,
            employee=employee,
            to_department=employee.department,
            to_unit=employee.duty_unit,
            to_post=employee.duty_post,
            event_type="initial_placement",
            actor_user_id=actor_user_id,
            effective_at=datetime.now(UTC).replace(tzinfo=None),
            previous_duty=(None, None, None),
        )


def record_manual_assignment_change(
    db: Session,
    *,
    employee: Employee,
    to_department: str | None,
    to_unit: str | None,
    to_post: str | None,
    actor_user_id: int,
    effective_at: datetime,
    new_site: EmployeeSite | None = None,
) -> None:
    """Journal a direct edit before its working employee's hierarchy is mutated.

    A change of site is a transfer, which the employee's history shows."""
    recorded = _record_assignment_event(
        db,
        employee=employee,
        to_department=to_department,
        to_unit=to_unit,
        to_post=to_post,
        actor_user_id=actor_user_id,
        effective_at=effective_at,
        event_type="transfer" if new_site else "manual_change",
        reason=None,
        new_site=new_site,
    )
    if recorded and (is_attendance_unit(employee.duty_unit) or is_attendance_unit(to_unit)):
        _enqueue_assignment_reevaluation(db, employee_id=employee.id, effective_at=effective_at)


def units_left(db: Session, employee_ids: Sequence[str]) -> dict[str, str]:
    """The unit each departed employee left, which their record no longer holds."""
    if not employee_ids:
        return {}
    rows = db.execute(
        select(DutyAssignmentEvent.employee_id, DutyAssignmentEvent.from_unit)
        .where(
            DutyAssignmentEvent.employee_id.in_(employee_ids),
            DutyAssignmentEvent.event_type.in_(DUTY_DEPARTURE_EVENT_TYPES),
        )
        .order_by(DutyAssignmentEvent.id)
    )
    # The latest departure wins, even one from no unit.
    latest = {employee_id: unit for employee_id, unit in rows}
    return {employee_id: unit for employee_id, unit in latest.items() if unit}


def apply_status_change(
    db: Session,
    *,
    employee: Employee,
    from_status: str,
    actor_user_id: int | None,
    previous_duty: tuple[str | None, str | None, str | None] | None = None,
    previous_site: str | None = None,
) -> None:
    """Move ``employee`` out of, or back into, the unit structure for a status change.

    Call after ``employee.status`` holds the new status, from every writer that
    changes it. If that write also edits the hierarchy or the site, pass its
    pre-edit duty path and site. Only a crossing of the working boundary acts:

    * Active/Loaned -> Resigned/Terminated/Transferred records a departure
      (``service_end``, or ``transfer_out`` for Transferred) from the current
      unit/post to nowhere and clears both fields. It is recorded even for an
      unassigned employee, so a later return never restores an older post.
    * a departed status -> Active/Loaned restores the unit/post the latest
      departure left, with a ``reinstatement`` event. An employee already given
      a unit by the same edit keeps it; with nothing to restore they stay
      unassigned.

    Moves between two departed statuses, or between Active and Loaned, record
    nothing; a departed employee stays out of the structure, so a unit/post set
    by the same edit is dropped. Stages the rows on ``db``; the caller commits.
    """

    departed_now = from_status not in (
        EMPLOYEE_STATUS_RESIGNED,
        EMPLOYEE_STATUS_TERMINATED,
    ) and employee.status in (EMPLOYEE_STATUS_RESIGNED, EMPLOYEE_STATUS_TERMINATED)
    if departed_now:
        actor = None
        if actor_user_id is not None:
            actor_user = db.get(User, actor_user_id)
            if actor_user is not None:
                actor = actor_user.display_name or actor_user.email
        auth_service.disable_departed_employee_users(db, employee.id, actor=actor)

    was_working = from_status in WORKING_STATUSES
    is_working = employee.status in WORKING_STATUSES
    if was_working == is_working:
        if not is_working:
            employee.duty_unit = None
            employee.duty_post = None
        return
    effective_at = datetime.now(UTC).replace(tzinfo=None)
    new_site = employee.site if previous_site not in (None, employee.site) else None
    if not is_working:
        _record_assignment_event(
            db,
            employee=employee,
            to_department=None,
            to_unit=None,
            to_post=None,
            event_type=(
                EVENT_TRANSFER_OUT
                if employee.status == EMPLOYEE_STATUS_TRANSFERRED
                else EVENT_SERVICE_END
            ),
            actor_user_id=actor_user_id,
            effective_at=effective_at,
            reason=None,
            previous_duty=previous_duty,
            new_site=new_site,
            previous_site=previous_site,
        )
        employee.duty_unit = None
        employee.duty_post = None
    else:
        unit, post = employee.duty_unit, employee.duty_post
        if not (unit or "").strip():
            db.flush()
            departure = db.scalar(
                select(DutyAssignmentEvent)
                .where(
                    DutyAssignmentEvent.employee_id == employee.id,
                    DutyAssignmentEvent.event_type.in_(DUTY_DEPARTURE_EVENT_TYPES),
                )
                .order_by(DutyAssignmentEvent.id.desc())
                .limit(1)
            )
            if departure is not None and departure.from_unit is not None:
                unit, post = departure.from_unit, departure.from_post
            elif new_site is None:
                return
        _record_assignment_event(
            db,
            employee=employee,
            to_department=employee.department,
            to_unit=unit,
            to_post=post,
            event_type=EVENT_REINSTATEMENT,
            actor_user_id=actor_user_id,
            effective_at=effective_at,
            reason=None,
            previous_duty=previous_duty,
            new_site=new_site,
            previous_site=previous_site,
        )
        employee.works_with = works_with_after(employee.duty_unit, unit, employee.works_with)
        employee.duty_unit = unit
        employee.duty_post = post
        db.flush()
        workforce_schedule_service.reconcile_duty_crew_membership(
            db, employee_id=employee.id, effective_at=effective_at
        )
    _enqueue_assignment_reevaluation(db, employee_id=employee.id, effective_at=effective_at)


def location_label(unit: str | None, post: str | None) -> str:
    """``unit - post`` / just the unit / ``غير محدد`` when empty."""
    unit = (unit or "").strip()
    post = (post or "").strip()
    if unit and post:
        return f"{unit} - {post}"
    if unit:
        return unit
    return _UNSPECIFIED


def _employee_display_name(emp: Employee) -> str:
    """Prefer the Arabic name; fall back to English; never blank."""
    return (emp.name_ar or emp.name_en or emp.id or "").strip()


def letter_table(
    columns: Sequence[str],
    rows: Iterable[Sequence[str]],
    *,
    widths: Sequence[int] = (),
    font_size_pt: int | None = None,
) -> str:
    """A red-header RTL General Book table. Plain-text cells are escaped here.

    ``widths`` are relative column widths, first (rightmost) column first.
    ``font_size_pt`` sets every cell's size, to match the letter's text.
    A newline in a cell starts a new line inside it.
    """
    cols = "".join(f'<col style="width:{width}%"/>' for width in widths)
    head = "".join(f'<th style="{_TH}">{html.escape(c)}</th>' for c in columns)
    out = [f"<colgroup>{cols}</colgroup>" if cols else "", f"<tr>{head}</tr>"]
    for cells in rows:
        lines = ("<br/>".join(html.escape(line) for line in c.split("\n")) for c in cells)
        out.append("<tr>" + "".join(f'<td style="{_TD}">{cell}</td>' for cell in lines) + "</tr>")
    size = f";font-size:{font_size_pt}pt" if font_size_pt else ""
    return f'<table dir="rtl" style="border-collapse:collapse{size}">' + "".join(out) + "</table>"


def _build_body_html(
    rows: list[tuple[Employee, str, str | None]],
    new_sites: Mapping[str, EmployeeSite] = {},
) -> str:
    """Intro sentence + a red-header from→to ``<table>``; nothing else.

    The General Book paper already prints the greeting (…أعلاه انه) before the
    body and the closing (للتفضل بالعلم وإجراءاتكم) after it, so neither is
    repeated here.

    Each row is ``(employee, to_unit, to_post)``. The ``من`` column reads the
    employee's CURRENT unit/post, so callers must build the body BEFORE staging
    the move; ``إلى`` is that row's OWN destination, which is what lets one
    letter cover several source units and even a swap. ``new_sites`` holds the
    employees who change site: both of their places then start with the site,
    because the two sites have units of the same name. No effective date or
    reason is rendered — the letter uses ``إعتباراً من تاريخه`` verbatim (see
    the spec).
    """

    def place(emp: Employee, site: str, label: str) -> str:
        return f"{SITE_NAMES_AR[site]} - {label}" if emp.id in new_sites else label

    table = letter_table(
        _COLS,
        (
            (
                emp.id,
                (emp.position_ar or "").strip(),
                _employee_display_name(emp),
                place(emp, emp.site, location_label(emp.duty_unit, emp.duty_post)),
                place(emp, new_sites.get(emp.id, emp.site), location_label(to_unit, to_post)),
            )
            for emp, to_unit, to_post in rows
        ),
    )

    intro = f"<p>{html.escape(_INTRO)}</p>"
    return intro + LETTER_SPACER + table + LETTER_SPACER


def transfer(
    db: Session,
    *,
    moves: list[DutyTransferMove],
    recipient_id: int | None = None,
    manager_id: int | None = None,
    cc: list[str] | None = None,
    current_user: User,
) -> DutyTransferResult:
    """Move each employee to its own ``to_unit``/``to_post``, and to ``to_site`` when one
    is given, and mint the letter.

    Raises ``ValidationFailedError`` (422) on an empty move list, a blank
    ``to_unit``, a repeated employee, an unknown employee id, or an employee
    who is not working (Resigned, Terminated, Transferred): a departed employee
    cannot be posted.
    """
    if not moves:
        raise ValidationFailedError("DUTY_NO_EMPLOYEES", "At least one employee is required")

    # Resolve every move in request order (which is the letter's row order):
    # normalise the destination, refuse a repeated employee (two destinations for
    # one person is ambiguous — the operator, not us, decides), and load the row
    # so an unknown id fails before anything is written.
    rows: list[tuple[Employee, str, str | None]] = []
    seen: set[str] = set()
    new_sites: dict[str, EmployeeSite] = {}
    for move in moves:
        to_unit = (move.to_unit or "").strip()
        if not to_unit:
            raise ValidationFailedError("DUTY_NO_UNIT", "Destination unit is required")
        to_post = move.to_post.strip() if move.to_post and move.to_post.strip() else None
        if move.employee_id in seen:
            raise ValidationFailedError(
                "DUTY_DUPLICATE_EMPLOYEE",
                f"Employee {move.employee_id!r} appears more than once",
                id=move.employee_id,
            )
        seen.add(move.employee_id)
        emp = db.get(Employee, move.employee_id)
        if emp is None:
            raise ValidationFailedError(
                "DUTY_EMPLOYEE_NOT_FOUND",
                f"Employee {move.employee_id!r} does not exist",
                id=move.employee_id,
            )
        if emp.status not in WORKING_STATUSES:
            raise ValidationFailedError(
                "DUTY_EMPLOYEE_DEPARTED",
                f"Employee {move.employee_id!r} is not working and cannot be posted",
                id=move.employee_id,
            )
        if move.to_site is not None and move.to_site != emp.site:
            new_sites[emp.id] = move.to_site
        rows.append((emp, to_unit, to_post))

    # No-book path: when EVERY selected employee is currently unassigned, this is
    # initial placement, not a transfer needing a formal letter — just move them.
    if all(not (emp.duty_unit or "").strip() for emp, _, _ in rows):
        effective_at = datetime.now(UTC).replace(tzinfo=None)
        for emp, to_unit, to_post in rows:
            _record_assignment_event(
                db,
                employee=emp,
                to_department=emp.department,
                to_unit=to_unit,
                to_post=to_post,
                event_type="initial_placement",
                actor_user_id=current_user.id,
                effective_at=effective_at,
                new_site=new_sites.get(emp.id),
            )
            _enqueue_assignment_reevaluation(db, employee_id=emp.id, effective_at=effective_at)
            emp.site = new_sites.get(emp.id, emp.site)
            emp.works_with = works_with_after(emp.duty_unit, to_unit, emp.works_with)
            emp.duty_unit = to_unit
            emp.duty_post = to_post
            workforce_schedule_service.reconcile_duty_crew_membership(
                db, employee_id=emp.id, effective_at=effective_at, current_user=current_user
            )
        db.commit()
        return DutyTransferResult(moved=[emp.id for emp, _, _ in rows])

    # The letter is a General Book: honour that service's capability exactly as
    # /documents/generate does, before any employee is moved.
    book_service.require_record_type_access(
        db,
        current_user,
        category_id=document_service.record_category_for_template("General Book"),
        service_id="General Book",
        classification_code="12/1",
    )

    # Otherwise mint the transfer letter. Build the body from CURRENT (FROM)
    # locations BEFORE mutating.
    body_html = _build_body_html(rows, new_sites)

    # Stage the immutable event alongside each legacy mutation.  The document
    # generator's one commit therefore persists all three records together.
    effective_at = datetime.now(UTC).replace(tzinfo=None)
    for emp, to_unit, to_post in rows:
        _record_assignment_event(
            db,
            employee=emp,
            to_department=emp.department,
            to_unit=to_unit,
            to_post=to_post,
            event_type="transfer",
            actor_user_id=current_user.id,
            effective_at=effective_at,
            new_site=new_sites.get(emp.id),
        )
        _enqueue_assignment_reevaluation(db, employee_id=emp.id, effective_at=effective_at)
        emp.site = new_sites.get(emp.id, emp.site)
        emp.works_with = works_with_after(emp.duty_unit, to_unit, emp.works_with)
        emp.duty_unit = to_unit
        emp.duty_post = to_post
        workforce_schedule_service.reconcile_duty_crew_membership(
            db, employee_id=emp.id, effective_at=effective_at, current_user=current_user
        )

    fields: dict[str, Any] = {"subject": _SUBJECT, "body": body_html}
    if recipient_id is not None:
        fields["recipient_id"] = recipient_id
    if cc:
        fields["cc"] = cc

    result = document_service.generate_document(
        db,
        employee_id=None,  # admin form — no bound employee
        template_id="General Book",
        fields=fields,
        manager_id=manager_id,
        current_user=current_user,
        commit=True,
        # Transfer letters file under شؤون القوة (Force affairs) in the
        # government classification index; every General Book ref now comes
        # from the classified register.
        classification_code="12/1",
    )

    return DutyTransferResult(
        book_id=result.book_id,
        ref=result.ref_number,
        document_id=result.document_id,
        moved=[emp.id for emp, _, _ in rows],
    )
