"""Training courses (دورة).

The enrolment is the record: it owns the missed days, the certificate, the pass
mark and an early return. Attendance and the time sheet read the leave rows
``leave_service.set_training_cover`` derives from it, one per attended stretch.
A certificate, late or missing, never affects attendance.

National Service is recorded and listed here but stays a leave record, with its
own certificate, return form and statistics.
"""

from __future__ import annotations

import json
import secrets
from collections.abc import Iterable, Mapping, Sequence
from contextlib import suppress
from dataclasses import dataclass
from datetime import date, timedelta
from pathlib import Path

from sqlalchemy import select
from sqlalchemy.orm import Session, joinedload, selectinload

from app.api.errors import ConflictError, NotFoundError, ValidationFailedError
from app.config import get_settings
from app.core import leave_lifecycle
from app.core.clock import organization_today, utcnow
from app.core.uploads import MEDIA_TYPES_BY_EXTENSION, has_signature, safe_filename
from app.db.models import (
    AuditLog,
    Employee,
    Leave,
    TrainingCourse,
    TrainingEnrolment,
    TrainingMissedDay,
    User,
)
from app.db.repos._locking import begin_immediate_if_idle
from app.schemas.employee import WORKING_STATUSES
from app.schemas.leave import LeaveCreate
from app.schemas.training import (
    EmployeeTrainingItem,
    TrainingCourseCreate,
    TrainingCourseRead,
    TrainingCourseUpdate,
    TrainingCreated,
    TrainingEnrolmentRead,
    TrainingEnrolmentUpdate,
    TrainingListItem,
    TrainingPerson,
)
from app.services import absence_service, leave_service, training_absence

NATIONAL_SERVICE = "National Service"
MAX_CERTIFICATE_BYTES = 25 * 1024 * 1024
#: Guards against a mistyped year creating years of attendance cover.
MAX_COURSE_DAYS = 731

_DAY = timedelta(days=1)


def _audit(
    db: Session, user: User, action: str, course_id: int, payload: dict[str, object]
) -> None:
    db.add(
        AuditLog(
            actor=user.email,
            action=action,
            entity_type="training_course",
            entity_id=str(course_id),
            payload=json.dumps(payload, ensure_ascii=False, default=str),
        )
    )


def _begin_write(db: Session) -> None:
    """Take the write lock before the first read.

    Overlap, cover and missed days are all decided from what is read, so two
    people saving at once must take turns or one person ends up on two courses.
    """
    if begin_immediate_if_idle(db):
        db.expire_all()


def _check_order(start: date, end: date) -> None:
    if end < start:
        raise ValidationFailedError("TRAINING_DATES_INVALID", "The course ends before it starts.")


def _check_dates(start: date, end: date) -> None:
    _check_order(start, end)
    if (end - start).days >= MAX_COURSE_DAYS:
        raise ValidationFailedError(
            "TRAINING_TOO_LONG", "A course cannot be longer than two years.", days=MAX_COURSE_DAYS
        )


def _course(db: Session, course_id: int) -> TrainingCourse:
    course = db.get(TrainingCourse, course_id)
    if course is None or course.deleted_at is not None:
        raise NotFoundError("TRAINING_NOT_FOUND", "This course does not exist.", id=course_id)
    return course


def _enrolment(db: Session, enrolment_id: int) -> TrainingEnrolment:
    row = db.get(TrainingEnrolment, enrolment_id)
    if row is None or row.removed_at is not None or row.course.deleted_at is not None:
        raise NotFoundError(
            "TRAINING_ENROLMENT_NOT_FOUND", "This person is not on the course.", id=enrolment_id
        )
    return row


def _live(course: TrainingCourse) -> list[TrainingEnrolment]:
    return [row for row in course.enrolments if row.removed_at is None]


def _last_day(row: TrainingEnrolment) -> date:
    return row.returned_on - _DAY if row.returned_on else row.course.end_date


def _missed_days(row: TrainingEnrolment) -> list[TrainingMissedDay]:
    """The missed days inside the course; see ``_keep_missed_in_range`` for others."""
    return [item for item in row.missed_days if row.course.start_date <= item.day <= _last_day(row)]


