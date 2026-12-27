"""Every registered Word form renders on each of its papers with synthetic data."""

from __future__ import annotations

import json
import runpy
import sys
import time
from pathlib import Path
from types import SimpleNamespace

import pymupdf
import pytest

from app.core import word_pdf
from app.core.constants import TEMPLATE_FILES
from app.core.docx_engine import DocxEngine
from app.services import _pdf_executor

ROOT = Path(__file__).resolve().parents[2]
corpus = runpy.run_path(str(ROOT / "scripts/render_corpus.py"))
CASES = corpus["cases"]()
MANIFEST = ROOT / "backend/tests/fixtures/render_corpus_manifest.json"


@pytest.fixture(scope="module")
def signature(tmp_path_factory: pytest.TempPathFactory) -> Path:
    return corpus["synthetic_signature"](tmp_path_factory.mktemp("corpus") / "signature.png")


@pytest.mark.parametrize("case", CASES, ids=[f"{c.paper}-{c.form}" for c in CASES])
def test_form_renders_with_no_token_left(case, tmp_path: Path, signature: Path) -> None:
    corpus["render_case"](case, tmp_path, signature)  # raises on a leftover token

    text = corpus["docx_text"](tmp_path / case.paper / f"{case.form}.docx")
    assert "Sample" in text or "عينة" in text


def test_every_registered_form_is_in_the_corpus() -> None:
    covered = {case.form for case in CASES if case.paper == "protect"}

    assert covered == set(TEMPLATE_FILES) == set(DocxEngine._REGISTRY)


def test_the_committed_manifest_lists_what_the_corpus_covers() -> None:
    manifest = json.loads(MANIFEST.read_text(encoding="utf-8"))

    listed = [(e["form"], e["paper"], e["template"]) for e in manifest["entries"]]
    assert listed == [tuple(case) for case in CASES], (
        "regenerate with: python scripts/render_corpus.py --out <dir>, then copy manifest.json"
    )
    assert manifest["unused_masters"] == corpus["unused_masters"]()


def test_a_token_left_in_a_rendered_paper_fails_the_case(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, signature: Path
) -> None:
    monkeypatch.setitem(
        corpus["render_case"].__globals__, "docx_text", lambda path: "Ref: {{ ref }}"
    )

    with pytest.raises(ValueError, match="unresolved template tokens"):
        corpus["render_case"](CASES[0], tmp_path, signature)


# Stand-ins for Word. The PDF worker process imports them by name.


def _hang(*_: object) -> None:
    time.sleep(20)


def _convert(docx: Path) -> Path:
    pdf = docx.with_suffix(".pdf")
    with pymupdf.open() as doc:
        doc.new_page()
        doc.save(pdf)
    return pdf


def _convert_but_hang_on_the_first_form(docx: Path) -> Path:
    if docx.stem == CASES[0].form:
        _hang()
    return _convert(docx)


def _version() -> str:
    return "0.0"


@pytest.mark.parametrize("stuck", ["one form", "version", "quit"])
def test_a_stuck_word_call_is_ended_and_the_manifest_is_still_written(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    capsys: pytest.CaptureFixture[str],
    stuck: str,
) -> None:
    first = CASES[0]
    second = next(case for case in CASES if case.form != first.form)
    script = corpus["main"].__globals__
    monkeypatch.delenv("GSSG_INLINE_PDF", raising=False)  # the real worker process
    monkeypatch.setitem(script, "sys", SimpleNamespace(platform="win32", stderr=sys.stderr))
    monkeypatch.setitem(script, "cases", lambda: [first, second])
    monkeypatch.setitem(script, "WORD_TIMEOUT_S", 3)
    convert = _convert_but_hang_on_the_first_form if stuck == "one form" else _convert
    monkeypatch.setattr(word_pdf, "convert", convert)
    monkeypatch.setattr(word_pdf, "word_version", _hang if stuck == "version" else _version)
    if stuck == "quit":
        monkeypatch.setattr(word_pdf, "quit_word", _hang)

    started = time.monotonic()
    try:
        status = corpus["main"](["--out", str(tmp_path), "--with-word-pdf"])
    finally:
        if _pdf_executor._executor is not None:  # no worker keeps the stand-ins
            _pdf_executor._reap_wedged_pool(_pdf_executor._executor)

    assert time.monotonic() - started < 15, "the stuck call was waited out"
    manifest = json.loads((tmp_path / "manifest.json").read_text(encoding="utf-8"))
    rendered = [entry["form"] for entry in manifest["entries"]]
    errors = capsys.readouterr().err
    if stuck == "one form":
        assert rendered == [second.form]
        assert f"{first.form} ({first.paper}): Word did not finish within 3 s" in errors
    else:
        assert rendered == [first.form, second.form]
    if stuck == "version":
        assert manifest["engine"] is None
        assert "Word version: Word did not finish within 3 s" in errors
    else:
        assert manifest["engine"] == "Microsoft Word 0.0"
    assert status == (0 if stuck == "quit" else 1)


def _run(folder: Path, line: str, pages: int = 1) -> dict:
    """A one-form run folder whose PDF shows *line*."""
    (folder / "protect").mkdir(parents=True)
    with pymupdf.open() as doc:
        for _ in range(pages):
            doc.new_page().insert_text((72, 72), line, fontsize=20)
        doc.save(folder / "protect" / "Form.pdf")
    manifest = {
        "engine": "test",
        "unused_masters": [],
        "entries": [{"form": "Form", "paper": "protect", "pdf_pages": pages}],
    }
    (folder / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    return manifest


def test_compare_passes_only_what_matches_the_baseline(tmp_path: Path) -> None:
    baseline = tmp_path / "base" / "manifest.json"
    _run(tmp_path / "base", "approved wording")
    same = _run(tmp_path / "same", "approved wording")
    moved = _run(tmp_path / "moved", "approved\nwording elsewhere")
    longer = _run(tmp_path / "longer", "approved wording", pages=2)

    assert corpus["compare"](baseline, same, tmp_path / "same") == []
    assert corpus["compare"](baseline, moved, tmp_path / "moved") == [
        "Form (protect): drawn differently on page(s) [1]"
    ]
    assert (tmp_path / "moved" / "diff" / "protect" / "Form-p1.png").is_file()
    assert "Form (protect): pdf_pages differs" in corpus["compare"](
        baseline, longer, tmp_path / "longer"
    )
    assert corpus["compare"](
        baseline, {"unused_masters": [], "entries": []}, tmp_path / "same"
    ) == ["Form (protect): not rendered"]
