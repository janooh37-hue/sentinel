"""Only a deliberate transition from the current main template may land."""

import runpy
from pathlib import Path

import pytest

check = runpy.run_path(str(Path(__file__).resolve().parents[2] / "scripts/check_templates.py"))[
    "check"
]
BOOK = "backend/templates/General Book.docx"
SHEET = "backend/templates/sheet.xlsx"


def test_old_template_and_matching_old_lock_cannot_roll_back_main():
    stale = {BOOK: "first -> older"}
    assert check({BOOK: "approved"}, {BOOK: "older"}, stale, set())
    assert check({BOOK: "approved"}, {BOOK: "approved"}, stale, set())


@pytest.mark.parametrize(
    ("old", "new"),
    [
        ({BOOK: "approved"}, {BOOK: "edited"}),
        ({}, {SHEET: "added"}),
        ({BOOK: "approved"}, {}),
        ({BOOK: "approved"}, {"backend/templates/new.docx": "approved"}),
    ],
)
def test_only_explicitly_recorded_changes_pass_merge_and_later_pushes(old, new):
    lock = old.copy()
    assert check(old, new, lock, set())
    assert not check(old, new, lock, old.keys() | new.keys())
    assert not check(old, new, lock, set())
    assert not check(new, new, lock, set())


def test_reviewing_one_file_does_not_accept_an_unrelated_resave():
    old = {BOOK: "approved", SHEET: "original"}
    new = {BOOK: "reviewed", SHEET: "accidental"}
    errors = check(old, new, old.copy(), {BOOK})
    assert len(errors) == 1 and SHEET in errors[0]
