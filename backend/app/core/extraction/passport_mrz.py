from __future__ import annotations

import logging
import re
from collections.abc import Iterator
from functools import cache
from itertools import chain
from typing import TYPE_CHECKING

from app.core.extraction.dates import parse_mrz_date
from app.core.extraction.types import DocType, ExtractedField, Extraction
from app.core.nationalities import nationality_by_code, resolve_country

if TYPE_CHECKING:
    from mrz.checker.td3 import TD3CodeChecker

log = logging.getLogger(__name__)
_warned_missing_mrz = False

# TD3 rows are exactly 44 characters. Keep shorter rows as layout hints for
# classification, not as input to the checker.
_TD3_COLUMNS = 44
_MRZ_CHARS = re.compile(r"[A-Z0-9<]{30,44}")


def _mrz_pairs(text: str) -> Iterator[tuple[str, str]]:
    first: str | None = None
    for raw in text.upper().splitlines():
        line = raw.strip().replace(" ", "")
        has_fill = "<" in line
        if not _MRZ_CHARS.fullmatch(line) or (not has_fill and len(line) != _TD3_COLUMNS):
            continue
        if first is not None:
            yield first, line
        # Only the name row needs a filler/separator. The number row can be
        # entirely occupied by real data and check digits.
        first = line if line.startswith("P") and has_fill else None


def find_mrz_lines(text: str) -> str | None:
    """Return the first structural MRZ hint for document classification."""
    pair = next(_mrz_pairs(text), None)
    return "\n".join(pair) if pair is not None else None


def _checked_mrzs(text: str) -> Iterator[tuple[str, TD3CodeChecker]]:
    global _warned_missing_mrz
    candidates = (
        f"{first}\n{second}"
        for first, second in _mrz_pairs(text)
        if len(first) == len(second) == _TD3_COLUMNS
    )
    first_candidate = next(candidates, None)
    if first_candidate is None:
        return

    try:
        from mrz.checker.td3 import TD3CodeChecker
    except ImportError:
        if not _warned_missing_mrz:
            log.warning(
                "mrz package not installed — passport MRZ extraction disabled. "
                "Install mrz>=0.6.2 to enable passport number/expiry OCR."
            )
            _warned_missing_mrz = True
        return

    for lines in chain((first_candidate,), candidates):
        try:
            checker = TD3CodeChecker(lines)
        except Exception:
            continue
        yield lines, checker


def td3_identity(zone: str) -> str:
    """Keep the document code, issuer and entire second row of a validated TD3.

    The name (first row, columns 6-44) has no check digit and can differ
    between OCR-B and page OCR even when both read the same document.
    """
    return zone[:5] + zone[_TD3_COLUMNS + 1 :]


def validated_td3_texts(text: str) -> Iterator[str]:
    """Yield exact-length TD3 pairs that pass the existing checksums and field checks."""
    for lines, checker in _checked_mrzs(text):
        if checker:
            yield lines


@cache
def _country_labels() -> dict[str, str]:
    """Resolve ICAO nationalities to the same labels as employee reports."""
    from mrz.base.countries import english

    # The MRZ library uses names such as "Arab Emirates" and "British"
    # which are not employee aliases. Germany's ICAO code is D, not DEU.
    codes = {
        "ALA": "AX",
        "ARE": "AE",
        "BLM": "BL",
        "CCK": "CC",
        "D": "DE",
        "DEU": "DE",
        "FLK": "FK",
        "GBR": "GB",
        "LAO": "LA",
        "MAF": "MF",
        "REU": "RE",
        "SXM": "SX",
        "VAT": "VA",
        "VGB": "VG",
        "VIR": "VI",
        "XXA": "XB",
    }
    labels = {}
    for name, code in english.items():
        if country := resolve_country(name):
            labels[code] = country.label_ar
    for code, alpha2 in codes.items():
        if country := nationality_by_code(alpha2):
            labels[code] = country.label_ar
    return labels


def extract_passport(text: str) -> Extraction | None:
    best: TD3CodeChecker | None = None
    for _, checker in _checked_mrzs(text):
        if checker:
            best = checker
            break
        if best is None:
            best = checker
    if best is None:
        return None

    conf = 0.95 if best else 0.55
    f = best.fields()

    expiry = parse_mrz_date(f.expiry_date)
    dob = parse_mrz_date(f.birth_date)
    # Partial/garbled MRZ can leave these None — guard before .replace().
    given = (f.name or "").replace("<", " ").strip()
    surname = (f.surname or "").replace("<", " ").strip()
    doc_no = (f.document_number or "").replace("<", "")

    fields = [
        ExtractedField("name_en", f"{given} {surname}".strip(), conf),
        ExtractedField("passport_no", doc_no, conf),
    ]
    # Omit unresolved codes rather than overwriting a known employee value.
    if nationality := _country_labels().get(f.nationality):
        fields.append(ExtractedField("nationality", nationality, conf))
    if dob:
        fields.append(ExtractedField("dob", dob.isoformat(), conf))
    if expiry:
        fields.append(ExtractedField("expiry", expiry.isoformat(), conf))

    return Extraction(
        doc_type=DocType.PASSPORT,
        doc_type_confidence=conf,
        fields=fields,
        raw_text=text,
        language="en",
    )
