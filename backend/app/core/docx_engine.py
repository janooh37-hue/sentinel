"""DOCX template-filling engine — thin dispatcher over `docx_render.render`.

This replaces v3.5.4's 900-line `TemplateFiller` (with 16 hand-coded
`fill_*` methods each knowing specific cell coordinates) with a dispatcher
that looks up a per-form template + optional post-process hook and calls
the generic `render()` function.

## Public contract

    DocxEngine(templates_dir: Path | str)
        .fill(form_type: str, data: Mapping, output_path) -> Path
        .stamp_ref_number(docx_path, ref_number, style) -> bool   # @staticmethod

Adding a new form is now:
  1. Drop the tokenized DOCX into `templates_dir`.
  2. Register `(form_type, template_filename)` in `_FORM_REGISTRY` below.
  3. If the form needs post-processing (behind-text sig, dotted-line
     fallback, etc.), add a `post_process` callable.

No new code per form, no cell-coordinate maps, no fill_* methods. Tokens
in the template drive everything.

## Data convention (v3-compatible)

Callers pass v3-shaped dicts:
  * `sig1_path` (manager), `sig2_path` (employee), `submitter_sig_path`
  * Other keys named exactly as v3 used them.

The dispatcher renames v3 keys to v4 token names internally:
  * `sig1_path` → `manager_sig_path`  → token `{{ manager_sig }}`
  * `sig2_path` → `employee_sig_path` → token `{{ employee_sig }}`

So endpoints / services can keep their v3 data dicts unchanged.
"""

from __future__ import annotations

import contextlib
import logging
import re
from collections.abc import Callable, Mapping, Sequence
from datetime import datetime
from itertools import pairwise
from pathlib import Path
from typing import Any, ClassVar, cast

from docx import Document
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.opc.exceptions import PackageNotFoundError
from docx.oxml.ns import qn
from docx.shared import Pt, RGBColor

from app.core import qr
from app.core._docx_helpers import (
    fill_image_behind_text_in_paragraph,
    find_bookmark_index,
    float_inline_images_in_cell,
    prevent_row_split,
    replace_paragraph_text,
)
from app.core.constants import (
    ARABIC_WEEKDAYS,
    DEFAULT_MANAGER_TITLE,
    INMATE_AFFAIRS_MANAGER_TITLE,
    PROJECT_LOCATION,
    STAMP_STYLE_HEADER,
    STAMP_STYLE_TOP_RIGHT,
    STAMP_STYLE_WATERMARK,
    TEMPLATE_FILES,
)
from app.core.dateutils import excel_date_to_datetime
from app.core.docx_render import render
from app.core.release_list_paper import paginate_release_list
from app.core.signature_render import DEFAULT_SIG_BOLDNESS, DEFAULT_SIG_SIZE_MM
from app.core.stationery import Stationery, masters_dir

log = logging.getLogger(__name__)

_ARIAL = "Arial"
_CALIBRI = "Calibri"  # HugeRTE editor default body font
_TODAY_FMT = "%d/%m/%Y"

# PROTECT occupies the top-left on forms as well as correspondence. The
# following letters already carry their reference block at the top-right.
_AZTEC_BOTTOM_RIGHT: frozenset[str] = frozenset(
    {"Resignation Letter", "Resignation Declaration", "Leave Undertaking"}
)
# The GSSG forms keep their logo inside the body table, so the top-left margin
# is free. Only these letters put it in the corner.
_GSSG_AZTEC_TOP_RIGHT: frozenset[str] = frozenset(
    {
        "Administrative Leave Form",
        "Inmate Conduct Violations",
        "Leave Permit Form",
        "Security Permit",
        "Vehicle Accident Report",
        "Vehicle Fines",
        "Warning Form",
    }
)


def aztec_corner_for(template_id: str, stationery: Stationery = "protect") -> str | None:
    """Page-1 Aztec corner, except papers with a template Code 39 reference."""
    if template_id in {"General Book", "Vehicle Mileage Log"}:
        return None
    if template_id in _AZTEC_BOTTOM_RIGHT:
        return "bottom-right"
    if stationery == "gssg" and template_id not in _GSSG_AZTEC_TOP_RIGHT:
        return "top-left"
    return "top-right"


def syncs_general_book_footer(template_id: str) -> bool:
    """Only the permit still needs its first-page footer copied at render time."""
    return template_id == "Security Permit"


# Forms that cannot carry a scannable page-1 code. Report is a no-ref document
# (no classified register entry, so no ref number and no scannable page-1 code),
# so its Services tile must show the "no code" indicator, not "carries a code".
# Kept as the single source of truth so a FUTURE form/service with no clear
# corner can be listed here and the tile flags it automatically (2026-06-23).
_NO_CODE_FORMS: frozenset[str] = frozenset({"Report"})


def template_has_code(template_id: str) -> bool:
    """Whether a committed *template_id* document carries a scannable page-1 ref
    code. True for all forms today; False only for any listed in _NO_CODE_FORMS."""
    return template_id not in _NO_CODE_FORMS


# --- Data adapters --------------------------------------------------------
# Rename v3 keys to v4 token names. Done in one place rather than touching
# every caller — v3 data dicts flow through unchanged.


def _adapt_common(data: dict[str, Any]) -> dict[str, Any]:
    """Apply universal v3→v4 key renames + sensible defaults."""
    out = dict(data)
    # Signature key normalisation.
    if "sig1_path" in out:
        out["manager_sig_path"] = out.pop("sig1_path")
    if "sig2_path" in out:
        out["employee_sig_path"] = out.pop("sig2_path")
    # `doc_selections` is exposed to the frontend as a single `select` field
    # but the docx `check()` helper expects a Mapping keyed by option name.
    # Coerce a bare string into the single-key dict shape v3 used.
    sel = out.get("doc_selections")
    if isinstance(sel, str):
        out["doc_selections"] = {sel: True} if sel else {}
    elif isinstance(sel, list):
        out["doc_selections"] = {s: True for s in sel if isinstance(s, str)}
    # Defaults the template expects.
    today = datetime.now().strftime(_TODAY_FMT)
    out.setdefault("today", out.get("date") or today)
    out.setdefault("date", out.get("today") or today)
    out.setdefault("request_date", out.get("today") or today)
    out.setdefault(
        "any_other_checked",
        bool(str(out.get("please_specify", "") or "").strip()),
    )
    out.setdefault("location", PROJECT_LOCATION)
    out.setdefault("manager_name", "")
    out.setdefault("manager_title", DEFAULT_MANAGER_TITLE)
    out["_sig_size_mm"] = min(int(out.get("_sig_size_mm", 32)), 32)
    return out


def _blank_title_without_manager(out: dict[str, Any]) -> dict[str, Any]:
    """No manager picked: print neither a name nor the default designation."""
    if not str(out.get("manager_name") or "").strip():
        out["manager_name"] = out["manager_title"] = ""
    return out


def _adapt_warning(data: dict[str, Any]) -> dict[str, Any]:
    return _blank_title_without_manager(_adapt_common(data))


def _adapt_inmate_violations(data: dict[str, Any]) -> dict[str, Any]:
    """The paper's rank line: the signer's own title, or with no signer yet the branch
    it is for."""
    out = _adapt_common(data)
    if not str(out.get("manager_name") or "").strip():
        out["manager_title"] = INMATE_AFFAIRS_MANAGER_TITLE
    return out


def _adapt_resignation_letter(data: dict[str, Any]) -> dict[str, Any]:
    """Split the operator's resignation date into the body cell's three slots.

    The paper has three date positions. `today` feeds the header `التاريخ` and
    the signature-block `التاريخ` — both the day the paper was made, and both
    left alone here. Only the body line
    "أتقدم لسيادتكم بطلب إستقالة عن العمل بتاريخ __/__/__" follows the
    operator's `resignation_date`, so an employee can hand in notice today for a
    departure next month.

    Falls back to `today` when `resignation_date` is absent or unparseable: the
    records created before the field existed, the preview path, and the
    re-render on sign all reach here without it.

    Also routes purpose_plain → reason.
    """
    out = _adapt_common(data)
    today_str = out.get("today") or datetime.now().strftime(_TODAY_FMT)
    out["today"] = today_str
    dt = (
        excel_date_to_datetime(out.get("resignation_date"))
        or excel_date_to_datetime(today_str)
        or datetime.now()
    )
    out["day"] = dt.strftime("%d")
    out["month"] = dt.strftime("%m")
    out["year"] = dt.strftime("%Y")
    out["reason"] = (out.get("purpose_plain") or out.get("reason") or "").strip()
    out["submitter_g"] = ""
    return _blank_title_without_manager(out)


def _adapt_leave_undertaking(data: dict[str, Any]) -> dict[str, Any]:
    """Bottom block carries today's date only if a submitter is picked."""
    out = _adapt_common(data)
    out["submitter_date"] = out.get("today", "") if out.get("submitter_name") else ""
    out["submitter_g"] = ""
    return out


