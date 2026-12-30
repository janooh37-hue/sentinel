"""Two standing office lists. Only a finalized Friday changes the duty calendar."""

from __future__ import annotations

import json
import re
from collections import defaultdict
from datetime import UTC, date, datetime, timedelta
from typing import cast

from sqlalchemy import ColumnElement, delete, func, select
from sqlalchemy.orm import Session

from app.api.errors import ConflictError, NotFoundError, ValidationFailedError
from app.core.clock import organization_today, utcnow
from app.core.duty import FEMALE_STAFF_UNIT, OFFICE_UNIT
from app.db import models as m
from app.db.repos._locking import begin_immediate_if_idle
from app.db.workforce_models import (
    AttendanceCase,
    DutyAssignmentEvent,
    WorkCrew,
    WorkCrewMembership,
    WorkShiftOverride,
)
from app.schemas.employee import WORKING_STATUSES
from app.schemas.friday_duty import (
    FridayAttendance,
    FridayEdit,
    FridayGroupMove,
    FridayGroupsWrite,
    FridayMemberWrite,
    FridayOverview,
    FridayPerson,
    FridaySchedule,
    FridaySummary,
    FridayWeek,
    FridayWrite,
    Group,
    Status,
)
from app.services import attendance_evaluation_service, settings_service
from app.services.friday_attendance import (
    friday_window,
    materialize_started_fridays,
    regular_assignments,
    replaced_fridays,
    sync_friday,
)
from app.services.friday_roster_attendance import roster_attendance
from app.services.office_holidays import confirmed_office_holidays
from app.services.workforce_etag import etag_for, require_if_match
from app.services.workforce_leave import excusing_span
from app.services.workforce_schedule_service import FRIDAY_ROSTER_CORRELATION_PREFIX
from app.services.workforce_seed_service import OFFICE_CREW_CODE

_ANCHOR = date(2026, 12, 11)
_WEEK = timedelta(weeks=1)
#: The first Friday with regular scans from both groups. Older ones cannot be recorded.
FIRST_RECORDED = date(2026, 5, 15)
#: Live readings and history are not part of an issued copy or its version token.
_LIVE = {"attendance", "group_history", "rank"}
_PLAIN_ALEF = str.maketrans("أإآ", "ااا")
#: Job titles from the employee profile, highest first, written with plain alef. Timesheet
#: designations are client-facing labels, not real grades, so they must not order people.
#: The staff list sorts by the same order (``frontend/src/lib/positions.ts``).
_TITLE_ORDER = (
    "مدير المشروع", "مدير فرع", "رئيس قسم", "مناوب عام", "مشرف", "مساعد مشرف", "حارس امن",
)  # fmt: skip
#: "مشرفة" ranks with "مشرف".
_FEMININE = re.compile(r"ة\b")


def upcoming(today: date | None = None) -> date:
    today = today or organization_today()
    return today + timedelta(days=(4 - today.weekday()) % 7)


def _group(day: date) -> Group:
    if day.weekday() != 4 or not 2000 <= day.year <= 2100:
        raise ValidationFailedError("FRIDAY_INVALID", "Select a Friday between 2000 and 2100.")
    return "A" if (day - _ANCHOR).days % 14 == 0 else "B"


def _open(day: date) -> bool:
    return utcnow() < friday_window(day)[0]


def _recording(day: date) -> bool:
    """A finished Friday can be recorded or corrected. One in progress cannot change."""
    return day >= FIRST_RECORDED and utcnow() >= friday_window(day)[1]


def _expired(draft: m.FridayRoster) -> bool:
    """A plan left unissued before the shift is not an edit of the recorded Friday."""
    starts = friday_window(draft.day)[0]
    return utcnow() >= starts > draft.saved_at


def _was_on_duty(entry: m.FridayEntry) -> bool:
    """Leave entered later excuses a recorded duty without ending it."""
    return entry.status == "work" or (
        entry.status in ("annual", "leave") and bool(entry.snapshot.get("on_record"))
    )


def _group_changes(db: Session) -> dict[str, list[m.FridayGroupChange]]:
    result: dict[str, list[m.FridayGroupChange]] = defaultdict(list)
    for change in db.scalars(select(m.FridayGroupChange).order_by(m.FridayGroupChange.day)):
        result[change.employee_id].append(change)
    return result


def _group_on(changes: list[m.FridayGroupChange], day: date, current: str | None) -> Group | None:
    group = current
    if changes:
        group = changes[0].previous_group
        for change in changes:
            if change.day > day:
                break
            group = change.group_code
    return cast("Group | None", group)


