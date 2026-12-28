"""Check and add a list of employees.

The browser holds the list between steps; every step runs the same check, and
``add`` runs it again under the write lock, so a stale review cannot add a
number someone else has just used.
"""

from __future__ import annotations

import re
from collections import Counter, defaultdict
from collections.abc import Collection, Iterable, Mapping, Sequence
from datetime import date, datetime
from typing import Final, Literal

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.errors import ValidationFailedError
from app.core.book_text import normalize_ar
from app.core.clock import organization_today
from app.core.duty import FEMALE_STAFF_UNIT, FEMALE_STAFF_UNIT_EN
from app.core.employee_list import (
    EmployeeList,
    EmployeeListError,
    has_arabic,
    has_latin,
    is_blank,
    read_text,
    read_workbook,
    strip_marks,
)
from app.core.employee_number import is_employee_number
from app.core.employee_site import (
    DEFAULT_SITE,
    EMPLOYEE_SITES,
    LOANED,
    EmployeeSite,
    is_loaned,
    names_wathba_1,
    read_site,
)
from app.core.nationalities import resolve_country
from app.core.phone import normalize_phone
from app.db.models import Employee, EmployeeFormerId
from app.db.repos._locking import begin_immediate_if_idle
from app.schemas.employee import EMPLOYEE_STATUS_ACTIVE, EMPLOYEE_STATUS_LOANED, EmployeeCreate
from app.schemas.employee_bulk import (
    EmployeeBulkField,
    EmployeeBulkIssue,
    EmployeeBulkNote,
    EmployeeBulkRead,
    EmployeeBulkResult,
    EmployeeBulkRow,
    EmployeeBulkRowWrite,
)
from app.services import employee_service
from app.services.workforce_seed_service import DUTY_UNIT_TO_CREW

_DIGITS = str.maketrans("٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹", "01234567890123456789")
_LIMITS: Final = (
    ("name_ar", 256),
    ("name_en", 256),
    ("department", 128),
    ("duty_unit", 128),
    ("duty_post", 128),
    ("position", 128),
    ("contact", 128),
    ("nationality", 128),
)
# Day first, as dates are written here. ``read`` turns a month-first column round first.
_DATE_FORMATS: Final = ("%Y-%m-%d", "%d-%m-%Y", "%d-%m-%y", "%d-%b-%Y", "%d-%b-%y", "%d-%B-%Y")


#: Exports write a date with a time nobody meant: 2019-05-17 00:00:00.
_TIME: Final = re.compile(
    r"(?:T|\s+)\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:\s*[AP]M)?$", re.IGNORECASE
)


def _date_text(text: str) -> str:
    return _TIME.sub("", text.translate(_DIGITS).strip())


def _parse_date(text: str) -> date | None:
    compact = re.sub(r"[\s/.\-]+", "-", _date_text(text))
    for pattern in _DATE_FORMATS:
        try:
            parsed = datetime.strptime(compact, pattern).date()
        except ValueError:
            continue
        return parsed if 1930 <= parsed.year <= 2100 else None
    return None


_NUMERIC_DATE = re.compile(r"(\d{1,2})[\s/.\-]+(\d{1,2})[\s/.\-]+(\d{4}|\d{2})")


def _day_first(rows: Iterable[dict[str, str]]) -> None:
    """Turn round a date column pasted from a month-first sheet.

    One date such as ``3/25/2020`` shows how the whole column is written, unless
    another date in it can only be day first: then nothing is assumed.
    """
    rows = list(rows)
    for field in _DATES:
        found = [
            (row, match)
            for row in rows
            if (match := _NUMERIC_DATE.fullmatch(_date_text(row[field])))
        ]
        if any(int(match[2]) > 12 for _, match in found) and all(
            int(match[1]) <= 12 for _, match in found
        ):
            for row, match in found:
                row[field] = f"{match[2]}/{match[1]}/{match[3]}"


def _parse_birth_date(text: str) -> date | None:
    parsed = _parse_date(text)
    # "1/2/65" reads as 2065; nobody is born in the future.
    if parsed and parsed > organization_today() and not re.search(r"\d{4}", text):
        return parsed.replace(year=parsed.year - 100)
    return parsed


