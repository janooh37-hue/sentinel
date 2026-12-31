"""FastAPI application factory."""

from __future__ import annotations

import logging
import mimetypes
import time
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path
from urllib.parse import urlsplit

from fastapi import Depends, FastAPI, Request
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from starlette.datastructures import Headers, MutableHeaders
from starlette.middleware.gzip import GZipMiddleware, GZipResponder
from starlette.responses import Response
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app import __version__
from app.api import dav
from app.api.deps import COOKIE_NAME, get_current_user
from app.api.errors import AppError, NotFoundError, install_handlers
from app.api.openapi import DescribedFastAPI
from app.api.v1 import absences as absences_v1
from app.api.v1 import announcements as announcements_v1
from app.api.v1 import armory as armory_v1
from app.api.v1 import auth as auth_v1
from app.api.v1 import book_post as book_post_v1
from app.api.v1 import books as books_v1
from app.api.v1 import correspondence as correspondence_v1
from app.api.v1 import dashboard as dashboard_v1
from app.api.v1 import debug as debug_v1
from app.api.v1 import digests as digests_v1
from app.api.v1 import documents as documents_v1
from app.api.v1 import duty as duty_v1
from app.api.v1 import duty_supervisors as duty_supervisors_v1
from app.api.v1 import editor_templates as editor_templates_v1
from app.api.v1 import email as email_v1
from app.api.v1 import employee_notes as employee_notes_v1
from app.api.v1 import employees as employees_v1
from app.api.v1 import expiry as expiry_v1
from app.api.v1 import extractions as extractions_v1
from app.api.v1 import feedback as feedback_v1
from app.api.v1 import friday_duty as friday_duty_v1
from app.api.v1 import identity as identity_v1
from app.api.v1 import inmate_statistics as inmate_statistics_v1
from app.api.v1 import intake as intake_v1
from app.api.v1 import item_permits as item_permits_v1
from app.api.v1 import ld_chat, ld_copies, ld_files, ld_flow, ld_folders, ld_org, ld_tasks
from app.api.v1 import leaves as leaves_v1
from app.api.v1 import ledger as ledger_v1
from app.api.v1 import managers as managers_v1
from app.api.v1 import notifications as notifications_v1
from app.api.v1 import notify as notify_v1
from app.api.v1 import org_tree as org_tree_v1
from app.api.v1 import permissions as permissions_v1
from app.api.v1 import permits as permits_v1
from app.api.v1 import push as push_v1
from app.api.v1 import recipients as recipients_v1
from app.api.v1 import scan_inbox as scan_inbox_v1
from app.api.v1 import search as search_v1
from app.api.v1 import settings as settings_v1
from app.api.v1 import signatures as signatures_v1
from app.api.v1 import smart_folders as smart_folders_v1
from app.api.v1 import store as store_v1
from app.api.v1 import submitters as submitters_v1
from app.api.v1 import system as system_v1
from app.api.v1 import templates as templates_v1
from app.api.v1 import timesheet as timesheet_v1
from app.api.v1 import today as today_v1
from app.api.v1 import training as training_v1
from app.api.v1 import uniform as uniform_v1
from app.api.v1 import vehicles as vehicles_v1
from app.config import get_settings
from app.logging import configure_logging
from app.services import _certificate_executor, scheduler_service, vehicle_evg_jobs

STATIC_DIR = Path(__file__).resolve().parent / "static"

# Windows' registry, which ``mimetypes`` reads, has no entry for these on the
# production host, so built fonts and images went out as ``text/plain``.
for _type, _ext in (("font/woff2", ".woff2"), ("font/woff", ".woff"), ("image/webp", ".webp")):
    mimetypes.add_type(_type, _ext)

# Reject request bodies larger than this before buffering them into RAM. Sits
# slightly above the 25 MiB per-attachment cap so legitimate uploads pass while
# a multi-GB body (memory-exhaustion DoS, API-01) is refused at the door.
MAX_BODY_BYTES = 30 * 1024 * 1024

log = logging.getLogger(__name__)


class _ImmutableStaticFiles(StaticFiles):
    """StaticFiles that marks built assets as permanently cacheable.

    Vite emits ``/assets/*`` with content-hashed filenames — a new deploy
    means new URLs, so cached bytes can never go stale. Without the explicit
    header the browser revalidates every chunk on every page load: dozens of
    conditional requests per navigation on the LAN for zero benefit.
    """

    async def get_response(self, path: str, scope: Scope) -> Response:
        response = await super().get_response(path, scope)
        if response.status_code == 200:
            response.headers["Cache-Control"] = "public, max-age=31536000, immutable"
            if path.endswith(".mjs"):
                response.headers["Content-Type"] = "application/javascript"
        return response


