"""Permission-aware search and quick actions for the command palette.

People and records reuse the existing employee and record search services, so
the same visibility rules and Arabic normalisation apply. Pages and actions
are defined here with the capability each one needs.
"""

from __future__ import annotations

from dataclasses import dataclass

from sqlalchemy import ColumnElement
from sqlalchemy.orm import Session

from app.core.book_text import normalize_ar
from app.core.classifications import CLASSIFICATIONS
from app.core.record_categories import SERVICE_RECORD_CATEGORY
from app.db.models import User
from app.schemas.palette import (
    PaletteAction,
    PalettePage,
    PalettePerson,
    PaletteRecord,
    PaletteResult,
)
from app.services import book_service, employee_place_service, employee_service, perm_service

_CAP = 5


@dataclass(frozen=True)
class _Entry:
    key: str
    path: str
    terms_en: tuple[str, ...]
    terms_ar: tuple[str, ...]
    caps: tuple[tuple[str, ...], ...]  # any group will do; a group needs all of its own


def _norm(text: str) -> str:
    return normalize_ar(text).lower().strip()


def _term(word: str) -> str:
    return word.removeprefix("ال") if len(word) > 2 else word


def _matches(entry: _Entry | _ActionEntry, words: list[str]) -> bool:
    hay = _norm(" ".join((*entry.terms_en, *entry.terms_ar)))
    return all(_term(word) in hay for word in words)


_PAGES: tuple[_Entry, ...] = (
    _Entry(
        "today",
        "/today",
        ("today", "work", "tasks"),
        ("اليوم", "المهام", "العمل"),
        (("app.access",),),
    ),
    _Entry("home", "/", ("home", "dashboard"), ("الرئيسية", "لوحة التحكم"), (("app.access",),)),
    _Entry(
        "employees",
        "/employees",
        ("employees", "people"),
        ("الموظفون", "الأشخاص"),
        (("employees.view",),),
    ),
    _Entry(
        "services",
        "/services",
        ("services", "forms", "letters"),
        ("الخدمات", "النماذج", "الكتب"),
        (
            ("documents.generate", "books.view"),
            ("documents.generate", "books.ledger"),
            ("friday_duty.view",),
            ("friday_duty.manage",),
            ("workforce.people.view",),
            ("workforce.duty_cover.manage",),
        ),
    ),
    _Entry(
        "records",
        "/books",
        ("records", "papers", "books"),
        ("المستندات", "السجلات", "الكتب", "الأوراق"),
        (("books.view",),),
    ),
    _Entry(
        "leaves",
        "/leaves",
        ("leaves", "leave", "vacation"),
        ("الإجازات", "إجازة"),
        (("leaves.view",),),
    ),
    _Entry(
        "ledger",
        "/ledger",
        ("ledger", "correspondence"),
        ("السجل", "المراسلات"),
        (("books.ledger",), ("ledger.view",)),
    ),
    _Entry(
        "scans",
        "/scan-inbox",
        ("scan inbox", "scans"),
        ("صندوق المسح", "الوارد الممسوح", "المسح"),
        (("documents.scan",),),
    ),
    _Entry(
        "expiry",
        "/expiry",
        ("renewals", "expiry", "documents expiring"),
        ("التجديدات", "انتهاء الصلاحية", "الوثائق"),
        (("expiry.view",),),
    ),
    _Entry("permits", "/permits", ("permits",), ("التصاريح",), (("permits.view",),)),
    _Entry("vehicles", "/vehicles", ("vehicles",), ("المركبات",), (("vehicles.view",),)),
    _Entry(
        "holdings",
        "/holdings",
        ("assets", "holdings", "store", "uniform", "armory"),
        ("الأصول", "العهد", "المخزن", "الزي", "السلاح"),
        (("store.view",), ("uniform.view",), ("armory.view",)),
    ),
    _Entry(
        "employee-requests",
        "/employee-requests",
        ("employee requests", "requests", "helpdesk"),
        ("طلبات الموظفين", "الطلبات"),
        (("portal.manage",),),
    ),
)


def _page_allowed(entry: _Entry, caps: set[str]) -> bool:
    return any(all(cap in caps for cap in group) for group in entry.caps)


@dataclass(frozen=True)
class _ActionEntry:
    key: str
    path: str
    terms_en: tuple[str, ...]
    terms_ar: tuple[str, ...]
    caps: tuple[str, ...]


_ACTIONS: tuple[_ActionEntry, ...] = (
    _ActionEntry(
        "add_reminder",
        "/today?new=1",
        ("add reminder", "remind", "todo"),
        ("تذكير", "إضافة تذكير"),
        ("app.access",),
    ),
    _ActionEntry(
        "open_approvals",
        "/books/approvals",
        ("sign", "signing", "open approvals"),
        ("توقيع", "فتح الاعتمادات"),
        (),
    ),
    _ActionEntry(
        "new_leave",
        "/services/leave_application",
        ("new leave", "leave request", "leave"),
        ("طلب إجازة", "إجازة"),
        ("documents.generate", "books.service.Leave Application Form"),
    ),
    _ActionEntry(
        "new_letter",
        "/services/general_book",
        ("new letter", "letter", "paper"),
        ("كتاب جديد", "كتاب"),
        ("documents.generate", "books.create", "books.service.General Book"),
    ),
    _ActionEntry(
        "open_scans",
        "/scan-inbox",
        ("open the scan inbox", "scans"),
        ("فتح صندوق المسح", "المسح"),
        ("documents.scan",),
    ),
)


# General Book is an administrative form: it never accepts an employee.
_PERSON_ACTIONS = tuple(
    action for action in _ACTIONS if action.key in {"new_leave", "add_reminder"}
)