#: The date fields, in the order a loose date is most likely meant for.
_DATES: Final[tuple[EmployeeBulkField, ...]] = (
    "dob",
    "doj",
    "uae_id_expiry",
    "passport_expiry",
)
_MIN_AGE: Final = 16


def _plausible(field: str, day: date) -> bool:
    """Whether a date can be what its box says, to catch two date columns traded."""
    this_year = organization_today().year
    if field == "dob":
        return day.year <= this_year - _MIN_AGE
    if field == "doj":
        return day.year <= this_year + 1
    return day.year >= this_year - _MIN_AGE + 1  # an expired document is still worth keeping


def _uae_id(text: str) -> str | None:
    """``784-1990-1234567-1`` from any spacing of its 15 digits."""
    digits = re.sub(r"[\s_-]+", "", text.translate(_DIGITS))
    if not re.fullmatch(r"784\d{12}", digits):
        return None
    return f"{digits[:3]}-{digits[3:7]}-{digits[7:14]}-{digits[14]}"


def _passport(text: str) -> str | None:
    if _parse_date(text) is not None:
        return None
    number = re.sub(r"[\s_-]+", "", text.translate(_DIGITS)).upper()
    # Ten digits or more is a phone or an ID; no passport is that long without letters.
    if not re.fullmatch(r"(?=.*\d)[A-Z0-9]{5,15}", number) or re.fullmatch(r"\d{10,}", number):
        return None
    return number


def _name_key(name: str | None) -> str:
    return normalize_ar(name or "").casefold()


#: Written apart or together: عبد الله, Abdul Rahman, Al-Mansoori.
_NAME_PREFIX: Final = re.compile(r"\b(عبد|ابو|al|el|abu|abd|abdul|abdel) (?=\w)")


def _person_key(name: str | None) -> str:
    return "".join(re.findall(r"\w+", _name_key(name)))


def _names_match(ours: str, theirs: str) -> bool:
    """Whether the words of one name are all in the other, written apart or together."""
    first, second = (" ".join(re.findall(r"\w+", _name_key(name))) for name in (ours, theirs))
    joined = [_NAME_PREFIX.sub(r"\1", name) for name in (first, second)]
    for a, b in ((first, second), joined):
        if {*a.split()} <= {*b.split()} or {*b.split()} <= {*a.split()}:
            return True
    return False


def _same_person(row: Mapping[str, str], name_ar: str | None, name_en: str | None) -> bool | None:
    """Whether a list and Sentinel name the same person; ``None`` when neither name compares.

    Lists often leave out a middle or family name, so the shorter name decides.
    """
    pairs = [
        (ours, theirs)
        for ours, theirs in ((row["name_ar"], name_ar), (row["name_en"], name_en))
        if ours and theirs
    ]
    return any(_names_match(ours, theirs) for ours, theirs in pairs) if pairs else None


def _repeated(
    row: int, values: Mapping[str, str], holders: Sequence[tuple[int, dict[str, str]]]
) -> int | None:
    """The other row to compare when a number is in the list twice.

    Two people with one number are both stopped: the order of the list does not say
    whose it is. The same person listed twice is stopped the second time only.
    """
    for other, theirs in holders:
        if other != row and _same_person(values, theirs["name_ar"], theirs["name_en"]) is False:
            return other
    first = holders[0][0]
    return None if first == row else first


def _spellings(names: Iterable[str | None]) -> dict[str, str]:
    """The usual spelling of each place name, so a list does not add a second one."""
    usual: dict[str, str] = {}
    for name, _ in Counter((name or "").strip() for name in names).most_common():
        usual.setdefault(_name_key(name), name)
    usual.pop("", None)
    return usual


def _known_units(used: Iterable[str | None]) -> dict[str, str]:
    """The seeded units are known before anyone is in them."""
    units = _spellings([*used, *DUTY_UNIT_TO_CREW])
    return units | {_name_key(FEMALE_STAFF_UNIT_EN): FEMALE_STAFF_UNIT}