#: Bodies that are compressed already. Compression runs on the event loop, so
#: another pass over a PDF or a photo stalls every other request for no gain.
_COMPRESSED_TYPES = (
    "application/pdf",
    "application/zip",
    "application/vnd.openxmlformats-officedocument",
    "application/octet-stream",
    "font/woff",
    "image/jpeg",
    "image/png",
    "image/webp",
    "video/",
)


class _TextOnlyGZipResponder(GZipResponder):
    async def send_with_gzip(self, message: Message) -> None:
        await super().send_with_gzip(message)
        # Starlette 0.41 miscounts Content-Length for multi-range replies; the gzip
        # path drops that header, so partial content stays on it.
        if message["type"] == "http.response.start" and message["status"] != 206:
            content_type = Headers(raw=message["headers"]).get("content-type", "")
            if content_type.startswith(_COMPRESSED_TYPES):
                self.content_encoding_set = True  # pass the body through untouched


class _SelectiveGZip(GZipMiddleware):
    """GZip that leaves Server-Sent Events and already compressed bodies alone.

    Starlette 0.41 writes streamed chunks into a ``GzipFile`` without flushing,
    so a gzipped SSE stream delivers nothing past the gzip header until it ends.
    Starlette 0.46 skips ``text/event-stream`` itself; drop this on upgrade.
    """

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] == "http":
            for name, value in scope["headers"]:
                if name == b"accept" and b"text/event-stream" in value:
                    await self.app(scope, receive, send)
                    return
            if "gzip" in Headers(scope=scope).get("accept-encoding", ""):
                responder = _TextOnlyGZipResponder(
                    self.app, self.minimum_size, compresslevel=self.compresslevel
                )
                await responder(scope, receive, send)
                return
        await self.app(scope, receive, send)


class BodySizeLimitMiddleware:
    """ASGI middleware rejecting over-large request bodies with a 413.

    Two layers: a fast ``Content-Length`` check (the common case — clients send
    it) and an incremental byte counter over the streamed body so a chunked /
    Content-Length-less upload is still capped before it is fully buffered.
    """

    def __init__(self, app: object, *, max_bytes: int = MAX_BODY_BYTES) -> None:
        self.app = app
        self.max_bytes = max_bytes

    async def __call__(self, scope, receive, send):  # type: ignore[no-untyped-def]
        if scope["type"] != "http":
            await self.app(scope, receive, send)  # type: ignore[operator]
            return

        for name, value in scope.get("headers", []):
            if name == b"content-length":
                try:
                    if int(value) > self.max_bytes:
                        await self._reject(send)
                        return
                except ValueError:
                    pass
                break

        seen = 0

        async def _capped_receive():  # type: ignore[no-untyped-def]
            nonlocal seen
            message = await receive()
            if message["type"] == "http.request":
                seen += len(message.get("body", b""))
                if seen > self.max_bytes:
                    # Signal end-of-stream so the app doesn't hang awaiting more.
                    return {"type": "http.disconnect"}
            return message

        await self.app(scope, _capped_receive, send)  # type: ignore[operator]

    @staticmethod
    async def _reject(send) -> None:  # type: ignore[no-untyped-def]
        body = b'{"error":{"code":"PAYLOAD_TOO_LARGE","message":"Request body too large.","details":{}}}'
        await send(
            {
                "type": "http.response.start",
                "status": 413,
                "headers": [
                    (b"content-type", b"application/json"),
                    (b"content-length", str(len(body)).encode()),
                ],
            }
        )
        await send({"type": "http.response.body", "body": body})


class RequestTimingMiddleware:
    """Log one ``request_timing`` line per ``/api/`` request.

    ``handler_ms`` runs to the response headers (the endpoint's work);
    ``total_ms`` runs to the last body byte (includes streaming). The path is
    the route template, never the raw URL, so ids and tokens stay out of logs.
    """

    def __init__(self, app: object) -> None:
        self.app = app

    async def __call__(self, scope, receive, send):  # type: ignore[no-untyped-def]
        if scope["type"] != "http" or not scope["path"].startswith("/api/"):
            await self.app(scope, receive, send)  # type: ignore[operator]
            return
        start = time.perf_counter()
        status = 500
        handler_ms: float | None = None

        async def _send(message):  # type: ignore[no-untyped-def]
            nonlocal status, handler_ms
            if message["type"] == "http.response.start":
                status = message["status"]
                handler_ms = round((time.perf_counter() - start) * 1000, 1)
            await send(message)

        try:
            await self.app(scope, receive, _send)  # type: ignore[operator]
        finally:
            route = scope.get("route")
            log.info(
                "request_timing",
                extra={
                    "method": scope["method"],
                    "route": getattr(route, "path", "unmatched"),
                    "status": status,
                    "handler_ms": handler_ms,
                    "total_ms": round((time.perf_counter() - start) * 1000, 1),
                },
            )


