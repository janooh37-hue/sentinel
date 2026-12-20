"""Run cheap cross-file guards in the current chunk, not just the combined stack."""

import argparse
import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def _git(*args: str) -> bytes:
    return subprocess.check_output(["git", *args], cwd=ROOT)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("base", nargs="?", default="origin/main", help="parent branch or commit")
    base = _git("merge-base", parser.parse_args().base, "HEAD").strip().decode("ascii")
    # Include deletions for trigger selection, but never pass deleted paths to Ruff.
    changes = _git("diff", "--name-only", "--no-renames", "-z", base, "--")
    new = _git("ls-files", "--others", "--exclude-standard", "-z")
    paths = {os.fsdecode(p) for p in (changes + new).split(b"\0") if p}
    python = sorted(
        p
        for p in paths
        if p.endswith(".py") and not (ROOT / p).is_symlink() and (ROOT / p).is_file()
    )
    if python:
        subprocess.run(
            [sys.executable, "-m", "ruff", "format", "--check", "--", *python], cwd=ROOT, check=True
        )
    tests = []
    if any(p.startswith(("backend/", "frontend/src/")) for p in paths):
        tests.append("backend/tests/test_capability_references.py")
    if any(p.startswith("backend/") for p in paths):
        tests.extend(
            [
                "backend/tests/test_schema_utc_serialization.py",
                "backend/tests/test_ld_record_route.py",
            ]
        )
    if tests:
        subprocess.run([sys.executable, "-m", "pytest", "-q", *tests], cwd=ROOT, check=True)
    else:
        print("No backend or frontend source changes for the cross-file tests.")


if __name__ == "__main__":
    try:
        main()
    except subprocess.CalledProcessError as error:
        sys.exit(error.returncode)
