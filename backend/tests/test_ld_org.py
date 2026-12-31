"""Ledger organization witnesses use real employees, accounts and duty events."""

from datetime import timedelta

from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import delete
from sqlalchemy.orm import Session

from app.api.deps import get_current_user
from app.api.errors import install_handlers
from app.api.v1.ld_org import router
from app.config import get_settings
from app.core.clock import organization_today, utcnow
from app.db.ld_org import LedgerMemberRole
from app.db.models import Employee, User, UserPermission
from app.db.workforce_models import DutyAssignmentEvent
from app.schemas.ld_org import (
    OrgDepartmentChange,
    OrgDepartmentWrite,
    OrgDirectRuleWrite,
    OrgDutyRuleWrite,
    OrgMembershipWrite,
)
from app.services import duty_service, ld_org, ld_org_admin


def person(
    db: Session,
    number: int,
    *,
    unit: str | None = None,
    department: str | None = None,
    position: str = "Officer",
    role: str = "operator",
    status: str = "active",
) -> User:
    employee = Employee(
        id=f"G{number}",
        name_en=f"Ledger Employee {number}",
        name_ar=f"موظف {number}",
        duty_unit=unit,
        department=department,
        position=position,
    )
    user = User(
        email=f"org{number}@example.test",
        password_hash="test",
        employee=employee,
        role=role,
        status=status,
    )
    db.add(user)
    db.flush()
    return user


def test_supervisors_join_their_section_without_merging_unrelated_mailboxes(db_session):
    db = db_session
    for index, (branch, staff, head) in enumerate(
        [
            ("فرع الأمن والحراسة", "الأمن الداخلي", "الامن الداخلي"),
            ("فرع الأمن والحراسة", "إرساليات", "الإرساليات"),
            ("شؤون النزلاء", "متابعة", "المتابعة"),
        ]
    ):
        member = person(db, 820 + index, unit="الدوام الرسمي")
        supervisor = person(db, 830 + index, unit="الدوام الرسمي")
        outsider = person(db, 840 + index, department=head)
        member.employee.duty_post = f"{branch} - {staff}"
        supervisor.employee.duty_post = f"{branch} - مسؤول وحدة  {head}"
        db.flush()
        assert {u.id for u in ld_org.inbox_members(db, staff)} == {member.id, supervisor.id}
        assert ld_org.memberships(db, outsider) == [head]


def test_department_is_the_section_not_a_company_or_a_support_pool(db_session):
    db = db_session
    finance = person(db, 810, unit="الدوام الرسمي", role="admin")
    finance.employee.duty_post = "فرع الخدمات العامة - الشؤون المالية"
    finance.employee.department = "الخدمات العامة"
    nurse = person(db, 811, unit="الدوام الرسمي")
    nurse.employee.duty_post = "شؤون النزلاء  -  العيادة"
    supervisor = person(db, 812, unit="الدوام الرسمي")
    supervisor.employee.duty_post = "شؤون النزلاء - مسؤول وحدة العيادة"
    guard = person(db, 813, unit="السرية الأولى")
    guard.employee.duty_post = "تفتيش"
    guard.employee.department = "الأمن الداخلي"
    backup = person(db, 814, unit="مجموعة الدعم")
    backup.employee.duty_post = "دعم 1"
    ended = person(db, 815, unit="منتهي الخدمات")
    ended.employee.department = "العيادة"
    other = person(db, 816, unit="السرية الثانية")
    other.employee.duty_post = "تفتيش"
    db.flush()

    directory = ld_org_admin.directory(db, finance)
    assert directory.mine == ["الشؤون المالية"]
    assert set(directory.departments) == {"الشؤون المالية", "العيادة", "الأمن الداخلي"}
    assert ld_org.memberships(db, guard) == ["الأمن الداخلي"]
    assert not ld_org.memberships(db, other)
    assert not ld_org.memberships(db, ended)
    assert not ld_org.memberships(db, backup)
    assert {u.id for u in ld_org.inbox_members(db, "العيادة")} == {nurse.id, supervisor.id}
    assert not ld_org.inbox_members(db, "الدوام الرسمي")
    ld_org_admin.put_membership(
        db, finance, OrgMembershipWrite(department="العيادة", user_id=backup.id, expires_on=None)
    )
    db.flush()
    assert ld_org.memberships(db, backup) == ["العيادة"]
    rule = OrgDutyRuleWrite(
        unit="الدوام الرسمي", designation=nurse.employee.duty_post, department="الشؤون المالية"
    )
    ld_org_admin.put_duty_rule(db, finance, rule)
    db.flush()
    assert {u.id for u in ld_org.inbox_members(db, "الشؤون المالية")} == {finance.id, nurse.id}
    ld_org_admin.put_duty_rule(db, finance, rule.model_copy(update={"department": None}))
    db.flush()
    assert ld_org.memberships(db, nurse) == ["العيادة"]
    assert ld_org.started_at(db, nurse, "العيادة") is not None


