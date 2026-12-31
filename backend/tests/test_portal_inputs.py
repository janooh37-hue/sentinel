"""The portal must reject invalid text before a credential can reach the database."""

from __future__ import annotations

import json

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api.errors import install_handlers
from app.api.v1.portal import router


@pytest.mark.parametrize("field", ["id", "response", "extension"])
def test_bad_credential_text_is_rejected_before_sign_in(field: str) -> None:
    app = FastAPI()
    install_handlers(app)
    app.include_router(router, prefix="/api/v1")
    bad = chr(0xD800)
    credential = {"id": bad, "response": {"signature": bad}, "extension": [bad]}
    response = TestClient(app).post(
        "/api/v1/portal/unlock",
        content=json.dumps({"credential": {field: credential[field]}}),
        headers={"Content-Type": "application/json"},
    )
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "VALIDATION_ERROR"
