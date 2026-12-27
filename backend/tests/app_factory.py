"""Build the application's routes once per test process.

``create_app`` spends over a second analysing about a thousand endpoints, and most API
tests call it. Every call here still returns a separate app: its own dependency
overrides, state, routes list, middleware and exception handlers. Only the analysed
routes are shared, and nothing changes those after they are built.
"""

from __future__ import annotations

import copy
from contextvars import ContextVar
from typing import Any

from fastapi import FastAPI
from starlette.datastructures import State

from app import main
from app.api.openapi import DescribedFastAPI

_build = main.create_app
_templates: dict[tuple[object, ...], FastAPI] = {}
_overrides: ContextVar[dict[Any, Any]] = ContextVar("dependency_overrides")


class _Template(DescribedFastAPI):
    """The app that the shared routes ask for overrides: answer with the caller's."""

    @property
    def dependency_overrides(self) -> dict[Any, Any]:  # type: ignore[override]
        return _overrides.get({})


class _TestApp(DescribedFastAPI):
    async def __call__(self, scope: Any, receive: Any, send: Any) -> None:
        token = _overrides.set(self.dependency_overrides)
        try:
            await super().__call__(scope, receive, send)
        finally:
            _overrides.reset(token)


def create_app() -> FastAPI:
    settings = main.get_settings()
    key = (settings.dev_mode, settings.secure_cookies, main.STATIC_DIR)
    template = _templates.get(key)
    if template is None:
        template = _build()
        template.__class__ = _Template
        _templates[key] = template
    else:
        main.configure_logging(settings)  # follows this test's data directory

    app = copy.copy(template)
    app.__class__ = _TestApp
    app.dependency_overrides = {}
    app.state = State()
    app.user_middleware = list(template.user_middleware)
    app.exception_handlers = dict(template.exception_handlers)
    app.router = copy.copy(template.router)
    app.router.routes = list(template.router.routes)
    app.router.middleware_stack = app.router.app  # still bound to the template's router
    return app


def install() -> None:
    """Replace ``app.main.create_app`` before test modules import it."""
    main.create_app = create_app
