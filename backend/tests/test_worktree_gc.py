"""sentinel-wt markers: which PR events start, refresh, or cancel a worktree's removal countdown."""

from __future__ import annotations

import hashlib
import hmac
import importlib.util
import json
import subprocess
import sys
import threading
import urllib.request
from collections.abc import Iterator
from pathlib import Path
from types import ModuleType
from typing import Any

import pytest

if sys.platform == "win32":
    pytest.skip("sentinel-wt runs on Linux (dtop) only", allow_module_level=True)

ROOT = Path(__file__).resolve().parents[2]
SECRET = b"test-secret"


def _load(monkeypatch: pytest.MonkeyPatch) -> ModuleType:
    spec = importlib.util.spec_from_file_location(
        "sentinel_worktrees", ROOT / "scripts" / "worktree_gc" / "worktrees.py"
    )
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    monkeypatch.setitem(sys.modules, spec.name, module)  # dataclasses resolve their module
    spec.loader.exec_module(module)
    return module


@pytest.fixture
def wt(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> ModuleType:
    module = _load(monkeypatch)
    monkeypatch.setattr(module, "STATE_DIR", tmp_path)
    return module


def _fake_gh(monkeypatch: pytest.MonkeyPatch, wt: ModuleType, prs: list[dict[str, Any]]) -> None:
    monkeypatch.setattr(wt.shutil, "which", lambda name: f"/usr/bin/{name}")

    def run(cmd: list[str], **_: object) -> subprocess.CompletedProcess[str]:
        return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps(prs), stderr="")

    monkeypatch.setattr(wt.subprocess, "run", run)


def _pr(
    number: int, branch: str, state: str, closed: str | None = None, cross: bool = False
) -> dict[str, Any]:
    return {
        "number": number,
        "headRefName": branch,
        "headRefOid": f"sha{number}",
        "state": state,
        "closedAt": closed,
        "isCrossRepository": cross,
    }


def test_reconcile_ignores_fork_pr_with_a_matching_branch_name(
    wt: ModuleType, monkeypatch: pytest.MonkeyPatch
) -> None:
    _fake_gh(monkeypatch, wt, [_pr(5, "release-fix", "CLOSED", "2026-11-20T10:00:00Z", True)])
    markers: dict[str, Any] = {}

    wt.reconcile_from_github({"release-fix"}, markers)

    assert markers == {}
    assert not wt.marker_path("release-fix").exists()


def test_reconcile_open_pr_cancels_a_manual_mark(
    wt: ModuleType, monkeypatch: pytest.MonkeyPatch
) -> None:
    wt.write_marker(wt.Marker("writer-fix", 1.0, False, None, None, "manual"))
    markers = wt.read_markers()
    _fake_gh(monkeypatch, wt, [_pr(7, "writer-fix", "OPEN")])

    wt.reconcile_from_github({"writer-fix"}, markers)

    assert "writer-fix" not in markers
    assert not wt.marker_path("writer-fix").exists()


def test_reconcile_restarts_the_countdown_for_a_later_pr_on_the_same_branch(
    wt: ModuleType, monkeypatch: pytest.MonkeyPatch
) -> None:
    old_close = wt.parse_time("2026-11-01T00:00:00Z")
    wt.write_marker(wt.Marker("release-fix", old_close, False, 400, "sha400", "github"))
    markers = wt.read_markers()
    _fake_gh(
        monkeypatch,
        wt,
        [
            _pr(400, "release-fix", "CLOSED", "2026-11-01T00:00:00Z"),
            _pr(502, "release-fix", "CLOSED", "2026-11-29T00:00:00Z"),
        ],
    )

    wt.reconcile_from_github({"release-fix"}, markers)

    marker = wt.read_markers()["release-fix"]
    assert (marker.pr, marker.closed_at) == (502, wt.parse_time("2026-11-29T00:00:00Z"))


@pytest.fixture
def webhook(wt: ModuleType, monkeypatch: pytest.MonkeyPatch) -> Iterator[str]:
    monkeypatch.setattr(wt.WebhookHandler, "secret", SECRET)
    server = wt.ThreadingHTTPServer(("127.0.0.1", 0), wt.WebhookHandler)
    thread = threading.Thread(target=server.serve_forever)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_address[1]}/worktree-gc"
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


def _post_closed(url: str, head_repo: str) -> str:
    body = json.dumps(
        {
            "action": "closed",
            "repository": {"full_name": "janooh37-hue/sentinel"},
            "pull_request": {
                "number": 9,
                "merged": False,
                "closed_at": "2026-11-20T10:00:00Z",
                "head": {"ref": "release-fix", "sha": "abc", "repo": {"full_name": head_repo}},
            },
        }
    ).encode()
    signature = "sha256=" + hmac.new(SECRET, body, hashlib.sha256).hexdigest()
    request = urllib.request.Request(
        url, body, {"X-GitHub-Event": "pull_request", "X-Hub-Signature-256": signature}
    )
    with urllib.request.urlopen(request) as response:
        return str(response.read().decode())


def test_webhook_ignores_a_closed_fork_pr(wt: ModuleType, webhook: str) -> None:
    _post_closed(webhook, "someone-else/sentinel")

    assert not wt.marker_path("release-fix").exists()


def test_webhook_marks_a_closed_pr_from_this_repository(wt: ModuleType, webhook: str) -> None:
    _post_closed(webhook, "janooh37-hue/sentinel")

    assert wt.read_markers()["release-fix"].pr == 9
