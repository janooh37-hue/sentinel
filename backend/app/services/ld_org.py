"""Current Ledger audiences, contact policy, and mandatory reviewer selection."""

from __future__ import annotations

from collections import defaultdict
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import UTC, date, datetime, time
from typing import NamedTuple

from sqlalchemy import ColumnElement, func, or_, select
from sqlalchemy.orm import Session, contains_eager

from app.config import get_settings
from app.core.clock import ORGANIZATION_TIMEZONE, organization_today, utcnow
from app.core.duty import SEED_UNITS
from app.core.roles import ADMIN_ROLE
from app.core.scoped_roles import SCOPED_ROLES, is_scoped_role
from app.db.ld_org import (
    LedgerDepartment,
    LedgerDepartmentMerge,
    LedgerDesignation,
    LedgerDutyRoute,
    LedgerMemberRole,
    LedgerMembership,
    LedgerMembershipFence,
    LedgerReportingLine,
)
from app.db.models import Employee, User
from app.db.workforce_models import DUTY_DEPARTURE_EVENT_TYPES, DutyAssignmentEvent
from app.schemas.employee import WORKING_STATUSES
from app.services import perm_service

_LEVELS = ("employee", "supervisor", "head", "project", "director")
_LEVEL_RANK = {name: rank for rank, name in enumerate(_LEVELS)}
_DEFAULT_LEVELS = {
    "supervisor": "supervisor",
    "مشرف": "supervisor",
    "department head": "head",
    "head of department": "head",
    "department manager": "head",
    "رئيس قسم": "head",
    "رئيس القسم": "head",
    "مدير القسم": "head",
    "project manager": "project",
    "مدير المشروع": "project",
    "director": "director",
    "المدير": "director",
    "المديرة": "director",
}
_DIRECT_LEVELS = {
    "employee": frozenset({"employee"}),
    "supervisor": frozenset({"employee", "supervisor", "head"}),
    "head": frozenset({"employee", "supervisor", "project"}),
    "project": frozenset(_LEVELS),
    "director": frozenset(_LEVELS),
}


ENDED_UNIT = "منتهي الخدمات"
_NON_DEPARTMENTS = frozenset((*SEED_UNITS, ENDED_UNIT, "مجموعة الدعم", "الدعم"))
# The roster spells these sections differently in supervisor titles. Keep the
# equivalences local to those posts: never fuzzy-match arbitrary mailbox keys.
_HEAD_SECTIONS = {
    ("فرع الأمن والحراسة", "الامن الداخلي"): "الأمن الداخلي",
    ("فرع الأمن والحراسة", "الإرساليات"): "إرساليات",
    ("شؤون النزلاء", "المتابعة"): "متابعة",
}


def is_department(key: str) -> bool:
    return bool(key.strip()) and key.strip() not in _NON_DEPARTMENTS


class Duty(NamedTuple):
    department: str | None
    unit: str | None
    post: str | None

    @classmethod
    def of(cls, employee: Employee) -> Duty:
        return cls(employee.department, employee.duty_unit, employee.duty_post)

    def section(self) -> str | None:
        # A post can encode “branch - section”. A standalone post (e.g. a
        # guard assignment) is not an audience shared by all five companies.
        branch, separator, section = " ".join((self.post or "").split()).rpartition(" - ")
        if separator and branch and section != "مسؤول وحدة":
            if section.startswith("مسؤول وحدة "):
                section = section.removeprefix("مسؤول وحدة ")
                section = _HEAD_SECTIONS.get((branch, section), section)
            else:
                section = section.removeprefix("مسؤول ")
            if is_department(section):
                return section
        department = (self.department or "").strip()
        return department if is_department(department) else None


