#!/usr/bin/env python3
"""Cheap feature worktrees on dtop, removed automatically after their PR merges or closes.

Subcommands:
  new <name> [-b BRANCH] [--base REF]   Create .worktrees/<name> from a reflink copy of the seed.
  seed                                  Create or refresh the seed (.worktrees/.seed) at origin/main.
  gc [--apply] [--idle-days N]          Remove ended worktrees idle for N days (dry run by default).
  mark <branch>...                      Start the countdown by hand (no PR needed).
  serve-webhook                         Receive GitHub `pull_request` webhooks and mark ended branches.

The seed is a clean checkout of origin/main (no dependencies: `new` installs its own). `new` copies it
with `cp --reflink=always` (btrfs/XFS share the file data), reuses its index, and lets
`git reset --hard` rewrite only the files that differ from the base. A new worktree then holds
almost no data of its own. Without a usable seed, `new` falls back to a plain `git worktree add`.

A merged or closed PR writes a marker (webhook, or the GitHub reconcile in `gc`); reopening the
PR, or opening a new one from the branch, removes it. `gc` removes a marked worktree once nothing
touched it for --idle-days after the close, it has no uncommitted or untracked changes, its ignored
files are only caches, logs or scratch (see DISPOSABLE_DIRS), it is not locked, and no process runs
inside it. A merged branch with commits after the merge is kept. The local branch is deleted only
when origin/main contains its tip; otherwise it stays, so no commit is lost.
"""

from __future__ import annotations

import argparse
import contextlib
import fcntl
import hashlib
import hmac
import json
import os
import shutil
import socket
import subprocess
import sys
import threading
import time
from collections.abc import Iterator
from dataclasses import dataclass
from datetime import datetime
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import quote

GITHUB_REPO = "janooh37-hue/sentinel"
SEED_NAME = ".seed"
STATE_DIR = (
    Path(os.environ.get("XDG_STATE_HOME", Path.home() / ".local/state")) / "sentinel-worktree-gc"
)
SECRET_FILE = (
    Path(os.environ.get("XDG_CONFIG_HOME", Path.home() / ".config"))
    / "sentinel-worktree-gc"
    / "webhook-secret"
)
# Real pull_request payloads here are 24-37 KB; a 65,536-character PR body still fits.
MAX_WEBHOOK_BYTES = 1024 * 1024
# A webhook client that stalls this long is dropped; the server handles one request at a time.
REQUEST_TIMEOUT = 10.0


def log(msg: str) -> None:
    print(msg, flush=True)


def git(repo: Path, *args: str, check: bool = True) -> str:
    proc = subprocess.run(
        ["git", "-C", str(repo), *args], capture_output=True, text=True, check=False
    )
    if check and proc.returncode != 0:
        raise RuntimeError(f"git {' '.join(args)} failed in {repo}: {proc.stderr.strip()}")
    return proc.stdout.strip()


def git_ok(repo: Path, *args: str) -> bool:
    return (
        subprocess.run(["git", "-C", str(repo), *args], capture_output=True, check=False).returncode
        == 0
    )


def main_checkout(start: Path) -> Path:
    common = Path(git(start, "rev-parse", "--path-format=absolute", "--git-common-dir"))
    return common.parent


def admin_dir(worktree: Path) -> Path:
    return Path(git(worktree, "rev-parse", "--path-format=absolute", "--git-dir"))


@contextlib.contextmanager
def seed_lock(repo: Path) -> Iterator[None]:
    lock_path = repo / ".worktrees" / ".seed.lock"
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    with lock_path.open("w") as fh:
        fcntl.flock(fh, fcntl.LOCK_EX)
        yield


def install_frontend_deps(worktree: Path) -> None:
    frontend = worktree / "frontend"
    if not (frontend / "pnpm-lock.yaml").exists():
        return
    for mode in ("--offline", "--prefer-offline"):
        proc = subprocess.run(
            ["pnpm", "install", mode, "--frozen-lockfile", "--reporter=silent"],
            cwd=frontend,
            check=False,
        )
        if proc.returncode == 0:
            return
    raise RuntimeError(f"pnpm install failed in {frontend}")


# ---------------------------------------------------------------- seed


def seed_path(repo: Path) -> Path:
    return repo / ".worktrees" / SEED_NAME


