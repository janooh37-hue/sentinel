"""Golden render corpus: every registered Word form, on every paper it has, with
synthetic data only.

    python scripts/render_corpus.py --out DIR                      DOCX + DIR/manifest.json
    python scripts/render_corpus.py --out DIR --with-word-pdf      Windows with Word: PDFs too
    python scripts/render_corpus.py --out DIR --compare BASE.json  exit 1 on any difference

Each Word call runs in the app's PDF worker under a time limit: a stuck one is
ended with its Word, that form is reported as failed and the run goes on.

The reference is a `--with-word-pdf` run on a Windows Word host: keep its whole
folder (manifest and PDFs). Comparing a later run with that manifest checks the
templates, DOCX text, page counts, PDF text and, page by page, what is drawn.
`backend/tests/fixtures/render_corpus_manifest.json` is a run without Word: it
fixes what the corpus covers, and `--compare` with it checks the DOCX only.

The forms come from ``TEMPLATE_FILES`` and the masters from
``scripts/templates.lock.json``. Exit status 1 when a form fails to render, keeps
a template token, Word fails or hangs, or it differs from the baseline.
"""

from __future__ import annotations

import argparse
import contextlib
import hashlib
import json
import os
import re
import sys
import tempfile
import unicodedata
import zipfile
from collections.abc import Callable
from pathlib import Path
from typing import Any, NamedTuple

ROOT = Path(__file__).resolve().parents[1]
LOCK = ROOT / "scripts/templates.lock.json"
TEMPLATES = ROOT / "backend/templates"
sys.path.insert(0, str(ROOT / "backend"))
if __name__ == "__main__":
    # Set before the app is imported. Nothing here reads application data.
    os.environ.setdefault("GSSG_DATA_DIR", str(Path(tempfile.gettempdir()) / "gssg-render-corpus"))
    os.environ.pop("GSSG_INLINE_PDF", None)  # inline Word calls have no time limit

import pymupdf  # noqa: E402
from docxtpl import DocxTemplate  # noqa: E402
from lxml import etree  # noqa: E402
from PIL import Image, ImageChops, ImageDraw  # noqa: E402

from app.core import word_pdf  # noqa: E402
from app.core.constants import TEMPLATE_FILES  # noqa: E402
from app.core.docx_engine import DocxEngine  # noqa: E402
from app.core.stationery import masters_dir  # noqa: E402
from app.services import _pdf_executor  # noqa: E402
from app.services.document_service import GENERAL_BOOK_BODY_SENTINEL  # noqa: E402

PAPERS = ("protect", "gssg")
WORD_TIMEOUT_S = 120  # per Word call, as for the app's own conversions

_TEXT_PARTS = re.compile(r"word/(document|header\d*|footer\d*|footnotes|endnotes)\.xml")
_MARKERS = re.compile(r"\{\{|\}\}|\{%|%\}|\{#")
_W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"

# --- Synthetic data: no real person, number or place -------------------------

