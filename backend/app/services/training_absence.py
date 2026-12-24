"""Absence on a missed course day follows attendance, never the mark alone.

Marking a day "did not attend" only withdraws the course cover. The person may
have come to work instead, so the absence is recorded when attendance itself
says absent, and withdrawn if a later punch or correction says otherwise.
"""

from __future__ import annotations

from collections.abc import Collection
from datetime import date, timedelta

from sqlalchemy import exists, select
from sqlalchemy.orm import Session

from app.core.clock import utcnow
from app.db.models import Absence, TrainingCourse, TrainingEnrolment, TrainingMissedDay
from app.db.workforce_models import AttendanceCase, AttendanceEvaluation
from app.services import absence_service

_DAY = timedelta(days=1)


def last_day(enrolment: TrainingEnrolment) -> date:
    """The last day this person is on the course, an early return included."""
    end = enrolment.course.end_date
    return min(end, enrolment.returned_on - _DAY) if enrolment.returned_on else end


def withdraw(db: Session, missed: TrainingMissedDay, employee_id: str) -> None:
    """Remove the absence this mark added. One recorded by a person stays:
    ``absence_service.mark_course_days`` clears the mark's claim to it.
    """
    if not missed.absence_added:
        return
    absence = db.scalar(
        select(Absence).where(Absence.employee_id == employee_id, Absence.date == missed.day)
    )
    # No row means a person removed it: remember that, whatever attendance says next.
    if absence is not None:
        db.delete(absence)
        missed.absence_added = False


def settle_case(db: Session, case_id: int) -> None:
    """Match the missed day behind one attendance case. Flushes, never commits."""
    for missed in db.scalars(
        select(TrainingMissedDay)
        .join(TrainingEnrolment, TrainingEnrolment.id == TrainingMissedDay.enrolment_id)
        .join(TrainingCourse, TrainingCourse.id == TrainingEnrolment.course_id)
        .join(
            AttendanceCase,
            (AttendanceCase.employee_id == TrainingEnrolment.employee_id)
            & (AttendanceCase.operational_date == TrainingMissedDay.day),
        )
        .where(
            AttendanceCase.id == case_id,
            TrainingEnrolment.removed_at.is_(None),
            TrainingCourse.deleted_at.is_(None),
        )
    ).all():
        _settle(db, missed)


def settle_days(db: Session, employee_id: str, start: date, end: date) -> None:
    """Settle missed days whose explanation just ended or moved.

    A leave or another course may have replaced the absence. Attendance need not
    change when that goes, so nothing else would look at the day again.
    """
    db.flush()
    for missed in db.scalars(
        select(TrainingMissedDay)
        .join(TrainingEnrolment, TrainingEnrolment.id == TrainingMissedDay.enrolment_id)
        .join(TrainingCourse, TrainingCourse.id == TrainingEnrolment.course_id)
        .where(
            TrainingEnrolment.employee_id == employee_id,
            TrainingEnrolment.removed_at.is_(None),
            TrainingCourse.deleted_at.is_(None),
            TrainingMissedDay.day >= start,
            TrainingMissedDay.day <= end,
        )
    ).all():
        _settle(db, missed)


def settle_closures(db: Session, days: Collection[date]) -> None:
    """Settle every missed day on dates whose office holiday was added or removed."""
    db.flush()
    for missed in db.scalars(
        select(TrainingMissedDay)
        .join(TrainingEnrolment, TrainingEnrolment.id == TrainingMissedDay.enrolment_id)
        .join(TrainingCourse, TrainingCourse.id == TrainingEnrolment.course_id)
        .where(
            TrainingMissedDay.day.in_(days),
            TrainingEnrolment.removed_at.is_(None),
            TrainingCourse.deleted_at.is_(None),
        )
    ).all():
        _settle(db, missed)


def _settle(db: Session, missed: TrainingMissedDay) -> None:
    enrolment = db.get_one(TrainingEnrolment, missed.enrolment_id)
    if not db.scalar(
        select(
            exists().where(
                AttendanceCase.employee_id == enrolment.employee_id,
                AttendanceCase.operational_date == missed.day,
            )
        )
    ):
        # Attendance has no view: the day is not judged yet, or its records were
        # purged after the retention period. What was decided stands.
        return
    if not _absent_all_day(db, enrolment.employee_id, missed):
        withdraw(db, missed, enrolment.employee_id)
    elif not missed.absence_added and (
        missed.absence_added is not None
        or enrolment.course.start_date <= missed.day <= last_day(enrolment)
    ):
        # A day the course no longer includes is an ordinary one: it may get back
        # the absence it had, never a first one.
        # The register's own rules: an existing row stays, a leave permit excuses.
        added = absence_service.add_range(
            db, enrolment.employee_id, start=missed.day, end=missed.day, commit=False
        )
        if added.created:
            missed.absence_added = True
    db.flush()


def _absent_all_day(db: Session, employee_id: str, missed: TrainingMissedDay) -> bool:
    """True when every duty that day is judged absent, corrections and holidays included."""
    # Local imports: avoid cycles.
    from app.services import attendance_correction_service
    from app.services.attendance_policy import policy_for_case
    from app.services.office_holidays import HOLIDAY_REASON
    from app.services.workforce_read_service import (
        case_holiday_name,
        effective_evaluation_values,
        verified_punch_sources,
    )

    cases = db.scalars(
        select(AttendanceCase).where(
            AttendanceCase.employee_id == employee_id,
            AttendanceCase.operational_date == missed.day,
            AttendanceCase.cover_suppressed.is_(False),
        )
    ).all()
    case_ids = [case.id for case in cases]
    latest = {
        row.attendance_case_id: row
        for row in db.scalars(
            select(AttendanceEvaluation)
            .where(AttendanceEvaluation.attendance_case_id.in_(case_ids))
            .order_by(AttendanceEvaluation.revision)
        )
    }
    states: dict[int, str] = {}
    for case in cases:
        verdict = latest.get(case.id)
        if verdict is None:
            continue
        states[case.id] = verdict.presence_state
        if verdict.reason_code == HOLIDAY_REASON or case_holiday_name(db, case) is not None:
            # The calendar may have changed since the verdict: read it as the register does.
            effective = effective_evaluation_values(
                db,
                verdict,
                None,
                case=case,
                now=utcnow(),
                policy=policy_for_case(db, case),
                source=verified_punch_sources(db, {employee_id}).get(employee_id),
            )
            states[case.id] = effective["presence_state"] if effective else "unknown"
    for case_id, correction in attendance_correction_service.active_corrections(
        db, case_ids
    ).items():
        states[case_id] = correction.replacement_presence_state or "unknown"
    return bool(case_ids) and all(states.get(case_id) == "absent" for case_id in case_ids)