def _conflicts(
    db: Session, start: date, end: date, employee_ids: list[str]
) -> set[tuple[date, str]]:
    windows = []
    day = upcoming(start)
    while day <= end:
        windows.append((day, *friday_window(day), f"{FRIDAY_ROSTER_CORRELATION_PREFIX}{day}"))
        day += _WEEK
    if not windows or not employee_ids:
        return set()
    override = WorkShiftOverride
    assignments = db.execute(
        select(
            override.employee_id, override.starts_at, override.ends_at, override.correlation_id
        ).where(
            override.employee_id.in_(employee_ids),
            override.cancelled_at.is_(None),
            override.starts_at < windows[-1][2],
            override.ends_at > windows[0][1],
        )
    )
    conflicts = {
        (day, employee_id)
        for employee_id, starts, ends, correlation in assignments
        for day, begins, finishes, own_id in windows
        if correlation != own_id and starts < finishes and ends > begins
    }
    regular = regular_assignments(db, employee_ids, windows[0][1], windows[-1][2])
    conflicts.update(
        (day, employee_id)
        for employee_id, starts, ends in regular
        for day, begins, finishes, _ in windows
        if starts < finishes and ends > begins
    )
    conflicts.update(replaced_fridays(db, employee_ids, [window[0] for window in windows]))
    return conflicts


def _latest(db: Session, start: date, end: date) -> dict[date, m.FridayRoster]:
    """Drafts never displace an issued version for rest, payroll or attendance."""
    rows = db.scalars(
        select(m.FridayRoster)
        .where(m.FridayRoster.day.between(start, end), m.FridayRoster.finalized.is_(True))
        .order_by(m.FridayRoster.revision)
    )
    return {r.day: r for r in rows}


def _entries(db: Session, roster: m.FridayRoster) -> list[m.FridayEntry]:
    return list(
        db.scalars(
            select(m.FridayEntry)
            .where(m.FridayEntry.roster_id == roster.id)
            .order_by(m.FridayEntry.ordinal)
        )
    )


def _frozen(
    db: Session, roster: m.FridayRoster, *, editable: bool = False, live: bool = False
) -> FridayWeek:
    rows = [FridayPerson.model_validate(e.snapshot) for e in _entries(db, roster)]
    holiday = roster.day in confirmed_office_holidays(db, roster.day, roster.day)
    if live and not holiday:
        readings = roster_attendance(db, roster.day, [row.employee_id for row in rows])
        for row in rows:
            row.attendance = readings.get(row.employee_id)
    return FridayWeek(
        day=roster.day,
        group=_group(roster.day),
        state="final" if roster.finalized else "draft",
        revision=roster.revision,
        saved_by=roster.saved_by,
        saved_at=roster.saved_at,
        editable=editable,
        token=etag_for((roster.day, roster.revision, roster.finalized)),
        rows=rows,
        removed_ids=[],
        recording=_recording(roster.day) and not holiday,
        holiday=holiday,
    )


def issued(
    db: Session, day: date, revision: int | None = None, *, live: bool = False
) -> FridayWeek:
    """``live`` adds scan times, which only roster managers may read here."""
    _group(day)
    query = select(m.FridayRoster).where(
        m.FridayRoster.day == day, m.FridayRoster.finalized.is_(True)
    )
    if revision is not None:
        query = query.where(m.FridayRoster.revision == revision)
    roster = db.scalar(query.order_by(m.FridayRoster.revision.desc()).limit(1))
    if roster is None:
        raise NotFoundError("FRIDAY_NOT_ISSUED", "No issued roster for this Friday and revision.")
    return _frozen(db, roster, live=live)


def _title_rank(title: str) -> int | None:
    """Where a profile job title sorts on the roster; 1 is highest, None is not listed."""
    plain = _FEMININE.sub("", " ".join(title.translate(_PLAIN_ALEF).split()))
    plain = plain.removeprefix("قائم باعمال ")
    for rank, listed in enumerate(_TITLE_ORDER, 1):
        if plain == listed or plain.startswith(f"{listed} "):
            return rank
    return None