_LEFT_WORDS: Final = frozenset(
    [
        "resigned",
        "resignation",
        "terminated",
        "termination",
        "transferred",
        "transfer",
        "left",
        "inactive",
        "retired",
        "retirement",
        "dismissed",
        "dismissal",
        "deceased",
        "dead",
        "died",
        "absconded",
        "absconding",
        "ended",
        "end",
        "expired",
        "cancelled",
        "canceled",
        "former",
        "not",
        "non",
        "no",
        "ex",
        "مستقيل",
        "مستقيله",
        "استقال",
        "استقاله",
        "مفصول",
        "مفصوله",
        "فصل",
        "منقول",
        "منقوله",
        "متقاعد",
        "متقاعده",
        "تقاعد",
        "متوفي",
        "متوفاه",
        "هارب",
        "ترك",
        "تارك",
        "نهايه",
        "ملغي",
        "نقل",
        "منتهي",
        "منتهيه",
        "انتهت",
        "انهاء",
        "غير",
        "انتهاء",
        "وفاه",
        "توفي",
        "توفيت",
        "اقاله",
        "منقطع",
        "انقطاع",
        "استغناء",
        "الاستغناء",
        "نقله",
        "نقلها",
        "ليس",
        "ليست",
        "لا",
        "لم",
        "سابق",
        "سابقا",
    ]
)
_LOANED_WORDS: Final = frozenset(
    ["loan", "loaned", "ملحق", "ملحقه", "الملحق", "معار", "معاره", "المعار", "اعاره", "الاعاره"]
)
#: Active only when the cell says nothing else, "على رأس عمله" included.
_ACTIVE_WORDS: Final = frozenset(
    ["active", "working", "on", "duty", "employed", "نشط", "نشطه", "علي", "راس", "عمله", "العمل", "عملها"]
)  # fmt: skip
_LEFT_FORMS: Final = re.compile(
    r"\b(?:(?:in|de|un)\W*activ|resign|retir|terminat|transfer|dismiss|deceas|abscond|cancel|quit"
    r"|leaver|fired|releas|reliev|discharg|separat|exit|offboard|withdraw|remov|laid off|redundan"
    r"|struck off|r[ua]n\W*away|demobili|vacat(?:ed|ing)|finished|gone\b|eos\b|last working day"
    r"|(?:ال)?(?:مستقيل|استقال|متقاعد|تقاعد|مفصول|منقول|متوف|هارب|هروب|غادر|مغادر|انهيت|انتهي"
    r"|الغاء|الغي|خرج|خروج|تسريح|اعفاء|معفي|مستبعد|استبعاد|مبعد|خارج الخدمه|عدم تجديد|توقف عن))"
)


def _read_status(text: str) -> Literal["left", "loaned", "active"] | None:
    """What a status cell means. Any sign of leaving wins: it must be looked at."""
    folded = _name_key(text)
    words = set(re.findall(r"\w+", folded))
    if words & _LEFT_WORDS or _LEFT_FORMS.search(folded):
        return "left"
    if words & _LOANED_WORDS:
        return "loaned"
    return "active" if words and words <= _ACTIVE_WORDS else None


def _implied_site(*places: str) -> EmployeeSite:
    return "al_wathba_1" if any(map(names_wathba_1, places)) else DEFAULT_SITE


#: Folded names already used for each place and for job titles.
_Known = Mapping[str, Collection[str]]


_PLACES: Final = ("department", "duty_unit", "duty_post")


def _site_in(field: str, text: str, *, named: bool = True) -> str | None:
    """The work site choice a cell stands for. "الملحق" is also a post, the annex."""
    if field in ("site", "department") and is_loaned(text):
        return LOANED
    return read_site(text, named=named)


def _place(values: dict[str, str], known: _Known) -> None:
    """Settle the site: its own column, else whichever place cell says which one."""
    written = values["site"]
    if own := _site_in("site", written, named=False):
        values["site"] = own
        for field in _PLACES:
            # The same site written twice; a different one is reported as misplaced.
            if _site_in(field, values[field]) == own:
                values[field] = ""
        return
    for field in _PLACES:
        # Lists often put only the site under "location" or "department". Whatever stood
        # in the site column instead trades places with it.
        if site := _site_in(field, values[field], named=field != "department"):
            # Only a place already in use is surely one: "Al Wathba" alone is a vague site.
            if not written or _name_key(written) in known[field]:
                values["site"], values[field] = site, written
                for other in _PLACES:
                    if _site_in(other, values[other]) == site:
                        values[other] = ""
            return
    values["site"] = written or _implied_site(*(values[field] for field in _PLACES))