def test_department_consolidation_follows_future_posts_not_additional_grants(db_session):
    db = db_session
    admin = person(db, 940, role="admin", department="Finance")
    clerk = person(db, 941, department="Payroll")
    support = person(db, 942, unit="مجموعة الدعم")
    ld_org_admin.put_membership(
        db, admin, OrgMembershipWrite(department="Payroll", user_id=support.id, expires_on=None)
    )
    db.flush()
    request = OrgDepartmentChange(
        key="Payroll",
        action="merge",
        target="Finance",
        primary_ids=[clerk.id],
        additional_ids=[support.id],
    )
    ld_org_admin.change_department(db, admin, request)
    db.commit()
    new = person(db, 943, unit="الدوام الرسمي")
    new.employee.duty_post = "Accounts - Payroll"
    db.flush()
    assert ld_org_admin.directory(db, clerk).mine == ["Finance"]
    assert ld_org_admin.directory(db, new).departments == ["Finance"]
    assert {u.id for u in ld_org.inbox_members(db, "Finance")} == {admin.id, clerk.id, new.id}
    assert not ld_org.inbox_members(db, "Payroll")
    assert not ld_org.memberships(db, support)
    assert clerk.employee.department == "Payroll"
    assert ld_org.started_at(db, clerk, "Finance") is not None
    assert ld_org.started_at(db, admin, "Finance") is None
    ld_org_admin.change_department(
        db,
        admin,
        OrgDepartmentChange(
            key="Payroll", action="restore", target="Finance", primary_ids=[], additional_ids=[]
        ),
    )
    db.commit()
    assert {u.id for u in ld_org.inbox_members(db, "Payroll")} == {clerk.id, new.id, support.id}
    assert ld_org.memberships(db, clerk) == ["Payroll"]
    assert ld_org.started_at(db, clerk, "Payroll") is not None
    assert ld_org.inbox_members(db, "Finance") == [admin]


def test_removing_redundant_post_override_keeps_merged_inbox_access(db_session):
    db = db_session
    admin = person(db, 950, department="Finance", role="admin")
    clerk = person(db, 951, unit="Offices", department="Payroll")
    clerk.employee.duty_post = "Clerk"
    db.flush()
    ld_org_admin.put_duty_rule(
        db, admin, OrgDutyRuleWrite(unit="Offices", designation=None, department="Payroll")
    )
    ld_org_admin.change_department(
        db,
        admin,
        OrgDepartmentChange(
            key="Payroll",
            action="merge",
            target="Finance",
            primary_ids=[clerk.id],
            additional_ids=[],
        ),
    )
    cutoff = ld_org.started_at(db, clerk, "Finance")
    assert cutoff is not None
    for destination in ("Finance", None):
        ld_org_admin.put_duty_rule(
            db, admin, OrgDutyRuleWrite(unit="Offices", designation="Clerk", department=destination)
        )
        assert ld_org.current_stints(db, clerk) == {"Finance": cutoff}


