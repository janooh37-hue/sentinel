"""sentinel-wt markers: which PR events start, refresh, or cancel a worktree's removal countdown."""

from __future__ import annotations

import argparse
import hashlib
import hmac
import importlib.util
import json
import select
import socket
import subprocess
import sys
import threading
import time
import urllib.request
from collections.abc import Iterator
from http.server import HTTPServer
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


def _fake_gh(
    monkeypatch: pytest.MonkeyPatch, wt: ModuleType, prs: list[dict[str, Any]], fail: bool = False
) -> None:
    """`gh pr list` as GitHub answers it: newest first, `--head` filters, `--limit` cuts.

    Other commands (git) run for real; `fail` makes every gh call exit 1 (GitHub unreachable)."""
    monkeypatch.setattr(wt.shutil, "which", lambda name: f"/usr/bin/{name}")
    newest_first = sorted(prs, key=lambda pr: -pr["number"])
    real_run = subprocess.run

    def run(cmd: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
        if cmd[0] != "gh":
            return real_run(cmd, **kwargs)
        if fail:
            return subprocess.CompletedProcess(cmd, 1, stdout="", stderr="error connecting")
        head = cmd[cmd.index("--head") + 1] if "--head" in cmd else None
        limit = int(cmd[cmd.index("--limit") + 1])
        rows = [pr for pr in newest_first if head in (None, pr["headRefName"])][:limit]
        return subprocess.CompletedProcess(cmd, 0, stdout=json.dumps(rows), stderr="")

    monkeypatch.setattr(wt.subprocess, "run", run)


def _git(cwd: Path, *args: str) -> None:
    subprocess.run(["git", "-C", str(cwd), *args], check=True, capture_output=True)


@pytest.fixture
def repo(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """A checkout of a bare origin with a merged branch `feat/x` in `.worktrees/x`."""
    for var in ("GIT_AUTHOR", "GIT_COMMITTER"):
        monkeypatch.setenv(f"{var}_NAME", "test")
        monkeypatch.setenv(f"{var}_EMAIL", "test@example.com")
    origin, main = tmp_path / "origin.git", tmp_path / "main"
    _git(tmp_path, "init", "-q", "--bare", "-b", "main", str(origin))
    _git(tmp_path, "clone", "-q", str(origin), str(main))
    ignored = [".worktrees/", "data/", ".mypy_cache/", "node_modules/", ".tmp/", "**/.impeccable/"]
    ignored.append(".env")
    (main / ".gitignore").write_text("\n".join(ignored) + "\n")
    _git(main, "add", ".gitignore")
    _git(main, "commit", "-q", "-m", "init")
    _git(main, "push", "-q", "origin", "HEAD:main")
    _git(main, "worktree", "add", "-q", "-b", "feat/x", ".worktrees/x", "origin/main")
    return main


def _gc(wt: ModuleType, repo: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    _fake_gh(monkeypatch, wt, [])  # GitHub answers; the branch has no other PR
    wt.write_marker(wt.Marker("feat/x", 0.0, True, 1, None, "github"))
    wt.cmd_gc(argparse.Namespace(repo=str(repo), apply=True, idle_days=0))


def test_gc_keeps_a_marked_worktree_when_github_cannot_confirm_the_pr_state(
    wt: ModuleType, repo: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _fake_gh(monkeypatch, wt, [], fail=True)
    wt.write_marker(wt.Marker("feat/x", 0.0, False, 502, None, "github"))

    wt.cmd_gc(argparse.Namespace(repo=str(repo), apply=True, idle_days=0))

    assert (repo / ".worktrees" / "x").exists(), "gc removed a worktree whose PR may be open"


def test_gc_keeps_a_worktree_whose_pr_reopens_during_the_run(
    wt: ModuleType, repo: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _fake_gh(monkeypatch, wt, [])
    wt.write_marker(wt.Marker("feat/x", 0.0, False, 502, None, "github"))
    reconcile = wt.reconcile_from_github

    def reconcile_then_reopen(branches: set[str], markers: dict[str, Any]) -> set[str]:
        verified: set[str] = reconcile(branches, markers)
        wt.marker_path("feat/x").unlink()  # the "reopened" webhook lands meanwhile
        return verified

    monkeypatch.setattr(wt, "reconcile_from_github", reconcile_then_reopen)

    wt.cmd_gc(argparse.Namespace(repo=str(repo), apply=True, idle_days=0))

    assert (repo / ".worktrees" / "x").exists(), "gc removed a worktree whose PR reopened"


@pytest.mark.parametrize(
    "local_file", ["data/gssg.db", ".impeccable/live/session.json", "backend/.env"]
)
def test_gc_keeps_a_worktree_holding_ignored_local_data(
    wt: ModuleType, repo: Path, monkeypatch: pytest.MonkeyPatch, local_file: str
) -> None:
    kept = repo / ".worktrees" / "x" / local_file
    kept.parent.mkdir(parents=True, exist_ok=True)
    kept.write_text("local rows")

    _gc(wt, repo, monkeypatch)

    assert kept.exists(), "gc deleted ignored local data"


def test_gc_removes_a_worktree_holding_only_caches_logs_and_scratch(
    wt: ModuleType, repo: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    worktree = repo / ".worktrees" / "x"
    (worktree / "data" / "vault").mkdir(parents=True)  # a test run leaves this empty dir
    disposable = (
        ".mypy_cache/x.json",
        "frontend/node_modules/a/index.js",
        ".tmp/brief.md",
        "data/logs/gssg.log",
        ".impeccable/hook.cache.json",
    )
    for rel in disposable:
        (worktree / rel).parent.mkdir(parents=True, exist_ok=True)
        (worktree / rel).write_text("x")

    _gc(wt, repo, monkeypatch)

    assert not worktree.exists()


def test_reconcile_finds_a_closed_pr_older_than_the_newest_page(
    wt: ModuleType, monkeypatch: pytest.MonkeyPatch
) -> None:
    newer = [_pr(n, f"other-{n}", "OPEN") for n in range(1000, 1400)]
    _fake_gh(monkeypatch, wt, [*newer, _pr(10, "old-branch", "CLOSED", "2026-11-01T00:00:00Z")])
    markers: dict[str, Any] = {}

    wt.reconcile_from_github({"old-branch"}, markers)

    assert [marker.pr for marker in wt.read_markers().values()] == [10]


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
    server = HTTPServer(("127.0.0.1", 0), wt.WebhookHandler)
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


def test_webhook_drops_a_connection_that_never_sends_its_body(
    wt: ModuleType, webhook: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(wt, "REQUEST_TIMEOUT", 0.5, raising=False)
    port = int(webhook.split(":")[2].split("/")[0])
    with socket.create_connection(("127.0.0.1", port)) as client:
        client.sendall(b"POST /worktree-gc HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\n")
        client.settimeout(5)
        try:
            reply = client.recv(1)
        except TimeoutError:
            reply = None

    assert reply == b"", "the server kept an incomplete request open"


def test_webhook_drops_a_client_that_trickles_bytes(
    wt: ModuleType, webhook: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(wt, "REQUEST_TIMEOUT", 0.5, raising=False)
    port = int(webhook.split(":")[2].split("/")[0])
    started, closed = time.monotonic(), False
    with socket.create_connection(("127.0.0.1", port)) as client:
        client.sendall(b"POST /worktree-gc HTTP/1.1\r\nHost: x\r\nContent-Length: 1000\r\n\r\n")
        while not closed and time.monotonic() - started < 3:
            try:
                client.sendall(b"x")  # one byte, well inside the per-read timeout
                readable, _, _ = select.select([client], [], [], 0.2)
                closed = bool(readable) and client.recv(1) == b""
            except OSError:
                closed = True

    assert closed, "a client sending one byte every 0.2 s kept the connection for 3 s"


def test_seed_refresh_removes_files_the_seed_does_not_track(wt: ModuleType, repo: Path) -> None:
    wt.refresh_seed(repo)
    stale = repo / ".worktrees" / ".seed" / "frontend" / "node_modules" / "pkg" / "index.js"
    stale.parent.mkdir(parents=True)
    stale.write_text("x")

    wt.refresh_seed(repo)

    assert not stale.exists()


def test_seed_refresh_does_not_depend_on_the_package_registry(
    wt: ModuleType, repo: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def registry_down(path: Path) -> None:
        raise RuntimeError("pnpm install failed")

    monkeypatch.setattr(wt, "install_frontend_deps", registry_down)
    try:
        wt.refresh_seed(repo)
    except RuntimeError:
        pytest.fail("seed refresh failed on a package registry error")

    assert (repo / ".worktrees" / ".seed" / ".gitignore").is_file()


def test_reconcile_counts_down_from_the_latest_close_not_the_highest_pr_number(
    wt: ModuleType, monkeypatch: pytest.MonkeyPatch
) -> None:
    late_close = wt.parse_time("2026-11-29T00:00:00Z")
    wt.write_marker(wt.Marker("release-fix", late_close, False, 400, "sha400", "webhook"))
    markers = wt.read_markers()
    _fake_gh(
        monkeypatch,
        wt,
        [
            _pr(400, "release-fix", "CLOSED", "2026-11-29T00:00:00Z"),
            _pr(502, "release-fix", "CLOSED", "2026-11-01T00:00:00Z"),
        ],
    )

    wt.reconcile_from_github({"release-fix"}, markers)

    marker = wt.read_markers()["release-fix"]
    assert (marker.pr, marker.closed_at) == (400, late_close)


def test_reconcile_marks_the_latest_close_not_the_highest_pr_number(
    wt: ModuleType, monkeypatch: pytest.MonkeyPatch
) -> None:
    _fake_gh(
        monkeypatch,
        wt,
        [
            _pr(400, "release-fix", "CLOSED", "2026-11-29T00:00:00Z"),
            _pr(502, "release-fix", "CLOSED", "2026-11-01T00:00:00Z"),
        ],
    )

    wt.reconcile_from_github({"release-fix"}, {})

    marker = wt.read_markers()["release-fix"]
    assert (marker.pr, marker.closed_at) == (400, wt.parse_time("2026-11-29T00:00:00Z"))


def test_reconcile_open_pr_wins_over_a_later_numbered_closed_pr(
    wt: ModuleType, monkeypatch: pytest.MonkeyPatch
) -> None:
    _fake_gh(
        monkeypatch,
        wt,
        [
            _pr(400, "release-fix", "OPEN"),
            _pr(502, "release-fix", "CLOSED", "2026-11-29T00:00:00Z"),
        ],
    )
    markers: dict[str, Any] = {}

    wt.reconcile_from_github({"release-fix"}, markers)

    assert not wt.marker_path("release-fix").exists()


def test_reconcile_later_close_restarts_a_manual_mark(
    wt: ModuleType, monkeypatch: pytest.MonkeyPatch
) -> None:
    wt.write_marker(
        wt.Marker("writer-fix", wt.parse_time("2026-11-01T00:00:00Z"), False, None, None, "manual")
    )
    markers = wt.read_markers()
    _fake_gh(monkeypatch, wt, [_pr(600, "writer-fix", "CLOSED", "2026-11-29T00:00:00Z")])

    wt.reconcile_from_github({"writer-fix"}, markers)

    assert wt.read_markers()["writer-fix"].closed_at == wt.parse_time("2026-11-29T00:00:00Z")
