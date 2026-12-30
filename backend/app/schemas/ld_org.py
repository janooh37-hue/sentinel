"""Books Ledger directory and configuration API contracts."""

from datetime import date, datetime
from typing import Annotated, Literal

from pydantic import BaseModel, Field, StringConstraints, model_validator

from app.schemas._base import ORMBase

OrgName = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=128)]
OrgUserId = Annotated[int, Field(gt=0)]
OrgLevel = Literal["employee", "supervisor", "head", "project", "director"]


class LedgerDirectoryPerson(BaseModel):
    id: int
    name: str
    name_ar: str | None
    employee_id: str | None
    position: str | None
    position_ar: str | None
    departments: list[str]


class LedgerDirectory(BaseModel):
    departments: list[str]
    mine: list[str]
    # The ones among them whose shared correspondence the person sees.
    inbox: list[str]
    people: list[LedgerDirectoryPerson]
    chat_ids: list[int]
    direct_oversight: bool
    admin: bool
    department_labels: dict[str, str]
    department_names: dict[str, str]
    assignment_alerts: int | None


class OrgDepartmentWrite(BaseModel):
    key: OrgName
    name_en: OrgName
    name_ar: OrgName | None
    active: bool
    supervisor_designation: OrgName | None
    primary_reviewer_id: OrgUserId | None
    create: bool = False
    rename_only: bool = False


class OrgDepartmentChange(BaseModel):
    key: OrgName
    action: Literal["remove", "merge", "restore"]
    target: OrgName | None = None
    # Confirmed primary and additional audiences, not just counts.
    primary_ids: list[OrgUserId]
    additional_ids: list[OrgUserId]


class OrgMemberRead(BaseModel):
    user_id: int
    primary: bool
    additional: bool
    expires_on: date | None
    designation: str | None
    can_manage: bool


class OrgDepartmentRead(OrgDepartmentWrite):
    merged_into: str | None
    reviewer_id: int | None
    vacant: bool
    members: list[OrgMemberRead]


class OrgDutyRuleWrite(BaseModel):
    unit: OrgName
    designation: OrgName | None
    department: OrgName | None


class OrgDutyRuleRead(BaseModel):
    unit: str
    designation: str | None
    department: str


class OrgDutyOption(BaseModel):
    unit: str
    designations: list[str]


class OrgMembershipWrite(BaseModel):
    department: OrgName
    user_id: OrgUserId
    expires_on: date | None


class OrgMemberRoleWrite(BaseModel):
    department: OrgName
    user_id: OrgUserId
    designation: OrgName | None
    can_manage: bool


class OrgDesignationWrite(BaseModel):
    name: OrgName
    name_ar: OrgName | None
    level: OrgLevel
    primary_user_id: OrgUserId | None
    requires_review: bool
    review_via: list[OrgName] = Field(max_length=128)
    create: bool = False

    @model_validator(mode="after")
    def distinct_checkpoints(self) -> "OrgDesignationWrite":
        if self.name in self.review_via or len(set(self.review_via)) != len(self.review_via):
            raise ValueError("Review checkpoints must be distinct and precede the destination.")
        return self


class OrgDesignationRead(OrgDesignationWrite):
    direct_to: list[str] | None


class OrgDirectRuleWrite(BaseModel):
    sender: OrgName
    recipients: list[OrgName] | None = Field(max_length=256)


class OrgReportingWrite(BaseModel):
    user_id: OrgUserId
    supervisor_id: OrgUserId | None


class OrgReportingRead(OrgReportingWrite):
    effective_supervisor_id: int | None


class OrgAdminRead(BaseModel):
    departments: list[OrgDepartmentRead]
    people: list[LedgerDirectoryPerson]
    duty_options: list[OrgDutyOption]
    duty_rules: list[OrgDutyRuleRead]
    designations: list[OrgDesignationRead]
    reporting: list[OrgReportingRead]
    unassigned: list[int]


class OrgRoutePreviewWrite(BaseModel):
    sender_id: OrgUserId
    department: OrgName
    recipient_ids: list[OrgUserId] = Field(min_length=1, max_length=100)


class OrgRoutePreview(BaseModel):
    reviewer_ids: list[int | None]


class OrgAuditEvent(ORMBase):
    id: int
    actor: str | None
    action: str
    target: str | None
    at: datetime
