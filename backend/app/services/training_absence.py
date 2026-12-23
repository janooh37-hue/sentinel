"""Absence on a missed course day follows attendance, never the mark alone.

Marking a day "did not attend" only withdraws the course cover. The person may
have come to work instead, so the absence is recorded when attendance itself
says absent, and withdrawn if a later punch or correction says otherwise.
"""

from __future__ import annotations

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.db.models import Absence, TrainingCourse, TrainingEnrolment, TrainingMissedDay
from app.db.workforce_models import AttendanceCase, AttendanceEvaluation


def withdraw(db: Session, missed: TrainingMissedDay, employee_id: str) -> None:
    """Remove the absence this mark added. One recorded by a person stays."""
    if missed.absence_id is None:
        return
    absence = db.get(Absence, missed.absence_id)
    # SQLite can reuse an id after a hand deletion, so match the fact as well.
    if absence is not None and absence.employee_id == employee_id and absence.date == missed.day:
        db.delete(absence)
    missed.absence_id = None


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
    if missed is None:
        return
    enrolment = db.get_one(TrainingEnrolment, missed.enrolment_id)
    if not _absent_all_day(db, enrolment.employee_id, missed):
        withdraw(db, missed, enrolment.employee_id)
    # A linked absence an operator has since deleted is their decision; keep it.
    elif missed.absence_id is None and not db.scalar(
        select(Absence.id).where(
            Absence.employee_id == enrolment.employee_id, Absence.date == missed.day
        )
    ):
        absence = Absence(employee_id=enrolment.employee_id, date=missed.day)
        db.add(absence)
        db.flush()
        missed.absence_id = absence.id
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
