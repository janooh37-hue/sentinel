"""Split the test files over CI machines: ``pytest --shard=2/6``.

Every machine computes the same split from the whole list of files, so each file runs on
exactly one of them, and a new file needs no registration. The option selects files while
pytest walks the directory: naming a hundred files on the command line instead makes
pytest list the whole directory again for each of them.
"""

from __future__ import annotations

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
    return [set(files[index::count]) for index in range(count)]


def parse(value: str) -> set[str]:
    match = re.fullmatch(r"([1-9]\d*)/([1-9]\d*)", value)
    if not match or int(match[1]) > int(match[2]):
        raise pytest.UsageError(f"--shard must be INDEX/COUNT, for example 1/6: {value}")
    return split(test_files(), int(match[2]))[int(match[1]) - 1]
