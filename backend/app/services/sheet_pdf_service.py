"""Print an on-screen sheet to PDF with the host's own Chromium browser.

The client posts the printable sheet's HTML (the same DOM «Print» prints); this
wraps it in the app's built stylesheet and runs Edge, Chrome or Chromium headless
with ``--print-to-pdf``, so the file matches the browser's print: fonts, RTL, page
breaks, the ``@page`` margin boxes.

Posted HTML is untrusted. Only the report's own layout tags are kept, because a
CSP does not stop a page from navigating (``<meta http-equiv="refresh">``) to an
internal address or a file. The page's CSP then allows no scripts, no network
and no ``file:`` images: the only image (the brand wordmark) is inlined as a
data URI here, and ``file:`` is allowed for fonts only (the app's own). The
browser itself gets a proxy that does not exist, a throwaway profile and a
timeout; a hung run is killed with its whole process tree.
"""

from __future__ import annotations

import base64
import logging
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
from pathlib import Path

import nh3

from app.api.errors import AppError
from app.config import get_settings

log = logging.getLogger(__name__)

STATIC_DIR = Path(__file__).resolve().parents[1] / "static"
TIMEOUT_S = 60

# Looked up on PATH off Windows, first match wins.
_POSIX_BROWSERS = (
    "chromium",
    "chromium-browser",
    "google-chrome",
    "google-chrome-stable",
    "microsoft-edge",
    "msedge",
)

_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src file: data:"
_BRAND_SRC = re.compile(r'src="/brand/([\w.-]+\.png)"')
_TAGS = {
    *("b", "bdi", "br", "caption", "col", "colgroup", "dd", "div", "dl", "dt", "em"),
    *("circle", "figcaption", "figure", "footer", "h1", "h2", "h3", "h4", "header", "i", "img"),
    *(
        "li",
        "line",
        "ol",
        "p",
        "path",
        "polyline",
        "rect",
        "section",
        "small",
        "span",
        "strong",
        "sub",
        "sup",
        "svg",
    ),
    *("table", "tbody", "td", "tfoot", "th", "thead", "time", "tr", "u", "ul"),
}
_ATTRIBUTES = {
    "*": {"aria-hidden", "aria-label", "class", "dir", "lang", "role", "style"}
    # Row verdict, shift and column names that the register's print rules read.
    | {"data-mark", "data-shift", "data-col"},
    "circle": {"cx", "cy", "r"},
    "col": {"span"},
    "img": {"alt", "height", "src", "width"},
    "line": {"x1", "x2", "y1", "y2"},
    "path": {"d"},
    "polyline": {"points"},
    "rect": {"fill", "height", "rx", "ry", "width", "x", "y"},
    "svg": {
        *("fill", "height", "stroke", "stroke-linecap", "stroke-linejoin", "stroke-width"),
        *("viewBox", "width"),
    },
    "td": {"colspan", "rowspan"},
    "th": {"colspan", "rowspan", "scope"},
}


def _playwright_chromium() -> Path | None:
    """The newest Chromium under ``PLAYWRIGHT_BROWSERS_PATH``, if that is set."""
    root = os.environ.get("PLAYWRIGHT_BROWSERS_PATH")
    if not root:
        return None
    builds = Path(root).glob("chromium-*/chrome-linux*/chrome")
    return max(builds, key=lambda exe: int(exe.parts[-3].rpartition("-")[2]), default=None)


def find_browser() -> Path | None:
    """``GSSG_PDF_BROWSER_PATH`` if set. Otherwise Edge, then Chrome, from the
    standard Windows install locations; elsewhere Chromium, Chrome or Edge on
    ``PATH``, then Playwright's Chromium."""
    if configured := get_settings().pdf_browser_path:
        # An explicit choice is never swapped for another browser. Absolute, or
        # "./name" becomes a bare "name" that the launch searches PATH for. Links
        # are not followed: a snap browser is a link that must keep its name.
        if (exe := Path(configured).absolute()).is_file():
            return exe
        log.warning("GSSG_PDF_BROWSER_PATH is not a file: %s", configured)
        return None
    if sys.platform != "win32":
        for name in _POSIX_BROWSERS:
            if found := shutil.which(name):
                return Path(found)
        return _playwright_chromium()
    roots = [os.environ.get(k) for k in ("ProgramFiles(x86)", "ProgramFiles", "LocalAppData")]
    for rel in ("Microsoft/Edge/Application/msedge.exe", "Google/Chrome/Application/chrome.exe"):
        for root in roots:
            if root and (exe := Path(root) / rel).is_file():
                return exe
    return None


