"""Two standing office lists. Only a finalized Friday changes the duty calendar."""

from __future__ import annotations

import json
from collections import defaultdict
from datetime import date, timedelta
from typing import cast

from sqlalchemy import delete, func, select
from sqlalchemy.orm import Session

from app.api.errors import ConflictError, NotFoundError, ValidationFailedError
from app.core.clock import organization_today, utcnow
from app.db import models as m
from app.db.repos._locking import begin_immediate_if_idle
from app.db.workforce_models import WorkShiftOverride
from app.schemas.employee import WORKING_STATUSES
from app.schemas.friday_duty import (
    FridayEdit,
    FridayGroupsWrite,
    FridayOverview,
    FridayPerson,
    FridaySchedule,
    FridaySummary,
    FridayWeek,
    FridayWrite,
    Group,
    Status,
)
from app.services.friday_attendance import friday_window, regular_assignments, sync_friday
from app.services.office_holidays import confirmed_office_holidays
from app.services.workforce_etag import etag_for, require_if_match
from app.services.workforce_leave import excusing_span
from app.services.workforce_schedule_service import FRIDAY_ROSTER_CORRELATION_PREFIX
from app.services.workforce_seed_service import DUTY_UNIT_TO_CREW, OFFICE_CREW_CODE

_OFFICE = next(unit for unit, code in DUTY_UNIT_TO_CREW.items() if code == OFFICE_CREW_CODE)
_ANCHOR = date(2026, 12, 11)
_WEEK = timedelta(weeks=1)


def upcoming(today: date | None = None) -> date:
    today = today or organization_today()
    return today + timedelta(days=(4 - today.weekday()) % 7)


def _group(day: date) -> Group:
    if day.weekday() != 4 or not 2000 <= day.year <= 2100:
        raise ValidationFailedError("FRIDAY_INVALID", "Select a Friday between 2000 and 2100.")
    return "A" if (day - _ANCHOR).days % 14 == 0 else "B"


def _open(day: date) -> bool:
    return utcnow() < friday_window(day)[0]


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


def _frozen(db: Session, roster: m.FridayRoster, *, editable: bool = False) -> FridayWeek:
    return FridayWeek(
        day=roster.day,
        group=_group(roster.day),
        state="final" if roster.finalized else "draft",
        revision=roster.revision,
        saved_by=roster.saved_by,
        saved_at=roster.saved_at,
        editable=editable,
        token=etag_for((roster.day, roster.revision, roster.finalized)),
        rows=[FridayPerson.model_validate(e.snapshot) for e in _entries(db, roster)],
        removed_ids=[],
    )


def issued(db: Session, day: date, revision: int | None = None) -> FridayWeek:
    _group(day)
    query = select(m.FridayRoster).where(
        m.FridayRoster.day == day, m.FridayRoster.finalized.is_(True)
    )
    if revision is not None:
        query = query.where(m.FridayRoster.revision == revision)
    roster = db.scalar(query.order_by(m.FridayRoster.revision.desc()).limit(1))
    if roster is None:
        raise NotFoundError("FRIDAY_NOT_ISSUED", "No issued roster for this Friday and revision.")
    return _frozen(db, roster)


