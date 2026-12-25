"""Only a deliberate transition from the current main template may land."""

import json
import os
import runpy
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[2] / "scripts/check_templates.py"
check = runpy.run_path(str(SCRIPT))["check"]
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


def test_corrected_draft_merges_against_main_and_keeps_retired_history(tmp_path, monkeypatch):
    # A hook may have exported the caller's Git directory or index.
    for key in list(os.environ):
        if key.startswith("GIT_"):
            monkeypatch.delenv(key)
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", os.devnull)
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")

    def git(*args):
        return subprocess.check_output(["git", *args], cwd=tmp_path, text=True).strip()

    def guard(*args):
        return subprocess.run(
            [sys.executable, str(script), *args], cwd=tmp_path, capture_output=True, text=True
        )

    git("init", "-q")
    git("config", "user.name", "Template test")
    git("config", "user.email", "template@example.invalid")
    git("config", "commit.gpgSign", "false")
    script = tmp_path / "scripts" / SCRIPT.name
    script.parent.mkdir()
    shutil.copyfile(SCRIPT, script)
    book = tmp_path / BOOK
    book.parent.mkdir(parents=True)
    book.write_bytes(b"retired")
    retired = git("hash-object", BOOK)
    book.write_bytes(b"approved")
    approved = git("hash-object", BOOK)
    lock = script.with_name("templates.lock.json")
    lock.write_text(json.dumps({BOOK: f"{retired} -> {approved}"}), encoding="utf-8")
    git("add", ".")
    git("commit", "-qm", "approved")
    git("update-ref", "refs/remotes/origin/main", "HEAD")

    for draft in (b"first revision", b"corrected revision"):
        book.write_bytes(draft)
        assert guard().returncode == 1
        recorded = guard("--record", BOOK)
        assert recorded.returncode == 0, recorded.stderr
        git("commit", "-qam", "reviewed revision")
        assert guard().returncode == 0
        merge = guard("--base", "origin/main")
        assert merge.returncode == 0, merge.stderr

    book.write_bytes(b"retired")
    assert guard("--record", BOOK).returncode == 1


def test_gssg_masters_may_reuse_what_protect_replaced_but_never_return_to_its_set():
    gssg = "backend/templates/gssg/General Book.docx"
    base = {BOOK: "protect"}
    approved = {BOOK: "gssg -> protect"}
    lock = approved.copy()
    added = {**base, gssg: "gssg"}
    assert check(base, added, lock.copy(), set(), approved)  # Still needs a recorded review.
    assert not check(base, added, lock, {gssg}, approved)
    assert not check(added, added, lock, set(), lock)

    # On later branches the same bytes are live in one set and retired in the other.
    assert check(added, {**added, BOOK: "gssg"}, lock.copy(), {BOOK}, lock)
    revised = {**added, gssg: "revised"}
    revised_lock = lock.copy()
    assert not check(added, revised, revised_lock, {gssg}, lock)
    assert check(revised, added, revised_lock.copy(), {gssg}, revised_lock)
    # A GSSG master that was never a PROTECT one cannot take a PROTECT place either.
    assert check(revised, {**revised, BOOK: "revised"}, revised_lock.copy(), {BOOK}, revised_lock)


def test_reviewing_one_file_does_not_accept_an_unrelated_resave():
    old = {BOOK: "approved", SHEET: "original"}
    new = {BOOK: "reviewed", SHEET: "accidental"}
    errors = check(old, new, old.copy(), {BOOK}, old)
    assert len(errors) == 1 and SHEET in errors[0]