def attended_stretches(row: TrainingEnrolment) -> list[tuple[date, date]]:
    """Unbroken attended ranges, both ends included."""
    start, last = row.course.start_date, _last_day(row)
    stretches: list[tuple[date, date]] = []
    for missed in sorted(item.day for item in _missed_days(row)):
        if missed > start:
            stretches.append((start, missed - _DAY))
        start = missed + _DAY
    if start <= last:
        stretches.append((start, last))
    return stretches


def _sync_cover(db: Session, row: TrainingEnrolment) -> None:
    db.flush()
    gone = row.removed_at is not None or row.course.deleted_at is not None
    if not gone and (row.course.start_date > organization_today() or not attended_stretches(row)):
        # Nobody passes a course they were never at, or one that has not begun.
        row.passed_at = row.passed_by_id = None
    leave_service.set_training_cover(
        db,
        enrolment_id=row.id,
        employee_id=row.employee_id,
        leave_type=leave_lifecycle.TRAINING_LEAVE_TYPES[row.course.kind],
        stretches=[] if gone else attended_stretches(row),
    )


def _set_missed(db: Session, row: TrainingEnrolment, days: Iterable[date]) -> None:
    wanted = set(days)
    for item in _missed_days(row):
        if item.day in wanted:
            wanted.discard(item.day)
        else:
            training_absence.withdraw(db, item, row.employee_id)
            row.missed_days.remove(item)
    row.missed_days.extend(TrainingMissedDay(day=day) for day in sorted(wanted))


def _attended_days(row: TrainingEnrolment) -> set[date]:
    return {
        start + _DAY * offset
        for start, end in attended_stretches(row)
        for offset in range((end - start).days + 1)
    }


def _explain_absences(db: Session, row: TrainingEnrolment, before: set[date]) -> list[date]:
    """Drop absences on days the course newly covers, as a leave would.

    Returns the dates for the audit: they may have been recorded by a person.
    """
    covered = _attended_days(row) - before
    return [
        day
        for absence in absence_service.list_for_employee(db, row.employee_id)
        if absence.date in covered
        for day in absence_service.delete_absences_covered_by(
            db, row.employee_id, absence.date, absence.date, commit=False
        )
    ]


def _reject_overlap(
    db: Session, ranges: Mapping[str, tuple[date, date]], *, course_id: int
) -> None:
    """Two courses cannot hold one person on the same day.

    Each person is compared over the days they are really on the course, so
    someone who returned early is free for another one.
    """
    if not ranges:
        return
    query = (
        select(TrainingEnrolment)
        .join(TrainingCourse)
        .options(joinedload(TrainingEnrolment.course))
        .where(
            TrainingEnrolment.employee_id.in_(ranges),
            TrainingEnrolment.removed_at.is_(None),
            TrainingCourse.deleted_at.is_(None),
            TrainingCourse.id != course_id,
        )
    )
    clash = sorted(
        {
            row.employee_id
            for row in db.scalars(query)
            if row.course.start_date <= ranges[row.employee_id][1]
            and _last_day(row) >= ranges[row.employee_id][0]
        }
    )
    if clash:
        raise ConflictError(
            "TRAINING_OVERLAP",
            f"Already on another course on these dates: {', '.join(clash)}.",
            employees=", ".join(clash),
        )


def _enrol(
    db: Session, course: TrainingCourse, employee_ids: Sequence[str]
) -> dict[str, list[date]]:
    """Returns the absences the course replaced, by employee."""
    ids = list(dict.fromkeys(employee_ids))
    found = set(db.scalars(select(Employee.id).where(Employee.id.in_(ids))))
    if unknown := [employee_id for employee_id in ids if employee_id not in found]:
        raise NotFoundError(
            "EMPLOYEE_NOT_FOUND", f"Employee {unknown[0]!r} does not exist", id=unknown[0]
        )
    on_course = {row.employee_id for row in _live(course)}
    new = [employee_id for employee_id in ids if employee_id not in on_course]
    _reject_overlap(
        db, dict.fromkeys(new, (course.start_date, course.end_date)), course_id=course.id
    )
    replaced: dict[str, list[date]] = {}
    for employee_id in new:
        row = TrainingEnrolment(employee_id=employee_id, missed_days=[])
        course.enrolments.append(row)
        if days := _explain_absences(db, row, set()):
            replaced[employee_id] = days
        _sync_cover(db, row)
    return replaced