@dataclass(slots=True)
class Policy:
    departments: dict[str, LedgerDepartment]
    duty_routes: dict[tuple[str, str], LedgerDutyRoute]
    merges: dict[str, LedgerDepartmentMerge]

    @classmethod
    def load(cls, db: Session) -> Policy:
        return cls(
            {row.key: row for row in db.scalars(select(LedgerDepartment))},
            {(row.unit, row.designation): row for row in db.scalars(select(LedgerDutyRoute))},
            {row.source: row for row in db.scalars(select(LedgerDepartmentMerge))},
        )

    def active(self, key: str) -> bool:
        department = self.departments.get(key)
        return is_department(key) and (department is None or department.active)

    def primary(self, duty: Duty) -> tuple[str | None, datetime | None]:
        unit = (duty.unit or "").strip() or (duty.department or "").strip()
        if unit == ENDED_UNIT:
            return None, None
        post = (duty.post or "").strip()
        specific = self.duty_routes.get((unit, post)) if post else None
        common = self.duty_routes.get((unit, ""))
        rule = specific if specific is not None and specific.department is not None else common
        key = (
            rule.department if rule is not None and rule.department is not None else duty.section()
        )
        # Removing a more-specific rule can send someone back to an old audience.
        retired = specific if specific is not None and specific.department is None else None
        since = _later(rule.changed_at if rule else None, retired.changed_at if retired else None)
        if key and (merge := self.merges.get(key)) is not None:
            key = merge.target
            since = _later(since, merge.merged_at)
        return (key, since) if key and self.active(key) else (None, None)

    def known_keys(self, db: Session) -> set[str]:
        duties = db.execute(
            select(Employee.department, Employee.duty_unit, Employee.duty_post)
            .where(Employee.status.in_(WORKING_STATUSES))
            .distinct()
        )
        return {key for key in self.departments if is_department(key)} | {
            key for dept, unit, post in duties if (key := self.primary(Duty(dept, unit, post))[0])
        }


def direct_owner(db: Session, user: User) -> bool:
    # Emails change and SQLite can reuse a deleted account's numeric ID.
    # Bind the account incarnation without publishing it in the directory.
    binding = get_settings().ledger_direct_owner
    return (
        bool(binding)
        and user.status == "active"
        and not user.password_change_required
        and user.role == ADMIN_ROLE
        and binding == f"{user.id}:{user.created_at.isoformat()}"
        and perm_service.has_capability(db, user, "books.routing_admin")
        and perm_service.has_capability(db, user, "books.ledger")
    )


def eligible(db: Session, user: User) -> bool:
    if user.status != "active" or user.password_change_required or is_scoped_role(user):
        return False
    employee = user.employee
    return (
        employee is not None
        and employee.status in WORKING_STATUSES
        and (employee.duty_unit or "").strip() != ENDED_UNIT
        and perm_service.has_capability(db, user, "books.ledger")
    )


def eligible_people(db: Session, predicate: ColumnElement[bool] | None = None) -> list[User]:
    stmt = (
        select(User)
        .join(User.employee)
        .options(contains_eager(User.employee))
        .where(
            Employee.status.in_(WORKING_STATUSES),
            func.trim(func.coalesce(Employee.duty_unit, "")) != ENDED_UNIT,
            User.status == "active",
            User.password_change_required.is_(False),
            User.role.not_in(SCOPED_ROLES),
        )
        .order_by(Employee.name_en, User.id)
    )
    if predicate is not None:
        stmt = stmt.where(predicate)
    return [
        user for user in db.scalars(stmt) if perm_service.has_capability(db, user, "books.ledger")
    ]


