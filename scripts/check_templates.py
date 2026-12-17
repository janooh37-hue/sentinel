"""Guard backend/templates against accidental edits, including stale branch copies.

Run from the repo root. After reviewing an intentional change in Word or Excel,
run `python scripts/check_templates.py --record backend/templates/<file>` before
committing. Name both paths for a rename. Commit the lock with the templates.
CI compares the merge result to its first parent, not to the feature branch.
"""

import argparse
import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
LOCK = ROOT / "scripts/templates.lock.json"


def git(*args: str) -> bytes:
    return subprocess.check_output(["git", *args], cwd=ROOT)


def base_files(base: str) -> dict[str, str]:
    files = {}
    for entry in git("ls-tree", "-rz", base, "--", "backend/templates/").decode().split("\0"):
        if entry:
            metadata, path = entry.split("\t", 1)
            files[path] = metadata.split()[2]
    return files


def working_files() -> dict[str, str]:
    # Hash the actual files (including unstaged edits). Git applies the same
    # text normalization on Windows as it does when committing the catalog.
    paths = git(
        "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "backend/templates/"
    )
    present = []
    for path in paths.decode().split("\0"):
        if not path:
            continue
        file = ROOT / path
        if file.is_symlink():
            sys.exit(f"{path}: templates must be regular files")
        if file.is_file():
            present.append(path)
    if not present:
        return {}
    hashes = git("hash-object", "--", *present).decode().splitlines()
    return dict(zip(present, hashes, strict=True))


def check(
    base: dict[str, str], current: dict[str, str], lock: dict[str, str], record: set[str]
) -> list[str]:
    errors = []
    for path in sorted(base.keys() | current.keys() | lock.keys() | record):
        old, new = base.get(path, "-"), current.get(path, "-")
        transition = f"{old} -> {new}"
        if path in record:
            if old == new:
                errors.append(f"{path}: no change to record against the selected base")
            else:
                lock[path] = transition
        elif old != new:
            # Pin both ends. Reverting the binary AND its lock together must fail.
            if lock.get(path) != transition:
                errors.append(f"{path}: unreviewed change {transition}")
        elif lock.get(path, "").split(" -> ")[-1] != new:
            errors.append(f"{path}: does not match the template lock")
    return errors


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", default="HEAD", help="parent revision, e.g. origin/main")
    parser.add_argument("--record", nargs="+", type=Path, default=[], metavar="FILE")
    args = parser.parse_args()
    lock = json.loads(LOCK.read_text(encoding="utf-8"))
    errors = check(
        base_files(args.base), working_files(), lock, {p.as_posix() for p in args.record}
    )
    if errors:
        for error in errors:
            print(error, file=sys.stderr)
        print(
            "Restore unintended changes. For reviewed changes see check_templates.py --help.",
            file=sys.stderr,
        )
        return 1
    if args.record:
        LOCK.write_text(
            json.dumps(lock, indent=2, sort_keys=True, ensure_ascii=False) + "\n", encoding="utf-8"
        )
    return 0


if __name__ == "__main__":
    sys.exit(main())
