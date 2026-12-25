"""Read an Emirates ID or a vehicle licence into the Arabic fields of a permit.

The 1/5 permit letter is Arabic, so every value here is Arabic where the card or
a known vocabulary gives one. Both cards print each field between an English and
an Arabic label (``Veh. Type TOYOTA HILUX نوع المركبة``), so a line is split at
its labels instead of taking whatever follows one label.

This is an assist: a field that cannot be read is left out, never guessed, and
the operator confirms the form. ``vehicle_licence.extract_vehicle_licence``
stays the reader for the fleet profile, which keeps the printed wording.
"""

from __future__ import annotations

import re
from collections.abc import Mapping, Sequence

from app.core.extraction.dates import parse_date
from app.core.extraction.vehicle_licence import normalize_arabic_digits, normalize_emirate
from app.core.nationalities import resolve_country

_AR = "\u0621-\u064a\u0671-\u06d3"
_AR_RUN = re.compile(rf"[{_AR}][{_AR} ]*[{_AR}]|[{_AR}]")
_LATIN_RUN = re.compile(r"[A-Za-z][A-Za-z0-9 .'&/-]*")
# Tesseract wraps mixed-direction words in these; tatweel and harakat only vary spelling.
_INVISIBLE = re.compile("[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff\u0640\u064b-\u0652]")
_DATE = re.compile(r"\b\d{2}[/.-]\d{2}[/.-]\d{4}\b")
_UAE_ID = re.compile(r"\b784[- ]?(\d{4})[- ]?(\d{7})[- ]?(\d)\b")

Labels = Mapping[str, re.Pattern[str]]


def _label(*variants: str) -> re.Pattern[str]:
    return re.compile("|".join(f"(?:{variant})" for variant in variants), re.IGNORECASE)


_CARD_LABELS: Labels = {
    "name": _label(r"\bName\b", r"(?<![\u0621-\u064a])ال[إاأ]سم(?![\u0621-\u064a])"),
    "nationality": _label(r"\bNationality\b", r"الجنسي[ةه]"),
    # Labels that only end the value before them.
    "id": _label(r"\bID\s*Number\b", r"رقم\s*الهوي[ةه]"),
    "birth": _label(r"\bDate\s*of\s*Birth\b", r"تاريخ\s*الميلاد"),
    "sex": _label(r"\bSex\b", r"الجنس(?![\u0621-\u064a])"),
    "issue": _label(r"\bIssu(?:e|ing)\s*Date\b", r"تاريخ\s*ال[إاأ]صدار"),
    "expiry": _label(r"\bExpiry\s*Date\b", r"تاريخ\s*ال[إاأ]نتهاء"),
    "signature": _label(r"\bSignature\b", r"التوقيع"),
}