#: Where a misplaced text may belong, the most certain kinds first.
_KINDS: Final[tuple[EmployeeBulkField, ...]] = (
    "site",
    "uae_id_no",
    "contact",
    "doj",
    "id",
    "passport_no",
    "duty_unit",
    "department",
    "duty_post",
    "position",
    "nationality",
)
#: Recognised by their form, so never right in another box.
_CERTAIN: Final = frozenset({"site", "contact", "uae_id_no", "passport_no", *_DATES})
#: Boxes that hold only their own kind of text, whatever a person says.
_STRICT: Final = _CERTAIN | {"id"}
#: The expiry box beside each document number.
_EXPIRY_OF: Final[dict[str, EmployeeBulkField]] = {
    "uae_id_no": "uae_id_expiry",
    "passport_no": "passport_expiry",
}
_NAMES: Final[tuple[EmployeeBulkField, ...]] = ("name_ar", "name_en")


def _phone_ok(text: str) -> bool:
    """A usable phone, not one that Excel or a typing slip has damaged."""
    text = text.translate(_DIGITS)
    if re.search(r"\d(?:[a-z]|e\+)\d", text, re.IGNORECASE):  # 05O1234567, 9.71502E+11
        return False
    digits = re.sub(r"[\s().-]", "", text)
    # One full number, or several in the same cell.
    if re.fullmatch(r"0[1-9]\d*", digits) and not re.fullmatch(
        r"(?:(?:00)?971\d{8,9}|0\d{8,9})+", digits
    ):
        return False
    return normalize_phone(text) is not None


def _is_phone(text: str) -> bool:
    """A cell that is nothing but a full phone number, not an Emirates ID or a piece of one."""
    return (
        re.fullmatch(r"(?!784)\+?[\d\s()-]+", text.translate(_DIGITS)) is not None
        and 9 <= len(re.findall(r"\d", text)) <= 14
        and _parse_date(text) is None
    )


def _looks_like(kind: str, text: str, known: _Known) -> bool:
    match kind:
        case "site":
            return read_site(text, named=True) is not None
        case "contact":
            return _is_phone(text)
        case "uae_id_no":
            return _uae_id(text) is not None
        case "passport_no":
            number = _passport(text)
            return number is not None and re.fullmatch(r"[A-Z]{1,4}\d{5,9}", number) is not None
        case "doj" | "dob" | "uae_id_expiry" | "passport_expiry":
            return _parse_date(text) is not None
        case "id":
            return is_employee_number(re.sub(r"[\s_-]+", "", text.translate(_DIGITS)).upper())
        case "nationality":
            return resolve_country(text) is not None
        case _:
            return _name_key(text) in known.get(kind, ())


def _at_home(field: str, text: str, known: _Known) -> bool:
    if field == "contact":  # looser than _is_phone: people add notes and second numbers
        return _phone_ok(text) and not any(
            _looks_like(kind, text, known) for kind in ("doj", "uae_id_no", "passport_no")
        )
    if field == "passport_no":
        return _passport(text) is not None
    return _looks_like(field, text, known)


def _date_box(field: str, day: date, values: dict[str, str]) -> EmployeeBulkField:
    """Which date box a date found in another kind of box is meant for."""
    boxes = [box for box in _DATES if _plausible(box, day)]
    if (own := _EXPIRY_OF.get(field)) in boxes:
        boxes.insert(0, own)
    for box in boxes:
        if values[box] and _parse_date(values[box]) is None:
            return box  # the two boxes were traded
    return boxes[0]