class _Rotation:
    """Load one calendar window in batches, not one leave/history lookup per person."""

    def __init__(self, db: Session, start: date, end: date, *, issued_only: bool = False):
        self.db = db
        self.finals = _latest(db, start if issued_only else start - 8 * _WEEK, end)
        self.drafts = (
            {
                r.day: r
                for r in db.scalars(
                    select(m.FridayRoster).where(
                        m.FridayRoster.day.between(start, end),
                        m.FridayRoster.finalized.is_(False),
                    )
                )
                if r.day not in self.finals or not _expired(r)
            }
            if not issued_only
            else {}
        )
        # Earlier closures matter too: a duty they cancelled earns no rest.
        self.holidays = confirmed_office_holidays(db, start - 8 * _WEEK, end)
        self.saved: dict[int, dict[str, m.FridayEntry]] = defaultdict(dict)
        self.work: dict[str, set[date]] = defaultdict(set)
        self.rest: dict[str, set[date]] = defaultdict(set)
        dates = {r.id: r.day for r in self.finals.values()}
        roster_ids = set(dates).union(r.id for r in self.drafts.values())
        if roster_ids:
            for entry in db.scalars(
                select(m.FridayEntry)
                .where(m.FridayEntry.roster_id.in_(roster_ids))
                .order_by(m.FridayEntry.ordinal)
            ):
                self.saved[entry.roster_id][entry.employee_id] = entry
                issued_day = dates.get(entry.roster_id)
                if issued_only or issued_day is None or issued_day in self.holidays:
                    continue
                if entry.status == "work":
                    self.work[entry.employee_id].add(issued_day)
                if entry.cover:
                    self.rest[entry.employee_id].update(
                        (issued_day + _WEEK, issued_day + 2 * _WEEK)
                    )
        if issued_only:
            return
        self.changes = _group_changes(db)
        # Correcting a recorded Friday must keep people who have since left the office.
        self.recorded: set[str] = set()
        self.settled: set[str] = set()
        for roster in (*self.finals.values(), *self.drafts.values()):
            if not (start <= roster.day <= end and _recording(roster.day)):
                continue
            if not _expired(roster):
                self.settled.update(self.saved[roster.id])
                self.recorded.update(self.saved[roster.id])
            elif roster.finalized:
                self.recorded.update(self.saved[roster.id])
        self.judged = {
            (day, employee_id)
            for day, employee_id in db.execute(
                select(AttendanceCase.operational_date, AttendanceCase.employee_id)
                .join(WorkShiftOverride, WorkShiftOverride.id == AttendanceCase.shift_override_id)
                .where(
                    AttendanceCase.employee_id.in_(self.recorded),
                    AttendanceCase.operational_date.between(start, end),
                    AttendanceCase.cover_suppressed.is_(False),
                    WorkShiftOverride.correlation_id.startswith(FRIDAY_ROSTER_CORRELATION_PREFIX),
                )
            )
        }
        #: Where people who have moved since worked on a finished Friday.
        self.posts: dict[str, tuple[str, str]] = {}
        self.units: dict[str, str] = {}
        eligible = self._eligible(start, end)
        staff = db.execute(
            select(m.Employee, m.FridayMember, eligible.label("eligible"))
            .outerjoin(m.FridayMember, m.FridayMember.employee_id == m.Employee.id)
            .where(m.Employee.id.in_(self.recorded) | eligible)
            .order_by(m.FridayMember.ordinal.asc().nulls_last(), m.Employee.id)
        ).all()
        self.staff = [(employee, member) for employee, member, _ in staff]
        self.eligible = {employee.id for employee, _, eligible_now in staff if eligible_now}
        self.on_company = self._on_company(start, end)
        self.conflicts = _conflicts(db, start, end, [employee.id for employee, _ in self.staff])
        self.leave: dict[tuple[date, str], str] = {}
        for leave in db.scalars(
            select(m.Leave).where(
                m.Leave.employee_id.in_([employee.id for employee, _ in self.staff]),
                m.Leave.deleted_at.is_(None),
                m.Leave.start_date <= end,
                m.Leave.end_date >= start,
            )
        ):
            span = excusing_span(leave)
            if span is not None:
                d = upcoming(max(start, span.start_date))
                while d <= min(span.end_date, end):
                    key = d, leave.employee_id
                    if span.kind != "annual" or key not in self.leave:
                        self.leave[key] = span.kind
                    d += _WEEK

    def _eligible(self, start: date, end: date) -> ColumnElement[bool]:
        employee = m.Employee
        serving = (employee.doj.is_(None) | (employee.doj <= end)) & (
            employee.end_date.is_(None) | (employee.end_date >= start)
        )
        home_unit = func.trim(employee.duty_unit)
        # Female staff on a company's shifts are left out Friday by Friday (`_on_company`).
        office_units = (OFFICE_UNIT, FEMALE_STAFF_UNIT)
        office = home_unit.in_(office_units)
        working = employee.status.in_(WORKING_STATUSES)
        if not _recording(end):
            return serving & office & working
        # A finished Friday belongs to whoever was in the office then, not today.
        units = self.units
        # A return can be entered days later; the status history has its real date.
        returned = {
            employee_id
            for employee_id in self.db.scalars(
                select(m.EmployeeStatusEvent.employee_id).where(
                    m.EmployeeStatusEvent.to_status.in_(WORKING_STATUSES),
                    m.EmployeeStatusEvent.from_status.not_in(WORKING_STATUSES),
                    m.EmployeeStatusEvent.created_at > friday_window(end)[0],
                    m.EmployeeStatusEvent.effective_date <= end,
                )
            )
        }
        for employee_id, kind, unit, department, post in self.db.execute(
            select(
                DutyAssignmentEvent.employee_id,
                DutyAssignmentEvent.event_type,
                DutyAssignmentEvent.from_unit,
                DutyAssignmentEvent.from_department,
                DutyAssignmentEvent.from_post,
            )
            .where(
                DutyAssignmentEvent.effective_at > friday_window(end)[0],
                DutyAssignmentEvent.from_unit.is_not(None)
                | (DutyAssignmentEvent.event_type == "reinstatement"),
            )
            .order_by(DutyAssignmentEvent.effective_at, DutyAssignmentEvent.id)
        ):
            if kind == "reinstatement" and employee_id in returned:
                continue
            if employee_id not in units:
                # A return names no earlier unit: they were away until then.
                units[employee_id] = (unit or "").strip()
                self.posts[employee_id] = department or "", post or ""
        grouped = employee.id.in_(select(m.FridayMember.employee_id)) | employee.id.in_(
            self.changes
        )
        then_office = employee.id.in_([key for key, was in units.items() if was in office_units])
        still_office = office & (employee.id.not_in(units) | then_office)
        served = working | employee.end_date.is_not(None) | then_office
        return serving & (
            ((still_office | then_office) & grouped & served) | (still_office & working)
        )

    def _on_company(self, start: date, end: date) -> set[tuple[date, str]]:
        """Fridays on which female staff follow a company's shifts, not the office groups."""
        women = {
            employee.id: employee.works_with
            for employee, _ in self.staff
            if self.units.get(employee.id, (employee.duty_unit or "").strip()) == FEMALE_STAFF_UNIT
        }
        if not women:
            return set()
        crews: dict[str, list[tuple[datetime, datetime | None, str]]] = defaultdict(list)
        membership = WorkCrewMembership
        for employee_id, starts, ends, code in self.db.execute(
            select(
                membership.employee_id,
                membership.effective_from,
                membership.effective_to,
                WorkCrew.code,
            )
            .join(WorkCrew, WorkCrew.id == membership.crew_id)
            .where(
                membership.employee_id.in_(women),
                membership.effective_from <= friday_window(end)[0],
                membership.effective_to.is_(None)
                | (membership.effective_to > friday_window(start)[0]),
            )
        ):
            crews[employee_id].append((starts, ends, code))
        result = set()
        day = upcoming(start)
        while day <= end:
            opens = friday_window(day)[0]
            for employee_id, works_with in women.items():
                # Their crew on that day decides; without one, whom they are to work with.
                office = (works_with or OFFICE_UNIT) == OFFICE_UNIT
                for starts, ends, code in crews[employee_id]:
                    if starts <= opens and (ends is None or ends > opens):
                        office = code == OFFICE_CREW_CODE
                if not office:
                    result.add((day, employee_id))
            day += _WEEK
        return result

    def propose(self, day: date, *, calendar: bool = False) -> FridayWeek:
        group = _group(day)
        final = self.finals.get(day)
        draft = self.drafts.get(day)
        source = draft or final
        previous = self.finals.get(day - 2 * _WEEK)
        saved = self.saved[source.id] if source else {}
        prior = self.saved[previous.id] if previous else {}
        holiday = day in self.holidays
        recording = _recording(day) and not holiday
        confirmed = self.saved[final.id] if final and recording else {}
        readings: dict[str, FridayAttendance] = (
            {}
            if holiday or calendar
            else roster_attendance(self.db, day, [emp.id for emp, _ in self.staff])
        )
        rows: dict[str, FridayPerson] = {}
        for emp, member in self.staff:
            eid = emp.id
            title = emp.position_ar or emp.position or ""
            old = saved.get(eid)
            reading = readings.get(eid)
            came = recording and reading is not None and reading.state == "present"
            # A copy issued before the shift is only a plan for someone who then left
            # or moved, unless they came in or the register already holds the duty.
            kept = recording and (
                eid in self.settled
                or (eid in self.recorded and (came or (day, eid) in self.judged))
            )
            if not kept and (
                eid not in self.eligible
                or (day, eid) in self.on_company
                or (emp.doj and emp.doj > day)
                or (emp.end_date and emp.end_date < day)
            ):
                continue
            reference = old or prior.get(eid)
            edit = FridayEdit(employee_id=eid)
            if old:
                edit = FridayEdit.model_validate({**old.snapshot["edit"], "employee_id": eid})
                # Copies issued before reasons existed only say that it was cover.
                if old.cover and edit.reason is None:
                    edit.reason = "cover"
                if recording and draft and _expired(draft):
                    # A plan nobody issued says nothing about what happened.
                    edit.working = edit.reason = None
            changes = self.changes.get(eid, [])
            assigned = _group_on(changes, day, member.group_code if member else None)
            on_record = recording and (came or (eid in confirmed and _was_on_duty(confirmed[eid])))
            due = assigned == group
            branch = member.branch if member else None
            if member is None and assigned and changes:
                branch = changes[-1].previous_branch
            department, duty_post = self.posts.get(eid, (emp.department or "", emp.duty_post or ""))
            unit = self.units.get(eid, (emp.duty_unit or "").strip())
            if unit != FEMALE_STAFF_UNIT:
                unit = OFFICE_UNIT
            if eid in confirmed:
                # A later transfer must not move a duty already recorded.
                department = confirmed[eid].snapshot["department"]
                unit = confirmed[eid].snapshot.get("duty_unit", OFFICE_UNIT)
                duty_post = confirmed[eid].snapshot["duty_post"]
                branch = confirmed[eid].snapshot["group_branch"]
            leave = self.leave.get((day, eid))
            resting = day in self.rest[eid]
            conflict = (day, eid) in self.conflicts
            if holiday:
                status: Status = "off"
            elif resting and not on_record:
                status = "rest"
            elif leave:
                status = "annual" if due and leave == "annual" else "leave"
            elif not assigned and not on_record:
                status = "unassigned"
            else:
                status = "work" if (due or on_record) and not conflict else "off"
            if (
                status not in ("work", "off")
                or holiday
                or conflict
                or (old and old.snapshot["group"] != assigned)
            ) and not (recording and edit.working is False):
                edit.working = None
            person = FridayPerson(
                employee_id=eid,
                name_ar=emp.name_ar or emp.name_en,
                name_en=emp.name_en,
                position_ar=title,
                position_en=emp.position or "",
                rank=None if calendar else _title_rank(title),
                department=department,
                duty_unit=unit,
                duty_post=duty_post,
                group=assigned,
                group_branch=branch,
                branch=branch or department or unit,
                post=duty_post,
                status=status,
                cover=False,
                changes=[],
                edit=edit,
                recent_count=sum(day - 8 * _WEEK <= d < day for d in self.work[eid]),
                on_record=on_record,
                attendance=reading,
                group_history=[
                    FridayGroupMove(
                        from_group=cast("Group | None", change.previous_group),
                        to_group=cast("Group | None", change.group_code),
                        day=change.day,
                        saved_by=change.saved_by,
                    )
                    for change in reversed(changes)
                ],
            )
            if reference:
                before = reference.snapshot
                if (before["department"], before["duty_post"]) != (
                    person.department,
                    person.duty_post,
                ):
                    person.changes.append("location")
                if reference.status in ("annual", "leave") and not leave:
                    person.changes.append("returned")
            elif prior or saved or not assigned:
                person.changes.append("new")
            if leave and due and not resting:
                person.changes.append("leave")
            if day - _WEEK in self.work[eid]:
                person.changes.append("consecutive")
            if conflict:
                person.changes.append("assignment")
            if not holiday:
                _apply(person, edit, group)
            rows[eid] = person
        ordered = [rows.pop(eid) for eid in (saved or prior) if eid in rows]
        ordered.extend(rows.values())
        removed = sorted((saved or prior).keys() - {row.employee_id for row in ordered})
        result = FridayWeek(
            day=day,
            group=group,
            state="draft" if draft else "proposal",
            revision=final.revision + 1 if final else 1,
            token="",
            editable=not holiday and (_open(day) or recording),
            recording=recording,
            in_register=recording and _in_register(self.db, day),
            saved_by=draft.saved_by if draft else None,
            saved_at=draft.saved_at if draft else None,
            rows=ordered,
            removed_ids=removed,
            holiday=holiday,
        )
        if not calendar:
            result.token = etag_for(result.model_dump(exclude={"rows": {"__all__": _LIVE}}))
        return result