def _adapt_admin_leave(data: dict[str, Any]) -> dict[str, Any]:
    """Build the Administrative Leave Form's date-range token from the operator's
    ``start_date`` / ``end_date`` fields.

    The 301-005 template has a ``{{ leave_date_range }}`` token (the "تاريخ
    الإجازة" row) but the operator form only sends ``start_date`` / ``end_date``
    — so the dates vanished. v3 (``fill_admin_leave`` caller, gssg_manager.pyw)
    composed the range as ``f"{start}  -  {end}"`` (two spaces either side of the
    dash); we replicate that exactly. When only one bound is present, fall back to
    whichever is set.

    ``admin_leaves_this_month`` is DB-dependent (a per-employee count of this
    month's admin leaves) and is resolved upstream in
    ``document_service._build_template_data`` — see that module — so this pure
    adapter only defaults it to "" for the no-employee / test paths.
    """
    out = _adapt_common(data)
    if not (out.get("leave_date_range") or "").strip():
        start = (out.get("start_date") or "").strip()
        end = (out.get("end_date") or "").strip() or start
        if start and end:
            out["leave_date_range"] = f"{start}  -  {end}"
        else:
            out["leave_date_range"] = start or end
    out.setdefault("admin_leaves_this_month", "")
    return out


def _adapt_material_request(data: dict[str, Any]) -> dict[str, Any]:
    """Default `project_site` to the site code (v3 `fill_material_request`
    filled this cell with `PROJECT_LOCATION` when the operator left it blank).

    The template has a `{{ project_site }}` token but nothing in the form
    fields / common adapter supplies it, so it rendered blank. v3 used
    ``data.get('project_site', PROJECT_LOCATION)``.
    """
    out = _adapt_common(data)
    if not (out.get("project_site") or "").strip():
        out["project_site"] = PROJECT_LOCATION
    return out


def _adapt_resignation_declaration(data: dict[str, Any]) -> dict[str, Any]:
    """Use Arabic weekday + date for the header row."""
    out = _adapt_common(data)
    today_str = out.get("today") or datetime.now().strftime(_TODAY_FMT)
    out["today"] = today_str
    dt = excel_date_to_datetime(today_str) or datetime.now()
    out["weekday_ar"] = ARABIC_WEEKDAYS[dt.weekday()]
    out["submitter_g"] = ""
    return _blank_title_without_manager(out)


def _adapt_employee_clearance(data: dict[str, Any]) -> dict[str, Any]:
    """Fan a frontend `clearance_table` payload into the two dicts the Jinja
    `clearance()` helper expects (`clearance_marks` + `clearance_remarks`).

    The v4 React form ships one composite field; v3 fixtures already pass the
    two flat dicts. Both shapes are accepted.
    """
    out = _adapt_common(data)
    table = out.pop("clearance_table", None)
    if isinstance(table, dict):
        marks = table.get("clearance_marks") or table.get("marks") or {}
        remarks = table.get("clearance_remarks") or table.get("remarks") or {}
        if marks:
            out.setdefault("clearance_marks", marks)
        if remarks:
            out.setdefault("clearance_remarks", remarks)
    # {{ employee_sig }} / {{ manager_sig }} repeat in every ~32mm-wide,
    # ~7.4mm-tall table row here — the global signature width (default 45mm)
    # overflows each cell and blows up the row. Cap it to sit inside the cell.
    _CLEARANCE_SIG_MM = 24
    global_mm = out.get("_sig_size_mm", _CLEARANCE_SIG_MM)
    out["_sig_size_mm"] = min(int(global_mm), _CLEARANCE_SIG_MM)
    return out


def _normalize_cc(value: Any) -> str:
    """Normalize a ``cc`` field payload into a single comma-joined string.

    Accepts both shapes:
      * ``list[str]`` — the new multi-picker frontend sends a list of selected
        recipient names.
      * ``str``       — the legacy textarea sent a single string with commas or
        newlines as separators.

    In either case the result is the cleaned, deduped, comma-joined form (e.g.
    ``"Ahmed Hassan, Saeed Rashed, Mohammed Ali"``) the ``{{ cc }}`` template
    token expects. Whitespace is trimmed, blanks are dropped, and duplicates are
    removed while preserving first-seen order.
    """
    if value is None:
        return ""
    if isinstance(value, list):
        parts: list[str] = [str(item).strip() for item in value]
    elif isinstance(value, str):
        # Legacy textarea: comma- or newline-separated.
        parts = [chunk.strip() for chunk in value.replace("\n", ",").split(",")]
    else:
        return ""
    seen: set[str] = set()
    cleaned: list[str] = []
    for part in parts:
        if part and part not in seen:
            seen.add(part)
            cleaned.append(part)
    return ", ".join(cleaned)


def _adapt_general_book(data: dict[str, Any]) -> dict[str, Any]:
    """Date format is `dd-mm-yyyy` for the General Book (not v3's default `dd/mm/yyyy`).

    ``recipient_id`` → ``recipient_name`` resolution happens upstream on the
    request session (``document_service`` / ``render_signed_artifact``, before
    ``engine.fill``); this adapter only defaults the token to "" so the template
    renders cleanly. It does NOT open its own DB session.

    ``cc`` (multi-picker selection or legacy textarea string) is normalized to a
    single comma-joined string for the ``{{ cc }}`` token — see ``_normalize_cc``.

    ``manager_name`` is whatever ``manager_override.apply`` produced (English
    name preferred, Arabic fallback — see ``core.manager_override``). With no
    manager picked the signing block stays empty until someone signs: the letter
    never names a manager nobody chose.
    """
    out = _adapt_common(data)
    # General Book overrides the date format and discards the default the common
    # adapter applied.
    raw_date = data.get("date") or datetime.now().strftime("%d-%m-%Y")
    parsed_date = excel_date_to_datetime(raw_date)
    if parsed_date is None and isinstance(raw_date, str):
        with contextlib.suppress(ValueError):
            parsed_date = datetime.strptime(raw_date.strip(), "%d-%m-%Y")
    parsed_date = parsed_date or datetime.now()
    out["date"] = parsed_date.strftime("%d-%m-%Y")
    ref = str(out.get("ref") or "").strip()
    out["barcode"] = qr.barcode_payload(ref, parsed_date.date()) if ref else ""
    out.setdefault("subject", "")
    out.setdefault("reference_line", "")
    out.setdefault("body", "")
    # Preserve raw body HTML (when the service layer threaded it through) for
    # the post-process that rebuilds real Word tables from <table> elements.
    # Plain assignment so an explicit upstream empty string still wins.
    out["body_html"] = data.get("body_html", "")
    # Normalize cc to a comma-joined string first (keeps _normalize_cc's
    # contract intact for tests / other callers), then re-join with "\n" for
    # the template token. docxtpl's `resolve_listing` rewrites every "\n"
    # inside the rendered text into `</w:t><w:br/><w:t>` — so each recipient
    # lands on its own line in the document.
    #
    # Round 2 — Fix C: the bare-string path produced one `<w:r>` per line,
    # only the first carrying the template's `<w:rPr>` (with `<w:sz w:val="28"/>`
    # for 14pt). Subsequent runs fell back to the default font-size. We keep
    # the legacy "\n"-join (so existing string-equality tests still pass),
    # then a post-process stamps `<w:sz w:val="28"/>` on every CC run.
    cc_str = _normalize_cc(out.get("cc"))
    if not cc_str:
        out["cc"] = ""
    else:
        parts = [p.strip() for p in cc_str.split(",") if p.strip()]
        out["cc"] = "\n".join(parts)
    _blank_title_without_manager(out)
    # Submitter G-number for the footer on every page (``{{ submitter_g }}``).
    out["submitter_g"] = str(data.get("submitter_g") or "")
    # recipient_id → recipient_name is resolved upstream on the REQUEST session
    # (document_service, before engine.fill) — see that module's canonical path.
    # We must NOT open a second SessionLocal() here: the generation path holds a
    # `BEGIN IMMEDIATE` write lock, and a second SQLite connection would risk a
    # "database is locked" / self-deadlock.
    out.setdefault("recipient_name", "")
    return out


def _adapt_report(data: dict[str, Any]) -> dict[str, Any]:
    """General Book adapter, except the Report prints DD/MM/YYYY (like its reference
    letter)."""
    out = _adapt_general_book(data)
    out["date"] = out["date"].replace("-", "/")
    return out


# --- Post-process hooks ---------------------------------------------------