def _belongs(field: str, values: dict[str, str], known: _Known) -> EmployeeBulkField | None:
    """The other box this text belongs in, or ``None`` when it is fine where it is."""
    text = values[field]
    if not text or _at_home(field, text, known):
        return None
    for kind in _KINDS:
        if kind == field:
            continue
        # "ملحق" is also a job title, and some people are named after countries.
        if kind == "site":
            if field in _PLACES and _site_in(field, text):
                return kind
            continue
        if kind == "nationality" and field in _NAMES:
            continue
        # An employee number with a digit too many, not a passport.
        if kind == "passport_no" and field == "id" and re.fullmatch(r"[GT]\d+", text):
            continue
        if _looks_like(kind, text, known):
            day = _parse_date(text) if kind == "doj" else None
            return _date_box(field, day, values) if day else kind
    return None


def _date_to_trade(
    field: EmployeeBulkField, days: dict[EmployeeBulkField, date], wrong: list[EmployeeBulkField]
) -> EmployeeBulkField | None:
    """The one date box that explains a wrong date, or ``None`` rather than a guess."""
    fitting = [
        other for other in days if _plausible(other, days[field]) and _plausible(field, days[other])
    ]
    if both_wrong := [other for other in fitting if other in wrong]:
        return both_wrong[0]
    if field == "dob":  # traded, the person must have been old enough when joining
        fitting = [o for o in fitting if days[field].year - days[o].year >= _MIN_AGE]
    elif field != "doj":  # an old expiry says nothing against a good joining date
        return None
    return fitting[0] if len(fitting) == 1 else None


def _traded_dates(values: dict[str, str]) -> list[EmployeeBulkIssue]:
    """Real dates that cannot be right where they are, and the box to swap with if one fits."""
    days = {field: day for field in _DATES if (day := _parse_date(values[field]))}
    wrong = [field for field, day in days.items() if not _plausible(field, day)]
    issues: list[EmployeeBulkIssue] = []
    for field in wrong:
        if other := _date_to_trade(field, days, wrong):
            issues.append(
                EmployeeBulkIssue(field=field, code="misplaced", belongs=other, move="swap")
            )
        else:
            issues.append(EmployeeBulkIssue(field=field, code="wrong_date"))
    # Each date alone can be right, and still have someone join as a child.
    if not wrong and "dob" in days and "doj" in days:
        age = days["doj"].year - days["dob"].year
        if age <= -_MIN_AGE:
            issues.append(
                EmployeeBulkIssue(field="dob", code="misplaced", belongs="doj", move="swap")
            )
        elif age < _MIN_AGE:
            issues.append(EmployeeBulkIssue(field="dob", code="wrong_date"))
    return issues


def _move(
    field: str, target: str, values: dict[str, str], known: _Known
) -> Literal["move", "swap", "clear"] | None:
    """The correction to offer, only when it leaves both boxes better than before."""
    if not values[target]:
        return "move"
    if _name_key(values[target]) == _name_key(values[field]):
        return "clear"
    # What stands in the site box goes to a place box only when it is a known place.
    if target == "site" and _name_key(values["site"]) not in known.get(field, ()):
        return None
    # The site is one of three choices, so nothing can be swapped into it.
    if field == "site" or _at_home(target, values[target], known):
        return None
    return "swap"


def _misplaced(
    values: dict[str, str], kept: Collection[str], known: _Known
) -> list[EmployeeBulkIssue]:
    issues: list[EmployeeBulkIssue] = []
    for field in (*_NAMES, *dict.fromkeys((*_KINDS, *_DATES))):
        target = _belongs(field, values, known)
        if target is None:
            continue
        # A loaned person's department may name the site they came from; a unit or post may not.
        if field == "department" and values["site"] == LOANED and read_site(values[field]):
            continue
        # A post or a department may have a code, such as B12345, shaped like a passport.
        coded = target == "passport_no" and field in (*_PLACES, "position")
        can_keep = coded or (target not in _CERTAIN and field not in _STRICT)
        if can_keep and values[field] in kept:
            continue
        issues.append(
            EmployeeBulkIssue(
                field=field,
                code="misplaced",
                belongs=target,
                move=_move(field, target, values, known),
                can_keep=can_keep,
            )
        )
    return issues + _traded_dates(values)


