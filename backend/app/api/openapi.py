"""Make the published OpenAPI document say what the running app does.

This changes the document only. No route, dependency or response changes.
"""

from __future__ import annotations

from collections.abc import Callable, Sequence
from typing import Any

from fastapi import FastAPI
from fastapi.dependencies.models import Dependant
from fastapi.routing import APIRoute
from starlette.routing import BaseRoute

from app.api.deps import COOKIE_NAME, get_current_user
from app.api.errors import ErrorEnvelope

_SESSION_SCHEME = "sessionCookie"
_SENDS_ETAG_ATTR = "_sends_etag"
_REF = "#/components/schemas/{model}"


def sends_etag[Endpoint: Callable[..., Any]](endpoint: Endpoint) -> Endpoint:
    """Mark a route that puts an ``ETag`` header on its answer."""
    setattr(endpoint, _SENDS_ETAG_ATTR, True)
    return endpoint


def _requires_session(dependant: Dependant) -> bool:
    return dependant.call is get_current_user or any(
        _requires_session(sub) for sub in dependant.dependencies
    )


def _describe(schema: dict[str, Any], routes: Sequence[BaseRoute]) -> None:
    components = schema.setdefault("components", {})
    models = components.setdefault("schemas", {})
    envelope = ErrorEnvelope.model_json_schema(ref_template=_REF)
    models.update(envelope.pop("$defs"))
    models[ErrorEnvelope.__name__] = envelope
    # FastAPI's default 422 body, which the app never sends.
    models.pop("HTTPValidationError", None)
    models.pop("ValidationError", None)
    components["securitySchemes"] = {
        _SESSION_SCHEME: {"type": "apiKey", "in": "cookie", "name": COOKIE_NAME}
    }

    default_422 = {"$ref": _REF.format(model="HTTPValidationError")}
    for route in routes:
        if not isinstance(route, APIRoute) or not route.include_in_schema:
            continue
        signed_in = _requires_session(route.dependant)
        etag = getattr(route.endpoint, _SENDS_ETAG_ATTR, False)
        for method in route.methods:
            operation = schema["paths"][route.path_format][method.lower()]
            operation["security"] = [{_SESSION_SCHEME: []}] if signed_in else []
            if signed_in:
                # The security scheme says it; as a parameter it read as optional.
                parameters = [
                    parameter
                    for parameter in operation.pop("parameters", [])
                    if (parameter["in"], parameter["name"]) != ("cookie", COOKIE_NAME)
                ]
                if parameters:
                    operation["parameters"] = parameters
            responses = operation["responses"]
            if "422" in responses:
                body = responses["422"]["content"]["application/json"]
                if body["schema"] == default_422:
                    body["schema"] = {"$ref": _REF.format(model=ErrorEnvelope.__name__)}
            if etag:
                for code, response in responses.items():
                    if code.startswith("2") or code == "304":
                        response.setdefault("headers", {})["ETag"] = {"schema": {"type": "string"}}


class DescribedFastAPI(FastAPI):
    """A FastAPI app whose OpenAPI document matches its real behaviour."""

    def openapi(self) -> dict[str, Any]:
        if self.openapi_schema:
            return self.openapi_schema
        schema = super().openapi()
        _describe(schema, self.routes)
        return schema
