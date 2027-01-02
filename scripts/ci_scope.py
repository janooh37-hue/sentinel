"""Select PR test jobs; unknown inputs and canonical main pushes run everything.

In a private repository the Windows machines cost money, so there they run only when
something that the mng suites read has changed, on main too.
"""

import os
import subprocess
from collections.abc import Iterable

FULL = ("full", True, True)
WINDOWS = {
    "scripts/mng.ps1",
    "scripts/mng.Tests.ps1",
    "scripts/mng-rehearsal.ps1",
    "scripts/mng-observability.ps1",
    "scripts/mng-observability.Tests.ps1",
}


def windows_changed(paths: Iterable[str]) -> bool:
    """Whether a path is read by the mng suites, or decides how they run."""
    return any(
        path in WINDOWS or path.startswith(".github/") or path == "scripts/ci_scope.py"
        for path in paths
    )


def scope(event: str, paths: Iterable[str]) -> tuple[str, bool, bool]:
    if event != "pull_request":
        return FULL
    backend, frontend, windows = "none", False, False
    seen = False
    for path in paths:
        seen = True
        if path.endswith(".md") and (
            "/" not in path or path.startswith(("docs/", ".agents/skills/", ".claude/skills/"))
        ):
            # ADR numbering and generated skill pointers still run in backend-static.
            continue
        if path == "frontend/index.html" or path.startswith(
            ("frontend/src/", "frontend/public/", "frontend/e2e/")
        ):
            frontend = True
            if backend == "none":
                backend = "shared"  # Capability literals and the shared attendance fixtures.
        elif path == "backend/openapi.json":
            backend, frontend = "full", True
        elif path.startswith(
            ("backend/app/", "backend/tests/", "backend/scripts/", "backend/templates/")
        ):
            backend = "full"
            if path == "backend/app/core/permissions.py" or path.startswith("backend/templates/"):
                frontend = True  # Vitest reads the catalog; Vite imports vehicle_classes.json.
        elif path in WINDOWS:
            windows = True
        else:
            return FULL
    return (backend, frontend, windows) if seen else FULL


if __name__ == "__main__":
    event = os.environ["GITHUB_EVENT_NAME"]
    windows_if_changed = os.environ.get("WINDOWS_IF_CHANGED") == "true"
    # On pull_request, checkout is the synthetic merge; on main it is the merge commit.
    # Compare the actual trees, not a moving branch. Include both sides of renames and never split on whitespace.
    paths = []
    if event == "pull_request" or windows_if_changed:
        diff = subprocess.check_output(
            ["git", "diff", "--name-only", "--no-renames", "-z", "HEAD^1", "HEAD"]
        )
        paths = [os.fsdecode(p) for p in diff.split(b"\0") if p]
    backend, frontend, windows = scope(event, paths)
    if windows_if_changed:
        windows = windows_changed(paths)
    result = f"backend={backend}\nfrontend={str(frontend).lower()}\nwindows={str(windows).lower()}"
    print(result)
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
        print(result, file=output)