def _clean(row: EmployeeBulkRowWrite, known: _Known) -> dict[str, str]:
    cells = row.model_dump(exclude={"row", "kept"})
    values = {key: " ".join(strip_marks(text).split()) for key, text in cells.items()}
    for field, text in values.items():
        if field == "id":
            continue
        # A failed Excel formula, such as #N/A, is no name; elsewhere it is reported as written.
        if is_blank(text) or (field in _NAMES and text.startswith("#")):
            values[field] = ""
    values["id"] = re.sub(r"[\s_-]+", "", values["id"].translate(_DIGITS)).upper()
    _place(values, known)
    status = _read_status(values["status"])
    if values["home_site"] not in EMPLOYEE_SITES:
        values["home_site"] = ""
    # Text in the site box that is no site is reported first; the status waits for it.
    unread_site = values["site"] not in (*EMPLOYEE_SITES, LOANED)
    if status == "loaned" and not unread_site:
        # Loaned wins over a site in the list; that site is kept as where they come from.
        if values["site"] in EMPLOYEE_SITES and (
            row.site.strip() or values["site"] != DEFAULT_SITE
        ):
            values["home_site"] = values["site"]
        values["site"] = LOANED
    if values["site"] != LOANED:
        values["home_site"] = ""
    if status == "active" or (status == "loaned" and not unread_site):
        values["status"] = ""
    contact = re.sub(r"\.0$", "", values["contact"].translate(_DIGITS))
    # Excel drops the leading zero of a mobile number stored as a number.
    if re.fullmatch(r"5\d{8}", contact):
        contact = "0" + contact
    values["contact"] = contact
    for field in _DATES:
        parse = _parse_birth_date if field == "dob" else _parse_date
        if day := parse(values[field]):
            values[field] = day.isoformat()
    values["uae_id_no"] = _uae_id(values["uae_id_no"]) or values["uae_id_no"]
    if not _uae_id(values["passport_no"]):
        values["passport_no"] = _passport(values["passport_no"]) or values["passport_no"]
    if country := resolve_country(values["nationality"]):
        values["nationality"] = country.label_ar
    return values


def _issues(
    values: dict[str, str],
    repeated: int | None,
    holder: str | None,
    misplaced: list[EmployeeBulkIssue],
) -> list[EmployeeBulkIssue]:
    issues: list[EmployeeBulkIssue] = []
    if not values["id"]:
        issues.append(EmployeeBulkIssue(field="id", code="missing"))
    elif not is_employee_number(values["id"]):
        issues.append(EmployeeBulkIssue(field="id", code="invalid"))
    elif holder is not None:
        issues.append(EmployeeBulkIssue(field="id", code="taken", detail=holder))
    elif repeated is not None:
        issues.append(EmployeeBulkIssue(field="id", code="repeated", detail=str(repeated)))
    if not (has_latin(values["name_en"]) or has_arabic(values["name_en"])):
        issues.append(EmployeeBulkIssue(field="name_en", code="missing"))
    elif has_arabic(values["name_en"]):
        issues.append(EmployeeBulkIssue(field="name_en", code="wrong_language"))
    if values["name_ar"] and (has_latin(values["name_ar"]) or not has_arabic(values["name_ar"])):
        issues.append(EmployeeBulkIssue(field="name_ar", code="wrong_language"))
    if values["site"] not in (*EMPLOYEE_SITES, LOANED):
        issues.append(EmployeeBulkIssue(field="site", code="invalid"))
    if values["duty_post"] and not values["duty_unit"]:
        issues.append(EmployeeBulkIssue(field="duty_unit", code="missing"))
    if values["contact"] and not _phone_ok(values["contact"]):
        issues.append(EmployeeBulkIssue(field="contact", code="invalid"))
    issues.extend(
        EmployeeBulkIssue(field=field, code="invalid")
        for field in _DATES
        if values[field] and _parse_date(values[field]) is None
    )
    if values["uae_id_no"] and _uae_id(values["uae_id_no"]) is None:
        issues.append(EmployeeBulkIssue(field="uae_id_no", code="invalid"))
    if values["passport_no"] and _passport(values["passport_no"]) is None:
        issues.append(EmployeeBulkIssue(field="passport_no", code="invalid"))
    if _read_status(values["status"]) == "left":
        issues.append(EmployeeBulkIssue(field="status", code="left"))
    issues.extend(
        EmployeeBulkIssue(field=field, code="too_long")
        for field, limit in _LIMITS
        if len(values[field]) > limit
    )
    # Saying where a text belongs explains its box better than "invalid" would, and
    # moving a unit out of the post box also answers "which unit?".
    explained = {issue.field for issue in misplaced}
    if any(issue.belongs == "duty_unit" and issue.move == "move" for issue in misplaced):
        explained.add("duty_unit")
    return misplaced + [issue for issue in issues if issue.field not in explained]