def _apply(row: FridayPerson, edit: FridayEdit, group: Group) -> None:
    """A weekly position or cover must never change the underlying group or home post."""
    if row.status in ("work", "off") and "assignment" not in row.changes:
        due = row.group == group
        expected = due or row.on_record
        working = expected if edit.working is None else edit.working
        row.status = "work" if working else "off"
        if due or not working:
            edit.reason = None
        elif edit.reason is None and not row.on_record:
            edit.reason = "cover"
        # A penalty, or a past scan with no reason given, earns no Fridays off.
        row.cover = edit.reason == "cover"
        if working == expected:
            edit.working = None
    elif edit.working:
        raise ValidationFailedError("FRIDAY_INVALID", "Unavailable employees cannot be assigned.")
    else:
        # Leave may end later: remember the cover, or that a manager removed them.
        excused = row.status in ("annual", "leave")
        if not (excused and edit.working is False):
            edit.working = None
        if not (excused and row.on_record):
            edit.reason = None
        row.cover = edit.reason == "cover"
    row.post = edit.post or row.duty_post
    row.branch = edit.branch or row.group_branch or row.department or row.duty_unit
    row.edit = edit
    if "override" in row.changes:
        row.changes.remove("override")
    if edit.working is not None or edit.reason or edit.post or edit.branch:
        row.changes.append("override")


