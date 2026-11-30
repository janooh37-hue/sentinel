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
from typing import Any, Final, cast
from unicodedata import category
from unicodedata import name as unicode_name
from unicodedata import normalize as unicode_normalize

from sqlalchemy import ColumnElement, and_, func, literal, or_, select
from sqlalchemy.orm import Session

from app.api.errors import ConflictError, NotFoundError, ValidationFailedError
from app.core.book_text import normalize_ar
from app.core.clock import organization_today
from app.db.models import Employee, EmployeeFormerId, Leave, Violation
from app.db.repos._locking import begin_immediate_if_idle
from app.schemas.employee import (
    EMPLOYEE_STATUS_ACTIVE,
    EMPLOYEE_STATUS_RESIGNED,
    EMPLOYEE_STATUS_TERMINATED,
    EMPLOYEE_STATUS_TRANSFERRED,
    WORKING_STATUSES,
    EmployeeCreate,
    EmployeeUpdate,
    validate_status_end_date,
    validate_transfer_fields,
)
from app.services import duty_service, workforce_schedule_service
from app.services import employee_status_history as history
from app.services.extraction_service import _MATCH_THRESHOLD, _name_scores

LIST_MAX_LIMIT = 500
LIST_DEFAULT_LIMIT = 100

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
    aliases: frozenset[int]


def _name_surface(text: str) -> str:
    # Compose decomposed hamza before removing vowel marks: ؤ/ئ/ء remain
    # meaningful. NFKC also makes Arabic presentation forms searchable.
    return unicode_normalize(
        "NFKC", text.translate(_NAME_FORMATTING).replace("\u200b", " ").replace("ـ", "")
    )


def _arabic_name_key(text: str, *, final_prefix: bool = False) -> _ArabicName:
    surface = _name_surface(text)
    folded = surface.translate(_ARABIC_NAME_FOLDS)
    folded = "".join(
        char for char in folded if not "\u064b" <= char <= "\u0652" and char != "\u0670"
    ).casefold()
    tokens = _name_word_spans(folded)
    words: list[str] = []
    aliases: set[int] = set()
    index = 0
    while index < len(tokens):
        word, _, end = tokens[index]
        if word == "عبد" and index + 1 < len(tokens):
            following, next_start, _ = tokens[index + 1]
            whitespace = folded[end:next_start].isspace()
            complete = following in _ABD_SUFFIXES
            # A partially typed spaced compound is joined only at the final
            # query position and with earlier context; never in stored keys.
            partial = (
                final_prefix
                and bool(words)
                and index + 2 == len(tokens)
                and any(suffix.startswith(following) for suffix in _ABD_SUFFIXES)
            )
            if whitespace and (complete or partial):
                words.append(word + following)
                index += 2
                continue
        if word == "عبدلله":
            aliases.add(len(words))
            word = "عبدالله"
        words.append(word)
        index += 1
    return _ArabicName(tuple(words), _name_words(surface), frozenset(aliases))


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