def create(db: Session, user: User, payload: TrainingCourseCreate) -> TrainingCreated:
    _begin_write(db)
    _check_order(payload.start_date, payload.end_date)
    if payload.kind == "national_service":
        return TrainingCreated(
            leave_ids=leave_service.create_national_service(
                db,
                [
                    LeaveCreate(
                        employee_id=employee_id,
                        leave_type=NATIONAL_SERVICE,
                        start_date=payload.start_date,
                        end_date=payload.end_date,
                        notes=(payload.notes or "").strip() or None,
                    )
                    for employee_id in dict.fromkeys(payload.employee_ids)
                ],
                actor=user.email,
                actor_user_id=user.id,
            )
        )
    _check_dates(payload.start_date, payload.end_date)
    assert payload.name is not None
    course = TrainingCourse(
        kind=payload.kind,
        name=payload.name,
        start_date=payload.start_date,
        end_date=payload.end_date,
        certificate_expected=payload.certificate_expected,
        created_by_id=user.id,
        enrolments=[],
    )
    db.add(course)
    db.flush()
    replaced = _enrol(db, course, payload.employee_ids)
    _audit(
        db,
        user,
        "training.created",
        course.id,
        {"employees": payload.employee_ids, "absences_replaced": replaced},
    )
    db.commit()
    return TrainingCreated(course_id=course.id)


def update(
    db: Session, user: User, course_id: int, payload: TrainingCourseUpdate
) -> TrainingCourseRead:
    _begin_write(db)
    course = _course(db, course_id)
    _check_dates(payload.start_date, payload.end_date)
    rows = _live(course)
    if left := sorted(
        row.employee_id
        for row in rows
        if row.returned_on and row.returned_on <= payload.start_date != course.start_date
    ):
        # They had already gone back to work; a later start must not excuse them again.
        raise ConflictError(
            "TRAINING_RETURN_BEFORE_START",
            f"Already back at work before the new start: {', '.join(left)}.",
            employees=", ".join(left),
        )
    course.name = payload.name
    course.certificate_expected = payload.certificate_expected
    replaced: dict[str, list[date]] = {}
    if (course.kind, course.start_date, course.end_date) != (
        payload.kind,
        payload.start_date,
        payload.end_date,
    ):
        before = {row.id: _attended_days(row) for row in rows}
        course.kind = payload.kind
        course.start_date, course.end_date = payload.start_date, payload.end_date
        for row in rows:
            if row.returned_on and row.returned_on > course.end_date:
                row.returned_on = None
        _reject_overlap(
            db,
            {row.employee_id: (course.start_date, _last_day(row)) for row in rows},
            course_id=course.id,
        )
        for row in rows:
            _keep_missed_in_range(row)
            if days := _explain_absences(db, row, before[row.id]):
                replaced[row.employee_id] = days
            _sync_cover(db, row)
    _audit(
        db,
        user,
        "training.updated",
        course.id,
        {**payload.model_dump(), "absences_replaced": replaced},
    )
    db.commit()
    return read(db, course.id)


def _keep_missed_in_range(row: TrainingEnrolment) -> None:
    """A day the course no longer includes is an ordinary day again.

    Its absence stays, because the person was away; the mark stays with it so a
    late punch can still withdraw it. Other marks outside the course go.
    """
    inside = _missed_days(row)
    row.missed_days = [item for item in row.missed_days if item in inside or item.absence_added]


def _leave_course(db: Session, row: TrainingEnrolment) -> None:
    """Take back what the course added; another course may still miss those days."""
    for item in row.missed_days:
        training_absence.withdraw(db, item, row.employee_id)
    _sync_cover(db, row)
    if row.missed_days:
        training_absence.settle_days(
            db, row.employee_id, row.missed_days[0].day, row.missed_days[-1].day
        )


def delete(db: Session, user: User, course_id: int) -> None:
    _begin_write(db)
    course = _course(db, course_id)
    course.deleted_at = utcnow()
    # As if it had never been: what the course added goes, what people recorded stays.
    for row in _live(course):
        _leave_course(db, row)
    _audit(db, user, "training.deleted", course.id, {})
    db.commit()


def add_employees(
    db: Session, user: User, course_id: int, employee_ids: Sequence[str]
) -> TrainingCourseRead:
    _begin_write(db)
    course = _course(db, course_id)
    replaced = _enrol(db, course, employee_ids)
    _audit(
        db,
        user,
        "training.employees_added",
        course.id,
        {"employees": list(employee_ids), "absences_replaced": replaced},
    )
    db.commit()
    return read(db, course.id)


