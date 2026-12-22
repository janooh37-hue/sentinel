# backend/tests/test_permission_request_service.py
import json

import pytest
from sqlalchemy import event, select

from app.api.errors import AppError
from app.db.models import AuditLog, UserPermission
from app.services import admin_notify, perm_service
from app.services import permission_request_service as prs
from tests.conftest import make_user


def test_create_request_for_missing_cap(db_session):
    u = make_user(db_session, role="operator")
    r = prs.create_request(db_session, u, "books.approve")
    assert r.status == "pending" and r.capability == "books.approve"


def test_cannot_request_cap_already_held(db_session):
    u = make_user(db_session, role="operator")  # operators have books.view
    with pytest.raises(AppError) as ei:
        prs.create_request(db_session, u, "books.view")
    assert ei.value.code == "ALREADY_GRANTED"


def test_cannot_request_sensitive_cap(db_session):
    u = make_user(db_session, role="operator")
    with pytest.raises(AppError) as ei:
        prs.create_request(db_session, u, "users.manage")
    assert ei.value.code == "FORBIDDEN_REQUEST"
    assert ei.value.http_status == 400
    assert ei.value.message == "This permission can't be requested."


@pytest.mark.parametrize("capability", ["", "   ", "missing.capability"])
def test_unknown_request_keeps_exact_error_semantics(db_session, capability):
    u = make_user(db_session, role="operator")

    with pytest.raises(AppError) as exc_info:
        prs.create_request(db_session, u, capability)

    assert exc_info.value.code == "UNKNOWN_CAPABILITY"
    assert exc_info.value.http_status == 400
    assert exc_info.value.message == f"Unknown capability {capability!r}"


def test_duplicate_request_collapses(db_session):
    u = make_user(db_session, role="operator")
    a = prs.create_request(db_session, u, "books.approve")
    b = prs.create_request(db_session, u, "books.approve")
    assert a.id == b.id


def test_decide_permanent_grants(db_session):
    u = make_user(db_session, role="operator")
    admin = make_user(db_session, role="admin", email="a@x.ae")
    r = prs.create_request(db_session, u, "books.approve")
    prs.decide(db_session, r.id, admin=admin, decision="permanent")
    assert "books.approve" in perm_service.effective_caps(db_session, u)
    assert r.status == "granted" and r.decision == "permanent"
    audit = db_session.scalars(select(AuditLog).where(AuditLog.action == "set_permission")).one()
    assert audit.actor == (admin.display_name or admin.email)
    assert json.loads(audit.payload)["capability"] == r.capability


@pytest.mark.parametrize("decision", ["permanent", "once"])
def test_failed_decision_leaves_no_grant_or_audit(db_session, decision):
    u = make_user(db_session, role="operator")
    admin = make_user(db_session, role="admin", email="a@x.ae")
    r = prs.create_request(db_session, u, "books.approve")

    @event.listens_for(db_session, "after_flush")
    def fail_decision(session, context):
        if r in session.dirty:
            raise RuntimeError("decision failed")

    with pytest.raises(RuntimeError, match="decision failed"):
        prs.decide(db_session, r.id, admin=admin, decision=decision, window="2h")
    db_session.rollback()
    assert r.status == "pending" and r.decided_at is None
    assert db_session.get(UserPermission, (u.id, r.capability)) is None
    assert db_session.scalar(select(AuditLog).where(AuditLog.action == "set_permission")) is None


def test_decide_once_sets_expiry(db_session):
    u = make_user(db_session, role="operator")
    admin = make_user(db_session, role="admin", email="a@x.ae")
    r = prs.create_request(db_session, u, "books.approve")
    prs.decide(db_session, r.id, admin=admin, decision="once", window="2h")

    row = db_session.get(UserPermission, (u.id, "books.approve"))
    assert row.expires_at is not None


def test_decide_refuse(db_session):
    u = make_user(db_session, role="operator")
    admin = make_user(db_session, role="admin", email="a@x.ae")
    r = prs.create_request(db_session, u, "books.approve")
    prs.decide(db_session, r.id, admin=admin, decision="refused", note="not now")
    assert r.status == "refused"
    assert "books.approve" not in perm_service.effective_caps(db_session, u)


def test_rerequest_notifies_admins(db_session, monkeypatch):
    """notify_admins_new_request must fire for both initial and duplicate requests."""
    calls: list[tuple] = []

    def fake_notify(db, user, *, capability_id, entry, request_id):
        calls.append((user.id, capability_id, entry.label_en, request_id))

    monkeypatch.setattr(admin_notify, "notify_admins_new_request", fake_notify)

    u = make_user(db_session, role="operator")

    # First request — should notify once.
    a = prs.create_request(db_session, u, "books.approve")
    assert len(calls) == 1, "expected one notify call on first request"
    assert calls[0][1:3] == ("books.approve", "Approve / reject records")
    assert calls[0][3] == a.id

    # Re-request on the same (user, capability) — should notify again.
    b = prs.create_request(db_session, u, "books.approve")
    assert a.id == b.id, "re-request must collapse to the same row"
    assert len(calls) == 2, "expected a second notify call on re-request"
    assert calls[1][3] == b.id
