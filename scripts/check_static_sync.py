"""Fail when a tracked ``backend/app/static`` file differs from ``frontend/public``.

The deploy copies the frontend build, which includes ``frontend/public``
verbatim, into ``backend/app/static``. Some of those files are also tracked
there (service worker, manifest, icons, HugeRTE). A change to the public file
without its tracked copy makes the deploy dirty its own checkout, and
``mng update`` then fails at static-proof after the service has restarted.
"""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
STATIC = "backend/app/static/"
PUBLIC = ROOT / "frontend" / "public"


def main() -> int:
    tracked = (
        subprocess.run(
            ["git", "ls-files", "-z", "--", STATIC],
            cwd=ROOT,
            check=True,
            capture_output=True,
        )
        .stdout.decode()
        .split("\0")
    )
    problems: list[str] = []
    for path in filter(None, tracked):
        source = PUBLIC / path.removeprefix(STATIC)
        if not source.is_file():
            problems.append(f"{path}: no frontend/public/{path.removeprefix(STATIC)}; delete it")
        elif source.read_bytes() != (ROOT / path).read_bytes():
            problems.append(f"{path}: differs from frontend/public; copy it over")
    for problem in problems:
        print(problem, file=sys.stderr)
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