def week(
    db: Session, day: date, *, revision: int | None = None, revise: bool = False
) -> FridayWeek:
    _group(day)
    if revision is not None:
        return issued(db, day, revision, live=True)
    rotation = _Rotation(db, day, day)
    editable = (_open(day) or _recording(day)) and day not in rotation.holidays
    if day in rotation.finals and (not editable or (not revise and day not in rotation.drafts)):
        result = _frozen(db, rotation.finals[day], editable=editable, live=True)
        if _open(day) and editable:
            # A closure withdrawn after an earlier cover brings back a duty on a rest Friday.
            for row in result.rows:
                if row.status == "work" and day in rotation.rest[row.employee_id]:
                    row.changes.append("rest")
        return result
    if day in rotation.drafts and not editable and not _open(day):
        return _frozen(db, rotation.drafts[day], live=True)
    return rotation.propose(day)


def _checked(db: Session, day: date, token: str, ids: list[str]) -> FridayWeek:
    result = week(db, day, revise=True)
    if not result.editable:
        raise ConflictError("FRIDAY_CLOSED", "This Friday is closed or has already started.")
    require_if_match(token, result.token, code="FRIDAY_STALE")
    if len(ids) != len(result.rows) or set(ids) != {r.employee_id for r in result.rows}:
        raise ValidationFailedError(
            "FRIDAY_INVALID", "Include each eligible employee exactly once."
        )
    return result