_DATE = "15/01/2026"  # A Thursday.
_NAME = "أحمد العينة Alex Sample"
_TEXT = "عينة تجريبية Sample"
_LONG = (
    "هذا نص تجريبي طويل لاختبار التفاف الأسطر العربية داخل خلايا النموذج دون أي بيانات حقيقية. "
    "This is synthetic Sample wording, long enough to wrap onto a second line."
)
_ROW = {
    **dict.fromkeys(
        (
            "allowance_type",
            "applicant",
            "code",
            "code1",
            "code2",
            "description",
            "designation",
            "interviewer",
            "particulars",
            "position",
            "remarks",
            "shift_day_night",
            "unit",
        ),
        _TEXT,
    ),
    **dict.fromkeys(("emp_name", "employee_name", "name"), _NAME),
    **dict.fromkeys(("emp_id", "employee_id"), "G9001"),
    **dict.fromkeys(("ot_date", "uae_id_expiry"), _DATE),
    **dict.fromkeys(("section_a", "section_b", "section_c", "section_d"), "20"),
    "amount": "1,250.00",
    "nationality": "Sample / عينة",
    "passport_no": "X0000000",
    "qty": "2",
    "quantity": "2",
    "time_in": "07:00",
    "time_out": "19:00",
    "total": "80",
    "uae_id_no": "000-0000-0000000-0",
}
_STRUCTURED: dict[str, Any] = {
    "ref": "1/5/2026",
    **dict.fromkeys(("today", "date", "request_date"), _DATE),
    "weekday_ar": "الخميس",
    "now_time": "09:30",
    "hijri_date": "26 رجب 1447",
    "resignation_date": "28/02/2026",
    "start_date": "01/02/2026",
    "end_date": "14/02/2026",
    "leave_type": "Annual Leave",
    "employee_id": "G9001",
    "submitter_g": "G9002",
    "reporter_g": "G9003",
    "vacating_employee_id": "G9004",
    "employee_name_ar": "أحمد محمد العينة",
    "position_ar": "حارس أمن تجريبي",
    "submitter_name": _NAME,
    "employee": _NAME,
    "manager_title": "مدير الفرع Branch Manager",
    "recipient_name": "مدير الموارد البشرية",  # The paper adds the honorifics.
    "subject": "موضوع تجريبي Sample subject",
    "reference_line": "إشارة إلى الكتاب رقم 1/5/2025 بتاريخ 01/01/2026",
    "cc": ["إدارة الموارد البشرية Sample", "Operations Wing عينة"],
    "body": GENERAL_BOOK_BODY_SENTINEL,
    "body_html": (
        f"<p>{_LONG}</p><p>{_LONG}</p>"
        "<table><tr><th>م</th><th>الاسم Name</th><th>الرقم الوظيفي</th></tr>"
        f"<tr><td>1</td><td>{_NAME}</td><td>G9001</td></tr></table>"
    ),
    **dict.fromkeys(("reason", "purpose_plain", "leave_reason", "violation_details"), _LONG),
    "branch_manager_notes": _TEXT,
    "please_specify": _TEXT,
    "doc_selections": {"salary_certificate": True, "id_card": True},
    "items": [{"sno": str(n), **_ROW} for n in range(1, 13)],
    "violations": [{"row": row, "time": "07:00", "post": _TEXT} for row in (7, 16, 21)],
    "clearance_marks": {f"{t}_{row}": row % 2 == 0 for t in (2, 3) for row in range(1, 23)},
    "clearance_remarks": {"2_2": _TEXT},
    "inmates": [
        {
            "name": _NAME,
            "nationality": "Sample / عينة",
            "wing": "A",
            "uid": "000000",
            "holding_no": str(n),
        }
        for n in range(1, 4)
    ],
    "actions": [_LONG, _TEXT],
    "fines": [
        {
            "seq": n,
            "date": _DATE,
            "g_number": "G9001",
            "employee_name": _NAME,
            "points": "4",
            "amount": "1,250.00",
        }
        for n in range(1, 4)
    ],
    "rows": [
        {
            "seq": n,
            "plate": "00000",
            "vehicle_type": _TEXT,
            "opening_km": "1000",
            "closing_km": "1200",
            "km_driven": "200",
            "maintenance": _TEXT,
            "maintenance_cost": "1,250.00",
        }
        for n in range(1, 5)
    ],
    "hide_names": False,
}
_SIGNERS = (
    "manager",
    "employee",
    "submitter",
    "applicant",
    "candidate",
    "interviewer",
    "branch_manager",
)
# Names a template uses that must not get filler text: the Jinja helpers, what an
# adapter composes itself, and the signature images.
_NOT_FILLED = frozenset(
    {"tick", "check", "item", "vio", "clearance", "barcode", "leave_date_range"}
) | {f"{who}_sig" for who in _SIGNERS}


def _filler(name: str) -> str:
    """A value for a plain text token, chosen by what its name says it holds."""
    words = name.split("_")
    if "name" in words:
        return _NAME
    if "date" in words or "dob" in words or name.endswith(("_expiry", "_until", "_from", "_to")):
        return _DATE
    if name.endswith(("salary", "amount", "cost")) or name in {"hra", "airfare"}:
        return "1,250.00"
    if "phone" in words or "mobile" in words or "landline" in words:
        return "0500000000"
    return _TEXT