def _shares_inbox(
    db: Session,
    user: User,
    department: str,
    policy: Policy,
    definitions: dict[str, LedgerDesignation],
    role: LedgerMemberRole | None,
) -> bool:
    """Whether a member sees and works on correspondence shared with ``department``.

    Belonging to it decides where a person writes from and who reviews them; this
    decides what they read. ``books.ledger_team`` opens every department of theirs.
    Without it, the department's supervisors and managers have it from their
    position, unless an administrator denied it."""
    if perm_service.has_capability(db, user, "books.ledger_team"):
        return True
    if "books.ledger_team" in perm_service.role_default_caps_with_dynamic(db, user.role):
        return False  # Their role has it, so only a denial or an expired grant took it away.
    if role is not None:
        start = _cutoff(db, user, department, policy, at=utcnow())
        if start is not None and start > role.assigned_at:
            role = None  # Assigned during an earlier membership.
    designation = role.designation if role is not None and role.designation else title(user)
    if (role is None or not role.can_manage) and not _LEVEL_RANK[
        designation_level(definitions, designation)
    ]:
        return False
    return perm_service.get_user_overrides(db, user.id).get("books.ledger_team") != "deny"


def _designations(db: Session) -> dict[str, LedgerDesignation]:
    return {row.name: row for row in db.scalars(select(LedgerDesignation))}


def _inbox_keys(db: Session, user: User, policy: Policy, keys: list[str]) -> list[str]:
    if not keys or perm_service.has_capability(db, user, "books.ledger_team"):
        return keys
    definitions = _designations(db)
    roles = {
        row.department: row
        for row in db.scalars(select(LedgerMemberRole).where(LedgerMemberRole.user_id == user.id))
    }
    return [
        key for key in keys if _shares_inbox(db, user, key, policy, definitions, roles.get(key))
    ]


def _active_grants(today: date) -> tuple[ColumnElement[bool], ColumnElement[bool]]:
    return (
        LedgerMembership.removed_at.is_(None),
        LedgerMembership.expires_on.is_(None) | (LedgerMembership.expires_on >= today),
    )


def _member_keys(user: User, policy: Policy, grants: Iterable[LedgerMembership]) -> list[str]:
    primary = policy.primary(Duty.of(user.employee))[0] if user.employee is not None else None
    others = sorted(
        {g.department for g in grants if g.department != primary and policy.active(g.department)}
    )
    return [primary, *others] if primary is not None else others


def _member_departments(db: Session, user: User, policy: Policy) -> list[str]:
    grants = db.scalars(
        select(LedgerMembership).where(
            LedgerMembership.user_id == user.id, *_active_grants(organization_today())
        )
    )
    return _member_keys(user, policy, grants)


def memberships(db: Session, user: User) -> list[str]:
    """The departments ``user`` belongs to and writes for; see ``inbox_departments``."""
    return _member_departments(db, user, Policy.load(db)) if eligible(db, user) else []


def inbox_departments(db: Session, user: User) -> list[str]:
    """The departments whose shared correspondence ``user`` sees."""
    if not eligible(db, user):
        return []
    policy = Policy.load(db)
    return _inbox_keys(db, user, policy, _member_departments(db, user, policy))


@dataclass(slots=True)
class Organization:
    """A short-lived snapshot for one roster, directory, or routing decision."""

    policy: Policy
    users: dict[int, User]
    departments: dict[int, list[str]]
    grants: dict[tuple[int, str], LedgerMembership]
    designations: dict[str, LedgerDesignation]
    reporting: dict[int, int]
    by_employee: dict[str, list[int]]
    member_roles: dict[tuple[str, int], LedgerMemberRole]

    @classmethod
    def load(cls, db: Session) -> Organization:
        policy = Policy.load(db)
        users = {user.id: user for user in eligible_people(db)}
        grants = {
            (row.user_id, row.department): row
            for row in db.scalars(
                select(LedgerMembership).where(*_active_grants(organization_today()))
            )
            if row.user_id in users
        }
        by_user: dict[int, list[LedgerMembership]] = defaultdict(list)
        by_employee: dict[str, list[int]] = defaultdict(list)
        for row in grants.values():
            by_user[row.user_id].append(row)
        for user in users.values():
            if user.employee_id is not None:
                by_employee[user.employee_id].append(user.id)
        return cls(
            policy,
            users,
            {user.id: _member_keys(user, policy, by_user[user.id]) for user in users.values()},
            grants,
            {row.name: row for row in db.scalars(select(LedgerDesignation))},
            {row.user_id: row.supervisor_id for row in db.scalars(select(LedgerReportingLine))},
            by_employee,
            {(row.department, row.user_id): row for row in db.scalars(select(LedgerMemberRole))},
        )

    def members(self, department: str) -> list[User]:
        return [user for user in self.users.values() if department in self.departments[user.id]]

    def supervisor(self, user: User) -> tuple[int | None, bool]:
        """Return resolved account and whether a reporting line exists at all."""
        explicit = self.reporting.get(user.id)
        if explicit is not None:
            return (explicit if explicit in self.users else None), True
        employee = user.employee
        supervisor = employee.supervisor_id if employee is not None else None
        if supervisor is None:
            return None, False
        matches = self.by_employee.get(supervisor, [])
        return (matches[0] if len(matches) == 1 else None), True

    def rank(self, designation: str) -> int:
        return _LEVEL_RANK[designation_level(self.designations, designation)]

    def can_chat(self, sender: User, recipient: User) -> bool:
        if (
            sender.id == recipient.id
            or sender.id not in self.users
            or recipient.id not in self.users
        ):
            return False
        decision = _contact_rule(self.designations, title(sender), title(recipient))
        return decision if decision is not None else self.supervisor(sender)[0] == recipient.id


