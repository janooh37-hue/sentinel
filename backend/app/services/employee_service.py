"""Employee read/write helpers used by the routes.

Keeps two responsibilities in one place because they're inseparable:

1. Translating between SQLAlchemy rows and Pydantic schemas.
2. Re-running the ``status``/``end_date`` invariant on PATCH after merging
   the partial payload against the current row — the schema can't do this
   because it doesn't see the existing values.

Pagination uses ``limit``/``offset`` (not cursors) because the working set
is small (272 employees in live data) and the React side already wants a
``total`` count for the list header.
"""

from __future__ import annotations

from collections.abc import Callable, Collection, Iterator
from dataclasses import dataclass
from datetime import UTC, date, datetime
from typing import Any, Final, Literal, cast
from unicodedata import category
from unicodedata import name as unicode_name
from unicodedata import normalize as unicode_normalize

from sqlalchemy import ColumnElement, and_, func, literal, or_, select
from sqlalchemy.orm import Session

from app.api.errors import ConflictError, NotFoundError, ValidationFailedError
from app.core.book_text import normalize_ar
from app.core.clock import organization_today, utcnow
from app.core.duty import FEMALE_STAFF_UNIT, schedule_unit, works_with_after
from app.core.employee_number import EMPLOYEE_LETTERS
from app.core.employee_site import EmployeeSite
from app.db.models import Employee, EmployeeFormerId, Leave, Violation
from app.db.repos._locking import begin_immediate_if_idle
from app.schemas.employee import (
    EMPLOYEE_STATUS_ACTIVE,
    EMPLOYEE_STATUS_LOANED,
    EMPLOYEE_STATUS_RESIGNED,
    EMPLOYEE_STATUS_TERMINATED,
    EMPLOYEE_STATUS_TRANSFERRED,
    WORKING_STATUSES,
    EmployeeCreate,
    EmployeeSearchMatch,
    EmployeeSuggestion,
    EmployeeUpdate,
    validate_status_end_date,
    validate_transfer_fields,
)
from app.services import duty_service, workforce_schedule_service
from app.services import employee_status_history as history
from app.services.extraction_service import _MATCH_THRESHOLD, _name_scores

LIST_MAX_LIMIT = 500
LIST_DEFAULT_LIMIT = 100
_NAME_FIELDS: Final[tuple[Literal["name_en", "name_ar"], ...]] = ("name_en", "name_ar")
_DOCUMENT_FIELDS: Final[tuple[Literal["passport", "uae_id"], ...]] = ("passport", "uae_id")

# Search-only equivalences, never changes to the stored/displayed name. Compound
# pairs must be adjacent whitespace-separated words, not arbitrary token joins.
_ABD_SUFFIXES = frozenset({"الله", "الرحمن", "العزيز", "الرحيم", "المجيد"})
_ABD_COMPOUNDS = frozenset("عبد" + suffix for suffix in _ABD_SUFFIXES)
_ARABIC_NAME_FOLDS = str.maketrans(
    {"أ": "ا", "إ": "ا", "آ": "ا", "ٱ": "ا", "ى": "ي", "ة": "\u0647"}
)
# Explicitly supported bidi controls, joiners and BOM. Zero-width space is a
# separator; punctuation is never silently removed to join a name.
_NAME_FORMATTING = str.maketrans(
    "",
    "",
    "\u061c\u200c\u200d\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069\ufeff",
)


@dataclass(frozen=True)
class _ArabicName:
    words: tuple[str, ...]
    surface: tuple[str, ...]
    surface_ends: tuple[int, ...]
    aliases: frozenset[int]


def _name_surface(text: str) -> str:
    # Compose decomposed hamza before removing vowel marks: ؤ/ئ/ء remain
    # meaningful. NFKC also makes Arabic presentation forms searchable.
    return unicode_normalize(
        "NFKC", text.translate(_NAME_FORMATTING).replace("\u200b", " ").replace("ـ", "")
    )


def arabic_fold(text: str) -> str:
    """Search key: alef, hamza, ta marbuta and vowel-mark spellings count as one."""
    return _fold_arabic_surface(_name_surface(text))


def _fold_arabic_surface(surface: str) -> str:
    return "".join(
        char
        for char in surface.translate(_ARABIC_NAME_FOLDS)
        if not "\u064b" <= char <= "\u0652" and char != "\u0670"
    ).casefold()


def _arabic_components(
    folded: str, *, final_prefix: bool = False
) -> tuple[list[tuple[str, int, int]], tuple[int, ...], frozenset[int]]:
    """Group folded tokens and retain the exclusive surface token end of each group."""
    tokens = _name_word_spans(folded)
    components: list[tuple[str, int, int]] = []
    surface_ends: list[int] = []
    aliases: set[int] = set()
    index = 0
    while index < len(tokens):
        word, start, end = tokens[index]
        if word == "عبد" and index + 1 < len(tokens):
            following, next_start, next_end = tokens[index + 1]
            whitespace = folded[end:next_start].isspace()
            complete = following in _ABD_SUFFIXES or following == "لله"
            partial = (
                final_prefix
                and bool(components)
                and index + 2 == len(tokens)
                and any(suffix.startswith(following) for suffix in _ABD_SUFFIXES)
            )
            if whitespace and (complete or partial):
                word += following
                end = next_end
                index += 1
        if word == "عبدلله":
            aliases.add(len(components))
            word = "عبدالله"
        components.append((word, start, end))
        index += 1
        surface_ends.append(index)
    return components, tuple(surface_ends), frozenset(aliases)


def _arabic_name_key(text: str, *, final_prefix: bool = False) -> _ArabicName:
    surface = _name_surface(text)
    components, surface_ends, aliases = _arabic_components(
        _fold_arabic_surface(surface), final_prefix=final_prefix
    )
    # Folding preserves surface token order: removed marks don't count as words
    # on their own, and all letter folds stay within a word.
    return _ArabicName(
        tuple(word for word, _, _ in components), _name_words(surface), surface_ends, aliases
    )


def _is_arabic_name_query(surface: str) -> bool:
    # Numeric/G/document searches retain their existing SQL and OCR paths,
    # including Arabic digits. Arabic punctuation-shaped input stays on the
    # strict path too, so it cannot fall through to wildcard or fuzzy rescue.
    return not any(category(char)[0] == "N" for char in surface) and any(
        category(char)[0] == "L" and unicode_name(char, "").startswith("ARABIC ")
        for char in surface
    )


def _arabic_final_prefix(token: str, word: str) -> bool:
    return (
        token != "عبد"
        and token not in _ABD_COMPOUNDS
        and sum(category(char)[0] == "L" for char in token) >= 3
        and word.startswith(token)
        and (
            not any(compound.startswith(token) for compound in _ABD_COMPOUNDS)
            or word in _ABD_COMPOUNDS
        )
        and not word.startswith("ء", len(token))
    )