def test_only_bound_account_can_start_direct_across_levels(db_session, monkeypatch):
    db = db_session
    owner = person(db, 771, role="admin")
    other_admin = person(db, 772, role="admin")
    director = person(db, 773, position="Director")
    disabled = person(db, 774, status="disabled")
    monkeypatch.setattr(
        get_settings(), "ledger_direct_owner", f"{owner.id}:{owner.created_at.isoformat()}"
    )
    for sender in (owner, other_admin):
        directory = ld_org_admin.directory(db, sender)
        assert directory.admin
        assert directory.direct_oversight is (sender is owner)
        assert (director.id in directory.chat_ids) is (sender is owner)
        assert ld_org.can_chat(db, sender, director) is (sender is owner)
        assert sender.id not in directory.chat_ids
        assert disabled.id not in directory.chat_ids
        assert not ld_org.can_chat(db, sender, disabled)
    owner.employee = None
    db.flush()
    assert director.id in ld_org_admin.directory(db, owner).chat_ids
    assert ld_org.can_chat(db, owner, director)
    owner.password_change_required = True
    assert not ld_org.can_chat(db, owner, director)
    assert not ld_org_admin.directory(db, owner).direct_oversight


def test_directory_hides_unusable_accounts_and_matches_directional_contact_rule(
    db_session: Session,
) -> None:
    db = db_session
    employee = person(db, 100, department="Clinic")
    peer = person(db, 101)
    supervisor = person(db, 102, department="Finance", position="Supervisor")
    unrelated = person(db, 103, department="Clinic", position="Supervisor")
    scoped = person(db, 104, department="Clinic", role="fleet_reporter")
    disabled = person(db, 105, department="Clinic", status="disabled")
    denied = person(db, 106, department="Clinic")
    unlinked = User(
        email="org-none@example.test", password_hash="test", role="operator", status="active"
    )
    db.add(unlinked)
    db.add(UserPermission(user_id=denied.id, capability="books.ledger", effect="deny"))
    employee.employee.supervisor_id = supervisor.employee_id
    db.flush()

    directory = ld_org_admin.directory(db, employee)
    assert {item.id for item in directory.people} == {peer.id, supervisor.id, unrelated.id}
    assert set(directory.chat_ids) == {peer.id, supervisor.id}
    assert {
        candidate.id
        for candidate in (peer, supervisor, unrelated, scoped, disabled, denied, unlinked)
        if ld_org.can_chat(db, employee, candidate)
    } == set(directory.chat_ids)
    assert ld_org.can_chat(db, peer, employee)
    assert not ld_org.memberships(db, peer)

    ld_org_admin.put_direct_rule(
        db, employee, OrgDirectRuleWrite(sender="Officer", recipients=["Supervisor"])
    )
    db.flush()
    assert set(ld_org_admin.directory(db, employee).chat_ids) == {supervisor.id, unrelated.id}
    assert not ld_org.can_chat(db, employee, peer)
    assert ld_org.can_chat(db, supervisor, employee)


def test_mixed_route_uses_origin_department_and_never_skips_a_vacant_office(
    db_session: Session,
) -> None:
    db = db_session
    sender = person(db, 200, department="Finance")
    finance_supervisor = person(db, 201, department="Finance", position="Supervisor")
    clinic_supervisor = person(db, 202, department="Clinic", position="Supervisor")
    second_holder = person(db, 203, department="Clinic", position="Supervisor")
    project_manager = person(db, 204, position="Project Manager")
    director = person(db, 205, position="Director")
    admin = person(db, 206, role="admin")
    sender.employee.supervisor_id = finance_supervisor.employee_id
    ld_org_admin.put_membership(
        db, admin, OrgMembershipWrite(department="Clinic", user_id=sender.id, expires_on=None)
    )
    db.flush()

    assert ld_org.memberships(db, sender) == ["Finance", "Clinic"]
    assert ld_org.route(db, sender, "Finance", [project_manager.id]) == [finance_supervisor.id]
    assert ld_org.route(db, sender, "Clinic", [director.id, project_manager.id]) == [
        None,
        project_manager.id,
    ]

    ld_org_admin.put_department(
        db,
        admin,
        OrgDepartmentWrite(
            key="Clinic",
            name_en="Clinic",
            name_ar="العيادة",
            active=True,
            supervisor_designation="Supervisor",
            primary_reviewer_id=clinic_supervisor.id,
        ),
    )
    db.flush()
    assert ld_org.route(
        db, sender, "Clinic", [director.id, clinic_supervisor.id, project_manager.id]
    ) == [clinic_supervisor.id, project_manager.id]
    project_manager.status = "disabled"
    db.flush()
    assert ld_org.route(db, sender, "Clinic", [director.id]) == [clinic_supervisor.id, None]
    assert second_holder.id not in ld_org.route(db, sender, "Clinic", [director.id])