_NEW_NAME_NOTES: Final[
    tuple[
        tuple[str, Literal["new_department", "new_unit", "new_post", "new_position"]],
        ...,
    ]
] = (
    ("department", "new_department"),
    ("duty_unit", "new_unit"),
    ("duty_post", "new_post"),
    ("position", "new_position"),
)


def check(db: Session, rows: Sequence[EmployeeBulkRowWrite]) -> list[EmployeeBulkRow]:
    known = db.execute(
        select(
            Employee.id,
            Employee.name_ar,
            Employee.name_en,
            Employee.department,
            Employee.duty_unit,
            Employee.duty_post,
            Employee.position,
            Employee.position_ar,
            Employee.uae_id_no,
            Employee.passport_no,
        )
    ).all()
    people = {person.id.upper(): person for person in known}
    # A corrected number stays reserved for the person who once held it.
    former = {
        number.upper(): holder
        for number, holder in db.execute(
            select(EmployeeFormerId.former_id, EmployeeFormerId.employee_id)
        )
    }
    by_name: defaultdict[str, list[str]] = defaultdict(list)
    for person in known:
        for key in {_person_key(person.name_ar), _person_key(person.name_en)} - {""}:
            by_name[key].append(person.id)
    by_document: dict[str, str] = {}
    for person in known:
        for number in (_uae_id(person.uae_id_no or ""), _passport(person.passport_no or "")):
            if number:
                by_document.setdefault(number, person.id)
    places = {
        "department": _spellings(person.department for person in known),
        "duty_unit": _known_units(person.duty_unit for person in known),
        "duty_post": _spellings(person.duty_post for person in known),
    }
    names: _Known = places | {
        "position": {
            _name_key(title) for person in known for title in (person.position, person.position_ar)
        }
        - {""}
    }

    cleaned = [(row, _clean(row, names)) for row in rows]
    same_number: defaultdict[str, list[tuple[int, dict[str, str]]]] = defaultdict(list)
    for row, values in cleaned:
        same_number[values["id"]].append((row.row, values))
    checked: list[EmployeeBulkRow] = []
    for row, values in cleaned:
        for field, usual in places.items():
            values[field] = usual.get(_name_key(values[field]), values[field])
        number = values["id"]
        reserved = former.get(number) if number not in people else None
        owner = people.get((reserved or number).upper())
        same_person = _same_person(values, owner.name_ar, owner.name_en) if owner else None
        if owner and (reserved is None or same_person):
            state, issues = "exists", []
        else:
            misplaced = _misplaced(values, row.kept, names)
            repeated = _repeated(row.row, values, same_number[number]) if number else None
            issues = _issues(values, repeated, reserved, misplaced)
            state = "fix" if issues else "ready"
        notes: list[EmployeeBulkNote] = []
        if state == "exists":
            if same_person is False:  # a mistyped number, or a new person given a used one
                notes.append(EmployeeBulkNote(code="other_name"))
            elif same_person is None and (values["name_ar"] or values["name_en"]):
                notes.append(EmployeeBulkNote(code="names_not_compared"))
        else:
            moving = {issue.field for issue in issues if issue.code == "misplaced"}
            keys = {_person_key(values["name_ar"]), _person_key(values["name_en"])} - {""}
            same = [other for key in keys for other in by_name[key] if other != number]
            for key in keys if number else ():  # the next person in this list with the name
                by_name[key].append(number)
            holder = by_document.get(values["uae_id_no"]) or by_document.get(values["passport_no"])
            if holder:
                notes.append(EmployeeBulkNote(code="same_document", detail=holder))
            elif same:
                notes.append(EmployeeBulkNote(code="same_name", detail=min(same)))
            for document in (values["uae_id_no"], values["passport_no"]):
                if document and number:  # the next person in this list with it is noted too
                    by_document.setdefault(document, number)
            notes.extend(
                EmployeeBulkNote(code=code)
                for field, code in _NEW_NAME_NOTES
                if field not in moving
                and values[field]
                and _name_key(values[field]) not in names[field]
            )
            if (
                "nationality" not in moving
                and values["nationality"]
                and resolve_country(values["nationality"]) is None
            ):
                notes.append(EmployeeBulkNote(code="unknown_nationality"))
            if values["home_site"]:
                notes.append(EmployeeBulkNote(code="loaned_from", detail=values["home_site"]))
            if values["status"] and _read_status(values["status"]) is None:
                notes.append(EmployeeBulkNote(code="unknown_status", detail=values["status"]))
        checked.append(
            EmployeeBulkRow.model_validate(
                {
                    **values,
                    "row": row.row,
                    "kept": row.kept,
                    "state": state,
                    "issues": issues,
                    "notes": notes,
                }
            )
        )
    return checked