def remove_employee(db: Session, user: User, enrolment_id: int) -> TrainingCourseRead:
    _begin_write(db)
    row = _enrolment(db, enrolment_id)
    if len(_live(row.course)) == 1:
        raise ConflictError(
            "TRAINING_LAST_EMPLOYEE", "Delete the course instead of removing its last employee."
        )
    row.removed_at = utcnow()
    _leave_course(db, row)
    _audit(db, user, "training.employee_removed", row.course_id, {"employee_id": row.employee_id})
    db.commit()
    return read(db, row.course_id)


def set_missed_days(
    db: Session, user: User, enrolment_id: int, days: Sequence[date]
) -> TrainingCourseRead:
    _begin_write(db)
    row = _enrolment(db, enrolment_id)
    last = min(_last_day(row), organization_today())
    if outside := sorted(day for day in days if not row.course.start_date <= day <= last):
        raise ValidationFailedError(
            "TRAINING_MISSED_DAY_INVALID",
            "Only course days up to today can be marked as missed.",
            day=outside[0].isoformat(),
        )
    _set_missed(db, row, days)
    _sync_cover(db, row)
    _audit(
        db,
        user,
        "training.attendance_changed",
        row.course_id,
        {"employee_id": row.employee_id, "missed": sorted(days)},
    )
    db.commit()
    return read(db, row.course_id)


def update_enrolment(
    db: Session, user: User, enrolment_id: int, payload: TrainingEnrolmentUpdate
) -> TrainingCourseRead:
    _begin_write(db)
    row = _enrolment(db, enrolment_id)
    sent = payload.model_fields_set
    replaced: list[date] = []
    if "passed" in sent and bool(payload.passed) != (row.passed_at is not None):
        if payload.passed and row.course.start_date > organization_today():
            raise ValidationFailedError(
                "TRAINING_NOT_STARTED", "The course has not started, so nobody has passed it."
            )
        if payload.passed and not attended_stretches(row):
            raise ValidationFailedError(
                "TRAINING_NOT_ATTENDED", "This person did not attend any day of the course."
            )
        row.passed_at = utcnow() if payload.passed else None
        row.passed_by_id = user.id if payload.passed else None
    if "certificate_expires_on" in sent:
        if payload.certificate_expires_on is not None and row.certificate_path is None:
            raise ValidationFailedError(
                "TRAINING_CERTIFICATE_MISSING", "Upload the certificate first."
            )
        row.certificate_expires_on = payload.certificate_expires_on
    if "returned_on" in sent and payload.returned_on != row.returned_on:
        returned = payload.returned_on
        if returned is not None and not row.course.start_date < returned <= row.course.end_date:
            raise ValidationFailedError(
                "TRAINING_RETURN_INVALID",
                "The return date must be after the first day and no later than the last day.",
            )
        before = _attended_days(row)
        row.returned_on = returned
        _reject_overlap(
            db,
            {row.employee_id: (row.course.start_date, _last_day(row))},
            course_id=row.course_id,
        )
        _keep_missed_in_range(row)
        replaced = _explain_absences(db, row, before)
        _sync_cover(db, row)
    _audit(
        db,
        user,
        "training.enrolment_updated",
        row.course_id,
        {
            "employee_id": row.employee_id,
            **payload.model_dump(exclude_unset=True),
            "absences_replaced": replaced,
        },
    )
    db.commit()
    return read(db, row.course_id)


# ─── Certificates ───────────────────────────────────────────────────────────────