def _pp_resignation_letter(doc: Any, ctx: dict[str, Any]) -> None:
    """Overwrite the body cell's dotted-line paragraphs with `reason`.

    v3's fallback when the reason was longer than the inline X slot: find
    paragraphs that look like "...................................." in
    the body cell and replace the first one with the reason, clearing the
    rest. We do this unconditionally so reasons of any length render in
    the same place (just below "نظراً للأسباب التالية:").
    """
    _format_letterhead_barcode(doc, ctx)
    _format_general_book_ref_line(doc)
    reason = (ctx.get("reason") or "").strip()
    if not reason:
        return
    try:
        body_cell = doc.tables[1].rows[0].cells[0]
    except IndexError:
        return
    dotted = [
        p
        for p in body_cell.paragraphs
        if (s := p.text.strip()) and s.count(".") >= 20 and len(s) > 30
    ]
    if not dotted:
        return
    replace_paragraph_text(dotted[0], reason, size=11)
    for extra in dotted[1:]:
        replace_paragraph_text(extra, "", size=11)


def _find_body_paragraph(doc: Any, text: str) -> Any | None:
    """First body-level paragraph whose stripped text equals *text* (non-empty)."""
    text = text.strip()
    if not text:
        return None
    for paragraph in doc.paragraphs:
        if paragraph.text.strip() == text:
            return paragraph
    return None


def _finalize_manager_block(container: Any, ctx: dict[str, Any]) -> None:
    """Centre the manager name + title in *container* (the signer cell), OR
    blank the standalone designation when no manager is selected.

    The signature float above the name is centred in the same cell
    (``_place_manager_sig_above_name``), so signature, name and title stack on
    one shared centre line.

    When no manager is picked, ``manager_name`` is blank but ``manager_title``
    still carries the ``DEFAULT_MANAGER_TITLE`` designation (set by
    ``_adapt_common``) — which would then float alone at the foot of the form.
    With no signer there is no designation to show, so we clear that paragraph.
    """
    name = str(ctx.get("manager_name", "") or "").strip()
    title = str(ctx.get("manager_title", "") or "").strip()

    if not name:
        # No manager selected → don't leave the designation stranded on its own.
        if title and (title_para := _find_body_paragraph(container, title)) is not None:
            replace_paragraph_text(title_para, "")
        return

    for value in (name, title):
        paragraph = _find_body_paragraph(container, value)
        if paragraph is not None:
            paragraph.alignment = WD_ALIGN_PARAGRAPH.CENTER


def _place_manager_sig_above_name(container: Any, ctx: dict[str, Any]) -> None:
    """Place the manager signature on the blank signature line just above the
    manager name in *container* (the signer cell), centred so it sits directly
    over the centred name block.

    No-op when there is no signature or no manager name (the whole signer block
    is hidden in that case)."""
    sig_path = ctx.get("manager_sig_path")
    name = str(ctx.get("manager_name", "") or "").strip()
    if not sig_path or not name:
        return
    # Put it inline in the blank paragraph directly above the name, centred:
    # the line grows to the signature's height, so it sits right over the name
    # without climbing into the box heading, identically in Word and LibreOffice.
    body = list(container.paragraphs)
    idx = next((i for i, p in enumerate(body) if p.text.strip() == name), None)
    if idx is None:
        return
    anchor = body[idx - 1] if idx > 0 else body[idx]
    size_mm = float(ctx.get("_sig_size_mm", DEFAULT_SIG_SIZE_MM))
    boldness = int(ctx.get("_sig_boldness", DEFAULT_SIG_BOLDNESS))
    placed = fill_image_behind_text_in_paragraph(
        anchor,
        sig_path,
        width_inches=size_mm / 25.4,
        dilate_radius_px=boldness,
        signature_role="manager",
        keep_inline=True,
    )
    anchor.alignment = WD_ALIGN_PARAGRAPH.CENTER
    if placed:
        # The signature line grew the cell; give that height back from the
        # blank padding below the signer block so the form stays on one page.
        # The cell's final paragraph stays (a cell must end with one).
        trailing = list(container.paragraphs)[idx + 1 :]
        for paragraph in trailing[1:-1]:
            if not paragraph.text.strip() and "w:drawing" not in paragraph._p.xml:
                paragraph._p.getparent().remove(paragraph._p)


def _keep_manager_signing_block_together(
    doc: Any,
    signature_paragraph: Any | None,
    name_paragraph: Any | None,
    title_paragraph: Any | None,
) -> None:
    """Keep the manager signature image + name + title together as one
    visual block: if it can't fit on the current page, Word pushes the
    WHOLE group to the next page rather than splitting the image from its
    name/title (the defect this exists to fix). ``keep_together``
    (``w:keepLines``) keeps each paragraph's own lines from splitting;
    ``keep_with_next`` (``w:keepNext``) chains a paragraph to the one right
    after it. The title paragraph ENDS the group — it gets no
    ``keep_with_next``, so the body text or CC list that follows is never
    pulled along with it. ``doc`` is unused (kept for a uniform call
    signature with future table-row handling) — silence the unused-arg
    warning by referencing it.
    """
    _ = doc
    for paragraph in (signature_paragraph, name_paragraph, title_paragraph):
        if paragraph is not None:
            paragraph.paragraph_format.keep_together = True
    if signature_paragraph is not None:
        signature_paragraph.paragraph_format.keep_with_next = True
    if name_paragraph is not None:
        name_paragraph.paragraph_format.keep_with_next = True


_TATWEEL_WS = re.compile(r"[\sـ]+")  # whitespace + Arabic tatweel (U+0640)


def _norm_name(s: str) -> str:
    return _TATWEEL_WS.sub("", s or "")


_CC_LABEL_NORM = "نسخةإلى"  # "نسخة إلى" normalized — CC lines can quote the manager
_SIG_LABEL_NORM = "التوقيع"  # "التوقيع" normalized — Report paper signature label


def _labelled_signature_slot(doc: Any, name_para: Any) -> tuple[Any, bool] | None:
    """For a manager name found in a table cell: the value-cell paragraph
    beside the first Signature/التوقيع label at or below the name's row, and
    whether that label shares the name's row. None when the table has none."""
    for table in doc.tables:
        rows = table.rows
        start = next(
            (
                i
                for i, row in enumerate(rows)
                if any(p._p is name_para._p for c in row.cells for p in c.paragraphs)
            ),
            None,
        )
        if start is None:
            continue
        for i in range(start, len(rows)):
            for label, value in pairwise(rows[i].cells):
                if label._tc is not value._tc and _norm_name(label.text).lower() in {
                    "signature",
                    _SIG_LABEL_NORM,
                }:
                    return value.paragraphs[0], i == start
        return None
    return None


class SignatureAnchorAmbiguousError(RuntimeError):
    """More than one candidate manager closing block was found in a
    General Book/Security Permit source lacking the ``GSSG_ManagerSignature``
    bookmark. Raised instead of silently signing whichever a reverse text
    scan hit first."""


def _find_manager_closing_block(
    pool: list[Any], wanted: list[str], title_norm: str | None
) -> list[int]:
    """Every index in *pool* whose normalized text exactly matches one of
    *wanted* AND whose immediately following paragraph's normalized text
    matches *title_norm* (when given) or is simply non-blank — a validated
    "name directly followed by its title" closing block, not just any line
    that happens to quote the manager's name. Exhaustive (every candidate,
    not stop-at-first) so real ambiguity is detected rather than resolved
    by scan order.
    """
    hits: list[int] = []
    for i, p in enumerate(pool):
        text = _norm_name(p.text)
        if not text or text.startswith(_CC_LABEL_NORM):
            continue
        if not any(w == text for w in wanted):
            continue
        if i + 1 >= len(pool):
            continue
        next_text = _norm_name(pool[i + 1].text)
        if not next_text:
            continue
        if title_norm is not None and next_text != title_norm:
            continue
        hits.append(i)
    return hits


def closes_only_with(
    docx_path: Path | str, names: Sequence[str], title: str | None, *, not_names: Sequence[str]
) -> bool:
    """Whether an already-rendered paper has exactly one closing in *names*, with *title*
    on the next line (nothing there when the signer has no title), and none in *not_names*."""
    wanted = {_norm_name(name) for name in names} - {""}
    unwanted = {_norm_name(name) for name in not_names} - {""}
    doc = Document(str(docx_path))
    # A merged cell is listed once for every column it spans.
    in_tables = {
        p._p: p
        for table in doc.tables
        for row in table.rows
        for cell in row.cells
        for p in cell.paragraphs
    }
    titles: list[str] = []
    for pool in (list(doc.paragraphs), list(in_tables.values())):
        lines = [_norm_name(p.text) for p in pool]
        if unwanted.intersection(lines):
            return False
        for line, below in pairwise([*lines, ""]):
            if line in wanted:
                titles.append("" if below.startswith(_CC_LABEL_NORM) else below)
    return titles == [_norm_name(title or "")]


def _find_name_anchor(pool: list[Any], wanted: list[str], *, exact: bool) -> int | None:
    """Reverse scan for a single paragraph whose normalized text matches one
    of *wanted* (exact equality, or substring containment when
    ``exact=False``). Stops at the first hit from the end — the original,
    less rigorous single-candidate search, kept as a fallback for a closing
    that has no separate title line to validate against (so
    ``_find_manager_closing_block`` finds nothing) — a plain "name, no
    title" sign-off must still succeed, exactly as it always has.
    """
    for i in range(len(pool) - 1, -1, -1):
        text = _norm_name(pool[i].text)
        if not text or text.startswith(_CC_LABEL_NORM):
            continue
        if exact:
            if any(w == text for w in wanted):
                return i
        elif any(w in text for w in wanted):
            return i
    return None


