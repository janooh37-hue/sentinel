"""Shared routes must never let one test's app affect another's."""

from __future__ import annotations

import pytest
from fastapi import HTTPException
from fastapi.responses import PlainTextResponse
from fastapi.testclient import TestClient
from starlette.routing import Route

from app.api.deps import get_current_user
from app.main import create_app

_GATED = "/api/v1/employees"


def _refuse_with(status: int):
    def refuse() -> None:
        raise HTTPException(status)

    return refuse


def test_apps_alive_together_keep_their_own_overrides():
    first, second, plain = create_app(), create_app(), create_app()
    first.dependency_overrides[get_current_user] = _refuse_with(418)
    second.dependency_overrides[get_current_user] = _refuse_with(451)

    def statuses() -> list[int]:
        return [TestClient(app).get(_GATED).status_code for app in (first, second, plain)]

    assert statuses() == [418, 451, 401]
    first.dependency_overrides.clear()
    assert statuses() == [401, 451, 401]


def test_changes_to_one_app_stay_there():
    changed = create_app()
    probe = Route("/_probe", lambda _: PlainTextResponse("probe"), methods=["GET"])
    changed.router.routes.insert(0, probe)
    changed.state.actor_id = 7

    @changed.exception_handler(HTTPException)
    async def _handler(_request, _exc):
        return PlainTextResponse("changed", status_code=418)

    changed.dependency_overrides[get_current_user] = _refuse_with(500)
    assert TestClient(changed).get("/_probe").text == "probe"
    assert TestClient(changed).get(_GATED).status_code == 418

    other = create_app()
    assert probe not in other.router.routes
    assert not hasattr(other.state, "actor_id")
    assert TestClient(other).get(_GATED).status_code == 401


def test_request_sees_the_app_that_received_it():
    app = create_app()
    seen = []
    app.router.routes.insert(
        0, Route("/_probe", lambda r: seen.append(r.app) or PlainTextResponse(""), methods=["GET"])
    )
    TestClient(app).get("/_probe")
    assert seen == [app]


@pytest.mark.parametrize("secure", [False, True])
def test_settings_still_shape_the_app(monkeypatch, secure):
    from app import main

    settings = main.get_settings().model_copy(update={"secure_cookies": secure})
    monkeypatch.setattr(main, "get_settings", lambda: settings)
    headers = TestClient(create_app()).get("/api/v1/system/health").headers
    assert ("Strict-Transport-Security" in headers) is secure
