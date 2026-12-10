"""Git facts about the running checkout (commit, branch, dirty state)."""

from __future__ import annotations

import functools
import subprocess

from app.config import PROJECT_ROOT


def git(*args: str) -> str | None:
    """Run ``git <args>`` in the checkout; ``None`` when git is unavailable or silent."""
    try:
        out = subprocess.run(
            ["git", *args], cwd=PROJECT_ROOT, capture_output=True, text=True, timeout=5, check=False
        )
        return out.stdout.strip() or None
    except (OSError, subprocess.SubprocessError):
        return None


@functools.cache
def app_commit() -> str | None:
    """Short SHA of the checkout this process started from (``mng update`` restarts it)."""
    return git("rev-parse", "--short", "HEAD")