def _ordered_name_spans(
    query: tuple[str, ...],
    words: tuple[str, ...],
    *,
    prefix: Callable[[str, str], bool] | None = None,
) -> Iterator[tuple[int, tuple[int, ...]]]:
    """Consume distinct increasing positions, anchored on each first match."""
    for start in range(len(words)):
        position = start
        consumed: list[int] = []
        for index, token in enumerate(query):
            match = False
            while position < len(words):
                match = words[position] == token or (
                    prefix is not None
                    and index == len(query) - 1
                    and prefix(token, words[position])
                )
                if match or index == 0:
                    break
                position += 1
            if position == len(words) or not match:
                break
            consumed.append(position)
            position += 1
        else:
            yield start, tuple(consumed)


def _arabic_name_alignment(
    query: _ArabicName, stored: _ArabicName
) -> tuple[tuple[int, int, int], tuple[int, ...]] | None:
    """Return the winning rank and its exact consumed positions together."""
    if not query.words:
        return None
    best: tuple[tuple[int, int, int], tuple[int, ...]] | None = None
    for allow_prefix in (False, True):
        if allow_prefix and best is not None and best[0][0] < 5:
            break
        for start, consumed in _ordered_name_spans(
            query.words, stored.words, prefix=_arabic_final_prefix if allow_prefix else None
        ):
            skipped = consumed[-1] - start + 1 - len(query.words)
            if allow_prefix:
                tier = 5 if start == 0 else 6
            elif query.words == stored.words:
                tier = 0
            elif start == 0:
                tier = 1 if skipped == 0 else 2
            else:
                tier = 3 if skipped == 0 else 4
            penalty = 0
            if tier in {0, 1, 3}:
                # Each contiguous candidate owns its literal spelling evidence,
                # including both surface tokens of a spaced compound.
                surface_start = stored.surface_ends[start - 1] if start else 0
                surface_end = stored.surface_ends[consumed[-1]]
                if stored.surface[surface_start:surface_end] != query.surface:
                    uses_alias = bool(query.aliases) or any(
                        index in stored.aliases for index in consumed
                    )
                    penalty = 2 if uses_alias else 1
            rank = (tier, skipped, penalty)
            if best is None or rank < best[0]:
                best = (rank, consumed)
    return best


def _arabic_name_rank(
    query: _ArabicName, name_en: str, name_ar: str | None
) -> tuple[int, int, int] | None:
    ranks = [
        alignment[0]
        for name in (name_en, name_ar)
        if name
        if (alignment := _arabic_name_alignment(query, _arabic_name_key(name))) is not None
    ]
    return min(ranks) if ranks else None


@dataclass(slots=True)
class _SearchName:
    """Thin OCR scoring candidate; document identifiers are not name inputs."""

    id: str
    name_en: str
    name_ar: str | None
    end_date: date | None
    uae_id_no: str | None = None
    passport_no: str | None = None


def _name_word_spans(text: str) -> list[tuple[str, int, int]]:
    """Alphanumeric/mark runs keep digit-adjacent letters inside their word."""
    words: list[tuple[str, int, int]] = []
    word = ""
    text = text.casefold()
    start = 0
    for position, char in enumerate(text):
        if category(char)[0] in {"L", "M", "N"}:
            if not word:
                start = position
            word += char
        elif word:
            if any(letter.isalnum() for letter in word):
                words.append((word, start, position))
            word = ""
    if word and any(letter.isalnum() for letter in word):
        words.append((word, start, len(text)))
    return words


def _name_words(text: str) -> tuple[str, ...]:
    return tuple(word for word, _, _ in _name_word_spans(text))


def _is_name_query(text: str, normalized_words: tuple[str, ...]) -> bool:
    # Digits (including Arabic digits) and ID punctuation stay on the SQL path.
    # A bare G or T is the employee-number prefix, not an English name.
    return (
        bool(normalized_words)
        and text.upper() not in EMPLOYEE_LETTERS
        and all(
            category(char)[0] in {"L", "M"} or char.isspace() or char in "'\u2019-.،,"
            for char in text
        )
    )


def _arabic_search_query(query: str) -> _ArabicName | None:
    surface = _name_surface(query)
    if not _is_arabic_name_query(surface):
        return None
    key = _arabic_name_key(query, final_prefix=True)
    # Presentation brackets/quotes are harmless boundaries; other unsupported
    # punctuation must not turn strict Arabic input into SQL or OCR rescue.
    shape = "".join(" " if char in '()[]{}«»“”"' else char for char in surface)
    return key if _is_name_query(shape, key.words) else _ArabicName((), (), (), frozenset())


def _word_match(query: tuple[str, ...], words: tuple[str, ...]) -> tuple[int, int] | None:
    """Tier and skipped words in the shortest ordered span; consume repeats."""
    if not query or not words:
        return None
    if query == words:
        return (0, 0)
    for start in range(len(words) - len(query) + 1):
        if words[start : start + len(query)] == query:
            return (1 if start == 0 else 2, 0)

    for allow_prefix in (False, True):
        best_span = min(
            (
                consumed[-1] - start + 1 - len(query)
                for start, consumed in _ordered_name_spans(
                    query,
                    words,
                    prefix=(lambda token, word: word.startswith(token)) if allow_prefix else None,
                )
            ),
            default=None,
        )
        if best_span is not None:
            return (4 if allow_prefix else 3, best_span)
    return None


def _name_rank(
    normalized_query: tuple[str, ...], raw_query: tuple[str, ...], name_en: str, name_ar: str | None
) -> tuple[int, int, int] | None:
    ranks = []
    for name in (name_en, name_ar):
        if not name:
            continue
        score = _word_match(normalized_query, _name_words(normalize_ar(name)))
        if score is not None:
            # Raw spelling only breaks ties for exact or contiguous complete
            # phrases. Separated/prefix hits retain span and legacy name order.
            raw_penalty = 0
            if score[0] <= 2:
                raw_score = _word_match(raw_query, _name_words(name))
                raw_penalty = 0 if raw_score == score else 1
            ranks.append((*score, raw_penalty))
    return min(ranks) if ranks else None


@dataclass(slots=True)
class EmployeeSearchContext:
    fuzzy: bool = False