def set_certificate(
    db: Session,
    user: User,
    enrolment_id: int,
    *,
    filename: str,
    data: bytes,
    expires_on: date | None,
) -> TrainingCourseRead:
    """File or replace the certificate. Attendance and the pass mark are untouched."""
    _begin_write(db)
    row = _enrolment(db, enrolment_id)
    name = safe_filename(filename, fallback="certificate")
    extension = Path(name).suffix.lower()
    if not data:
        raise ValidationFailedError("TRAINING_CERTIFICATE_EMPTY", "The file is empty.")
    if len(data) > MAX_CERTIFICATE_BYTES:
        raise ValidationFailedError(
            "TRAINING_CERTIFICATE_TOO_LARGE", "The certificate is larger than 25 MB."
        )
    if not has_signature(extension, data):
        raise ValidationFailedError(
            "TRAINING_CERTIFICATE_BAD_FORMAT", "The certificate must be a PDF or an image."
        )
    data_dir = get_settings().data_dir
    folder = data_dir / "training_certificates" / str(row.id)
    folder.mkdir(parents=True, exist_ok=True)
    target = folder / f"{secrets.token_hex(8)}{extension}"
    target.write_bytes(data)
    previous = row.certificate_path
    row.certificate_path = target.relative_to(data_dir).as_posix()
    row.certificate_name = name[-255:]
    row.certificate_expires_on = expires_on
    _audit(
        db,
        user,
        "training.certificate_added",
        row.course_id,
        {"employee_id": row.employee_id, "filename": name},
    )
    try:
        db.commit()
    except Exception:
        target.unlink(missing_ok=True)
        raise
    if previous is not None:
        # Windows refuses while somebody has the old file open; the new one is saved.
        with suppress(OSError):
            (data_dir / previous).unlink()
    return read(db, row.course_id)


def certificate_file(db: Session, enrolment_id: int) -> tuple[Path, str, str]:
    """Path, display name and media type of the filed certificate."""
    row = _enrolment(db, enrolment_id)
    root = (get_settings().data_dir / "training_certificates").resolve()
    path = (
        (get_settings().data_dir / row.certificate_path).resolve() if row.certificate_path else None
    )
    if path is None or not path.is_relative_to(root) or not path.is_file():
        raise NotFoundError("TRAINING_CERTIFICATE_NOT_FOUND", "No certificate is on file.")
    media = sorted(MEDIA_TYPES_BY_EXTENSION[path.suffix])[0]
    return path, row.certificate_name or path.name, media


# ─── Reads ──────────────────────────────────────────────────────────────────────


_PEOPLE = (
    selectinload(TrainingCourse.enrolments).options(
        joinedload(TrainingEnrolment.employee), selectinload(TrainingEnrolment.missed_days)
    ),
)


def _enrolment_read(row: TrainingEnrolment, today: date) -> TrainingEnrolmentRead:
    missed_all = not attended_stretches(row)
    return TrainingEnrolmentRead(
        id=row.id,
        employee_id=row.employee_id,
        name_en=row.employee.name_en,
        name_ar=row.employee.name_ar,
        missed_days=[item.day for item in _missed_days(row)],
        missed_all=missed_all,
        returned_on=row.returned_on,
        has_certificate=row.certificate_path is not None,
        certificate_name=row.certificate_name,
        certificate_version=Path(row.certificate_path).stem if row.certificate_path else None,
        certificate_expires_on=row.certificate_expires_on,
        waiting=(
            row.course.certificate_expected
            and row.certificate_path is None
            and row.course.end_date < today
            and not missed_all
        ),
        passed=row.passed_at is not None,
    )


def read(db: Session, course_id: int) -> TrainingCourseRead:
    course = _course(db, course_id)
    db.scalars(
        select(TrainingCourse)
        .where(TrainingCourse.id == course_id)
        .options(*_PEOPLE)
        .execution_options(populate_existing=True)
    ).one()
    today = organization_today()
    return TrainingCourseRead(
        id=course.id,
        kind=course.kind,
        name=course.name,
        start_date=course.start_date,
        end_date=course.end_date,
        certificate_expected=course.certificate_expected,
        enrolments=sorted(
            (_enrolment_read(row, today) for row in _live(course)),
            key=lambda item: item.name_en.casefold(),
        ),
    )


def _national_service_waiting(leave: Leave, today: date) -> bool:
    return (
        not leave.certificate_path
        and leave.end_date < today
        and leave_lifecycle.canonical_status(leave.status) == "Pending"
    )


def _national_service(db: Session, employee_id: str | None = None) -> list[Leave]:
    query = (
        select(Leave)
        .options(joinedload(Leave.employee))
        .where(Leave.deleted_at.is_(None), Leave.leave_type.like(f"{NATIONAL_SERVICE}%"))
    )
    if employee_id is not None:
        query = query.where(Leave.employee_id == employee_id)
    return [
        row
        for row in db.scalars(query)
        if leave_lifecycle.canonical_status(row.status) not in ("Cancelled", "Rejected")
    ]