def refresh_seed(repo: Path, ref: str = "origin/main") -> None:
    seed = seed_path(repo)
    commit = git(repo, "rev-parse", f"{ref}^{{commit}}")
    with seed_lock(repo):
        if not (seed / ".git").exists():
            if seed.exists():
                shutil.rmtree(seed)
            git(repo, "worktree", "prune")
            git(repo, "worktree", "add", "-q", "--detach", str(seed), commit)
            git(repo, "worktree", "lock", "--reason", "worktree seed", str(seed))
        elif git(seed, "rev-parse", "HEAD") != commit:
            git(seed, "checkout", "-q", "--detach", "--force", commit)
        # Only tracked files belong in the seed; `new` installs dependencies itself.
        git(seed, "clean", "-q", "-fdx")
    log(f"seed at {commit[:10]}")


def seed_entries(seed: Path) -> list[Path]:
    """Top-level seed entries to copy: everything but .git and frontend/node_modules."""
    entries = [p for p in seed.iterdir() if p.name not in (".git", "frontend")]
    frontend = seed / "frontend"
    if frontend.is_dir():
        entries += [p for p in frontend.iterdir() if p.name != "node_modules"]
    return entries


def copy_from_seed(seed: Path, dest: Path) -> None:
    top = [p for p in seed_entries(seed) if p.parent == seed]
    front = [p for p in seed_entries(seed) if p.parent != seed]
    subprocess.run(
        ["cp", "-a", "--reflink=always", *map(str, top), f"{dest}/"],
        check=True,
        capture_output=True,
    )
    if front:
        (dest / "frontend").mkdir(exist_ok=True)
        subprocess.run(
            ["cp", "-a", "--reflink=always", *map(str, front), f"{dest}/frontend/"],
            check=True,
            capture_output=True,
        )


# ---------------------------------------------------------------- new


def cmd_new(args: argparse.Namespace) -> int:
    repo = main_checkout(Path.cwd())
    dest = repo / ".worktrees" / args.name
    if dest.exists():
        log(f"{dest} already exists")
        return 1
    if not args.no_fetch:
        git(repo, "fetch", "-q", "origin")
    base = git(repo, "rev-parse", f"{args.base}^{{commit}}")
    branch_args = ["-b", args.branch] if args.branch else ["--detach"]
    started = time.monotonic()
    seed = seed_path(repo)

    if not (seed / ".git").exists():
        refresh_seed(repo)

    with seed_lock(repo):
        git(repo, "worktree", "add", "-q", "--no-checkout", *branch_args, str(dest), base)
        try:
            copy_from_seed(seed, dest)
            shutil.copy2(admin_dir(seed) / "index", admin_dir(dest) / "index")
            seeded = True
        except (subprocess.CalledProcessError, OSError) as exc:
            log(f"seed copy failed ({exc}); falling back to a full checkout")
            for entry in dest.iterdir():
                if entry.name == ".git":
                    continue
                if entry.is_dir() and not entry.is_symlink():
                    shutil.rmtree(entry)
                else:
                    entry.unlink()
            (admin_dir(dest) / "index").unlink(missing_ok=True)
            seeded = False
    # The copied index carries the seed's inode/ctime; compare mtime and size only, so reset
    # rewrites just the files that differ between the seed commit and the base.
    git(
        dest, "-c", "core.checkStat=minimal", "-c", "core.trustctime=false", "reset", "-q", "--hard"
    )
    if not args.no_deps:
        install_frontend_deps(dest)
    how = "reflinked from seed" if seeded else "full checkout"
    log(f"{dest} ({how}) in {time.monotonic() - started:.2f}s")
    return 0


# ---------------------------------------------------------------- markers


@dataclass
class Marker:
    branch: str
    closed_at: float
    merged: bool
    pr: int | None
    head_sha: str | None
    source: str


def marker_path(branch: str) -> Path:
    return STATE_DIR / "closed" / f"{quote(branch, safe='')}.json"


def write_marker(marker: Marker) -> None:
    path = marker_path(marker.branch)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(marker.__dict__, indent=2))
    tmp.replace(path)


def read_marker(path: Path) -> Marker | None:
    try:
        data = json.loads(path.read_text())
        return Marker(**data)
    except (OSError, ValueError, TypeError):
        return None


def read_markers() -> dict[str, Marker]:
    out: dict[str, Marker] = {}
    for path in (STATE_DIR / "closed").glob("*.json"):
        marker = read_marker(path)
        if marker is None:
            log(f"ignoring unreadable marker {path}")
        else:
            out[marker.branch] = marker
    return out


def parse_time(value: str) -> float:
    return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()


def cmd_mark(args: argparse.Namespace) -> int:
    for branch in args.branches:
        write_marker(Marker(branch, time.time(), False, None, None, "manual"))
        log(f"marked {branch}")
    return 0


