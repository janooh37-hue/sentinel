"""Split the test files over CI machines: ``pytest --shard=2/4``.

Every machine computes the same split from the whole list of files, so each file runs on
exactly one of them, and a new file needs no registration. The option selects files while
pytest walks the directory: naming a hundred files on the command line instead makes
pytest list the whole directory again for each of them.

``file_seconds.json`` holds the CI time of the slow files, from pytest's ``--junitxml``.
It only balances the shards: a file that is missing or out of date still runs once.
"""

from __future__ import annotations

import json
import re
from pathlib import Path

import pytest

ROOT = Path(__file__).parent


def test_files() -> list[str]:
    """The files that pytest collects by default, relative to ``backend/tests``."""
    return sorted(
        path.relative_to(ROOT).as_posix()
        for path in ROOT.rglob("*.py")
        if path.name.startswith("test_") or path.name.endswith("_test.py")
    )


test_files.__test__ = False  # type: ignore[attr-defined]


def split(files: list[str], count: int) -> list[set[str]]:
    """Give each file, slowest first, to the shard with the least work so far."""
    seconds: dict[str, int] = json.loads((ROOT / "file_seconds.json").read_text("utf-8"))
    shards: list[set[str]] = [set() for _ in range(count)]
    work = [0] * count
    for file in sorted(files, key=lambda file: (-seconds.get(file, 1), file)):
        lightest = work.index(min(work))
        shards[lightest].add(file)
        work[lightest] += seconds.get(file, 1)
    return shards


def parse(value: str) -> set[str]:
    match = re.fullmatch(r"([1-9]\d*)/([1-9]\d*)", value)
    if not match or int(match[1]) > int(match[2]):
        raise pytest.UsageError(f"--shard must be INDEX/COUNT, for example 1/6: {value}")
    return split(test_files(), int(match[2]))[int(match[1]) - 1]