def title(user: User) -> str:
    employee = user.employee
    if employee is None:
        return "Employee"
    return (employee.position or "").strip() or (employee.duty_post or "").strip() or "Employee"


def designation_level(definitions: dict[str, LedgerDesignation], designation: str) -> str:
    row = definitions.get(designation)
    return row.level if row is not None else _DEFAULT_LEVELS.get(designation.casefold(), "employee")


def _contact_rule(
    definitions: dict[str, LedgerDesignation], source: str, target: str
) -> bool | None:
    row = definitions.get(source)
    if row is not None and row.direct_to is not None:
        return target in row.direct_to
    level = designation_level(definitions, source)
    if designation_level(definitions, target) in _DIRECT_LEVELS[level]:
        return True
    # None means the sender's actual reporting line decides.
    return None if level == "employee" else False


def inbox_members(db: Session, department: str) -> list[User]:
    """The people who receive and work on correspondence shared with ``department``.

    A member without its inbox (``_shares_inbox``) belongs to it and is not here."""
    policy = Policy.load(db)
    if not policy.active(department):
        return []
    grant_ids = set(
        db.scalars(
            select(LedgerMembership.user_id).where(
                LedgerMembership.department == department, *_active_grants(organization_today())
            )
        )
    )
    sources = {department} | {m.source for m in policy.merges.values() if m.target == department}
    units = {rule.unit for rule in policy.duty_routes.values() if rule.department in sources}
    # Narrow the candidates in SQL; Policy.primary remains the single authority
    # for rule precedence, section parsing, whitespace and disabled departments.
    candidates = eligible_people(
        db,
        or_(
            User.id.in_(grant_ids),
            func.trim(Employee.department).in_(sources),
            Employee.duty_post.contains("-"),
            func.trim(Employee.duty_unit).in_(units),
            func.trim(Employee.department).in_(units),
        ),
    )
    definitions = _designations(db)
    roles = {
        row.user_id: row
        for row in db.scalars(
            select(LedgerMemberRole).where(LedgerMemberRole.department == department)
        )
    }
    return [
        user
        for user in candidates
        if (
            user.id in grant_ids
            or (
                user.employee is not None
                and policy.primary(Duty.of(user.employee))[0] == department
            )
        )
        and _shares_inbox(db, user, department, policy, definitions, roles.get(user.id))
    ]


def _later(a: datetime | None, b: datetime | None) -> datetime | None:
    if a is None:
        return b
    return max(a, b) if b is not None else a


def grant_expiry(expires_on: date | None) -> datetime | None:
    if expires_on is None:
        return None
    return (
        datetime.combine(expires_on, time.max, ORGANIZATION_TIMEZONE)
        .astimezone(UTC)
        .replace(tzinfo=None)
    )


