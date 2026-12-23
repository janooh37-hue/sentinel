"""Check and add a list of employees.

The browser holds the list between steps; every step runs the same check, and
``add`` runs it again under the write lock, so a stale review cannot add a
number someone else has just used.
"""

from __future__ import annotations

import re
from collections import Counter, defaultdict
from collections.abc import Iterable, Sequence
from datetime import date, datetime
from typing import Final, Literal

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.errors import ValidationFailedError
from app.core.book_text import normalize_ar
from app.core.employee_list import (
    EmployeeList,
    EmployeeListError,
    has_arabic,
    has_latin,
    read_text,
    read_workbook,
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
# Day first, as dates are written here. A month-first date fails or is visible in review.
_DATE_FORMATS: Final = ("%Y-%m-%d", "%d-%m-%Y", "%d-%m-%y", "%d-%b-%Y", "%d-%b-%y", "%d-%B-%Y")


def _parse_date(text: str) -> date | None:
    compact = re.sub(r"[\s/.\-]+", "-", text.translate(_DIGITS).strip())
    for pattern in _DATE_FORMATS:
        try:
            parsed = datetime.strptime(compact, pattern).date()
        except ValueError:
            continue
        return parsed if 1950 <= parsed.year <= 2100 else None
    return None


def _name_key(name: str | None) -> str:
    return normalize_ar(name or "").casefold()


def _spellings(names: Iterable[str | None]) -> dict[str, str]:
    """The usual spelling of each place name, so a list does not add a second one."""
    usual: dict[str, str] = {}
    for name, _ in Counter((name or "").strip() for name in names).most_common():
        usual.setdefault(_name_key(name), name)
    usual.pop("", None)
    return usual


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
        "not",
        "non",
        "مستقيل",
        "استقال",
        "استقاله",
        "مفصول",
        "منقول",
        "نقل",
        "منتهي",
        "منتهيه",
        "انتهت",
        "انهاء",
        "غير",
    ]
)
_LOANED_WORDS: Final = frozenset(["loan", "loaned", "ملحق", "الملحق", "معار", "المعار"])
_ACTIVE_WORDS: Final = frozenset(["active", "working", "نشط", "راس"])  # "على رأس عمله"


def _read_status(text: str) -> Literal["left", "loaned", "active"] | None:
    """What a status cell means. Any sign of leaving wins: it must be looked at."""
    words = set(re.findall(r"\w+", _name_key(text)))
    if words & _LEFT_WORDS:
        return "left"
    if words & _LOANED_WORDS:
        return "loaned"
    return "active" if words & _ACTIVE_WORDS else None


def _implied_site(*places: str) -> EmployeeSite:
    return "al_wathba_1" if any(map(names_wathba_1, places)) else DEFAULT_SITE


def _place(values: dict[str, str]) -> None:
    """Settle the site: its own column, else whichever place cell says which one."""
    if values["site"]:
        loaned = LOANED if is_loaned(values["site"]) else None
        values["site"] = loaned or read_site(values["site"]) or values["site"]
        return
    places = ("department", "duty_unit", "duty_post")
    for field in places:
        # Lists often put only the site under "location" or "department".
        if site := read_site(values[field], named=field != "department"):
            values["site"], values[field] = site, ""
            return
    values["site"] = _implied_site(*(values[field] for field in places))


def _clean(row: EmployeeBulkRowWrite) -> dict[str, str]:
    values = {key: " ".join(text.split()) for key, text in row.model_dump(exclude={"row"}).items()}
    values["id"] = re.sub(r"[\s_-]+", "", values["id"].translate(_DIGITS)).upper()
    _place(values)
    status = _read_status(values["status"])
    if status == "loaned":
        values["site"] = LOANED
    if status in ("loaned", "active"):
        values["status"] = ""
    contact = values["contact"].translate(_DIGITS)
    # Excel drops the leading zero of a mobile number stored as a number.
    if re.fullmatch(r"5\d{8}", contact):
        contact = "0" + contact
    values["contact"] = contact
    if joined := _parse_date(values["doj"]):
        values["doj"] = joined.isoformat()
    if country := resolve_country(values["nationality"]):
        values["nationality"] = country.label_ar
    return values


