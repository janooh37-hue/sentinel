"""Make the published OpenAPI document say what the running app does.

This changes the document only. No route, dependency or response changes.
"""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any

from fastapi import FastAPI
from fastapi.dependencies.models import Dependant
from fastapi.routing import APIRoute
from starlette.routing import BaseRoute

from app.api.deps import COOKIE_NAME, get_current_user

_SESSION_SCHEME = "sessionCookie"


def _requires_session(dependant: Dependant) -> bool:
    return dependant.call is get_current_user or any(
        _requires_session(sub) for sub in dependant.dependencies
    )


def _describe(schema: dict[str, Any], routes: Sequence[BaseRoute]) -> None:
    components = schema.setdefault("components", {})
    components["securitySchemes"] = {
        _SESSION_SCHEME: {"type": "apiKey", "in": "cookie", "name": COOKIE_NAME}
    }

    for route in routes:
        if not isinstance(route, APIRoute) or not route.include_in_schema:
            continue
        signed_in = _requires_session(route.dependant)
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


class DescribedFastAPI(FastAPI):
    """A FastAPI app whose OpenAPI document matches its real behaviour."""

    def openapi(self) -> dict[str, Any]:
        if self.openapi_schema:
            return self.openapi_schema
        schema = super().openapi()
        _describe(schema, self.routes)
        return schema
