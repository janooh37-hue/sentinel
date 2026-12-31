"""Web pieces shared by the staff app and the employee page, which never import each other."""

from __future__ import annotations

from fastapi.staticfiles import StaticFiles
from starlette.responses import Response
from starlette.types import Scope


class ImmutableStaticFiles(StaticFiles):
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


__all__ = ["BodySizeLimitMiddleware", "ImmutableStaticFiles"]