def _audit(db: Session, actor: m.User, day: date, action: str, **details: object) -> None:
    db.add(
        m.AuditLog(
            actor=actor.email,
            action=f"friday_duty.{action}",
            entity_type="friday_duty",
            entity_id=day.isoformat(),
            payload=json.dumps(details, ensure_ascii=False),
        )
    )


def _move_group(
    db: Session,
    actor: m.User,
    changes: list[m.FridayGroupChange],
    member: FridayMemberWrite,
    day: date,
    current: str | None,
    branch: str | None,
) -> str | None:
    """Move one person from ``day`` until their next dated move; return today's standing group."""
    earlier = [change for change in changes if change.day < day]
    same = next((change for change in changes if change.day == day), None)
    later = [change for change in changes if change.day > day]
    before = (
        earlier[-1].group_code if earlier else changes[0].previous_group if changes else current
    )
    if same is not None:
        db.delete(same)
        db.flush()
    if member.group != before:
        earlier.append(
            m.FridayGroupChange(
                employee_id=member.employee_id,
                day=day,
                previous_group=before,
                previous_branch=branch,
                group_code=member.group,
                saved_by=actor.email,
                saved_at=utcnow(),
            )
        )
        db.add(earlier[-1])
    if later:
        if later[0].group_code == member.group:
            db.delete(later.pop(0))
        else:
            later[0].previous_group = member.group
    kept = earlier + later
    return kept[-1].group_code if kept else before