def _issues(values: dict[str, str], first_row: int | None) -> list[EmployeeBulkIssue]:
    issues: list[EmployeeBulkIssue] = []
    if not values["id"]:
        issues.append(EmployeeBulkIssue(field="id", code="missing"))
    elif not is_employee_number(values["id"]):
        issues.append(EmployeeBulkIssue(field="id", code="invalid"))
    elif first_row is not None:
        issues.append(EmployeeBulkIssue(field="id", code="repeated", detail=str(first_row)))
    if not values["name_en"]:
        issues.append(EmployeeBulkIssue(field="name_en", code="missing"))
    elif has_arabic(values["name_en"]):
        issues.append(EmployeeBulkIssue(field="name_en", code="wrong_language"))
    if has_latin(values["name_ar"]):
        issues.append(EmployeeBulkIssue(field="name_ar", code="wrong_language"))
    if values["site"] not in (*EMPLOYEE_SITES, LOANED):
        issues.append(EmployeeBulkIssue(field="site", code="invalid"))
    if values["duty_post"] and not values["duty_unit"]:
        issues.append(EmployeeBulkIssue(field="duty_unit", code="missing"))
    if values["contact"] and normalize_phone(values["contact"]) is None:
        issues.append(EmployeeBulkIssue(field="contact", code="invalid"))
    if values["doj"] and _parse_date(values["doj"]) is None:
        issues.append(EmployeeBulkIssue(field="doj", code="invalid"))
    if _read_status(values["status"]) == "left":
        issues.append(EmployeeBulkIssue(field="status", code="left"))
    issues.extend(
        EmployeeBulkIssue(field=field, code="too_long")
        for field, limit in _LIMITS
        if len(values[field]) > limit
    )
    return issues


def check(db: Session, rows: Sequence[EmployeeBulkRowWrite]) -> list[EmployeeBulkRow]:
    known = db.execute(
        select(
            Employee.id,
            Employee.name_ar,
            Employee.name_en,
            Employee.department,
            Employee.duty_unit,
            Employee.duty_post,
        )
    ).all()
    # A corrected number stays reserved for the person who once held it.
    taken = {person.id.upper() for person in known}
    taken.update(number.upper() for number in db.scalars(select(EmployeeFormerId.former_id)))
    by_name: defaultdict[str, list[str]] = defaultdict(list)
    for person in known:
        for key in {_name_key(person.name_ar), _name_key(person.name_en)} - {""}:
            by_name[key].append(person.id)
    places = {
        "department": _spellings(person.department for person in known),
        # The six companies are known before anyone is in them.
        "duty_unit": _spellings([*(person.duty_unit for person in known), *DUTY_UNIT_TO_CREW]),
        "duty_post": _spellings(person.duty_post for person in known),
    }

    first_rows: dict[str, int] = {}
    checked: list[EmployeeBulkRow] = []
    for row in rows:
        values = _clean(row)
        for field, usual in places.items():
            values[field] = usual.get(_name_key(values[field]), values[field])
        number = values["id"]
        if number in taken:
            state, issues = "exists", []
        else:
            issues = _issues(values, first_rows.get(number) if number else None)
            first_rows.setdefault(number, row.row)
            state = "fix" if issues else "ready"
        notes: list[EmployeeBulkNote] = []
        if state != "exists":
            same = by_name.get(_name_key(values["name_ar"])) or by_name.get(
                _name_key(values["name_en"])
            )
            if same:
                notes.append(EmployeeBulkNote(code="same_name", detail=same[0]))
            if _name_key(values["department"]) not in {"", *places["department"]}:
                notes.append(EmployeeBulkNote(code="new_department"))
            if _name_key(values["duty_unit"]) not in {"", *places["duty_unit"]}:
                notes.append(EmployeeBulkNote(code="new_unit"))
            if values["nationality"] and resolve_country(values["nationality"]) is None:
                notes.append(EmployeeBulkNote(code="unknown_nationality"))
            if values["status"] and _read_status(values["status"]) is None:
                notes.append(EmployeeBulkNote(code="unknown_status", detail=values["status"]))
        checked.append(
            EmployeeBulkRow.model_validate(
                {
                    **values,
                    "row": row.row,
                    "state": state,
                    "issues": issues,
                    "notes": notes,
                }
            )
        )
    return checked


def read(db: Session, source: str | bytes) -> EmployeeBulkRead:
    try:
        parsed: EmployeeList = (
            read_text(source) if isinstance(source, str) else read_workbook(source)
        )
    except EmployeeListError as exc:
        raise ValidationFailedError(exc.code, exc.message) from exc
    rows = [
        EmployeeBulkRowWrite.model_validate({**values, "row": row}) for row, values in parsed.rows
    ]
    return EmployeeBulkRead(
        rows=check(db, rows),
        headings_found=parsed.headings_found,
        unused_headings=parsed.unused_headings,
    )


def _payload(row: EmployeeBulkRow) -> EmployeeCreate:
    arabic_title = has_arabic(row.position)
    loaned = row.site == LOANED
    return EmployeeCreate(
        id=row.id,
        name_en=row.name_en,
        name_ar=row.name_ar or None,
        status=EMPLOYEE_STATUS_LOANED if loaned else EMPLOYEE_STATUS_ACTIVE,
        # The site a loaned person would come back to; not shown while loaned.
        site=_implied_site(row.department, row.duty_unit, row.duty_post) if loaned else row.site,
        department=row.department or None,
        duty_unit=row.duty_unit or None,
        duty_post=row.duty_post or None,
        position=None if arabic_title else row.position or None,
        position_ar=row.position or None if arabic_title else None,
        contact=row.contact or None,
        nationality=row.nationality or None,
        doj=date.fromisoformat(row.doj) if row.doj else None,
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
        skipped=[row.id for row in checked if row.state == "exists"],
    )