def payload(variables: set[str], signature: Path) -> dict[str, Any]:
    """Data for one render: every token the template names gets a value."""
    data: dict[str, Any] = {name: _filler(name) for name in variables - _NOT_FILLED}
    data.update(_STRUCTURED)
    data.update({f"{who}_sig_path": str(signature) for who in _SIGNERS})
    return data


def synthetic_signature(path: Path) -> Path:
    image = Image.new("RGBA", (400, 150), (255, 255, 255, 0))
    ImageDraw.Draw(image).line(
        [(20, 110), (90, 30), (130, 120), (200, 50), (250, 100), (380, 60)],
        fill=(20, 30, 90, 255),
        width=6,
    )
    image.save(path)
    return path


# --- What to render ----------------------------------------------------------


class Case(NamedTuple):
    form: str
    paper: str
    template: str  # repo-relative master


def masters() -> list[str]:
    """The Word masters in service, by the template lock (``_originals`` are retired)."""
    lock: dict[str, str] = json.loads(LOCK.read_text(encoding="utf-8"))
    folders = {masters_dir(TEMPLATES, paper).relative_to(ROOT).as_posix() for paper in PAPERS}
    return sorted(
        path
        for path, history in lock.items()
        if path.endswith(".docx")
        and history.split(" -> ")[-1] != "-"
        and path.rpartition("/")[0] in folders
    )


def cases() -> list[Case]:
    in_service = set(masters())
    found = []
    for form, filename in TEMPLATE_FILES.items():
        for paper in PAPERS:
            template = (masters_dir(TEMPLATES, paper) / filename).relative_to(ROOT).as_posix()
            if template in in_service:
                found.append(Case(form, paper, template))
    return found


def unused_masters() -> list[str]:
    return sorted(set(masters()) - {case.template for case in cases()})


# --- Render and read back ----------------------------------------------------


def docx_text(path: Path) -> str:
    """Every paragraph of the body, headers, footers and notes, one per line."""
    lines = []
    with zipfile.ZipFile(path) as package:
        for name in sorted(filter(_TEXT_PARTS.fullmatch, package.namelist())):
            for paragraph in etree.fromstring(package.read(name)).iter(f"{_W}p"):
                lines.append("".join(t.text or "" for t in paragraph.iter(f"{_W}t")))
    return "\n".join(lines)


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def render_case(case: Case, out: Path, signature: Path) -> dict[str, Any]:
    """Render one form on one paper to ``out/<paper>/<form>.docx``."""
    template = ROOT / case.template
    variables = DocxTemplate(str(template)).get_undeclared_template_variables()
    target = out / case.paper / f"{case.form}.docx"
    DocxEngine(template.parent).fill(case.form, payload(variables, signature), target)
    text = docx_text(target)
    if left := [line for line in text.splitlines() if _MARKERS.search(line)]:
        raise ValueError(f"unresolved template tokens: {left[:3]}")
    return {
        **case._asdict(),
        "template_sha256": _sha256(template.read_bytes()),
        "docx_text_sha256": _sha256(text.encode()),
    }


def in_word[T](call: Callable[..., T], *args: object) -> T:
    """Run *call* in the PDF worker; a stuck worker is ended, and its Word with it."""
    try:
        return _pdf_executor.run_in_worker(call, *args, timeout=WORD_TIMEOUT_S)
    except TimeoutError:
        raise TimeoutError(f"Word did not finish within {WORD_TIMEOUT_S} s") from None


def pdf_facts(docx: Path) -> dict[str, Any]:
    """Convert with Word; the page count and a hash of the normalised text."""
    pdf = in_word(word_pdf.convert, docx)
    if pdf is None:
        raise RuntimeError("Word produced no PDF")
    with pymupdf.open(pdf) as doc:
        text = unicodedata.normalize("NFKC", " ".join(page.get_text() for page in doc))
        return {
            "pdf_pages": doc.page_count,
            "pdf_text_sha256": _sha256(" ".join(text.split()).encode()),
        }


# --- Compare -----------------------------------------------------------------


def _page_image(page: pymupdf.Page) -> Image.Image:
    pixels = page.get_pixmap(dpi=60, colorspace=pymupdf.csGRAY)
    return Image.frombytes("L", (pixels.width, pixels.height), pixels.samples)


