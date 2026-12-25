"""Guard backend/templates against accidental edits, including stale branch copies.

Fetch origin/main and bring your feature branch up to date. After reviewing a
change in Word or Excel, run `python scripts/check_templates.py --record
backend/templates/<file>` from the repo root. Name both paths for a rename.
Commit the lock with the templates. Re-record corrections against the same
approved main, not against intermediate drafts on the feature branch.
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


def approved_lock(base: str) -> dict[str, str]:
    path = LOCK.relative_to(ROOT).as_posix()
    # Only the first rollout has no lock on main. A failed Git read must not
    # silently turn a later update into another first rollout.
    if not git("ls-tree", base, "--", path):
        return {}
    return dict(json.loads(git("show", f"{base}:{path}")))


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
    base: dict[str, str],
    current: dict[str, str],
    lock: dict[str, str],
    record: set[str],
    approved: dict[str, str],
) -> list[str]:
    errors = []
    archive = "backend/templates/_originals/"
    # The GSSG masters for G staff are the versions that the PROTECT masters
    # beside them replaced (app/core/stationery.py). Each set keeps its own
    # retired versions, so a GSSG file still cannot return to the PROTECT set.
    gssg = "backend/templates/gssg/"

    def retired_versions(in_gssg: bool) -> set[str]:
        # Keep retired Office bytes out of active service, even under a new name
        # or if someone runs --record on a stale branch. Trust the parent, not
        # the branch's proposed lock. A rename of a current master remains valid.
        retired = {
            digest
            for path, history in approved.items()
            if path.startswith(gssg) == in_gssg and path.lower().endswith((".docx", ".xlsx"))
            for digest in history.split(" -> ")[:-1]
        }
        if not in_gssg:  # Nor may a GSSG master take the place of a PROTECT one.
            retired |= {
                digest
                for path, history in approved.items()
                if path.startswith(gssg) and path.lower().endswith((".docx", ".xlsx"))
                for digest in history.split(" -> ")
            }
        # A moved file also appears in the history of its former path. Do not
        # retire that version until its last active copy is replaced or deleted.
        active = {
            digest
            for path, digest in base.items()
            if path.startswith(gssg) == in_gssg and not path.startswith(archive)
        }
        archived = {digest for path, digest in base.items() if path.startswith(archive)}
        return (retired | archived) - active - {"-"}

    retired = {in_gssg: retired_versions(in_gssg) for in_gssg in (False, True)}
    for path in sorted(base.keys() | current.keys() | lock.keys() | record | approved.keys()):
        old, new = base.get(path, "-"), current.get(path, "-")
        history = approved.get(path, old)
        if history.split(" -> ")[-1] != old:
            errors.append(f"{path}: base does not match its approved template lock")
            continue
        if (
            new != old
            and new in retired[path.startswith(gssg)]
            and path.lower().endswith((".docx", ".xlsx"))
        ):
            errors.append(f"{path}: retired Office template; start from the approved master")
            continue
        transition = f"{history} -> {new}"
        if path in record:
            if old == new:
                errors.append(f"{path}: no change to record against the selected base")
            else:
                lock[path] = transition
        elif old != new:
            # Pin both ends. Reverting the binary AND its lock together must fail.
            if lock.get(path) != transition:
                errors.append(f"{path}: unreviewed change {transition}")
        elif lock.get(path) != history:
            errors.append(f"{path}: does not match the template lock")
    return errors


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--base", help="approved revision (origin/main for --record, HEAD otherwise)"
    )
    parser.add_argument("--record", nargs="+", type=Path, default=[], metavar="FILE")
    args = parser.parse_args()
    base = args.base or ("origin/main" if args.record else "HEAD")
    lock = json.loads(LOCK.read_text(encoding="utf-8"))
    errors = check(
        base_files(base),
        working_files(),
        lock,
        {p.as_posix() for p in args.record},
        approved_lock(base),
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
