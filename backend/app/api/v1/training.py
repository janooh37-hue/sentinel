"""Training courses (دورة), including National Service entries."""

from __future__ import annotations

from datetime import date
from typing import Annotated

from fastapi import APIRouter, Depends, File, Form, Query, UploadFile, status
from fastapi.responses import FileResponse, Response
from sqlalchemy.orm import Session

from app.api._responses import maybe_base64
from app.api.deps import require_capability
from app.api.errors import AppError
from app.core.record_lock import record_lock
from app.db.models import User
from app.db.session import get_db
from app.schemas.training import (
    EmployeeTrainingItem,
    TrainingCourseCreate,
    TrainingCourseRead,
    TrainingCourseUpdate,
    TrainingCreated,
    TrainingEmployeesAdd,
    TrainingEnrolmentUpdate,
    TrainingListItem,
    TrainingMissedDays,
)
from app.services import employee_place_service, perm_service, training_service

router = APIRouter(prefix="/training", tags=["training"])

Db = Annotated[Session, Depends(get_db)]


@router.get("/courses", response_model=list[TrainingListItem])
def list_courses(
    db: Db, user: Annotated[User, Depends(require_capability("training.view"))]
) -> list[TrainingListItem]:
    return training_service.list_courses(
        db, include_national_service=perm_service.has_capability(db, user, "leaves.view")
    )


@router.post("/courses", response_model=TrainingCreated, status_code=status.HTTP_201_CREATED)
def create_course(
    payload: TrainingCourseCreate,
    db: Db,
    user: Annotated[User, Depends(require_capability("training.manage"))],
) -> TrainingCreated:
    employee_place_service.require_selectable(db, user, *payload.employee_ids)
    # National Service is a leave record, so it also needs the right to add one.
    if payload.kind == "national_service" and not perm_service.has_capability(
        db, user, "leaves.create"
    ):
        raise AppError(
            "FORBIDDEN",
            "You don't have permission to add National Service.",
            http_status=status.HTTP_403_FORBIDDEN,
        )
    return training_service.create(db, user, payload)


@router.get("/courses/{course_id}", response_model=TrainingCourseRead)
def get_course(
    course_id: int, db: Db, _user: Annotated[User, Depends(require_capability("training.view"))]
) -> TrainingCourseRead:
    return training_service.read(db, course_id)


@router.put("/courses/{course_id}", response_model=TrainingCourseRead)
def update_course(
    course_id: int,
    payload: TrainingCourseUpdate,
    db: Db,
    user: Annotated[User, Depends(require_capability("training.manage"))],
) -> TrainingCourseRead:
    return training_service.update(db, user, course_id, payload)


@router.delete("/courses/{course_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_course(
    course_id: int, db: Db, user: Annotated[User, Depends(require_capability("training.manage"))]
) -> Response:
    training_service.delete(db, user, course_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/courses/{course_id}/employees", response_model=TrainingCourseRead)
def add_employees(
    course_id: int,
    payload: TrainingEmployeesAdd,
    db: Db,
    user: Annotated[User, Depends(require_capability("training.manage"))],
) -> TrainingCourseRead:
    employee_place_service.require_selectable(db, user, *payload.employee_ids)
    return training_service.add_employees(db, user, course_id, payload.employee_ids)


@router.delete("/enrolments/{enrolment_id}", response_model=TrainingCourseRead)
def remove_employee(
    enrolment_id: int, db: Db, user: Annotated[User, Depends(require_capability("training.manage"))]
) -> TrainingCourseRead:
    return training_service.remove_employee(db, user, enrolment_id)


@router.patch("/enrolments/{enrolment_id}", response_model=TrainingCourseRead)
def update_enrolment(
    enrolment_id: int,
    payload: TrainingEnrolmentUpdate,
    db: Db,
    user: Annotated[User, Depends(require_capability("training.manage"))],
) -> TrainingCourseRead:
    return training_service.update_enrolment(db, user, enrolment_id, payload)


@router.put("/enrolments/{enrolment_id}/missed-days", response_model=TrainingCourseRead)
def set_missed_days(
    enrolment_id: int,
    payload: TrainingMissedDays,
    db: Db,
    user: Annotated[User, Depends(require_capability("training.manage"))],
) -> TrainingCourseRead:
    return training_service.set_missed_days(db, user, enrolment_id, payload.days)


@router.post("/enrolments/{enrolment_id}/certificate", response_model=TrainingCourseRead)
def upload_certificate(
    enrolment_id: int,
    db: Db,
    user: Annotated[User, Depends(require_capability("training.manage"))],
    upload: Annotated[UploadFile, File(alias="file")],
    expires_on: Annotated[date | None, Form()] = None,
) -> TrainingCourseRead:
    data = upload.file.read(training_service.MAX_CERTIFICATE_BYTES + 1)
    with record_lock("training", enrolment_id):
        return training_service.set_certificate(
            db,
            user,
            enrolment_id,
            filename=upload.filename or "",
            data=data,
            expires_on=expires_on,
        )


@router.get("/enrolments/{enrolment_id}/certificate")
def get_certificate(
    enrolment_id: int,
    db: Db,
    _user: Annotated[User, Depends(require_capability("training.view"))],
    encoding: Annotated[str | None, Query(pattern="^base64$")] = None,
) -> Response:
    path, name, media = training_service.certificate_file(db, enrolment_id)
    if encoding is not None and (body := maybe_base64(path.read_bytes(), encoding)) is not None:
        return body
    return FileResponse(
        path,
        media_type=media,
        filename=name,
        content_disposition_type="inline",
        headers={"X-Content-Type-Options": "nosniff"},
    )


@router.get("/employees/{employee_id}", response_model=list[EmployeeTrainingItem])
def employee_training(
    employee_id: str, db: Db, user: Annotated[User, Depends(require_capability("training.view"))]
) -> list[EmployeeTrainingItem]:
    return training_service.list_for_employee(
        db,
        employee_id,
        include_national_service=perm_service.has_capability(db, user, "leaves.view"),
    )