def _cutoff(
    db: Session, user: User, department: str, policy: Policy, *, at: datetime
) -> datetime | None:
    """Start of the continuously covered stint across automatic and extra membership."""
    employee = user.employee
    assert employee is not None  # callers have checked eligibility
    config = policy.departments.get(department)
    enabled_at = config.active_since if config is not None else None
    fence = db.get(LedgerMembershipFence, (user.id, department))
    spans: list[tuple[datetime | None, datetime]] = []

    def span(start: datetime | None, end: datetime) -> None:
        start = _later(start, enabled_at)
        if start is None or start <= end:
            spans.append((start, end))

    def automatic(duty: Duty, start: datetime | None, end: datetime) -> None:
        key, mapped_at = policy.primary(duty)
        if key == department:
            if fence is not None:
                # Do not infer membership before a known retention boundary.
                start = _later(start, fence.recorded_at)
            span(_later(start, mapped_at), end)

    if fence is not None:
        span(fence.starts_at, fence.recorded_at)

    events = list(
        db.scalars(
            select(DutyAssignmentEvent)
            .where(
                DutyAssignmentEvent.employee_id == employee.id,
                DutyAssignmentEvent.effective_at <= at,
            )
            .order_by(DutyAssignmentEvent.effective_at, DutyAssignmentEvent.id)
        )
    )
    if events:
        first = events[0]
        duty = Duty(first.from_department, first.from_unit, first.from_post)
        since: datetime | None = None
        for event in events:
            if event.event_type != "baseline":
                automatic(duty, since, event.effective_at)
                since = event.effective_at
            duty = (
                Duty(None, None, None)
                if event.event_type in DUTY_DEPARTURE_EVENT_TYPES
                else Duty(event.to_department, event.to_unit, event.to_post)
            )
        current = Duty.of(employee)
        if policy.primary(duty) != policy.primary(current):
            # Live placement wins if an older import left no matching journal entry.
            change = min(max(employee.updated_at, events[-1].effective_at), at)
            automatic(duty, since, change)
            since = change
        automatic(current, since, at)
    else:
        automatic(Duty.of(employee), None, at)

    for grant in db.scalars(
        select(LedgerMembership).where(
            LedgerMembership.user_id == user.id, LedgerMembership.department == department
        )
    ):
        end = min(
            t for t in (at, grant.removed_at, grant_expiry(grant.expires_on)) if t is not None
        )
        span(grant.starts_at, end)

    # Work back through overlapping sources: a grant that actually covered an
    # automatic transfer prevents a gap, but an expired and renewed grant doesn't.
    start = at
    for left, right in sorted(spans, key=lambda pair: pair[1], reverse=True):
        if right < start:
            break
        if left is None:
            return None
        start = min(start, left)
    return start


def current_stints(db: Session, user: User) -> dict[str, datetime | None]:
    """When ``user``'s reading of each shared inbox they have begins."""
    if not eligible(db, user):
        return {}
    policy = Policy.load(db)
    keys = _inbox_keys(db, user, policy, _member_departments(db, user, policy))
    at = utcnow()
    return {key: _cutoff(db, user, key, policy, at=at) for key in keys}


def started_at(db: Session, user: User, department: str) -> datetime | None:
    if not eligible(db, user):
        return None
    return _cutoff(db, user, department, Policy.load(db), at=utcnow())


def preserve_membership_cutoffs(db: Session, employee_ids: set[str]) -> None:
    """Preserve current access boundaries before deleting their duty evidence."""
    if not employee_ids:
        return
    at = utcnow()
    today = organization_today()
    policy = Policy.load(db)
    users = db.scalars(
        select(User)
        .join(User.employee)
        .options(contains_eager(User.employee))
        .where(Employee.id.in_(employee_ids), Employee.status.in_(WORKING_STATUSES))
    )
    for user in users:
        grants = db.scalars(
            select(LedgerMembership).where(
                LedgerMembership.user_id == user.id, *_active_grants(today)
            )
        )
        for department in _member_keys(user, policy, grants):
            since = _cutoff(db, user, department, policy, at=at)
            if since is not None:
                fence = db.get(LedgerMembershipFence, (user.id, department))
                if fence is None:
                    fence = LedgerMembershipFence(user_id=user.id, department=department)
                    db.add(fence)
                fence.starts_at = since
                fence.recorded_at = at


