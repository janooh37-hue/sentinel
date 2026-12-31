"""Administrative organization changes; call under the Ledger write transaction."""

from __future__ import annotations

from collections import defaultdict
from typing import cast

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.api.errors import ConflictError, NotFoundError
from app.core.clock import organization_today, utcnow
from app.db.ld_org import (
    LedgerDepartment,
    LedgerDepartmentMerge,
    LedgerDesignation,
    LedgerDutyRoute,
    LedgerMemberRole,
    LedgerMembership,
    LedgerReportingLine,
)
from app.db.models import AuditLog, Employee, User
from app.db.repos.audit_repo import append_audit
from app.schemas.employee import WORKING_STATUSES
from app.schemas.ld_org import (
    LedgerDirectory,
    LedgerDirectoryPerson,
    OrgAdminRead,
    OrgAuditEvent,
    OrgDepartmentChange,
    OrgDepartmentRead,
    OrgDepartmentWrite,
    OrgDesignationRead,
    OrgDesignationWrite,
    OrgDirectRuleWrite,
    OrgDutyOption,
    OrgDutyRuleRead,
    OrgDutyRuleWrite,
    OrgLevel,
    OrgMemberRead,
    OrgMemberRoleWrite,
    OrgMembershipWrite,
    OrgReportingRead,
    OrgReportingWrite,
    OrgRoutePreview,
    OrgRoutePreviewWrite,
)
from app.services import ld_org as org
from app.services import perm_service

_AUDIT_ENTITY = "ledger_organization"


def _audit(db: Session, actor: User, action: str, target: str, **payload: object) -> None:
    append_audit(
        db,
        action=action,
        entity_type=_AUDIT_ENTITY,
        entity_id=target,
        actor=actor.employee_id or actor.display_name or str(actor.id),
        payload=payload,
    )


def _people(roster: org.Organization) -> list[LedgerDirectoryPerson]:
    people = []
    for user in roster.users.values():
        employee = user.employee
        assert employee is not None
        designation = roster.designations.get(org.title(user))
        people.append(
            LedgerDirectoryPerson(
                id=user.id,
                name=employee.name_en,
                name_ar=employee.name_ar,
                employee_id=employee.id,
                position=employee.position or employee.duty_post,
                position_ar=(designation.name_ar if designation is not None else None)
                or employee.position_ar,
                departments=roster.departments[user.id],
            )
        )
    return people


def directory(db: Session, actor: User) -> LedgerDirectory:
    roster = org.Organization.load(db)
    keys = sorted(key for key in roster.policy.known_keys(db) if roster.policy.active(key))
    configs = [roster.policy.departments[key] for key in keys if key in roster.policy.departments]
    admin = perm_service.has_capability(db, actor, "books.routing_admin")
    owner = org.direct_owner(db, actor)
    return LedgerDirectory(
        departments=keys,
        mine=roster.departments.get(actor.id, []),
        inbox=org.inbox_departments(db, actor),
        people=[p for p in _people(roster) if p.id != actor.id],
        chat_ids=[
            user.id
            for user in roster.users.values()
            if user.id != actor.id and (owner or roster.can_chat(actor, user))
        ],
        direct_oversight=owner,
        admin=admin,
        department_labels={row.key: row.name_ar for row in configs if row.name_ar},
        department_names={row.key: row.name_en for row in configs if row.key != row.name_en},
        assignment_alerts=sum(not keys for keys in roster.departments.values()) if admin else None,
    )


def _duty_options(db: Session) -> dict[str, set[str]]:
    result: dict[str, set[str]] = defaultdict(set)
    for department, unit, designation in db.execute(
        select(Employee.department, Employee.duty_unit, Employee.duty_post)
        .where(Employee.status.in_(WORKING_STATUSES))
        .distinct()
    ):
        key = (unit or "").strip() or (department or "").strip()
        if key and key != org.ENDED_UNIT:
            posts = result[key]
            if designation and (name := designation.strip()):
                posts.add(name)
    return result


def _designation_keys(roster: org.Organization) -> set[str]:
    return roster.designations.keys() | {org.title(user) for user in roster.users.values()}


