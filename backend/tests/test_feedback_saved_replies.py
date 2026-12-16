"""Saved text belongs to the feedback inbox, never to a submitter."""

from fastapi.testclient import TestClient
from sqlalchemy.orm import Session

from app.api.deps import get_optional_user
from app.db.session import get_db
from app.main import create_app
from tests.conftest import make_user


def test_saved_replies_are_bilingual_and_manager_only(api_db: Session) -> None:
    app = create_app()
    admin = make_user(api_db, role="admin", email="owner@example.test")
    staff = make_user(api_db, role="operator", email="staff@example.test")
    app.dependency_overrides[get_db] = lambda: api_db
    app.dependency_overrides[get_optional_user] = lambda: admin
    client = TestClient(app)
    path = "/api/v1/feedback/saved-replies"
    reply = {"title": "Follow up", "body_en": "Which screen?", "body_ar": "أي شاشة؟"}
    assert client.post(path, json={**reply, "body_ar": " "}).status_code == 422
    created = client.post(path, json=reply)
    assert created.status_code == 201
    saved = created.json()
    assert saved == {"id": saved["id"], **reply}
    item = f"{path}/{saved['id']}"
    app.dependency_overrides[get_optional_user] = lambda: staff
    assert client.get(path).status_code == 403
    assert client.post(path, json=reply).status_code == 403
    assert client.delete(item).status_code == 403
    app.dependency_overrides[get_optional_user] = lambda: admin
    assert client.get(path).json() == [saved]
    assert client.delete(item).status_code == 204
    assert client.get(path).json() == []
    assert client.delete(item).status_code == 404