@asynccontextmanager
async def _lifespan(app: FastAPI) -> AsyncIterator[None]:
    """Boot the scheduler on startup; drain it and the EVG worker on exit."""
    # Reconcile role_permissions with the in-code presets so capabilities added
    # to a role preset after the initial seed (e.g. books.approve added to manager)
    # reach already-deployed DBs without a manual migration.
    try:
        from app.db.session import SessionLocal
        from app.services import (
            book_template_service,
            correspondence_service,
            perm_service,
            timesheet_service,
        )

        with SessionLocal() as _db:
            perm_service.seed_role_defaults(_db)
            correspondence_service.seed_defaults(_db)
            # The printable time-sheet designations. Seeded by migration 0070, so
            # this only matters to a DB that predates it — and to the reorder
            # feature, which must never lose a row the catalog needs.
            timesheet_service.seed_designations(_db)
        # Library templates saved while the General Book footer carried no
        # G-number get the {{ submitter_g }} token (no-op once fixed).
        book_template_service.ensure_submitter_footers()
    except Exception:
        # Keep serving: /system/health stays up and /system/ready answers 503.
        log.exception("startup seeding failed")
        app.state.startup_ready = False
    else:
        app.state.startup_ready = True
    scheduler_service.start()
    try:
        yield
    finally:
        try:
            scheduler_service.shutdown()
        finally:
            try:
                vehicle_evg_jobs.shutdown()
            finally:
                _certificate_executor.shutdown()


def _same_origin(request: Request) -> bool:
    # Caddy and Vite preserve Host. Only uvicorn's trusted proxy layer may
    # change the scheme; never consume forwarded headers here.
    headers = request.headers
    origins = headers.getlist("origin")
    sources = origins or headers.getlist("referer")
    if not sources:  # Native clients may send neither.
        return True
    hosts = headers.getlist("host")
    if len(sources) != 1 or len(hosts) != 1:
        return False
    scheme = request.scope["scheme"]
    default = 443 if scheme == "https" else 80
    try:
        source = urlsplit(sources[0])
        target = urlsplit(f"{scheme}://{hosts[0]}")
        return (
            source.scheme == scheme
            and source.username is None
            and source.hostname is not None
            and source.hostname == target.hostname
            and (source.port if source.port is not None else default)
            == (target.port if target.port is not None else default)
            and not (origins and (source.path or source.query or source.fragment))
        )
    except ValueError:
        return False


class SecurityHeadersMiddleware:
    def __init__(self, app: ASGIApp, secure_cookies: bool) -> None:
        self.app = app
        self.headers = {
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "strict-origin-when-cross-origin",
            "X-Frame-Options": "SAMEORIGIN",
            "Content-Security-Policy": "frame-ancestors 'self'; base-uri 'self'",
        }
        if secure_cookies:
            self.headers["Strict-Transport-Security"] = "max-age=31536000; includeSubDomains"

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        async def send_headers(message: Message) -> None:
            if message["type"] == "http.response.start":
                MutableHeaders(scope=message).update(self.headers)
            await send(message)

        if scope["method"] in {"POST", "PUT", "PATCH", "DELETE"} and scope["path"].startswith(
            "/api/"
        ):
            request = Request(scope)
            if COOKIE_NAME in request.cookies and not _same_origin(request):
                error = AppError("FORBIDDEN", "Cross-origin request denied.", http_status=403)
                await JSONResponse(error.envelope(), status_code=403)(scope, receive, send_headers)
                return
        await self.app(scope, receive, send_headers)


