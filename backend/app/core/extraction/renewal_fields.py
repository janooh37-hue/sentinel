"""Conservative field evidence for document renewal, not general intake."""

from __future__ import annotations

import re
from collections.abc import Callable, Iterable, Iterator
from datetime import date
from itertools import chain
from typing import Literal

from app.core.constants import ARABIC_MONTHS
from app.core.extraction import emirates_id, passport_mrz
from app.core.extraction.classifier import classify
from app.core.extraction.dates import parse_mrz_date
from app.core.extraction.types import DocType, ExtractedField, Extraction

_DIGITS_AND_PUNCTUATION = str.maketrans(
    "٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹\N{NON-BREAKING HYPHEN}\N{EN DASH}\N{EM DASH}\N{MINUS SIGN}\N{FULLWIDTH COLON}",
    "01234567890123456789----:",
    "\u061c\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069",
)
_H = r"[^\S\r\n\v\f\x85\u2028\u2029]"
_ID_SEPARATOR = rf"(?:{_H}*-{_H}*|{_H}*)"
_UAE_ID = re.compile(
    rf"(?<![\w<-])(784){_ID_SEPARATOR}([0-9]{{4}}){_ID_SEPARATOR}"
    rf"([0-9]{{7}}){_ID_SEPARATOR}([0-9])(?![\w<-])"
)
_TD1_ROW = re.compile(r"[A-Z0-9<]{30}")
_PASSPORT_HEADING = re.compile(
    rf"^{_H}*(?:passport|جواز{_H}+(?:ال)?سفر){_H}*(?=\r?$|[:/|])"
    rf"|^{_H}*(?:passport{_H}+(?:no|number)|رقم{_H}+جواز{_H}+(?:ال)?سفر)\b",
    re.IGNORECASE | re.MULTILINE,
)

_DATE_LABEL = re.compile(
    rf"(?<!\w)(?:"
    rf"(?P<expiry>date{_H}+of{_H}+expir(?:y|ation)|expir(?:y|ation)(?:{_H}+date)?|"
    rf"valid{_H}+until|تاريخ{_H}+(?:ال)?[اإ]نتهاء(?:{_H}+الصلاحية)?)|"
    rf"date{_H}+of{_H}+birth|d\.?o\.?b\b\.?|تاريخ{_H}+(?:الميلاد|الولادة)"
    rf")(?!\w){_H}*(?:[:-]{_H}*)?(?P<next_line>(?:\r?\n{_H}*){{1,2}})?",
    re.IGNORECASE,
)
_WORD_SEPARATOR = rf"(?:{_H}*-{_H}*|{_H}+)"
_DATE_VALUE = re.compile(
    rf"(?:"
    rf"(?P<first>[0-9]{{1,4}}){_H}*(?P<sep>[-/.]){_H}*(?P<middle>[0-9]{{1,2}})"
    rf"{_H}*(?P=sep){_H}*(?P<last>[0-9]{{1,4}})|"
    rf"(?P<day>[0-9]{{1,2}}){_WORD_SEPARATOR}(?P<month>[^\W\d_]+)\.?"
    rf"{_WORD_SEPARATOR}(?P<year>[0-9]{{4}})"
    rf")(?!\w|[-/.][0-9])"
)
_DATE_LINE_END = re.compile(rf"{_H}*(?:\r?\n|\Z)")

_EN_MONTHS = (
    "january",
    "february",
    "march",
    "april",
    "may",
    "june",
    "july",
    "august",
    "september",
    "october",
    "november",
    "december",
)
_MONTHS = {
    label: i
    for i, (en, ar) in enumerate(zip(_EN_MONTHS, ARABIC_MONTHS, strict=True), 1)
    for label in (en, en[:3], ar)
}
_MONTHS["sept"] = _MONTHS["sep"]


class ConflictingIdentityError(ValueError):
    """The scan has contradictory evidence about the identity to renew."""


def _one_identity(candidates: Iterable[str], *, key: Callable[[str], str] = str) -> str | None:
    values = iter(candidates)
    first = next(values, None)
    if first is None:
        return None
    identity = key(first)
    if any(key(value) != identity for value in values):
        raise ConflictingIdentityError(
            "The scan contains different readings of the document identity."
        )
    return first


def _td1_candidates(text: str) -> Iterator[str]:
    first = second = ""
    for raw in text.upper().splitlines():
        line = raw.strip().replace(" ", "")
        # OCR may insert blank lines, but must not join across another field.
        if not line:
            continue
        if not _TD1_ROW.fullmatch(line):
            first = second = ""
            continue
        if re.match(r"I[A-Z<]ARE", first):
            yield "\n".join((first, second, line))
        first, second = second, line