def _stamp_manager_signing_block(
    doc: Any,
    paras: list[Any],
    table_paras: list[Any],
    sig_path: str,
    names: Sequence[str],
    *,
    size_mm: float,
    boldness: int,
    manager_title: str | None,
) -> bool:
    """``keep_manager_block_together`` mode of ``stamp_signature_above_name``.

    1. Bookmark first: resolve ``GSSG_ManagerSignature`` (left by
       ``docx_render.render`` around the template's manager-signature slot)
       and float the image behind text there — not inline — so it never
       grows the paragraph's layout height (the pre-feature placement).
    2. A validated name-then-title closing block (exhaustive across body AND
       table paragraphs): exactly one candidate is used; more than one
       raises ``SignatureAnchorAmbiguousError`` rather than guessing.
    3. A name-only match (no title line follows it — a plain sign-off);
       keeps its historical single-candidate reverse-scan semantics, so a
       source that always signed successfully before this feature still
       does. The keep-together group is just signature + name (no title).
    4. Last non-empty paragraph (body, then table) — the ultimate fallback
       every prior version of this function had; a "signed" paper with no
       visible signature is the exact defect class this exists to prevent.
    """
    width_inches = size_mm / 25.4

    def _stamp_at(
        anchor: Any, name_paragraph: Any | None, title_paragraph: Any | None, *, in_table: bool
    ) -> bool:
        placed = fill_image_behind_text_in_paragraph(
            anchor,
            sig_path,
            width_inches=width_inches,
            dilate_radius_px=boldness,
            signature_role="manager",
        )
        if placed:
            _keep_manager_signing_block_together(doc, anchor, name_paragraph, title_paragraph)
            if in_table:
                prevent_row_split(anchor)
        return placed

    bookmark_idx = find_bookmark_index(paras, "GSSG_ManagerSignature")
    container: list[Any] = paras
    if bookmark_idx is None:
        bookmark_idx = find_bookmark_index(table_paras, "GSSG_ManagerSignature")
        container = table_paras
    if bookmark_idx is not None:
        name_p = container[bookmark_idx + 1] if bookmark_idx + 1 < len(container) else None
        title_p = container[bookmark_idx + 2] if bookmark_idx + 2 < len(container) else None
        return _stamp_at(
            container[bookmark_idx], name_p, title_p, in_table=container is table_paras
        )

    wanted = [_norm_name(n) for n in names if n and _norm_name(n)]
    title_norm = _norm_name(manager_title) if manager_title else None
    body_hits = _find_manager_closing_block(paras, wanted, title_norm)
    table_hits = _find_manager_closing_block(table_paras, wanted, title_norm)
    if len(body_hits) + len(table_hits) > 1:
        raise SignatureAnchorAmbiguousError(
            f"{len(body_hits) + len(table_hits)} candidate manager closing "
            "blocks found; refusing to guess"
        )
    if body_hits:
        name_idx = body_hits[0]
        anchor = paras[name_idx - 1] if name_idx > 0 else paras[name_idx]
        return _stamp_at(anchor, paras[name_idx], paras[name_idx + 1], in_table=False)
    if table_hits:
        name_idx = table_hits[0]
        return _stamp_at(table_paras[name_idx], None, None, in_table=True)

    # No validated name+title block — fall back to the original, looser
    # single-candidate search so a plain "name, no title" sign-off (or any
    # source that already relied on this) still signs successfully.
    idx = _find_name_anchor(paras, wanted, exact=True)
    if idx is None:
        idx = _find_name_anchor(paras, wanted, exact=False)
    if idx is not None:
        anchor = paras[idx - 1] if idx > 0 else paras[idx]
        return _stamp_at(anchor, paras[idx], None, in_table=False)

    t_idx = _find_name_anchor(table_paras, wanted, exact=True)
    if t_idx is None:
        t_idx = _find_name_anchor(table_paras, wanted, exact=False)
    if t_idx is not None:
        return _stamp_at(table_paras[t_idx], None, None, in_table=True)

    last = next((p for p in reversed(paras) if p.text.strip()), None) or next(
        (p for p in reversed(table_paras) if p.text.strip()), None
    )
    if last is None:
        return False
    return _stamp_at(last, None, None, in_table=last in table_paras)


def stamp_signature_above_name(
    docx_path: Path | str,
    sig_path: str,
    names: Sequence[str],
    *,
    size_mm: float = DEFAULT_SIG_SIZE_MM,
    boldness: int = DEFAULT_SIG_BOLDNESS,
    date_below: str | None = None,
    keep_manager_block_together: bool = False,
    manager_title: str | None = None,
) -> bool:
    """Float *sig_path* above the closing-name line of an ALREADY-RENDERED docx.

    Word-authored books have no Jinja tokens left, so the anchor is textual —
    normalized (whitespace + tatweel stripped; hand-made templates stretch
    names with tatweel). Search order:

    0. explicit signature-label line: active only when ``date_below`` is given
       (Report signing).  Finds a body paragraph whose normalized text starts
       with "التوقيع" (the Report paper writes "التوقيـــع:" with tatweel)
       — the float rests on the paragraph BELOW the label and rises up into
       it, giving the wet-signature look operators asked for.  When
       ``date_below`` is None (all non-Report callers) this rule is skipped
       entirely, so free-form authored General Book text containing "التوقيع"
       can never hijack the anchor.
    1. exact-equality match on a body paragraph (beats CC lines that merely
       QUOTE the manager's name after the closing block);
    2. containment match, skipping "نسخة إلى" lines;
    3. table-cell paragraphs (Word-paste-into-tables letters keep everything
       inside cells — ``doc.paragraphs`` never sees them);
    4. last non-empty paragraph (body, then tables).

    Body matches anchor on the paragraph ABOVE the name (the signature gap);
    table matches anchor on the matched paragraph itself (the float rises up).

    ``date_below`` (Report seal): when the label rule fires AND the anchor
    paragraph is blank, write the date string below the signature image as an
    RTL run (Sakkal Majalla 12pt).  Never overwrites existing text.

    ``keep_manager_block_together`` (General Book / Security Permit signing)
    replaces the whole search above with ``_stamp_manager_signing_block``:
    bookmark-first, behind-text floated insertion, and a validated
    name-then-title closing-block fallback that raises
    ``SignatureAnchorAmbiguousError`` on real ambiguity instead of guessing.
    Report never sets this flag, so its "التوقيع" label path is untouched.

    Returns False when the signature file is unusable or no anchor exists —
    callers must treat that as a FAILURE, not a soft skip (a "signed" paper
    without a visible signature is the defect this function exists to prevent).
    """
    if not sig_path or not Path(sig_path).is_file():
        return False
    doc = Document(str(docx_path))
    paras = list(doc.paragraphs)
    table_paras = [
        p for tbl in doc.tables for row in tbl.rows for c in row.cells for p in c.paragraphs
    ]

    if keep_manager_block_together:
        placed = _stamp_manager_signing_block(
            doc,
            paras,
            table_paras,
            sig_path,
            names,
            size_mm=size_mm,
            boldness=boldness,
            manager_title=manager_title,
        )
        if placed:
            doc.save(str(docx_path))
        return placed

    wanted = [_norm_name(n) for n in names if n and _norm_name(n)]

    def _find(pool: list[Any], *, exact: bool) -> int | None:
        for i in range(len(pool) - 1, -1, -1):
            text = _norm_name(pool[i].text)
            if not text or text.startswith(_CC_LABEL_NORM):
                continue
            if exact:
                if any(w == text for w in wanted):
                    return i
            elif any(w in text for w in wanted):
                return i
        return None

    # Priority 0: an explicit signature-label line (the Report paper writes
    # التوقيـــع: with tatweel) — the float rests on the line BELOW the label
    # and rises up into it: the wet-signature look the operators asked for.
    # Label mode centres BOTH the float and the date on the column so they
    # stack together under the label (default left-pin + RTL text start had
    # them at opposite margins).
    # IMPORTANT: this rule is active only when date_below is given (Report
    # signing path).  Free-form General Book body text containing "التوقيع"
    # must never hijack the anchor; omitting date_below keeps it inert.
    anchor = None
    label_anchor = False
    if date_below is not None:
        for i in range(len(paras) - 1, -1, -1):
            if _norm_name(paras[i].text).startswith(_SIG_LABEL_NORM):
                anchor = paras[i + 1] if i + 1 < len(paras) else paras[i]
                label_anchor = True
                break

    keep_inline = False
    if anchor is None:
        idx = _find(paras, exact=True)
        if idx is None:
            idx = _find(paras, exact=False)
        if idx is not None:
            anchor = paras[idx - 1] if idx > 0 else paras[idx]
        else:
            t_idx = _find(table_paras, exact=True)
            if t_idx is None:
                t_idx = _find(table_paras, exact=False)
            if t_idx is not None:
                anchor = table_paras[t_idx]  # float rises up from the name's own line
                # A form with a Signature cell signs there, like its template:
                # a label below the name rises into the name's block; a label
                # on the name's own row would rise into the header, so the
                # signature stays inline and grows that row instead.
                slot = _labelled_signature_slot(doc, anchor)
                if slot is not None:
                    anchor, keep_inline = slot
    if anchor is None:
        last = next((p for p in reversed(paras) if p.text.strip()), None) or next(
            (p for p in reversed(table_paras) if p.text.strip()), None
        )
        anchor = last
    if anchor is None:
        return False
    placed = fill_image_behind_text_in_paragraph(
        anchor,
        sig_path,
        width_inches=size_mm / 25.4,
        dilate_radius_px=boldness,
        center_horizontal=label_anchor,
        signature_role="manager",
        keep_inline=keep_inline,
    )
    if placed and date_below and not anchor.text.strip():
        from docx.oxml import OxmlElement
        from docx.text.paragraph import Paragraph

        from app.core.arabic_rtl import stamp_run

        # The signature float bottoms out ON the anchor line (see
        # fill_image_behind_text_in_paragraph's v_offset), so a run added to the
        # anchor sits BEHIND the signature. Put the date on its OWN line right
        # below the anchor — the float rises up over التوقيع, the date lands
        # clear beneath the signature, both column-centred so they stack.
        new_p = OxmlElement("w:p")
        anchor._p.addnext(new_p)
        date_para = Paragraph(new_p, anchor._parent)
        run = date_para.add_run(date_below)
        run.font.size = Pt(12)
        stamp_run(run, "Sakkal Majalla")
        if label_anchor:
            date_para.alignment = WD_ALIGN_PARAGRAPH.CENTER
    if placed:
        doc.save(str(docx_path))
    return bool(placed)