def test_returning_to_a_department_does_not_recover_old_access_or_manager_authority(
    db_session: Session,
) -> None:
    db = db_session
    worker = person(db, 300, department="Finance")
    admin = person(db, 301, role="admin")
    employee = worker.employee
    assert employee is not None
    left = utcnow() - timedelta(days=2)
    returned = utcnow() - timedelta(days=1)
    db.add(
        LedgerMemberRole(
            department="Finance",
            user_id=worker.id,
            can_manage=True,
            assigned_at=left - timedelta(days=1),
        )
    )
    db.flush()
    assert worker.id in ld_org.managers(db, "Finance")
    duty_service.record_manual_assignment_change(
        db,
        employee=employee,
        to_department="Clinic",
        to_unit=None,
        to_post=None,
        actor_user_id=admin.id,
        effective_at=left,
    )
    employee.department = "Clinic"
    db.flush()
    assert ld_org.memberships(db, worker) == ["Clinic"]
    duty_service.record_manual_assignment_change(
        db,
        employee=employee,
        to_department="Finance",
        to_unit=None,
        to_post=None,
        actor_user_id=admin.id,
        effective_at=returned,
    )
    employee.department = "Finance"
    db.flush()

    assert ld_org.started_at(db, worker, "Finance") == returned
    assert worker.id not in ld_org.managers(db, "Finance")

    ld_org.preserve_membership_cutoffs(db, {employee.id})
    db.execute(delete(DutyAssignmentEvent).where(DutyAssignmentEvent.employee_id == employee.id))
    db.flush()

    assert ld_org.started_at(db, worker, "Finance") == returned
    assert worker.id not in ld_org.managers(db, "Finance")


def test_separate_membership_expires_after_its_calendar_day_and_renewal_starts_clean(
    db_session: Session, monkeypatch
) -> None:
    db = db_session
    worker = person(db, 400, department="Finance")
    clinic_employee = person(db, 401, department="Clinic")
    today = organization_today()
    current = utcnow()
    ld_org_admin.put_membership(
        db, worker, OrgMembershipWrite(department="Clinic", user_id=worker.id, expires_on=today)
    )
    db.flush()
    assert {user.id for user in ld_org.inbox_members(db, "Clinic")} == {
        worker.id,
        clinic_employee.id,
    }
    first_start = ld_org.started_at(db, worker, "Clinic")
    assert first_start is not None

    tomorrow = today + timedelta(days=1)
    later = current + timedelta(days=1)
    monkeypatch.setattr(ld_org, "organization_today", lambda: tomorrow)
    monkeypatch.setattr(ld_org, "utcnow", lambda: later)
    monkeypatch.setattr(ld_org_admin, "organization_today", lambda: tomorrow)
    monkeypatch.setattr(ld_org_admin, "utcnow", lambda: later)
    assert ld_org.memberships(db, worker) == ["Finance"]
    assert {user.id for user in ld_org.inbox_members(db, "Clinic")} == {clinic_employee.id}

    ld_org_admin.put_membership(
        db, worker, OrgMembershipWrite(department="Clinic", user_id=worker.id, expires_on=None)
    )
    db.flush()
    assert ld_org.started_at(db, worker, "Clinic") == later


def test_record_guard_distinguishes_covered_destinations_without_sender_assignment(
    db_session: Session,
) -> None:
    db = db_session
    sender = User(
        email="legacy-org@example.test", password_hash="test", role="operator", status="active"
    )
    db.add(sender)
    ordinary = person(db, 500, department="Finance")
    director = person(db, 501, position="Director")
    db.add(UserPermission(user_id=director.id, capability="books.ledger", effect="deny"))
    db.flush()
    assert not ld_org.eligible(db, director)
    assert not ld_org.requires_review(db, sender, [ordinary.id])
    assert ld_org.requires_review(db, sender, [ordinary.id, director.id])


