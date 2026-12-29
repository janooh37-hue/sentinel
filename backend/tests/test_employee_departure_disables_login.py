"""A Resigned/Terminated employee's linked login is disabled in the same transaction.

Covers every status writer (manual update, scheduled flip, resignation letter,
Transferred cross-over) plus the restore and rollback boundaries.
"""

from __future__ import annotations

import json
import logging
from datetime import date, timedelta

import pytest
from sqlalchemy import select

from app.db.models import AuditLog, AuthSession, Employee, PushSubscription, User
from app.schemas.employee import EmployeeUpdate
from app.services import auth_service, duty_service, employee_service
from app.services.document_service import _record_pending_resignation

TODAY = date.today()


def _employee(db, employee_id: str = "G9501", **kw) -> Employee:
    kw.setdefault("status", "Active")
    row = Employee(id=employee_id, name_en=f"Emp {employee_id}", **kw)
    db.add(row)
    db.commit()
    return row


def _user(
    db,
    employee_id: str = "G9501",
    *,
    email: str = "leaver@test.ae",
    role: str = "operator",
    status: str = "active",
) -> User:
    user = User(
        email=email,
        password_hash="x",
        role=role,
        status=status,
        employee_id=employee_id,
    )
    db.add(user)
    db.commit()
    return user


def _attach_session_and_push(db, user: User) -> tuple[str, PushSubscription]:
    token = auth_service.start_session(db, user)
    sub = PushSubscription(
        user_id=user.id,
        endpoint="https://fcm.googleapis.com/fcm/send/leaver-test",
        p256dh="p256dh",
        auth="auth",
        locale="en",
    )
    db.add(sub)
    db.commit()
    return token, sub


def _audit_actions(db) -> list[str]:
    return list(db.scalars(select(AuditLog.action).order_by(AuditLog.id)))


def test_immediate_resign_disables_login(db_session):
    _employee(db_session)
    user = _user(db_session)
    token, sub = _attach_session_and_push(db_session, user)

    employee_service.update_employee(
        db_session,
        "G9501",
        EmployeeUpdate(status="Resigned", end_date=TODAY),
        actor_user_id=None,
    )

    db_session.refresh(user)
    assert user.status == "disabled"
    assert user.locked_at is None
    assert auth_service.resolve_session(db_session, token) is None
    assert db_session.scalar(select(AuthSession).where(AuthSession.user_id == user.id)).revoked
    assert db_session.get(PushSubscription, sub.id) is None
    assert _audit_actions(db_session) == ["disable"]


def test_immediate_terminate_disables_login(db_session):
    _employee(db_session)
    user = _user(db_session)

    employee_service.update_employee(
        db_session,
        "G9501",
        EmployeeUpdate(status="Terminated", end_date=TODAY),
    )

    db_session.refresh(user)
    assert user.status == "disabled"


def test_locked_login_is_disabled_and_unlocked(db_session):
    _employee(db_session)
    user = _user(db_session, status="locked")
    user.locked_at = auth_service._utcnow()
    db_session.commit()

    employee_service.update_employee(
        db_session, "G9501", EmployeeUpdate(status="Terminated", end_date=TODAY)
    )

    db_session.refresh(user)
    assert user.status == "disabled"
    assert user.locked_at is None


def test_pending_login_is_left_pending(db_session):
    _employee(db_session)
    user = _user(db_session, status="pending")

    employee_service.update_employee(
        db_session, "G9501", EmployeeUpdate(status="Resigned", end_date=TODAY)
    )

    db_session.refresh(user)
    assert user.status == "pending"
    assert _audit_actions(db_session) == []


def test_scheduled_departure_disables_only_on_the_flip_day(db_session):
    _employee(db_session)
    user = _user(db_session)
    due = TODAY + timedelta(days=10)

    employee_service.update_employee(
        db_session,
        "G9501",
        EmployeeUpdate(status="Resigned", end_date=due),
    )
    db_session.refresh(user)
    assert user.status == "active", "notice period login stays usable"

    assert employee_service.apply_due_departures(db_session, today=due - timedelta(days=1)) == []
    db_session.refresh(user)
    assert user.status == "active"

    moved = employee_service.apply_due_departures(db_session, today=due)
    assert [row.id for row in moved] == ["G9501"]
    db_session.refresh(user)
    assert user.status == "disabled"


def test_resignation_letter_today_disables_login(db_session):
    emp = _employee(db_session)
    user = _user(db_session)

    _record_pending_resignation(db_session, emp, {"resignation_date": TODAY.isoformat()})
    db_session.commit()

    db_session.refresh(user)
    assert emp.status == "Resigned"
    assert user.status == "disabled"