def overview(db: Session) -> OrgAdminRead:
    roster = org.Organization.load(db)
    departments: list[OrgDepartmentRead] = []
    for key in sorted(roster.policy.known_keys(db)):
        config = roster.policy.departments.get(key)
        merge = roster.policy.merges.get(key)
        member_rows = []
        for user in roster.members(key):
            assert user.employee is not None
            primary = roster.policy.primary(org.Duty.of(user.employee))[0] == key
            grant = roster.grants.get((user.id, key))
            role = org.member_role(db, roster, user, key)
            member_rows.append(
                OrgMemberRead(
                    user_id=user.id,
                    primary=primary,
                    additional=grant is not None,
                    expires_on=grant.expires_on if grant is not None else None,
                    designation=role.designation if role is not None else None,
                    can_manage=role.can_manage if role is not None else False,
                )
            )
        departments.append(
            OrgDepartmentRead(
                key=key,
                name_en=config.name_en if config is not None else key,
                name_ar=config.name_ar if config is not None else None,
                active=config.active if config is not None else True,
                merged_into=merge.target if merge else None,
                supervisor_designation=config.supervisor_designation
                if config is not None
                else None,
                primary_reviewer_id=config.primary_reviewer_id if config is not None else None,
                reviewer_id=org.department_reviewer(db, roster, key),
                vacant=config is not None and config.vacant_reviewer_id is not None,
                members=member_rows,
            )
        )
    designations = []
    arabic = {
        org.title(user): user.employee.position_ar
        for user in roster.users.values()
        if user.employee is not None and user.employee.position_ar
    }
    for key in sorted(_designation_keys(roster)):
        entry = roster.designations.get(key)
        designations.append(
            OrgDesignationRead(
                name=key,
                name_ar=(entry.name_ar if entry is not None else None) or arabic.get(key),
                level=cast(OrgLevel, org.designation_level(roster.designations, key)),
                primary_user_id=entry.primary_user_id if entry is not None else None,
                requires_review=entry.requires_review if entry is not None else False,
                review_via=entry.review_via if entry is not None else [],
                direct_to=entry.direct_to if entry is not None else None,
            )
        )
    return OrgAdminRead(
        departments=departments,
        people=_people(roster),
        duty_options=[
            OrgDutyOption(unit=key, designations=sorted(posts))
            for key, posts in sorted(_duty_options(db).items())
        ],
        duty_rules=[
            OrgDutyRuleRead(
                unit=row.unit, designation=row.designation or None, department=row.department
            )
            for row in sorted(
                roster.policy.duty_routes.values(), key=lambda row: (row.unit, row.designation)
            )
            if row.department is not None
        ],
        designations=designations,
        reporting=[
            OrgReportingRead(
                user_id=user.id,
                supervisor_id=roster.reporting.get(user.id),
                effective_supervisor_id=roster.supervisor(user)[0],
            )
            for user in roster.users.values()
        ],
        unassigned=[user_id for user_id, keys in roster.departments.items() if not keys],
    )


def _require_active_department(db: Session, roster: org.Organization, key: str) -> None:
    if key not in roster.policy.known_keys(db) or not roster.policy.active(key):
        raise NotFoundError("ORG_DEPARTMENT", "Choose an active department.")


def _require_person(roster: org.Organization, user_id: int) -> User:
    user = roster.users.get(user_id)
    if user is None:
        raise NotFoundError("ORG_PERSON", "Choose an eligible employee account.")
    return user


def _ensure_department(db: Session, roster: org.Organization, key: str) -> LedgerDepartment:
    if (row := roster.policy.departments.get(key)) is None:
        row = LedgerDepartment(key=key, name_en=key, active=True)
        db.add(row)
    return row


def _departures(db: Session, before: org.Organization) -> None:
    db.flush()
    after = org.Organization.load(db)
    for user_id, keys in before.departments.items():
        for key in keys:
            if key not in after.departments.get(user_id, []):
                from app.services.ld_tasks import departed

                departed(db, user_id, key)


def _handoff(db: Session, old_id: int, new_id: int | None, department: str | None = None) -> None:
    from app.services.ld_flow import replace_reviewer

    db.flush()
    replace_reviewer(db, old_id, new_id, department=department)


