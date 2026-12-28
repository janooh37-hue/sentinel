"""The BioTime register over a period: the day register's rows and verdicts, by company."""

from __future__ import annotations

from collections import Counter
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta
from functools import lru_cache
from typing import Any
from unicodedata import combining, normalize

from sqlalchemy.orm import Session

from app.core import clock
from app.core.attendance_register_xlsx import RegisterFilters, build_attendance_register_workbook
from app.core.attendance_verdict import RowState, is_attendance_unit, judge_register_row
from app.core.book_text import normalize_ar
from app.core.extraction.vehicle_licence import normalize_arabic_digits
from app.core.report_xlsx import WorkbookLanguage
from app.services.sheet_pdf_service import STATIC_DIR
from app.services.workforce_company_stats_service import (
    company_sort_key,
    period_end,
    period_payload,
)
from app.services.workforce_read_service import iter_attendance_register, punches_fresh_through
from app.services.workforce_scope_service import WorkforceScope

#: One printed register of this many rows is about 200 pages and 3 MB of HTML.
MAX_ROWS = 3000
#: The register reviews recent punches; longer reports belong to Company Stats.
MAX_DAYS = 31


@dataclass
class _Register:
    rows: list[tuple[dict[str, Any], RowState, int]] = field(default_factory=list)
    total: int = 0
    states: Counter[str] = field(default_factory=Counter)
    shifts: dict[str, dict[str, int]] = field(default_factory=dict)
    companies: set[str] = field(default_factory=set)


@lru_cache(maxsize=4096)
def _search_key(text: str) -> str:
    """Match everyday typing: no hamza, vowel marks or accents, and digits of either script."""
    plain = "".join(c for c in normalize("NFKD", text) if not combining(c))
    return normalize_arabic_digits(normalize_ar(plain)).casefold()


def _matches(row: dict[str, Any], needle: str) -> bool:
    fields = (row["name_en"], row["name_ar"], row["employee_id"], row["duty_post"])
    return any(needle in _search_key(value) for value in fields if value)


def _read(
    db: Session,
    scope: WorkforceScope,
    from_date: date,
    to_date: date,
    filters: RegisterFilters,
    case_ids: frozenset[int] | None,
    now: datetime,
) -> _Register:
    result = _Register()
    needle = _search_key(filters.search or "")
    for row, judgment in iter_attendance_register(
        db, scope=scope, from_date=from_date, to_date=to_date
    ):
        unit, shift = row["duty_unit"], row["shift_code"]
        if not is_attendance_unit(unit) or not is_attendance_unit(shift):
            continue
        company = unit.strip()
        result.companies.add(company)
        if filters.duty_unit and company != filters.duty_unit.strip():
            continue
        if needle and not _matches(row, needle):
            continue
        state, late = judge_register_row(judgment, now=now)
        # Shift counts show the cost of switching, so the current shift does not narrow them.
        counted = result.shifts.setdefault(shift, {"seen": 0, "due": 0})
        if state not in ("leave", "national_service"):
            counted["due"] += 1
            counted["seen"] += judgment.punch_count > 0 or state == "verified"
        if filters.shift_code and shift != filters.shift_code:
            continue
        result.total += 1
        result.states[state] += 1
        if filters.states and state not in filters.states:
            continue
        result.states["corrected"] += judgment.corrected
        if filters.corrected and not judgment.corrected:
            continue
        if case_ids is not None and row["case_id"] not in case_ids:
            continue
        result.rows.append((row, state, late))
    # The reader already runs in day and shift order; a stable sort keeps it.
    order = {name: rank for rank, name in enumerate(sorted(result.companies, key=company_sort_key))}
    result.rows.sort(key=lambda entry: order[entry[0]["duty_unit"].strip()])
    return result


def _last_day(from_date: date, to_date: date) -> date:
    """A period covers closed days. One day alone may be today's open register."""
    today = clock.organization_today()
    return today if from_date == to_date else today - timedelta(days=1)


def attendance_period(
    db: Session,
    *,
    scope: WorkforceScope,
    from_date: date,
    to_date: date,
    filters: RegisterFilters,
) -> dict[str, Any]:
    end, days = period_end(from_date, to_date, _last_day(from_date, to_date), MAX_DAYS)
    register = _read(db, scope, from_date, end, filters, None, clock.utcnow())
    limited = len(register.rows) > MAX_ROWS
    return {
        "period": period_payload(from_date, end, to_date, days),
        "items": [] if limited else [row for row, _, _ in register.rows],
        "limited": limited,
        "matched": len(register.rows),
        "people": len({row["employee_id"] for row, _, _ in register.rows}),
        "total": register.total,
        "counts": dict(register.states),
        "shifts": register.shifts,
        "companies": sorted(register.companies, key=company_sort_key),
        "punches_fresh_through": punches_fresh_through(db),
    }


def export_workbook(
    db: Session,
    *,
    scope: WorkforceScope,
    from_date: date,
    to_date: date,
    filters: RegisterFilters,
    case_ids: frozenset[int] | None,
    language: WorkbookLanguage,
) -> bytes:
    """Every matching row, without the page's limit."""
    end, _ = period_end(from_date, to_date, _last_day(from_date, to_date), MAX_DAYS)
    now = clock.utcnow()
    register = _read(db, scope, from_date, end, filters, case_ids, now)
    return build_attendance_register_workbook(
        register.rows,
        from_date=from_date,
        to_date=end,
        filters=filters,
        language=language,
        created_at=now,
        logo=STATIC_DIR / "brand" / "protect-logo.png",
    )
