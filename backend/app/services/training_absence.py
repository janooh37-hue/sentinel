"""Absence on a missed course day follows attendance, never the mark alone.

Marking a day "did not attend" only withdraws the course cover. The person may
have come to work instead, so the absence is recorded when attendance itself
says absent, and withdrawn if a later punch or correction says otherwise.
"""

from __future__ import annotations

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.db.models import Absence, Leave, TrainingCourse, TrainingEnrolment, TrainingMissedDay
from app.db.workforce_models import AttendanceCase, AttendanceEvaluation
from app.services import absence_service


def withdraw(db: Session, missed: TrainingMissedDay, employee_id: str) -> None:
    """Remove the absence this mark added. One recorded by a person stays:
    ``absence_service.recorded_by_person`` clears the mark's claim to it.
    """
    if not missed.absence_added:
        return
    absence = db.scalar(
        select(Absence).where(Absence.employee_id == employee_id, Absence.date == missed.day)
    )
    if absence is not None:
        db.delete(absence)
    missed.absence_added = False


def settle_case(db: Session, case_id: int) -> None:
    """Match the missed day behind one attendance case. Flushes, never commits."""
    missed = db.scalar(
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
    )
    if missed is not None:
        _settle(db, missed)


def leave_changed(db: Session, before: Leave) -> None:
    """Settle the missed days a leave was explaining, once it ends or moves.

    While it lasted no absence was added, or the leave itself removed the one
    that was. Attendance need not change, so nothing else would look again.
    """
    if not absence_service.supersedes_absence(before.leave_type):
        return
    db.flush()
    for missed in db.scalars(
        select(TrainingMissedDay)
        .join(TrainingEnrolment, TrainingEnrolment.id == TrainingMissedDay.enrolment_id)
        .join(TrainingCourse, TrainingCourse.id == TrainingEnrolment.course_id)
        .where(
            TrainingEnrolment.employee_id == before.employee_id,
            TrainingEnrolment.removed_at.is_(None),
            TrainingCourse.deleted_at.is_(None),
            TrainingMissedDay.day >= before.start_date,
            TrainingMissedDay.day <= before.end_date,
        )
    ).all():
        if missed.absence_added and not db.scalar(
            select(Absence.id).where(
                Absence.employee_id == before.employee_id, Absence.date == missed.day
            )
        ):
            missed.absence_added = False
        _settle(db, missed)


def _settle(db: Session, missed: TrainingMissedDay) -> None:
    enrolment = db.get_one(TrainingEnrolment, missed.enrolment_id)
    if not _absent_all_day(db, enrolment.employee_id, missed):
        withdraw(db, missed, enrolment.employee_id)
    # An added absence an operator has since deleted is their decision; keep it.
    elif not missed.absence_added:
        # The register's own rules: an existing row stays, a leave permit excuses.
        added = absence_service.add_range(
            db, enrolment.employee_id, start=missed.day, end=missed.day, commit=False
        )
        missed.absence_added = bool(added.created)
    db.flush()


def _absent_all_day(db: Session, employee_id: str, missed: TrainingMissedDay) -> bool:
    """True when every duty that day is judged absent, corrections included."""
    from app.services import attendance_correction_service  # local import: avoid cycle

    case_ids = db.scalars(
        select(AttendanceCase.id).where(
            AttendanceCase.employee_id == employee_id,
            AttendanceCase.operational_date == missed.day,
            AttendanceCase.cover_suppressed.is_(False),
        )
    ).all()
    states: dict[int, str] = {}
    for case_id, state in db.execute(
        select(AttendanceEvaluation.attendance_case_id, AttendanceEvaluation.presence_state)
        .where(AttendanceEvaluation.attendance_case_id.in_(case_ids))
        .order_by(AttendanceEvaluation.revision)
    ):
        states[case_id] = state
    for case_id, correction in attendance_correction_service.active_corrections(
        db, case_ids
    ).items():
        states[case_id] = correction.replacement_presence_state or "unknown"
    return bool(case_ids) and all(states.get(case_id) == "absent" for case_id in case_ids)
