"""Training course (دورة) contracts."""

from __future__ import annotations

from datetime import date
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator

CourseKind = Literal["weapons", "new_guard", "general"]
#: National Service is recorded here but stays a leave record of its own.
TrainingKind = Literal["weapons", "new_guard", "general", "national_service"]
CourseName = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]
EmployeeIds = Annotated[list[str], Field(min_length=1, max_length=500)]


class TrainingCourseCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    kind: TrainingKind
    #: Ignored for National Service, which has no course name.
    name: CourseName | None = None
    start_date: date
    end_date: date
    certificate_expected: bool = False
    employee_ids: EmployeeIds
    #: Kept on each National Service record; a course has no notes.
    notes: str | None = Field(default=None, max_length=2000)

    @model_validator(mode="after")
    def _named(self) -> TrainingCourseCreate:
        if self.kind != "national_service" and self.name is None:
            raise ValueError("A course needs a name.")
        return self


class TrainingCourseUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    kind: CourseKind
    name: CourseName
    start_date: date
    end_date: date
    certificate_expected: bool


class TrainingEmployeesAdd(BaseModel):
    model_config = ConfigDict(extra="forbid")

    employee_ids: EmployeeIds


class TrainingMissedDays(BaseModel):
    """The full set of missed days; an empty list means the person attended."""

    model_config = ConfigDict(extra="forbid")

    days: Annotated[list[date], Field(max_length=731)]


class TrainingEnrolmentUpdate(BaseModel):
    """Only the fields sent are changed."""

    model_config = ConfigDict(extra="forbid")

    passed: bool | None = None
    returned_on: date | None = None
    certificate_expires_on: date | None = None


class TrainingCreated(BaseModel):
    """A new course, or the National Service records created instead of one."""

    course_id: int | None = None
    leave_ids: list[int] = Field(default_factory=list)


class TrainingPerson(BaseModel):
    employee_id: str
    name_en: str
    name_ar: str | None = None


class TrainingListItem(BaseModel):
    course_id: int | None = None
    leave_id: int | None = None
    kind: TrainingKind
    name: str | None = None
    start_date: date
    end_date: date
    #: Everybody on it, so the list can be searched by any of them.
    employees: list[TrainingPerson]
    waiting_count: int


class TrainingEnrolmentRead(BaseModel):
    id: int
    employee_id: str
    name_en: str
    name_ar: str | None = None
    missed_days: list[date]
    missed_all: bool
    returned_on: date | None = None
    has_certificate: bool
    certificate_name: str | None = None
    #: Changes with every upload, so a replaced file is never read from a cache.
    certificate_version: str | None = None
    certificate_expires_on: date | None = None
    waiting: bool
    passed: bool


class TrainingCourseRead(BaseModel):
    id: int
    kind: CourseKind
    name: str
    start_date: date
    end_date: date
    certificate_expected: bool
    enrolments: list[TrainingEnrolmentRead]


class EmployeeTrainingItem(BaseModel):
    """One course on an employee's file. National Service carries its leave id."""

    course_id: int | None = None
    leave_id: int | None = None
    kind: TrainingKind
    name: str | None = None
    start_date: date
    end_date: date
    certificate_expected: bool
    enrolment: TrainingEnrolmentRead | None = None
    has_certificate: bool
    waiting: bool