def _arabic_name_rank(
    query: _ArabicName, name_en: str, name_ar: str | None
) -> tuple[int, int, int] | None:
    if not query.words:
        return None
    best: tuple[int, int, int] | None = None
    for name in (name_en, name_ar):
        if not name:
            continue
        stored = _arabic_name_key(name)
        literal_checked = False
        literal_match = None
        for allow_prefix in (False, True):
            if allow_prefix and best is not None and best[0] < 5:
                break
            for start, consumed in _ordered_name_spans(
                query.words,
                stored.words,
                prefix=_arabic_final_prefix if allow_prefix else None,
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
                    if not literal_checked:
                        literal_match = _word_match(query.surface, stored.surface)
                        literal_checked = True
                    literal_tier = {0: 0, 1: 1, 3: 2}[tier]
                    if literal_match != (literal_tier, 0):
                        uses_alias = bool(query.aliases) or any(
                            index in stored.aliases for index in consumed
                        )
                        penalty = 2 if uses_alias else 1
                rank = (tier, skipped, penalty)
                if best is None or rank < best:
                    best = rank
    return best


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
    # A bare G is the employee-number prefix, not an English name.
    return (
        bool(normalized_words)
        and text.casefold() != "g"
        and all(
            category(char)[0] in {"L", "M"} or char.isspace() or char in "'\u2019-.،,"
            for char in text
        )
    )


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


def _ranked_name_page(
    db: Session,
    query: str,
    normalized_query: tuple[str, ...],
    raw_query: tuple[str, ...],
    raw_clause: ColumnElement[bool],
    filters: list[Any],
    *,
    arabic_query: _ArabicName | None = None,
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
        # Preserve the existing OCR/typo fallback, but score projected names
        # rather than loading every Employee when the union has no matches.
        by_candidate_id = {candidate.id: candidate for candidate in candidates}
        matches = [
            (by_candidate_id[candidate.id], score)
            for candidate, score in _name_scores(query, candidates)
            if score >= _MATCH_THRESHOLD
        ]
        if pending:
            matches.sort(key=lambda item: (item[0].end_date, item[0].name_en, item[0].id))
        else:
            matches.sort(key=lambda item: (-item[1], item[0].name_en, item[0].id))
        total = len(matches)
        page_ids = [candidate.id for candidate, _ in matches[offset : offset + limit]]
    if not page_ids:
        return [], total
    by_id = {
        employee.id: employee
        for employee in db.scalars(select(Employee).where(Employee.id.in_(page_ids), *filters))
    }
    # SQLite SELECTs may see different snapshots. Keep projection-time total
    # and surviving page order if a row disappears or becomes ineligible.
    return [by_id[employee_id] for employee_id in page_ids if employee_id in by_id], total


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
    duty_unit: str | None = None,
    pending: bool = False,
    open_violations: bool = False,
    present: bool = False,
    working: bool = False,
    on_leave: bool = False,
    identity_only: bool = False,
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
    limit = max(1, min(limit, LIST_MAX_LIMIT))
    offset = max(0, offset)
    stripped = q.strip() if q else ""
    if stripped and all(char in "%_" or char.isspace() for char in stripped):
        # A wildcard-only input is not a name or an identifier. Do not let it
        # enumerate the roster; substantive identifier queries are unchanged.
        return [], 0
    stmt = select(Employee)
    count_stmt = select(func.count()).select_from(Employee)

    non_q_clauses: list[Any] = []
    raw_clause: ColumnElement[bool] | None = None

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
    surface = _name_surface(stripped)
    arabic_query = None
    if _is_arabic_name_query(surface):
        arabic_query = _arabic_name_key(stripped, final_prefix=True)
        # Presentation brackets/quotes are harmless boundaries, including a
        # wrapped compound inside a longer query. The original separators still
        # reach the key tokenizer, which joins compounds only across whitespace.
        shape = "".join(" " if char in '()[]{}«»“”"' else char for char in surface)
        if not _is_name_query(shape, arabic_query.words):
            # Unsupported punctuation (notably SQL wildcards) must not turn
            # Arabic name input into either a SQL substring or an OCR query.
            arabic_query = _ArabicName((), (), frozenset())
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
            pending=pending,
            limit=limit,
            offset=offset,
        )
    else:
        rows = list(db.execute(stmt).scalars().all())
        total = int(db.execute(count_stmt).scalar_one())

    if stripped and not name_query and total == 0 and not stripped.isdigit():
        # ponytail: full-table scan below — fine at current employee-table size
        # (hundreds); add an indexed/trigram search if the roster grows into
        # the thousands.
        fuzzy_stmt = select(Employee).where(*non_q_clauses)
        candidates = list(db.execute(fuzzy_stmt).scalars().all())

        matches: list[tuple[Employee, float]] = [
            (cast(Employee, emp), score)
            for emp, score in _name_scores(stripped, candidates)
            if score >= _MATCH_THRESHOLD
        ]
        if pending:
            matches.sort(key=lambda t: (t[0].end_date, t[0].name_en))
        else:
            matches.sort(key=lambda t: (-t[1], t[0].name_en))

        total = len(matches)
        rows = [emp for emp, _score in matches[offset : offset + limit]]

    return rows, total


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
    row = Employee(**data)
    db.add(row)
    # A record created already departed leaves the unit structure at once.
    duty_service.apply_status_change(
        db, employee=row, from_status=EMPLOYEE_STATUS_ACTIVE, actor_user_id=actor_user_id
    )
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
    db.commit()
    db.refresh(row)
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
    data: dict[str, Any] = payload.model_dump(exclude_unset=True)
    effective_date_in: date | None = data.pop("effective_date", None)

    # A human-entered/confirmed passport number is provenance 'manual'.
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

    for k, v in data.items():
        setattr(row, k, v)
    # After the patch so a re-sent duty_unit cannot undo the departure's clear.
    duty_service.apply_status_change(
        db, employee=row, from_status=old_status, actor_user_id=actor_user_id
    )
    if "duty_unit" in data:
        # A raw duty-unit edit changes only this row; the crew that actually
        # generates shifts is `WorkCrewMembership`, which never moved on its
        # own. This keeps shift generation and duty hierarchy pointed at the
        # same place instead of drifting apart (idempotent - a no-op when the
        # employee is unmapped, unenrolled, or already on the right crew).
        workforce_schedule_service.reconcile_duty_crew_membership(
            db, employee_id=row.id, effective_at=datetime.now(UTC)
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
