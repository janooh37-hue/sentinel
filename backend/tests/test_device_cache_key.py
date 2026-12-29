"""The key of the encrypted on-device copy lives and dies with the session."""

from __future__ import annotations

from collections.abc import Iterator

import pytest
from fastapi.testclient import TestClient
from sqlalchemy.orm import Session

from app.core import security
from app.db.models import User, UserPermission
from app.db.session import get_db
from app.main import create_app
from app.services import auth_service
from tests.conftest import make_user

ME = "/api/v1/auth/me"


@pytest.fixture
def client(api_db: Session) -> Iterator[TestClient]:
    app = create_app()
    app.dependency_overrides[get_db] = lambda: api_db
    yield TestClient(app)


def _key(client: TestClient, db: Session, user: User, token: str) -> str:
    db.expire_all()
    user._effective_caps_cache = None
    response = client.get(ME, cookies={"gssg_session": token})
    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    key = response.json()["device_cache_key"]
    assert len(bytes.fromhex(key)) == 32
    return key


def test_key_is_stable_within_a_session_and_differs_between_sessions(client, api_db) -> None:
    user = make_user(api_db, email="key@test.ae")
    first = auth_service.start_session(api_db, user)
    second = auth_service.start_session(api_db, user)

    key = _key(client, api_db, user, first)

    assert _key(client, api_db, user, first) == key
    assert _key(client, api_db, user, second) != key


def test_password_and_capability_changes_replace_the_key(client, api_db) -> None:
    user = make_user(api_db, email="key@test.ae", role="operator")
    token = auth_service.start_session(api_db, user)
    before = _key(client, api_db, user, token)

    api_db.add(UserPermission(user_id=user.id, capability="books.view", effect="deny"))
    api_db.commit()
    narrowed = _key(client, api_db, user, token)
    assert narrowed != before

    user.password_hash = security.hash_password("Another-Secret-1")
    api_db.commit()
    assert _key(client, api_db, user, token) != narrowed


def test_a_signed_out_session_gets_no_key(client, api_db) -> None:
    user = make_user(api_db, email="key@test.ae")
    token = auth_service.start_session(api_db, user)
    auth_service.revoke_session(api_db, token)

    assert client.get(ME, cookies={"gssg_session": token}).status_code == 401


def test_login_gives_the_key_me_gives(client, api_db) -> None:
    user = make_user(api_db, email="key@test.ae")
    user.password_hash = security.hash_password("Some-Secret-1")
    api_db.commit()

    response = client.post(
        "/api/v1/auth/login", json={"email": "key@test.ae", "password": "Some-Secret-1"}
    )

    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    token = response.cookies["gssg_session"]
    assert response.json()["device_cache_key"] == _key(client, api_db, user, token)
