"""The cost shortcut must never turn an unknown or shared input into a skipped gate."""

import runpy
from pathlib import Path

_ci_scope = runpy.run_path(str(Path(__file__).resolve().parents[2] / "scripts/ci_scope.py"))
scope, windows_changed = _ci_scope["scope"], _ci_scope["windows_changed"]


def test_canonical_push_and_unrecognized_pr_inputs_run_every_lane():
    full = ("full", True, True)
    assert scope("push", ["README.md"]) == full
    assert scope("pull_request", []) == full
    for path in (".github/workflows/checks.yml", "frontend/pnpm-lock.yaml", "new-tool/config"):
        assert scope("pull_request", ["docs/notes.md", path]) == full, path


def test_scopes_combine_and_never_downgrade_a_required_suite():
    browser = "frontend/src/components/Editor.tsx"
    api = "backend/app/api/v1/books.py"
    assert scope("pull_request", [browser]) == ("shared", True, False)
    assert scope("pull_request", [api]) == ("full", False, False)
    for paths in ([browser, api], [api, browser]):
        assert scope("pull_request", paths) == ("full", True, False)
    for path in (
        "backend/app/core/permissions.py",
        "backend/templates/vehicle_classes.json",
        "backend/openapi.json",
    ):
        assert scope("pull_request", [path]) == ("full", True, False), path
    assert scope("pull_request", [browser, "scripts/mng.ps1"]) == ("shared", True, True)
    assert scope("pull_request", ["docs/adr/0011-deploy.md"]) == ("none", False, False)


def test_paid_windows_machines_run_only_for_what_the_mng_suites_read():
    for path in ("scripts/mng.ps1", ".github/rulesets/main.json", "scripts/ci_scope.py"):
        assert windows_changed(["README.md", path]), path
    assert not windows_changed(["backend/app/main.py", "requirements.txt", "scripts/unshipped.sh"])