def member_role(
    db: Session, org: Organization, user: User, department: str
) -> LedgerMemberRole | None:
    if department not in org.departments.get(user.id, []):
        return None
    assignment = org.member_roles.get((department, user.id))
    if assignment is None:
        return None
    start = _cutoff(db, user, department, org.policy, at=utcnow())
    return assignment if start is None or start <= assignment.assigned_at else None


def managers(db: Session, department: str) -> set[int]:
    policy = Policy.load(db)
    if not policy.active(department):
        return set()
    assignments = list(
        db.scalars(
            select(LedgerMemberRole).where(
                LedgerMemberRole.department == department, LedgerMemberRole.can_manage.is_(True)
            )
        )
    )
    if not assignments:
        return set()
    org = Organization.load(db)
    return {
        row.user_id
        for row in assignments
        if (user := org.users.get(row.user_id)) is not None
        and member_role(db, org, user, department) is not None
    }


def can_chat(db: Session, sender: User, recipient: User) -> bool:
    if sender.id == recipient.id or not eligible(db, recipient):
        return False
    if direct_owner(db, sender):
        return True
    if not eligible(db, sender):
        return False
    source, target = title(sender), title(recipient)
    definitions = {
        row.name: row
        for row in db.scalars(
            select(LedgerDesignation).where(LedgerDesignation.name.in_((source, target)))
        )
    }
    decision = _contact_rule(definitions, source, target)
    if decision is not None:
        return decision
    explicit = db.get(LedgerReportingLine, sender.id)
    if explicit is not None:
        return explicit.supervisor_id == recipient.id
    employee = sender.employee
    if employee is None or employee.supervisor_id != recipient.employee_id:
        return False
    accounts = db.scalars(select(User).where(User.employee_id == recipient.employee_id)).unique()
    return sum(eligible(db, user) for user in accounts) == 1


def role_title(db: Session, org: Organization, user: User, department: str) -> str:
    role = member_role(db, org, user, department)
    return role.designation if role is not None and role.designation is not None else title(user)


def department_reviewer(
    db: Session, org: Organization, department: str, sender: User | None = None
) -> int | None:
    config = org.policy.departments.get(department)
    if config is not None and (
        not config.active
        or (config.primary_reviewer_id is None and config.vacant_reviewer_id is not None)
    ):
        return None
    candidates = org.members(department)
    designation = config.supervisor_designation if config is not None else None
    if config is not None and config.primary_reviewer_id is not None:
        reviewer = next(
            (user for user in candidates if user.id == config.primary_reviewer_id), None
        )
        if reviewer is None:
            return None
        actual = role_title(db, org, reviewer, department)
        if org.rank(actual) == 0 or (designation is not None and actual != designation):
            return None
        return reviewer.id
    if designation is not None and org.rank(designation) > 0:
        holders = [u.id for u in candidates if role_title(db, org, u, department) == designation]
        return holders[0] if len(holders) == 1 else None
    if sender is not None:
        supervisor, has_line = org.supervisor(sender)
        own_departments = org.departments.get(sender.id, [])
        if has_line and (not department or (own_departments and own_departments[0] == department)):
            return supervisor
    assigned = {org.supervisor(candidate)[0] for candidate in candidates}
    holders = [
        user.id
        for user in candidates
        if user.id in assigned or org.rank(role_title(db, org, user, department)) == 1
    ]
    return holders[0] if len(holders) == 1 else None


