"""Push copy for App feedback uses the same labels as the frontend locales.

``feedback_notify`` keeps its own (English, Arabic) copies of the kind, status
and Closure reason labels because push bodies are built on the server. This test
pins them to ``feedback.kind/status/closure`` in both locale files, so renaming
a label in one place cannot leave lock-screen pushes on the old wording. It
reads frontend files, so CI runs it in the shared Python checks too
(``.github/workflows/checks.yml``).
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from app.services.feedback_notify import CLOSURE_LABELS, KIND_LABELS, STATUS_LABELS

LOCALES = Path(__file__).resolve().parents[2] / "frontend" / "src" / "locales"


@pytest.mark.parametrize(("index", "language"), [(0, "en"), (1, "ar")])
@pytest.mark.parametrize(
    ("group", "table"),
    [("kind", KIND_LABELS), ("status", STATUS_LABELS), ("closure", CLOSURE_LABELS)],
)
def test_push_labels_match_locales(
    index: int, language: str, group: str, table: dict[str, tuple[str, str]]
) -> None:
    feedback = json.loads((LOCALES / f"{language}.json").read_text(encoding="utf-8"))["feedback"]
    assert {key: labels[index] for key, labels in table.items()} == feedback[group]
