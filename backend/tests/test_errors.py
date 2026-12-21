import logging

import pytest
from fastapi import FastAPI, Request
from fastapi.testclient import TestClient

from app.api.errors import install_handlers
from app.api.v1 import debug
from app.main import RequestTimingMiddleware


@pytest.mark.parametrize("suffix", ["/test.docx", "/", ""])
def test_dav_failure_keeps_filename_but_not_bearer(caplog, suffix):
    app = FastAPI()
    install_handlers(app)
    app.add_middleware(debug.RecentRequestsMiddleware)
    app.add_middleware(RequestTimingMiddleware)

    @app.get("/dav/{rest:path}")
    def fail(request: Request):
        raise RuntimeError(request.url.path)

    token = "secret-token-123"
    recent = list(debug._requests)
    client = TestClient(app, raise_server_exceptions=False)
    # The synthetic Word client logs its own outgoing URL at INFO.
    with caplog.at_level(logging.WARNING, logger="httpx"):
        response = client.get(f"/dav/{token}{suffix}")

    assert response.status_code == 500
    assert token not in caplog.text
    assert f"GET /dav/[REDACTED]{suffix}\n" in caplog.text
    assert list(debug._requests) == recent