def set_groups(db: Session, actor: m.User, day: date, body: FridayGroupsWrite) -> FridayWeek:
    if begin_immediate_if_idle(db):
        db.expire_all()
    before = _checked(db, day, body.token, [r.employee_id for r in body.members])
    existing = {
        item.employee_id: item
        for item in db.scalars(
            select(m.FridayMember).where(
                m.FridayMember.employee_id.in_([row.employee_id for row in before.rows])
            )
        )
    }
    rows = {row.employee_id: row for row in before.rows}
    changes = _group_changes(db)
    changed = []
    moved = {}
    for index, item in enumerate(body.members):
        member = existing.get(item.employee_id)
        standing = member.group_code if member else None
        shown = rows[item.employee_id]
        dated = changes.get(item.employee_id, [])
        groups_branch = member.branch if member else dated[-1].previous_branch if dated else None
        if item.group != shown.group:
            moved[item.employee_id] = [shown.group, item.group]
            standing = _move_group(
                db,
                actor,
                dated,
                item,
                day,
                standing,
                groups_branch,
            )
        if standing is None:
            # No standing row is left, so the last move holds the branch of earlier Fridays.
            if item.group and dated and (item.branch or None) != shown.group_branch:
                dated[-1].previous_branch = item.branch or None
                changed.append(item.employee_id)
            if member:
                db.delete(member)
                changed.append(item.employee_id)
            continue
        if member is None:
            member = m.FridayMember(employee_id=item.employee_id, ordinal=index)
            db.add(member)
        # A recorded Friday shows the branch of its time, so only an edit replaces
        # the standing one. No branch can be chosen without a group.
        branch = groups_branch
        if item.group and (item.branch or None) != shown.group_branch:
            branch = item.branch or None
        if (member.group_code, member.branch) != (standing, branch):
            changed.append(item.employee_id)
        member.group_code = standing
        member.branch = branch
        if not before.recording:
            member.ordinal = index
    _audit(db, actor, day, "groups", changed=changed, moved=moved)
    db.flush()
    result = week(db, day, revise=True)
    db.commit()
    return result


def preview(db: Session, day: date, body: FridayWrite) -> FridayWeek:
    current = _checked(db, day, body.token, [row.employee_id for row in body.rows])
    staff = {row.employee_id: row for row in current.rows}
    current.rows = [staff[edit.employee_id] for edit in body.rows]
    for row, edit in zip(current.rows, body.rows, strict=True):
        _apply(row, edit, current.group)
    return current


def _check_rest(db: Session, result: FridayWeek) -> None:
    covers = {row.employee_id for row in result.rows if row.cover}
    if not covers:
        return
    # Rest can only be promised on Fridays that have not started. A closure already gives it.
    first, last = result.day + _WEEK, result.day + 2 * _WEEK
    holidays = confirmed_office_holidays(db, first, last)
    later = [
        roster.id
        for day, roster in _latest(db, first, last).items()
        if _open(day) and day not in holidays
    ]
    if (
        later
        and db.scalar(
            select(m.FridayEntry.employee_id)
            .where(
                m.FridayEntry.roster_id.in_(later),
                m.FridayEntry.status == "work",
                m.FridayEntry.employee_id.in_(covers),
            )
            .limit(1)
        )
        is not None
    ):
        raise ConflictError(
            "FRIDAY_REST_CONFLICT", "Revise the later roster before assigning cover here."
        )


def _in_register(db: Session, day: date) -> bool:
    configuration = settings_service.get_workforce_configuration(db)
    return configuration is not None and friday_window(day)[0].replace(tzinfo=UTC) >= (
        configuration.evaluation_start_at
    )


def _judge(db: Session, day: date, restored: list[int]) -> None:
    """Judge a recorded Friday now; the scheduler only looks at shifts as they start."""
    configuration = settings_service.get_workforce_configuration(db)
    if configuration is None:
        return
    now = utcnow().replace(tzinfo=UTC)
    created = materialize_started_fridays(
        db,
        now=now,
        evaluation_start_at=configuration.evaluation_start_at,
        retain_since=now - timedelta(days=configuration.attendance_retention_days),
        day=day,
    )
    for case_id in [*restored, *(case.id for case in created)]:
        attendance_evaluation_service.evaluate_case(
            db,
            case_id,
            evaluated_at=now,
            evaluation_start_at=configuration.evaluation_start_at,
        )


