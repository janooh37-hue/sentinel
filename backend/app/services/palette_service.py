"""Permission-aware search and quick actions for the command palette.

People and records reuse the existing employee and record search services, so
the same visibility rules and Arabic normalisation apply. Pages and actions
are defined here with the capability each one needs.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass

from sqlalchemy.orm import Session

from app.core.book_text import normalize_ar
from app.db.models import User
from app.schemas.palette import (
    PaletteAction,
    PalettePage,
    PalettePerson,
    PaletteRecord,
    PaletteResult,
)
from app.services import book_service, employee_service, perm_service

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


def _matches(entry: _Entry, words: list[str]) -> bool:
    hay = _norm(" ".join((*entry.terms_en, *entry.terms_ar)))
    return all(word in hay for word in words)


_PAGES: tuple[_Entry, ...] = (
    _Entry(
        "today",
        "/today",
        ("today", "work", "tasks"),
        ("اليوم", "المهام", "العمل"),
        (("app.access",),),
    ),
    _Entry("home", "/", ("home", "dashboard"), ("الرئيسية", "لوحة"), (("app.access",),)),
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
        (("documents.generate",), ("books.view", "books.ledger")),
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
        ("التجديدات", "انتهاء الصلاحية"),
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


def _page_allowed(entry: _Entry, has: Callable[[str], bool]) -> bool:
    if entry.key == "services":
        return has("documents.generate") and (has("books.view") or has("books.ledger"))
    return any(all(has(cap) for cap in group) for group in entry.caps)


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
        ("sign", "signing", "approvals"),
        ("توقيع", "الاعتمادات"),
        ("books.approve",),
    ),
    _ActionEntry(
        "new_leave",
        "/services/leave_application",
        ("new leave", "leave request", "leave"),
        ("طلب إجازة", "إجازة"),
        ("documents.generate",),
    ),
    _ActionEntry(
        "new_letter",
        "/services/general_book",
        ("new letter", "letter", "paper"),
        ("كتاب جديد", "كتاب"),
        ("documents.generate",),
    ),
    _ActionEntry(
        "open_scans",
        "/scan-inbox",
        ("scan inbox", "scans"),
        ("صندوق المسح", "المسح"),
        ("documents.scan",),
    ),
)


#: The form each action opens; it needs the right to that service as well.
_ACTION_SERVICE = {
    "new_leave": "Leave Application Form",
    "new_letter": "General Book",
    "new_paper": "General Book",
}
#: What can be started for one person.
_PERSON_ACTIONS = {
    "new_leave": "/services/leave_application",
    "new_paper": "/services/general_book",
    "add_reminder": "/today",
}
_AS_PERSON_ACTION = {"new_letter": "new_paper"}


def _action_allowed(db: Session, user: User, key: str, caps: tuple[str, ...]) -> bool:
    service = _ACTION_SERVICE.get(key)
    if service is not None:
        return (
            perm_service.has_capability(db, user, "documents.generate")
            and perm_service.has_capability(db, user, f"books.service.{service}")
            and perm_service.can_open_papers(db, user)
        )
    return any(perm_service.has_capability(db, user, cap) for cap in caps)


def _for_person(db: Session, user: User, key: str, person: PalettePerson) -> PaletteAction | None:
    path = _PERSON_ACTIONS[key]
    if not _action_allowed(db, user, key, ("app.access",)):
        return None
    params = {"employee_id": person.id}
    if key == "add_reminder":
        params["new"] = "1"
    return PaletteAction(
        key=key, path=path, params=params, for_name_en=person.name_en, for_name_ar=person.name_ar
    )


def _split(words: list[str]) -> tuple[list[_ActionEntry], str]:
    """ "leave 9004" is an action and a person: the actions named, and what is left."""

    def names(action: _ActionEntry, word: str) -> bool:
        tokens = _norm(" ".join((*action.terms_en, *action.terms_ar))).split()
        return len(word) > 2 and any(t.removeprefix("ال").startswith(word) for t in tokens)

    named = [w for w in words if any(names(action, w) for action in _ACTIONS)]
    rest = " ".join(w for w in words if w not in named)
    if not named or not rest:
        return [], ""
    return [a for a in _ACTIONS if all(names(a, w) for w in named)], rest


def _people(db: Session, query: str) -> list[PalettePerson]:
    rows, _total = employee_service.list_employees(db, q=query, limit=_CAP, offset=0)
    return [
        PalettePerson(
            id=emp.id, name_en=emp.name_en, name_ar=emp.name_ar, path=f"/employees/{emp.id}"
        )
        for emp in rows
    ]


def search(db: Session, user: User, query: str) -> PaletteResult:
    raw = query.strip()
    words = [w for w in _norm(raw).split() if w]

    def has(cap: str) -> bool:
        return perm_service.has_capability(db, user, cap)

    result = PaletteResult()
    if not words:
        for entry in _PAGES:
            if entry.key in {"today", "employees", "records"} and _page_allowed(entry, has):
                result.pages.append(PalettePage(key=entry.key, path=entry.path))
        for action in _ACTIONS:
            if action.key in {
                "add_reminder",
                "open_approvals",
                "new_leave",
            } and _action_allowed(db, user, action.key, action.caps):
                result.actions.append(PaletteAction(key=action.key, path=action.path))
        return result

    if has("employees.view"):
        named, rest = _split(words)
        keys = [_AS_PERSON_ACTION.get(action.key, action.key) for action in named]
        keys = [key for key in keys if key in _PERSON_ACTIONS]
        if keys:
            result.people = _people(db, rest)
        if result.people:
            for person in result.people:
                for key in keys:
                    found = _for_person(db, user, key, person)
                    if found is not None:
                        result.actions.append(found)
        else:
            result.people = _people(db, raw)
            for person in result.people:
                for key in _PERSON_ACTIONS:
                    found = _for_person(db, user, key, person)
                    if found is not None:
                        person.actions.append(found)

    if perm_service.can_open_papers(db, user):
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
        if _page_allowed(entry, has) and _matches(entry, words)
    ][:4]

    for action in _ACTIONS:
        hay = _norm(" ".join((*action.terms_en, *action.terms_ar)))
        if all(word in hay for word in words) and _action_allowed(
            db, user, action.key, action.caps
        ):
            result.actions.append(PaletteAction(key=action.key, path=action.path))
    result.actions = result.actions[:_CAP]
    return result


__all__ = ["search"]
