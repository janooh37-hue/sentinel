"""Cache headers for the built SPA.

Vite emits content-hashed files under ``/assets/`` — their names change when
contents change, so browsers may cache them forever. ``index.html``, ``sw.js``
and the manifest keep ``no-cache`` because their contents change in place.
"""

from __future__ import annotations

from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from starlette.responses import FileResponse

from app.core.web import ImmutableStaticFiles
from app.main import create_app


def _static_tree(tmp_path: Path) -> Path:
    static = tmp_path / "static"
    (static / "assets").mkdir(parents=True)
    (static / "assets" / "app-abc123.js").write_text("console.log(1)\n")
    (static / "assets" / "pdf.worker-abc123.mjs").write_text("export {}\n")
    (static / "assets" / "inter-abc123.woff2").write_bytes(b"wOF2")
    (static / "assets" / "report-abc123.webp").write_bytes(b"RIFF")
    (static / "index.html").write_text("<!doctype html><title>t</title>")
    (static / "sw.js").write_text("// sw")
    return static


def _client(monkeypatch, tmp_path: Path) -> TestClient:
    monkeypatch.setattr("app.main.STATIC_DIR", _static_tree(tmp_path))
    return TestClient(create_app())


def test_hashed_assets_are_immutable(monkeypatch, tmp_path):
    r = _client(monkeypatch, tmp_path).get("/assets/app-abc123.js")
    assert r.status_code == 200
    assert r.headers["Cache-Control"] == "public, max-age=31536000, immutable"


def test_module_worker_is_served_as_javascript(monkeypatch, tmp_path):
    r = _client(monkeypatch, tmp_path).get("/assets/pdf.worker-abc123.mjs")
    assert r.status_code == 200
    assert r.headers["Content-Type"].startswith("application/javascript")


def test_fonts_and_images_carry_their_real_type(monkeypatch, tmp_path):
    client = _client(monkeypatch, tmp_path)
    assert client.get("/assets/inter-abc123.woff2").headers["Content-Type"] == "font/woff2"
    assert client.get("/assets/report-abc123.webp").headers["Content-Type"] == "image/webp"


def test_missing_asset_has_no_cache_header(monkeypatch, tmp_path):
    r = _client(monkeypatch, tmp_path).get("/assets/gone-000000.js")
    assert r.status_code == 404
    assert "immutable" not in r.headers.get("Cache-Control", "")


def test_source_maps_are_never_served(monkeypatch, tmp_path):
    client = _client(monkeypatch, tmp_path)
    assets = tmp_path / "static" / "assets"
    # Windows drops a trailing dot or space and reads ``::$DATA`` as the same file.
    for ending in ("map", "MAP", "map.", "map ", "map::$DATA"):
        (assets / f"app-abc123.js.{ending}").write_text("secret map")
        assert client.get(f"/assets/app-abc123.js.{ending}").status_code == 404, ending
    # Windows also opens the folder under another spelling, past the /assets mount.
    for name in ("copy.js.map", "copy.js.map::$DATA"):
        (tmp_path / "static" / name).write_text("secret map")
        assert "secret map" not in client.get(f"/{name}").text, name


def test_index_html_revalidates(monkeypatch, tmp_path):
    r = _client(monkeypatch, tmp_path).get("/")
    assert r.status_code == 200
    assert r.headers["Cache-Control"] == "no-cache"


def test_service_worker_revalidates(monkeypatch, tmp_path):
    r = _client(monkeypatch, tmp_path).get("/sw.js")
    assert r.status_code == 200
    assert r.headers["Cache-Control"] == "no-cache"


def test_spa_fallback_never_serves_files_outside_static(monkeypatch, tmp_path):
    secret = tmp_path / "secret.env"
    secret.write_text("TOKEN=leak")
    client = _client(monkeypatch, tmp_path)
    for url in ("/%2e%2e/secret.env", "/" + secret.as_posix()):
        r = client.get(url)
        assert "leak" not in r.text, url
        assert r.headers["Content-Type"].startswith("text/html"), url


def test_unknown_api_path_is_json_404_not_the_spa(monkeypatch, tmp_path):
    client = _client(monkeypatch, tmp_path)
    r = client.get("/api/v1/nope")
    assert r.status_code == 404
    assert r.headers["Content-Type"].startswith("application/json")
    # Client-side routes still get the SPA shell.
    assert client.get("/books/5").headers["Content-Type"].startswith("text/html")


def test_asset_path_with_backslashes_never_reaches_static_lookup(monkeypatch, tmp_path):
    client = _client(monkeypatch, tmp_path)
    looked_up: list[str] = []
    monkeypatch.setattr(
        ImmutableStaticFiles,
        "lookup_path",
        lambda _self, path: looked_up.append(path) or ("", None),
    )
    r = client.get("/assets/%5C%5Cother.example%5Cshare%5Cx")
    assert r.status_code == 404
    assert looked_up == []


@pytest.mark.parametrize("path", ["/%5C%5Cother.example%5Cshare%5Cx", "/%2F%2Fother.example/share"])
def test_spa_fallback_rejects_windows_network_paths(monkeypatch, tmp_path, path):
    client = _client(monkeypatch, tmp_path)
    r = client.get(path)
    assert r.status_code == 404
    assert "<title>t</title>" not in r.text
    assert not r.headers["Content-Type"].startswith("text/html")


def test_single_range_header_is_served(monkeypatch, tmp_path):
    client = _client(monkeypatch, tmp_path)
    r = client.get("/sw.js", headers={"Range": "bytes=0-3"})
    assert r.status_code == 206
    assert r.content == b"// s"
    assert r.headers["Content-Range"] == "bytes 0-3/5"


@pytest.mark.parametrize("value", ["bytes=0-1,3-4", "bytes=" + "1" * 50_000])
def test_unsafe_range_headers_never_reach_the_file_parser(monkeypatch, tmp_path, value):
    client = _client(monkeypatch, tmp_path)
    parsed: list[str] = []
    monkeypatch.setattr(
        FileResponse,
        "_parse_range_header",
        staticmethod(lambda header, _size: parsed.append(header) or [(0, 1)]),
    )
    r = client.get("/sw.js", headers={"Range": value})
    assert r.status_code == 200
    assert r.content == b"// sw"
    assert parsed == []
