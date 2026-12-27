"""«Save as PDF»: POST /leaves/report/pdf prints the posted report sheet with
the host's browser and returns the PDF (base64); a host without Edge or Chrome
gets a clear 503."""

from __future__ import annotations

import base64
import shutil
import threading
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import urlparse
from urllib.request import url2pathname

import pytest
from fastapi.testclient import TestClient
from sqlalchemy.orm import Session

from app.api.deps import get_current_user
from app.db.session import get_db
from app.main import create_app
from app.services import sheet_pdf_service
from tests.conftest import make_user

SHEET = (
    '<div class="print-leave-report"><img src="/brand/protect-logo.png" alt="PROTECT">'
    "<script>alert(1)</script><p>تقرير الإجازات</p></div>"
)


@pytest.fixture()
def static(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    (tmp_path / "assets").mkdir()
    (tmp_path / "brand").mkdir()
    (tmp_path / "index.html").write_text(
        '<link rel="stylesheet" crossorigin href="/assets/index-abc.css">', encoding="utf-8"
    )
    (tmp_path / "assets" / "index-abc.css").write_text(
        "@font-face{src:url(/assets/f.woff2)}", encoding="utf-8"
    )
    (tmp_path / "brand" / "protect-logo.png").write_bytes(b"\x89PNG-protect")
    monkeypatch.setattr(sheet_pdf_service, "STATIC_DIR", tmp_path)
    return tmp_path


def _post(db: Session, payload: dict[str, str]):
    app = create_app()
    app.dependency_overrides[get_db] = lambda: db
    app.dependency_overrides[get_current_user] = lambda: make_user(db, role="admin")
    return TestClient(app).post("/api/v1/leaves/report/pdf", json=payload)


def test_prints_the_posted_sheet_without_its_scripts(
    api_db: Session, static: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    seen: dict[str, str] = {}

    class FakeBrowser:
        def __init__(self, args: list[str], **_: object) -> None:
            seen["page"] = Path(url2pathname(urlparse(args[-1]).path)).read_text(encoding="utf-8")
            out = next(a for a in args if a.startswith("--print-to-pdf=")).split("=", 1)[1]
            Path(out).write_bytes(b"%PDF-sheet")

        def wait(self, timeout: float | None = None) -> int:
            return 0

    monkeypatch.setattr(sheet_pdf_service, "find_browser", lambda: Path("msedge.exe"))
    monkeypatch.setattr(sheet_pdf_service.subprocess, "Popen", FakeBrowser)

    r = _post(api_db, {"html": SHEET, "lang": "ar"})

    assert r.status_code == 200
    assert base64.b64decode(r.text) == b"%PDF-sheet"
    page = seen["page"]
    assert '<html lang="ar" dir="rtl">' in page
    assert "<script" not in page and "تقرير الإجازات" in page
    assert "Content-Security-Policy" in page
    assert f'src="data:image/png;base64,{base64.b64encode(b"\x89PNG-protect").decode()}"' in page
    assert f"url({(static / 'assets').as_uri()}/f.woff2)" in page


def test_the_posted_sheet_keeps_its_layout_but_cannot_navigate(static: Path) -> None:
    page = sheet_pdf_service.document(
        '<div class="print-leave-report" dir="rtl"><table><colgroup><col style="width:5%">'
        '</colgroup><tbody><tr><td class="pe-2" colspan="2" style="color:#1c1f24">x</td></tr>'
        '</tbody></table><svg class="h-3" aria-hidden="true"><rect width="40%" height="100%" '
        'fill="#0d2845"></rect></svg>'
        '<META HTTP-EQUIV="refresh" content="0;url=http://127.0.0.1/a">'
        '<iframe src="http://127.0.0.1/b"></iframe><base href="http://127.0.0.1/c">'
        '<link rel="stylesheet" href="http://127.0.0.1/d"><a href="http://127.0.0.1/e">l</a>'
        '<form action="http://127.0.0.1/f"></form><img src="file:///C:/g.png"></div>',
        lang="ar",
    )

    body = page.split("<body>", 1)[1]
    assert '<col style="width:5%">' in body
    assert '<td class="pe-2" colspan="2" style="color:#1c1f24">x</td>' in body
    assert '<rect width="40%" height="100%" fill="#0d2845"></rect>' in body
    assert "127.0.0.1" not in body and "file:" not in body
    assert "<meta" not in body.lower()


@pytest.fixture()
def internal_service() -> Iterator[tuple[str, list[str]]]:
    hits: list[str] = []

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            hits.append(self.path)
            self.send_response(200)
            self.send_header("content-length", "0")
            self.end_headers()

        def log_message(self, *args: object) -> None:
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{server.server_port}/", hits
    server.shutdown()
    server.server_close()


@pytest.mark.skipif(shutil.which("chromium") is None, reason="needs Chromium")
def test_the_browser_has_no_network_even_if_the_page_navigates(
    static: Path, monkeypatch: pytest.MonkeyPatch, internal_service: tuple[str, list[str]]
) -> None:
    """The browser's own limit, tested with the tag filter out of the way."""
    url, hits = internal_service
    # A tiny page prints before the refresh fires and would pass regardless.
    rows = "<p>row</p>" * 3000
    monkeypatch.setattr(
        sheet_pdf_service,
        "document",
        lambda sheet, *, lang: (
            f'<!doctype html><meta http-equiv="refresh" content="0;url={url}">{sheet}'
        ),
    )
    browser = shutil.which("chromium")
    assert browser is not None
    monkeypatch.setattr(sheet_pdf_service, "find_browser", lambda: Path(browser))
    monkeypatch.setattr(sheet_pdf_service, "TIMEOUT_S", 15)

    try:
        sheet_pdf_service.print_sheet(rows, lang="en")
    except sheet_pdf_service.AppError as exc:
        assert exc.code == "PDF_NOT_AVAILABLE"
    assert hits == []


def test_an_elevated_server_keeps_the_browser_elevated_so_it_prints(
    api_db: Session, static: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # Edge launched from an elevated process on a desktop session relaunches itself
    # de-elevated and exits at once without printing, so every print answered 503.
    seen: list[str] = []

    class FakeBrowser:
        def __init__(self, args: list[str], **_: object) -> None:
            seen.extend(args)
            if "--do-not-de-elevate" in args:
                out = next(a for a in args if a.startswith("--print-to-pdf=")).split("=", 1)[1]
                Path(out).write_bytes(b"%PDF-sheet")

        def wait(self, timeout: float | None = None) -> int:
            return 0

    monkeypatch.setattr(sheet_pdf_service, "sys", SimpleNamespace(platform="win32"))
    monkeypatch.setattr(sheet_pdf_service, "find_browser", lambda: Path("msedge.exe"))
    monkeypatch.setattr(sheet_pdf_service.subprocess, "Popen", FakeBrowser)

    r = _post(api_db, {"html": SHEET, "lang": "en"})

    assert r.status_code == 200, seen
    assert base64.b64decode(r.text) == b"%PDF-sheet"


def test_host_without_a_browser_gets_a_clear_503(
    api_db: Session, static: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(sheet_pdf_service, "find_browser", lambda: None)

    r = _post(api_db, {"html": SHEET, "lang": "en"})

    assert r.status_code == 503
    assert r.json()["error"]["code"] == "PDF_BROWSER_UNAVAILABLE"