def _check_open_work(db: Session, key: str) -> None:
    from app.db.ld_flow import LedgerFlow
    from app.db.ld_tasks import LedgerDepartmentTask, LedgerTaskRecipient
    from app.db.models import PostDelivery

    recipients = func.json_each(LedgerFlow.departments).table_valued("value")
    reviewing = select(LedgerFlow.post_id).where(
        LedgerFlow.state == "review",
        (LedgerFlow.department == key)
        | select(1)
        .select_from(recipients)
        .where(recipients.c.value == key)
        .correlate(LedgerFlow)
        .exists(),
    )
    # A fully recalled task retains its audit row but has no remaining work.
    unfinished = (
        select(LedgerDepartmentTask.root_id)
        .join(PostDelivery, PostDelivery.post_id == LedgerDepartmentTask.latest_post_id)
        .join(LedgerTaskRecipient, LedgerTaskRecipient.delivery_id == PostDelivery.id)
        .where(
            LedgerDepartmentTask.department == key,
            LedgerDepartmentTask.state != "completed",
            LedgerTaskRecipient.department == key,
            PostDelivery.revoked_at.is_(None),
        )
    )
    if db.scalar(select(reviewing.exists() | unfinished.exists())):
        raise ConflictError("ORG_OPEN_WORK", "Resolve open work and pending reviews first.")


def change_department(db: Session, actor: User, payload: OrgDepartmentChange) -> None:
    before = org.Organization.load(db)
    policy = before.policy
    key = payload.key
    prior = policy.merges.get(key)
    restoring = payload.action == "restore"
    if key not in policy.known_keys(db) or policy.active(key) == restoring:
        raise ConflictError("ORG_CHANGED", "Refresh the department list.")
    primary = {
        user.id
        for user in before.members(key)
        if user.employee is not None and policy.primary(org.Duty.of(user.employee))[0] == key
    }
    additional = {user.id for user in before.members(key) if (user.id, key) in before.grants}
    if primary != set(payload.primary_ids) or additional != set(payload.additional_ids):
        raise ConflictError("ORG_CHANGED", "The department membership changed.")
    target = payload.target
    if restoring:
        if target != (prior.target if prior is not None else None):
            raise ConflictError("ORG_CHANGED", "The department destination changed.")
        if prior is not None:
            db.delete(prior)
        row = policy.departments[key]
        row.active = True
        row.active_since = utcnow()
    else:
        # Keep one hop. A parent cannot disappear underneath an absorbed section.
        if any(m.target == key for m in policy.merges.values()):
            raise ConflictError("ORG_HAS_SECTIONS", "Restore merged sections first.")
        if payload.action == "merge":
            if not target or target == key:
                raise ConflictError("ORG_DEPARTMENT", "Choose another active department.")
            _require_active_department(db, before, target)
        elif target is not None:
            raise ConflictError("ORG_DEPARTMENT", "Removal has no destination.")
        _check_open_work(db, key)
        row = _ensure_department(db, before, key)
        previous = row.primary_reviewer_id or org.department_reviewer(db, before, key)
        row.active = False
        if target is not None:
            _ensure_department(db, before, target)
            db.flush()
            db.add(LedgerDepartmentMerge(source=key, target=target, merged_at=utcnow()))
        if previous is not None:
            row.vacant_reviewer_id = previous
            row.primary_reviewer_id = None
            _handoff(db, previous, None, key)
    _departures(db, before)
    _audit(
        db,
        actor,
        f"department_{payload.action}",
        key,
        destination=target,
        primary_count=len(primary),
        additional_count=len(additional),
    )


def _check_names(policy: org.Policy, keys: set[str], payload: OrgDepartmentWrite) -> None:
    names = {name.casefold() for name in (payload.name_en, payload.name_ar) if name}
    for key in keys - {payload.key}:
        row = policy.departments.get(key)
        labels = (row.name_en, row.name_ar) if row is not None else (key,)
        if any(label and label.casefold() in names for label in labels):
            raise ConflictError("ORG_DEPARTMENT_EXISTS", "A department already uses this name.")