def create_app() -> FastAPI:
    settings = get_settings()
    configure_logging(settings)
    log = logging.getLogger(__name__)

    app = DescribedFastAPI(
        title="GSSG Manager",
        version=__version__,
        docs_url="/api/docs" if settings.dev_mode else None,
        redoc_url=None,
        openapi_url="/api/openapi.json" if settings.dev_mode else None,
        lifespan=_lifespan,
    )

    install_handlers(app)

    # Cap request bodies before they are buffered into RAM (API-01).
    app.add_middleware(BodySizeLimitMiddleware, max_bytes=MAX_BODY_BYTES)
    # Compress JSON/list payloads above 1 KB for clients that ask for it.
    # Wraps the app's error responses too. Clients that omit
    # ``Accept-Encoding: gzip`` (Word's DAV stack) get identity bytes. Level 6:
    # same size as 9 on the entry bundle (measured), less event-loop CPU.
    app.add_middleware(_SelectiveGZip, minimum_size=1024, compresslevel=6)
    # Ring buffer of recent /api request timings for the admin debug console.
    app.add_middleware(debug_v1.RecentRequestsMiddleware)
    app.add_middleware(RequestTimingMiddleware)
    app.add_middleware(SecurityHeadersMiddleware, secure_cookies=settings.secure_cookies)

    # Baseline authentication: every data router requires a valid session.
    # Public surfaces (login/register/me/logout + the system probes the launcher
    # and migration wizard hit pre-login) are mounted without this gate; their
    # individually-sensitive endpoints (admin-key, migrate-v3) carry their own
    # capability dependency. Per-endpoint capability gates layer on top.
    auth_gate = [Depends(get_current_user)]

    # WebDAV for Word editing sessions — no prefix, no auth_gate:
    # token-in-URL auth; Word's HTTP stack sends no cookies.
    # include_in_schema=False: multi-method api_route emits duplicate operation IDs
    # in the OpenAPI spec, breaking tsc. DAV is not a REST API surface.
    app.include_router(dav.router, include_in_schema=False)

    app.include_router(system_v1.router, prefix="/api/v1")
    app.include_router(auth_v1.router, prefix="/api/v1")
    app.include_router(announcements_v1.router, prefix="/api/v1", dependencies=auth_gate)
    app.include_router(settings_v1.router, prefix="/api/v1", dependencies=auth_gate)
    app.include_router(employees_v1.router, prefix="/api/v1", dependencies=auth_gate)
    app.include_router(employees_v1.violations_router, prefix="/api/v1", dependencies=auth_gate)
    app.include_router(absences_v1.router, prefix="/api/v1", dependencies=auth_gate)
    app.include_router(leaves_v1.router, prefix="/api/v1", dependencies=auth_gate)
    app.include_router(training_v1.router, prefix="/api/v1", dependencies=auth_gate)
    app.include_router(timesheet_v1.router, prefix="/api/v1", dependencies=auth_gate)
    app.include_router(friday_duty_v1.router, prefix="/api/v1", dependencies=auth_gate)
    app.include_router(inmate_statistics_v1.router, prefix="/api/v1", dependencies=auth_gate)
    app.include_router(templates_v1.router, prefix="/api/v1", dependencies=auth_gate)
    app.include_router(documents_v1.documents_router, prefix="/api/v1", dependencies=auth_gate)
    app.include_router(documents_v1.jobs_router, prefix="/api/v1", dependencies=auth_gate)
    app.include_router(managers_v1.router, prefix="/api/v1", dependencies=auth_gate)
    app.include_router(duty_supervisors_v1.router, prefix="/api/v1", dependencies=auth_gate)
    app.include_router(org_tree_v1.router, prefix="/api/v1", dependencies=auth_gate)
    app.include_router(digests_v1.router, prefix="/api/v1", dependencies=auth_gate)
    app.include_router(submitters_v1.router, prefix="/api/v1", dependencies=auth_gate)
    app.include_router(recipients_v1.router, prefix="/api/v1", dependencies=auth_gate)
    # Static workspace paths take precedence over /book-post/{post_id}.
    for workspace in (ld_org, ld_flow, ld_tasks, ld_folders, ld_chat, ld_files, ld_copies):
        app.include_router(workspace.router, prefix="/api/v1", dependencies=auth_gate)
    app.include_router(book_post_v1.router, prefix="/api/v1", dependencies=auth_gate)
    app.include_router(books_v1.router, prefix="/api/v1", dependencies=auth_gate)
    app.include_router(books_v1.categories_router, prefix="/api/v1", dependencies=auth_gate)
    # Smart folders mount BEFORE the ledger router so the static
    # /ledger/smart-folders paths win over the /ledger/{entry_id} catch-all.
    app.include_router(smart_folders_v1.router, prefix="/api/v1", dependencies=auth_gate)
    app.include_router(ledger_v1.router, prefix="/api/v1", dependencies=auth_gate)
    app.include_router(correspondence_v1.router, prefix="/api/v1", dependencies=auth_gate)
    app.include_router(editor_templates_v1.router, prefix="/api/v1", dependencies=auth_gate)
    app.include_router(dashboard_v1.router, prefix="/api/v1", dependencies=auth_gate)
    app.include_router(email_v1.router, prefix="/api/v1", dependencies=auth_gate)
    app.include_router(identity_v1.router, prefix="/api/v1", dependencies=auth_gate)
    app.include_router(signatures_v1.router, prefix="/api/v1", dependencies=auth_gate)
    app.include_router(extractions_v1.router, prefix="/api/v1", dependencies=auth_gate)
    app.include_router(intake_v1.router, prefix="/api/v1", dependencies=auth_gate)
    app.include_router(expiry_v1.router, prefix="/api/v1", dependencies=auth_gate)
    app.include_router(duty_v1.router, prefix="/api/v1", dependencies=auth_gate)
    app.include_router(scan_inbox_v1.router, prefix="/api/v1", dependencies=auth_gate)
    app.include_router(employee_notes_v1.router, prefix="/api/v1", dependencies=auth_gate)
    app.include_router(today_v1.router, prefix="/api/v1", dependencies=auth_gate)
    app.include_router(search_v1.router, prefix="/api/v1", dependencies=auth_gate)
    app.include_router(notifications_v1.router, prefix="/api/v1", dependencies=auth_gate)
    app.include_router(notify_v1.router, prefix="/api/v1", dependencies=auth_gate)
    app.include_router(push_v1.router, prefix="/api/v1", dependencies=auth_gate)
    app.include_router(permissions_v1.router, prefix="/api/v1", dependencies=auth_gate)
    app.include_router(permits_v1.router, prefix="/api/v1", dependencies=auth_gate)
    app.include_router(item_permits_v1.router, prefix="/api/v1", dependencies=auth_gate)
    app.include_router(vehicles_v1.router, prefix="/api/v1", dependencies=auth_gate)
    app.include_router(store_v1.router, prefix="/api/v1", dependencies=auth_gate)
    app.include_router(uniform_v1.router, prefix="/api/v1", dependencies=auth_gate)
    app.include_router(armory_v1.router, prefix="/api/v1", dependencies=auth_gate)
    app.include_router(feedback_v1.router, prefix="/api/v1", dependencies=auth_gate)
    app.include_router(debug_v1.router, prefix="/api/v1", dependencies=auth_gate)
    # Workforce depends on the optional attendance persistence surface.  Import
    # it only while constructing the application so routine module imports
    # (including migration tooling) do not eagerly initialize that surface.
    from app.api.v1 import workforce as workforce_v1

    app.include_router(workforce_v1.router, prefix="/api/v1", dependencies=auth_gate)

    if STATIC_DIR.is_dir():
        # Serve the built React app. `html=True` lets `/` resolve index.html.
        app.mount(
            "/assets",
            _ImmutableStaticFiles(directory=STATIC_DIR / "assets", check_dir=False),
            name="assets",
        )

        # The SPA entry (index.html) and the unhashed service worker are the
        # only files whose CONTENTS change without their URL changing, so they
        # must never be heuristically cached — otherwise a returning browser /
        # installed PWA keeps loading an old bundle and never sees new features
        # (e.g. the Send-SMS button) after a deploy. `no-cache` still allows a
        # cheap 304 revalidation via ETag. The hashed /assets/* chunks have
        # content-addressed names, so they stay immutable and freely cacheable.
        _NO_CACHE = {"Cache-Control": "no-cache"}
        _ALWAYS_REVALIDATE = {"sw.js", "manifest.webmanifest"}

        def _index() -> FileResponse:
            return FileResponse(STATIC_DIR / "index.html", headers=_NO_CACHE)

        @app.get("/", include_in_schema=False)
        def root() -> FileResponse:
            return _index()

        @app.get("/{full_path:path}", include_in_schema=False)
        def spa_fallback(full_path: str) -> FileResponse:
            # Any non-API GET falls back to index.html so React Router works.
            # An unmatched API path is a real 404, not the SPA shell.
            if full_path == "api" or full_path.startswith("api/"):
                raise NotFoundError("ROUTE_NOT_FOUND", f"No API route for /{full_path}")
            # Resolve and contain: an absolute ("C:/...") or "../" path must
            # never escape the build folder (arbitrary file read).
            candidate = (STATIC_DIR / full_path).resolve()
            if candidate.is_relative_to(STATIC_DIR.resolve()) and candidate.is_file():
                headers = _NO_CACHE if candidate.name in _ALWAYS_REVALIDATE else None
                return FileResponse(candidate, headers=headers)
            return _index()

    log.info("FastAPI app ready (dev_mode=%s, data_dir=%s)", settings.dev_mode, settings.data_dir)
    return app


app = create_app()
