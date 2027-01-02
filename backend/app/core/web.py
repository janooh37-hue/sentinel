"""Web pieces shared by the staff app and the employee page, which never import each other."""

from __future__ import annotations

import re
from collections.abc import Iterable

from fastapi.staticfiles import StaticFiles
from starlette.responses import PlainTextResponse, Response
from starlette.types import ASGIApp, Receive, Scope, Send

_MAX_RANGE_BYTES = 128
_SINGLE_BYTE_RANGE = re.compile(r"bytes=(?:\d{1,19}-\d{0,19}|-\d{1,19})", re.IGNORECASE)


def is_unsafe_request_path(path: str) -> bool:
    """Whether Windows could treat ``path`` as a network (UNC/device) path.

    Backslashes and a leading ``//`` are alternate separators on Windows. The
    file routes run on Windows, where resolving either form can contact another
    computer before a containment check refuses it.
    """
    return "\\" in path or path.startswith("//")


def _is_single_byte_range(value: bytes) -> bool:
    try:
        text = value.decode("ascii").strip()
    except UnicodeDecodeError:
        return False
    return len(text) <= _MAX_RANGE_BYTES and _SINGLE_BYTE_RANGE.fullmatch(text) is not None


def filter_range_headers(
    headers: Iterable[tuple[bytes, bytes]], *, allow_single_range: bool
) -> list[tuple[bytes, bytes]]:
    """Drop Range headers that would make Starlette's parser work excessively.

    Starlette parses many byte ranges in quadratic time and handles an
    unbounded header slowly enough to block the event loop. The employee page
    never needs partial files; the staff app needs one normal byte range for
    PDF viewers and downloads, and no more.
    """
    items = list(headers)
    ranges = [value for name, value in items if name.lower() == b"range"]
    if not ranges:
        return items
    keep = (
        ranges[0]
        if allow_single_range and len(ranges) == 1 and _is_single_byte_range(ranges[0])
        else None
    )
    if keep is None:
        return [header for header in items if header[0].lower() != b"range"]
    return [header for header in items if header[0].lower() != b"range" or header[1] == keep]


class RequestGuardMiddleware:
    """Reject Windows network paths and unsafe ``Range`` headers before routing.

    Backslash or leading-double-slash paths are refused with a 404 before any
    static or API route can touch the filesystem. Unsafe Range headers are
    removed from the request instead of parsed; normal single byte ranges pass
    through when the app allows them.
    """

    def __init__(self, app: ASGIApp, *, allow_single_range: bool) -> None:
        self.app = app
        self.allow_single_range = allow_single_range

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        if is_unsafe_request_path(scope["path"]):
            await PlainTextResponse("Not found", status_code=404)(scope, receive, send)
            return
        scope["headers"] = filter_range_headers(
            scope.get("headers", []), allow_single_range=self.allow_single_range
        )
        await self.app(scope, receive, send)


class ImmutableStaticFiles(StaticFiles):
    """StaticFiles that marks built assets as permanently cacheable.

    Vite emits ``/assets/*`` with content-hashed filenames — a new deploy
    means new URLs, so cached bytes can never go stale. Without the explicit
    header the browser revalidates every chunk on every page load: dozens of
    conditional requests per navigation on the LAN for zero benefit.
    """

    async def get_response(self, path: str, scope: Scope) -> Response:
        # Source maps are for core/source_maps.py only. Windows also opens the file
        # as ``x.js.map.`` or ``x.js.map::$DATA``, so look for the suffix anywhere.
        if ".map" in path.lower():
            return PlainTextResponse("Not Found", status_code=404)
        response = await super().get_response(path, scope)
        if response.status_code == 200:
            response.headers["Cache-Control"] = "public, max-age=31536000, immutable"
            if path.endswith(".mjs"):
                response.headers["Content-Type"] = "application/javascript"
        return response


class BodySizeLimitMiddleware:
    """ASGI middleware rejecting over-large request bodies with a 413.

    Two layers: a fast ``Content-Length`` check (the common case — clients send
    it) and an incremental byte counter over the streamed body so a chunked /
    Content-Length-less upload is still capped before it is fully buffered.
    """

    def __init__(self, app: object, *, max_bytes: int) -> None:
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


__all__ = [
    "BodySizeLimitMiddleware",
    "ImmutableStaticFiles",
    "RequestGuardMiddleware",
    "filter_range_headers",
    "is_unsafe_request_path",
]