_LICENCE_LABELS: Labels = {
    "plate": _label(
        r"(?:Traffic\s*)?Plate\s*(?:No\.?|Number)", r"رقم\s*(?:ال)?لوح[ةه](?:\s*المرور)?"
    ),
    "category": _label(
        r"(?:Plate\s*)?(?:Category|Class|Kind)\b", r"(?:نوع|فئ[ةه])\s*اللوح[ةه]", r"الفئ[ةه]"
    ),
    "emirate": _label(r"Place\s*of\s*Issue", r"(?:جه[ةه]|مكان)\s*ال[إاأ]صدار"),
    "traffic": _label(
        r"T\.?\s*C\.?\s*(?:No\.?|Number)", r"(?:الرمز|رقم)\s*(?:ال)?مرور(?:ي)?", r"رقم\s*الملف"
    ),
    "owner": _label(r"\bOwner\b", r"(?:[إا]سم\s*)?المالك"),
    "nationality": _label(r"\bNationality\b", r"الجنسي[ةه]"),
    # Before "expiry": the insurance date must not become the licence date.
    "insurance": _label(
        r"\bIns(?:urance|\.)?\s*Exp(?:iry\b|\.|\b)(?:\s*Date)?",
        r"(?:تاريخ\s*)?(?:ال)?[إا]نتهاء\s*(?:ال)?ت[أا]مين",
    ),
    "expiry": _label(
        r"\b(?:Reg(?:istration|\.)?\s*|Licen[cs]e\s*)?Exp(?:iry\b|\.|\b)(?:\s*Date)?",
        r"تاريخ\s*ال[إا]نتهاء",
        r"[إا]نتهاء\s*(?:الترخيص|التسجيل|الرخص[ةه])",
    ),
    "registered": _label(r"\bReg(?:istration|\.)?\s*Date", r"تاريخ\s*التسجيل"),
    "year": _label(r"Model\s*Year|Year\s*of\s*Manufacture", r"سن[ةه]\s*الصنع"),
    "type": _label(r"\bVeh(?:icle|\.)?\s*Type\b", r"نوع\s*المركب[ةه]", r"\bType\b", r"النوع"),
    "make": _label(r"\bMake\b", r"الصانع|الشرك[ةه]\s*الصانع[ةه]"),
    "model": _label(r"\bModel\b", r"الموديل|الطراز|(?<![\u0621-\u064a])موديل"),
    "colour": _label(r"\bColou?r\b", r"(?:ال)?لون(?![\u0621-\u064a])"),
    "origin": _label(r"\bOrigin\b", r"بلد\s*(?:الصنع|المنش[أا])"),
    "passengers": _label(r"\bNum\.?\s*of\s*Pass\w*\.?", r"عدد\s*الركاب"),
    "engine": _label(r"\bEng(?:ine|\.)?\s*(?:No\.?|Number)", r"رقم\s*المحرك"),
    "chassis": _label(
        r"\b(?:Chassis|VIN)\b\s*(?:No\.?|Number)?", r"رقم\s*(?:الشاصي|القاعد[ةه]|الهيكل)"
    ),
    "weight": _label(r"\bG\.?\s*V\.?\s*W\.?", r"Empty\s*Weight", r"الوزن[^\n:]{0,12}"),
    "policy": _label(r"\bPolicy\s*(?:No\.?)?", r"رقم\s*(?:ال)?(?:وثيق[ةه]|بوليص[ةه])"),
    "mortgage": _label(r"\bMortgage\s*By\b", r"(?:جه[ةه]\s*)?الرهن"),
}