def save_week(db: Session, actor: m.User, day: date, body: FridayWrite) -> FridayWeek:
    if begin_immediate_if_idle(db):
        db.expire_all()
    result = preview(db, day, body)
    if body.finalize:
        if not any(row.status == "work" for row in result.rows):
            raise ValidationFailedError("FRIDAY_NO_WORK", "Select at least one employee for duty.")
        _check_rest(db, result)
        restored = sync_friday(db, day, result.rows, actor.id, recording=result.recording)
        if result.recording:
            _judge(db, day, restored)
    saved = db.scalar(
        select(m.FridayRoster).where(m.FridayRoster.day == day, m.FridayRoster.finalized.is_(False))
    )
    if saved is None:
        saved = m.FridayRoster(day=day, revision=result.revision)
        db.add(saved)
    else:
        db.execute(delete(m.FridayEntry).where(m.FridayEntry.roster_id == saved.id))
    saved.finalized = body.finalize
    saved.saved_by = actor.email
    saved.saved_at = utcnow()
    db.flush()
    for index, person in enumerate(result.rows):
        db.add(
            m.FridayEntry(
                roster_id=saved.id,
                employee_id=person.employee_id,
                ordinal=index,
                status=person.status,
                cover=person.cover,
                snapshot=person.model_dump(mode="json", exclude=_LIVE),
            )
        )
    _audit(
        db,
        actor,
        day,
        "issued" if body.finalize else "draft",
        revision=saved.revision,
        working=[row.employee_id for row in result.rows if row.status == "work"],
        reasons={row.employee_id: row.edit.reason for row in result.rows if row.edit.reason},
        recording=result.recording,
    )
    db.flush()
    response = week(db, day)
    db.commit()
    return response


def history(db: Session, *, issued_only: bool = False) -> list[FridaySummary]:
    roster, entry = m.FridayRoster, m.FridayEntry
    query = (
        select(
            m.FridayRoster,
            func.count().filter(entry.status == "work"),
            func.count().filter(entry.status == "annual"),
        )
        .outerjoin(entry, entry.roster_id == roster.id)
        .group_by(roster.id)
        .order_by(roster.day.desc(), roster.revision.desc())
    )
    if issued_only:
        query = query.where(roster.finalized.is_(True))
    return [
        FridaySummary(
            day=r.day,
            group=_group(r.day),
            state="final" if r.finalized else "draft",
            revision=r.revision,
            working=count,
            annual=annual,
            saved_by=r.saved_by,
            saved_at=r.saved_at,
        )
        for r, count, annual in db.execute(query)
        # An expired revision draft cannot replace the issued copy or be reopened.
        if r.finalized or r.revision == 1 or not _expired(r)
    ]


def overview(
    db: Session, start: date | None, end: date | None, *, issued_only: bool = False
) -> FridayOverview:
    today = organization_today()
    start = start or today - 4 * _WEEK
    end = end or today + 8 * _WEEK
    if not 2000 <= start.year <= end.year <= 2100 or not 0 <= (end - start).days <= 100:
        raise ValidationFailedError("FRIDAY_INVALID", "Select a calendar window of up to 100 days.")
    rotation = _Rotation(db, start, end, issued_only=issued_only)
    result = FridayOverview(today=today, upcoming=upcoming(today), weeks=[], assignments=[])
    day = upcoming(start)
    while day <= end:
        final = rotation.finals.get(day)
        if issued_only and final is None:
            day += _WEEK
            continue
        saved = final or rotation.drafts.get(day)
        if saved and (final or not _open(day)):
            entries = rotation.saved[saved.id].values()
            rows = [
                FridaySchedule(
                    employee_id=e.employee_id,
                    day=day,
                    status="off" if day in rotation.holidays else e.status,
                    cover=e.cover and day not in rotation.holidays,
                    post=e.snapshot["post"],
                    finalized=saved.finalized,
                )
                for e in entries
            ]
        elif day >= today or day in rotation.drafts:
            rows = [
                FridaySchedule(
                    employee_id=r.employee_id,
                    day=day,
                    status=r.status,
                    cover=r.cover,
                    post=r.post,
                    finalized=False,
                )
                for r in rotation.propose(day, calendar=True).rows
            ]
        elif day >= FIRST_RECORDED:
            rows = []  # Listed so it can be recorded, but nobody was ever assigned.
        else:
            day += _WEEK
            continue
        result.weeks.append(
            FridaySummary(
                day=day,
                group=_group(day),
                state="final" if final else "draft" if saved else "proposal",
                revision=saved.revision if saved else 1,
                working=sum(r.status == "work" for r in rows),
                annual=sum(r.status == "annual" for r in rows),
                holiday=day in rotation.holidays,
                recording=_recording(day) and day not in rotation.holidays,
                saved_by=saved.saved_by if saved else None,
                saved_at=saved.saved_at if saved else None,
            )
        )
        result.assignments.extend(rows)
        day += _WEEK
    return result
