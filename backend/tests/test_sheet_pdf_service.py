"""Which browser prints a sheet, and how it is launched, on Windows and Linux."""

from __future__ import annotations

import os
import time
from pathlib import Path
from types import SimpleNamespace

import pymupdf
import pytest

from app.services import sheet_pdf_service

_WINDOWS = SimpleNamespace(platform="win32")
_LINUX = SimpleNamespace(platform="linux")


def _settings(monkeypatch: pytest.MonkeyPatch, path: str = "", no_sandbox: bool = False) -> None:
    settings = SimpleNamespace(pdf_browser_path=path, pdf_browser_no_sandbox=no_sandbox)
    monkeypatch.setattr(sheet_pdf_service, "get_settings", lambda: settings)


def _on_path(monkeypatch: pytest.MonkeyPatch, *names: str) -> None:
    monkeypatch.setattr(
        sheet_pdf_service.shutil,
        "which",
        lambda name: f"/usr/bin/{name}" if name in names else None,
    )


def _file(path: Path) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"")
    return path


@pytest.mark.parametrize(
    "name",
    ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable", "msedge"],
)
def test_linux_finds_an_installed_browser(monkeypatch: pytest.MonkeyPatch, name: str) -> None:
    _settings(monkeypatch)
    monkeypatch.setattr(sheet_pdf_service, "sys", _LINUX)
    _on_path(monkeypatch, name)

    assert sheet_pdf_service.find_browser() == Path(f"/usr/bin/{name}")