_COLOURS = {
    "WHITE": "أبيض",
    "BLACK": "أسود",
    "SILVER": "فضي",
    "GREY": "رمادي",
    "GRAY": "رمادي",
    "RED": "أحمر",
    "BLUE": "أزرق",
    "GREEN": "أخضر",
    "YELLOW": "أصفر",
    "ORANGE": "برتقالي",
    "BROWN": "بني",
    "BEIGE": "بيج",
    "GOLD": "ذهبي",
    "BRONZE": "برونزي",
    "MAROON": "عنابي",
    "PURPLE": "بنفسجي",
    "PINK": "وردي",
}
_CATEGORIES = {
    "PRIVATE": "خصوصي",
    "COMMERCIAL": "تجاري",
    "TRANSPORT": "نقل",
    "TAXI": "أجرة",
    "MOTORCYCLE": "دراجة نارية",
    "GOVERNMENT": "حكومي",
    "EXPORT": "تصدير",
    "TRAILER": "مقطورة",
}
_BODIES = {
    "SEDAN": "صالون",
    "SALOON": "صالون",
    "STATION WAGON": "ستيشن",
    "STATION": "ستيشن",
    "SUV": "دفع رباعي",
    "PICK UP": "بيك أب",
    "PICKUP": "بيك أب",
    "MINIBUS": "حافلة صغيرة",
    "MINI BUS": "حافلة صغيرة",
    "BUS": "حافلة",
    "VAN": "فان",
    "TRUCK": "شاحنة",
    "TRAILER": "مقطورة",
    "TANKER": "صهريج",
    "FORKLIFT": "رافعة شوكية",
    "CRANE": "رافعة",
    "MOTORCYCLE": "دراجة نارية",
}
_MAKES = {
    "TOYOTA": "تويوتا",
    "NISSAN": "نيسان",
    "MITSUBISHI": "ميتسوبيشي",
    "HONDA": "هوندا",
    "HYUNDAI": "هيونداي",
    "KIA": "كيا",
    "FORD": "فورد",
    "CHEVROLET": "شيفروليه",
    "GMC": "جي إم سي",
    "MERCEDES BENZ": "مرسيدس",
    "MERCEDES-BENZ": "مرسيدس",
    "MERCEDES": "مرسيدس",
    "BMW": "بي إم دبليو",
    "AUDI": "أودي",
    "LEXUS": "لكزس",
    "INFINITI": "إنفينيتي",
    "LAND ROVER": "لاند روفر",
    "RANGE ROVER": "رنج روفر",
    "JEEP": "جيب",
    "DODGE": "دودج",
    "MAZDA": "مازدا",
    "SUZUKI": "سوزوكي",
    "ISUZU": "إيسوزو",
    "HINO": "هينو",
    "FUSO": "فوسو",
    "TATA": "تاتا",
    "ASHOK LEYLAND": "أشوك ليلاند",
    "MAN": "مان",
    "VOLVO": "فولفو",
    "SCANIA": "سكانيا",
    "RENAULT": "رينو",
    "PEUGEOT": "بيجو",
    "VOLKSWAGEN": "فولكس فاجن",
    "TESLA": "تسلا",
    "MG": "إم جي",
    "CHERY": "شيري",
    "GEELY": "جيلي",
    "CHANGAN": "شانجان",
    "HAVAL": "هافال",
    "JAC": "جاك",
}
_MODELS = {
    "LAND CRUISER PRADO": "لاند كروزر برادو",
    "LAND CRUISER": "لاند كروزر",
    "HILUX": "هايلكس",
    "HIACE": "هايس",
    "COASTER": "كوستر",
    "COROLLA CROSS": "كورولا كروس",
    "COROLLA": "كورولا",
    "CAMRY": "كامري",
    "PRADO": "برادو",
    "FORTUNER": "فورتشنر",
    "YARIS": "يارس",
    "INNOVA": "إنوفا",
    "PATROL": "باترول",
    "SUNNY": "صني",
    "ALTIMA": "ألتيما",
    "NAVARA": "نافارا",
    "URVAN": "أورفان",
    "PAJERO": "باجيرو",
    "LANCER": "لانسر",
    "CANTER": "كانتر",
    "ROSA": "روزا",
    "ACCORD": "أكورد",
    "CIVIC": "سيفيك",
    "ELANTRA": "إلنترا",
    "SONATA": "سوناتا",
    "TUCSON": "توسان",
    "SPORTAGE": "سبورتاج",
    "TAHOE": "تاهو",
    "WRANGLER": "رانجلر",
    "RANGER": "رينجر",
}
_COMPANY = re.compile(
    r"شرك[ةه]|مؤسس[ةه]|مجموع[ةه]|ذ\.?\s?م\.?\s?م|\b(?:LLC|L\.L\.C|EST|CO|COMPANY|GROUP|TRADING|"
    r"CONTRACTING|SERVICES|TRANSPORT|RENT|LEASING|ESTABLISHMENT)\b",
    re.IGNORECASE,
)


def _plain(text: str) -> str:
    return normalize_arabic_digits(_INVISIBLE.sub("", text)).replace("\u00a0", " ")


def _mirrored(line: str) -> str:
    """Undo a text layer that stores Arabic in display order (last letter first)."""
    return re.sub(r"[A-Za-z0-9][A-Za-z0-9 ./:'-]*", lambda m: m.group()[::-1], line[::-1])


def _lines(text: str, labels: Labels) -> list[str]:
    lines = [line.strip() for line in _plain(text).splitlines() if line.strip()]
    arabic = [line for line in lines if _AR_RUN.search(line)]
    hits = sum(1 for line in arabic if _arabic_label(line, labels))
    mirrored_hits = sum(1 for line in arabic if _arabic_label(_mirrored(line), labels))
    if mirrored_hits > hits:
        return [_mirrored(line) if line in arabic else line for line in lines]
    return lines


def _arabic_label(line: str, labels: Labels) -> bool:
    return any(
        _AR_RUN.search(match.group()) for rx in labels.values() for match in rx.finditer(line)
    )