def _uae_mrz_dates(text: str) -> Iterator[ExtractedField]:
    candidates = _td1_candidates(text)
    first = next(candidates, None)
    if first is None:
        return
    try:
        from mrz.checker.td1 import TD1CodeChecker
    except ImportError:
        return

    checked: str | None = None
    for candidate in chain((first,), candidates):
        # The third TD1 row contains only the unchecked name. A second OCR
        # reading of it must not contradict two already verified identity rows.
        identity = candidate.rpartition("\n")[0]
        if identity == checked:
            continue
        try:
            checker = TD1CodeChecker(candidate)
        except ValueError:
            continue
        if not checker:
            continue
        if checked is not None:
            raise ConflictingIdentityError(
                "The scan contains different Emirates ID machine-readable zones."
            )
        checked = identity
        values = checker.fields()
        # TD1 encodes a card serial, not necessarily the public Emirates ID number.
        for key, raw in (("dob", values.birth_date), ("expiry", values.expiry_date)):
            if value := parse_mrz_date(raw):
                yield ExtractedField(key, value.isoformat(), 0.95)


def _read_date(match: re.Match[str]) -> date | None:
    first = match["first"]
    if first is not None:
        middle, last = match["middle"], match["last"]
        if len(first) == 4 and len(last) <= 2:
            year, month, day = int(first), int(middle), int(last)
        elif len(last) == 4 and len(first) <= 2:
            day, month, year = int(first), int(middle), int(last)
        else:
            return None
    else:
        month = _MONTHS.get(match["month"].lower(), 0)
        day, year = int(match["day"]), int(match["year"])
    try:
        return date(year, month, day)
    except ValueError:
        return None


def _labelled_dates(text: str) -> Iterator[ExtractedField]:
    for label in _DATE_LABEL.finditer(text):
        match = _DATE_VALUE.match(text, label.end())
        if match is None or (label["next_line"] and not _DATE_LINE_END.match(text, match.end())):
            continue
        if value := _read_date(match):
            key = "expiry" if label["expiry"] is not None else "dob"
            yield ExtractedField(key, value.isoformat(), 0.9, text[label.start() : match.end()])


def extract_renewal_fields(text: str, kind: Literal["passport", "uae_id"]) -> Extraction:
    """Extract only unambiguous renewal evidence from combined OCR or PDF text."""
    normalized = text.translate(_DIGITS_AND_PUNCTUATION)
    classified, confidence, alternatives = classify(normalized)
    doc_type = classified
    mrz = None
    if classified is DocType.PASSPORT or DocType.PASSPORT in alternatives:
        mrz = _one_identity(
            passport_mrz.validated_td3_texts(normalized), key=passport_mrz.td3_identity
        )
    id_no = _one_identity("-".join(match.groups()) for match in _UAE_ID.finditer(normalized))
    td1_dates = list(_uae_mrz_dates(normalized))

    if mrz and (id_no or td1_dates):
        raise ConflictingIdentityError(
            "The scan contains passport and Emirates ID identity evidence."
        )
    if mrz:
        doc_type, confidence = DocType.PASSPORT, 0.95
    elif td1_dates:
        doc_type, confidence = DocType.EMIRATES_ID, 0.95
    elif classified is DocType.UNKNOWN:
        if id_no:
            doc_type, confidence = DocType.EMIRATES_ID, 0.9
        elif _PASSPORT_HEADING.search(normalized):
            doc_type, confidence = DocType.PASSPORT, 0.65
    if doc_type is not classified and classified is not DocType.UNKNOWN:
        alternatives = [classified, *(alt for alt in alternatives if alt is not doc_type)]

    expected = DocType.PASSPORT if kind == "passport" else DocType.EMIRATES_ID
    if doc_type is not expected:
        return Extraction(doc_type, confidence, [], alternatives, text)

    if doc_type is DocType.PASSPORT:
        # A structural hint may classify a passport, but cannot supply any fields.
        checked = passport_mrz.extract_passport(mrz) if mrz is not None else None
        fields = {field.key: field for field in checked.fields} if checked is not None else {}
    else:
        existing = emirates_id.extract_emirates_id(normalized)
        fields = {
            field.key: field
            for field in existing.fields
            if field.key not in ("dob", "expiry", "uae_id_no")
        }
        if id_no:
            fields["uae_id_no"] = ExtractedField("uae_id_no", id_no, 0.97, id_no)
            confidence = max(confidence, 0.9)
        fields.update((field.key, field) for field in td1_dates)

    expiry_conflict = False
    for field in _labelled_dates(normalized):
        prior = fields.setdefault(field.key, field)
        if prior.value != field.value:
            if field.key == "dob":
                raise ConflictingIdentityError("The scan contains different dates of birth.")
            expiry_conflict = True
    if expiry_conflict:
        fields.pop("expiry")

    return Extraction(
        doc_type,
        confidence,
        list(fields.values()),
        alternatives,
        text,
        language="en" if doc_type is DocType.PASSPORT else "ar+en",
    )