def _compact_leave_labels(doc: Any) -> None:
    """Remove decorative elongation only in the form's date and name labels."""
    for row in doc.tables[0].rows[1:3]:
        cell = row.cells[0]
        if cell.text.replace("ـ", "").strip() in {"التاريخ", "الإسم"}:
            for paragraph in cell.paragraphs:
                for run in paragraph.runs:
                    if "ـ" in run.text:
                        run.text = run.text.replace("ـ", "")


def _pp_leave_permit(doc: Any, ctx: dict[str, Any]) -> None:
    """Centre the manager signature, name and title inside the final notes
    box (or, with no manager, blank the designation)."""
    _compact_leave_labels(doc)
    manager_cell = doc.tables[3].rows[0].cells[0]
    _place_manager_sig_above_name(manager_cell, ctx)
    _finalize_manager_block(manager_cell, ctx)


def _pp_admin_leave(doc: Any, ctx: dict[str, Any]) -> None:
    """Fill the branch-stage notes and centred inline signature, then the
    separate project-manager signer block in the final notes box."""
    _compact_leave_labels(doc)
    try:
        branch_table = doc.tables[2]
        branch_sig_cell = branch_table.rows[3].cells[1]
        for para in branch_sig_cell.paragraphs:
            if para.text and "x" in para.text.lower():
                replace_paragraph_text(para, "")
        branch_sig_path = ctx.get("branch_manager_sig_path")
        if branch_sig_path:
            anchor = branch_sig_cell.paragraphs[0]
            fill_image_behind_text_in_paragraph(
                anchor,
                branch_sig_path,
                width_inches=float(ctx.get("_sig_size_mm", DEFAULT_SIG_SIZE_MM)) / 25.4,
                dilate_radius_px=int(ctx.get("_sig_boldness", DEFAULT_SIG_BOLDNESS)),
                signature_role="branch_manager",
                keep_inline=True,
            )
            anchor.alignment = WD_ALIGN_PARAGRAPH.CENTER
        notes = str(ctx.get("branch_manager_notes", "") or "").strip()
        if notes:
            from copy import deepcopy

            notes_para = branch_table.rows[1].cells[0].paragraphs[0]
            first, *rest = notes.splitlines()
            replace_paragraph_text(notes_para, first, align_center=True)
            run = notes_para.runs[0]
            for line in rest:
                run.add_break()
                run.add_text(line)
            # Match the other Arabic values: take the leave-reason value's
            # run formatting (font, complex-script size, bold, rtl).
            reason_runs = doc.tables[1].rows[1].cells[1].paragraphs[0].runs
            source_rpr = reason_runs[0]._r.rPr if reason_runs else None
            if source_rpr is not None:
                if run._r.rPr is not None:
                    run._r.remove(run._r.rPr)
                run._r.insert(0, deepcopy(source_rpr))
    except IndexError:
        log.warning("Admin Leave: branch manager rows (t2 r1/r3) missing")
    manager_cell = doc.tables[3].rows[1].cells[0]
    _place_manager_sig_above_name(manager_cell, ctx)
    _finalize_manager_block(manager_cell, ctx)


def _pp_material_request(doc: Any, ctx: dict[str, Any]) -> None:
    """Float the English signature images behind text so they don't grow their
    row and push the form onto a second page (SC-0425 regression). The
    ``{{ *_sig }}`` tokens place the images inline; we convert them in place to
    behind-text floats, bottom-aligned so each signature rests on its cell's
    line and overflows UP into the empty cell above (the unused Contact cell)
    instead of hanging down across the section divider.

    The Arabic paper stays inline: its signature row sits under a red header
    bar, which hides a lifted float, and the page has room for the taller row.
    No-op for signatures not embedded."""
    sig_cells = []
    for table in doc.tables:
        for row in table.rows:
            for index, cell in enumerate(row.cells[:-1]):
                if cell.text.strip() == "Signature":
                    sig_cells.append(row.cells[index + 1])
    for cell in sig_cells:
        float_inline_images_in_cell(cell, bottom_align=True)


def _pp_general_book_cc(doc: Any, ctx: dict[str, Any]) -> None:
    """Render each CC recipient as its own right-aligned, bulleted line, each
    prefixed with the "نسخة إلى:" label (not just the first recipient).

    The template renders ``نسخة إلى: {{ cc }}`` as one paragraph with the
    recipients separated by line breaks, so only the first line carried the
    label. Operators want every recipient on its own bullet with the label
    repeated:

        • نسخة إلى: HR Department
        • نسخة إلى: Operations Wing

    We rebuild the paragraph's runs from ``ctx["cc"]`` (the adapter's
    ``"\\n"``-joined recipient list), preserving the template's CC font size.

    Alignment: the template's CC paragraph carries ``<w:pStyle
    w:val="ListParagraph"/>`` (a left indent) plus an explicit ``<w:jc
    w:val="right"/>`` placed AFTER ``<w:rPr>`` — invalid OOXML order, so Word
    ignores it and the list indent pulls the line left. Verified against Word's
    PDF export: the lines that render hard-right (date, salutation, closing)
    carry ``<w:bidi/>`` and **no** ``<w:jc>`` — a bidi paragraph's natural start
    edge is the right, which right-aligns mixed Arabic/Latin content reliably
    (an explicit ``jc="right"`` does not). So we drop the list style, any indent,
    and every ``<w:jc>``, keeping only ``<w:bidi/>``.
    """
    from docx.oxml.ns import qn

    from app.core.arabic_rtl import stamp_paragraph, stamp_run

    recipients = [r.strip() for r in str(ctx.get("cc", "") or "").split("\n") if r.strip()]

    for paragraph in doc.paragraphs:
        if "نسخة إلى" not in (paragraph.text or ""):
            continue
        pPr = paragraph._p.get_or_add_pPr()
        # Drop the ListParagraph style so its left indent can't reassert.
        for pStyle in pPr.findall(qn("w:pStyle")):
            pPr.remove(pStyle)
        # Drop every <w:jc>; a bidi paragraph's natural start edge is the right,
        # which right-aligns mixed Arabic/Latin content reliably (an explicit
        # jc="right" does not — see docstring).
        for jc in pPr.findall(qn("w:jc")):
            pPr.remove(jc)
        # Remove any left/right indent (drops <w:ind>).
        for ind in pPr.findall(qn("w:ind")):
            pPr.remove(ind)
        # Keep the paragraph RTL (adds <w:bidi/> only if missing).
        stamp_paragraph(paragraph)

        if recipients:
            # Preserve the template CC font size/family, then rebuild as one
            # bulleted, labelled line per recipient (label repeated on each).
            first = paragraph.runs[0] if paragraph.runs else None
            size = first.font.size if first is not None else None
            family = (first.font.name if first is not None else None) or _CALIBRI
            for r in list(paragraph.runs):
                r._element.getparent().remove(r._element)
            for i, rec in enumerate(recipients):
                run = paragraph.add_run(f"• نسخة إلى: {rec}")
                if size is not None:
                    run.font.size = size
                run.font.name = family
                stamp_run(run, family)
                if i < len(recipients) - 1:
                    run.add_break()
        break


