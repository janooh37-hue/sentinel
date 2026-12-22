import pytest
from fastapi.testclient import TestClient
from uvicorn.middleware.proxy_headers import ProxyHeadersMiddleware

from app import main
from app.api.deps import COOKIE_NAME
from app.db.session import get_db


@pytest.mark.parametrize("secure", [False, True])
def test_browser_headers(monkeypatch, tmp_path, secure):
    monkeypatch.setattr(main.get_settings(), "secure_cookies", secure)
    monkeypatch.setattr(main, "STATIC_DIR", tmp_path)
    (tmp_path / "index.html").write_text("<html></html>")
    client = TestClient(main.create_app())
    for path in ("/", "/api/v1/system/health"):
        response = client.get(path)
        assert response.status_code == 200
        headers = response.headers
        assert headers["x-content-type-options"] == "nosniff"
        assert headers["referrer-policy"] == "strict-origin-when-cross-origin"
        assert headers["x-frame-options"] == "SAMEORIGIN"
        assert "frame-ancestors 'self'" in headers["content-security-policy"]
        expected = "max-age=31536000; includeSubDomains" if secure else None
        assert headers.get("strict-transport-security") == expected


def test_cookie_mutations(api_db):
    app = main.create_app()
    app.dependency_overrides[get_db] = lambda: api_db
    client = TestClient(app, base_url="https://desk.example")
    url = "/api/v1/auth/logout"
    foreign = "https://evil.example"
    assert client.post(url, headers={"origin": foreign}).status_code == 204
    assert client.options("/dav/test/file.docx").status_code == 200
    client.cookies.set(COOKIE_NAME, "synthetic")
    for method in ("POST", "PUT", "PATCH", "DELETE"):
        for headers in (
            {"origin": foreign, "x-forwarded-host": "evil.example"},
            {"origin": "http://desk.example", "x-forwarded-proto": "http"},
            {"origin": "https://desk.example:444"},
            {"origin": "https://desk.example:bad"},
            {"origin": "null", "referer": "https://desk.example/"},
            {"referer": foreign + "/page"},
        ):
            response = client.request(method, url, headers=headers)
            assert response.status_code == 403
            assert response.headers["x-content-type-options"] == "nosniff"
    for headers in (
        {},
        {"origin": "https://DESK.example:443"},
        {"referer": "https://desk.example/page?q=1"},
    ):
        client.cookies.set(COOKIE_NAME, "synthetic")
        assert client.post(url, headers=headers).status_code == 204

    proxy = ProxyHeadersMiddleware(app, trusted_hosts="testclient")
    client = TestClient(proxy, base_url="http://desk.example:8443")
    client.cookies.set(COOKIE_NAME, "synthetic")
    headers = {"origin": "https://desk.example:8443", "x-forwarded-proto": "https"}
    assert client.post(url, headers=headers).status_code == 204
