"""The employee page as its own program: ``uvicorn --factory app.portal_main:create_portal_app``.

Point the page's address (``GSSG_PORTAL_HOST``, e.g. ``helpdesk.gssg.app``) at this
port and at nothing else. The staff app, its sign-in and its API are not part of
this program, so no mistake in a route or a proxy rule can show them there. Both
programs use the same database; only the staff app migrates it and runs jobs.
"""

from __future__ import annotations

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI
from fastapi.responses import FileResponse
from starlette.datastructures import Headers, MutableHeaders
from starlette.responses import PlainTextResponse
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app.api.errors import install_handlers
from app.api.v1 import portal
from app.config import get_settings
from app.core.web import BodySizeLimitMiddleware, ImmutableStaticFiles
from app.db import session as session_mod
from app.db.portal_schema import verify_portal_trigger

STATIC_DIR = Path(__file__).resolve().parent / "static"

_HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Strict-Transport-Security": "max-age=31536000",
    "Permissions-Policy": "geolocation=(), microphone=()",
    "Content-Security-Policy": (
        "default-src 'self'; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; "
        "font-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'self'; "
        "frame-ancestors 'none'"
    ),
}


class _OnlyThisAddress:
    """Answer for the page's own address alone, and add the security headers.

    Two requests never reach the file routes. On Windows a backslash in an asset path
    can name another computer, which Starlette would contact before refusing it. And this
    Starlette parses a long ``Range`` header slowly enough to hold up every visitor; the
    page never asks for part of a file.
    """

    def __init__(self, app: ASGIApp, host: str) -> None:
        self.app = app
        self.host = host.lower()

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "lifespan":
            await self.app(scope, receive, send)
            return
        if (
            scope["type"] != "http"
            or Headers(scope=scope).get("host", "").lower() != self.host
            or "\\" in scope["path"]
        ):
            await PlainTextResponse("Not found", status_code=404)(scope, receive, send)
            return
        scope["headers"] = [header for header in scope["headers"] if header[0] != b"range"]

        async def with_headers(message: Message) -> None:
            if message["type"] == "http.response.start":
                headers = MutableHeaders(scope=message)
                headers.update(_HEADERS)
                if message["status"] not in (401, 403):
                    headers.update(scope.get("state", {}).get("portal_headers", {}))
            await send(message)

        await self.app(scope, receive, with_headers)


@asynccontextmanager
async def _portal_lifespan(_app: FastAPI) -> AsyncIterator[None]:
    with session_mod.SessionLocal() as db:
        verify_portal_trigger(db)
    yield


def create_portal_app() -> FastAPI:
    host = get_settings().portal_host
    if not host:
        raise RuntimeError("Set GSSG_PORTAL_HOST to the employee page's own address first.")
    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None, lifespan=_portal_lifespan)
    install_handlers(app)
    app.include_router(portal.router, prefix="/api/v1")
    app.mount("/assets", ImmutableStaticFiles(directory=STATIC_DIR / "assets", check_dir=False))

    @app.get("/")
    def page() -> FileResponse:
        return FileResponse(STATIC_DIR / "portal.html", headers={"Cache-Control": "no-cache"})

    @app.get("/brand/gssg-wordmark.png")
    def wordmark() -> FileResponse:
        return FileResponse(STATIC_DIR / "brand" / "gssg-wordmark.png")

    @app.get("/favicon.ico")
    def icon() -> FileResponse:
        return FileResponse(STATIC_DIR / "favicon.ico")

    # Two papers of the largest size, for a salary transfer.
    app.add_middleware(BodySizeLimitMiddleware, max_bytes=22 * 1024 * 1024)
    app.add_middleware(_OnlyThisAddress, host=host)
    return app


__all__ = ["create_portal_app"]