def _action_allowed(
    db: Session, user: User, action: _ActionEntry, caps: set[str], papers: bool
) -> bool:
    if action.key == "open_approvals":
        # Match the navigation signal. Only assignment-only readers need a worklist lookup.
        return (
            "books.approve" in caps
            or papers
            or bool(book_service.approval_summary(db, user).available_received_kinds)
        )
    if not all(cap in caps for cap in action.caps):
        return False
    if action.key == "new_leave":
        category = SERVICE_RECORD_CATEGORY["Leave Application Form"]
        return papers and f"books.category.{category}" in caps
    if action.key == "new_letter":
        # The writer must also be able to finish their own Word session.
        if not papers or not book_service.may_author(db, user):
            return False
        return any(
            f"books.category.{item.code}" in caps and f"books.writecategory.{item.code}" in caps
            for item in CLASSIFICATIONS
        )
    return True


def _for_person(action: _ActionEntry, person: PalettePerson) -> PaletteAction:
    params = {"employee_id": person.id}
    if action.key == "add_reminder":
        params["new"] = "1"
    return PaletteAction(
        key=action.key,
        path=action.path.partition("?")[0],
        params=params,
        for_name_en=person.name_en,
        for_name_ar=person.name_ar,
    )


def _split(words: list[str]) -> tuple[list[_ActionEntry], str]:
    """ "leave 9004" is an action and a person: the actions named, and what is left."""

    def names(action: _ActionEntry, word: str) -> bool:
        tokens = _norm(" ".join((*action.terms_en, *action.terms_ar))).split()
        term = _term(word)
        return len(term) > 2 and any(_term(t).startswith(term) for t in tokens)

    named = [w for w in words if any(names(action, w) for action in _PERSON_ACTIONS)]
    rest = " ".join(w for w in words if w not in named)
    if not named or not rest:
        return [], ""
    return [a for a in _PERSON_ACTIONS if all(names(a, w) for w in named)], rest


def _people(
    db: Session, query: str, *, eligible: ColumnElement[bool] | None = None
) -> tuple[list[PalettePerson], bool]:
    context = employee_service.EmployeeSearchContext()
    rows, _total = employee_service.list_employees(
        db, q=query, eligible=eligible, search_context=context, limit=_CAP, offset=0
    )
    people = [
        PalettePerson(
            id=emp.id, name_en=emp.name_en, name_ar=emp.name_ar, path=f"/employees/{emp.id}"
        )
        for emp in rows
    ]
    return people, context.fuzzy


def _add_person_action(
    db: Session,
    user: User,
    result: PaletteResult,
    action: _ActionEntry,
    action_query: str | None,
    directory_fuzzy: bool,
) -> None:
    if action_query is not None:
        # Explicit actions have their own page of matches. Only leave is place-limited.
        eligible = (
            employee_place_service.selectable_clause(user) if action.key == "new_leave" else None
        )
        candidates = result.people
        if eligible is not None:
            candidates, fuzzy = _people(db, action_query, eligible=eligible)
            # Don't put a near-name action ahead of an exact directory match.
            if fuzzy and not directory_fuzzy:
                return
        result.actions.extend(_for_person(action, p) for p in candidates)
        return

    # A directory search attaches actions only to the people actually displayed.
    selectable = (
        employee_place_service.selectable_among(db, user, [p.id for p in result.people])
        if action.key == "new_leave"
        else None
    )
    for person in result.people:
        if selectable is None or person.id in selectable:
            person.actions.append(_for_person(action, person))


def search(db: Session, user: User, query: str) -> PaletteResult:
    raw = query.strip()
    words = [w for w in _norm(raw).split() if w]

    caps = perm_service.effective_caps(db, user)
    papers = perm_service.can_open_papers(db, user)

    result = PaletteResult()
    if not words:
        for entry in _PAGES:
            if entry.key in {"today", "employees", "records"} and _page_allowed(entry, caps):
                result.pages.append(PalettePage(key=entry.key, path=entry.path))
        for action in _ACTIONS:
            if action.key in {
                "add_reminder",
                "open_approvals",
                "new_leave",
            } and _action_allowed(db, user, action, caps, papers):
                result.actions.append(PaletteAction(key=action.key, path=action.path))
        return result

    if "employees.view" in caps:
        requested, rest = _split(words)
        result.people, directory_fuzzy = _people(db, rest if requested else raw)
        if requested and not result.people:
            requested = []
            result.people, directory_fuzzy = _people(db, raw)
        if result.people:
            for action in requested or _PERSON_ACTIONS:
                if _action_allowed(db, user, action, caps, papers):
                    _add_person_action(
                        db, user, result, action, rest if requested else None, directory_fuzzy
                    )

    if papers:
        book_rows, _total, _snippets = book_service.list_books(
            db, user=user, q=raw, limit=_CAP, offset=0, sort="-date"
        )
        for book in book_rows:
            category = book.category
            result.records.append(
                PaletteRecord(
                    id=book.id,
                    ref=book.ref_number,
                    subject=book.subject,
                    category_name_en=category.name_en if category else None,
                    category_name_ar=category.name_ar if category else None,
                    path=f"/books/{book.id}",
                )
            )

    result.pages = [
        PalettePage(key=entry.key, path=entry.path)
        for entry in _PAGES
        if _matches(entry, words) and _page_allowed(entry, caps)
    ][:4]

    for action in _ACTIONS:
        if _matches(action, words) and _action_allowed(db, user, action, caps, papers):
            result.actions.append(PaletteAction(key=action.key, path=action.path))
    result.actions = result.actions[:_CAP]
    return result


__all__ = ["search"]
