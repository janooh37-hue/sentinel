"""Armory people: the holder picker and firearm course and licence records.

Licence evidence is advisory: the signed paper authorizes a Handing, so a
missing course or licence is shown and recorded, never enforced here.
"""

from __future__ import annotations

import datetime as dt
from collections.abc import Collection, Sequence

from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session, load_only

from app.db.models import (
    ArmoryAssignment,
    ArmoryAssignmentLine,
    ArmoryGuardQualification,
    ArmoryItem,
    ArmoryPosting,
    Employee,
    EmployeeFormerId,
    User,
)
from app.schemas import armory as s
from app.schemas.employee import WORKING_STATUSES
from app.services import armory_service as core

_PERSON_COLUMNS = load_only(
    Employee.id,
    Employee.name_en,
    Employee.name_ar,
    Employee.status,
    Employee.position,
    Employee.position_ar,
    Employee.department,
)
_LICENCE_ORDER = {"expiring": 0, "expired": 1, "missing": 2, "valid": 3}


def matches(query: str, *values: str | None) -> bool:
    # SQLite's lower()/NOCASE only case-fold ASCII. Normalize stored labels too.
    return any(
        value and query in core.normalize_search(value, max_length=3 * len(value))
        for value in values
    )


def matching_employee_ids(db: Session, query: str) -> set[str]:
    matching = {
        employee_id
        for employee_id, name_en, name_ar in db.execute(
            select(Employee.id, Employee.name_en, Employee.name_ar)
        )
        if matches(query, employee_id, name_en, name_ar)
    }
    matching.update(
        employee_id
        for employee_id, former_id in db.execute(
            select(EmployeeFormerId.employee_id, EmployeeFormerId.former_id)
        )
        if matches(query, former_id)
    )
    return matching


def list_people(
    db: Session, user: User, *, purpose: s.ArmoryPeoplePurpose, q: str | None, limit: int
) -> list[s.ArmoryPersonCandidateRead]:
    stmt = select(Employee).options(_PERSON_COLUMNS)
    if purpose == "holder":
        stmt = stmt.where(Employee.status.in_(WORKING_STATUSES))
        if user.employee_id is not None:
            stmt = stmt.where(Employee.id != user.employee_id)
    if query := core.normalize_search(q):
        stmt = stmt.where(Employee.id.in_(matching_employee_ids(db, query)))
    people = sorted(db.scalars(stmt), key=lambda row: (core.name_key(row.name_en), row.id))[:limit]
    qualifications = {
        row.employee_id: row
        for row in db.scalars(
            select(ArmoryGuardQualification).where(
                ArmoryGuardQualification.employee_id.in_([person.id for person in people])
            )
        )
    }
    today = core.local_today(core.current_time())
    result = []
    for person in people:
        row = qualifications.get(person.id)
        result.append(
            s.ArmoryPersonCandidateRead(
                person=core.person_read(person),
                course_round=None if row is None else row.course_round,
                licence_status=core.licence_status(row, today),
                licence_expires_on=None if row is None else row.licence_expires_on,
            )
        )
    return result


def _qualification_read(
    row: ArmoryGuardQualification | None, today: dt.date
) -> s.ArmoryQualificationRead:
    expires = None if row is None else row.licence_expires_on
    return s.ArmoryQualificationRead(
        version=0 if row is None else row.version,
        course_round=None if row is None else row.course_round,
        licence_number=None if row is None else row.licence_number,
        licence_expires_on=expires,
        licence_status=core.licence_status(row, today),
        licence_days_left=None if expires is None else (expires - today).days,
        updated_at=None if row is None else row.updated_at,
    )


def _firearms_out(db: Session, employee_ids: Collection[str] | None = None) -> dict[str, int]:
    """Firearms each person still holds; ``None`` covers everyone."""
    stmt = (
        select(ArmoryAssignment.holder_employee_id, func.sum(ArmoryAssignmentLine.remaining_qty))
        .join(
            ArmoryAssignmentLine, ArmoryAssignmentLine.assignment_id == ArmoryAssignment.posting_id
        )
        .join(ArmoryPosting, ArmoryPosting.id == ArmoryAssignment.posting_id)
        .join(ArmoryItem, ArmoryItem.id == ArmoryAssignmentLine.item_id)
        .where(
            ArmoryAssignment.holder_employee_id.is_not(None),
            ArmoryAssignmentLine.remaining_qty > 0,
            ArmoryItem.kind == "firearm",
            ArmoryPosting.voided_at.is_(None),
        )
        .group_by(ArmoryAssignment.holder_employee_id)
    )
    if employee_ids is not None:
        stmt = stmt.where(ArmoryAssignment.holder_employee_id.in_(employee_ids))
    return {employee_id: qty for employee_id, qty in db.execute(stmt) if employee_id is not None}