def office(
    org: Organization, *, designation: str | None = None, level: str | None = None
) -> int | None:
    def matches(key: str) -> bool:
        return key == designation if designation is not None else _LEVELS[org.rank(key)] == level

    pins = {
        d.primary_user_id
        for d in org.designations.values()
        if d.primary_user_id is not None and matches(d.name)
    }
    if len(pins) == 1:
        selected = next(iter(pins))
        holder = org.users.get(selected)
        return selected if holder is not None and matches(title(holder)) else None
    if pins or any(
        d.vacant_holder_id is not None and matches(d.name) for d in org.designations.values()
    ):
        return None
    holders = [u.id for u in org.users.values() if matches(title(u))]
    return holders[0] if len(holders) == 1 else None


def route(db: Session, sender: User, department: str, recipient_ids: list[int]) -> list[int | None]:
    """Union mandatory checkpoints; do not release around a vacant position."""
    return (
        route_in(db, Organization.load(db), sender, department, recipient_ids)
        if recipient_ids
        else []
    )


def requires_review(db: Session, sender: User, recipient_ids: list[int]) -> bool:
    """The existing Record forward action must not bypass covered destinations."""
    if not recipient_ids:
        return False
    roster = Organization.load(db)
    origin = roster.departments.get(sender.id, [])
    outside = set(recipient_ids).difference(roster.users)
    # Old Record sending has its own eligibility policy. A currently unavailable
    # Ledger account must not become a route around review if it gains access later.
    unavailable = (
        {
            user.id: user
            for user in db.scalars(
                select(User)
                .join(User.employee)
                .options(contains_eager(User.employee))
                .where(User.id.in_(outside))
            )
        }
        if outside
        else {}
    )
    return bool(
        route_in(
            db, roster, sender, origin[0] if origin else "", recipient_ids, unavailable=unavailable
        )
    )


def route_in(
    db: Session,
    org: Organization,
    sender: User,
    department: str,
    recipient_ids: list[int],
    *,
    unavailable: dict[int, User] | None = None,
) -> list[int | None]:
    source_rank = org.rank(role_title(db, org, sender, department))
    supervisor = department_reviewer(db, org, department, sender)
    supervisors = {org.supervisor(user)[0] for user in org.users.values()}
    supervisor_needed = project_needed = False
    additional: set[str] = set()
    for recipient_id in set(recipient_ids):
        recipient = org.users.get(recipient_id)
        if recipient is None and unavailable is not None:
            recipient = unavailable.get(recipient_id)
        if recipient is None or recipient_id == sender.id:
            continue
        recipient_departments = org.departments.get(recipient_id, [])
        positions = {title(recipient)}
        positions.update(role_title(db, org, recipient, key) for key in recipient_departments)
        for key in positions:
            rank = max(org.rank(key), int(recipient_id in supervisors))
            definition = org.designations.get(key)
            project_needed |= source_rank < _LEVEL_RANK["project"] < rank
            supervisor_needed |= (
                (rank > source_rank and recipient_id != supervisor)
                or (rank >= _LEVEL_RANK["supervisor"] and department not in recipient_departments)
                or (definition is not None and definition.requires_review)
            )
            if definition is not None:
                additional.update(
                    via for via in definition.review_via if source_rank < org.rank(via) < rank
                )
    steps: list[int | None] = []
    if supervisor_needed and supervisor != sender.id:
        steps.append(supervisor)
    if project_needed:
        # A configured project checkpoint and the mandatory one are one office.
        project_designations = {
            key for key in additional if org.rank(key) == _LEVEL_RANK["project"]
        }
        additional.difference_update(project_designations)
    for key in sorted(additional, key=lambda value: (org.rank(value), value)):
        steps.append(office(org, designation=key))
    if project_needed:
        steps.append(office(org, level="project"))
    # Preserve separate vacancies. An assigned person reviews a mixed route once.
    unique: list[int | None] = []
    for step in steps:
        if step is None or (step != sender.id and step not in unique):
            unique.append(step)
    return unique