PR_FIELDS = "number,headRefName,headRefOid,state,closedAt,isCrossRepository"


def branch_prs(branch: str) -> list[dict[str, Any]] | None:
    """Every PR from this repository whose head is `branch` (None when gh fails)."""
    proc = subprocess.run(
        [
            "gh",
            "pr",
            "list",
            "-R",
            GITHUB_REPO,
            "--head",
            branch,
            "--state",
            "all",
            "--limit",
            "100",
            "--json",
            PR_FIELDS,
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        log(f"github reconcile skipped: {proc.stderr.strip()}")
        return None
    # A fork's branch only shares its name with a local branch.
    return [
        pr
        for pr in json.loads(proc.stdout)
        if pr["headRefName"] == branch and not pr["isCrossRepository"]
    ]


def reconcile_from_github(branches: set[str], markers: dict[str, Marker]) -> set[str]:
    """Catch up on PR closes and reopens whose webhook never arrived (dtop off, Funnel down).

    An open PR on the branch cancels any marker. Otherwise the most recent close counts, and a
    marker moves only forward to it, so the countdown never starts earlier than the last close.
    Returns the branches whose PR state GitHub confirmed in this run; only those may be removed.
    """
    verified: set[str] = set()
    if shutil.which("gh") is None:
        log("github reconcile skipped: gh not on PATH")
        return verified
    for branch in sorted(branches):
        prs = branch_prs(branch)
        if prs is None:
            return verified
        verified.add(branch)
        if not prs:
            continue
        marker = markers.get(branch)
        open_pr = next((pr for pr in prs if pr["state"] == "OPEN"), None)
        if open_pr is not None:
            if marker is not None:
                marker_path(branch).unlink(missing_ok=True)
                del markers[branch]
                log(f"unmarked {branch}: PR #{open_pr['number']} is open")
            continue
        pr = max(prs, key=lambda p: parse_time(p["closedAt"]))
        closed_at = parse_time(pr["closedAt"])
        if marker is not None and marker.closed_at >= closed_at:
            continue
        marker = Marker(
            branch, closed_at, pr["state"] == "MERGED", pr["number"], pr["headRefOid"], "github"
        )
        write_marker(marker)
        markers[branch] = marker
        log(f"marked {branch} from PR #{pr['number']} ({pr['state'].lower()})")
    return verified


# ---------------------------------------------------------------- gc


@dataclass
class Worktree:
    path: Path
    branch: str | None
    locked: bool


def list_worktrees(repo: Path) -> list[Worktree]:
    out: list[Worktree] = []
    current: dict[str, str] = {}
    for line in [*git(repo, "worktree", "list", "--porcelain").splitlines(), ""]:
        if line:
            key, _, value = line.partition(" ")
            current[key] = value
            continue
        if current:
            ref = current.get("branch")
            out.append(
                Worktree(
                    Path(current["worktree"]),
                    ref.removeprefix("refs/heads/") if ref else None,
                    "locked" in current,
                )
            )
        current = {}
    return out


def last_activity(wt: Worktree) -> float:
    """Newest mtime of a tracked file or of the worktree's HEAD/reflog (commits, checkouts)."""
    newest = 0.0
    files = git(wt.path, "ls-files", "-z").split("\0")
    for rel in files:
        if rel:
            with contextlib.suppress(OSError):
                newest = max(newest, (wt.path / rel).lstat().st_mtime)
    adm = admin_dir(wt.path)
    for name in ("HEAD", "logs/HEAD"):
        with contextlib.suppress(OSError):
            newest = max(newest, (adm / name).stat().st_mtime)
    return newest


def processes_inside(path: Path) -> list[int]:
    pids = []
    prefix = str(path.resolve())
    for proc in Path("/proc").iterdir():
        if not proc.name.isdigit():
            continue
        with contextlib.suppress(OSError):
            cwd = os.readlink(proc / "cwd")
            if cwd == prefix or cwd.startswith(prefix + "/"):
                pids.append(int(proc.name))
    return pids


# Ignored paths `gc` may delete with a worktree: dependency and tool caches anywhere, the
# repository's `.tmp/` scratch dir (throwaway venvs, agent briefs and handoffs), the app log a
# local backend or test run writes to `data/logs/`, and the impeccable hook's per-session cache.
# Any other ignored file (`data/gssg.db`, vault files, `.env`, plan files, impeccable /live state)
# is local data and keeps the worktree. Empty dirs are never listed.
DISPOSABLE_DIRS = {
    "node_modules",
    "__pycache__",
    ".mypy_cache",
    ".pytest_cache",
    ".ruff_cache",
    ".vite",
}
DISPOSABLE_PREFIXES = (".tmp/", "data/logs/")
DISPOSABLE_FILES = {".impeccable/hook.cache.json"}


def local_data(path: Path) -> list[str]:
    """Ignored files in the worktree that are not disposable caches, logs or scratch."""
    listing = git(path, "ls-files", "-z", "--others", "--ignored", "--exclude-standard")
    kept = []
    for rel in filter(None, listing.split("\0")):
        parts = rel.split("/")
        if (
            rel.startswith(DISPOSABLE_PREFIXES)
            or "/".join(parts[-2:]) in DISPOSABLE_FILES
            or not DISPOSABLE_DIRS.isdisjoint(parts[:-1])
        ):
            continue
        kept.append(rel)
    return kept


def gc_one(repo: Path, wt: Worktree, marker: Marker, args: argparse.Namespace) -> None:
    name = wt.path.name
    if wt.locked:
        log(f"keep   {name}: locked")
        return
    in_main = git_ok(repo, "merge-base", "--is-ancestor", wt.branch or "HEAD", "origin/main")
    if not in_main and marker.merged and marker.source != "manual":
        log(f"keep   {name}: commits after the merge")
        return
    if git(wt.path, "--no-optional-locks", "status", "--porcelain"):
        log(f"keep   {name}: uncommitted or untracked changes")
        return
    data = local_data(wt.path)
    if data:
        shown = ", ".join(data[:3]) + (f" (+{len(data) - 3} more)" if len(data) > 3 else "")
        log(f"keep   {name}: ignored local data {shown}")
        return
    pids = processes_inside(wt.path)
    if pids:
        log(f"keep   {name}: in use by pid {', '.join(map(str, pids[:5]))}")
        return
    idle = time.time() - max(marker.closed_at, last_activity(wt))
    idle_limit = args.idle_days * 86400
    if idle < idle_limit:
        left = (idle_limit - idle) / 86400
        log(f"wait   {name}: idle {idle / 86400:.1f}d, removed in {left:.1f}d")
        return
    if not args.apply:
        log(f"remove {name} (dry run; idle {idle / 86400:.1f}d)")
        return
    # The webhook may have unmarked the branch (PR reopened) since this run read the markers.
    if read_marker(marker_path(marker.branch)) != marker:
        log(f"keep   {name}: its marker changed during this run")
        return
    git(repo, "worktree", "remove", str(wt.path))
    marker_path(marker.branch).unlink(missing_ok=True)
    if in_main:
        git(repo, "branch", "-D", wt.branch or "")
        log(f"remove {name}: worktree and branch {wt.branch} deleted (in origin/main)")
    else:
        log(f"remove {name}: worktree deleted; branch {wt.branch} kept (not in origin/main)")


def cmd_gc(args: argparse.Namespace) -> int:
    repo = main_checkout(Path(args.repo) if args.repo else Path.cwd())
    git(repo, "fetch", "-q", "--prune", "origin")
    worktrees = [wt for wt in list_worktrees(repo) if wt.path != repo and wt.path.name != SEED_NAME]
    markers = read_markers()
    branches = {wt.branch for wt in worktrees if wt.branch}
    verified = reconcile_from_github(branches, markers)

    failures = 0
    for wt in worktrees:
        marker = markers.get(wt.branch or "")
        if marker is None:
            continue
        if wt.branch not in verified:
            log(f"keep   {wt.path.name}: GitHub did not confirm its PR state in this run")
            continue
        try:
            gc_one(repo, wt, marker, args)
        except RuntimeError as exc:
            failures += 1
            log(f"error  {wt.path.name}: {exc}")

    for branch in markers.keys() - branches:
        marker_path(branch).unlink(missing_ok=True)
    git(repo, "worktree", "prune")
    return 1 if failures else 0


# ---------------------------------------------------------------- webhook


class WebhookHandler(BaseHTTPRequestHandler):
    secret: bytes = b""

    def setup(self) -> None:
        # `timeout` bounds each recv; the deadline bounds the whole connection, so a client that
        # trickles bytes cannot hold the single server thread. GitHub gives up after 10 s too.
        self.timeout = REQUEST_TIMEOUT
        super().setup()
        self._deadline = threading.Timer(REQUEST_TIMEOUT, self._cut_connection)
        self._deadline.daemon = True
        self._deadline.start()

    def _cut_connection(self) -> None:
        with contextlib.suppress(OSError):
            self.connection.shutdown(socket.SHUT_RDWR)

    def finish(self) -> None:
        self._deadline.cancel()
        super().finish()

    def _reply(self, code: int, text: str) -> None:
        body = text.encode()
        self.send_response(code)
        self.send_header("Content-Type", "text/plain")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self) -> None:
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0 or length > MAX_WEBHOOK_BYTES:
            self._reply(413, "bad length")
            return
        payload = self.rfile.read(length)
        if len(payload) < length:
            self.close_connection = True  # the deadline cut the connection
            return
        expected = "sha256=" + hmac.new(self.secret, payload, hashlib.sha256).hexdigest()
        if not hmac.compare_digest(expected, self.headers.get("X-Hub-Signature-256", "")):
            self._reply(401, "bad signature")
            return
        event = self.headers.get("X-GitHub-Event", "")
        if event != "pull_request":
            self._reply(202, f"ignored {event}")
            return
        data = json.loads(payload)
        pr = data.get("pull_request") or {}
        action = data.get("action")
        head_repo = (pr.get("head") or {}).get("repo") or {}
        if data.get("repository", {}).get("full_name") != GITHUB_REPO or not pr:
            self._reply(202, "ignored")
            return
        if head_repo.get("full_name") != GITHUB_REPO:
            self._reply(202, "ignored fork")
            return
        branch = pr["head"]["ref"]
        if action == "closed":
            marker = Marker(
                branch,
                parse_time(pr["closed_at"]),
                bool(pr.get("merged")),
                pr["number"],
                pr["head"]["sha"],
                "webhook",
            )
            write_marker(marker)
            log(f"marked {branch} from PR #{pr['number']}")
            self._reply(202, f"marked {branch}")
        elif action in ("opened", "reopened"):
            marker_path(branch).unlink(missing_ok=True)
            log(f"unmarked {branch}: PR #{pr['number']} {action}")
            self._reply(202, f"unmarked {branch}")
        else:
            self._reply(202, f"ignored {action}")

    def log_message(self, format: str, *args: object) -> None:
        log(f"{self.address_string()} {format % args}")


def cmd_serve_webhook(args: argparse.Namespace) -> int:
    WebhookHandler.secret = SECRET_FILE.read_text().strip().encode()
    server = HTTPServer(("127.0.0.1", args.port), WebhookHandler)
    log(f"listening on 127.0.0.1:{args.port}")
    server.serve_forever()
    return 0


# ---------------------------------------------------------------- cli


def cmd_seed(args: argparse.Namespace) -> int:
    repo = main_checkout(Path(args.repo) if args.repo else Path.cwd())
    git(repo, "fetch", "-q", "origin")
    refresh_seed(repo)
    return 0


def main() -> int:
    # Over a non-interactive ssh, PATH lacks the mise shims (pnpm) and ~/.local/bin.
    path = os.environ.get("PATH", "/usr/bin:/bin").split(os.pathsep)
    extra = [str(Path.home() / ".local/share/mise/shims"), str(Path.home() / ".local/bin")]
    os.environ["PATH"] = os.pathsep.join([p for p in extra if p not in path] + path)

    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    sub = parser.add_subparsers(dest="cmd", required=True)

    new = sub.add_parser("new", help="create a worktree from the seed")
    new.add_argument("name")
    new.add_argument("-b", "--branch", help="new branch name (default: detached)")
    new.add_argument("--base", default="origin/main")
    new.add_argument("--no-fetch", action="store_true")
    new.add_argument("--no-deps", action="store_true", help="skip pnpm install")
    new.set_defaults(func=cmd_new)

    seed = sub.add_parser("seed", help="create or refresh the seed at origin/main")
    seed.add_argument("--repo")
    seed.set_defaults(func=cmd_seed)

    gc = sub.add_parser("gc", help="remove merged, idle worktrees")
    gc.add_argument("--repo")
    gc.add_argument("--apply", action="store_true")
    gc.add_argument("--idle-days", type=float, default=3.0)
    gc.set_defaults(func=cmd_gc)

    mark = sub.add_parser("mark", help="start the removal countdown for branches")
    mark.add_argument("branches", nargs="+")
    mark.set_defaults(func=cmd_mark)

    hook = sub.add_parser("serve-webhook", help="receive GitHub pull_request webhooks")
    hook.add_argument("--port", type=int, default=3017)
    hook.set_defaults(func=cmd_serve_webhook)

    args = parser.parse_args()
    result: int = args.func(args)
    return result


if __name__ == "__main__":
    sys.exit(main())