def put_department(db: Session, actor: User, payload: OrgDepartmentWrite) -> None:
    if any(
        name and not org.is_department(name)
        for name in (payload.key, payload.name_en, payload.name_ar)
    ):
        raise ConflictError("ORG_NOT_DEPARTMENT", "Choose a department, not a duty unit.")
    before = org.Organization.load(db)
    row = before.policy.departments.get(payload.key)
    keys = before.policy.known_keys(db)
    is_known = payload.key in keys
    if payload.create and payload.rename_only:
        raise ConflictError("ORG_CHANGED", "Refresh the department list.")
    if payload.create and is_known:
        raise ConflictError("ORG_DEPARTMENT_EXISTS", "A department already uses this name.")
    if not payload.active or (
        not payload.create and (not is_known or not before.policy.active(payload.key))
    ):
        raise ConflictError("ORG_CHANGED", "Refresh the department list.")
    _check_names(before.policy, keys, payload)
    was_active = is_known
    old_designation = row.supervisor_designation if row is not None else None
    old_pin = row.primary_reviewer_id if row is not None else None
    old_vacancy = row.vacant_reviewer_id if row is not None else None
    previous = old_pin or old_vacancy
    if previous is None and was_active:
        previous = org.department_reviewer(db, before, payload.key)
    if payload.name_ar is None:
        raise ConflictError("ORG_ARABIC_NAME", "Enter an Arabic name for the new department.")
    if payload.rename_only:
        row = _ensure_department(db, before, payload.key)
        row.name_en = payload.name_en
        row.name_ar = payload.name_ar
        _audit(
            db, actor, "department_rename", payload.key, name_en=row.name_en, name_ar=row.name_ar
        )
        return
    designation = payload.supervisor_designation
    if designation is not None and (
        designation not in _designation_keys(before) or before.rank(designation) == 0
    ):
        raise ConflictError("ORG_DESIGNATION", "Choose a supervisory designation.")
    reviewer_id = payload.primary_reviewer_id
    if reviewer_id is not None:
        reviewer = _require_person(before, reviewer_id)
        member = payload.key in before.departments[reviewer_id]
        actual = org.role_title(db, before, reviewer, payload.key)
        if (
            not member
            or before.rank(actual) == 0
            or (designation is not None and designation != actual)
        ):
            raise ConflictError(
                "ORG_REVIEWER", "Choose an eligible holder of the department's reviewer position."
            )
    row = row or _ensure_department(db, before, payload.key)
    row.name_en = payload.name_en
    row.name_ar = payload.name_ar
    row.active = True
    row.supervisor_designation = designation
    row.primary_reviewer_id = reviewer_id
    if not was_active:
        row.active_since = utcnow()
    # Clearing a pinned reviewer suspends pending authority rather than silently
    # picking the old holder again. Keep the previous identity to fill the vacancy.
    if reviewer_id is not None:
        row.vacant_reviewer_id = None
        if previous is not None and (previous != reviewer_id or old_vacancy is not None):
            _handoff(db, previous, reviewer_id, payload.key)
    elif previous is not None and was_active:
        if old_pin is not None and designation == old_designation:
            row.vacant_reviewer_id = previous
            _handoff(db, previous, None, payload.key)
        elif designation != old_designation:
            db.flush()
            replacement = org.department_reviewer(db, org.Organization.load(db), payload.key)
            if replacement != previous:
                row.vacant_reviewer_id = previous if replacement is None else None
                _handoff(db, previous, replacement, payload.key)
    _audit(db, actor, "department", payload.key, **payload.model_dump(exclude={"key", "create"}))


def put_duty_rule(db: Session, actor: User, payload: OrgDutyRuleWrite) -> None:
    before = org.Organization.load(db)
    post = payload.designation or ""
    row = before.policy.duty_routes.get((payload.unit, post))
    if (row is None and payload.department is None) or (
        row is not None and row.department == payload.department
    ):
        return
    duty = org.Duty(None, payload.unit, post)
    prior_department, prior_start = before.policy.primary(duty)

    if payload.department is not None:
        available = _duty_options(db)
        if row is None and (
            payload.unit not in available or (post and post not in available[payload.unit])
        ):
            raise NotFoundError("ORG_DUTY", "Choose a current duty unit and post.")
        _require_active_department(db, before, payload.department)
        _ensure_department(db, before, payload.department)
        db.flush()
    if row is None:
        row = LedgerDutyRoute(unit=payload.unit, designation=post)
        db.add(row)
        before.policy.duty_routes[(payload.unit, post)] = row
    row.department = payload.department
    # Compare resolved audiences, including merged fallback sections. An
    # equivalent post override must not cut off a continuous membership.
    new_department = before.policy.primary(duty)[0]
    row.changed_at = prior_start if prior_department == new_department else utcnow()
    _departures(db, before)
    _audit(db, actor, "duty_rule", payload.unit, designation=post, department=payload.department)