def test_linux_falls_back_to_the_newest_playwright_chromium(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    _settings(monkeypatch)
    monkeypatch.setattr(sheet_pdf_service, "sys", _LINUX)
    _on_path(monkeypatch)
    monkeypatch.delenv("PLAYWRIGHT_BROWSERS_PATH", raising=False)
    assert sheet_pdf_service.find_browser() is None

    _file(tmp_path / "chromium-999" / "chrome-linux" / "chrome")
    newest = _file(tmp_path / "chromium-1208" / "chrome-linux64" / "chrome")
    monkeypatch.setenv("PLAYWRIGHT_BROWSERS_PATH", str(tmp_path))

    assert sheet_pdf_service.find_browser() == newest


def test_windows_prefers_edge_from_the_install_locations(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    _settings(monkeypatch)
    monkeypatch.setattr(sheet_pdf_service, "sys", _WINDOWS)
    _on_path(monkeypatch, "chromium")
    for name in ("ProgramFiles(x86)", "ProgramFiles", "LocalAppData"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("ProgramFiles", str(tmp_path))
    assert sheet_pdf_service.find_browser() is None

    _file(tmp_path / "Google/Chrome/Application/chrome.exe")
    edge = _file(tmp_path / "Microsoft/Edge/Application/msedge.exe")

    assert sheet_pdf_service.find_browser() == edge


@pytest.mark.parametrize("host", [_WINDOWS, _LINUX], ids=["windows", "linux"])
def test_a_configured_browser_is_used_and_never_swapped_for_another(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, host: SimpleNamespace
) -> None:
    monkeypatch.setattr(sheet_pdf_service, "sys", host)
    _on_path(monkeypatch, "chromium")
    chosen = _file(tmp_path / "my-browser")
    _settings(monkeypatch, str(chosen))
    assert sheet_pdf_service.find_browser() == chosen

    _settings(monkeypatch, str(tmp_path / "gone"))
    assert sheet_pdf_service.find_browser() is None


@pytest.mark.parametrize("configured", ["./my-browser", "my-browser"])
def test_a_relative_configured_browser_is_not_looked_up_on_path(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, configured: str
) -> None:
    # A bare name handed to Popen is searched on PATH and may start another program.
    chosen = _file(tmp_path / "my-browser")
    monkeypatch.chdir(tmp_path)
    _settings(monkeypatch, configured)

    assert str(sheet_pdf_service.find_browser()) == str(chosen)


def _launch_args(monkeypatch: pytest.MonkeyPatch, host: SimpleNamespace) -> list[str]:
    seen: list[str] = []

    class FakeBrowser:
        def __init__(self, args: list[str], **_: object) -> None:
            seen.extend(args)
            out = next(a for a in args if a.startswith("--print-to-pdf=")).split("=", 1)[1]
            Path(out).write_bytes(b"%PDF-sheet")

        def wait(self, timeout: float | None = None) -> int:
            return 0

    monkeypatch.setattr(sheet_pdf_service, "sys", host)
    monkeypatch.setattr(sheet_pdf_service, "find_browser", lambda: Path("browser"))
    monkeypatch.setattr(sheet_pdf_service, "document", lambda sheet, *, lang: sheet)
    monkeypatch.setattr(sheet_pdf_service.subprocess, "Popen", FakeBrowser)
    assert sheet_pdf_service.print_sheet("<p>x</p>", lang="en") == b"%PDF-sheet"
    return seen


@pytest.mark.parametrize("no_sandbox", [False, True])
def test_the_windows_command_line_does_not_change(
    monkeypatch: pytest.MonkeyPatch, no_sandbox: bool
) -> None:
    _settings(monkeypatch, no_sandbox=no_sandbox)

    args = _launch_args(monkeypatch, _WINDOWS)

    # The native path argument: stripping "file://" from the URI is wrong on Windows.
    out = next(a for a in args if a.startswith("--print-to-pdf=")).split("=", 1)[1]
    work = Path(out).parent
    assert args == [
        "browser",
        "--headless",
        "--disable-gpu",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-extensions",
        "--do-not-de-elevate",
        "--allow-file-access-from-files",
        "--proxy-server=http://127.0.0.1:9",
        "--proxy-bypass-list=<-loopback>",
        f"--user-data-dir={work / 'profile'}",
        "--no-pdf-header-footer",
        f"--print-to-pdf={work / 'sheet.pdf'}",
        (work / "sheet.html").as_uri(),
    ]


def test_linux_keeps_the_sandbox_and_the_network_block_by_default(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _settings(monkeypatch)

    args = _launch_args(monkeypatch, _LINUX)

    assert "--do-not-de-elevate" not in args and "--no-sandbox" not in args
    assert "--proxy-server=http://127.0.0.1:9" in args
    assert "--proxy-bypass-list=<-loopback>" in args


def test_linux_drops_the_sandbox_only_when_configured(monkeypatch: pytest.MonkeyPatch) -> None:
    _settings(monkeypatch, no_sandbox=True)

    assert "--no-sandbox" in _launch_args(monkeypatch, _LINUX)


def _alive(pid: int) -> bool:
    try:
        state = Path(f"/proc/{pid}/stat").read_text(encoding="utf-8")
    except FileNotFoundError:
        return False
    return state.rpartition(")")[2].split()[0] != "Z"


@pytest.mark.skipif(not Path("/proc/self/stat").is_file(), reason="needs Linux")
def test_a_hung_browser_is_killed_with_its_children(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    child_pid = tmp_path / "child.pid"
    browser = tmp_path / "hung-browser"
    browser.write_text(f"#!/bin/sh\nsleep 30 &\necho $! > '{child_pid}'\nwait\n", encoding="utf-8")
    browser.chmod(0o755)
    _settings(monkeypatch, str(browser))
    monkeypatch.setattr(sheet_pdf_service, "document", lambda sheet, *, lang: sheet)
    monkeypatch.setattr(sheet_pdf_service, "TIMEOUT_S", 1)

    with pytest.raises(sheet_pdf_service.AppError) as raised:
        sheet_pdf_service.print_sheet("<p>x</p>", lang="en")

    assert raised.value.code == "PDF_NOT_AVAILABLE"
    pid = int(child_pid.read_text(encoding="utf-8"))
    deadline = time.monotonic() + 5
    while _alive(pid) and time.monotonic() < deadline:
        time.sleep(0.05)
    survived = _alive(pid)
    if survived:
        os.kill(pid, 9)
    assert not survived


@pytest.mark.skipif(os.name == "nt", reason="the Windows print is checked on a Windows host")
def test_the_installed_browser_prints_a_bilingual_sheet(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    if sheet_pdf_service.find_browser() is None:
        pytest.skip("needs Chromium, Chrome or Edge")
    (tmp_path / "assets").mkdir()
    (tmp_path / "index.html").write_text(
        '<link rel="stylesheet" href="/assets/index.css">', encoding="utf-8"
    )
    (tmp_path / "assets" / "index.css").write_text("p{font-size:14pt}", encoding="utf-8")
    monkeypatch.setattr(sheet_pdf_service, "STATIC_DIR", tmp_path)

    pdf = sheet_pdf_service.print_sheet("<p>تقرير الإجازات</p><p>Leave report</p>", lang="ar")

    with pymupdf.open(stream=pdf, filetype="pdf") as doc:
        assert doc.page_count == 1
        text = doc[0].get_text()
    assert "Leave report" in text
    assert any("\u0600" <= c <= "\u06ff" or "\ufb50" <= c <= "\ufeff" for c in text)


def test_the_register_keeps_its_status_icons_and_colour_marks(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(sheet_pdf_service, "_stylesheet", lambda: "")
    sheet = (
        '<table><tbody><tr data-mark="absent"><td data-col="colState" onclick="x()">'
        '<svg viewBox="0 0 24 24" stroke="currentColor"><circle cx="12" cy="12" r="10"></circle>'
        '<path d="m15 9-6 6"></path></svg></td></tr></tbody></table>'
    )

    printed = sheet_pdf_service.document(sheet, lang="ar")

    assert 'data-mark="absent"' in printed
    assert 'data-col="colState"' in printed
    assert '<circle cx="12" cy="12" r="10">' in printed
    assert '<path d="m15 9-6 6">' in printed
    assert "onclick" not in printed