#: ``page_orientation`` value that lays a General Book on landscape paper.
GENERAL_BOOK_LANDSCAPE = "landscape"


def _landscape_letterhead(doc: Any) -> None:
    """Turn the portrait letterhead onto landscape paper, keeping its layout.

    The header and footer artwork is positioned for portrait A4. On the wider,
    shorter page, full-width bars stretch to the new width, artwork on the far
    side moves with that edge, artwork in the lower half moves up with the
    bottom edge, and header/footer tables widen with the text area. Artwork laid
    out inside a table cell follows its cell.
    """
    from docx.enum.section import WD_ORIENT
    from docx.shared import Emu

    for section in doc.sections:
        width, height = int(section.page_width), int(section.page_height)
        if width >= height:
            continue
        grow = height - width
        text_width = width - int(section.left_margin) - int(section.right_margin)
        section.orientation = WD_ORIENT.LANDSCAPE
        section.page_width, section.page_height = Emu(height), Emu(width)
        # docxtpl swaps in new header/footer parts after python-docx cached its
        # own; resolve each reference through the relationship, like the
        # barcode pass does, so the edits land in the part that is saved.
        references = (*section._sectPr.headerReference_lst, *section._sectPr.footerReference_lst)
        roots = {
            id(part): part.element
            for part in (doc.part.rels[ref.get(qn("r:id"))].target_part for ref in references)
        }
        for root in roots.values():
            for anchor in root.iter(qn("wp:anchor")):
                if any(parent.tag == qn("w:tc") for parent in anchor.iterancestors()):
                    continue
                _move_landscape_anchor(anchor, grow, width, height, text_width)
            scale = (text_width + grow) / text_width
            for table in root.iter(qn("w:tbl")):
                for el in (*table.iter(qn("w:tblW")), *table.iter(qn("w:tcW"))):
                    if el.get(qn("w:type")) == "dxa":
                        el.set(qn("w:w"), str(round(int(el.get(qn("w:w"))) * scale)))
                for col in table.iter(qn("w:gridCol")):
                    col.set(qn("w:w"), str(round(int(col.get(qn("w:w"))) * scale)))


def _move_landscape_anchor(
    anchor: Any, grow: int, width: int, height: int, text_width: int
) -> None:
    """Reposition one floating letterhead object for landscape (all in EMU)."""
    extent = anchor.find(qn("wp:extent"))
    cx = int(extent.get("cx"))
    vertical = anchor.find(qn("wp:positionV"))
    v_offset = vertical.find(qn("wp:posOffset"))
    if vertical.get("relativeFrom") == "page" and v_offset is not None:
        cy = int(extent.get("cy"))
        if cy > height * 0.6:
            # The side rule spans the page. Keep its top and bottom insets.
            for ext in anchor.iter(qn("a:ext")):
                if ext.get("cy") == str(cy):
                    ext.set("cy", str(cy - grow))
            extent.set("cy", str(cy - grow))
        elif int(v_offset.text) > height // 2:
            v_offset.text = str(int(v_offset.text) - grow)
    horizontal = anchor.find(qn("wp:positionH"))
    h_offset = horizontal.find(qn("wp:posOffset"))
    if h_offset is None:  # aligned objects follow the page by themselves
        return
    span = width if horizontal.get("relativeFrom") == "page" else text_width
    if cx > span * 0.6:
        for ext in anchor.iter(qn("a:ext")):
            if ext.get("cx") == str(cx):
                ext.set("cx", str(cx + grow))
        extent.set("cx", str(cx + grow))
    elif int(h_offset.text) + cx // 2 > span // 2:
        h_offset.text = str(int(h_offset.text) + grow)


def _pp_general_book(doc: Any, ctx: dict[str, Any]) -> None:
    """Render the WHOLE General Book body via the RTL-aware HTML renderer.

    The body field is a single ``{{ body }}`` token in the General Book
    template. The service layer renders a content-independent sentinel
    (``GENERAL_BOOK_BODY_SENTINEL``) for that token and threads the raw HugeRTE
    HTML through ``ctx["body_html"]``. This post-process locates the sentinel
    paragraph (the anchor), clears it, and hands the full body — narrative
    (headings, bold/italic/color/size, alignment, lists, links, images) AND any
    real Word tables, in document order — to ``arabic_rtl.html_to_docx``. That
    is the single lossless renderer (PART A); nothing about the body is
    flattened here.

    Calibri/12pt is the HugeRTE editor's default body font, so plain text
    renders at that; inner spans/headings override per their inline styling.

    Signature images are not auto-embedded at generation time — operators
    hand-sign or paste images manually, or an approver's signature is
    injected at SIGNING time (``render_signed_artifact``'s re-render, which sets
    ``data["sig1_path"]``). When it is, ``_apply_manager_signing_block_keep_together``
    keeps that image + the manager name/title as one page-break-safe group —
    a no-op when the ``GSSG_ManagerSignature`` bookmark isn't present (Report
    shares this hook but is never registered with the bookmark, so this is
    inert for it).
    """
    from app.core.arabic_rtl import html_to_docx

    if ctx.get("page_orientation") == GENERAL_BOOK_LANDSCAPE:
        # Before the body: its tables size themselves to the page's text width.
        _landscape_letterhead(doc)
    # CC right-alignment fix runs first — independent of the body.
    _pp_general_book_cc(doc, ctx)
    _format_letterhead_barcode(doc, ctx)
    _format_general_book_ref_line(doc)

    reference_line = ctx.get("reference_line") or ""
    if reference_line:
        from copy import deepcopy

        # Preserve the template's Arabic font; numbers/date need their own LTR
        # runs, just like the reference value in the letterhead.
        for paragraph in doc.paragraphs:
            if paragraph.text != reference_line:
                continue
            source = next((run for run in paragraph.runs if run.text), None)
            source_rpr = deepcopy(source._element.rPr) if source is not None else None
            for run in list(paragraph.runs):
                run._element.getparent().remove(run._element)
            for text in re.split(r"(\d+(?:[/-]\d+)+)", reference_line):
                if not text:
                    continue
                run = paragraph.add_run(text)
                if source_rpr is not None:
                    run._element.insert(0, deepcopy(source_rpr))
                run.font.rtl = not text[0].isdigit()
            break

    anchor = _find_general_book_body_anchor(doc)
    body_html = ctx.get("body_html", "") or ""
    if anchor is None:
        # A saved template opened in Word carries its own text and passes no body.
        if body_html.strip():
            log.warning("General Book: no body anchor paragraph found — body not rendered")
    else:
        if not body_html.strip():
            # No body content — strip just the sentinel so it never shows, keeping
            # any template text sharing the anchor (the Report's opening line).
            from app.services.document_service import GENERAL_BOOK_BODY_SENTINEL

            for run in anchor.runs:
                if GENERAL_BOOK_BODY_SENTINEL in run.text:
                    run.text = run.text.replace(GENERAL_BOOK_BODY_SENTINEL, "")
        else:
            html_to_docx(body_html, anchor, default_family=_CALIBRI, default_size=12.0)

    _apply_manager_signing_block_keep_together(doc)


def _apply_manager_signing_block_keep_together(doc: Any) -> None:
    """Rich General Book/Security Permit: keep the manager signature image,
    name, and title together as one visual block, using the
    ``GSSG_ManagerSignature`` bookmark ``docx_render.render`` marks around
    the template's ``{{ manager_sig }}`` paragraph before Jinja rendering.
    No-op when the bookmark is absent — an unregistered form (Report), or a
    render that never went through the bookmark-preparing path.
    """
    paras = list(doc.paragraphs)
    idx = find_bookmark_index(paras, "GSSG_ManagerSignature")
    if idx is None:
        return
    signature_paragraph = paras[idx]
    name_paragraph = paras[idx + 1] if idx + 1 < len(paras) else None
    title_paragraph = paras[idx + 2] if idx + 2 < len(paras) else None
    _keep_manager_signing_block_together(doc, signature_paragraph, name_paragraph, title_paragraph)


def _format_letterhead_barcode(doc: Any, ctx: dict[str, Any]) -> None:
    """Replace Libre Barcode 39 runs in every header part with GSSG/date/ref."""
    from docx.oxml.ns import qn
    from docx.text.paragraph import Paragraph

    raw_date = ctx.get("date") or ctx.get("today")
    parsed = excel_date_to_datetime(raw_date)
    if parsed is None and isinstance(raw_date, str):
        with contextlib.suppress(ValueError):
            parsed = datetime.strptime(raw_date.strip(), "%d-%m-%Y")
    paper_date = parsed or datetime.now()
    payload = qr.barcode_payload(str(ctx.get("ref") or "").strip(), paper_date.date())
    seen_parts: set[int] = set()
    for section in doc.sections:
        for reference in section._sectPr.headerReference_lst:
            part = doc.part.rels[reference.get(qn("r:id"))].target_part
            if id(part) in seen_parts:
                continue
            seen_parts.add(id(part))
            for element in part.element.findall(".//" + qn("w:p")):
                paragraph = Paragraph(element, cast(Any, part))
                for run in paragraph.runs:
                    if run.font.name == "Libre Barcode 39":
                        run.font.rtl = False
                        run.text = payload


