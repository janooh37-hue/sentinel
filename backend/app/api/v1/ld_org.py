"""Books Ledger directory and administrator-only organization configuration."""

from typing import Annotated

from fastapi import APIRouter, Depends, Query

from app.api.deps import require_capability
from app.schemas.ld_org import (
    LedgerDirectory,
    OrgAdminRead,
    OrgAuditEvent,
    OrgDepartmentChange,
    OrgDepartmentWrite,
    OrgDesignationWrite,
    OrgDirectRuleWrite,
    OrgDutyRuleWrite,
    OrgMemberRoleWrite,
    OrgMembershipWrite,
    OrgReportingWrite,
    OrgRoutePreview,
    OrgRoutePreviewWrite,
)
from app.services import ld_org_admin as service

from .book_post import DB, Actor, WriteDB

router = APIRouter(
    prefix="/book-post/org",
    dependencies=[Depends(require_capability("books.ledger"))],
    tags=["Books Ledger"],
)
admin = APIRouter(dependencies=[Depends(require_capability("books.routing_admin"))])


@router.get("/directory")
def directory(db: DB, user: Actor) -> LedgerDirectory:
    return service.directory(db, user)


@admin.get("/admin")
def overview(db: DB, user: Actor) -> OrgAdminRead:
    return service.overview(db)


@admin.put("/departments", status_code=204)
def put_department(db: WriteDB, user: Actor, payload: OrgDepartmentWrite) -> None:
    service.put_department(db, user, payload)


@admin.put("/department-status", status_code=204)
def change_department(db: WriteDB, user: Actor, payload: OrgDepartmentChange) -> None:
    service.change_department(db, user, payload)


@admin.put("/duty-rules", status_code=204)
def put_duty_rule(db: WriteDB, user: Actor, payload: OrgDutyRuleWrite) -> None:
    service.put_duty_rule(db, user, payload)


@admin.put("/memberships", status_code=204)
def put_membership(db: WriteDB, user: Actor, payload: OrgMembershipWrite) -> None:
    service.put_membership(db, user, payload)


@admin.delete("/memberships", status_code=204)
def remove_membership(
    db: WriteDB,
    user: Actor,
    department: Annotated[str, Query(min_length=1, max_length=128)],
    user_id: Annotated[int, Query(gt=0)],
) -> None:
    service.remove_membership(db, user, department, user_id)


@admin.put("/member-roles", status_code=204)
def put_member_role(db: WriteDB, user: Actor, payload: OrgMemberRoleWrite) -> None:
    service.put_member_role(db, user, payload)


@admin.put("/designations", status_code=204)
def put_designation(db: WriteDB, user: Actor, payload: OrgDesignationWrite) -> None:
    service.put_designation(db, user, payload)


@admin.put("/direct-rules", status_code=204)
def put_direct_rule(db: WriteDB, user: Actor, payload: OrgDirectRuleWrite) -> None:
    service.put_direct_rule(db, user, payload)


@admin.put("/reporting", status_code=204)
def put_reporting(db: WriteDB, user: Actor, payload: OrgReportingWrite) -> None:
    service.put_reporting(db, user, payload)


@admin.post("/route-preview")
def preview(db: DB, user: Actor, payload: OrgRoutePreviewWrite) -> OrgRoutePreview:
    return service.preview(db, payload)


@admin.get("/settings-audit")
def audit(
    db: DB,
    user: Actor,
    limit: Annotated[int, Query(ge=1, le=100)] = 25,
    offset: Annotated[int, Query(ge=0)] = 0,
) -> list[OrgAuditEvent]:
    return service.audit(db, limit, offset)


router.include_router(admin)