def put_membership(db: Session, actor: User, payload: OrgMembershipWrite) -> None:
    roster = org.Organization.load(db)
    _require_active_department(db, roster, payload.department)
    _require_person(roster, payload.user_id)
    if payload.expires_on is not None and payload.expires_on < organization_today():
        raise ConflictError("ORG_EXPIRY", "Membership cannot expire before today.")
    _ensure_department(db, roster, payload.department)
    row = db.scalar(
        select(LedgerMembership).where(
            LedgerMembership.user_id == payload.user_id,
            LedgerMembership.department == payload.department,
            LedgerMembership.removed_at.is_(None),
        )
    )
    at = utcnow()
    if (
        row is not None
        and (expiry := org.grant_expiry(row.expires_on)) is not None
        and expiry <= at
    ):
        row.removed_at = expiry
        db.flush()
        row = None
    if row is None:
        row = LedgerMembership(user_id=payload.user_id, department=payload.department, starts_at=at)
        db.add(row)
    row.expires_on = payload.expires_on
    _audit(
        db,
        actor,
        "membership",
        payload.department,
        user_id=payload.user_id,
        expires_on=payload.expires_on,
    )


def remove_membership(db: Session, actor: User, department: str, user_id: int) -> None:
    row = db.scalar(
        select(LedgerMembership).where(
            LedgerMembership.user_id == user_id,
            LedgerMembership.department == department,
            LedgerMembership.removed_at.is_(None),
        )
    )
    if row is None:
        raise NotFoundError("ORG_MEMBERSHIP", "This additional membership is no longer present.")
    user = db.get(User, user_id)
    at = utcnow()
    expiry = org.grant_expiry(row.expires_on)
    row.removed_at = min(at, expiry) if expiry is not None else at
    db.flush()
    if user is not None and department not in org.memberships(db, user):
        from app.services.ld_tasks import departed

        departed(db, user_id, department)
    _audit(db, actor, "membership_removed", department, user_id=user_id)


def put_member_role(db: Session, actor: User, payload: OrgMemberRoleWrite) -> None:
    roster = org.Organization.load(db)
    _require_person(roster, payload.user_id)
    if payload.department not in roster.departments[payload.user_id]:
        raise ConflictError("ORG_MEMBERSHIP", "Only current members can hold a department role.")
    if payload.designation is not None and payload.designation not in _designation_keys(roster):
        raise NotFoundError("ORG_DESIGNATION", "Choose a current designation.")
    existing = db.get(LedgerMemberRole, (payload.department, payload.user_id))
    if payload.designation is None and not payload.can_manage:
        if existing is not None:
            db.delete(existing)
    else:
        row = existing or LedgerMemberRole(department=payload.department, user_id=payload.user_id)
        row.designation = payload.designation
        row.can_manage = payload.can_manage
        row.assigned_at = utcnow()
        if existing is None:
            db.add(row)
    _audit(
        db, actor, "member_role", payload.department, **payload.model_dump(exclude={"department"})
    )


def _designation(db: Session, roster: org.Organization, name: str) -> LedgerDesignation:
    if (row := roster.designations.get(name)) is None:
        row = LedgerDesignation(
            name=name,
            level=org.designation_level(roster.designations, name),
            requires_review=False,
            review_via=[],
        )
        db.add(row)
    return row