class _Rotation:
    """Load one calendar window in batches, not one leave/history lookup per person."""

    def __init__(self, db: Session, start: date, end: date, *, issued_only: bool = False):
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
            }
            if not issued_only
            else {}
        )
        self.holidays = confirmed_office_holidays(db, start, end)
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
                if not issued_only and issued_day is not None and entry.status == "work":
                    self.work[entry.employee_id].add(issued_day)
                    if entry.cover:
                        self.rest[entry.employee_id].update(
                            (issued_day + _WEEK, issued_day + 2 * _WEEK)
                        )
        if issued_only:
            return
        self.staff = db.execute(
            select(m.Employee, m.FridayMember)
            .outerjoin(m.FridayMember, m.FridayMember.employee_id == m.Employee.id)
            .where(
                m.Employee.status.in_(WORKING_STATUSES),
                func.trim(m.Employee.duty_unit) == _OFFICE,
                m.Employee.doj.is_(None) | (m.Employee.doj <= end),
                m.Employee.end_date.is_(None) | (m.Employee.end_date >= start),
            )
            .order_by(m.FridayMember.ordinal.asc().nulls_last(), m.Employee.id)
        ).all()
        self.conflicts = _conflicts(db, start, end, [employee.id for employee, _ in self.staff])
        self.leave: dict[tuple[date, str], str] = {}
        for leave in db.scalars(
            select(m.Leave)
            .join(m.Employee)
            .where(
                func.trim(m.Employee.duty_unit) == _OFFICE,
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

    def propose(self, day: date, *, calendar: bool = False) -> FridayWeek:
        group = _group(day)
        final = self.finals.get(day)
        draft = self.drafts.get(day)
        source = draft or final
        previous = self.finals.get(day - 2 * _WEEK)
        saved = self.saved[source.id] if source else {}
        prior = self.saved[previous.id] if previous else {}
        holiday = day in self.holidays
        rows: dict[str, FridayPerson] = {}
        for emp, member in self.staff:
            if (emp.doj and emp.doj > day) or (emp.end_date and emp.end_date < day):
                continue
            eid = emp.id
            old = saved.get(eid)
            reference = old or prior.get(eid)
            edit = FridayEdit(employee_id=eid)
            if old:
                edit = FridayEdit.model_validate({**old.snapshot["edit"], "employee_id": eid})
            assigned = cast(Group, member.group_code) if member else None
            due = assigned == group
            branch = member.branch if member else None
            leave = self.leave.get((day, eid))
            resting = day in self.rest[eid]
            conflict = (day, eid) in self.conflicts
            if holiday:
                status: Status = "off"
            elif resting:
                status = "rest"
            elif leave:
                status = "annual" if due and leave == "annual" else "leave"
            elif not assigned:
                status = "unassigned"
            else:
                status = "work" if due and not conflict else "off"
            if (
                status not in ("work", "off")
                or holiday
                or conflict
                or (old and old.snapshot["group"] != assigned)
            ):
                edit.working = None
            person = FridayPerson(
                employee_id=eid,
                name_ar=emp.name_ar or emp.name_en,
                name_en=emp.name_en,
                position_ar=emp.position_ar or emp.position or "",
                position_en=emp.position or "",
                department=emp.department or "",
                duty_post=emp.duty_post or "",
                group=assigned,
                group_branch=branch,
                branch=branch or emp.department or _OFFICE,
                post=emp.duty_post or "",
                status=status,
                cover=False,
                changes=[],
                edit=edit,
                recent_count=sum(day - 8 * _WEEK <= d < day for d in self.work[eid]),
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
            editable=not holiday and _open(day),
            saved_by=draft.saved_by if draft else None,
            saved_at=draft.saved_at if draft else None,
            rows=ordered,
            removed_ids=removed,
            holiday=holiday,
        )
        if not calendar:
            result.token = etag_for(result.model_dump())
        return result


def _apply(row: FridayPerson, edit: FridayEdit, group: Group) -> None:
    """A weekly position or cover must never change the underlying group or home post."""
    if row.status in ("work", "off") and "assignment" not in row.changes:
        due = row.group == group
        working = due if edit.working is None else edit.working
        row.status = "work" if working else "off"
        row.cover = working and not due
        if working == due:
            edit.working = None
    elif edit.working:
        raise ValidationFailedError("FRIDAY_INVALID", "Unavailable employees cannot be assigned.")
    else:
        edit.working = None
    row.post = edit.post or row.duty_post
    row.branch = edit.branch or row.group_branch or row.department or _OFFICE
    row.edit = edit
    if "override" in row.changes:
        row.changes.remove("override")
    if edit.working is not None or edit.post or edit.branch:
        row.changes.append("override")


def week(
    db: Session, day: date, *, revision: int | None = None, revise: bool = False
) -> FridayWeek:
    _group(day)
    if revision is not None:
        return issued(db, day, revision)
    rotation = _Rotation(db, day, day)
    editable = _open(day) and day not in rotation.holidays
    if day in rotation.finals and (not editable or (not revise and day not in rotation.drafts)):
        return _frozen(db, rotation.finals[day], editable=editable)
    if day in rotation.drafts and not _open(day):
        return _frozen(db, rotation.drafts[day])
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
    changed = []
    for index, item in enumerate(body.members):
        member = existing.get(item.employee_id)
        if item.group is None:
            if member:
                db.delete(member)
                changed.append(item.employee_id)
            continue
        if member is None:
            member = m.FridayMember(employee_id=item.employee_id)
            db.add(member)
        if (member.group_code, member.branch) != (item.group, item.branch):
            changed.append(item.employee_id)
        member.group_code = item.group
        member.branch = item.branch or None
        member.ordinal = index
    _audit(db, actor, day, "groups", changed=changed)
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
    later = _latest(db, result.day + _WEEK, result.day + 2 * _WEEK)
    if (
        later
        and db.scalar(
            select(m.FridayEntry.employee_id)
            .where(
                m.FridayEntry.roster_id.in_([r.id for r in later.values()]),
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


def save_week(db: Session, actor: m.User, day: date, body: FridayWrite) -> FridayWeek:
    if begin_immediate_if_idle(db):
        db.expire_all()
    result = preview(db, day, body)
    if body.finalize:
        if not any(row.status == "work" for row in result.rows):
            raise ValidationFailedError("FRIDAY_NO_WORK", "Select at least one employee for duty.")
        _check_rest(db, result)
        sync_friday(db, day, result.rows, actor.id)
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
                snapshot=person.model_dump(mode="json"),
            )
        )
    _audit(
        db,
        actor,
        day,
        "issued" if body.finalize else "draft",
        revision=saved.revision,
        working=[row.employee_id for row in result.rows if row.status == "work"],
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
        if r.finalized or r.revision == 1 or _open(r.day)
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
                    status=e.status,
                    cover=e.cover,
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
                saved_by=saved.saved_by if saved else None,
                saved_at=saved.saved_at if saved else None,
            )
        )
        result.assignments.extend(rows)
        day += _WEEK
    return result