def _format_general_book_ref_line(doc: Any) -> None:
    """Format both rendered first-page-header textbox copies with an LTR ref."""

    from copy import deepcopy

    from docx.enum.section import WD_HEADER_FOOTER
    from docx.oxml.ns import qn
    from docx.text.paragraph import Paragraph

    from app.core.arabic_rtl import stamp_paragraph, stamp_run

    seen_parts: set[int] = set()
    for section in doc.sections:
        reference = section._sectPr.get_headerReference(WD_HEADER_FOOTER.FIRST_PAGE)
        if reference is None:
            continue
        part = doc.part.rels[reference.rId].target_part
        if id(part) in seen_parts:
            continue
        seen_parts.add(id(part))
        for element in part.element.findall(".//" + qn("w:p")):
            if not any(text.text for text in element.findall("./" + qn("w:r") + "/" + qn("w:t"))):
                continue
            paragraph = Paragraph(element, cast(Any, part))
            match = re.match(r"^\s*الرقم\s*[:：]\s*(.+?)\s*$", paragraph.text or "")  # noqa: RUF001
            if not match:
                continue

            source = next((run for run in paragraph.runs if run.text), None)
            source_rpr = deepcopy(source._element.rPr) if source is not None else None
            family = (source.font.name if source is not None else None) or _CALIBRI
            for run in list(paragraph.runs):
                run._element.getparent().remove(run._element)
            stamp_paragraph(paragraph)
            label = paragraph.add_run("الرقم: ")
            value = paragraph.add_run(match.group(1))
            for run in (label, value):
                if source_rpr is not None:
                    run._element.insert(0, deepcopy(source_rpr))
            stamp_run(label, family)
            value.font.rtl = False


def _find_general_book_body_anchor(doc: Any) -> Any | None:
    """Return the paragraph carrying the body sentinel, or ``None``.

    Matches by substring so the anchor is found regardless of the surrounding
    body content (the sentinel is content-independent — see
    ``document_service.GENERAL_BOOK_BODY_SENTINEL``).
    """
    from app.services.document_service import GENERAL_BOOK_BODY_SENTINEL

    for p in doc.paragraphs:
        if GENERAL_BOOK_BODY_SENTINEL in (p.text or ""):
            return p
    return None


def _postprocess_general_book_footer(docx_path: str | Path) -> None:
    """Sync ``word/footer2.xml`` (default / pages 2+) with ``word/footer3.xml``
    (page 1) so the submitter G-number + letterhead repeat on every page.

    The Security Permit template has ``<w:titlePg/>`` set, so page 1 uses
    ``footer3.xml`` (which carries ``{{ submitter_g }}`` + letterhead) and
    pages 2+ use ``footer2.xml`` (only a page number + logo). Operators want
    the same footer on every page. We replace footer2's whole XML body with
    footer3's content — both share the Office XML ``<w:ftr>`` schema, and
    ``document.xml.rels`` still points at ``footer2.xml`` (the file name is
    unchanged; only its contents are now footer3's). footer3's relationships
    (logo images, hyperlinks) travel with it — without them footer2 would
    reference rIds its own rels don't define and Word rejects the file.

    The zipfile module can't replace entries in place, so we copy through a
    sibling temp file and atomically replace. No-op (logged) if either footer
    is missing — the template might not always carry both.
    """
    import shutil
    import zipfile

    p = Path(docx_path)
    tmp = p.with_suffix(p.suffix + ".__footer_patch__")
    try:
        with zipfile.ZipFile(p, "r") as zin:
            names = zin.namelist()
            if "word/footer3.xml" not in names or "word/footer2.xml" not in names:
                log.warning(
                    "General Book footer post-process: footer2/footer3 missing in %s",
                    p,
                )
                return
            footer3 = zin.read("word/footer3.xml")
            rels2, rels3 = "word/_rels/footer2.xml.rels", "word/_rels/footer3.xml.rels"
            footer3_rels = zin.read(rels3) if rels3 in names else None
            with zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED) as zout:
                for name in names:
                    data = zin.read(name)
                    if name == "word/footer2.xml":
                        data = footer3
                    elif name == rels2 and footer3_rels is not None:
                        data = footer3_rels
                    zout.writestr(name, data)
                if footer3_rels is not None and rels2 not in names:
                    zout.writestr(rels2, footer3_rels)
        shutil.move(str(tmp), str(p))
    except (OSError, zipfile.BadZipFile) as exc:
        log.warning("General Book footer post-process failed for %s: %s", p, exc)
        if tmp.exists():
            with contextlib.suppress(OSError):
                tmp.unlink()


# --- Form registry --------------------------------------------------------


def _pp_header_reference(doc: Any, ctx: dict[str, Any]) -> None:
    """Keep the copied Arabic reference and barcode runs in stored order."""
    _format_letterhead_barcode(doc, ctx)
    _format_general_book_ref_line(doc)


_FORM_REGISTRY: dict[str, dict[str, Any]] = {
    "Acknowledgment Form": {"adapter": _adapt_common, "post_process": None},
    "Salary Transfer Request": {"adapter": _adapt_common, "post_process": None},
    "Salary Deduction Form": {"adapter": _adapt_common, "post_process": None},
    "Violation Form": {"adapter": _adapt_common, "post_process": None},
    "Employee Clearance Form": {"adapter": _adapt_employee_clearance, "post_process": None},
    "HR Request Form": {"adapter": _adapt_common, "post_process": None},
    "Resignation Declaration": {
        "adapter": _adapt_resignation_declaration,
        "post_process": _pp_header_reference,
    },
    "Resignation Letter": {
        "adapter": _adapt_resignation_letter,
        "post_process": _pp_resignation_letter,
    },
    "Leave Undertaking": {
        "adapter": _adapt_leave_undertaking,
        "post_process": _pp_header_reference,
    },
    "Material Request Form": {
        "adapter": _adapt_material_request,
        "post_process": _pp_material_request,
    },
    "Material Request Form (Arabic)": {
        "adapter": _adapt_material_request,
        "post_process": _pp_material_request,
    },
    "Leave Application Form": {"adapter": _adapt_common, "post_process": None},
    "Passport Release Form": {"adapter": _adapt_common, "post_process": None},
    "Duty Resumption Form": {"adapter": _adapt_common, "post_process": None},
    "General Book": {
        "adapter": _adapt_general_book,
        "post_process": _pp_general_book,
        "manager_signature_bookmark": True,
    },
    # Security Permit: the 1/5 permit letter. Same General Book adapter and
    # post-process (body + footer pipeline); only the .docx underneath differs,
    # so the permit paper can be edited without touching every other letter.
    "Security Permit": {
        "adapter": _adapt_general_book,
        "post_process": _pp_general_book,
        "manager_signature_bookmark": True,
    },
    "Leave Permit Form": {"adapter": _adapt_common, "post_process": _pp_leave_permit},
    "Administrative Leave Form": {
        "adapter": _adapt_admin_leave,
        "post_process": _pp_admin_leave,
    },
    "Warning Form": {"adapter": _adapt_warning, "post_process": None},
    # The templates render every item, then paginate complete receipt sheets.
    "Passport Release List": {"adapter": _adapt_common, "post_process": paginate_release_list},
    "Work ID Release List": {"adapter": _adapt_common, "post_process": paginate_release_list},
    "UAE ID Release List": {"adapter": _adapt_common, "post_process": paginate_release_list},
    # Report: no-classification, no-ref General Book paper; reuses the General
    # Book body + footer pipeline, submitter G-number included.
    "Report": {"adapter": _adapt_report, "post_process": _pp_general_book},
    "Inmate Conduct Violations": {"adapter": _adapt_inmate_violations, "post_process": None},
    "Vehicle Fines": {"adapter": _adapt_common, "post_process": None},
    "Vehicle Accident Report": {"adapter": _adapt_common, "post_process": None},
    "Vehicle Mileage Log": {"adapter": _adapt_general_book, "post_process": _pp_header_reference},
    # --- 2026-09-21 HR intake additions — plain scalar/table tokens, no
    # legacy v3 key renames needed, so the common adapter covers all 19.
    "Manpower Requisition Form": {"adapter": _adapt_common, "post_process": None},
    "Employment Application Form": {"adapter": _adapt_common, "post_process": None},
    "Interview Assessment Form": {"adapter": _adapt_common, "post_process": None},
    "Employment Offer Letter": {"adapter": _adapt_common, "post_process": None},
    "Employee Performance Appraisal Form": {"adapter": _adapt_common, "post_process": None},
    "Employee Job Description": {"adapter": _adapt_common, "post_process": None},
    "Interview Scores Form": {"adapter": _adapt_common, "post_process": None},
    "Staff Attendance Form": {"adapter": _adapt_common, "post_process": None},
    "Leave Encashment Form": {"adapter": _adapt_common, "post_process": None},
    "Loan Request Form": {"adapter": _adapt_common, "post_process": None},
    "Employee Information Form": {"adapter": _adapt_common, "post_process": None},
    "Employee Exit Form": {"adapter": _adapt_common, "post_process": None},
    "Employee Exit Form – Project or Contract": {  # noqa: RUF001
        "adapter": _adapt_common,
        "post_process": None,
    },
    "Salary Advance Request Form": {"adapter": _adapt_common, "post_process": None},
    "Breach of Discipline Form": {"adapter": _adapt_common, "post_process": None},
    "Promotion and Salary Increment Request Form": {
        "adapter": _adapt_common,
        "post_process": None,
    },
    "Allowance Request Form": {"adapter": _adapt_common, "post_process": None},
    "Employee Overtime Form": {"adapter": _adapt_common, "post_process": None},
    "Expense Claim Form": {"adapter": _adapt_common, "post_process": None},
}