def put_designation(db: Session, actor: User, payload: OrgDesignationWrite) -> None:
    roster = org.Organization.load(db)
    known = _designation_keys(roster)
    if payload.create and payload.name in known:
        raise ConflictError("ORG_DESIGNATION_EXISTS", "A designation already uses this name.")
    if payload.name not in known and payload.name_ar is None:
        raise ConflictError("ORG_ARABIC_NAME", "Enter an Arabic label for the new designation.")
    levels = ("employee", "supervisor", "head", "project", "director")
    if any(
        key not in known or not 0 < roster.rank(key) < levels.index(payload.level)
        for key in payload.review_via
    ):
        raise ConflictError(
            "ORG_REVIEW_ORDER",
            "Each optional reviewer must be a lower position than the destination.",
        )
    if payload.primary_user_id is not None:
        holder = _require_person(roster, payload.primary_user_id)
        if org.title(holder) != payload.name or payload.level == "employee":
            raise ConflictError(
                "ORG_REVIEWER", "Choose an eligible holder of this management position."
            )
        if payload.level == "project" and any(
            other.name != payload.name
            and other.level == "project"
            and other.primary_user_id is not None
            for other in roster.designations.values()
        ):
            raise ConflictError(
                "ORG_PROJECT_HOLDER", "Clear the previous primary Project Manager first."
            )
    row = _designation(db, roster, payload.name)
    old = row.primary_user_id or row.vacant_holder_id
    prior = old or org.office(roster, designation=payload.name)
    pinned = row.primary_user_id
    was_vacant = row.vacant_holder_id is not None
    row.name_ar = payload.name_ar
    row.level = payload.level
    row.primary_user_id = payload.primary_user_id
    row.requires_review = payload.requires_review
    row.review_via = payload.review_via
    if payload.primary_user_id is not None:
        row.vacant_holder_id = None
        if prior is not None and (prior != payload.primary_user_id or was_vacant):
            _handoff(db, prior, payload.primary_user_id)
    elif pinned is not None:
        row.vacant_holder_id = pinned
        _handoff(db, pinned, None)
    _audit(db, actor, "designation", payload.name, **payload.model_dump(exclude={"name", "create"}))


def put_direct_rule(db: Session, actor: User, payload: OrgDirectRuleWrite) -> None:
    roster = org.Organization.load(db)
    keys = _designation_keys(roster)
    if payload.sender not in keys or any(key not in keys for key in payload.recipients or []):
        raise NotFoundError("ORG_DESIGNATION", "Choose current designations for this Direct rule.")
    row = _designation(db, roster, payload.sender)
    row.direct_to = sorted(set(payload.recipients)) if payload.recipients is not None else None
    _audit(db, actor, "direct_rule", payload.sender, recipients=row.direct_to)


def put_reporting(db: Session, actor: User, payload: OrgReportingWrite) -> None:
    roster = org.Organization.load(db)
    _require_person(roster, payload.user_id)
    row = db.get(LedgerReportingLine, payload.user_id)
    if payload.supervisor_id is None:
        if row is not None:
            db.delete(row)
        roster.reporting.pop(payload.user_id, None)
    else:
        _require_person(roster, payload.supervisor_id)
        roster.reporting[payload.user_id] = payload.supervisor_id
    current: int | None = payload.user_id
    visited: set[int] = set()
    while current is not None:
        if current in visited:
            raise ConflictError("ORG_REPORTING_CYCLE", "This reporting line would create a cycle.")
        visited.add(current)
        supervisor = roster.users.get(current)
        current = roster.supervisor(supervisor)[0] if supervisor is not None else None
    if payload.supervisor_id is not None:
        if row is None:
            db.add(
                LedgerReportingLine(user_id=payload.user_id, supervisor_id=payload.supervisor_id)
            )
        else:
            row.supervisor_id = payload.supervisor_id
    _audit(db, actor, "reporting", str(payload.user_id), supervisor_id=payload.supervisor_id)


def preview(db: Session, payload: OrgRoutePreviewWrite) -> OrgRoutePreview:
    roster = org.Organization.load(db)
    sender = _require_person(roster, payload.sender_id)
    if payload.department not in roster.departments[sender.id]:
        raise ConflictError("ORG_MEMBERSHIP", "Choose a sender who is a member of this department.")
    for recipient_id in payload.recipient_ids:
        _require_person(roster, recipient_id)
        if recipient_id == sender.id:
            raise ConflictError(
                "ORG_SELF_RECIPIENT", "Choose a final recipient other than the sender."
            )
    return OrgRoutePreview(
        reviewer_ids=org.route_in(db, roster, sender, payload.department, payload.recipient_ids)
    )


def audit(db: Session, limit: int, offset: int) -> list[OrgAuditEvent]:
    return [
        OrgAuditEvent(
            id=row.id, actor=row.actor, action=row.action, target=row.entity_id, at=row.ts
        )
        for row in db.scalars(
            select(AuditLog)
            .where(AuditLog.entity_type == _AUDIT_ENTITY)
            .order_by(AuditLog.ts.desc(), AuditLog.id.desc())
            .offset(offset)
            .limit(limit)
        )
    ]