def read(db: Session, source: str | bytes) -> EmployeeBulkRead:
    units = _known_units(db.scalars(select(Employee.duty_unit).distinct()))

    def is_unit(text: str) -> bool:
        return _name_key(text) in units

    try:
        parsed: EmployeeList = (
            read_text(source, is_unit)
            if isinstance(source, str)
            else read_workbook(source, is_unit)
        )
    except EmployeeListError as exc:
        raise ValidationFailedError(exc.code, exc.message) from exc
    _day_first(values for _, values in parsed.rows)
    rows = [
        EmployeeBulkRowWrite.model_validate({**values, "row": row}) for row, values in parsed.rows
    ]
    return EmployeeBulkRead(
        rows=check(db, rows),
        headings_found=parsed.headings_found,
        unused_headings=parsed.unused_headings,
        sheet=parsed.sheet,
        other_sheets=list(parsed.other_sheets),
    )


def _date(text: str) -> date | None:
    return date.fromisoformat(text) if text else None


def _payload(row: EmployeeBulkRow) -> EmployeeCreate:
    arabic_title = has_arabic(row.position)
    loaned = row.site == LOANED
    implied = _implied_site(row.department, row.duty_unit, row.duty_post)
    return EmployeeCreate(
        id=row.id,
        name_en=row.name_en,
        name_ar=row.name_ar or None,
        status=EMPLOYEE_STATUS_LOANED if loaned else EMPLOYEE_STATUS_ACTIVE,
        # The site a loaned person would come back to; not shown while loaned.
        site=(row.home_site or implied) if loaned else row.site,
        department=row.department or None,
        duty_unit=row.duty_unit or None,
        duty_post=row.duty_post or None,
        position=None if arabic_title else row.position or None,
        position_ar=row.position or None if arabic_title else None,
        contact=row.contact or None,
        nationality=row.nationality or None,
        doj=_date(row.doj),
        uae_id_no=row.uae_id_no or None,
        uae_id_expiry=_date(row.uae_id_expiry),
        passport_no=row.passport_no or None,
        passport_expiry=_date(row.passport_expiry),
        dob=_date(row.dob),
    )


def add(
    db: Session, rows: Sequence[EmployeeBulkRowWrite], *, actor_user_id: int
) -> EmployeeBulkResult:
    """Add every row or none. People added meanwhile are skipped, never changed."""
    begin_immediate_if_idle(db)
    checked = check(db, rows)
    broken = [row.row for row in checked if row.state == "fix"]
    if broken:
        raise ValidationFailedError(
            "EMPLOYEE_LIST_NOT_READY", "Some employees still need fixing.", rows=broken
        )
    ready = [row for row in checked if row.state == "ready"]
    for row in ready:
        employee_service.add_employee(db, _payload(row), actor_user_id=actor_user_id)
    db.commit()
    return EmployeeBulkResult(
        added=[row.id for row in ready],
        skipped=[row for row in checked if row.state == "exists"],
    )