def list_courses(db: Session, *, include_national_service: bool) -> list[TrainingListItem]:
    """Every course, newest first, with National Service records beside them."""
    today = organization_today()
    items: list[TrainingListItem] = []
    for course in db.scalars(
        select(TrainingCourse).options(*_PEOPLE).where(TrainingCourse.deleted_at.is_(None))
    ):
        people = [_enrolment_read(row, today) for row in _live(course)]
        items.append(
            TrainingListItem(
                course_id=course.id,
                kind=course.kind,
                name=course.name,
                start_date=course.start_date,
                end_date=course.end_date,
                employees=[
                    TrainingPerson(
                        employee_id=person.employee_id,
                        name_en=person.name_en,
                        name_ar=person.name_ar,
                    )
                    for person in people
                ],
                waiting_count=sum(person.waiting for person in people),
            )
        )
    if include_national_service:
        items.extend(
            TrainingListItem(
                leave_id=leave.id,
                kind="national_service",
                start_date=leave.start_date,
                end_date=leave.end_date,
                employees=[
                    TrainingPerson(
                        employee_id=leave.employee_id,
                        name_en=leave.employee.name_en,
                        name_ar=leave.employee.name_ar,
                    )
                ],
                waiting_count=int(_national_service_waiting(leave, today)),
            )
            for leave in _national_service(db)
        )
    items.sort(key=lambda item: (item.start_date, item.course_id or 0), reverse=True)
    return items


def list_for_employee(
    db: Session, employee_id: str, *, include_national_service: bool
) -> list[EmployeeTrainingItem]:
    today = organization_today()
    items: list[EmployeeTrainingItem] = []
    for row in db.scalars(
        select(TrainingEnrolment)
        .join(TrainingCourse)
        .options(
            joinedload(TrainingEnrolment.course),
            joinedload(TrainingEnrolment.employee),
            selectinload(TrainingEnrolment.missed_days),
        )
        .where(
            TrainingEnrolment.employee_id == employee_id,
            TrainingEnrolment.removed_at.is_(None),
            TrainingCourse.deleted_at.is_(None),
        )
    ):
        person = _enrolment_read(row, today)
        items.append(
            EmployeeTrainingItem(
                course_id=row.course_id,
                kind=row.course.kind,
                name=row.course.name,
                start_date=row.course.start_date,
                end_date=row.course.end_date,
                certificate_expected=row.course.certificate_expected,
                enrolment=person,
                has_certificate=person.has_certificate,
                waiting=person.waiting,
            )
        )
    if include_national_service:
        items.extend(
            EmployeeTrainingItem(
                leave_id=leave.id,
                kind="national_service",
                start_date=leave.start_date,
                end_date=leave.end_date,
                certificate_expected=True,
                has_certificate=bool(leave.certificate_path),
                waiting=_national_service_waiting(leave, today),
            )
            for leave in _national_service(db, employee_id)
        )
    items.sort(key=lambda item: item.start_date, reverse=True)
    return items


@dataclass(frozen=True, slots=True)
class ExpiringCertificate:
    course_id: int
    course_name: str
    employee_id: str
    name_en: str
    name_ar: str | None
    expires_on: date


def expiring_certificates(db: Session, *, until: date) -> list[ExpiringCertificate]:
    """Working employees' certificates expiring by ``until``.

    The certificate of a later course of the same kind (the same name, for
    general courses) replaces the earlier one, even when it has no expiry date.
    """
    latest: dict[tuple[str, str, str], TrainingEnrolment] = {}
    for row in db.scalars(
        select(TrainingEnrolment)
        .join(TrainingCourse)
        .join(Employee)
        .options(joinedload(TrainingEnrolment.course), joinedload(TrainingEnrolment.employee))
        .where(
            TrainingEnrolment.certificate_path.is_not(None),
            TrainingEnrolment.removed_at.is_(None),
            TrainingCourse.deleted_at.is_(None),
            Employee.status.in_(WORKING_STATUSES),
        )
        .order_by(TrainingCourse.end_date, TrainingEnrolment.id)
    ):
        course = row.course
        name = course.name.casefold() if course.kind == "general" else ""
        latest[row.employee_id, course.kind, name] = row
    return [
        ExpiringCertificate(
            course_id=row.course_id,
            course_name=row.course.name,
            employee_id=row.employee_id,
            name_en=row.employee.name_en,
            name_ar=row.employee.name_ar,
            expires_on=row.certificate_expires_on,
        )
        for row in latest.values()
        if row.certificate_expires_on is not None and row.certificate_expires_on <= until
    ]