def _fuzzy_name_page(
    query: str,
    candidates: list[_SearchName],
    *,
    pending: bool,
    id_ties: bool,
    limit: int,
    offset: int,
) -> tuple[list[str], int]:
    """Page IDs and total of the OCR/typo rescue over thin projected names.

    Best score, then English name, first (soonest departure when pending).
    ``id_ties`` breaks the remaining ties by ID; otherwise they keep score
    order, then candidate order.
    """
    by_candidate_id = {candidate.id: candidate for candidate in candidates}
    matches = [
        (by_candidate_id[candidate.id], score)
        for candidate, score in _name_scores(query, candidates)
        if score >= _MATCH_THRESHOLD
    ]
    if pending:
        matches.sort(
            key=lambda item: (item[0].end_date, item[0].name_en, item[0].id if id_ties else "")
        )
    else:
        matches.sort(key=lambda item: (-item[1], item[0].name_en, item[0].id if id_ties else ""))
    return [candidate.id for candidate, _ in matches[offset : offset + limit]], len(matches)


def _hydrate_page(db: Session, page_ids: list[str], filters: list[Any]) -> list[Employee]:
    if not page_ids:
        return []
    by_id = {
        employee.id: employee
        for employee in db.scalars(select(Employee).where(Employee.id.in_(page_ids), *filters))
    }
    # SQLite SELECTs may see different snapshots. Callers keep projection-time
    # total; the page keeps surviving order if a row disappears or becomes ineligible.
    return [by_id[employee_id] for employee_id in page_ids if employee_id in by_id]


def _ranked_name_page(
    db: Session,
    query: str,
    normalized_query: tuple[str, ...],
    raw_query: tuple[str, ...],
    raw_clause: ColumnElement[bool],
    filters: list[Any],
    *,
    arabic_query: _ArabicName | None = None,
    search_context: EmployeeSearchContext | None = None,
    pending: bool,
    limit: int,
    offset: int,
) -> tuple[list[Employee], int]:
    # Evaluate the unchanged raw predicate alongside a thin filtered projection.
    # Arabic name queries admit only component matches, never raw substrings.
    # Count/slice IDs before hydrating: large employee records stay off the scan.
    projection_clause = literal(False) if arabic_query is not None else raw_clause
    projection = db.execute(
        select(
            Employee.id, Employee.name_en, Employee.name_ar, Employee.end_date, projection_clause
        ).where(*filters)
    ).tuples()
    candidates = []
    ranked = []
    for employee_id, name_en, name_ar, end_date, raw_match in projection:
        if arabic_query is not None:
            rank = _arabic_name_rank(arabic_query, name_en, name_ar)
        else:
            candidates.append(_SearchName(employee_id, name_en, name_ar, end_date))
            rank = _name_rank(normalized_query, raw_query, name_en, name_ar)
        if rank is None and (arabic_query is not None or not raw_match):
            continue
        key = (rank or (5, 0, 0), name_en, employee_id)
        ranked.append(((end_date, key) if pending else (None, key), employee_id))
    ranked.sort(key=lambda item: item[0])
    page_ids = [employee_id for _, employee_id in ranked[offset : offset + limit]]
    total = len(ranked)
    if total == 0 and arabic_query is None:
        if search_context is not None:
            search_context.fuzzy = True
        # Preserve the existing OCR/typo fallback, but score projected names
        # rather than loading every Employee when the union has no matches.
        page_ids, total = _fuzzy_name_page(
            query, candidates, pending=pending, id_ties=True, limit=limit, offset=offset
        )
    return _hydrate_page(db, page_ids, filters), total


def former_ids_by_employee(db: Session, employee_ids: Collection[str]) -> dict[str, list[str]]:
    """Fetch earlier numbers in one query, oldest first, excluding current IDs."""
    result: dict[str, list[str]] = {employee_id: [] for employee_id in employee_ids}
    if not result:
        return result

    rows = db.execute(
        select(EmployeeFormerId.employee_id, EmployeeFormerId.former_id)
        .where(EmployeeFormerId.employee_id.in_(result))
        .order_by(EmployeeFormerId.changed_at, EmployeeFormerId.id)
    )
    seen: dict[str, set[str]] = {employee_id: {employee_id} for employee_id in result}
    for employee_id, former_id in rows:
        if former_id not in seen[employee_id]:
            seen[employee_id].add(former_id)
            result[employee_id].append(former_id)
    return result


def former_number_owner(
    db: Session, number: str, *, excluding: str | None = None
) -> Employee | None:
    """The employee who once held ``number``: a corrected number stays reserved."""
    query = (
        select(Employee)
        .join(EmployeeFormerId, EmployeeFormerId.employee_id == Employee.id)
        .where(func.upper(EmployeeFormerId.former_id) == number.strip().upper())
    )
    if excluding is not None:
        query = query.where(EmployeeFormerId.employee_id != excluding)
    return db.scalar(query.limit(1))