def test_organization_policy_is_only_mutable_with_routing_admin_capability(api_db: Session) -> None:
    db = api_db
    operator = person(db, 600, department="Finance")
    admin = person(db, 601, role="admin")
    colleague = person(db, 602, department="Finance")
    db.commit()
    app = FastAPI()
    install_handlers(app)
    app.include_router(router)
    app.dependency_overrides[get_current_user] = lambda: operator
    body = {"sender": "Officer", "recipients": []}
    with TestClient(app) as client:
        response = client.get("/book-post/org/directory")
        assert response.status_code == 200
        assert colleague.id in response.json()["chat_ids"]
        assert response.json()["assignment_alerts"] is None
        assert client.get("/book-post/org/admin").status_code == 403
        status = "/book-post/org/department-status"
        merge = {
            "key": "Finance",
            "action": "merge",
            "target": "Accounts",
            "primary_ids": [],
            "additional_ids": [],
        }
        assert client.put(status, json=merge).status_code == 403
        assert client.put("/book-post/org/direct-rules", json=body).status_code == 403

        app.dependency_overrides[get_current_user] = lambda: admin
        assert client.put("/book-post/org/direct-rules", json=body).status_code == 204
        for name in ("مجموعة الدعم", "الدعم", "منتهي الخدمات", "السرية الأولى", "الدوام الرسمي"):
            rejected = client.put(
                "/book-post/org/departments",
                json={
                    "key": "New department",
                    "name_en": "New department",
                    "name_ar": name,
                    "active": True,
                    "supervisor_designation": None,
                    "primary_reviewer_id": None,
                    "create": True,
                },
            )
            assert rejected.status_code == 409
            assert rejected.json()["error"]["code"] == "ORG_NOT_DEPARTMENT"
        assert client.get("/book-post/org/admin").status_code == 200
        endpoint = "/book-post/org/departments"
        group = {
            "key": "Accounts",
            "name_en": "Accounts",
            "name_ar": "الحسابات",
            "active": True,
            "supervisor_designation": None,
            "primary_reviewer_id": None,
            "create": True,
        }
        assert client.put(endpoint, json=group).status_code == 204
        renamed = {
            **group,
            "create": False,
            "name_en": "Accounting",
            "name_ar": "المحاسبة",
            "rename_only": True,
        }
        assert client.put(endpoint, json=renamed).status_code == 204
        directory = client.get("/book-post/org/directory").json()
        assert directory["department_names"]["Accounts"] == "Accounting"
        assert directory["department_labels"]["Accounts"] == "المحاسبة"
        for changes in ({"name_en": "finance"}, {"name_ar": "المحاسبة", "key": "Finance"}):
            assert client.put(endpoint, json={**renamed, **changes}).status_code == 409
        assert (
            client.put(status, json=merge).status_code == 409
        )  # roster changed since confirmation
        merge["primary_ids"] = [operator.id, colleague.id]
        for target in ("Finance", "Missing"):
            assert client.put(status, json={**merge, "target": target}).status_code in (404, 409)
        assert client.put(status, json=merge).status_code == 204
        assert client.get("/book-post/org/directory").json()["departments"] == ["Accounts"]
        assert (
            client.put(
                status, json={**merge, "action": "remove", "key": "Accounts", "target": None}
            ).status_code
            == 409
        )
        restore = {**merge, "action": "restore", "primary_ids": []}
        assert client.put(status, json=restore).status_code == 204
        remove = {**restore, "key": "Accounts", "action": "remove", "target": None}
        assert client.put(status, json=remove).status_code == 204
        assert client.put(endpoint, json=renamed).status_code == 409
        assert client.get("/book-post/org/directory").json()["departments"] == ["Finance"]
        assert client.put(status, json={**remove, "action": "restore"}).status_code == 204
        assert (
            client.get("/book-post/org/directory").json()["department_labels"]["Accounts"]
            == "المحاسبة"
        )
        app.dependency_overrides[get_current_user] = lambda: operator
        assert client.get("/book-post/org/directory").json()["chat_ids"] == []