def differing_pages(reference: Path, candidate: Path, diff_dir: Path) -> list[int]:
    """Page numbers drawn differently; each is saved side by side in *diff_dir*."""
    pages = []
    with pymupdf.open(reference) as before, pymupdf.open(candidate) as after:
        for number, (old, new) in enumerate(zip(before, after, strict=False), start=1):
            a, b = _page_image(old), _page_image(new)
            # Ignore the faint noise of anti-aliasing.
            if a.size == b.size and not (
                ImageChops.difference(a, b).point(lambda v: 255 if v > 32 else 0).getbbox()
            ):
                continue
            pages.append(number)
            sheet = Image.new("L", (a.width + b.width + 8, max(a.height, b.height)), 0)
            sheet.paste(a, (0, 0))
            sheet.paste(b, (a.width + 8, 0))
            diff_dir.mkdir(parents=True, exist_ok=True)
            sheet.save(diff_dir / f"{candidate.stem}-p{number}.png")
    return pages


def compare(baseline: Path, manifest: dict[str, Any], out: Path) -> list[str]:
    """What differs from *baseline*. Every value the baseline records must match."""
    expected = json.loads(baseline.read_text(encoding="utf-8"))
    current = {(e["form"], e["paper"]): e for e in manifest["entries"]}
    problems = []
    if expected["unused_masters"] != manifest["unused_masters"]:
        problems.append("the list of unused masters differs")
    for entry in expected["entries"]:
        form, paper = entry["form"], entry["paper"]
        label = f"{form} ({paper})"
        got = current.pop((form, paper), None)
        if got is None:
            problems.append(f"{label}: not rendered")
            continue
        problems += [
            f"{label}: {key} differs" for key, value in entry.items() if got.get(key) != value
        ]
        reference = baseline.parent / paper / f"{form}.pdf"
        candidate = out / paper / f"{form}.pdf"
        if "pdf_pages" in entry and candidate.is_file():
            if not reference.is_file():
                problems.append(f"{label}: reference PDF is missing")
            elif pages := differing_pages(reference, candidate, out / "diff" / paper):
                problems.append(f"{label}: drawn differently on page(s) {pages}")
    problems += [f"{form} ({paper}): not in the baseline" for form, paper in current]
    return problems


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("--out", type=Path, required=True, help="folder for the rendered files")
    parser.add_argument("--with-word-pdf", action="store_true", help="also convert with Word")
    parser.add_argument("--compare", type=Path, metavar="MANIFEST", help="baseline manifest")
    args = parser.parse_args(argv)
    if args.with_word_pdf and sys.platform != "win32":
        parser.error("--with-word-pdf needs Microsoft Word on Windows")
    out: Path = args.out.resolve()
    if args.compare and args.compare.resolve().parent == out:
        parser.error("--out must not be the baseline's own folder")
    out.mkdir(parents=True, exist_ok=True)

    signature = synthetic_signature(out / "signature.png")
    entries, problems, engine = [], [], None
    try:
        for case in cases():
            try:
                entry = render_case(case, out, signature)
                if args.with_word_pdf:
                    entry |= pdf_facts(out / case.paper / f"{case.form}.docx")
            except Exception as error:  # report every broken form, not only the first
                problems.append(f"{case.form} ({case.paper}): {error}")
            else:
                entries.append(entry)
        if args.with_word_pdf:
            try:
                engine = f"Microsoft Word {in_word(word_pdf.word_version)}"
            except Exception as error:
                problems.append(f"Word version: {error}")
    finally:
        if args.with_word_pdf:
            # A Word that will not quit is ended; the manifest is still written.
            with contextlib.suppress(TimeoutError):
                in_word(word_pdf.quit_word)

    manifest = {"engine": engine, "unused_masters": unused_masters(), "entries": entries}
    (out / "manifest.json").write_text(
        json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
    )
    if args.compare:
        problems += compare(args.compare, manifest, out)
    for problem in problems:
        print(problem, file=sys.stderr)
    print(
        f"{len(entries)} rendered, {len(manifest['unused_masters'])} unused masters, "
        f"{len(problems)} problems: {out / 'manifest.json'}"
    )
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