def list_employees(
    db: Session,
    *,
    q: str | None = None,
    status: str | None = None,
    department: str | None = None,
    site: EmployeeSite | None = None,
    duty_unit: str | None = None,
    pending: bool = False,
    open_violations: bool = False,
    present: bool = False,
    working: bool = False,
    on_leave: bool = False,
    identity_only: bool = False,
    eligible: ColumnElement[bool] | None = None,
    search_context: EmployeeSearchContext | None = None,
    limit: int = LIST_DEFAULT_LIMIT,
    offset: int = 0,
) -> tuple[list[Employee], int]:
    """Filtered + paginated list. Returns ``(rows, total_count)``.

    Arabic name queries require ordered normalized components in one stored
    language, with a constrained final-component autocomplete prefix. Other
    name queries union normalized whole-word ranks with all raw SQL hits;
    pending departures keep date as the primary order. ID-like queries retain
    the legacy SQL path. ``q`` also matches former IDs and document IDs;
    ``identity_only`` keeps it to the G number, former IDs and names. For
    non-Arabic-name queries, when the union (or legacy ILIKE pass) has zero
    matches and ``q`` isn't pure digits, falls back to the existing rapidfuzz
    name matching (``token_sort_ratio`` >= ``extraction_service._MATCH_THRESHOLD``),
    ordered by score then name (or by ``end_date`` when ``pending=True``, to
    match the exact-match ordering below).

    ``pending=True`` narrows to scheduled departures — working (Active/Loaned) employees with a
    ``pending_status`` and an ``end_date`` — ordered soonest-first, which is what
    the dashboard's Pending Departures widget reads.

    ``working=True`` includes Active/Loaned; ``present=True`` is Active staff
    without an Approved, nondeleted leave overlapping today in the organization timezone.
    ``on_leave=True`` is its inverse among Active staff; both together match nobody.
    """
    if search_context is not None:
        search_context.fuzzy = False
    limit = max(1, min(limit, LIST_MAX_LIMIT))
    offset = max(0, offset)
    stripped = q.strip() if q else ""
    if stripped and all(char in "%_" or char.isspace() for char in stripped):
        # A wildcard-only input is not a name or an identifier. Do not let it
        # enumerate the roster; substantive identifier queries are unchanged.
        return [], 0
    stmt = select(Employee)
    count_stmt = select(func.count()).select_from(Employee)

    # Apply the caller's eligibility boundary to SQL, name-ranking and fuzzy
    # candidates alike, before pagination; never filter a global result page.
    non_q_clauses: list[Any] = []
    raw_clause: ColumnElement[bool] | None = None
    if eligible is not None:
        stmt = stmt.where(eligible)
        count_stmt = count_stmt.where(eligible)
        non_q_clauses.append(eligible)

    if q:
        needle = f"%{stripped}%"
        identity_clauses = [
            Employee.id.ilike(needle),
            Employee.name_en.ilike(needle),
            Employee.name_ar.ilike(needle),
        ]
        if not identity_only:
            identity_clauses += [
                Employee.uae_id_no.ilike(needle),
                Employee.passport_no.ilike(needle),
            ]
        clause = or_(
            *identity_clauses,
            select(EmployeeFormerId.id)
            .where(
                EmployeeFormerId.employee_id == Employee.id,
                EmployeeFormerId.former_id.ilike(needle),
            )
            .exists(),
        )
        raw_clause = clause
        stmt = stmt.where(clause)
        count_stmt = count_stmt.where(clause)
    if status:
        clause = Employee.status == status
        stmt = stmt.where(clause)
        count_stmt = count_stmt.where(clause)
        non_q_clauses.append(clause)
    if department:
        clause = Employee.department == department
        stmt = stmt.where(clause)
        count_stmt = count_stmt.where(clause)
        non_q_clauses.append(clause)
    if site:
        # Loaned staff work outside both sites, whatever site they came from.
        clause = and_(Employee.site == site, Employee.status != EMPLOYEE_STATUS_LOANED)
        stmt = stmt.where(clause)
        count_stmt = count_stmt.where(clause)
        non_q_clauses.append(clause)
    if duty_unit:
        clause = Employee.duty_unit == duty_unit
        stmt = stmt.where(clause)
        count_stmt = count_stmt.where(clause)
        non_q_clauses.append(clause)
    if pending:
        # Scheduled departure: still working, but headed somewhere on end_date.
        clause = and_(
            Employee.status.in_(WORKING_STATUSES),
            Employee.pending_status.is_not(None),
            Employee.end_date.is_not(None),
        )
        stmt = stmt.where(clause)
        count_stmt = count_stmt.where(clause)
        non_q_clauses.append(clause)
    if open_violations:
        clause = Employee.violations.any(Violation.status == "Open")
        stmt = stmt.where(clause)
        count_stmt = count_stmt.where(clause)
        non_q_clauses.append(clause)
    if working:
        clause = Employee.status.in_(WORKING_STATUSES)
        stmt = stmt.where(clause)
        count_stmt = count_stmt.where(clause)
        non_q_clauses.append(clause)
    if present or on_leave:
        today = organization_today()
        absence = Employee.leaves.any(
            and_(
                Leave.deleted_at.is_(None),
                Leave.status == "Approved",
                Leave.start_date <= today,
                Leave.end_date >= today,
            )
        )
        clause = Employee.status == EMPLOYEE_STATUS_ACTIVE
        if present:
            clause = and_(clause, ~absence)
        if on_leave:
            clause = and_(clause, absence)
        stmt = stmt.where(clause)
        count_stmt = count_stmt.where(clause)
        non_q_clauses.append(clause)

    # Soonest departure first when listing pending; otherwise by name.
    order = Employee.end_date if pending else Employee.name_en
    stmt = stmt.order_by(order).limit(limit).offset(offset)

    normalized_query = _name_words(normalize_ar(stripped))
    arabic_query = _arabic_search_query(stripped)
    name_query = arabic_query is not None or _is_name_query(stripped, normalized_query)
    if name_query:
        assert raw_clause is not None
        rows, total = _ranked_name_page(
            db,
            stripped,
            normalized_query,
            _name_words(stripped),
            raw_clause,
            non_q_clauses,
            arabic_query=arabic_query,
            search_context=search_context,
            pending=pending,
            limit=limit,
            offset=offset,
        )
    else:
        rows = list(db.execute(stmt).scalars().all())
        total = int(db.execute(count_stmt).scalar_one())

    if stripped and not name_query and total == 0 and not stripped.isdigit():
        if search_context is not None:
            search_context.fuzzy = True
        # ponytail: full-table scan below — fine at current employee-table size
        # (hundreds); add an indexed/trigram search if the roster grows into
        # the thousands. It projects names only and hydrates just the page.
        names = select(Employee.id, Employee.name_en, Employee.name_ar, Employee.end_date)
        candidates = [_SearchName(*row) for row in db.execute(names.where(*non_q_clauses)).tuples()]
        # Legacy ties keep score, then scan order (no ID tiebreak).
        page_ids, total = _fuzzy_name_page(
            stripped, candidates, pending=pending, id_ties=False, limit=limit, offset=offset
        )
        rows = _hydrate_page(db, page_ids, non_q_clauses)

    return rows, total


def _source_words(
    text: str, transform: Callable[[str], str], *, arabic: bool
) -> tuple[tuple[str, ...], list[tuple[int, int]], list[tuple[int, int]]]:
    """Normalize units after removing formatting, retaining original boundaries.

    A joiner between waw and combining hamza must be removed before composing
    that unit. A presentation ligature may map several words to one source unit.
    """
    units: list[tuple[str, int, int]] = []
    for index, char in enumerate(text):
        if arabic:
            char = char.translate(_NAME_FORMATTING).replace("ـ", "").replace("\u200b", " ")
        if char:
            units.append((char, index, index + 1))
    normalized = ""
    origins: list[tuple[int, int]] = []
    index = 0
    while index < len(units):
        end = index + 1
        while end < len(units) and category(units[end][0]).startswith("M"):
            end += 1
        value = "".join(char for char, _, _ in units[index:end])
        # normalize_ar strips its input; preserve separators when mapping units.
        part = " " if value.isspace() else transform(value).casefold()
        normalized += part
        origins.extend([(units[index][1], units[end - 1][2])] * len(part))
        index = end
    tokens = _arabic_components(normalized)[0] if arabic else _name_word_spans(normalized)
    return (
        tuple(word for word, _, _ in tokens),
        [(origins[start][0], origins[end - 1][1]) for _, start, end in tokens],
        origins,
    )