def _stylesheet() -> str:
    """The built app CSS (the one ``index.html`` links), with its root-relative
    ``/assets/`` font URLs pointed at the static dir on disk."""
    index = (STATIC_DIR / "index.html").read_text(encoding="utf-8")
    href = re.search(r'<link rel="stylesheet"[^>]*href="(/assets/[^"]+\.css)"', index)
    if href is None:
        raise AppError("PDF_NOT_AVAILABLE", "The app stylesheet is missing.", http_status=503)
    css = (STATIC_DIR / href.group(1).lstrip("/")).read_text(encoding="utf-8")
    return css.replace("url(/assets/", f"url({(STATIC_DIR / 'assets').as_uri()}/")


def _inline_brand(match: re.Match[str]) -> str:
    path = STATIC_DIR / "brand" / match.group(1)
    if not path.is_file():
        return 'src=""'
    return f'src="data:image/png;base64,{base64.b64encode(path.read_bytes()).decode("ascii")}"'


def document(sheet_html: str, *, lang: str) -> str:
    """The sheet as a standalone page, laid out as it is in the app (``#root``
    carries the print rules that flatten backgrounds)."""
    clean = nh3.clean(sheet_html, tags=_TAGS, attributes=_ATTRIBUTES, url_schemes={"data"})
    body = _BRAND_SRC.sub(_inline_brand, clean)
    direction = "rtl" if lang == "ar" else "ltr"
    return (
        f'<!doctype html><html lang="{lang}" dir="{direction}"><head><meta charset="utf-8">'
        f'<meta http-equiv="Content-Security-Policy" content="{_CSP}">'
        f"<style>{_stylesheet()}</style></head>"
        f'<body><div id="root">{body}</div></body></html>'
    )


def _kill_tree(proc: subprocess.Popen[bytes]) -> None:
    if sys.platform == "win32":
        subprocess.run(
            ["taskkill", "/T", "/F", "/PID", str(proc.pid)], check=False, capture_output=True
        )
    else:
        # The browser leads its own session, so this takes its children too.
        os.killpg(proc.pid, signal.SIGKILL)
    proc.wait()


def print_sheet(sheet_html: str, *, lang: str) -> bytes:
    """The sheet printed to PDF bytes. 503 when no browser is installed or the
    print fails."""
    browser = find_browser()
    if browser is None:
        raise AppError(
            "PDF_BROWSER_UNAVAILABLE",
            "No supported Chromium/Edge browser is installed on the server.",
            http_status=503,
        )
    if sys.platform == "win32":
        # From an elevated server on a desktop session the browser otherwise
        # relaunches itself de-elevated and exits without printing.
        host_flags = ["--do-not-de-elevate"]
    else:
        host_flags = ["--no-sandbox"] if get_settings().pdf_browser_no_sandbox else []
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
        work = Path(tmp)
        page = work / "sheet.html"
        page.write_text(document(sheet_html, lang=lang), encoding="utf-8")
        out = work / "sheet.pdf"
        proc = subprocess.Popen(
            [
                str(browser),
                "--headless",
                "--disable-gpu",
                "--no-first-run",
                "--no-default-browser-check",
                "--disable-extensions",
                *host_flags,
                "--allow-file-access-from-files",
                # No network: nothing listens on the proxy. Chromium skips a
                # proxy for loopback and link-local unless told otherwise.
                "--proxy-server=http://127.0.0.1:9",
                "--proxy-bypass-list=<-loopback>",
                f"--user-data-dir={work / 'profile'}",
                "--no-pdf-header-footer",
                f"--print-to-pdf={out}",
                page.as_uri(),
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,  # ignored on Windows
        )
        try:
            proc.wait(timeout=TIMEOUT_S)
        except subprocess.TimeoutExpired:
            _kill_tree(proc)
        if not out.is_file() or out.stat().st_size == 0:
            raise AppError(
                "PDF_NOT_AVAILABLE", "The browser could not print the report.", http_status=503
            )
        return out.read_bytes()