def test_transferred_does_not_disable_login(db_session):
    _employee(db_session)
    user = _user(db_session)

    employee_service.update_employee(
        db_session,
        "G9501",
        EmployeeUpdate(status="Transferred", end_date=TODAY, transfer_site="Abu Dhabi"),
    )

    db_session.refresh(user)
    assert user.status == "active"


def test_transferred_to_resigned_disables_login(db_session):
    emp = _employee(
        db_session,
        status="Transferred",
        end_date=TODAY,
        transfer_site="Abu Dhabi",
        duty_unit=None,
        duty_post=None,
    )
    assert emp.status == "Transferred"
    user = _user(db_session)

    employee_service.update_employee(
        db_session,
        "G9501",
        EmployeeUpdate(status="Resigned", end_date=TODAY),
    )

    db_session.refresh(user)
    assert user.status == "disabled"


def test_return_to_active_does_not_reenable_login(db_session):
    _employee(db_session)
    user = _user(db_session)

    employee_service.update_employee(
        db_session, "G9501", EmployeeUpdate(status="Resigned", end_date=TODAY)
    )
    db_session.refresh(user)
    assert user.status == "disabled"

    employee_service.update_employee(db_session, "G9501", EmployeeUpdate(status="Active"))
    db_session.refresh(user)
    assert user.status == "disabled"


def test_restored_login_survives_later_unrelated_edit(db_session):
    _employee(db_session)
    user = _user(db_session)
    employee_service.update_employee(
        db_session, "G9501", EmployeeUpdate(status="Resigned", end_date=TODAY)
    )
    db_session.refresh(user)
    assert user.status == "disabled"

    auth_service.set_status(db_session, user.id, "active")
    db_session.refresh(user)
    assert user.status == "active"

    employee_service.update_employee(db_session, "G9501", EmployeeUpdate(department="Operations"))

    db_session.refresh(user)
    assert user.status == "active"


def test_last_active_admin_keeps_login_and_is_audited(db_session, caplog):
    _employee(db_session)
    admin = _user(db_session, role="admin")
    token, _ = _attach_session_and_push(db_session, admin)

    with caplog.at_level(logging.WARNING):
        employee_service.update_employee(
            db_session, "G9501", EmployeeUpdate(status="Resigned", end_date=TODAY)
        )

    db_session.refresh(admin)
    assert db_session.get(Employee, "G9501").status == "Resigned"
    assert admin.status == "active"
    assert auth_service.resolve_session(db_session, token) is admin
    skipped = db_session.scalars(select(AuditLog).where(AuditLog.action == "disable_skipped")).one()
    assert json.loads(skipped.payload or "{}")["reason"] == "last_active_admin"
    assert any("last active admin" in rec.message for rec in caplog.records)


def test_batch_flip_leaves_one_admin_active(db_session):
    for number in ("G9502", "G9503"):
        _employee(
            db_session,
            number,
            end_date=TODAY,
            pending_status="Resigned",
        )
        _user(db_session, number, email=f"{number}@test.ae", role="admin")

    moved = employee_service.apply_due_departures(db_session, today=TODAY)
    assert {row.id for row in moved} == {"G9502", "G9503"}

    statuses = sorted(
        db_session.scalars(select(User.status).where(User.employee_id.in_(("G9502", "G9503"))))
    )
    assert statuses == ["active", "disabled"]
    assert auth_service.count_active_admins(db_session) == 1
    assert "disable_skipped" in _audit_actions(db_session)


def test_rollback_of_employee_change_leaves_login_active(db_session, monkeypatch):
    _employee(db_session)
    user = _user(db_session)
    token, sub = _attach_session_and_push(db_session, user)

    original = duty_service.apply_status_change

    def stage_then_fail(*args, **kwargs):
        original(*args, **kwargs)
        raise RuntimeError("boom before commit")

    monkeypatch.setattr(duty_service, "apply_status_change", stage_then_fail)

    with pytest.raises(RuntimeError, match="boom before commit"):
        employee_service.update_employee(
            db_session, "G9501", EmployeeUpdate(status="Resigned", end_date=TODAY)
        )
    db_session.rollback()

    assert db_session.get(Employee, "G9501").status == "Active"
    db_session.refresh(user)
    assert user.status == "active"
    assert auth_service.resolve_session(db_session, token) is user
    assert db_session.get(PushSubscription, sub.id) is not None
    assert _audit_actions(db_session) == []