def _guard_reads(
    rows: Sequence[tuple[Employee, ArmoryGuardQualification | None]],
    firearms: dict[str, int],
    today: dt.date,
) -> list[s.ArmoryGuardRead]:
    return [
        s.ArmoryGuardRead(
            person=core.person_read(person),
            qualification=_qualification_read(qualification, today),
            firearms_out=firearms.get(person.id, 0),
        )
        for person, qualification in rows
    ]


def list_guards(
    db: Session,
    *,
    q: str | None,
    licence_status: str | None,
    include_former: bool,
    page: int,
    page_size: int,
) -> s.ArmoryGuardPage:
    """Everyone with a licence record, plus anyone holding a firearm without one."""
    page, page_size, offset = core.page_bounds(page, page_size)
    today = core.local_today(core.current_time())
    firearms = _firearms_out(db)
    stmt = (
        select(Employee, ArmoryGuardQualification)
        .options(_PERSON_COLUMNS)
        .outerjoin(ArmoryGuardQualification, ArmoryGuardQualification.employee_id == Employee.id)
        .where(
            or_(
                ArmoryGuardQualification.employee_id.is_not(None),
                Employee.id.in_(list(firearms)),
            )
        )
    )
    if not include_former:
        stmt = stmt.where(Employee.status.in_(WORKING_STATUSES))
    if query := core.normalize_search(q):
        stmt = stmt.where(Employee.id.in_(matching_employee_ids(db, query)))
    counts = dict.fromkeys(_LICENCE_ORDER, 0)
    found: list[tuple[Employee, ArmoryGuardQualification | None, core.LicenceStatus]] = []
    for person, qualification in db.execute(stmt):
        status = core.licence_status(qualification, today)
        if core.is_working(person):
            counts[status] += 1
        if licence_status is None or licence_status == status:
            found.append((person, qualification, status))
    found.sort(key=lambda row: (not core.is_working(row[0]), _LICENCE_ORDER[row[2]], row[0].id))
    visible = [
        (person, qualification) for person, qualification, _ in found[offset : offset + page_size]
    ]
    return s.ArmoryGuardPage(
        items=_guard_reads(visible, firearms, today),
        page=page,
        page_size=page_size,
        total=len(found),
        filter_counts=s.ArmoryLicenceCounts(**counts),
    )


def get_guard(db: Session, employee_id: str) -> s.ArmoryGuardRead:
    person = core.get_or_404(db, Employee, employee_id, "employee")
    qualification = db.get(ArmoryGuardQualification, employee_id)
    today = core.local_today(core.current_time())
    return _guard_reads([(person, qualification)], _firearms_out(db, [employee_id]), today)[0]


def save_qualification(
    db: Session,
    user: User,
    employee_id: str,
    payload: s.ArmoryQualificationUpsert,
    if_match: str | None,
) -> s.ArmoryGuardRead:
    with core.write(db):
        now = core.current_time()
        actor = core.actor_for(db, user)
        person = core.get_or_404(db, Employee, employee_id, "employee")
        if not core.is_working(person):
            raise core.invalid("employee_id", "A former employee's licence record is read-only.")
        qualification = db.get(ArmoryGuardQualification, employee_id)
        version = 0 if qualification is None else qualification.version
        core.require_version(if_match, version)
        number = payload.licence_number
        expiry = payload.licence_expires_on
        if number is not None:
            number = core.clean_text(number, "licence_number", max_length=80)
            if expiry is None:
                raise core.invalid("licence_expires_on", "Record licence evidence as a pair.")
        elif expiry is not None:
            raise core.invalid("licence_number", "Record licence evidence as a pair.")
        if qualification is None:
            qualification = ArmoryGuardQualification(employee_id=employee_id)
            db.add(qualification)
        qualification.course_round = payload.course_round
        qualification.licence_number = number
        qualification.licence_expires_on = expiry
        qualification.version = version + 1
        qualification.updated_at = core.naive_utc(now)
        qualification.updated_by_id = user.id
        core.audit(
            db,
            action="qualification_saved",
            posting=None,
            actor=actor,
            entity_type="armory_guard_qualification",
            entity_id=employee_id,
            version=version + 1,
            course_round=payload.course_round,
            licence_status=core.licence_status(qualification, core.local_today(now)),
        )
    return get_guard(db, employee_id)