def _utf16_span(text: str, start: int, end: int) -> tuple[int, int]:
    return (len(text[:start].encode("utf-16-le")) // 2, len(text[:end].encode("utf-16-le")) // 2)


def _coalesced_spans(text: str, ranges: list[tuple[int, int]]) -> list[tuple[int, int]]:
    merged: list[tuple[int, int]] = []
    for start, end in sorted(ranges):
        if merged and start < merged[-1][1]:
            merged[-1] = (merged[-1][0], max(merged[-1][1], end))
        else:
            merged.append((start, end))
    return [_utf16_span(text, start, end) for start, end in merged]


def _name_evidence(query: str, name: str) -> list[tuple[int, int]] | None:
    key = _arabic_search_query(query)
    if key is not None:
        stored = _arabic_name_key(name)
        alignment = _arabic_name_alignment(key, stored)
        words, ranges, _ = _source_words(name, arabic_fold, arabic=True)
        if alignment is None or words != stored.words:
            return None
        return _coalesced_spans(name, [ranges[index] for index in alignment[1]])

    query_words = _name_words(normalize_ar(query))
    # Identifier-shaped queries stay raw-only, even if their components happen
    # to occur in a name; admission used SQL, not ordered word matching.
    if not _is_name_query(query, query_words):
        return None
    rank = _name_rank(query_words, _name_words(query), name, None)
    if rank is None:
        return None
    words, ranges, _ = _source_words(name, normalize_ar, arabic=False)
    if words != _name_words(normalize_ar(name)):
        return None
    prefix = (lambda token, word: word.startswith(token)) if rank[0] == 4 else None
    for start, consumed in _ordered_name_spans(query_words, words, prefix=prefix):
        skipped = consumed[-1] - start + 1 - len(query_words)
        if prefix:
            tier = 4
        elif query_words == words:
            tier = 0
        elif skipped == 0:
            tier = 1 if start == 0 else 2
        else:
            tier = 3
        if (tier, skipped) != rank[:2]:
            continue
        selected = [ranges[index] for index in consumed]
        if prefix:
            begin, end = selected[-1]
            _, _, origins = _source_words(name[begin:end], normalize_ar, arabic=False)
            selected[-1] = (begin, begin + origins[len(query_words[-1]) - 1][1])
        return _coalesced_spans(name, selected)
    return None


def _raw_text_evidence(
    field: Literal["name_en", "name_ar", "id", "former_id"], value: str, query: str
) -> EmployeeSearchMatch:
    wildcard = any(char in query for char in "%_")
    match: EmployeeSearchMatch = {"field": field, "kind": "wildcard" if wildcard else "text"}
    # SQLite folds ASCII only; do not invent Unicode casefold hits.
    at = _ascii_lower(value).find(_ascii_lower(query))
    if not wildcard and at >= 0:
        end = at + len(query)
        # Keep accents, variation selectors and enclosing marks with their
        # base even when the SQL match covers just part of the displayed glyph.
        while at > 0 and category(value[at])[0] == "M":
            at -= 1
        while end < len(value) and category(value[end])[0] == "M":
            end += 1
        match["spans"] = [_utf16_span(value, at, end)]
    if field == "former_id":
        match["former_id"] = value
    return match


def search_matches(
    db: Session,
    rows: list[Employee],
    query: str | None,
    former_ids: dict[str, list[str]],
    *,
    search_context: EmployeeSearchContext,
) -> dict[str, list[EmployeeSearchMatch]]:
    """Explain only this eligible page; SQL booleans preserve SQLite LIKE semantics.

    Hidden documents never leave SQL: evidence contains only their source enum.
    This function cannot admit or order employees and never scans another roster.
    """
    stripped = query.strip() if query else ""
    if not stripped or not rows:
        return {}
    result: dict[str, list[EmployeeSearchMatch]] = {row.id: [] for row in rows}
    if search_context.fuzzy:
        for row in rows:
            scores: list[tuple[Literal["name_en", "name_ar"], float]] = []
            for field in _NAME_FIELDS:
                name = getattr(row, field)
                if name:
                    candidate = _SearchName(row.id, name, None, row.end_date)
                    scores.append((field, _name_scores(stripped, [candidate])[0][1]))
            best = max((score for _, score in scores), default=0)
            result[row.id] = [
                {"field": field, "kind": "similar"}
                for field, score in scores
                if score == best and score >= _MATCH_THRESHOLD
            ]
        return result

    if _arabic_search_query(stripped) is not None:
        # Strict Arabic admission uses only ordered name components. Raw ID and
        # document fields cannot explain it, even if their SQL predicates match.
        for row in rows:
            for field in _NAME_FIELDS:
                name = getattr(row, field)
                spans = _name_evidence(stripped, name) if name else None
                if spans:
                    result[row.id].append({"field": field, "kind": "text", "spans": spans})
        return result

    needle = f"%{stripped}%"
    fields = ("id", "name_en", "name_ar", "passport", "uae_id")
    columns = (
        Employee.id,
        Employee.name_en,
        Employee.name_ar,
        Employee.passport_no,
        Employee.uae_id_no,
    )
    raw = {
        row[0]: dict(zip(fields, row[1:], strict=True))
        for row in db.execute(
            select(Employee.id, *(column.ilike(needle) for column in columns)).where(
                Employee.id.in_(result)
            )
        )
    }
    former_hits = set(
        db.execute(
            select(EmployeeFormerId.employee_id, EmployeeFormerId.former_id).where(
                EmployeeFormerId.employee_id.in_(raw), EmployeeFormerId.former_id.ilike(needle)
            )
        ).tuples()
    )
    wildcard = any(char in stripped for char in "%_")
    for row in rows:
        # A row may disappear between hydration and this query. Missing SQL
        # evidence is neither a match nor proof of an OCR fallback.
        raw_fields = raw.get(row.id)
        if raw_fields is None:
            continue
        evidence = result[row.id]
        for field in _NAME_FIELDS:
            name = getattr(row, field)
            if not name:
                continue
            spans = _name_evidence(stripped, name) if not wildcard else None
            if spans:
                evidence.append({"field": field, "kind": "text", "spans": spans})
            elif raw_fields[field]:
                evidence.append(_raw_text_evidence(field, name, stripped))
        if raw_fields["id"]:
            evidence.append(_raw_text_evidence("id", row.id, stripped))
        for value in former_ids.get(row.id, []):
            if (row.id, value) in former_hits:
                evidence.append(_raw_text_evidence("former_id", value, stripped))
        for document_field in _DOCUMENT_FIELDS:
            if raw_fields[document_field]:
                evidence.append(
                    {"field": document_field, "kind": "wildcard" if wildcard else "document"}
                )
    return result


def _ascii_lower(value: str) -> str:
    return value.translate(
        str.maketrans("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz")
    )


def list_suggestions(db: Session) -> list[EmployeeSuggestion]:
    """Each combination of place and position in use, once."""
    columns = (
        Employee.department,
        Employee.duty_unit,
        Employee.duty_post,
        Employee.position,
        Employee.position_ar,
    )
    rows = db.execute(select(*columns).distinct().order_by(*columns))
    return [EmployeeSuggestion.model_validate(row) for row in rows]


def get_employee(db: Session, employee_id: str) -> Employee:
    row = db.get(Employee, employee_id)
    if row is None:
        raise NotFoundError(
            "EMPLOYEE_NOT_FOUND",
            f"Employee {employee_id!r} does not exist",
            id=employee_id,
        )
    return row


def _validate_transfer(
    status: str,
    end_date: date | None,
    site: str | None,
    return_date: date | None,
) -> None:
    try:
        validate_transfer_fields(status, end_date, site, return_date)
    except ValueError as exc:
        raise ValidationFailedError(
            "EMPLOYEE_INVALID_TRANSFER",
            str(exc),
            status=status,
            end_date=str(end_date) if end_date else None,
            transfer_site=site,
            transfer_return_date=str(return_date) if return_date else None,
        ) from exc


def create_employee(db: Session, payload: EmployeeCreate, *, actor_user_id: int) -> Employee:
    # Serialize the reservation check against concurrent number corrections.
    begin_immediate_if_idle(db)
    existing = db.get(Employee, payload.id)
    if existing is not None:
        raise ConflictError(
            "EMPLOYEE_EXISTS",
            f"Employee {payload.id!r} already exists",
            id=payload.id,
            owner_id=existing.id,
            owner_name_en=existing.name_en,
            owner_name_ar=existing.name_ar,
        )
    former_owner = former_number_owner(db, payload.id)
    if former_owner is not None:
        raise ConflictError(
            "EMPLOYEE_ID_TAKEN",
            "This number belongs to another employee.",
            owner_id=former_owner.id,
            owner_name_en=former_owner.name_en,
            owner_name_ar=former_owner.name_ar,
        )
    row = add_employee(db, payload, actor_user_id=actor_user_id)
    db.commit()
    db.refresh(row)
    return row


def add_employee(db: Session, payload: EmployeeCreate, *, actor_user_id: int) -> Employee:
    """Add one new employee to the open transaction. The caller holds the write
    lock, has checked that the number is free, and commits."""
    data = payload.model_dump()
    target: str = payload.status
    end = payload.end_date
    # Only Transferred keeps a site / return date.
    if target == EMPLOYEE_STATUS_TRANSFERRED:
        data["transfer_site"] = (payload.transfer_site or "").strip()
    else:
        data["transfer_site"] = None
        data["transfer_return_date"] = None
    site: str | None = data["transfer_site"]
    return_date: date | None = data["transfer_return_date"]
    scheduled = target not in WORKING_STATUSES and end is not None and end > date.today()
    if scheduled:
        # Same rule as update_employee: a future departure stays Active.
        data["pending_status"] = target
        data["status"] = EMPLOYEE_STATUS_ACTIVE
    data.update(created_by_user_id=actor_user_id, imported=False)
    if (data["duty_unit"] or "").strip() != FEMALE_STAFF_UNIT:
        data["works_with"] = None
    row = Employee(**data)
    db.add(row)
    # A record created already departed leaves the unit structure at once.
    duty_service.apply_status_change(
        db, employee=row, from_status=EMPLOYEE_STATUS_ACTIVE, actor_user_id=actor_user_id
    )
    duty_service.record_new_employee_placement(db, employee=row, actor_user_id=actor_user_id)
    if target not in WORKING_STATUSES:
        history.record_status_event(
            db,
            payload.id,
            from_status=EMPLOYEE_STATUS_ACTIVE,
            to_status=target,
            effective_date=end,
            kind=history.KIND_SCHEDULED if scheduled else history.KIND_CHANGED,
            source=history.SOURCE_MANUAL,
            actor_user_id=actor_user_id,
            site=site,
            return_date=return_date,
        )
    return row


def update_employee(
    db: Session,
    employee_id: str,
    payload: EmployeeUpdate,
    *,
    actor_user_id: int | None = None,
) -> Employee:
    """Patch an employee, recording status history for real status changes.

    History rules (``employee_status_events``):

    * immediate change (today-or-past ``end_date``, status differs) -> ``changed``;
    * future-dated change -> ``scheduled`` (row keeps its working status, Active
      or Loaned, with ``pending_status``); re-scheduling a different
      target/date/site records a fresh ``scheduled``;
    * clearing ``end_date`` on a working row with a pending departure ->
      ``scheduled_cancelled``;
    * non-working -> Active/Loaned -> ``changed`` dated ``effective_date``
      (default today) with the old transfer site;
    * Active <-> Loaned -> ``changed`` dated ``effective_date`` (default
      today); ``end_date`` and any pending departure are left alone;
    * no-op edits (the form re-sending the same status/end_date) and edits that
      only touch ``transfer_site`` / ``transfer_return_date`` of an
      already-Transferred employee record nothing.

    ``effective_date`` is write-only: it never reaches the row.
    """
    row = get_employee(db, employee_id)
    if payload.seen_at is not None:
        # The write lock first: of two saves of the same version, the second
        # must read what the first one wrote.
        owns_transaction = begin_immediate_if_idle(db)
        db.refresh(row)
        seen_at = payload.seen_at
        if seen_at.tzinfo is not None:
            seen_at = seen_at.astimezone(UTC).replace(tzinfo=None)
        if seen_at != row.updated_at:
            if owns_transaction:
                db.rollback()
            raise ConflictError(
                "EMPLOYEE_CHANGED",
                "This employee was changed meanwhile. Load the latest values and try again.",
                id=employee_id,
            )
    data: dict[str, Any] = payload.model_dump(exclude_unset=True)
    data.pop("seen_at", None)
    effective_date_in: date | None = data.pop("effective_date", None)

    if data.get("site", "") is None:
        del data["site"]

    # A human-entered/confirmed passport number is provenance 'manual'. Confirming
    # a scanned number sends the same value, so a form that did not touch the
    # number must leave it out.
    if "passport_no" in data:
        data["passport_no_source"] = "manual"

    old_status = row.status
    old_end = row.end_date
    old_pending = row.pending_status
    old_site = row.transfer_site
    old_return = row.transfer_return_date

    # Merge the patch over the current row to evaluate the invariant.
    merged_status = data.get("status", row.status)
    merged_end = data.get("end_date", row.end_date)
    requested_status = merged_status

    # Validate the REQUESTED target (before a future date becomes a scheduled
    # change). Only a Transferred target inherits the row's site / return date;
    # for any other target only an explicit payload return date is checked, so
    # Transferred -> Resigned is not rejected for the row's stale return date.
    if requested_status == EMPLOYEE_STATUS_TRANSFERRED:
        req_site = data.get("transfer_site", old_site)
        req_return = data.get("transfer_return_date", old_return)
    else:
        req_site = None
        req_return = data.get("transfer_return_date")
    _validate_transfer(requested_status, merged_end, req_site, req_return)

    # Scheduled departure. A departure dated in the FUTURE keeps the employee
    # working (Active or Loaned) through their notice period and records
    # where they are headed in `pending_status`; the daily flip job applies it
    # on the day. Today-or-past applies immediately, which is the pre-existing
    # behaviour and the path for someone who walked off site today.
    #
    # This lives in the service, not in StatusDialog, so the full EmployeeForm
    # gets the same rule and there is one place to be correct.
    # A Transferred employee is already off this roster, so a later departure
    # (e.g. resigning from the new site) applies at once instead of putting them
    # back to Active for a notice period they are not serving here.
    is_scheduled_departure = (
        merged_status not in WORKING_STATUSES
        and merged_end is not None
        and merged_end > date.today()
        and row.status != EMPLOYEE_STATUS_TRANSFERRED
    )
    # A REAL reactivation, not merely a payload that happens to carry the
    # employee's current status. EmployeeForm submits every field it renders,
    # so an admin editing a phone number sends status='Active' unchanged — that
    # must not cancel a departure they never touched. Active <-> Loaned is not
    # a reactivation either: both are working statuses.
    is_reactivation = data.get("status") in WORKING_STATUSES and row.status not in WORKING_STATUSES
    is_working_swap = (
        requested_status in WORKING_STATUSES
        and old_status in WORKING_STATUSES
        and requested_status != old_status
    )
    is_end_date_cleared = "end_date" in data and data["end_date"] is None
    # An immediate (today-or-past) departure supersedes a scheduled one: the
    # marker must not outlive it, or a now-Terminated employee keeps showing a
    # stale "Resigned" badge. The schedule branch already claims every
    # future-dated case, so a non-working status here is applying now.
    is_immediate_departure = merged_status not in WORKING_STATUSES
    # Status held through a notice period: a working row keeps its own
    # (Active or Loaned), anything else serves it as Active.
    held = row.status if row.status in WORKING_STATUSES else EMPLOYEE_STATUS_ACTIVE

    if is_scheduled_departure:
        data["pending_status"] = merged_status
        data["status"] = held
        merged_status = held
    elif is_reactivation or is_end_date_cleared or is_immediate_departure:
        # Clearing the end date is the widget's Cancel path — it sends
        # {end_date: null} alone, which validate_status_end_date already
        # refuses on an already-departed row.
        data["pending_status"] = None

    try:
        validate_status_end_date(merged_status, merged_end)
    except ValueError as exc:
        raise ValidationFailedError(
            "EMPLOYEE_INVALID_STATUS_END_DATE",
            str(exc),
            status=merged_status,
            end_date=str(merged_end) if merged_end else None,
        ) from exc

    # Transfer fields live on the row only while Transferred, or while a
    # transfer is pending. Any other outcome (including leaving Transferred and
    # reactivation) clears both.
    final_status = data.get("status", row.status)
    final_pending = data.get("pending_status", row.pending_status)
    if final_status == EMPLOYEE_STATUS_TRANSFERRED or final_pending == EMPLOYEE_STATUS_TRANSFERRED:
        if requested_status == EMPLOYEE_STATUS_TRANSFERRED:
            data["transfer_site"] = (req_site or "").strip()
            data["transfer_return_date"] = req_return
        else:
            # e.g. a full EmployeeForm save (status still 'Active') on a row
            # with a PENDING transfer: its transfer fields arrive as nulls but
            # the transfer is still pending, so keep the stored site/return or
            # the flip would land a site-less transfer with no auto-return.
            data.pop("transfer_site", None)
            data.pop("transfer_return_date", None)
    else:
        data["transfer_site"] = None
        data["transfer_return_date"] = None
    if is_reactivation:
        data["end_date"] = None

    # --- status history -------------------------------------------------
    today = date.today()
    event: dict[str, Any] | None = None
    new_site: str | None = data.get("transfer_site", old_site)
    new_return: date | None = data.get("transfer_return_date", old_return)
    if is_working_swap:
        history.record_status_event(
            db,
            row.id,
            from_status=old_status,
            to_status=requested_status,
            effective_date=effective_date_in or today,
            kind=history.KIND_CHANGED,
            source=history.SOURCE_MANUAL,
            actor_user_id=actor_user_id,
        )
    if is_scheduled_departure:
        unchanged = (
            old_status == held
            and old_pending == requested_status
            and old_end == merged_end
            and old_site == new_site
            and old_return == new_return
        )
        if not unchanged:
            event = {
                "from_status": held,
                "to_status": requested_status,
                "effective_date": merged_end,
                "kind": history.KIND_SCHEDULED,
                "site": new_site,
                "return_date": new_return,
            }
    elif is_reactivation:
        event = {
            "from_status": old_status,
            "to_status": data["status"],
            "effective_date": effective_date_in or today,
            "kind": history.KIND_CHANGED,
            "site": old_site,
            "return_date": None,
        }
    elif old_status in WORKING_STATUSES and old_pending and is_end_date_cleared:
        event = {
            "from_status": old_status,
            "to_status": old_pending,
            "effective_date": old_end,
            "kind": history.KIND_SCHEDULED_CANCELLED,
            "site": old_site,
            "return_date": old_return,
        }
    elif is_immediate_departure and old_status != requested_status:
        event = {
            "from_status": old_status,
            "to_status": requested_status,
            "effective_date": merged_end,
            "kind": history.KIND_CHANGED,
            "site": new_site,
            "return_date": new_return,
        }
    elif (
        old_status in WORKING_STATUSES
        and old_pending
        and final_status in WORKING_STATUSES
        and data.get("end_date") is not None
        and data["end_date"] != old_end
    ):
        # Only the date of an already-pending departure moved.
        event = {
            "from_status": old_status,
            "to_status": old_pending,
            "effective_date": data["end_date"],
            "kind": history.KIND_SCHEDULED,
            "site": new_site,
            "return_date": new_return,
        }
    if event is not None:
        history.record_status_event(
            db,
            row.id,
            source=history.SOURCE_MANUAL,
            actor_user_id=actor_user_id,
            **event,
        )

    was_working = old_status in WORKING_STATUSES
    will_work = final_status in WORKING_STATUSES
    previous_duty = (
        (row.department, row.duty_unit, row.duty_post) if was_working != will_work else None
    )
    # The unit and the choice are settled together, whichever of them was sent.
    old_schedule = schedule_unit(row.duty_unit, row.works_with)
    new_unit = data.get("duty_unit", row.duty_unit)
    if not will_work:
        data.pop("works_with", None)  # kept for the return, like the unit itself
    elif was_working or (new_unit or "").strip():
        if (new_unit or "").strip() != FEMALE_STAFF_UNIT:
            data.pop("works_with", None)
        if "duty_unit" in data and "works_with" not in data:
            data["works_with"] = works_with_after(row.duty_unit, new_unit, row.works_with)
    schedule_changed = old_schedule != schedule_unit(
        new_unit, data.get("works_with", row.works_with)
    )
    reconcile_at: datetime | None = None
    if (
        was_working
        and will_work
        and not data.keys().isdisjoint({"department", "duty_unit", "duty_post", "site"})
    ):
        to_unit = data.get("duty_unit", row.duty_unit)
        effective_at = None
        if actor_user_id is not None:
            effective_at = utcnow()
            duty_service.record_manual_assignment_change(
                db,
                employee=row,
                to_department=data.get("department", row.department),
                to_unit=to_unit,
                to_post=data.get("duty_post", row.duty_post),
                actor_user_id=actor_user_id,
                effective_at=effective_at,
                new_site=data["site"] if data.get("site", row.site) != row.site else None,
            )
        if (row.duty_unit or "").strip() != (to_unit or "").strip():
            reconcile_at = effective_at or datetime.now(UTC)
    if was_working and will_work and schedule_changed and reconcile_at is None:
        reconcile_at = datetime.now(UTC)
    previous_site = row.site
    for k, v in data.items():
        setattr(row, k, v)
    # After the patch so a re-sent duty_unit cannot undo the departure's clear.
    duty_service.apply_status_change(
        db,
        employee=row,
        from_status=old_status,
        actor_user_id=actor_user_id,
        previous_duty=previous_duty,
        previous_site=previous_site,
    )
    if reconcile_at is not None:
        workforce_schedule_service.reconcile_duty_crew_membership(
            db, employee_id=row.id, effective_at=reconcile_at
        )
    db.commit()
    db.refresh(row)
    return row


# Only these may be promoted out of `pending_status` into `status`.
_PENDING_TARGETS: Final[frozenset[str]] = frozenset(
    {EMPLOYEE_STATUS_RESIGNED, EMPLOYEE_STATUS_TERMINATED, EMPLOYEE_STATUS_TRANSFERRED}
)


def apply_due_departures(db: Session, *, today: date | None = None) -> list[Employee]:
    """Flip every scheduled departure that has come due. Returns the rows moved.

    A pending departure is a working status (Active or Loaned) with a `pending_status` and an
    `end_date`. On or after that date the employee becomes what
    `pending_status` says and the pending marker is cleared. `end_date` is
    already correct, so it is never rewritten.

    Idempotent: clearing `pending_status` means a second run the same day moves
    nothing. A missed run (deploy, restart) is caught up on the next one,
    because the filter is `<= today` rather than `== today`.

    `pending_status` is free text — SQLite has no enum — so the filter is
    restricted to the legal targets (`_PENDING_TARGETS`). A hand-edited or imported junk value is
    left in place rather than promoted into `status`.
    """
    cutoff = today or date.today()
    rows = list(
        db.scalars(
            select(Employee).where(
                Employee.status.in_(WORKING_STATUSES),
                Employee.pending_status.in_(tuple(_PENDING_TARGETS)),
                Employee.end_date.is_not(None),
                Employee.end_date <= cutoff,
            )
        )
    )
    for row in rows:
        # The `or` is unreachable — the WHERE clause admits only the legal
        # targets, never NULL — but `pending_status` is `str | None`, so it is
        # what narrows the type for the assignment. Not a real fallback.
        target = row.pending_status or EMPLOYEE_STATUS_ACTIVE
        from_status = row.status
        history.record_status_event(
            db,
            row.id,
            from_status=from_status,
            to_status=target,
            effective_date=row.end_date,
            kind=history.KIND_APPLIED,
            source=history.SOURCE_SCHEDULER,
            site=row.transfer_site,
            return_date=row.transfer_return_date,
        )
        row.status = target
        row.pending_status = None
        duty_service.apply_status_change(
            db, employee=row, from_status=from_status, actor_user_id=None
        )
    if rows:
        db.commit()
    return rows


def apply_due_transfer_returns(
    db: Session, *, today: date | None = None
) -> list[tuple[Employee, date, str | None]]:
    """Return Transferred employees whose expected return date has come.

    Each employee with ``status == 'Transferred'`` and
    ``transfer_return_date <= today`` becomes Active again; ``end_date``,
    ``transfer_site``, ``transfer_return_date`` and ``pending_status`` are
    cleared and an ``applied`` Transferred -> Active event is recorded dated the
    return date. Returns ``(employee, return_date, old_site)`` per row moved.
    Idempotent (the return date is cleared) and catches up missed runs.
    """
    cutoff = today or date.today()
    rows = list(
        db.scalars(
            select(Employee).where(
                Employee.status == EMPLOYEE_STATUS_TRANSFERRED,
                Employee.transfer_return_date.is_not(None),
                Employee.transfer_return_date <= cutoff,
            )
        )
    )
    moved: list[tuple[Employee, date, str | None]] = []
    for row in rows:
        returned_on = cast(date, row.transfer_return_date)
        site = row.transfer_site
        history.record_status_event(
            db,
            row.id,
            from_status=EMPLOYEE_STATUS_TRANSFERRED,
            to_status=EMPLOYEE_STATUS_ACTIVE,
            effective_date=returned_on,
            kind=history.KIND_APPLIED,
            source=history.SOURCE_SCHEDULER,
            site=site,
        )
        row.status = EMPLOYEE_STATUS_ACTIVE
        duty_service.apply_status_change(
            db,
            employee=row,
            from_status=EMPLOYEE_STATUS_TRANSFERRED,
            actor_user_id=None,
        )
        row.end_date = None
        row.pending_status = None
        row.transfer_site = None
        row.transfer_return_date = None
        moved.append((row, returned_on, site))
    if rows:
        db.commit()
    return moved


__all__ = [
    "LIST_DEFAULT_LIMIT",
    "LIST_MAX_LIMIT",
    "apply_due_departures",
    "apply_due_transfer_returns",
    "create_employee",
    "former_ids_by_employee",
    "get_employee",
    "list_employees",
    "update_employee",
]