def _label_spans(line: str, labels: Labels) -> list[tuple[int, int, str]]:
    """Labels on the line, left to right. The longest, first-listed match wins an overlap."""
    found = [
        (match.start(), match.end(), key)
        for key, rx in labels.items()
        for match in rx.finditer(line)
    ]
    kept: list[tuple[int, int, str]] = []
    for span in sorted(found, key=lambda s: s[0] - s[1]):
        if all(span[1] <= other[0] or span[0] >= other[1] for other in kept):
            kept.append(span)
    return sorted(kept)


def _clean(value: str) -> str:
    return re.sub(r"\s+", " ", value).strip(" :/|\\.,;-_=*\"'")


def _values(lines: Sequence[str], labels: Labels) -> dict[str, list[str]]:
    """Every value printed beside each label, in reading order."""
    out: dict[str, list[str]] = {}
    spans = [_label_spans(line, labels) for line in lines]
    for index, line in enumerate(lines):
        row = spans[index]
        if not row:
            continue
        keys = {key for _, _, key in row}
        if len(keys) == 1:
            key = row[0][2]
            pieces, at = [], 0
            for start, end, _ in row:
                pieces.append(line[at:start])
                at = end
            pieces.append(line[at:])
            found = [piece for piece in map(_clean, pieces) if piece]
            # The value can sit under its label.
            if not found and index + 1 < len(lines) and not spans[index + 1]:
                found = [_clean(lines[index + 1])]
            out.setdefault(key, []).extend(found)
            continue
        for position, (_, end, key) in enumerate(row):
            until = row[position + 1][0] if position + 1 < len(row) else len(line)
            if value := _clean(line[end:until]):
                out.setdefault(key, []).append(value)
    return out


def _arabic(values: Sequence[str], *, min_words: int = 1) -> str | None:
    for value in values:
        for run in _AR_RUN.findall(value):
            text = str(_clean(run))
            if len(text) > 1 and len(text.split()) >= min_words:
                return text
    return None


def _latin(values: Sequence[str]) -> str | None:
    for value in values:
        if (match := _LATIN_RUN.search(value)) and len(text := _clean(match.group())) > 1:
            return text
    return None


def _word(term: str, text: str) -> re.Match[str] | None:
    return re.search(rf"(?<![A-Z]){re.escape(term)}(?![A-Z])", text)


def _translate(values: Sequence[str], vocabulary: Mapping[str, str]) -> str | None:
    """The value in Arabic: as printed, else the known word for the English one."""
    known = set(vocabulary.values())
    for value in values:
        for run in _AR_RUN.findall(value):
            if (text := _clean(run)) in known:
                return str(text)
    for value in values:
        upper = value.upper()
        for term in sorted(vocabulary, key=len, reverse=True):
            if _word(term, upper):
                return vocabulary[term]
    return _arabic(values)


def _date_value(values: Sequence[str]) -> str | None:
    for value in values:
        if (match := _DATE.search(value)) and (parsed := parse_date(match.group())):
            return parsed.isoformat()
    return None


def _vehicle_name(values: Sequence[str]) -> str | None:
    """Make and model in Arabic; a model without a known Arabic name keeps its own."""
    for value in values:
        upper = value.upper()
        for term in sorted(_MAKES, key=len, reverse=True):
            if not (match := _word(term, upper)):
                continue
            rest = _clean(re.sub(r"[^A-Z0-9 -]", " ", upper[match.end() :]))
            rest = _clean(re.sub(r"\b(?:19|20)\d{2}\b", "", rest))
            for body in _BODIES:
                rest = _clean(re.sub(rf"\b{re.escape(body)}\b", "", rest))
            for model in sorted(_MODELS, key=len, reverse=True):
                if _word(model, rest):
                    return f"{_MAKES[term]} {_MODELS[model]}"
            if not rest and (arabic := _arabic([value[match.end() :]])):
                known = {_MAKES[term], *_BODIES.values()}
                rest = " ".join(word for word in arabic.split() if word not in known)
            return f"{_MAKES[term]} {rest}".strip()
    for value in values:
        for make in _MAKES.values():
            if make in value:
                return _arabic([value[value.index(make) :]])
    return None


