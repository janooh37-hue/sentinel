"""Permissions chosen while an account is created or approved."""

from __future__ import annotations

import json

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select

from app.api.deps import get_current_user
from app.db.models import AuditLog, User, UserPermission
from app.db.session import get_db
from app.main import create_app
from app.services import perm_service


@pytest.fixture()
def admin_client(api_db):
    perm_service.seed_role_defaults(api_db)
    admin = User(email="admin@example.test", password_hash="x", role="admin", status="active")
    api_db.add(admin)
    api_db.commit()
    app = create_app()
    app.dependency_overrides[get_db] = lambda: api_db
    app.dependency_overrides[get_current_user] = lambda: admin
    return TestClient(app)


def _create(client, **body):
    return client.post(
        "/api/v1/auth/users",
        json={"email": "new@example.test", "employee_id": None, "role": "operator", **body},
    )


def test_account_starts_with_the_chosen_permissions(api_db, admin_client):
    response = _create(
        admin_client,
        permissions=[
            {"capability": "books.view", "effect": "deny"},
            {"capability": "ledger.view", "effect": "deny"},
            {"capability": "books.create", "effect": "grant"},
        ],
    )
    assert response.status_code == 201, response.text
    user_id = response.json()["user"]["id"]
    read = admin_client.get(f"/api/v1/auth/users/{user_id}/permissions").json()
    assert "books.ledger" in read["effective"]
    assert "books.create" in read["effective"]
    assert not {"books.view", "ledger.view"} & set(read["effective"])
    logged = api_db.scalars(select(AuditLog).where(AuditLog.action == "set_permission")).all()
    assert len(logged) == 3


@pytest.mark.parametrize(
    ("role", "permission"),
    [
        ("operator", {"capability": "users.manage", "effect": "grant"}),
        ("operator", {"capability": "no.such", "effect": "deny"}),
        ("fleet_reporter", {"capability": "ledger.view", "effect": "grant"}),
        ("admin", {"capability": "books.view", "effect": "deny"}),
    ],
)
def test_refused_permission_creates_no_account(api_db, admin_client, role, permission):
    response = _create(admin_client, role=role, permissions=[permission])
    assert response.status_code in (400, 403), response.text
    api_db.rollback()
    assert api_db.scalar(select(User).where(User.email == "new@example.test")) is None


def test_approval_replaces_earlier_overrides(api_db, admin_client):
    pending = User(email="p@example.test", password_hash="x", role="operator", status="pending")
    api_db.add(pending)
    api_db.flush()
    api_db.add(UserPermission(user_id=pending.id, capability="books.approve", effect="grant"))
    api_db.commit()
    response = admin_client.post(
        f"/api/v1/auth/users/{pending.id}/approve",
        json={
            "role": "operator",
            "employee_id": None,
            "permissions": [{"capability": "books.view", "effect": "deny"}],
        },
    )
    assert response.status_code == 200, response.text
    assert perm_service.get_user_overrides(api_db, pending.id) == {"books.view": "deny"}
    logged = api_db.scalars(select(AuditLog).where(AuditLog.action == "set_permission")).all()
    assert {
        (item["capability"], item["effect"]) for item in (json.loads(row.payload) for row in logged)
    } == {
        ("books.approve", "default"),
        ("books.view", "deny"),
    }


def test_role_starting_point_reports_the_scoped_ceiling(admin_client):
    operator = admin_client.get("/api/v1/auth/roles/operator/permissions").json()
    assert "books.ledger" in operator["role_defaults"]
    assert operator["ceiling"] is None
    fleet = admin_client.get("/api/v1/auth/roles/fleet_reporter/permissions").json()
    assert set(fleet["role_defaults"]) <= set(fleet["ceiling"])
    assert "books.ledger" not in fleet["ceiling"]
