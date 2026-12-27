"""The published OpenAPI document must describe the running app."""

from __future__ import annotations

import inspect
import json
import re
from collections.abc import Callable, Iterator
from typing import Any

import pytest
from fastapi import Depends
from fastapi.routing import APIRoute
from fastapi.testclient import TestClient
from sqlalchemy.orm import Session

from app.api.deps import COOKIE_NAME, require_capability
from app.api.errors import ErrorBody, ErrorEnvelope
from app.main import create_app

Operation = tuple[str, str, dict[str, Any]]

_ETAG = re.compile(r"""["']etag["']""", re.IGNORECASE)
_IF_MATCH = re.compile(r"if[-_]match", re.IGNORECASE)


@pytest.fixture(scope="module")
def schema() -> dict[str, Any]:
    return create_app().openapi()


def _operations(schema: dict[str, Any]) -> Iterator[Operation]:
    for path, item in schema["paths"].items():
        for method, operation in item.items():
            yield method.upper(), path, operation


def _routes_where(sends: Callable[[APIRoute], bool]) -> set[tuple[str, str]]:
    return {
        (method, route.path_format)
        for route in create_app().routes
        if isinstance(route, APIRoute) and route.include_in_schema and sends(route)
        for method in route.methods
    }


def _puts_etag_on_the_answer(route: APIRoute) -> bool:
    """Read from the code: the route, or a helper it calls, names the header."""
    module = inspect.getmodule(route.endpoint)
    helpers = [
        name
        for name, function in vars(module).items()
        if inspect.isfunction(function)
        and function.__module__ == route.endpoint.__module__
        and _ETAG.search(inspect.getsource(function))
    ]
    source = inspect.getsource(route.endpoint)
    return bool(_ETAG.search(source)) or any(re.search(rf"\b{name}\(", source) for name in helpers)


def test_every_validation_error_is_the_envelope(schema: dict[str, Any]) -> None:
    refs = {
        operation["responses"]["422"]["content"]["application/json"]["schema"]["$ref"]
        for _, _, operation in _operations(schema)
        if "422" in operation["responses"]
    }
    assert refs == {"#/components/schemas/ErrorEnvelope"}
    assert "HTTPValidationError" not in json.dumps(schema)


def test_a_real_validation_error_matches_the_declared_envelope(db_session: Session) -> None:
    answer = TestClient(create_app()).post("/api/v1/auth/login", json={})

    assert answer.status_code == 422
    body = answer.json()
    assert set(body) == set(ErrorEnvelope.model_fields)
    assert set(body["error"]) == set(ErrorBody.model_fields)
    ErrorEnvelope.model_validate(body, strict=True)


def test_declared_security_matches_who_is_turned_away(
    db_session: Session, schema: dict[str, Any]
) -> None:
    """Call every operation signed out: exactly the cookie-secured ones refuse."""
    client = TestClient(create_app())
    wrong = []
    for method, path, operation in _operations(schema):
        client.cookies.clear()
        answer = client.request(method, re.sub(r"\{[^}]+\}", "1", path))
        # A HEAD answer has no body to read the code from.
        refused = answer.status_code == 401 and (
            method == "HEAD" or answer.json()["error"]["code"] == "NOT_AUTHENTICATED"
        )
        declared = operation["security"]
        if declared != ([{"sessionCookie": []}] if refused else []):
            wrong.append((method, path, declared, answer.status_code))

    assert wrong == []
    assert schema["components"]["securitySchemes"] == {
        "sessionCookie": {"type": "apiKey", "in": "cookie", "name": COOKIE_NAME}
    }


def test_a_new_route_is_classified_from_its_dependencies() -> None:
    app = create_app()

    @app.get("/api/v1/new-open")
    def new_open() -> None: ...

    @app.get("/api/v1/new-gated", dependencies=[Depends(require_capability("vehicles.view"))])
    def new_gated() -> None: ...

    paths = app.openapi()["paths"]

    assert paths["/api/v1/new-open"]["get"]["security"] == []
    assert paths["/api/v1/new-gated"]["get"]["security"] == [{"sessionCookie": []}]


def test_notification_stream_is_an_event_stream(schema: dict[str, Any]) -> None:
    content = schema["paths"]["/api/v1/notifications/stream"]["get"]["responses"]["200"]["content"]
    assert list(content) == ["text/event-stream"]


def test_etag_is_declared_on_the_routes_that_send_it(schema: dict[str, Any]) -> None:
    declared = {
        (method, path)
        for method, path, operation in _operations(schema)
        if any("ETag" in answer.get("headers", {}) for answer in operation["responses"].values())
    }
    sent = _routes_where(_puts_etag_on_the_answer)

    assert sent
    assert declared == sent


def test_if_match_is_declared_on_the_routes_that_read_it(schema: dict[str, Any]) -> None:
    declared = {
        (method, path)
        for method, path, operation in _operations(schema)
        if any(parameter["name"] == "If-Match" for parameter in operation.get("parameters", []))
    }
    read = _routes_where(lambda route: bool(_IF_MATCH.search(inspect.getsource(route.endpoint))))

    assert read
    assert declared == read