def read_person(text: str) -> dict[str, str]:
    """``name``, ``uae_id`` and ``nationality`` from an Emirates ID."""
    out: dict[str, str] = {}
    lines = _lines(text, _CARD_LABELS)
    if match := _UAE_ID.search("\n".join(lines)):
        out["uae_id"] = "784-{}-{}-{}".format(*match.groups())
    values = _values(lines, _CARD_LABELS)
    # The card prints both names; the letter needs the Arabic one.
    names = values.get("name", [])
    if name := _arabic(names, min_words=2) or _arabic(names) or _latin(names):
        out["name"] = name
    for value in values.get("nationality", []):
        for candidate in (*_AR_RUN.findall(value), *_LATIN_RUN.findall(value)):
            if country := resolve_country(_clean(candidate)):
                out.setdefault("nationality", country.label_ar)
    if "nationality" not in out and (raw := _arabic(values.get("nationality", []))):
        out["nationality"] = raw
    return out


def read_vehicle(text: str) -> dict[str, str]:
    """Permit vehicle fields from a UAE vehicle licence (mulkiya)."""
    lines = _lines(text, _LICENCE_LABELS)
    values = _values(lines, _LICENCE_LABELS)
    out: dict[str, str] = {}

    plates = values.get("plate", [])
    for value in plates:
        # "14 / 58216" is a plate code and a number, also where OCR lost the slash;
        # "A 45213" is a letter and a number.
        if match := re.search(
            r"(?<!\d)(\d{1,3})(?:\s*[\\/|-]\s*|\s+)(\d{1,6})(?!\d)|\b([A-Z]{0,3})\s?(\d{1,6})\b",
            value,
        ):
            code, number, letters, plain = match.groups()
            out["plate_no"] = f"{code}/{number}" if number else f"{letters or ''} {plain}".strip()
            break

    for value in (*values.get("emirate", []), *plates):
        runs = (*_AR_RUN.findall(value), *_LATIN_RUN.findall(value))
        if emirate := next(filter(None, map(normalize_emirate, runs)), None):
            out["plate_emirate"] = emirate
            break

    # Some emirates print the category beside the plate number, with no label.
    unlabelled = [
        value for value in plates if _translate([value], _CATEGORIES) in _KNOWN_CATEGORIES
    ]
    if category := _translate([*values.get("category", []), *unlabelled], _CATEGORIES):
        out["plate_category"] = category

    for value in values.get("traffic", []):
        if match := re.search(r"\d{4,10}", value):
            out["traffic_no"] = match.group()
            break

    # "Model" holds the year on most cards and "Veh. Type" the make.
    described = [*values.get("make", []), *values.get("type", []), *values.get("model", [])]
    models = [v for v in values.get("model", []) if not re.fullmatch(r"(?:19|20)\d{2}", v)]
    makers = values.get("make", []) or [v for v in values.get("type", []) if _vehicle_name([v])]
    joined = [
        " ".join((make, *(m for m in models[:1] if m.casefold() not in make.casefold())))
        for make in makers[:1]
    ]
    # A make outside the known list keeps its printed name in front of the model.
    printed = joined[0] if joined and (_arabic(joined) or _latin(joined)) else None
    if vehicle := (
        _vehicle_name([*joined, *described]) or printed or _arabic(models) or _latin(models)
    ):
        out["make_model"] = vehicle
    body = _translate(values.get("type", []), _BODIES)
    if body and body not in out.get("make_model", "") and not _vehicle_name([body]):
        out["vehicle_type"] = body

    if colour := _translate(values.get("colour", []), _COLOURS):
        out["colour"] = colour
    if expiry := _date_value(values.get("expiry", [])):
        out["reg_expiry"] = expiry

    owners = values.get("owner", [])
    owner = _arabic(owners, min_words=2) or _latin(owners)
    # A company owns the vehicle but does not drive it.
    if owner and not any(_COMPANY.search(value) for value in owners):
        out["driver_name"] = owner
    return out


_KNOWN_CATEGORIES = frozenset(_CATEGORIES.values())
