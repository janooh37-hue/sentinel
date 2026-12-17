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
    approved = {BOOK: "older -> approved"}
    assert check({BOOK: "approved"}, {BOOK: "older"}, stale, set(), approved)
    assert check({BOOK: "approved"}, {BOOK: "approved"}, stale, set(), approved)


@pytest.mark.parametrize("path", [BOOK, SHEET])
def test_retired_office_bytes_cannot_be_recorded_again_or_laundered_by_rename(path):
    base = {path: "approved"}
    approved = {path: "old -> newer -> approved"}
    lock = approved.copy()
    assert check(base, {path: "old"}, lock, {path}, approved)
    assert check(
        base, {path: "newer"}, {path: "old -> newer -> approved -> newer"}, set(), approved
    )
    renamed = f"backend/templates/replacement{Path(path).suffix}"
    assert check(base, {renamed: "old"}, lock, {path, renamed}, approved)
    assert check(base, base, base.copy(), set(), approved)  # Cannot erase the history alone.


def test_archive_is_not_a_source_of_replacement_masters_but_repeat_renames_work():
    archive = "backend/templates/_originals/General Book.docx"
    previous = "backend/templates/previous.docx"
    base = {archive: "archived", BOOK: "current"}
    approved = {archive: "archived", previous: "current -> -", BOOK: "- -> current"}
    assert check(base, {**base, BOOK: "archived"}, approved.copy(), {BOOK}, approved)
    renamed = {archive: "archived", previous: "current"}
    lock = approved.copy()
    assert not check(base, renamed, lock, {BOOK, previous}, approved)
    assert not check(base, renamed, lock, set(), approved)


def test_fresh_master_can_ship_without_forgetting_older_versions():
    base = {BOOK: "approved"}
    approved = {BOOK: "old -> approved"}
    lock = approved.copy()
    updated = {BOOK: "revised"}
    assert not check(base, updated, lock, {BOOK}, approved)
    assert not check(base, updated, lock, set(), approved)
    assert not check(updated, updated, lock, set(), lock)
    assert check(updated, {BOOK: "old"}, lock.copy(), {BOOK}, lock)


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
    assert check(old, new, lock, set(), old)
    assert not check(old, new, lock, old.keys() | new.keys(), old)
    assert not check(old, new, lock, set(), old)
    assert not check(new, new, lock, set(), lock)


def test_reviewing_one_file_does_not_accept_an_unrelated_resave():
    old = {BOOK: "approved", SHEET: "original"}
    new = {BOOK: "reviewed", SHEET: "accidental"}
    errors = check(old, new, old.copy(), {BOOK}, old)
    assert len(errors) == 1 and SHEET in errors[0]