# --- Engine ---------------------------------------------------------------


def _normalize_form_type(form_type: str) -> str:
    """Strip the ``" - Arabic"`` half off a UI label."""
    return form_type.split(" - ")[0] if " - " in form_type else form_type


class DocxEngine:
    """Thin dispatcher: form_type → template + adapter + optional post_process."""

    _REGISTRY: ClassVar[dict[str, dict[str, Any]]] = _FORM_REGISTRY

    def __init__(self, templates_dir: Path | str) -> None:
        self.templates_dir = Path(templates_dir)

    def has_manager_signature_slot(self, form_type: str) -> bool:
        """Whether rendering can place a manager signature, including code-placed blocks."""
        from docxtpl import DocxTemplate

        short = _normalize_form_type(form_type)
        spec = self._REGISTRY[short]
        if spec.get("post_process") in (
            _pp_general_book,
            _pp_leave_permit,
            _pp_admin_leave,
        ):
            return True
        template = DocxTemplate(str(self.templates_dir / TEMPLATE_FILES[short]))
        return "manager_sig" in template.get_undeclared_template_variables()

    def fill(
        self,
        form_type: str,
        data: Mapping[str, Any],
        output_path: Path | str,
    ) -> Path:
        """Render `form_type` with `data` and save to `output_path`.

        Raises ``KeyError`` if `form_type` is unknown and ``FileNotFoundError``
        if the template DOCX is missing from `templates_dir`.
        """
        short = _normalize_form_type(form_type)
        if short not in self._REGISTRY:
            raise KeyError(f"Unknown form_type: {form_type!r}")
        if short not in TEMPLATE_FILES:
            raise KeyError(f"No template registered for {form_type!r}")

        spec = self._REGISTRY[short]
        template = self.templates_dir / TEMPLATE_FILES[short]
        if not template.exists():
            raise FileNotFoundError(f"Template for {form_type!r} not found: {template}")

        adapter: Callable[[dict[str, Any]], dict[str, Any]] = spec["adapter"]
        post_process = spec.get("post_process")
        prepared = adapter(dict(data))
        return render(
            template,
            prepared,
            Path(output_path),
            post_process=post_process,
            ensure_manager_signature_bookmark=bool(spec.get("manager_signature_bookmark", False)),
        )

    def fill_general_book_path(
        self,
        template_path: Path,
        data: Mapping[str, Any],
        output_path: Path | str,
        *,
        stationery: Stationery = "protect",
        sandboxed: bool = False,
        strict: bool = False,
    ) -> Path:
        """Render an arbitrary docx through the General Book adapter +
        post-process — for library boilerplate templates (untrusted; render
        sandboxed). Raises FileNotFoundError if the file is gone."""
        from functools import partial

        from app.core.book_stationery import refresh_book_stationery, use_gssg_stationery

        if not Path(template_path).exists():
            raise FileNotFoundError(template_path)
        spec = self._REGISTRY["General Book"]
        adapter: Callable[[dict[str, Any]], dict[str, Any]] = spec["adapter"]
        prepared = adapter(dict(data))
        return render(
            Path(template_path),
            prepared,
            Path(output_path),
            pre_process=partial(
                use_gssg_stationery if stationery == "gssg" else refresh_book_stationery,
                master_path=masters_dir(self.templates_dir, stationery)
                / TEMPLATE_FILES["General Book"],
            ),
            post_process=_pp_general_book,
            strict=strict,
            sandboxed=sandboxed,
        )

    @staticmethod
    def stamp_ref_number(
        docx_path: Path | str,
        ref_number: str,
        style: str = STAMP_STYLE_HEADER,
    ) -> bool:
        """Stamp a reference number into the document header.

        Style strings come from `core.constants.STAMP_STYLES`. Returns False
        on any docx error — v3 silently swallowed errors here and we match
        that to avoid breaking downstream PDF export.
        """
        try:
            doc = Document(str(docx_path))
            section = doc.sections[0]
            header = section.header
            header.is_linked_to_previous = False
            p = header.paragraphs[0] if header.paragraphs else header.add_paragraph()
            for run in p.runs:
                run.text = ""

            if style == STAMP_STYLE_TOP_RIGHT or style.startswith("Bold"):
                p.alignment = WD_ALIGN_PARAGRAPH.RIGHT
                run = p.add_run(f"Ref: {ref_number}")
                run.font.size = Pt(11)
                run.font.bold = True
                run.font.color.rgb = RGBColor(0, 51, 102)
            elif style == STAMP_STYLE_WATERMARK or style.startswith("Watermark"):
                p.alignment = WD_ALIGN_PARAGRAPH.CENTER
                run = p.add_run(f"  {ref_number}  ")
                run.font.size = Pt(28)
                run.font.bold = True
                run.font.color.rgb = RGBColor(200, 200, 200)
            else:
                p.alignment = WD_ALIGN_PARAGRAPH.LEFT
                run = p.add_run(f"Ref: {ref_number}")
                run.font.size = Pt(9)
                run.font.bold = True
                run.font.color.rgb = RGBColor(80, 80, 80)
            run.font.name = _ARIAL

            doc.save(str(docx_path))
            return True
        except (OSError, ValueError, KeyError, PackageNotFoundError) as e:
            log.warning("stamp_ref_number failed for %s: %s", docx_path, e)
            return False

    @staticmethod
    def stamp_aztec_code(
        docx_path: Path | str,
        ref_number: str,
        *,
        corner: str = "top-left",
        size_cm: float = 1.1,
        margin_cm: float = 0.3,
    ) -> bool:
        """Stamp a small floating Aztec of *ref_number* into the page-1 header.

        Writes to the section's *first-page* header when it has a distinct
        titlePg header (the letterhead forms), else the primary header — so the
        code always lands on page 1. Page-anchored to *corner* (in front of
        content) so it never reflows the letterhead; accompanies — does not
        replace — the human-readable ``Ref:`` text stamp. Returns False on any
        error (logs a warning) so a code failure never breaks PDF export,
        matching ``stamp_ref_number``'s contract.
        """
        try:
            from docx.shared import Cm

            from app.core._docx_helpers import insert_floating_image_in_header
            from app.core.qr import make_aztec_png

            png = make_aztec_png(ref_number)
            doc = Document(str(docx_path))
            section = doc.sections[0]
            # The header that renders on page 1: first-page header for titlePg
            # forms (their logo lives there), else the primary header.
            if section.different_first_page_header_footer:
                header = section.first_page_header
            else:
                header = section.header
            header.is_linked_to_previous = False

            pw = int(section.page_width or 0)
            ph = int(section.page_height or 0)
            size = int(size_cm * 360000)
            margin = int(margin_cm * 360000)
            if corner == "top-right":
                x, y = pw - size - margin, margin
            elif corner == "bottom-right":
                x, y = pw - size - margin, ph - size - margin
            elif corner == "bottom-left":
                x, y = margin, ph - size - margin
            else:  # top-left
                x, y = margin, margin

            ok = insert_floating_image_in_header(header, png, x_emu=x, y_emu=y, size_emu=size)
            if ok:
                # Only the top-left code shares the header corner with the "Ref:"
                # text stamp; indent that paragraph clear of the (page-anchored)
                # code. Top-right forms keep the ref text untouched at top-left.
                if corner == "top-left" and header.paragraphs:
                    header.paragraphs[0].paragraph_format.left_indent = Cm(
                        margin_cm + size_cm + 0.25
                    )
                doc.save(str(docx_path))
            return ok
        except Exception as e:
            log.warning("stamp_aztec_code failed for %s: %s", docx_path, e)
            return False


# Suppress unused-import warning — replace_paragraph_text is intentionally
# re-exported for callers that still build documents directly (e.g., Phase 04
# services). Will be cleaner once those callers also move to render().
_ = replace_paragraph_text
