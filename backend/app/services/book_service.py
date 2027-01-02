"""Book reference service — Phase 05.

Provides list/get/create/update/soft-delete for Book rows, plus a helper
for listing BookCategory rows.  Ref-number allocation is atomic via SQLite's
``BEGIN IMMEDIATE`` serialisation — see ``create_book`` for details.
"""

from __future__ import annotations

import contextlib
import json
import logging
import re
from collections import Counter, defaultdict
from collections.abc import Collection, Sequence
from datetime import UTC, date, datetime, timedelta
from functools import lru_cache
from pathlib import Path, PurePath
from typing import TYPE_CHECKING, Any, Final, Literal, NamedTuple, cast

from sqlalchemy import (
    Boolean,
    Integer,
    Select,
    and_,
    case,
    exists,
    false,
    func,
    literal_column,
    not_,
    or_,
    select,
    true,
    update,
)
from sqlalchemy.exc import DatabaseError
from sqlalchemy.ext.compiler import compiles
from sqlalchemy.orm import Session, aliased, defer, selectinload
from sqlalchemy.sql.compiler import SQLCompiler
from sqlalchemy.sql.elements import ColumnElement
from sqlalchemy.sql.functions import FunctionElement
from sqlalchemy.sql.selectable import Subquery

from app.api.errors import AppError, NotFoundError, ValidationFailedError
from app.config import get_settings
from app.core.classifications import CLASSIFICATIONS, get_classification
from app.core.clock import ORGANIZATION_TIMEZONE
from app.core.constants import ALLOWED_DOC_EXTS, STAMP_STYLES, VEHICLE_LETTER_FORMS
from app.core.form_kind import (
    OTHER_SERVICE_ID,
    SERVICE_IDS,
    resolve_service,
    service_template_ids,
    subject_prefixes,
    word_draft_service,
)
from app.core.form_policy import BRANCH_MANAGER_STAGE_FORMS, BRANCH_SIGNED_FORMS
from app.core.permissions import WRITE_CATEGORY_CAP_PREFIX, default_caps_for_role
from app.core.record_categories import (
    LEGACY_CATEGORY_RECORD_CATEGORY,
    SERVICE_RECORD_CATEGORY,
    UNCATEGORIZED_SERVICES,
    record_gate_categories,
    record_services,
    service_filing_category,
)
from app.core.roles import ADMIN_ROLE, FLEET_REPORTER_ROLE, INMATE_REPORTER_ROLE
from app.core.scoped_roles import (
    LINE_MANAGER_ROLES,
    is_scoped_role,
    routes_to_line_manager,
)
from app.core.stationery import STATIONERY_KEY
from app.db.models import (
    AuditLog,
    Book,
    BookAnnotation,
    BookApprovalStep,
    BookCategory,
    BookEditSession,
    BookFolderItem,
    BookRecipient,
    BookRevisionAccess,
    BookVersion,
    Document,
    Employee,
    Leave,
    Manager,
    OutboundMessage,
    ScanInbox,
    User,
)
from app.db.repos._locking import begin_immediate_if_idle
from app.db.repos.refs_repo import allocate_ref_with_retry
from app.schemas.book import (
    ApprovalLogItem,
    ApprovalSummaryBucket,
    ApprovalSummaryResponse,
    ApproverOptionRead,
    BookApprovalStepRead,
    BookCreate,
    BookUpdate,
    ImportedDocRead,
)
from app.services import (
    employee_service,
    inmate_violation_whatsapp,
    manager_service,
    perm_service,
    user_signature_service,
)
from app.services import notify_format as nf
from app.services.book_fts import fts_query_books, page_snippets
from app.services.ld_tasks_visibility import record_read_at_expr

if TYPE_CHECKING:
    from app.services import document_service

log = logging.getLogger(__name__)

MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024  # 25 MiB

_UNSAFE_CHARS = re.compile(r"[\\/:\*\?\"<>\|\x00-\x1f]")

LIST_DEFAULT_LIMIT = 100
LIST_MAX_LIMIT = 500


def count_my_generated_documents(db: Session, *, user_id: int) -> dict[str, int]:
    now_local = datetime.now(ORGANIZATION_TIMEZONE)
    day_start_local = now_local.replace(hour=0, minute=0, second=0, microsecond=0)
    week_start_local = day_start_local - timedelta(days=now_local.weekday())
    day_start_utc = day_start_local.astimezone(UTC).replace(tzinfo=None)
    week_start_utc = week_start_local.astimezone(UTC).replace(tzinfo=None)

    def count_since(boundary: datetime) -> int:
        count = db.scalar(
            select(func.count())
            .select_from(BookVersion)
            .where(
                BookVersion.created_by_user_id == user_id,
                BookVersion.created_at >= boundary,
            )
        )
        return int(count or 0)

    return {
        "documents_today": count_since(day_start_utc),
        "documents_week": count_since(week_start_utc),
    }


# ---------------------------------------------------------------------------
# Category helpers
# ---------------------------------------------------------------------------


def list_book_categories(db: Session, user: User | None = None) -> list[BookCategory]:
    """Return classifications in numeric order first, then the other categories."""
    stmt = select(BookCategory)
    if user is not None:
        _denied_services, denied_categories = perm_service.denied_record_types(db, user)
        if denied_categories:
            stmt = stmt.where(BookCategory.id.not_in(denied_categories))
    stmt = stmt.order_by(
        BookCategory.id.like("%/%").desc(), func.cast(BookCategory.id, Integer), BookCategory.id
    )
    return list(db.execute(stmt).scalars().all())


# ---------------------------------------------------------------------------
# Book read helpers
# ---------------------------------------------------------------------------


def derive_subject(book: Book) -> str | None:
    """The display subject for a Records row.

    Prefer the operator-entered ``subject`` token captured in a version's
    ``fields`` blob (only the General Book form has a free-text subject today);
    fall back to the stored ``Book.subject`` (which, for generated forms, holds a
    ``"<form type> — <employee name>"`` placeholder). Reads only the already-
    loaded ``versions`` relationship — no extra query.
    """
    for version in reversed(book.versions):
        fields = version.fields
        if isinstance(fields, dict):
            value = fields.get("subject")
            if isinstance(value, str) and value.strip():
                return value.strip()
    return book.subject


def _active_word_draft_clause() -> ColumnElement[bool]:
    return and_(
        Book.category_id == "GS",
        Book.id.not_in(select(BookVersion.book_id).correlate(Book)),
        or_(Book.ref_number.like("REPORT-%"), Book.classification_code.is_not(None)),
        exists(
            select(BookEditSession.id)
            .where(BookEditSession.book_id == Book.id, BookEditSession.state == "active")
            .correlate(Book)
        ),
    )


class _HasPrefix(FunctionElement[bool]):
    """Case-insensitive ``column LIKE prefix%`` for any of the ``|``-joined prefixes.

    One element instead of an ILIKE per service name: SQLAlchemy hashes the whole
    expression on every execution, and one denial set repeats the names several
    times. The names are constants of ``form_kind``, so they are rendered inline.
    """

    type = Boolean()
    inherit_cache = True


@compiles(_HasPrefix)
def _render_has_prefix(element: _HasPrefix, compiler: SQLCompiler, **kw: Any) -> str:
    column_, prefixes = element.clauses
    target = compiler.process(column_, **kw)  # SQLite's LIKE already ignores ASCII case
    names = [name.replace("'", "''") for name in str(prefixes).split("|")]
    return "(" + " OR ".join(f"{target} LIKE '{name}%'" for name in names) + ")"


def service_clause(service_id: str) -> ColumnElement[bool]:
    """SQL for "this book belongs to `service_id`".

    Mirrors `form_kind.resolve_service`, generated from the same prefix table:
    a book belongs to a service if its NEWEST version carries that
    `template_id`, or — being version-less — its subject starts with one of
    the service's names. Active Word drafts instead use their ref/classification
    marker so an empty subject does not place them in Other. `OTHER_SERVICE_ID`
    is the literal negation of every named clause, so the buckets are
    complementary: no book can land in two or in none.
    Any `service_id` that is neither `OTHER_SERVICE_ID` nor
    a member of `SERVICE_IDS` matches nothing — `resolve_service` never
    returns such a value, so the SQL must not invent a match for it either.

    "Newest" means highest `version_no` (a correlated per-book subquery), NOT
    "any version" — `resolve_service` (via `BookRead.service_id`) only ever
    consults `versions[-1]`, the relationship's `order_by="version_no"` tail.
    Today no live book carries two distinct `template_id`s across its
    versions, so the two would agree either way — but matching "any version"
    would silently break the "exactly one bucket" guarantee the moment a book
    ever does acquire two differently-templated versions (it would be claimed
    by two named services and excluded from `other` simultaneously).

    `subject_prefixes()` is asserted wildcard-free in test_form_kind, so
    interpolating it into ILIKE cannot widen the match. Both the subject
    branch and the newest-version comparison are guarded with ``is_not(None)``:
    ILIKE/``==`` against a NULL value evaluates to SQL's UNKNOWN (not FALSE),
    which would otherwise make a subject-less, version-less book (or a
    versioned book whose newest version has a NULL `template_id`) vanish from
    every bucket instead of landing in `other`.
    """
    return services_clause((service_id,))


def services_clause(service_ids: Collection[str]) -> ColumnElement[bool]:
    """``OR`` of ``service_clause`` over ``service_ids``, one probe per branch.

    A user's denials name most services, so an ``or_`` of single clauses repeats
    the newest-version lookup dozens of times per Record. Every branch
    distributes over ``OR``; merge the template ids and prefixes instead.
    """
    wanted = set(service_ids)
    named = [service_id for service_id in SERVICE_IDS if service_id in wanted]
    clauses = [_named_services_clause(tuple(named))] if named else []
    if OTHER_SERVICE_ID in wanted:
        clauses.append(not_(_named_services_clause(SERVICE_IDS)))
    return or_(*clauses) if clauses else false()


@lru_cache(maxsize=256)
def _named_services_clause(service_ids: tuple[str, ...]) -> ColumnElement[bool]:
    """Named services only. Cached: an immutable expression over the static service
    table, with one entry per distinct denial set."""
    newest_template_id = (
        select(BookVersion.template_id)
        .where(BookVersion.book_id == Book.id)
        .order_by(BookVersion.version_no.desc())
        .limit(1)
        .correlate(Book)
        .scalar_subquery()
    )
    template_ids = [t for service_id in service_ids for t in service_template_ids(service_id)]
    prefixes = [p for service_id in service_ids for p in subject_prefixes(service_id)]
    word_draft = _active_word_draft_clause()
    is_report = Book.ref_number.like("REPORT-%")
    # coalesce keeps a missing or NULL template a plain FALSE, so ``other`` can negate it.
    branches: list[ColumnElement[bool]] = [func.coalesce(newest_template_id, "").in_(template_ids)]
    if "Report" in service_ids:
        branches.append(and_(word_draft, is_report))
    if "General Book" in service_ids:
        branches.append(and_(word_draft, not_(is_report), Book.classification_code.is_not(None)))
    branches.append(
        and_(
            Book.id.not_in(select(BookVersion.book_id).correlate(Book)),
            not_(word_draft),
            Book.subject.is_not(None),
            _HasPrefix(Book.subject, literal_column("|".join(prefixes))),
        )
    )
    return or_(*branches)


#: States an inmate_reporter's own draft/returned/rejected report stays
#: readable in — "awaiting_scan" is a real approval_state on other paths but
#: never reachable by this role's forms, so it (and anything else) is hidden.
_INMATE_REPORTER_OWNER_ONLY_STATES: Final[tuple[str, ...]] = ("none", "returned", "rejected")
_INMATE_REPORTER_SHARED_STATES: Final[tuple[str, ...]] = ("pending", "approved")


def _original_creator_subquery() -> Any:
    """Correlated scalar subquery mirroring
    ``included_papers_service.original_creator_user_id`` in SQL: the lowest
    ``version_no``'s ``created_by_user_id`` for the correlated ``Book``."""
    return (
        select(BookVersion.created_by_user_id)
        .where(BookVersion.book_id == Book.id)
        .order_by(BookVersion.version_no.asc())
        .limit(1)
        .scalar_subquery()
    )


def _inmate_reporter_visibility_clause(user: User) -> ColumnElement[bool]:
    """SQL: Report books are private; violation visibility retains its old rules."""
    report_clause = and_(Book.category_id == "GS", Book.ref_number.like("REPORT-%"))
    report_owner = or_(
        _original_creator_subquery() == user.id,
        Book.submitted_by_user_id == user.id,
    )
    return and_(
        Book.deleted_at.is_(None),
        Book.voided_at.is_(None),
        or_(
            and_(
                report_clause,
                Book.approval_state.in_(
                    (*_INMATE_REPORTER_OWNER_ONLY_STATES, *_INMATE_REPORTER_SHARED_STATES)
                ),
                report_owner,
            ),
            and_(
                not_(report_clause),
                or_(
                    Book.approval_state.in_(_INMATE_REPORTER_SHARED_STATES),
                    and_(
                        Book.approval_state.in_(_INMATE_REPORTER_OWNER_ONLY_STATES),
                        _original_creator_subquery() == user.id,
                    ),
                ),
            ),
        ),
    )


def _inmate_reporter_book_visible(book: Book, user_id: int) -> bool:
    """Python-side mirror of ``_inmate_reporter_visibility_clause``."""
    if book.deleted_at is not None or book.voided_at is not None:
        return False
    is_report = book.category_id == "GS" and book.ref_number.startswith("REPORT-")
    if is_report:
        if book.approval_state not in (
            *_INMATE_REPORTER_OWNER_ONLY_STATES,
            *_INMATE_REPORTER_SHARED_STATES,
        ):
            return False
        from app.services import included_papers_service

        creator_id = included_papers_service.original_creator_user_id(book)
        return (creator_id if creator_id is not None else book.submitted_by_user_id) == user_id
    if book.approval_state in _INMATE_REPORTER_SHARED_STATES:
        return True
    if book.approval_state in _INMATE_REPORTER_OWNER_ONLY_STATES:
        from app.services import included_papers_service

        return included_papers_service.original_creator_user_id(book) == user_id
    return False


#: States in which a filed vehicle paper by anyone is shared with every fleet reporter.
_FLEET_SHARED_STATES: Final[tuple[str, ...]] = ("pending", "approved")


def _fleet_reporter_author_clause() -> ColumnElement[bool]:
    """SQL: the correlated Book's author — original version creator, else the
    Book's creator (a Word draft has no version yet)."""
    original_creator = (
        select(BookVersion.created_by_user_id)
        .where(BookVersion.book_id == Book.id)
        .order_by(BookVersion.version_no.asc())
        .limit(1)
        .correlate(Book)
        .scalar_subquery()
    )
    return func.coalesce(original_creator, Book.created_by_user_id)


def _fleet_reporter_visibility_clause(user: User) -> ColumnElement[bool]:
    """SQL: a fleet reporter opens their own papers in every state, and filed,
    final vehicle papers by anyone. Python mirror: ``_fleet_reporter_book_visible``.

    A vehicle paper is filed and final when it is pending or approved, or when
    it is an unsubmitted ``auto`` letter (filed on generation) by an author
    whose papers do not go through the line-manager chain. Another fleet
    reporter's draft, returned or rejected paper stays private, and so does
    every General Book or Report not authored by the caller.
    """
    author = _fleet_reporter_author_clause()
    newest_template_id = (
        select(BookVersion.template_id)
        .where(BookVersion.book_id == Book.id)
        .order_by(BookVersion.version_no.desc())
        .limit(1)
        .correlate(Book)
        .scalar_subquery()
    )
    chain_author = exists(
        select(User.id)
        .where(User.id == author, User.role.in_(sorted(LINE_MANAGER_ROLES)))
        .correlate(Book)
    )
    filed_vehicle_paper = and_(
        newest_template_id.is_not(None),
        newest_template_id.in_(sorted(VEHICLE_LETTER_FORMS)),
        or_(
            Book.approval_state.in_(_FLEET_SHARED_STATES),
            and_(
                Book.approval_state == "none",
                Book.submitted_by_user_id.is_(None),
                not_(chain_author),
            ),
        ),
    )
    return and_(
        Book.deleted_at.is_(None),
        Book.voided_at.is_(None),
        or_(author == user.id, filed_vehicle_paper),
    )


def _fleet_reporter_book_visible(db: Session, book: Book, user_id: int) -> bool:
    """Python-side mirror of ``_fleet_reporter_visibility_clause``."""
    from app.services import included_papers_service

    if book.deleted_at is not None or book.voided_at is not None:
        return False
    author_id = included_papers_service.original_creator_user_id(book)
    if author_id is None:
        author_id = book.created_by_user_id
    if author_id is not None and author_id == user_id:
        return True
    newest = book.versions[-1] if book.versions else None
    if newest is None or newest.template_id not in VEHICLE_LETTER_FORMS:
        return False
    if book.approval_state in _FLEET_SHARED_STATES:
        return True
    if book.approval_state != "none" or book.submitted_by_user_id is not None:
        return False
    author = db.get(User, author_id) if author_id is not None else None
    return author is None or author.role not in LINE_MANAGER_ROLES


def _scoped_visibility_clause(user: User) -> ColumnElement[bool]:
    """SQL record matrix of the caller's scoped role; an unknown one sees nothing."""
    if user.role == INMATE_REPORTER_ROLE:
        return _inmate_reporter_visibility_clause(user)
    if user.role == FLEET_REPORTER_ROLE:
        return _fleet_reporter_visibility_clause(user)
    return false()


def _scoped_book_visible(db: Session, book: Book, user: User) -> bool:
    """Python mirror of ``_scoped_visibility_clause``."""
    if user.role == INMATE_REPORTER_ROLE:
        return _inmate_reporter_book_visible(book, user.id)
    if user.role == FLEET_REPORTER_ROLE:
        if not _fleet_reporter_book_visible(db, book, user.id):
            return False
        # The SQL side ANDs the denied record types (``_record_type_clause``).
        try:
            assert_record_type_visible(db, user, book)
        except AppError as exc:
            if exc.code != "RECORD_TYPE_FORBIDDEN":
                raise
            return False
        return True
    return False


@lru_cache(maxsize=256)
def _stray_record_clause() -> ColumnElement[bool]:
    """SQL mirror of ``record_categories.is_stray_record`` for the correlated Book."""
    services_by_filing: dict[str, list[str]] = {}
    for service_id in SERVICE_IDS:
        services_by_filing.setdefault(service_filing_category(service_id), []).append(service_id)
    classification_codes = [classification.code for classification in CLASSIFICATIONS]
    return or_(
        *[
            and_(
                Book.category_id.is_not(None),
                Book.category_id.not_in(sorted([*classification_codes, filing_category])),
                services_clause(service_ids),
            )
            for filing_category, service_ids in sorted(services_by_filing.items())
        ]
    )


def record_services_clause(service_ids: Collection[str]) -> ColumnElement[bool]:
    """SQL mirror of ``record_categories.record_services``: the correlated Book
    answers to the ``books.servicerecords.*`` gate of any of ``service_ids``."""
    if OTHER_SERVICE_ID in service_ids:
        return or_(services_clause(service_ids), _stray_record_clause())
    return services_clause(service_ids)


def _stored_category_in_clause(code_set: set[str]) -> ColumnElement[bool]:
    """SQL: the correlated Book's stored ``category_id`` maps into ``code_set``."""
    classification_codes = {classification.code for classification in CLASSIFICATIONS}
    stored_ids = (classification_codes & code_set) | {
        category_id
        for category_id, code in LEGACY_CATEGORY_RECORD_CATEGORY.items()
        if code in code_set
    }
    stored: ColumnElement[bool] = Book.category_id.in_(sorted(stored_ids))
    if "15/1" in code_set:
        known_ids = classification_codes | set(LEGACY_CATEGORY_RECORD_CATEGORY)
        stored = or_(
            stored,
            Book.category_id.is_(None),
            Book.category_id.not_in(sorted(known_ids)),
        )
    return stored


def record_category_in_clause(codes: Collection[str]) -> ColumnElement[bool]:
    """SQL mirror of ``record_categories.record_category`` for the correlated Book."""
    if not codes:
        return false()
    code_set = set(codes)
    unclassified = or_(
        services_clause([s for s, code in SERVICE_RECORD_CATEGORY.items() if code in code_set]),
        and_(service_clause(OTHER_SERVICE_ID), _stored_category_in_clause(code_set)),
    )
    return or_(
        and_(
            Book.classification_code.is_not(None),
            Book.classification_code.in_(sorted(code_set)),
            not_(services_clause(UNCATEGORIZED_SERVICES)),
        ),
        and_(Book.classification_code.is_(None), unclassified),
    )


def record_gate_category_in_clause(codes: Collection[str]) -> ColumnElement[bool]:
    """SQL mirror of ``record_categories.record_gate_categories``: one of the
    correlated Book's gate categories is in ``codes``."""
    if not codes:
        return false()
    code_set = set(codes)
    live_categories = {service_filing_category(service_id) for service_id in SERVICE_IDS}
    classification_codes = {classification.code for classification in CLASSIFICATIONS}
    retired = and_(
        Book.category_id.is_not(None),
        Book.category_id.not_in(sorted(classification_codes | live_categories)),
    )
    return or_(
        record_category_in_clause(code_set),
        and_(
            retired,
            _stored_category_in_clause(code_set),
            not_(services_clause(UNCATEGORIZED_SERVICES)),
        ),
    )


def active_recipient_clause(user_id: int) -> ColumnElement[bool]:
    """SQL: ``user_id`` holds an active direct send of the correlated ``Book``."""
    return exists(
        select(BookRecipient.id)
        .where(
            BookRecipient.book_id == Book.id,
            BookRecipient.user_id == user_id,
            BookRecipient.revoked_at.is_(None),
        )
        # Never correlate the recipients table: callers may join it outside.
        .correlate_except(BookRecipient)
    )


def is_active_recipient(db: Session, user_id: int, book_id: int) -> bool:
    return (
        db.scalar(
            select(BookRecipient.id)
            .where(
                BookRecipient.book_id == book_id,
                BookRecipient.user_id == user_id,
                BookRecipient.revoked_at.is_(None),
            )
            .limit(1)
        )
        is not None
    )


def _confidentiality_clause(
    db: Session, user: User, type_ok: ColumnElement[bool]
) -> ColumnElement[bool]:
    """SQL: which records a non-admin may open, given ``type_ok`` (the existing
    record-type rules). Python mirror: ``_confidentiality_allows``."""
    level = Book.confidentiality
    creator = Book.created_by_user_id == user.id
    if is_scoped_role(user):
        return and_(
            type_ok,
            or_(level == "general", and_(level.in_(("personal", "directed")), creator)),
        )
    recipient = active_recipient_clause(user.id)
    # ``type_ok`` is the expensive part, so it appears once.
    typed = ["general"]
    if perm_service.has_capability(db, user, "books.secret"):
        typed.append("secret")
    return or_(
        and_(level.in_(typed), or_(type_ok, recipient)),
        and_(level == "personal", creator),
        and_(level == "directed", or_(creator, recipient)),
    )


def _confidentiality_allows(
    db: Session, user: User, book: Book, *, existing: bool, write: bool = False
) -> bool:
    """Python mirror of ``_confidentiality_clause``. ``existing`` is the
    pre-confidentiality verdict (paper access + record type [+ reporter matrix])."""
    if user.role == ADMIN_ROLE:
        return existing
    level = book.confidentiality
    creator = book.created_by_user_id is not None and book.created_by_user_id == user.id
    if is_scoped_role(user):
        return existing and (level == "general" or (level in ("personal", "directed") and creator))
    if level == "personal":
        return creator
    if level == "directed":
        return creator or (not write and is_active_recipient(db, user.id, book.id))
    if level == "secret" and not perm_service.has_capability(db, user, "books.secret"):
        return False
    return existing or (not write and is_active_recipient(db, user.id, book.id))


def _hidden_by_confidentiality(user: User, book: Book, *, existing: bool) -> bool:
    """A denied open that must look like a missing record (404, not 403)."""
    return existing or (book.confidentiality != "general" and user.role != ADMIN_ROLE)


def _record_type_clause(db: Session, user: User) -> ColumnElement[bool] | None:
    """SQL: denied services/categories and the inmate-reporter matrix.
    ``None`` when nothing is hidden by record type."""
    denied_services, denied_categories = perm_service.denied_record_types(db, user)
    clauses: list[ColumnElement[bool]] = []
    if denied_categories:
        clauses.append(not_(_category_gate_hidden_clause(user, denied_categories)))
    if denied_services:
        clauses.append(not_(record_services_clause(denied_services)))
    if is_scoped_role(user):
        clauses.append(_scoped_visibility_clause(user))
    return and_(*clauses) if clauses else None


def _category_gate_hidden_clause(user: User, denied_categories: set[str]) -> ColumnElement[bool]:
    """SQL: the correlated Book is hidden by a denied record category. A General
    Book never is from the person who wrote it. Python mirror:
    ``assert_record_type_visible``."""
    # Null-safe: a Book without a creator is nobody's own, not unknown.
    own_general_book = and_(
        Book.created_by_user_id.is_not_distinct_from(user.id), service_clause("General Book")
    )
    return and_(record_gate_category_in_clause(denied_categories), not_(own_general_book))


def user_visibility_clause(db: Session, user: User) -> ColumnElement[bool] | None:
    """SQL clause for the records ``user`` may open: denied services/categories,
    the inmate-reporter matrix, and the record level (``_confidentiality_clause``).
    ``None`` only for an admin with nothing denied."""
    if own_papers_only(db, user):
        return _confidentiality_clause(db, user, _paper_access_clause(db, user))
    return record_policy_clause(db, user)


def record_policy_clause(db: Session, user: User) -> ColumnElement[bool] | None:
    """SQL: the record type and level rules alone, whatever page the user has.

    For a surface with its own capability and its own claim to the row, such as a
    person's own email. ``None`` only for an admin with nothing denied."""
    type_ok = _record_type_clause(db, user)
    if user.role == ADMIN_ROLE:
        return type_ok
    return _confidentiality_clause(db, user, type_ok if type_ok is not None else true())


def own_papers_only(db: Session, user: User) -> bool:
    """Books Ledger without Records: only papers written by, sent to or assigned
    to the user. With neither, the routes are closed (``require_paper_access``)."""
    return (
        not is_scoped_role(user)
        and not perm_service.has_capability(db, user, "books.view")
        and perm_service.has_capability(db, user, "books.ledger")
    )


def _paper_access_clause(db: Session, user: User) -> ColumnElement[bool]:
    """SQL: the Records open to ``user`` before the record level and direct sends.

    ``books.view`` opens the register; Books Ledger alone opens only what the
    user wrote. Denied record types stay hidden either way, except that a category
    never hides the General Books the user wrote. Python mirror:
    ``_has_paper_access`` with ``assert_record_type_visible``."""
    record_types = _record_type_clause(db, user)
    type_ok = record_types if record_types is not None else true()
    if is_scoped_role(user) or perm_service.has_capability(db, user, "books.view"):
        return type_ok
    if perm_service.has_capability(db, user, "books.ledger"):
        return and_(Book.created_by_user_id == user.id, type_ok)
    return false()


def _has_paper_access(db: Session, user: User, book: Book) -> bool:
    """Python mirror of ``_paper_access_clause``, without the record types."""
    return perm_service.has_capability(db, user, "books.view") or (
        not is_scoped_role(user)
        and book.created_by_user_id == user.id
        and perm_service.has_capability(db, user, "books.ledger")
    )


def full_read_access_clause(db: Session, user: User) -> ColumnElement[bool]:
    """SQL mirror of ``resolve_book_read_access`` granting every revision.

    A direct send still opens a general Record without ``books.view``.
    Deleted Records and revision-scoped access are the caller's to add.
    """
    if is_scoped_role(user) and not perm_service.has_capability(db, user, "books.view"):
        # A scoped role is never a send recipient: without books.view it reads nothing.
        return false()
    if user.role == FLEET_REPORTER_ROLE:
        # The record-type denials AND the fleet matrix (``_record_type_clause``),
        # as the Python mirror ``_scoped_book_visible`` applies them.
        fleet_types = _record_type_clause(db, user)
        assert fleet_types is not None  # always carries the scoped matrix
        return _confidentiality_clause(db, user, fleet_types)
    if is_scoped_role(user):
        return _confidentiality_clause(db, user, _scoped_visibility_clause(user))
    type_ok = _paper_access_clause(db, user)
    if user.role == ADMIN_ROLE:
        return type_ok
    return _confidentiality_clause(db, user, type_ok)


def document_visibility_clause(db: Session, user: User) -> ColumnElement[bool] | None:
    """Hide Documents whose service or owning submission category is denied, or
    whose owning record's level hides it (a direct send re-opens it)."""
    denied_services, denied_categories = perm_service.denied_record_types(db, user)
    clauses: list[ColumnElement[bool]] = []
    if denied_services:
        denied_template_ids = {
            template_id
            for service_id in denied_services
            if service_id != OTHER_SERVICE_ID
            for template_id in service_template_ids(service_id)
        }
        if denied_template_ids:
            clauses.append(Document.template_id.not_in(sorted(denied_template_ids)))
        if OTHER_SERVICE_ID in denied_services:
            named_template_ids = {
                template_id
                for service_id in SERVICE_IDS
                for template_id in service_template_ids(service_id)
            }
            clauses.append(Document.template_id.in_(sorted(named_template_ids)))
    # Stray records answer to Other, but their documents carry a named template.
    linked_hidden: list[ColumnElement[bool]] = []
    if OTHER_SERVICE_ID in denied_services:
        linked_hidden.append(_stray_record_clause())
    if denied_categories:
        linked_hidden.append(_category_gate_hidden_clause(user, denied_categories))
    if linked_hidden:
        linked_document = aliased(Document)
        linked_to_hidden_record = exists(
            select(BookVersion.id)
            .select_from(BookVersion)
            .join(Book, Book.id == BookVersion.book_id)
            .join(linked_document, linked_document.id == BookVersion.document_id)
            .where(
                or_(*linked_hidden),
                or_(
                    linked_document.id == Document.id,
                    and_(
                        Document.role == "companion",
                        linked_document.role == "primary",
                        linked_document.submission_id == Document.submission_id,
                    ),
                ),
            )
            .correlate(Document)
        )
        clauses.append(not_(linked_to_hidden_record))
    if is_scoped_role(user):
        current_version_id = (
            select(BookVersion.id)
            .where(BookVersion.book_id == Book.id)
            .order_by(BookVersion.version_no.desc())
            .limit(1)
            .scalar_subquery()
        )
        linked_current_visible = exists(
            select(BookVersion.id)
            .select_from(BookVersion)
            .join(Book, Book.id == BookVersion.book_id)
            .where(
                BookVersion.document_id == Document.id,
                BookVersion.id == current_version_id,
                _scoped_visibility_clause(user),
            )
            .correlate(Document)
        )
        clauses.append(linked_current_visible)
    type_ok = and_(*clauses) if clauses else None
    if user.role == ADMIN_ROLE:
        return type_ok
    # The type rules above cover a register reader; Books Ledger alone is held to
    # the papers it may open, whichever document leads there.
    own_only = own_papers_only(db, user)
    # A Record without a creator compares as NULL, which must read as "not theirs".
    level_ok = func.coalesce(
        _confidentiality_clause(db, user, _paper_access_clause(db, user) if own_only else true()),
        false(),
    )
    owner_document = aliased(Document)

    def owning_book_matches(condition: ColumnElement[bool]) -> ColumnElement[bool]:
        return exists(
            select(BookVersion.id)
            .select_from(BookVersion)
            .join(Book, Book.id == BookVersion.book_id)
            .join(owner_document, owner_document.id == BookVersion.document_id)
            .where(
                condition,
                or_(
                    owner_document.id == Document.id,
                    and_(
                        Document.role == "companion",
                        owner_document.role == "primary",
                        owner_document.submission_id == Document.submission_id,
                    ),
                ),
            )
            .correlate(Document)
        )

    not_hidden = not_(owning_book_matches(not_(level_ok)))
    visible = not_hidden if type_ok is None else and_(type_ok, not_hidden)
    if own_only:
        visible = and_(
            visible, or_(owning_book_matches(true()), Document.created_by_user_id == user.id)
        )
    if is_scoped_role(user):
        return visible
    received = owning_book_matches(and_(active_recipient_clause(user.id), level_ok))
    return or_(visible, received)


def require_record_type_access(
    db: Session,
    user: User,
    *,
    category_id: str | None = None,
    service_id: str | None = None,
    classification_code: str | None = None,
    own: bool = True,
) -> None:
    """Require the user's effective dynamic caps for a record type.

    A General Book the person writes answers to its write category, not to what
    they may read in Records. ``own=False`` is reading an unfiled one that someone
    else generated, which answers to the reading category."""
    if category_id is not None and db.get(BookCategory, category_id) is None:
        raise NotFoundError(
            "BOOK_CATEGORY_NOT_FOUND",
            f"Book category {category_id!r} does not exist",
            category_id=category_id,
        )
    caps = perm_service.effective_caps(db, user)
    gate_categories = record_gate_categories(
        service_id=service_id or OTHER_SERVICE_ID,
        classification_code=classification_code,
        category_id=category_id,
    )
    writes_general_book = own and service_id == "General Book"
    category_denied = not writes_general_book and any(
        f"books.category.{code}" not in caps for code in gate_categories
    )
    service_denied = service_id is not None and any(
        f"books.service.{gate}" not in caps
        for gate in record_services(service_id=service_id, category_id=category_id)
    )
    # Only a General Book is written under a chosen classification.
    write_denied = (
        service_id == "General Book"
        and classification_code is not None
        and f"{WRITE_CATEGORY_CAP_PREFIX}{classification_code}" not in caps
    )
    if category_denied or service_denied or write_denied:
        raise AppError(
            "RECORD_TYPE_FORBIDDEN",
            "You don't have access to this record type.",
            http_status=403,
        )


def require_write_category(
    db: Session, user: User, row: Book, *, service_id: str | None = None
) -> None:
    """Refuse rewriting a General Book in a category the user may not write in.

    A revision keeps the Record's own classification, whatever the request says;
    without one it is listed, and so written, under the General Book category.
    ``service_id`` is what the revision writes, which may turn a form into one."""
    code = row.classification_code or SERVICE_RECORD_CATEGORY["General Book"]
    if perm_service.has_capability(
        db, user, f"{WRITE_CATEGORY_CAP_PREFIX}{code}"
    ) or "General Book" not in (service_id, _record_service(db, row)):
        return
    raise AppError(
        "RECORD_TYPE_FORBIDDEN", "You don't have access to this record type.", http_status=403
    )


def _record_service(db: Session, row: Book) -> str:
    newest = max(row.versions, key=lambda version: version.version_no, default=None)
    draft_service = (
        word_draft_service(row.category_id, row.ref_number, row.classification_code)
        if newest is None
        else None
    )
    if draft_service is not None and has_active_edit_session(db, row.id):
        return draft_service
    return resolve_service(
        row.subject,
        newest.template_id if newest is not None else None,
        versioned=newest is not None,
    )


def assert_record_type_visible(db: Session, user: User, row: Book) -> None:
    """Raise the stable 403 when ``row`` belongs to a denied record type."""
    denied_services, denied_categories = perm_service.denied_record_types(db, user)
    if not denied_services and not denied_categories:
        return
    service_id = _record_service(db, row)
    gate_categories = record_gate_categories(
        service_id=service_id,
        classification_code=row.classification_code,
        category_id=row.category_id,
    )
    gate_services = record_services(service_id=service_id, category_id=row.category_id)
    if service_id == "General Book" and row.created_by_user_id == user.id:
        # Mirrors ``_category_gate_hidden_clause``.
        denied_categories = set()
    if not denied_categories.isdisjoint(gate_categories) or not denied_services.isdisjoint(
        gate_services
    ):
        raise AppError(
            "RECORD_TYPE_FORBIDDEN",
            "You don't have access to this record type.",
            http_status=403,
        )


class BookReadAccess(NamedTuple):
    full_access: bool
    allowed_version_ids: frozenset[int]
    selected_version_id: int | None


def resolve_book_read_access(
    db: Session,
    user: User,
    book: Book,
    *,
    version_id: int | None = None,
) -> BookReadAccess:
    """Resolve the exact readable revisions without granting record mutation authority."""
    if book.deleted_at is not None and not perm_service.has_capability(db, user, "users.manage"):
        raise NotFoundError("BOOK_NOT_FOUND", "Record not found")
    versions = sorted(book.versions, key=lambda version: version.version_no)
    ids = frozenset(version.id for version in versions)
    if version_id is not None and version_id not in ids:
        raise NotFoundError("VERSION_NOT_FOUND", "Revision not found")
    if is_scoped_role(user):
        # Scoped role: never full books.view semantics — current version
        # only, gated by the role's state/ownership matrix, never a
        # historical revision even when the current paper is shared. It is
        # never a send recipient, so a denied books.view hides every record.
        if not perm_service.has_capability(db, user, "books.view"):
            raise AppError(
                "FORBIDDEN",
                "Missing capability: books.view",
                http_status=403,
                details={"capability": "books.view"},
            )
        if not _scoped_book_visible(db, book, user) or not _confidentiality_allows(
            db, user, book, existing=True
        ):
            raise NotFoundError("BOOK_NOT_FOUND", "Record not found")
        current_id = versions[-1].id if versions else None
        if version_id is not None and version_id != current_id:
            raise AppError(
                "FORBIDDEN",
                "You do not have access to this revision.",
                http_status=403,
            )
        allowed_ids = frozenset({current_id}) if current_id is not None else frozenset()
        return BookReadAccess(True, allowed_ids, current_id)
    existing = _has_paper_access(db, user, book)
    record_type_error: AppError | None = None
    if existing:
        try:
            assert_record_type_visible(db, user, book)
        except AppError as exc:
            if exc.code != "RECORD_TYPE_FORBIDDEN":
                raise
            existing = False
            record_type_error = exc
    if _confidentiality_allows(db, user, book, existing=existing):
        return BookReadAccess(True, ids, version_id or (versions[-1].id if versions else None))
    level_hidden = _hidden_by_confidentiality(user, book, existing=existing)
    allowed = set(
        db.scalars(
            select(BookRevisionAccess.version_id)
            .join(BookVersion)
            .where(
                BookVersion.book_id == book.id,
                BookRevisionAccess.user_id == user.id,
                BookRevisionAccess.revoked_at.is_(None),
            )
        )
    )
    if versions and book.deleted_at is None and book.voided_at is None:
        current = versions[-1]
        if any(
            step.assignee_user_id == user.id
            and step.state == "pending"
            and step.kind in ("approver", "reviewer")
            for step in current.approval_steps
        ):
            allowed.add(current.id)
    if not allowed or (version_id is not None and version_id not in allowed):
        never_assigned = not (
            db.scalar(
                select(BookApprovalStep.id)
                .join(BookVersion)
                .where(BookVersion.book_id == book.id, BookApprovalStep.assignee_user_id == user.id)
                .limit(1)
            )
            is not None
            or db.scalar(
                select(BookRevisionAccess.id)
                .join(BookVersion)
                .where(BookVersion.book_id == book.id, BookRevisionAccess.user_id == user.id)
                .limit(1)
            )
            is not None
        )
        if level_hidden and never_assigned:
            raise NotFoundError("BOOK_NOT_FOUND", "Record not found")
        if record_type_error is not None and never_assigned:
            raise record_type_error
        raise AppError(
            "FORBIDDEN",
            "You do not have access to this revision.",
            http_status=403,
        )
    selected = version_id or next(
        version.id for version in reversed(versions) if version.id in allowed
    )
    return BookReadAccess(False, frozenset(allowed), selected)


def require_full_book_access(db: Session, user: User, row: Book, *, write: bool = False) -> None:
    """Require record access under its level; a direct send grants reads only.

    Never satisfied by an assignment.
    """
    has_view = _has_paper_access(db, user, row)
    record_type_error: AppError | None = None
    if has_view:
        try:
            assert_record_type_visible(db, user, row)
        except AppError as exc:
            if exc.code != "RECORD_TYPE_FORBIDDEN":
                raise
            record_type_error = exc
    reporter_hidden = is_scoped_role(user) and not _scoped_book_visible(db, row, user)
    existing = has_view and record_type_error is None and not reporter_hidden
    if _confidentiality_allows(db, user, row, existing=existing, write=write):
        return
    if _hidden_by_confidentiality(user, row, existing=existing):
        raise NotFoundError("BOOK_NOT_FOUND", "Record not found")
    if not has_view:
        raise AppError(
            "FORBIDDEN",
            "Missing capability: books.view",
            http_status=403,
            details={"capability": "books.view"},
        )
    if record_type_error is not None:
        raise record_type_error
    raise AppError(
        "FORBIDDEN",
        "You do not have access to this revision.",
        http_status=403,
    )


def require_confidentiality_clearance(db: Session, user: User, level: str) -> None:
    """Only Secret-cleared users may create a Secret record or relabel to Secret."""
    if level == "secret" and not perm_service.has_capability(db, user, "books.secret"):
        raise AppError(
            "SECRET_CLEARANCE_REQUIRED",
            "Secret clearance is required for Secret records.",
            http_status=403,
        )


def resolve_inmate_report_manager(db: Session) -> tuple[User, Manager]:
    """The one User + linked Manager pair ``inmate_reporter`` submissions
    route to (``settings.inmate_reporter_manager_user_id``, admin-only —
    Settings → Documents). Requires an active, linked User with
    ``books.approve`` mapped to exactly one active ``Manager`` row. Never
    falls back to ``is_default_manager`` or ``settings.default_manager_id`` —
    independent of the legacy manager-resolution chain. An eligible manager
    with no saved signature is fine; ordinary sign-time already blocks that.
    """
    from app.services import settings_service

    unavailable = AppError(
        "INMATE_REPORTER_MANAGER_UNAVAILABLE",
        "No inmate report approval manager is configured. Ask an "
        "administrator to set one in Settings.",
        http_status=409,
    )
    manager_user_id = settings_service.get_settings(db).inmate_reporter_manager_user_id
    if manager_user_id is None:
        raise unavailable
    user = db.get(User, manager_user_id)
    if user is None or user.status != "active":
        raise unavailable
    if not perm_service.has_capability(db, user, "books.approve"):
        raise unavailable
    if user.employee_id is not None and db.get(Employee, user.employee_id) is None:
        raise unavailable
    managers = list(
        db.scalars(select(Manager).where(Manager.user_id == user.id, Manager.active.is_(True)))
    )
    if len(managers) != 1:
        raise unavailable
    return user, managers[0]


def require_inmate_report_write_access(
    db: Session, user: User, book: Book, *, action: Literal["revise", "submit"]
) -> BookVersion:
    """Gate the reporter's own Inmate Violations or Word-authored Report."""
    from app.services import included_papers_service

    if user.employee_id is None:
        raise AppError(
            "INMATE_REPORTER_EMPLOYEE_REQUIRED",
            "Your account has no linked employee record yet.",
            http_status=409,
        )
    if book.deleted_at is not None or book.voided_at is not None:
        raise NotFoundError("BOOK_NOT_FOUND", "Record not found")
    version = _current_version(book)
    is_report = (
        book.category_id == "GS"
        and book.ref_number.startswith("REPORT-")
        and (version is None or version.template_id == "Report")
    )
    is_violation = (
        version is not None
        and version.template_id == "Inmate Conduct Violations"
        and not book.ref_number.startswith("REPORT-")
    )
    if not is_report and not is_violation:
        raise AppError(
            "INMATE_REPORTER_NOT_OWNER",
            "This record is not an inmate report.",
            http_status=403,
        )
    if included_papers_service.original_creator_user_id(book) != user.id:
        raise AppError(
            "INMATE_REPORTER_NOT_OWNER",
            "You are not the author of this record.",
            http_status=403,
        )
    allowed_states = ("none", "returned") if action == "revise" else ("none",)
    if book.approval_state not in allowed_states:
        raise AppError(
            "INMATE_REPORTER_STATE_LOCKED",
            "This record can no longer be edited.",
            http_status=409,
        )
    if version is None:
        raise AppError(
            "INMATE_REPORTER_NOT_OWNER", "This report has no finished version.", http_status=403
        )
    employee_numbers = [
        user.employee_id,
        *employee_service.former_ids_by_employee(db, [user.employee_id])[user.employee_id],
    ]
    if is_violation:
        stored_reporter_g = str((version.fields or {}).get("reporter_id") or "").strip().upper()
        if stored_reporter_g and stored_reporter_g not in employee_numbers:
            raise AppError(
                "INMATE_REPORTER_IDENTITY_CHANGED",
                "Your linked employee record changed since this draft was created.",
                http_status=409,
            )
    else:
        signer_employee_id = (version.fields or {}).get("signer_employee_id")
        if signer_employee_id not in employee_numbers:
            raise AppError(
                "INMATE_REPORTER_IDENTITY_CHANGED",
                "Your linked employee record changed since this Report was created.",
                http_status=409,
            )
        if action == "submit" and (
            not (version.fields or {}).get("signed") or version.status != "approved"
        ):
            raise AppError("SIGNATURE_REQUIRED", "A signed Report is required.", http_status=409)
    return version


def require_inmate_report_word_access(db: Session, user: User, book_id: int) -> Book:
    """Authorize Word actions on this reporter's own Report only."""
    row = get_book(db, book_id)
    if user.employee_id is None:
        raise AppError(
            "INMATE_REPORTER_EMPLOYEE_REQUIRED",
            "Your account has no linked employee record yet.",
            http_status=409,
        )
    if row.voided_at is not None:
        raise AppError(
            "INMATE_REPORTER_STATE_LOCKED",
            "This report can no longer be edited.",
            http_status=409,
        )
    if row.category_id != "GS" or not row.ref_number.startswith("REPORT-"):
        raise AppError("INMATE_REPORTER_NOT_OWNER", "This is not a Report.", http_status=403)
    if row.approval_state not in ("none", "returned"):
        raise AppError(
            "INMATE_REPORTER_STATE_LOCKED",
            "This report can no longer be edited.",
            http_status=409,
        )
    from app.services import included_papers_service

    creator_id = (
        included_papers_service.original_creator_user_id(row)
        if row.versions
        else row.submitted_by_user_id
    )
    session = db.query(BookEditSession).filter_by(book_id=book_id, state="active").one_or_none()
    if creator_id != user.id or (session is not None and session.user_id != user.id):
        raise AppError(
            "INMATE_REPORTER_NOT_OWNER", "You are not the author of this report.", http_status=403
        )
    if row.versions:
        require_inmate_report_write_access(db, user, row, action="revise")
    return row


#: Version templates a fleet reporter authors: General Books (rich editor or
#: Word), Word-authored Reports, and the fleet hub's vehicle papers.
_FLEET_AUTHORED_TEMPLATES: Final[frozenset[str]] = frozenset(
    {"General Book", "Report", *VEHICLE_LETTER_FORMS}
)
#: States in which a fleet reporter may revise or (re)submit their own paper.
_FLEET_WRITABLE_STATES: Final[tuple[str, ...]] = ("none", "returned")


def _scoped_error(code: str, message: str, http_status: int) -> AppError:
    return AppError(f"SCOPED_ROLE_{code}", message, http_status=http_status)


def require_fleet_write_access(
    db: Session, user: User, book: Book, *, action: Literal["revise", "submit"]
) -> BookVersion:
    """Gate a fleet reporter's write on their own unsubmitted or returned paper.

    The role holds no ``books.create``/``books.edit``; this is its only write
    authority. A Report must stay signed by the reporter's linked employee.
    """
    from app.services import included_papers_service

    if user.employee_id is None:
        raise _scoped_error(
            "EMPLOYEE_REQUIRED", "Your account has no linked employee record yet.", 409
        )
    if book.deleted_at is not None or book.voided_at is not None:
        raise NotFoundError("BOOK_NOT_FOUND", "Record not found")
    version = _current_version(book)
    if version is None:
        raise _scoped_error("NOT_OWNER", "This paper has no finished version.", 403)
    if version.template_id not in _FLEET_AUTHORED_TEMPLATES:
        raise _scoped_error("NOT_OWNER", "This role cannot write this record.", 403)
    if included_papers_service.original_creator_user_id(book) != user.id:
        raise _scoped_error("NOT_OWNER", "You are not the author of this record.", 403)
    if book.approval_state not in _FLEET_WRITABLE_STATES:
        raise _scoped_error("STATE_LOCKED", "This record can no longer be edited.", 409)
    if is_report(book):
        employee_numbers = [
            user.employee_id,
            *employee_service.former_ids_by_employee(db, [user.employee_id])[user.employee_id],
        ]
        if (version.fields or {}).get("signer_employee_id") not in employee_numbers:
            raise _scoped_error(
                "IDENTITY_CHANGED",
                "Your linked employee record changed since this Report was created.",
                409,
            )
        if action == "submit" and (
            not (version.fields or {}).get("signed") or version.status != "approved"
        ):
            raise AppError("SIGNATURE_REQUIRED", "A signed Report is required.", http_status=409)
    # Its own paper is still subject to its record-type, books.view and level
    # gates: what an admin hid from it is not writable either.
    resolve_book_read_access(db, user, book)
    return version


def require_fleet_word_access(db: Session, user: User, book_id: int) -> Book:
    """Authorize Word actions on a fleet reporter's own Report."""
    row = get_book(db, book_id)
    if user.employee_id is None:
        raise _scoped_error(
            "EMPLOYEE_REQUIRED", "Your account has no linked employee record yet.", 409
        )
    if row.voided_at is not None or row.approval_state not in _FLEET_WRITABLE_STATES:
        raise _scoped_error("STATE_LOCKED", "This record can no longer be edited.", 409)
    # Its General Books are rendered from fields (the vehicle services), and
    # approval re-renders their closing block for the chain's final signer. A
    # Word round-trip would drop those fields and keep the default manager
    # printed under the approver's signature, so only its Report opens in Word.
    if row.category_id != "GS" or not row.ref_number.startswith("REPORT-"):
        raise _scoped_error("NOT_OWNER", "Only a Report is edited in Word.", 403)
    from app.services import included_papers_service

    creator_id = (
        included_papers_service.original_creator_user_id(row)
        if row.versions
        else row.created_by_user_id
    )
    session = db.query(BookEditSession).filter_by(book_id=book_id, state="active").one_or_none()
    if creator_id != user.id or (session is not None and session.user_id != user.id):
        raise _scoped_error("NOT_OWNER", "You are not the author of this record.", 403)
    if row.versions:
        require_fleet_write_access(db, user, row, action="revise")
    else:
        resolve_book_read_access(db, user, row)
    return row


def require_scoped_word_access(db: Session, user: User, book_id: int) -> Book:
    """Word authority of a scoped role, which holds no ``books.edit``."""
    if user.role == FLEET_REPORTER_ROLE:
        return require_fleet_word_access(db, user, book_id)
    return require_inmate_report_word_access(db, user, book_id)


def may_author(db: Session, user: User, book: Book | None = None) -> bool:
    """``books.edit``, or a paper the user created, for a holder of ``books.author``
    or ``books.create``. Whoever may start a paper may finish it, unless an
    administrator denied ``books.author``.

    Without ``book``, whether the user may write papers at all. Record access is
    the caller's to check."""
    if perm_service.has_capability(db, user, "books.edit"):
        return True
    if book is not None and book.created_by_user_id != user.id:
        return False
    return perm_service.has_capability(db, user, "books.author") or (
        perm_service.has_capability(db, user, "books.create")
        and not perm_service.is_denied(db, user, "books.author")
    )


def require_author_access(db: Session, user: User, book: Book | None = None) -> None:
    """403 unless ``may_author``."""
    if not may_author(db, user, book):
        raise AppError(
            "FORBIDDEN",
            "Missing capability: books.edit",
            http_status=403,
            details={"capability": "books.edit"},
        )


def revision_token(book: Book) -> tuple[object, ...]:
    """What a revision starts from. A draft saved in place keeps its version and gets
    a new document, so both count."""
    latest = book.versions[-1] if book.versions else None
    return (
        book.approval_state,
        latest.id if latest is not None else None,
        latest.document_id if latest is not None else None,
        book.confidentiality,
        book.deleted_at,
        book.voided_at,
        list(book.merged_attachment_paths or []),
    )


def require_unchanged(db: Session, book: Book, started_from: tuple[object, ...]) -> None:
    """Take the write lock and refuse a revision whose paper moved on meanwhile.

    A revision reads the paper, then converts it, which takes seconds. A decision saved
    in between must not end up on a text nobody approved, and another save must not be
    lost. ``started_from`` is the paper's ``revision_token`` before the conversion."""
    begin_immediate_if_idle(db)
    db.refresh(book)
    db.expire(book, ["versions"])
    if book.versions:
        db.refresh(book.versions[-1])
    if revision_token(book) != started_from:
        raise AppError(
            "BOOK_CHANGED",
            "This record changed while it was being saved. Reload it and try again.",
            http_status=409,
        )


def edits_only_own_papers(db: Session, user: User) -> bool:
    """``books.author`` without ``books.edit``. Denying ``books.author`` to a role that
    starts with it takes editing away, never the rules that come with it."""
    return not perm_service.has_capability(db, user, "books.edit") and (
        perm_service.has_capability(db, user, "books.author")
        or "books.author" in default_caps_for_role(user.role)
    )


def signs_only_own_reports(db: Session, user: User) -> bool:
    """The user's Reports always carry their own name and signature: every scoped
    role, and anyone who writes only their own papers."""
    return (
        is_scoped_role(user)
        or edits_only_own_papers(db, user)
        or (not perm_service.has_capability(db, user, "books.edit") and may_author(db, user))
    )


def require_included_papers_access(db: Session, user: User) -> None:
    """Included papers belong to a paper's creator, but someone who edits only their
    own papers attaches files while writing: a later change would alter a paper that
    is already signed without a new approval."""
    if edits_only_own_papers(db, user):
        raise AppError(
            "FORBIDDEN",
            "Missing capability: books.edit",
            http_status=403,
            details={"capability": "books.edit"},
        )


def require_revise_access(
    db: Session, user: User, book: Book | None, *, service_id: str | None = None
) -> BookVersion | None:
    """Require revise authority; ``None`` skips only the non-reporter book check.

    ``service_id`` is the service the revision is written with, when it is known."""
    if user.role == INMATE_REPORTER_ROLE:
        if book is None:
            raise NotFoundError("BOOK_NOT_FOUND", "Record not found")
        return require_inmate_report_write_access(db, user, book, action="revise")
    if user.role == FLEET_REPORTER_ROLE:
        if book is None:
            raise NotFoundError("BOOK_NOT_FOUND", "Record not found")
        version = require_fleet_write_access(db, user, book, action="revise")
        require_write_category(db, user, book, service_id=service_id)
        return version
    require_author_access(db, user, book)
    if book is not None:
        require_full_book_access(db, user, book, write=True)
        require_write_category(db, user, book, service_id=service_id)
    return None


class ServiceCount(NamedTuple):
    """One rail entry's numbers. `states` maps approval_state → count."""

    service_id: str
    count: int  # type: ignore[assignment]  # shadows tuple.count; field name is the public API
    states: dict[str, int]


def _created_by_clause(user: User | None) -> ColumnElement[bool]:
    """Records created by the caller (immutable creator). No caller = no rows."""
    return false() if user is None else Book.created_by_user_id == user.id


InboxFilter = Literal["received", "done", "sent", "archived", "any"]

# Purpose words a desk search can name (Arabic + English labels).
_PURPOSE_WORDS: Final[dict[str, tuple[str, ...]]] = {
    "info": ("للاطلاع", "for information", "info"),
    "action": ("للتنفيذ", "for action", "action"),
    "reply": ("للإفادة", "for reply", "reply"),
    "circulate": ("للتعميم", "for circulation", "circulate"),
}
_CONFIDENTIALITY_RANK: Final[dict[str, int]] = {"secret": 3, "personal": 2, "directed": 1}


def _purposes_named(q: str) -> list[str]:
    from app.core.book_text import normalize_ar

    needle = normalize_ar(q.strip()).lower()
    return [
        purpose
        for purpose, words in _PURPOSE_WORDS.items()
        if any(needle in normalize_ar(word) for word in words)
    ]


def _my_send_rows(user: User, inbox: InboxFilter | None) -> Select[int]:
    """Correlated select over the caller's active sends of ``Book`` for ``inbox``."""
    if inbox == "sent":
        mine = BookRecipient.sent_by_user_id == user.id
    elif inbox is None or inbox == "any":
        mine = or_(BookRecipient.user_id == user.id, BookRecipient.sent_by_user_id == user.id)
    else:
        mine = BookRecipient.user_id == user.id
    return select(BookRecipient.id).where(
        BookRecipient.book_id == Book.id, BookRecipient.revoked_at.is_(None), mine
    )


def inbox_clause(user: User | None, inbox: InboxFilter) -> ColumnElement[bool]:
    """Caller-owned incoming states; archive takes precedence over done."""
    if user is None:
        return false()

    # Find candidate books from the caller's sends rather than probing each
    # record in the register. IN also deduplicates sends to multiple recipients.
    active = select(BookRecipient.book_id).where(BookRecipient.revoked_at.is_(None))
    if inbox == "sent":
        return Book.id.in_(active.where(BookRecipient.sent_by_user_id == user.id))
    if inbox == "any":
        return Book.id.in_(
            active.where(
                or_(BookRecipient.user_id == user.id, BookRecipient.sent_by_user_id == user.id)
            )
        )

    mine = active.where(BookRecipient.user_id == user.id)
    if inbox == "archived":
        # Legacy duplicates belong in Archive only after every live send is archived.
        return Book.id.in_(
            mine.where(BookRecipient.archived_at.is_not(None)).except_(
                mine.where(BookRecipient.archived_at.is_(None))
            )
        )
    unarchived = mine.where(BookRecipient.archived_at.is_(None))
    pending = unarchived.where(BookRecipient.done_at.is_(None))
    if inbox == "done":
        return Book.id.in_(unarchived.except_(pending))
    return Book.id.in_(pending)


def service_facets(
    db: Session,
    user: User | None = None,
    *,
    created_by_me: bool = False,
    inbox: InboxFilter | None = None,
) -> tuple[ServiceCount, list[ServiceCount]]:
    """Unpaginated counts for the Records rail and status spine."""
    latest = aliased(BookVersion)
    latest_id = (
        select(BookVersion.id)
        .where(BookVersion.book_id == Book.id)
        .order_by(BookVersion.version_no.desc())
        .limit(1)
        .correlate(Book)
        .scalar_subquery()
    )
    draft = _active_word_draft_clause()
    # Aggregate the resolver's inputs in SQL. A versioned book needs only its
    # newest template (which can be NULL); only imports and live Word drafts
    # need text/markers. Keep legacy case and whitespace handling in the resolver.
    stmt = (
        select(
            Book.approval_state,
            latest.id.is_not(None).label("versioned"),
            latest.template_id,
            case((latest.id.is_(None), Book.subject)).label("legacy_subject"),
            case((draft, Book.ref_number)).label("draft_ref"),
            case((draft, Book.classification_code)).label("draft_classification"),
            func.count(),
        )
        .select_from(Book)
        .outerjoin(latest, latest.id == latest_id)
        .where(Book.deleted_at.is_(None))
        .group_by(
            Book.approval_state,
            "versioned",
            latest.template_id,
            "legacy_subject",
            "draft_ref",
            "draft_classification",
        )
    )
    if user is not None:
        visibility = user_visibility_clause(db, user)
        if visibility is not None:
            stmt = stmt.where(visibility)
    if created_by_me:
        stmt = stmt.where(_created_by_clause(user))
    if inbox is not None:
        stmt = stmt.where(inbox_clause(user, inbox))

    all_states: Counter[str] = Counter()
    per_service: dict[str, Counter[str]] = defaultdict(Counter)
    for row in db.execute(stmt):
        # SQLAlchemy types a seven-expression SELECT as a variadic object row.
        state, versioned, template_id, subject, draft_ref, classification, n = cast(
            tuple[str, bool, str | None, str | None, str | None, str | None, int], row._tuple()
        )
        draft_service = (
            word_draft_service("GS", draft_ref, classification) if draft_ref is not None else None
        )
        service_id = draft_service or resolve_service(subject, template_id, versioned=versioned)
        state = state or "none"
        all_states[state] += n
        per_service[service_id][state] += n

    ordered = [*SERVICE_IDS, OTHER_SERVICE_ID]
    services = [
        ServiceCount(sid, sum(per_service[sid].values()), dict(per_service[sid]))
        for sid in ordered
        if sid in per_service
    ]
    all_records = ServiceCount("all", sum(all_states.values()), dict(all_states))
    return all_records, services


def _book_search_clause(user: User | None, q: str) -> ColumnElement[bool]:
    needle = f"%{q.strip()}%"
    branches: list[ColumnElement[bool]] = [
        Book.subject.ilike(needle),
        Book.ref_number.ilike(needle),
        # The employee this record is about: G-number, snapshot and live names.
        Book.employee_id.ilike(needle),
        Book.employee_name_snapshot.ilike(needle),
        Book.employee_id.in_(
            select(Employee.id).where(
                or_(Employee.name_en.ilike(needle), Employee.name_ar.ilike(needle))
            )
        ),
    ]
    if user is not None:
        # Search only the caller's own routing notes, purposes and counterparties.
        people = (
            select(User.id)
            .outerjoin(Employee, User.employee_id == Employee.id)
            .where(
                or_(
                    User.display_name.ilike(needle),
                    Employee.name_en.ilike(needle),
                    Employee.name_ar.ilike(needle),
                )
            )
        )
        sends = _my_send_rows(user, "any").correlate_except(BookRecipient)
        send_match = [
            BookRecipient.note.ilike(needle),
            BookRecipient.sent_by_user_id.in_(people),
            BookRecipient.user_id.in_(people),
        ]
        if purposes := _purposes_named(q):
            send_match.append(BookRecipient.purpose.in_(purposes))
        branches += [exists(sends.where(or_(*send_match))), Book.created_by_user_id.in_(people)]
    return or_(*branches)


def list_books(
    db: Session,
    *,
    user: User | None = None,
    category_id: str | Collection[str] | None = None,
    service_id: str | None = None,
    direction: str | None = None,
    approval_state: str | None = None,
    q: str | None = None,
    from_date: datetime | None = None,
    to_date: date | None = None,
    limit: int = LIST_DEFAULT_LIMIT,
    offset: int = 0,
    include_deleted: bool = False,
    created_by_me: bool = False,
    drafts: bool = False,
    inbox: InboxFilter | None = None,
    folder_id: int | None = None,
    sort: str = "-date",
) -> tuple[list[Book], int, dict[int, str]]:
    """Paginated list with optional filters.

    Returns ``(rows, total, snippet_map)`` with FTS snippets only for body
    matches on the authorized page, not for other matches in ``total``.
    """
    limit = max(1, min(limit, LIST_MAX_LIMIT))
    offset = max(0, offset)

    stmt = select(Book)

    if user is not None:
        visibility = user_visibility_clause(db, user)
        if visibility is not None:
            stmt = stmt.where(visibility)
    if not include_deleted:
        stmt = stmt.where(Book.deleted_at.is_(None))

    if folder_id is not None:
        from app.services import book_folder_service

        if user is None:
            raise NotFoundError("FOLDER_NOT_FOUND", "Folder not found")
        book_folder_service.get_folder(db, user, folder_id)
        filed = select(BookFolderItem.book_id).where(BookFolderItem.folder_id == folder_id)
        stmt = stmt.where(Book.id.in_(filed))

    if created_by_me:
        stmt = stmt.where(_created_by_clause(user))

    if drafts:
        stmt = stmt.where(Book.voided_at.is_(None), ~Book.versions.any())

    if inbox is not None:
        stmt = stmt.where(inbox_clause(user, inbox))

    if category_id is not None:
        category_ids = {category_id} if isinstance(category_id, str) else set(category_id)
        if category_ids:
            category_clauses: list[ColumnElement[bool]] = [
                Book.category_id.in_(sorted(category_ids))
            ]
            classified = {cid for cid in category_ids if get_classification(cid) is not None}
            if classified:
                category_clauses.append(record_category_in_clause(classified))
            stmt = stmt.where(or_(*category_clauses))

    if service_id is not None:
        stmt = stmt.where(service_clause(service_id))

    if direction is not None:
        stmt = stmt.where(Book.direction == direction)

    if approval_state is not None:
        stmt = stmt.where(Book.approval_state == approval_state)

    if from_date is not None:
        stmt = stmt.where(Book.created_at >= from_date)

    if to_date is not None:
        # ``to_date`` is a calendar day; include the whole day by using an
        # exclusive upper bound at the start of the next day (a plain
        # ``created_at <= to_date`` coerces to midnight and drops same-day rows).
        upper = datetime.combine(to_date, datetime.min.time()) + timedelta(days=1)
        stmt = stmt.where(Book.created_at < upper)

    # Inbox scopes order by when the book reached (or left) the caller, which is
    # the date the desk shows; other lists keep the record's creation time.
    when: Any = Book.created_at
    if inbox is not None and user is not None:
        last_send = (
            _my_send_rows(user, inbox)
            .with_only_columns(func.max(BookRecipient.created_at))
            .correlate_except(BookRecipient)
            .scalar_subquery()
        )
        when = func.coalesce(last_send, Book.created_at)
    key = sort.removeprefix("-")
    sort_column: Any = when
    if key == "ref":
        sort_column = Book.ref_number
    elif key == "subject":
        sort_column = Book.subject
    elif key == "confidentiality":
        sort_column = case(_CONFIDENTIALITY_RANK, value=Book.confidentiality, else_=0)
    elif key == "purpose" and user is not None:
        sort_column = (
            _my_send_rows(user, inbox)
            .with_only_columns(
                case(
                    {"action": 0, "reply": 1, "info": 2, "circulate": 3},
                    value=BookRecipient.purpose,
                    else_=4,
                )
            )
            .order_by(BookRecipient.created_at.desc(), BookRecipient.id.desc())
            .limit(1)
            .correlate_except(BookRecipient)
            .scalar_subquery()
        )
        sort_column = func.coalesce(sort_column, 4)
    elif key == "status" and user is not None:
        status = (
            select(
                case(
                    (BookRecipient.archived_at.is_not(None), 3),
                    (BookRecipient.done_at.is_not(None), 2),
                    (record_read_at_expr().is_not(None), 1),
                    else_=0,
                )
            )
            .where(
                BookRecipient.book_id == Book.id,
                BookRecipient.user_id == user.id,
                BookRecipient.revoked_at.is_(None),
            )
            .order_by(BookRecipient.created_at.desc(), BookRecipient.id.desc())
            .limit(1)
            .correlate_except(BookRecipient)
            .scalar_subquery()
        )
        sort_column = func.coalesce(status, 4)
    order: list[Any] = [sort_column.desc() if sort.startswith("-") else sort_column.asc()]
    if sort_column is not when:
        order.append(when.desc())
    order.append(Book.id.desc())

    def read_page(filtered: Select[Book]) -> tuple[list[Book], int]:
        count = db.execute(
            filtered.with_only_columns(func.count(), maintain_column_froms=True)
        ).scalar_one()
        if offset >= count:
            return [], count
        page = (
            filtered.options(
                defer(Book.search_text),
                selectinload(Book.category),
                selectinload(Book.approval_steps),
                selectinload(Book.versions).selectinload(BookVersion.approval_steps),
            )
            .order_by(*order)
            .limit(limit)
            .offset(offset)
        )
        return list(db.scalars(page)), count

    if q:
        fields = _book_search_clause(user, q)
        matches = fts_query_books(q)
        if matches is not None:
            try:
                rows, total = read_page(stmt.where(or_(Book.id.in_(matches), fields)))
                return rows, total, page_snippets(db, matches, rows)
            except DatabaseError:
                # A missing/broken index must not take ordinary field search down.
                log.warning("books FTS search failed; falling back to field search", exc_info=True)
        stmt = stmt.where(fields)

    rows, total = read_page(stmt)
    return rows, total, {}


def get_book(
    db: Session,
    book_id: int,
    *,
    include_deleted: bool = False,
) -> Book:
    """Raise ``NotFoundError`` if the book is absent or soft-deleted."""
    row = db.get(Book, book_id)
    if row is None:
        raise NotFoundError("BOOK_NOT_FOUND", f"Book {book_id} does not exist", id=book_id)
    if not include_deleted and row.deleted_at is not None:
        raise NotFoundError("BOOK_NOT_FOUND", f"Book {book_id} has been deleted", id=book_id)
    return row


def _reload_book(db: Session, book_id: int) -> Book:
    """The book as saved now. A session keeps the rows it read before a slow step or a
    wait, and saving from those would undo what another person did in between."""
    row = db.scalar(
        select(Book)
        .options(selectinload(Book.versions).selectinload(BookVersion.approval_steps))
        .where(Book.id == book_id, Book.deleted_at.is_(None))
        .execution_options(populate_existing=True)
    )
    if row is None:
        raise NotFoundError("BOOK_NOT_FOUND", f"Book {book_id} does not exist", id=book_id)
    return row


def get_book_by_ref(db: Session, ref_number: str) -> Book:
    """Resolve a book by its exact (case-insensitive) ``ref_number``.

    Backs the smart-link book-chip deep-link: a ref string parsed out of an
    email body (e.g. ``GS-0005``) is looked up to its book id so the Books page
    can open the exact entry. Soft-deleted books are excluded. Raises
    ``NotFoundError`` when no live book carries the ref.
    """
    needle = ref_number.strip()
    stmt = (
        select(Book)
        .where(func.lower(Book.ref_number) == needle.lower())
        .where(Book.deleted_at.is_(None))
        .limit(1)
    )
    row = db.execute(stmt).scalars().first()
    if row is None:
        raise NotFoundError(
            "BOOK_NOT_FOUND",
            f"No book with reference {ref_number!r}",
            ref_number=ref_number,
        )
    return row


def get_book_detail(db: Session, book_id: int, *, include_deleted: bool = False) -> Book:
    """get_book + eager-load versions and their approval steps (for the detail endpoint)."""
    stmt = (
        select(Book)
        .options(selectinload(Book.versions).selectinload(BookVersion.approval_steps))
        .where(Book.id == book_id)
    )
    row = db.execute(stmt).scalars().first()
    if row is None:
        raise NotFoundError("BOOK_NOT_FOUND", f"Book {book_id} does not exist", id=book_id)
    if not include_deleted and row.deleted_at is not None:
        raise NotFoundError("BOOK_NOT_FOUND", f"Book {book_id} has been deleted", id=book_id)
    return row


def _get_book_with_versions(db: Session, book_id: int, *, lock_for_decision: bool = False) -> Book:
    """get_book + eager-load versions and their steps (approval write paths)."""
    if lock_for_decision:
        # Even a preloaded pending step can have been signed in another session.
        begin_immediate_if_idle(db)
    stmt = (
        select(Book)
        .options(
            selectinload(Book.versions).selectinload(BookVersion.approval_steps),
            selectinload(Book.versions).selectinload(BookVersion.annotations),
        )
        .where(Book.id == book_id)
        .execution_options(populate_existing=lock_for_decision)
    )
    book = db.execute(stmt).scalars().first()
    if book is None or book.deleted_at is not None:
        raise NotFoundError("BOOK_NOT_FOUND", f"Book {book_id} does not exist", id=book_id)
    return book


# ---------------------------------------------------------------------------
# Book write helpers
# ---------------------------------------------------------------------------


def create_book(db: Session, payload: BookCreate, *, created_by_user_id: int | None = None) -> Book:
    """Atomically allocate a ref number and insert the book row.

    Uses SQLite's ``BEGIN IMMEDIATE`` to serialise concurrent writers.
    If anything fails after allocation the transaction rolls back, so the
    counter reverts and no number is wasted.

    Note: ``BookCreate.stamp_style`` is validated by Pydantic via the
    ``BookStampStyle`` Literal — extra defence here validates against the
    canonical tuple from ``core.constants.STAMP_STYLES``.
    """
    # Validate category exists.
    category = db.get(BookCategory, payload.category_id)
    if category is None:
        raise NotFoundError(
            "BOOK_CATEGORY_NOT_FOUND",
            f"Book category {payload.category_id!r} does not exist",
            category_id=payload.category_id,
        )

    # Validate stamp_style against the authoritative constant.
    if payload.stamp_style not in STAMP_STYLES:
        raise ValidationFailedError(
            "INVALID_STAMP_STYLE",
            f"stamp_style {payload.stamp_style!r} is not a recognised style",
            valid=list(STAMP_STYLES),
        )

    # Serialised + bounded-retry ref allocation (BEGIN IMMEDIATE inside the
    # helper). The caller's db.commit() below keeps allocation atomic with the
    # Book insert.
    ref_number = allocate_ref_with_retry(db, payload.category_id)

    row = Book(
        category_id=payload.category_id,
        ref_number=ref_number,
        subject=payload.subject,
        direction=payload.direction,
        stamp_style=payload.stamp_style,
        created_at=datetime.now(UTC).replace(tzinfo=None),
        created_by_user_id=created_by_user_id,
        confidentiality=payload.confidentiality,
        deleted_at=None,
    )
    db.add(row)
    db.flush()  # assign row.id before creating the v1 version
    db.add(
        BookVersion(
            book_id=row.id,
            version_no=1,
            trigger="initial",
            status="none",
            created_at=row.created_at,
        )
    )
    db.commit()
    db.refresh(row)
    return row


def update_book(db: Session, book_id: int, payload: BookUpdate) -> Book:
    """Partial update — subject, direction, stamp_style only."""
    row = get_book(db, book_id)
    data: dict[str, Any] = payload.model_dump(exclude_unset=True)
    for k, v in data.items():
        setattr(row, k, v)
    db.commit()
    db.refresh(row)
    return row


_DELETABLE_APPROVAL_STATES: Final[frozenset[str]] = frozenset({"none", "returned", "rejected"})


def is_deletable(book: Book, has_active_session: bool) -> bool:
    """State guard after authorization: voiding supersedes approval, not a live Word session."""
    return not has_active_session and (
        book.voided_at is not None or book.approval_state in _DELETABLE_APPROVAL_STATES
    )


def has_active_edit_session(db: Session, book_id: int) -> bool:
    """True when ``book_id`` has an active Word edit session."""
    return (
        db.scalar(
            select(BookEditSession.id)
            .where(BookEditSession.book_id == book_id, BookEditSession.state == "active")
            .limit(1)
        )
        is not None
    )


def delete_book(db: Session, book_id: int, *, user: User) -> None:
    """Soft-delete: set deleted_at.  Ref number is NOT released.

    Voided records require the admin-only deletion capability. Otherwise the
    approval must be open. An active Word edit session always blocks deletion.
    """
    row = get_book(db, book_id)
    if row.voided_at is not None and not perm_service.has_capability(
        db, user, "books.delete_voided"
    ):
        raise AppError(
            "FORBIDDEN",
            "Missing capability: books.delete_voided",
            http_status=403,
            details={"capability": "books.delete_voided"},
        )
    has_active_session = has_active_edit_session(db, row.id)
    if not is_deletable(row, has_active_session):
        raise AppError(
            "BOOK_NOT_DELETABLE",
            "This record cannot be deleted in its current state.",
            http_status=409,
            details={
                "approval_state": row.approval_state,
                "voided": row.voided_at is not None,
                "active_session": has_active_session,
            },
        )
    row.deleted_at = datetime.now(UTC).replace(tzinfo=None)
    _commit_approval_state(db, row, user_id=user.id)


# ---------------------------------------------------------------------------
# Approval chain (plan Tasks 5-8)
# ---------------------------------------------------------------------------

# Decisions a current-step assignee can take via decide_step.
# "approved" is intentionally absent: approval must go through sign_book,
# which embeds the signer's signature into the document.
_DECISIONS: frozenset[str] = frozenset({"rejected", "returned"})


def _current_version(book: Book) -> BookVersion | None:
    """The highest-numbered version — the book's "current" state.

    Relies on Book.versions being mapped with order_by=version_no (ascending).
    """
    return book.versions[-1] if book.versions else None


def is_report(book: Book) -> bool:
    """A Word-authored Report: its author signs it, the manager only reviews it."""
    version = _current_version(book)
    return (
        book.category_id == "GS"
        and book.ref_number.startswith("REPORT-")
        and version is not None
        and version.template_id == "Report"
    )


def _received_step_kind(book: Book, kind: str | None) -> str:
    """Worklist responsibility, without changing the step's decision semantics."""
    kind = kind or "approver"
    return "reviewer" if kind == "approver" and is_report(book) else kind


def _approver_steps(version: BookVersion | None) -> list[BookApprovalStep]:
    """Steps that gate approval_state — the ordered signing approvers.
    Legacy rows created before migration 0039 default to 'approver'; in-memory
    steps whose kind hasn't been written yet also default to 'approver'."""
    if version is None:
        return []
    return [s for s in version.approval_steps if (s.kind or "approver") == "approver"]


def _recompute_approval_state(book: Book) -> None:
    """Derive the current version's status from its steps, mirror to the book.

    Precedence: any rejected → "rejected"; else any returned → "returned"; else
    all approved → "approved"; else "pending". No steps → "none".
    Only approver-kind steps gate the state; reviewer steps are advisory.
    """
    version = _current_version(book)
    steps = sorted(_approver_steps(version), key=lambda s: s.step_order)
    if not steps:
        state = "none"
    elif any(s.state == "rejected" for s in steps):
        state = "rejected"
    elif any(s.state == "returned" for s in steps):
        state = "returned"
    elif all(s.state == "approved" for s in steps):
        state = "approved"
    else:
        state = "pending"
    # A Report's version status is its author's signature, never the review.
    if version is not None and not is_report(book):
        version.status = state
    book.approval_state = state


def is_enrolled(book: Book) -> bool:
    """Whether ``book`` was generated under the sign-gated leave lifecycle.

    Enrolled records carry the generation-time ``_signing`` snapshot on some
    version (a Word revision inherits it from the versions before it). Records
    issued before the gate keep their already-issued leave untouched.
    """
    return any(isinstance((v.fields or {}).get("_signing"), dict) for v in book.versions)


def leave_owner(db: Session, leave_id: int, *, include: Book | None = None) -> Book | None:
    """The live record that decides a sign-gated leave, or ``None``.

    The owner is the live (not deleted, not voided) record whose CURRENT version
    links the leave. A re-issue that takes a leave over links a newer document,
    so the newest link wins. ``include`` also counts that record when it was
    just deleted or voided (it then cancels the leave it owned).
    """
    later = aliased(BookVersion)
    live = and_(Book.deleted_at.is_(None), Book.voided_at.is_(None))
    return db.scalars(
        select(Book)
        .join(BookVersion, BookVersion.book_id == Book.id)
        .join(Document, Document.id == BookVersion.document_id)
        .where(
            Document.leave_id == leave_id,
            ~exists().where(
                later.book_id == BookVersion.book_id, later.version_no > BookVersion.version_no
            ),
            or_(live, Book.id == include.id) if include is not None else live,
        )
        .order_by(Document.id.desc())
        .limit(1)
    ).first()


def set_leave_status(db: Session, leave: Leave, status: str, *, user_id: int | None) -> bool:
    """Move a sign-gated leave to ``status`` with audit and re-evaluation; no commit.

    Returns whether the status changed. The caller commits and then invalidates
    the employee's leave cache.
    """
    from app.services import absence_service, leave_service

    if leave.status == status:
        return False
    before = leave_service._workforce_leave_snapshot(leave)
    actor = db.get(User, user_id) if user_id is not None else None
    leave_service._audit(
        db,
        "leave.status_changed",
        leave.id,
        actor.employee_id if actor else None,
        {"from": leave.status, "to": status},
    )
    leave.status = status
    leave.updated_at = datetime.now(UTC).replace(tzinfo=None)
    leave_service._enqueue_leave_reevaluation(
        db,
        before=before,
        after=leave,
        reason_code=leave_service._leave_transition_reason(status),
    )
    # Generation leaves absences alone; only an approved leave explains them.
    if status == "Approved" and absence_service.supersedes_absence(leave.leave_type):
        absence_service.delete_absences_covered_by(
            db, leave.employee_id, leave.start_date, leave.end_date, commit=False
        )
    return True


def _commit_approval_state(
    db: Session, book: Book, *, user_id: int | None, notify: bool = True
) -> None:
    """Commit a chain decision, its linked leave and the employee message together.

    Record-kind leaves cannot be approved through Leaves PATCH. A sign-gated
    leave (``form_policy.is_sign_gated_leave``) mirrors the record's verdict,
    including administrative repairs, only when the record is enrolled and owns
    the leave (``leave_owner``). A voided or deleted record cancels its leave.

    An enrolled chain form's employee message is held from save to the first
    approval, then sent, or logged as skipped when the operator's switch or the
    event default is off. Rejection and return send nothing.
    """
    from app.core import form_policy
    from app.services import document_service, leave_service, notify_dispatch

    version = _current_version(book)
    template_id = version.template_id if version is not None else None
    enrolled = version is not None and is_enrolled(book)
    leave = None
    gated = False
    status_changed = False
    if enrolled and template_id in form_policy.SIGN_GATED_LEAVE_FORMS:
        # Read ownership under the write lock held until the commit below: a
        # generation taking this leave over holds it from its plan to its commit.
        begin_immediate_if_idle(db)
        # Newest linked leave: a Word revision that lost its link (a take-over)
        # still names the type; ``leave_owner`` requires the current version's link.
        for previous in reversed(book.versions):
            document = db.get(Document, previous.document_id) if previous.document_id else None
            if document is not None and document.leave_id is not None:
                leave = db.get(Leave, document.leave_id)
                break
        gated = form_policy.is_sign_gated_leave(
            template_id, leave.leave_type if leave is not None else None
        )
        if (
            gated
            and leave is not None
            and leave.deleted_at is None
            and leave_owner(db, leave.id, include=book) is book
        ):
            if book.voided_at is not None or book.deleted_at is not None:
                status = "Cancelled"
            else:
                status = {"approved": "Approved", "rejected": "Rejected"}.get(
                    book.approval_state, "Pending"
                )
            status_changed = set_leave_status(db, leave, status, user_id=user_id)

    def announce() -> None:
        if (
            not notify
            or book.approval_state != "approved"
            or book.voided_at is not None
            or book.deleted_at is not None
        ):
            return
        if notify_dispatch.approval_notification_eligible(
            db,
            book,
            template_id=template_id,
            target=notify_dispatch.book_event(db, book),
            gated=gated,
            status_changed=status_changed,
        ):
            notify_dispatch.auto_send_for_book(
                db,
                book.id,
                sent_by=user_id,
                choice=document_service.inherited_notify_employee(book),
            )

    message = notify_dispatch.Outbox(db, announce)
    message.save()
    db.commit()
    db.refresh(book)
    if status_changed and leave is not None:
        leave_service._cache_invalidate_employee(leave.employee_id)
    message.deliver()


def _current_pending_step(book: Book) -> BookApprovalStep | None:
    """The lowest-order pending approver step of the current version.
    Reviewer steps are advisory and never returned as the 'current' step."""
    version = _current_version(book)
    if version is None:
        return None
    for step in sorted(_approver_steps(version), key=lambda s: s.step_order):
        if step.state != "approved":
            return step if step.state == "pending" else None
    return None


def _approval_context(
    db: Session,
    book: Book,
    version: BookVersion,
    *,
    submitted_by_user_id: int | None,
    submitted_at: datetime | None,
) -> dict[str, object]:
    """Freeze only the current revision; unknown legacy submission time stays null."""
    current = _current_version(book)
    if current is not version:
        raise ValueError("Cannot capture historical revision metadata from the current record")
    manager = db.get(Manager, book.doc_manager_id) if book.doc_manager_id else None
    manager_user_id = manager.user_id if manager else None
    names = resolve_names_by_ids(
        db, {uid for uid in (submitted_by_user_id, manager_user_id) if uid is not None}
    )
    names_ar = resolve_names_ar_by_ids(
        db, {uid for uid in (submitted_by_user_id, manager_user_id) if uid is not None}
    )
    fields = version.fields or {}
    subject = fields.get("subject")
    subject = subject.strip() if isinstance(subject, str) and subject.strip() else book.subject
    instant = (
        submitted_at.replace(tzinfo=UTC)
        if submitted_at and submitted_at.tzinfo is None
        else submitted_at
    )
    return {
        "subject": subject,
        "category_id": book.category_id,
        "category_name_ar": book.category.name_ar if book.category else None,
        "category_name_en": book.category.name_en if book.category else None,
        "priority": book.priority,
        "direction": book.direction,
        "stamp_style": book.stamp_style,
        "employee_id": book.employee_id,
        "employee_name_snapshot": book.employee_name_snapshot,
        "submitted_by_user_id": submitted_by_user_id,
        "submitted_by_name": names.get(submitted_by_user_id) if submitted_by_user_id else None,
        "submitted_by_name_ar": (
            names_ar.get(submitted_by_user_id) if submitted_by_user_id is not None else None
        ),
        "doc_manager_user_id": manager_user_id,
        "doc_manager_name": names.get(manager_user_id) if manager_user_id else None,
        "doc_manager_name_ar": (
            names_ar.get(manager_user_id) if manager_user_id is not None else None
        ),
        "submitted_at": instant.isoformat() if instant else None,
    }


def capture_approval_context(
    db: Session,
    book: Book,
    version: BookVersion,
    *,
    submitted_by_user_id: int | None,
    submitted_at: datetime | None,
) -> None:
    version.approval_context = _approval_context(
        db,
        book,
        version,
        submitted_by_user_id=submitted_by_user_id,
        submitted_at=submitted_at,
    )


def retain_revision_access(db: Session, version: BookVersion, step: BookApprovalStep) -> None:
    """Retain a real completion without reviving revoked rights, including another role."""
    if (
        step.kind not in ("approver", "reviewer")
        or step.state not in ("approved", "rejected", "returned", "reviewed", "changes_requested")
        or step.decided_at is None
        or step.version_id != version.id
    ):
        return
    grants = list(
        db.scalars(
            select(BookRevisionAccess).where(
                BookRevisionAccess.version_id == version.id,
                BookRevisionAccess.user_id == step.assignee_user_id,
            )
        )
    )
    grants.extend(
        grant
        for grant in db.new
        if isinstance(grant, BookRevisionAccess)
        and grant.version_id == version.id
        and grant.user_id == step.assignee_user_id
        and grant not in grants
    )
    existing = next((grant for grant in grants if grant.kind == step.kind), None)
    revoked = next((grant for grant in grants if grant.revoked_at is not None), None)
    if existing is None:
        existing = BookRevisionAccess(
            version_id=version.id,
            user_id=step.assignee_user_id,
            kind=step.kind,
        )
        db.add(existing)
    if existing.decided_at is None or existing.decided_at <= step.decided_at:
        existing.state = step.state
        existing.note = step.note
        existing.assigned_at = step.created_at
        existing.decided_at = step.decided_at
    if revoked is not None:
        existing.revoked_at = revoked.revoked_at
        existing.revoked_by_user_id = revoked.revoked_by_user_id
        existing.revocation_reason = revoked.revocation_reason


def submit_for_approval(
    db: Session,
    book_id: int,
    *,
    priority: str,
    approver_user_id: int | None,
    reviewer_user_ids: Sequence[int],
    submitted_by_user_id: int,
    branch_approver_user_id: int | None = None,
) -> Book:
    """Replace assignments with ordered signing stages and advisory reviewers.

    The project approver defaults to the document's linked manager account.
    """
    book = _get_book_with_versions(db, book_id)
    version = _current_version(book)
    if version is None:
        raise ValidationFailedError("NO_VERSION", "Book has no version to submit")
    branch_stage = version.template_id in BRANCH_MANAGER_STAGE_FORMS
    if branch_stage and not version.fields:
        raise ValidationFailedError(
            "BRANCH_STAGE_WORD_REVISION_UNSUPPORTED",
            "Word-authored revisions of this form cannot be submitted for staged approval.",
        )
    if branch_stage and branch_approver_user_id is None:
        raise ValidationFailedError(
            "BRANCH_APPROVER_REQUIRED", "Choose a branch manager before submitting this form."
        )
    caller = db.get(User, submitted_by_user_id)
    # The chain follows the paper's author, never the submitter.
    if _line_manager_chain_author(db, book) is not None or (
        caller is not None and routes_to_line_manager(caller)
    ):
        return _submit_to_line_manager(
            db,
            book,
            version,
            caller,
            choices_made=bool(
                priority != "Normal"
                or approver_user_id is not None
                or reviewer_user_ids
                or branch_approver_user_id is not None
            ),
        )
    report = is_report(book)
    inmate_report = bool(caller is not None and caller.role == INMATE_REPORTER_ROLE and report)
    if version.status == "awaiting_scan":
        raise ValidationFailedError(
            "AWAITING_SCAN",
            "This form awaits its signed scanned copy; file the scan instead of "
            "submitting for approval.",
        )
    if version.manager_sig_embedded and not report:
        raise ValidationFailedError(
            "SIGNATURE_ALREADY_PRESENT",
            "This form already carries the manager signature; it can't be sent for approval.",
        )
    if (version.status == "approved" or version.signed_pdf_path) and not report:
        raise ValidationFailedError(
            "ALREADY_SIGNED",
            "This version is already signed/approved; it can't be re-submitted for approval.",
        )
    if report and any(s.state == "approved" for s in _approver_steps(version)):
        raise ValidationFailedError(
            "ALREADY_REVIEWED", "This Report revision has already been reviewed."
        )

    if caller is not None and caller.role == INMATE_REPORTER_ROLE:
        # Derive the caller from submitted_by_user_id; never trust request routing.
        if priority != "Normal" or approver_user_id is not None or reviewer_user_ids:
            raise AppError(
                "INMATE_REPORTER_INPUT_FORBIDDEN",
                "This role cannot choose an approver, reviewers, or priority.",
                http_status=403,
            )
        require_inmate_report_write_access(db, caller, book, action="submit")
        if not inmate_report:
            from app.services import document_service

            editable_fields = {
                k: v
                for k, v in (version.fields or {}).items()
                if k
                not in (
                    "reporter_id",
                    "submitter_g",
                    STATIONERY_KEY,
                    document_service._SIGNING_KEY,
                )
            }
            document_service.validate_inmate_report_fields(editable_fields, complete=True)
        manager_user, manager_row = resolve_inmate_report_manager(db)
        book.doc_manager_id = manager_row.id
        approver_user_id = manager_user.id

    # Resolve the approver: explicit arg wins, else the doc's linked manager.
    resolved_id = approver_user_id
    if resolved_id is None:
        signer = manager_service.effective_signer(
            db, None, stored=book.doc_manager_id, template_id=version.template_id
        )
        resolved_id = signer.user_id if signer is not None else None
    if resolved_id is None:
        raise ValidationFailedError(
            "APPROVER_REQUIRED",
            "No signing manager is linked to this document. Link the manager to a "
            "login account in Settings → Managers, or pick one.",
        )
    approver_id = resolved_id  # lenient: signature enforced at sign-time, not here
    # Validate the approver is a real, active account before we build the step.
    # BookApprovalStep.assignee_user_id is a NOT-NULL FK (ondelete=RESTRICT), so a
    # stale/deleted id would otherwise blow up as an opaque 500 at db.commit().
    approver = db.get(User, approver_id)
    if (
        approver is None
        or approver.status != "active"
        or (branch_stage and not perm_service.has_capability(db, approver, "books.approve"))
    ):
        raise ValidationFailedError(
            "APPROVER_NOT_ELIGIBLE",
            "The chosen signing manager is not an active user account.",
        )
    manager_service.require_signing_account(db, approver_id, named=book.doc_manager_id)
    # An inmate reporter's manager is set by the administrator, not picked.
    if (
        version.template_id in BRANCH_SIGNED_FORMS
        and (caller is None or caller.role != INMATE_REPORTER_ROLE)
        and approver_id not in manager_service.branch_manager_user_ids(db)
    ):
        raise ValidationFailedError(
            "BRANCH_APPROVER_NOT_ELIGIBLE", "This form is signed by a branch manager."
        )
    if branch_stage:
        if branch_approver_user_id == approver_id:
            raise ValidationFailedError(
                "BRANCH_APPROVER_SAME_AS_PROJECT",
                "The branch manager and project manager must be different accounts.",
            )
        branch_approver = db.get(User, branch_approver_user_id)
        if (
            branch_approver is None
            or branch_approver.status != "active"
            or not perm_service.has_capability(db, branch_approver, "books.approve")
            or branch_approver.id not in manager_service.branch_manager_user_ids(db)
        ):
            raise ValidationFailedError(
                "BRANCH_APPROVER_NOT_ELIGIBLE",
                "Choose an active branch manager who is allowed to approve.",
            )
        manager_service.require_signing_account(db, branch_approver.id, named=None)

    # Reviewers: active accounts, deduped, never the approver.
    seen: set[int] = set()
    reviewers: list[int] = []
    for uid in reviewer_user_ids:
        if uid in (approver_id, branch_approver_user_id if branch_stage else None) or uid in seen:
            continue
        u = db.get(User, uid)
        if u is None or u.status != "active":
            raise ValidationFailedError(
                "REVIEWER_NOT_ELIGIBLE", f"Reviewer {uid} is not an active user"
            )
        seen.add(uid)
        reviewers.append(uid)

    for step in version.approval_steps:
        retain_revision_access(db, version, step)
    version.approval_steps.clear()
    if branch_stage:
        version.approval_steps.append(
            BookApprovalStep(
                book_id=book.id,
                step_order=0,
                stage_label="branch_manager",
                assignee_user_id=branch_approver_user_id,
                kind="approver",
                state="pending",
            )
        )
    version.approval_steps.append(
        BookApprovalStep(
            book_id=book.id,
            step_order=1 if branch_stage else 0,
            stage_label="project_manager" if branch_stage else "Approve",
            assignee_user_id=approver_id,
            kind="approver",
            state="pending",
        )
    )
    for i, rev_id in enumerate(reviewers, start=2 if branch_stage else 1):
        version.approval_steps.append(
            BookApprovalStep(
                book_id=book.id,
                step_order=i,
                stage_label="Review",
                assignee_user_id=rev_id,
                kind="reviewer",
                state="pending",
            )
        )
    book.priority = priority
    book.submitted_by_user_id = submitted_by_user_id
    capture_approval_context(
        db,
        book,
        version,
        submitted_by_user_id=submitted_by_user_id,
        submitted_at=datetime.now(UTC),
    )
    _recompute_approval_state(book)
    _commit_approval_state(db, book, user_id=submitted_by_user_id)
    return book


def _require_current_revision(
    db: Session,
    book: Book,
    version_id: int,
) -> BookVersion:
    current_id = db.scalar(
        select(BookVersion.id)
        .where(BookVersion.book_id == book.id)
        .order_by(BookVersion.version_no.desc())
        .limit(1)
    )
    if current_id != version_id:
        raise AppError(
            "REVISION_CHANGED",
            "The record has a newer revision. Reopen the current task.",
            http_status=409,
        )
    version = next((version for version in book.versions if version.id == version_id), None)
    if version is None:
        raise AppError("REVISION_CHANGED", "Reopen the current revision.", http_status=409)
    return version


def _require_shown_package(book: Book, package_revision: int | None) -> None:
    if package_revision is not None and book.included_papers_revision != package_revision:
        raise AppError(
            "REVISION_CHANGED",
            "The pages of this paper changed. Read it again before signing.",
            http_status=409,
        )


def _require_assignment_action(
    db: Session,
    book: Book,
    user_id: int,
    *,
    reviewer: bool = False,
) -> None:
    user = db.get(User, user_id)
    if user is None or user.status != "active":
        raise AppError("FORBIDDEN", "An active account is required.", http_status=403)
    if not reviewer and not perm_service.has_capability(db, user, "books.approve"):
        raise AppError("FORBIDDEN", "Signing capability is required.", http_status=403)
    states = ("pending", "approved", "returned", "rejected") if reviewer else ("pending",)
    if (
        book.voided_at is not None
        or book.deleted_at is not None
        or book.approval_state not in states
    ):
        raise ValidationFailedError(
            "NOT_A_REVIEWER" if reviewer else "NO_PENDING_STEP",
            "There is no actionable assignment on this revision.",
        )


def decide_step(
    db: Session,
    book_id: int,
    *,
    user_id: int,
    version_id: int,
    decision: str,
    note: str | None = None,
) -> Book:
    """Record ``decision`` on the current (lowest-order pending) step.

    Only that step's assignee may act. ``decision`` is one of
    ``"approved" | "rejected" | "returned"``. The aggregate
    ``book.approval_state`` is re-derived afterwards.
    """
    if decision == "approved":
        raise ValidationFailedError(
            "USE_SIGN_TO_APPROVE",
            "Approval is via sign_book, not decide_step",
        )
    book = _get_book_with_versions(db, book_id, lock_for_decision=True)
    _require_current_revision(db, book, version_id)
    _require_assignment_action(db, book, user_id)
    current = _current_pending_step(book)
    if current is None:
        raise ValidationFailedError("NO_PENDING_STEP", "Book has no step awaiting a decision")
    if current.assignee_user_id != user_id:
        raise ValidationFailedError("NOT_YOUR_STEP", "This step is assigned to another user")
    if decision not in _DECISIONS:
        raise ValidationFailedError("BAD_DECISION", f"{decision!r} is not a valid decision")
    if decision in ("returned", "rejected") and not (note and note.strip()):
        raise ValidationFailedError(
            "REASON_REQUIRED",
            "A nonblank reason is required to return or reject.",
        )
    current.state = decision
    current.note = note.strip() if note else None
    current.decided_at = datetime.now(UTC).replace(tzinfo=None)
    version = _current_version(book)
    assert version is not None
    retain_revision_access(db, version, current)
    _recompute_approval_state(book)
    _commit_approval_state(db, book, user_id=user_id)
    return book


# ─── Line-manager chain ───────────────────────────────────────────────────────
# Papers by a scoped role with ``routes_to_line_manager`` (fleet_reporter) go
# to the author's admin-set line manager, who may approve and finish or forward
# them into an optional branch stage. Keyed on the step's stage label, never on
# form_policy.BRANCH_MANAGER_STAGE_FORMS (Administrative Leave's own chain).
LINE_MANAGER_STAGE: Final[str] = "line_manager"
BRANCH_MANAGER_STAGE: Final[str] = "branch_manager"


def _is_chain_approver(db: Session, user: User | None) -> bool:
    """An active account allowed to approve that signs as exactly one active
    ``Manager`` row, so the paper always names the account that finishes it."""
    return (
        user is not None
        and user.status == "active"
        and perm_service.has_capability(db, user, "books.approve")
        and manager_service.sole_active_manager_id(db, user.id) is not None
    )


def resolve_line_manager(db: Session, author: User) -> User:
    """The author's line manager: another active account allowed to approve."""
    manager = db.get(User, author.line_manager_user_id) if author.line_manager_user_id else None
    if manager is None or manager.id == author.id or not _is_chain_approver(db, manager):
        raise AppError(
            "LINE_MANAGER_REQUIRED",
            "Ask an administrator to set your line manager.",
            http_status=409,
        )
    return manager


def line_manager_addressee(db: Session, author: User) -> str:
    """The name printed after «السيد» on a line-manager author's Report, as the
    leave report names its approver: the line manager's one active Manager row's
    title, Arabic name or English name, else the account."""
    line_manager = resolve_line_manager(db, author)
    manager_id = manager_service.sole_active_manager_id(db, line_manager.id)
    manager = db.get(Manager, manager_id) if manager_id is not None else None
    named = (manager.title or manager.name_ar or manager.name_en) if manager is not None else None
    return named or line_manager.display_name or line_manager.email


def _is_line_manager_chain(version: BookVersion) -> bool:
    return any(step.stage_label == LINE_MANAGER_STAGE for step in version.approval_steps)


def _line_manager_chain_author(db: Session, book: Book) -> User | None:
    """The paper's original author when their role routes to a line manager."""
    from app.services import included_papers_service

    author_id = included_papers_service.original_creator_user_id(book)
    if author_id is None:
        author_id = book.created_by_user_id
    author = db.get(User, author_id) if author_id is not None else None
    return author if author is not None and routes_to_line_manager(author) else None


def _submit_to_line_manager(
    db: Session, book: Book, version: BookVersion, caller: User | None, *, choices_made: bool
) -> Book:
    """(Re)build the chain as one pending line-manager step, from the author's own
    line manager. Only the author may submit their paper."""
    author = _line_manager_chain_author(db, book)
    if caller is None or author is None or author.id != caller.id:
        raise AppError(
            "SCOPED_ROLE_CHAIN_AUTHOR_ONLY",
            "Only the author can submit this paper; it goes to their line manager.",
            http_status=403,
        )
    if choices_made:
        raise AppError(
            "SCOPED_ROLE_INPUT_FORBIDDEN",
            "This role cannot choose an approver, reviewers, or priority.",
            http_status=403,
        )
    require_fleet_write_access(db, caller, book, action="submit")
    line_manager = resolve_line_manager(db, caller)
    for step in version.approval_steps:
        retain_revision_access(db, version, step)
    version.approval_steps.clear()
    version.approval_steps.append(
        BookApprovalStep(
            book_id=book.id,
            step_order=0,
            stage_label=LINE_MANAGER_STAGE,
            assignee_user_id=line_manager.id,
            kind="approver",
            state="pending",
        )
    )
    book.priority = "Normal"
    book.submitted_by_user_id = caller.id
    book.doc_manager_id = manager_service.sole_active_manager_id(db, line_manager.id)
    capture_approval_context(
        db, book, version, submitted_by_user_id=caller.id, submitted_at=datetime.now(UTC)
    )
    _recompute_approval_state(book)
    _commit_approval_state(db, book, user_id=caller.id)
    return book


def is_line_manager_assignee(book: Book, user_id: int) -> bool:
    """``user_id`` holds the pending line-manager step of the current revision."""
    if book.approval_state != "pending" or book.voided_at is not None:
        return False
    current = _current_pending_step(book)
    return (
        current is not None
        and current.stage_label == LINE_MANAGER_STAGE
        and current.assignee_user_id == user_id
    )


def _require_line_manager_stage(book: Book, user_id: int) -> BookApprovalStep:
    current = _current_pending_step(book)
    if current is None or not is_line_manager_assignee(book, user_id):
        raise AppError(
            "NOT_LINE_MANAGER_STAGE",
            "Only the line manager can act on this paper at its current stage.",
            http_status=409,
        )
    return current


def vehicle_letter_rebuild_refusal(db: Session, user: User, book: Book) -> AppError | None:
    """Why ``user`` may not rebuild ``book`` from current fleet data now, or ``None``.

    One rule for the rebuild route and ``BookRead.can_rebuild_vehicle_letter``:
    a vehicle letter of the line-manager chain, rebuilt only by its author while
    unsubmitted or returned. The route's own capability gates are the caller's.
    """
    version = _current_version(book)
    if version is None or version.template_id not in VEHICLE_LETTER_FORMS:
        return ValidationFailedError("NOT_A_VEHICLE_LETTER", "This record is not a vehicle letter.")
    if book.deleted_at is not None or book.voided_at is not None:
        return NotFoundError("BOOK_NOT_FOUND", "Record not found")
    author = _line_manager_chain_author(db, book)
    if author is None:
        return _scoped_error("NOT_OWNER", "Only a fleet reporter's own letter is rebuilt.", 403)
    if author.id != user.id:
        return AppError(
            "SCOPED_ROLE_CHAIN_AUTHOR_ONLY",
            "Only the author can rebuild this letter.",
            http_status=403,
        )
    if book.approval_state not in _FLEET_WRITABLE_STATES:
        return _scoped_error("STATE_LOCKED", "This record can no longer be edited.", 409)
    return None


def _branch_excluded_user_ids(book: Book, line_step: BookApprovalStep) -> set[int]:
    """The author and the line manager can never be the branch manager."""
    from app.services import included_papers_service

    return {
        uid
        for uid in (
            line_step.assignee_user_id,
            book.submitted_by_user_id,
            book.created_by_user_id,
            included_papers_service.original_creator_user_id(book),
        )
        if uid is not None
    }


def branch_candidates(db: Session, book_id: int, *, user_id: int) -> list[ApproverOptionRead]:
    """Branch managers the pending line manager may forward to."""
    book = _get_book_with_versions(db, book_id)
    line_step = _require_line_manager_stage(book, user_id)
    excluded = _branch_excluded_user_ids(book, line_step)
    return [
        option
        for option in list_approver_candidates(db)
        if option.is_branch_manager
        and option.id not in excluded
        and manager_service.sole_active_manager_id(db, option.id) is not None
    ]


def forward_to_branch(
    db: Session,
    book_id: int,
    *,
    user_id: int,
    version_id: int,
    branch_approver_user_id: int,
    note: str | None = None,
) -> Book:
    """Approve the line-manager stage unsigned and append a pending branch stage."""
    book = _get_book_with_versions(db, book_id, lock_for_decision=True)
    version = _require_current_revision(db, book, version_id)
    line_step = _require_line_manager_stage(book, user_id)
    _require_assignment_action(db, book, user_id)
    branch_approver = db.get(User, branch_approver_user_id)
    if (
        branch_approver_user_id in _branch_excluded_user_ids(book, line_step)
        or not _is_chain_approver(db, branch_approver)
        or branch_approver_user_id not in manager_service.branch_manager_user_ids(db)
    ):
        raise ValidationFailedError(
            "BRANCH_APPROVER_NOT_ELIGIBLE",
            "Choose an active branch manager allowed to approve, not the author or yourself.",
        )
    now = datetime.now(UTC).replace(tzinfo=None)
    line_step.state = "approved"
    line_step.note = note.strip() if note and note.strip() else None
    line_step.decided_at = now
    retain_revision_access(db, version, line_step)
    version.approval_steps.append(
        BookApprovalStep(
            book_id=book.id,
            step_order=1,
            stage_label=BRANCH_MANAGER_STAGE,
            assignee_user_id=branch_approver_user_id,
            kind="approver",
            state="pending",
            created_at=now,
        )
    )
    book.doc_manager_id = manager_service.sole_active_manager_id(db, branch_approver_user_id)
    _recompute_approval_state(book)
    _commit_approval_state(db, book, user_id=user_id)
    return book


# ─── Administrative state override ────────────────────────────────────────────
# Record states an override can force. `voided` is the one pseudo-state: it is
# stored as approval_state="none" + Book.voided_at, because "discarded draft" is
# a separate column but reads as a state on every records surface (chips, rows,
# the state pill). Keeping it in this list is what makes the control cover the
# whole of "what state is this record in".
VOIDED_STATE: Final[str] = "voided"
OVERRIDABLE_STATES: Final[tuple[str, ...]] = (
    "none",
    "pending",
    "awaiting_scan",
    "approved",
    "returned",
    "rejected",
    VOIDED_STATE,
)


def displayed_state(book: Book) -> str:
    """The state the records surfaces show for ``book`` — the override's unit of
    work. Voided wins over the approval state: a discarded draft reads "voided",
    never "draft"."""
    return VOIDED_STATE if book.voided_at is not None else book.approval_state


def _override_approver_id(db: Session, book: Book, actor: User) -> int:
    """Assignee for a chain an override has to build from nothing.

    The doc's linked signing manager (the resolution ``submit_for_approval``
    uses), else the acting admin — ``assignee_user_id`` is NOT NULL, and parking
    the step on whoever forced the state is both visible on the record and
    re-routable afterwards via Send for approval.
    """
    if book.doc_manager_id is not None:
        mgr = db.get(Manager, book.doc_manager_id)
        if mgr is not None and mgr.active and mgr.user_id is not None:
            candidate = db.get(User, mgr.user_id)
            if candidate is not None and candidate.status == "active":
                return candidate.id
    return actor.id


def _align_chain_to(
    db: Session,
    book: Book,
    version: BookVersion,
    target_state: str,
    *,
    actor: User,
    note: str | None,
) -> None:
    """Re-point the current version's approval chain at ``target_state``.

    The chain IS the audit trail, and readers derive from either it or the
    aggregate — so an override that moved only the aggregate would leave the
    record telling two different stories about who decided what.
    """
    for step in version.approval_steps:
        retain_revision_access(db, version, step)
    if target_state in ("none", "awaiting_scan", VOIDED_STATE):
        # Neither a draft nor a scan-path record carries an in-app chain.
        version.approval_steps.clear()
        return
    if target_state == "pending":
        steps = _approver_steps(version)
        if not steps:
            version.approval_steps.append(
                BookApprovalStep(
                    book_id=book.id,
                    step_order=0,
                    stage_label="Approve",
                    assignee_user_id=_override_approver_id(db, book, actor),
                    kind="approver",
                    state="pending",
                )
            )
            return
        for step in steps:
            step.state = "pending"
            step.note = None
            step.decided_at = None
            step.outcome_seen_at = None
        return
    if target_state == "approved":
        # Administrative approval — the steps stop contradicting the state; no
        # signature is fabricated (see override_state's docstring).
        for step in _approver_steps(version):
            if step.state != "approved":
                step.state = "approved"
                step.note = note
                step.decided_at = None  # Administrative state, not an assignee's decision.
        return
    # returned | rejected — settle the step that was in play (else the last one).
    ordered = sorted(_approver_steps(version), key=lambda s: s.step_order)
    settling = next((s for s in ordered if s.state == "pending"), ordered[-1] if ordered else None)
    if settling is not None:
        settling.state = target_state
        settling.note = note
        settling.decided_at = None  # Administrative state, not an assignee's decision.


def override_state(
    db: Session,
    book_id: int,
    *,
    target_state: str,
    actor: User,
    reason: str | None = None,
) -> Book:
    """Force a record to ``target_state``, bypassing the approval flow.

    The escape hatch for records the normal flow has stranded: the assigned
    signer left, a paper scan that will never arrive, a form approved on the
    wrong record, a draft discarded by mistake. Gated on
    ``books.override_state`` — admin-only by default.

    Both axes of "state" are covered — the six ``approval_state`` values plus
    the ``voided`` marker (``OVERRIDABLE_STATES``) — and the current version's
    chain is re-aligned to match (``_align_chain_to``).

    What it deliberately does NOT do:
      - fabricate a signature. Forcing ``approved`` settles the steps and names
        the acting admin in the audit row; it never embeds a signature image or
        writes ``signed_pdf_path``.
      - delete artifacts. Flipping away from ``approved`` leaves a filed signed
        PDF in place (it just stops being served, since serving keys on
        ``status == "approved"``); ``unfile_signed_copy`` is how you remove it.
      - re-file in the Correspondence Log. This is a repair tool, not a signing
        path. Linked sign-gated leaves still follow the repaired verdict and notify.

    Writes a ``book_state_override`` AuditLog row with the before/after pair
    and the reason.
    """
    if target_state not in OVERRIDABLE_STATES:
        raise ValidationFailedError(
            "BAD_STATE",
            f"{target_state!r} is not a record state",
            allowed=list(OVERRIDABLE_STATES),
        )
    book = _get_book_with_versions(db, book_id)
    previous = displayed_state(book)
    if previous == target_state:
        raise ValidationFailedError(
            "STATE_UNCHANGED", "This record is already in that state", state=previous
        )
    note = (reason or "").strip() or None
    if target_state in ("returned", "rejected") and note is None:
        # Same contract as decide_step: a negative verdict carries its reason.
        raise ValidationFailedError(
            "REASON_REQUIRED",
            "A reason is required to force a record to returned or rejected",
        )
    now = datetime.now(UTC).replace(tzinfo=None)
    version = _current_version(book)
    stored_state = "none" if target_state == VOIDED_STATE else target_state
    if version is not None:
        _align_chain_to(db, book, version, target_state, actor=actor, note=note)
        version.status = stored_state
    book.approval_state = stored_state
    book.voided_at = now if target_state == VOIDED_STATE else None
    db.add(
        AuditLog(
            actor=actor.employee_id,
            action="book_state_override",
            entity_type="book",
            entity_id=str(book.id),
            payload=json.dumps(
                {
                    "ref_number": book.ref_number,
                    "from": previous,
                    "to": target_state,
                    "reason": note,
                    "actor_user_id": actor.id,
                },
                ensure_ascii=False,
            ),
        )
    )
    _commit_approval_state(db, book, user_id=actor.id)
    return book


def _names_of(db: Session, user: User) -> list[str]:
    """The names an account's own closing may be typed under in Word."""
    names = [user.display_name]
    employee = db.get(Employee, user.employee_id) if user.employee_id else None
    if employee is not None:
        names += [employee.name_ar, employee.name_en]
    return [name for name in names if name]


def signing_closing(
    db: Session, book_id: int, *, user_id: int, version_id: int
) -> document_service.SignedClosing:
    """What signing will do to the name on this paper, for the pending signer only."""
    from app.services import document_service

    book = _get_book_with_versions(db, book_id)
    current = _current_pending_step(book)
    if current is None or current.assignee_user_id != user_id:
        # Same answer as for a missing record: whoever is not the signer learns nothing.
        raise NotFoundError("BOOK_NOT_FOUND", f"Book {book_id} does not exist", id=book_id)
    _require_assignment_action(db, book, user_id)
    _require_current_revision(db, book, version_id)
    version = _current_version(book)
    assert version is not None  # _require_current_revision matched it
    signer = db.get_one(User, user_id)
    return document_service.signed_closing(
        db, version, signer_user_id=user_id, signer_names=_names_of(db, signer)
    )


def _lock_signing_step(
    db: Session,
    book: Book,
    version_id: int,
    package_revision: int | None,
    step_id: int,
    user_id: int,
) -> BookApprovalStep:
    """Recheck under the write lock, including approvals that need no rendering."""
    begin_immediate_if_idle(db)
    _require_current_revision(db, book, version_id)
    db.refresh(
        book,
        attribute_names=["approval_state", "voided_at", "deleted_at", "included_papers_revision"],
    )
    _require_shown_package(book, package_revision)
    step = db.scalar(
        select(BookApprovalStep)
        .where(BookApprovalStep.id == step_id)
        .execution_options(populate_existing=True)
    )
    _require_assignment_action(db, book, user_id)
    if step is None or step.state != "pending":
        raise ValidationFailedError("NO_PENDING_STEP", "This assignment is already completed")
    if step.assignee_user_id != user_id:
        raise ValidationFailedError("NOT_YOUR_STEP", "This signature is assigned to another user")
    return step


def sign_book(
    db: Session,
    book_id: int,
    *,
    user_id: int,
    version_id: int,
    note: str | None = None,
    package_revision: int | None = None,
    confirmed_closing: str | None = None,
) -> Book:
    """Approve by signing: verify the caller is the pending signer, embed their
    signature into the current version's document, store the signed PDF, mark
    the book (and current version) approved.

    Mirrors ``decide_step``'s authorization + state machine, but instead of
    merely advancing the step it physically signs: ``render_signed_artifact``
    re-renders the version's document with the signer's signature injected.

    A Report carries its author's signature, so its manager only records the
    review: the step is approved and the paper is left untouched.

    ``package_revision`` is the included-papers revision the signer was shown;
    pages added or removed since then are never signed unseen.
    """
    from app.services import document_service, included_papers_service, signature_placement_service

    book = _get_book_with_versions(db, book_id)
    _require_current_revision(db, book, version_id)
    _require_shown_package(book, package_revision)
    _require_assignment_action(db, book, user_id)
    current = _current_pending_step(book)
    if current is None:
        raise ValidationFailedError("NO_PENDING_STEP", "Book has no step awaiting a signature")
    if current.assignee_user_id != user_id:
        raise ValidationFailedError("NOT_YOUR_STEP", "This signature is assigned to another user")
    report_version = _current_version(book)
    # A Report keeps its author's signature; a fleet vehicle paper has no slot.
    if report_version is not None and (
        is_report(book)
        or (
            report_version.template_id in VEHICLE_LETTER_FORMS
            and _is_line_manager_chain(report_version)
        )
    ):
        current = _lock_signing_step(db, book, version_id, package_revision, current.id, user_id)
        current.state = "approved"
        current.note = note
        current.decided_at = datetime.now(UTC).replace(tzinfo=None)
        retain_revision_access(db, report_version, current)
        _recompute_approval_state(book)
        db.commit()
        db.refresh(book)
        return book
    signer = db.get(User, user_id)
    if signer is None:
        raise ValidationFailedError("NO_SIGNATURE", "لا يوجد توقيع محفوظ لحسابك")
    abs_sig = user_signature_service.resolve_signature(signer)
    if abs_sig is None:
        # Arabic — this message reaches the operator's toast verbatim
        # (apiErrorMessage shows the backend text; same convention as the
        # template-library errors in book_template_service).
        raise ValidationFailedError(
            "NO_SIGNATURE",
            "لا يوجد توقيع محفوظ — أضف توقيع الملف الشخصي من الإعدادات أو من ملف الموظف.",
        )

    version = _current_version(book)
    if version is None:
        raise ValidationFailedError("NO_VERSION", "Book has no version to sign")
    stage = current.stage_label if version.template_id in BRANCH_MANAGER_STAGE_FORMS else None
    signing_snapshot = (
        document_service.freeze_stage_signature(
            version, stage=stage, signature_path=abs_sig, user_id=user_id, note=note
        )
        if stage in {"branch_manager", "project_manager"}
        else None
    )
    artifact = document_service.render_signed_artifact(
        db,
        version=version,
        signer_signature_path=str(abs_sig),
        signer_names=_names_of(db, signer),
        signer_user_id=user_id,
        new_signature=True,
        confirmed_closing=confirmed_closing,
        signing_snapshot=signing_snapshot,
        approval_stage=stage,
    )
    current = _lock_signing_step(db, book, version_id, package_revision, current.id, user_id)
    signed_primary = artifact.conversion.pdf_path or artifact.docx_path
    if signed_primary.suffix.lower() != ".pdf" and book.merged_attachment_paths:
        with contextlib.suppress(OSError):
            signed_primary.unlink()
        raise ValidationFailedError(
            "INCLUDED_PAPERS_SIGNED_PDF_REQUIRED",
            "The signed PDF could not be created; the record was not approved",
        )
    if signing_snapshot is not None:
        version.fields = {
            **(version.fields or {}),
            document_service._SIGNING_KEY: signing_snapshot,
        }
    if stage == "branch_manager":
        document = db.get(Document, version.document_id) if version.document_id else None
        if document is None:
            raise ValidationFailedError("SOURCE_DOCX_MISSING", "The generated document is missing.")
        settings = get_settings()
        document.docx_path = str(artifact.docx_path.relative_to(settings.data_dir))
        book.doc_path = document.docx_path
        if artifact.conversion.pdf_path is not None:
            included_papers_service.publish_generated_package(
                db,
                book,
                version,
                document,
                artifact.conversion.pdf_path,
                invalidate_revision=True,
            )
        else:
            document.pdf_path = None
            document.base_pdf_path = None
        current.state = "approved"
        current.note = note
        current.decided_at = datetime.now(UTC).replace(tzinfo=None)
        retain_revision_access(db, version, current)
        _recompute_approval_state(book)
        _commit_approval_state(db, book, user_id=user_id)
        return book
    published_pdf_abs: Path | None = None
    if signed_primary.suffix.lower() == ".pdf":
        signed_rel = included_papers_service.publish_signed_package(
            db,
            book,
            version,
            signed_primary,
            physical_scan=False,
        )
        settings = get_settings()
        published_pdf_abs = (
            Path(signed_rel) if Path(signed_rel).is_absolute() else settings.data_dir / signed_rel
        )
    else:
        settings = get_settings()
        try:
            signed_rel = signed_primary.relative_to(settings.data_dir).as_posix()
        except ValueError:
            signed_rel = str(signed_primary)
    version.signed_pdf_path = signed_rel
    version.signed_by_user_id = user_id
    version.signed_at = datetime.now(UTC).replace(tzinfo=None)
    current.state = "approved"
    current.note = note
    current.decided_at = version.signed_at
    retain_revision_access(db, version, current)
    _recompute_approval_state(book)  # mirrors version.status + book.approval_state -> approved
    # Retain the paired DOCX/PDF for placement-correction history — a no-op
    # unless the signed copy actually carries a marked manager drawing.
    signature_placement_service.capture_initial_revision(
        db,
        version=version,
        source_kind=signature_placement_service.SOURCE_KIND_APPROVAL,
        signer_user_id=user_id,
        docx_path=artifact.docx_path,
        primary_pdf_path=artifact.conversion.pdf_path,
        published_pdf_path=published_pdf_abs,
    )
    # ── Phase 3: re-file in the shared Correspondence Log on signing. ──
    try:
        from app.services import correspondence_service

        correspondence_service.log_event(
            db,
            trigger="book_signed",
            source_kind="generated_doc",
            source_book_id=book.id,
            subject=(book.subject or book.ref_number)[:255],
            employee_id=book.employee_id,
            submitter=(signer.employee_id if signer else None),
            entry_date=(version.signed_at.date() if version.signed_at else date.today()),
            condition_fields={"category": book.category_id},
            direction="outgoing",
        )
    except Exception:
        log.warning("correspondence auto-log failed on sign for book %s", book.id, exc_info=True)
    inmate_violation_whatsapp.queue_send(db, version)
    _commit_approval_state(db, book, user_id=user_id)
    return book


def is_document_signed_locked(db: Session, version: BookVersion) -> tuple[bool, str | None]:
    """Return ``(locked, canonical_pdf_rel)`` for a finalized version.

    Consumes an already-authorized ``BookVersion`` (the caller has already
    resolved and checked read access) rather than re-deriving it from a
    document id, so the lock decision can never drift onto a different
    revision than the one the caller was authorized to read.

    Normal signed versions use ``signed_pdf_path``. Approved imports are already
    finalized paper: their stamped ``Document.pdf_path`` is canonical even though
    no removable signed-copy row exists. Returns ``(False, None)`` otherwise.
    """
    if version.status != "approved":
        return False, None
    if version.signed_pdf_path:
        return True, version.signed_pdf_path
    if (
        isinstance(version.fields, dict)
        and version.fields.get("imported_approved") is True
        and version.document_id is not None
    ):
        document = db.get(Document, version.document_id)
        if document is not None and document.pdf_path:
            return True, document.pdf_path
    return False, None


def add_note(
    db: Session,
    book_id: int,
    *,
    user_id: int,
    version_id: int,
    note: str | None = None,
) -> Book:
    """Attach a note to the current pending step without changing its state.

    Only the current step's assignee may add a note.
    """
    if not note:
        raise ValidationFailedError("EMPTY_NOTE", "A note is required")
    book = _get_book_with_versions(db, book_id)
    _require_current_revision(db, book, version_id)
    _require_assignment_action(db, book, user_id)
    current = _current_pending_step(book)
    if current is None:
        raise ValidationFailedError("NO_PENDING_STEP", "Book has no step awaiting a decision")
    if current.assignee_user_id != user_id:
        raise ValidationFailedError("NOT_YOUR_STEP", "This step is assigned to another user")
    current.note = note
    db.commit()
    db.refresh(book)
    return book


_ANNOTATION_KINDS = ("pin", "highlight")
_GEOMETRY_KEYS = {"pin": ("x", "y"), "highlight": ("x", "y", "w", "h")}


def _validate_geometry(kind: str, geometry: dict[str, float]) -> None:
    keys = _GEOMETRY_KEYS[kind]
    for key in keys:
        val = geometry.get(key)
        if (
            not isinstance(val, (int, float))
            or isinstance(val, bool)
            or not (0.0 <= float(val) <= 1.0)
        ):
            raise ValidationFailedError(
                "BAD_GEOMETRY", f"geometry.{key} must be a number in [0, 1]"
            )


def _get_version_in_book(db: Session, book_id: int, version_id: int) -> BookVersion:
    book = _get_book_with_versions(db, book_id)  # 404 if missing/deleted
    version = db.get(BookVersion, version_id)
    if version is None or version.book_id != book.id:
        raise NotFoundError(
            "VERSION_NOT_FOUND", f"Version {version_id} not in book {book_id}", id=version_id
        )
    return version


def create_annotation(
    db: Session,
    book_id: int,
    version_id: int,
    *,
    author_user_id: int,
    page: int,
    kind: str,
    geometry: dict[str, float],
    comment: str | None,
) -> BookAnnotation:
    """Persist a pin/highlight markup against a version. Geometry is normalized 0-1."""
    version = _get_version_in_book(db, book_id, version_id)
    if version.status == "approved":
        raise ValidationFailedError(
            "VERSION_LOCKED",
            "Cannot modify annotations on a signed version",
            version_id=version.id,
        )
    if version.status == "awaiting_scan":
        raise ValidationFailedError(
            "AWAITING_SCAN",
            "Annotations are not available while the form awaits its signed copy",
            version_id=version.id,
        )
    if kind not in _ANNOTATION_KINDS:
        raise ValidationFailedError("BAD_KIND", f"{kind!r} is not a valid annotation kind")
    if page < 1:
        raise ValidationFailedError("BAD_PAGE", "page must be >= 1")
    _validate_geometry(kind, geometry)
    ann = BookAnnotation(
        version_id=version.id,
        page=page,
        kind=kind,
        geometry=geometry,
        comment=(comment.strip() if comment and comment.strip() else None),
        author_user_id=author_user_id,
    )
    db.add(ann)
    db.commit()
    db.refresh(ann)
    return ann


def list_annotations(db: Session, book_id: int, version_id: int) -> list[BookAnnotation]:
    version = _get_version_in_book(db, book_id, version_id)
    return list(
        db.execute(
            select(BookAnnotation)
            .where(BookAnnotation.version_id == version.id)
            .order_by(BookAnnotation.created_at)
        ).scalars()
    )


def delete_annotation(
    db: Session, book_id: int, version_id: int, annotation_id: int, *, user_id: int
) -> None:
    version = _get_version_in_book(db, book_id, version_id)
    if version.status == "approved":
        raise ValidationFailedError(
            "VERSION_LOCKED",
            "Cannot modify annotations on a signed version",
            version_id=version.id,
        )
    ann = db.get(BookAnnotation, annotation_id)
    if ann is None or ann.version_id != version.id:
        raise NotFoundError(
            "ANNOTATION_NOT_FOUND", f"Annotation {annotation_id} not found", id=annotation_id
        )
    if ann.author_user_id != user_id:
        raise ValidationFailedError("NOT_AUTHOR", "You can only delete your own annotations")
    db.delete(ann)
    db.commit()


def _awaiting_assignments(user_id: int) -> Subquery:
    """One row per live book whose current version holds an actionable pending
    step for ``user_id``: the active-stage approver step or any pending
    non-approver step. Columns: ``book_id``, ``approver`` / ``reviewer`` (0/1,
    the raw step kinds held) and ``report`` (Report book, see ``is_report``).
    The SQL twin of ``your_step_kind``, shared by the list and the count.
    """
    # Mirrors `(s.kind or "approver") == "approver"` in your_step_kind.
    is_approver = func.coalesce(func.nullif(BookApprovalStep.kind, ""), "approver") == "approver"
    earlier = aliased(BookApprovalStep)
    active_approver = ~exists().where(
        earlier.version_id == BookApprovalStep.version_id,
        func.coalesce(func.nullif(earlier.kind, ""), "approver") == "approver",
        earlier.state != "approved",
        earlier.step_order < BookApprovalStep.step_order,
    )
    mine = (
        select(
            BookApprovalStep.version_id,
            func.max(is_approver.cast(Integer)).label("approver"),
            func.max((BookApprovalStep.kind == "reviewer").cast(Integer)).label("reviewer"),
        )
        .where(
            BookApprovalStep.assignee_user_id == user_id,
            BookApprovalStep.state == "pending",
            or_(~is_approver, active_approver),
        )
        .group_by(BookApprovalStep.version_id)
        .subquery()
    )
    newer = aliased(BookVersion)
    is_current = ~exists().where(
        newer.book_id == BookVersion.book_id, newer.version_no > BookVersion.version_no
    )
    report = and_(
        Book.category_id == "GS",
        Book.ref_number.startswith("REPORT-"),
        BookVersion.template_id == "Report",
    )
    return (
        select(
            Book.id.label("book_id"),
            mine.c.approver,
            mine.c.reviewer,
            report.label("report"),
        )
        .select_from(mine)
        .join(BookVersion, BookVersion.id == mine.c.version_id)
        .join(Book, Book.id == BookVersion.book_id)
        .where(Book.deleted_at.is_(None), is_current)
        .subquery()
    )


def list_awaiting(db: Session, *, user_id: int) -> list[Book]:
    """Books with a current pending step (approver OR reviewer) assigned to
    ``user_id``. Deliberately NOT filtered to ``Book.approval_state ==
    "pending"``: a reviewer's pending step remains actionable — late advisory
    feedback — after the signer has already approved, returned, or rejected
    the same revision.

    SQL narrows to candidate books before their chains load; ``your_step_kind``
    stays the final word on each candidate."""
    mine = _awaiting_assignments(user_id)
    candidates = select(mine.c.book_id).where(or_(mine.c.approver == 1, mine.c.reviewer == 1))
    stmt = (
        select(Book)
        .options(selectinload(Book.versions).selectinload(BookVersion.approval_steps))
        .where(Book.id.in_(candidates))
        .order_by(Book.created_at.desc())
    )
    return [
        book
        for book in db.execute(stmt).scalars().all()
        if your_step_kind(book, user_id) is not None
    ]


def awaiting_count(db: Session, *, user_id: int, reviewer_only: bool) -> int:
    """COUNT twin of ``list_awaiting`` for badges: live books whose current
    version has a pending step assigned to ``user_id``.

    ``reviewer_only`` includes Report managers: their approver step requests
    review, not a signature.
    """
    mine = _awaiting_assignments(user_id)
    counted = (
        or_(
            and_(mine.c.reviewer == 1, mine.c.approver == 0),
            and_(mine.c.report, mine.c.approver == 1),
        )
        if reviewer_only
        else or_(mine.c.approver == 1, mine.c.reviewer == 1)
    )
    return db.execute(select(func.count()).select_from(mine).where(counted)).scalar_one()


# Hours a record may sit at `awaiting_scan` before it starts nagging its owner.
# Normal turnaround is same-day, so 24h means "genuinely forgotten", not "in
# transit". Raise this if papers legitimately sit with a manager overnight.
SCANBACK_STALE_HOURS = 24


def list_awaiting_scan(
    db: Session,
    *,
    user_id: int | None,
    user: User | None = None,
    stale_hours: int = SCANBACK_STALE_HOURS,
) -> list[Book]:
    """Books stranded at ``awaiting_scan`` past the stale line, oldest first.

    ``user_id=None`` returns every user's rows (the Everyone scope); otherwise
    only books whose CURRENT version was created by ``user_id`` — that is the
    person holding the paper. ``submitted_by_user_id`` is NULL on this path and
    must not be used.

    The cutoff is LOCAL naive time on purpose: ``Book.created_at`` is stamped by
    ``document_service`` with ``datetime.now()``, unlike ``Document.created_at``.
    Comparing against ``datetime.now(UTC)`` reintroduces the +4h bug (f111177).
    """
    cutoff = datetime.now() - timedelta(hours=stale_hours)
    stmt = (
        select(Book)
        .options(selectinload(Book.versions))
        .where(Book.deleted_at.is_(None))
        .where(Book.approval_state == "awaiting_scan")
        .where(Book.created_at < cutoff)
        .order_by(Book.created_at)
    )
    if user is not None:
        visibility = user_visibility_clause(db, user)
        if visibility is not None:
            stmt = stmt.where(visibility)
    out: list[Book] = []
    for book in db.execute(stmt).scalars().all():
        if user_id is None:
            out.append(book)
            continue
        version = _current_version(book)
        if version is not None and version.created_by_user_id == user_id:
            out.append(book)
    return out


def your_step_kind(book: Book, user_id: int) -> str | None:
    """The caller's role on the current version's pending chain: 'approver',
    'reviewer', or None. Approver wins if (improbably) both match."""
    version = _current_version(book)
    if version is None:
        return None
    active_approver = _current_pending_step(book)
    pending = [
        s
        for s in version.approval_steps
        if s.state == "pending" and ((s.kind or "approver") != "approver" or s is active_approver)
    ]
    if any(
        _received_step_kind(book, s.kind) == "approver" and s.assignee_user_id == user_id
        for s in pending
    ):
        return "approver"
    if any(
        _received_step_kind(book, s.kind) == "reviewer" and s.assignee_user_id == user_id
        for s in pending
    ):
        return "reviewer"
    return None


# ---------------------------------------------------------------------------
# Approvals worklist (#31, revision-scoped) — GET /books/approval-log,
# GET /books/approval-summary, GET /books/approval-log/{book_id}/neighbors
# ---------------------------------------------------------------------------

_APPROVAL_VERDICTS: frozenset[str] = frozenset({"approved", "rejected", "returned"})
RECEIVED_KINDS: frozenset[str] = frozenset({"approver", "reviewer"})
RECEIVED_STATUSES: frozenset[str] = frozenset(
    {"pending", "returned", "approved", "rejected", "all"}
)
REVIEW_ALLOWED_STATUSES: frozenset[str] = frozenset({"pending", "all"})


class _WorklistRow(NamedTuple):
    book: Book
    version: BookVersion
    access_scope: Literal["full", "assigned_revision"]
    status: str
    assignment_version_no: int


def _current_pending_step_of_kind(
    book: Book,
    user_id: int,
    kind: str,
) -> BookApprovalStep | None:
    version = _current_version(book)
    if version is None:
        return None
    for step in version.approval_steps:
        if (
            _received_step_kind(book, step.kind) == kind
            and step.assignee_user_id == user_id
            and step.state == "pending"
            and ((step.kind or "approver") != "approver" or step is _current_pending_step(book))
        ):
            return step
    return None


def _history_assignment_version_no(book: Book, user_id: int, kind: str) -> int | None:
    """Newest assigned version, then latest decision, then greatest source id —
    a stable tie-break so an old pending step never outranks completed history."""
    candidates: list[tuple[int, datetime, int]] = []
    for version in book.versions:
        for step in version.approval_steps:
            if (
                _received_step_kind(book, step.kind) == kind
                and step.assignee_user_id == user_id
                and step.decided_at is not None
                and step.state != "pending"
            ):
                candidates.append((version.version_no, step.decided_at, step.id))
        for grant in version.revision_access:
            if _received_step_kind(book, grant.kind) == kind and grant.user_id == user_id:
                candidates.append((version.version_no, grant.decided_at, grant.id))
    if not candidates:
        return None
    candidates.sort()
    return candidates[-1][0]


def _worklist_candidate_book_ids(
    db: Session, *, user_id: int, kind: str, pending_only: bool = False
) -> set[int]:
    # Report managers retain approver steps, but belong in the review worklist.
    candidate_kinds = ("approver", "reviewer") if kind == "reviewer" else ("approver",)
    current_version_no = (
        select(func.max(BookVersion.version_no))
        .where(BookVersion.book_id == Book.id)
        .correlate(Book)
        .scalar_subquery()
    )
    pending = set(
        db.scalars(
            select(Book.id)
            .join(BookVersion, BookVersion.book_id == Book.id)
            .join(BookApprovalStep, BookApprovalStep.version_id == BookVersion.id)
            .where(
                Book.deleted_at.is_(None),
                BookVersion.version_no == current_version_no,
                BookApprovalStep.assignee_user_id == user_id,
                BookApprovalStep.kind.in_(candidate_kinds),
                BookApprovalStep.state == "pending",
            )
        )
    )
    if pending_only:
        return pending
    history_steps = set(
        db.scalars(
            select(BookApprovalStep.book_id)
            .join(Book, Book.id == BookApprovalStep.book_id)
            .where(
                Book.deleted_at.is_(None),
                BookApprovalStep.assignee_user_id == user_id,
                BookApprovalStep.kind.in_(candidate_kinds),
                BookApprovalStep.state != "pending",
                BookApprovalStep.decided_at.is_not(None),
            )
        )
    )
    history_grants = set(
        db.scalars(
            select(BookVersion.book_id)
            .join(BookRevisionAccess, BookRevisionAccess.version_id == BookVersion.id)
            .join(Book, Book.id == BookVersion.book_id)
            .where(
                Book.deleted_at.is_(None),
                BookRevisionAccess.user_id == user_id,
                BookRevisionAccess.kind.in_(candidate_kinds),
            )
        )
    )
    return pending | history_steps | history_grants


def _approval_worklist(db: Session, user: User, *, kind: str, status: str) -> list[_WorklistRow]:
    """Every book the caller has a current or retained ``kind`` relationship
    with, matching ``status``. Unsorted, unpaged — callers slice pages or
    derive counts/positions from the same set."""
    if kind not in RECEIVED_KINDS:
        raise ValidationFailedError("BAD_KIND", f"{kind!r} is not a valid received kind")
    if status not in RECEIVED_STATUSES:
        raise ValidationFailedError("BAD_STATUS", f"{status!r} is not a valid status")
    if kind == "reviewer" and status not in REVIEW_ALLOWED_STATUSES:
        raise ValidationFailedError("BAD_STATUS", "Review status must be 'pending' or 'all'")
    can_sign = kind == "approver" and perm_service.has_capability(db, user, "books.approve")
    # A "pending" row needs a pending step of the caller's; skip their signing history.
    book_ids = _worklist_candidate_book_ids(
        db, user_id=user.id, kind=kind, pending_only=status == "pending"
    )
    if not book_ids:
        return []
    stmt = (
        select(Book)
        .options(
            selectinload(Book.category),
            selectinload(Book.versions).selectinload(BookVersion.approval_steps),
            selectinload(Book.versions).selectinload(BookVersion.revision_access),
        )
        .where(Book.id.in_(book_ids))
    )
    out: list[_WorklistRow] = []
    for book in db.execute(stmt).scalars().all():
        pending_step = _current_pending_step_of_kind(book, user.id, kind)
        if pending_step is not None and kind == "approver" and not can_sign:
            pending_step = None
        if status == "pending" and pending_step is None:
            continue
        history_version_no = _history_assignment_version_no(book, user.id, kind)
        if pending_step is None and history_version_no is None:
            continue  # the capability gate above removed the caller's only claim
        try:
            access = resolve_book_read_access(db, user, book)
        except AppError:
            # A revoked retained grant (or any other lost-access case) still
            # leaves historical assignment provenance behind; that provenance
            # is not itself visibility. Skip the row rather than let one
            # inaccessible book fail the caller's whole worklist/summary.
            continue
        selected_version = next(v for v in book.versions if v.id == access.selected_version_id)
        if pending_step is not None:
            row_status = "pending"
            assignment_version_no = selected_version.version_no
        else:
            assert history_version_no is not None
            assignment_version_no = history_version_no
            row_status = book.approval_state if access.full_access else selected_version.status
        if status != "all" and row_status != status:
            continue
        out.append(
            _WorklistRow(
                book=book,
                version=selected_version,
                access_scope="full" if access.full_access else "assigned_revision",
                status=row_status,
                assignment_version_no=assignment_version_no,
            )
        )
    return out


def _worklist_submitted_at(row: _WorklistRow) -> datetime | None:
    context = row.version.approval_context if isinstance(row.version.approval_context, dict) else {}
    value = context.get("submitted_at")
    if isinstance(value, str):
        try:
            return datetime.fromisoformat(value)
        except ValueError:
            return None
    steps = [s.created_at for s in row.version.approval_steps if s.created_at is not None]
    return min(steps).replace(tzinfo=UTC) if steps else None


def _sort_worklist(rows: list[_WorklistRow], *, sort: str) -> list[_WorklistRow]:
    """Normalized submission time, nulls last in both directions, then stable
    Book ID ascending."""
    timed = [(row, _worklist_submitted_at(row)) for row in rows]
    with_ts = [(row, stamp) for row, stamp in timed if stamp is not None]
    with_ts.sort(
        key=lambda pair: (
            -pair[1].timestamp() if sort == "newest" else pair[1].timestamp(),
            pair[0].book.id,
        )
    )
    without_ts = sorted(
        (pair for pair in timed if pair[1] is None), key=lambda pair: pair[0].book.id
    )
    return [row for row, _ in (with_ts + without_ts)]


def _worklist_subject(book: Book, version: BookVersion) -> str | None:
    """The selected revision's own subject — never a different revision's,
    even for a full-access reader looking at history."""
    context = version.approval_context if isinstance(version.approval_context, dict) else {}
    value = context.get("subject")
    if isinstance(value, str):
        return value
    fields = version.fields
    if isinstance(fields, dict):
        value = fields.get("subject")
        if isinstance(value, str) and value.strip():
            return value.strip()
    current = _current_version(book)
    return book.subject if current is not None and current.id == version.id else None


def _worklist_doc_manager(
    db: Session,
    book: Book,
    version: BookVersion,
    *,
    full: bool,
    names_by_id: dict[int, str],
) -> tuple[int | None, str | None]:
    context = version.approval_context if isinstance(version.approval_context, dict) else {}
    raw_id = context.get("doc_manager_user_id")
    manager_id = raw_id if isinstance(raw_id, int) and not isinstance(raw_id, bool) else None
    manager_name = context.get("doc_manager_name")
    manager_name = manager_name if isinstance(manager_name, str) else None
    if manager_id is None and full and book.doc_manager_id is not None:
        mgr = db.get(Manager, book.doc_manager_id)
        if mgr is not None and mgr.user_id is not None:
            manager_id = mgr.user_id
            manager_name = names_by_id.get(mgr.user_id)
    return manager_id, manager_name


def _build_worklist_item(
    db: Session,
    row: _WorklistRow,
    *,
    names_by_id: tuple[dict[int, str], dict[int, str | None]],
) -> ApprovalLogItem:
    names_en_by_id, names_ar_by_id = names_by_id
    book, version, full = row.book, row.version, row.access_scope == "full"
    approver_steps = [
        s for s in version.approval_steps if _received_step_kind(book, s.kind) == "approver"
    ]
    signer_step = next((s for s in approver_steps if s.state == "pending"), None) or (
        approver_steps[-1] if approver_steps else None
    )
    context = version.approval_context if isinstance(version.approval_context, dict) else {}
    raw_priority = context.get("priority")
    priority = raw_priority if isinstance(raw_priority, str) else (book.priority if full else None)
    doc_manager_user_id, doc_manager_name = _worklist_doc_manager(
        db, book, version, full=full, names_by_id=names_en_by_id
    )
    raw_submitted_by_name = context.get("submitted_by_name")
    submitted_by_name = (
        raw_submitted_by_name
        if isinstance(raw_submitted_by_name, str)
        else (names_en_by_id.get(book.submitted_by_user_id or 0) if full else None)
    )
    raw_category_ar = context.get("category_name_ar")
    raw_category_en = context.get("category_name_en")
    category_name_ar = (
        raw_category_ar
        if isinstance(raw_category_ar, str)
        else (book.category.name_ar if full and book.category is not None else None)
    )
    category_name_en = (
        raw_category_en
        if isinstance(raw_category_en, str)
        else (book.category.name_en if full and book.category is not None else None)
    )
    verdict = row.status if row.status in _APPROVAL_VERDICTS else None
    submitter_key = context.get("submitted_by_user_id") or (
        book.submitted_by_user_id if full else None
    )
    decided_stamps = [s.decided_at for s in _approver_steps(version) if s.decided_at is not None]
    return ApprovalLogItem(
        book_id=book.id,
        ref_number=book.ref_number,
        subject=_worklist_subject(book, version),
        category_name_ar=category_name_ar,
        category_name_en=category_name_en,
        status=row.status,
        record_status=version.status,
        priority=priority,
        submitted_by_user_id=book.submitted_by_user_id if full else None,
        submitted_by_name=submitted_by_name,
        submitted_by_name_ar=context.get(
            "submitted_by_name_ar",
            names_ar_by_id.get(submitter_key) if isinstance(submitter_key, int) else None,
        ),
        doc_manager_user_id=doc_manager_user_id,
        doc_manager_name=doc_manager_name,
        doc_manager_name_ar=context.get(
            "doc_manager_name_ar",
            names_ar_by_id.get(doc_manager_user_id) if doc_manager_user_id is not None else None,
        ),
        approver_name=names_en_by_id.get(signer_step.assignee_user_id) if signer_step else None,
        approver_name_ar=(
            names_ar_by_id.get(signer_step.assignee_user_id) if signer_step else None
        ),
        reviewer_names=[
            names_en_by_id.get(s.assignee_user_id, "")
            for s in version.approval_steps
            if _received_step_kind(book, s.kind) == "reviewer"
        ],
        reviewer_names_ar=[
            names_ar_by_id.get(s.assignee_user_id)
            for s in version.approval_steps
            if _received_step_kind(book, s.kind) == "reviewer"
        ],
        submitted_at=_worklist_submitted_at(row),
        decided_at=(
            max(decided_stamps).replace(tzinfo=UTC) if verdict and decided_stamps else None
        ),
        verdict=verdict,
        document_id=version.document_id,
        version_id=version.id,
        version_no=version.version_no,
        assignment_version_no=row.assignment_version_no,
        assigned_signer_user_id=signer_step.assignee_user_id if signer_step else None,
        access_scope=row.access_scope,
    )


def _worklist_names(
    db: Session, rows: list[_WorklistRow]
) -> tuple[dict[int, str], dict[int, str | None]]:
    user_ids: set[int] = set()
    for row in rows:
        if row.access_scope == "full" and row.book.submitted_by_user_id is not None:
            user_ids.add(row.book.submitted_by_user_id)
        user_ids.update(s.assignee_user_id for s in row.version.approval_steps)
        context = (
            row.version.approval_context if isinstance(row.version.approval_context, dict) else {}
        )
        for key in ("submitted_by_user_id", "doc_manager_user_id"):
            raw = context.get(key)
            if isinstance(raw, int) and not isinstance(raw, bool):
                user_ids.add(raw)
    manager_ids = {
        row.book.doc_manager_id
        for row in rows
        if row.access_scope == "full" and row.book.doc_manager_id is not None
    }
    if manager_ids:
        user_ids.update(
            db.scalars(
                select(Manager.user_id).where(
                    Manager.id.in_(manager_ids), Manager.user_id.is_not(None)
                )
            )
        )
    return resolve_names_by_ids(db, user_ids), resolve_names_ar_by_ids(db, user_ids)


def _unseen_decisions_query(db: Session, user: User, *, after: datetime | None = None) -> Any:
    """One SQL definition shared by the list, count and acknowledgement paths."""
    # Visibility subqueries use BookVersion themselves; keep this joined version
    # aliased so SQLAlchemy cannot correlate their FROM clause away.
    version = aliased(BookVersion)
    outcome_step = aliased(BookApprovalStep)
    current_version_no = (
        select(func.max(BookVersion.version_no))
        .where(BookVersion.book_id == Book.id)
        .correlate(Book)
        .scalar_subquery()
    )
    stmt = (
        select(Book, version, BookApprovalStep)
        .join(version, version.book_id == Book.id)
        .join(BookApprovalStep, BookApprovalStep.version_id == version.id)
        .where(
            Book.deleted_at.is_(None),
            Book.voided_at.is_(None),
            Book.submitted_by_user_id == user.id,
            version.version_no == current_version_no,
            BookApprovalStep.book_id == Book.id,
            BookApprovalStep.kind == "approver",
            BookApprovalStep.state.in_(("approved", "rejected", "returned")),
            or_(
                BookApprovalStep.state != "approved",
                and_(
                    Book.approval_state == "approved",
                    BookApprovalStep.step_order
                    == select(func.max(outcome_step.step_order))
                    .where(
                        outcome_step.version_id == version.id,
                        outcome_step.kind == "approver",
                    )
                    .correlate(version)
                    .scalar_subquery(),
                ),
            ),
            BookApprovalStep.decided_at.is_not(None),
            BookApprovalStep.outcome_seen_at.is_(None),
            BookApprovalStep.assignee_user_id != user.id,
        )
    )
    if after is not None:
        stmt = stmt.where(BookApprovalStep.decided_at > after)
    visibility = user_visibility_clause(db, user)
    return stmt.where(visibility) if visibility is not None else stmt


def unseen_decisions(
    db: Session, user: User, *, limit: int | None = None, after: datetime | None = None
) -> list[tuple[Book, BookVersion, BookApprovalStep]]:
    stmt = _unseen_decisions_query(db, user, after=after).order_by(
        BookApprovalStep.decided_at.desc(), BookApprovalStep.id.desc()
    )
    if limit is not None:
        stmt = stmt.limit(limit)
    # is_report reads the current version; load it in one batch, not per record.
    stmt = stmt.options(selectinload(Book.versions))
    rows = cast(
        Sequence[tuple[Book, BookVersion, BookApprovalStep]], db.execute(stmt).tuples().all()
    )
    return list(rows)


def unseen_decision_count(db: Session, user: User, *, after: datetime | None = None) -> int:
    unseen = _unseen_decisions_query(db, user, after=after)
    return int(db.scalar(select(func.count()).select_from(unseen.subquery())) or 0)


def mark_decisions_seen(db: Session, user: User) -> None:
    ids = _unseen_decisions_query(db, user).with_only_columns(BookApprovalStep.id)
    db.execute(
        update(BookApprovalStep)
        .where(BookApprovalStep.id.in_(ids))
        .values(outcome_seen_at=datetime.now(UTC).replace(tzinfo=None)),
        execution_options={"synchronize_session": "fetch"},
    )
    db.commit()


def _sent_worklist_rows(
    db: Session,
    user: User,
    *,
    status: str,
) -> list[_WorklistRow]:
    stmt = (
        select(Book)
        .options(
            selectinload(Book.category),
            selectinload(Book.versions).selectinload(BookVersion.approval_steps),
        )
        .where(Book.deleted_at.is_(None), Book.submitted_by_user_id == user.id)
    )
    visibility = user_visibility_clause(db, user)
    if visibility is not None:
        stmt = stmt.where(visibility)
    if status != "all":
        stmt = stmt.where(Book.approval_state == status)
    return [
        _WorklistRow(
            book=book,
            version=current,
            access_scope="full",
            status=book.approval_state,
            assignment_version_no=current.version_no,
        )
        for book in db.execute(stmt).scalars().all()
        if (current := _current_version(book)) is not None
    ]


def _sent_counts(db: Session, user: User) -> dict[str | None, int]:
    """The caller's visible submissions by approval state."""
    stmt = (
        select(Book.approval_state, func.count())
        .where(Book.deleted_at.is_(None), Book.submitted_by_user_id == user.id)
        .group_by(Book.approval_state)
    )
    visibility = user_visibility_clause(db, user)
    if visibility is not None:
        stmt = stmt.where(visibility)
    return {state: count for state, count in db.execute(stmt).tuples()}


def approval_log_sent(
    db: Session,
    *,
    user: User,
    limit: int,
    offset: int,
    status: str = "all",
    sort: str = "newest",
) -> tuple[list[ApprovalLogItem], int]:
    """Books the caller submitted for approval — their outbox. Current
    pending submissions unless ``status`` narrows to one aggregate state."""
    counts = _sent_counts(db, user)
    total = sum(counts.values()) if status == "all" else counts.get(status, 0)
    ordered = _sort_worklist(
        _sent_worklist_rows(db, user, status=status),
        sort=sort,
    )[offset : offset + limit]
    names_by_id = _worklist_names(db, ordered)
    items = [_build_worklist_item(db, row, names_by_id=names_by_id) for row in ordered]
    for item, row in zip(items, ordered, strict=True):
        final_order = max((step.step_order for step in _approver_steps(row.version)), default=-1)
        item.outcome_unseen = row.book.voided_at is None and any(
            step.kind == "approver"
            and step.state in ("approved", "rejected", "returned")
            and (
                step.state != "approved"
                or (row.book.approval_state == "approved" and step.step_order == final_order)
            )
            and step.decided_at is not None
            and step.outcome_seen_at is None
            and step.assignee_user_id != user.id
            for step in row.version.approval_steps
        )
    return items, total


def approval_log_received(
    db: Session,
    *,
    user: User,
    kind: str = "approver",
    status: str = "pending",
    sort: str = "newest",
    limit: int,
    offset: int,
) -> tuple[list[ApprovalLogItem], int]:
    """The caller's received worklist for one responsibility — a current
    pending assignment or retained history, one row per Book, no cutoff."""
    rows = _sort_worklist(_approval_worklist(db, user, kind=kind, status=status), sort=sort)
    page = rows[offset : offset + limit]
    names_by_id = _worklist_names(db, page)
    items = [_build_worklist_item(db, row, names_by_id=names_by_id) for row in page]
    return items, len(rows)


def approval_log_neighbors(
    db: Session,
    *,
    user: User,
    scope: str,
    kind: str,
    status: str,
    sort: str,
    book_id: int,
    version_id: int | None,
) -> tuple[int | None, int, ApprovalLogItem | None, ApprovalLogItem | None]:
    """``(position, total, previous, next)`` in the same filtered/ordered
    worklist the log page uses — no full client download."""

    rows = (
        _sort_worklist(_approval_worklist(db, user, kind=kind, status=status), sort=sort)
        if scope == "received"
        else _sort_worklist(_sent_worklist_rows(db, user, status=status), sort=sort)
    )
    index = next(
        (
            i
            for i, row in enumerate(rows)
            if row.book.id == book_id and (version_id is None or row.version.id == version_id)
        ),
        None,
    )
    if index is None:
        return None, len(rows), None, None
    window = [i for i in (index - 1, index + 1) if 0 <= i < len(rows)]
    names_by_id = _worklist_names(db, [rows[i] for i in window])
    previous = (
        _build_worklist_item(db, rows[index - 1], names_by_id=names_by_id) if index > 0 else None
    )
    following = (
        _build_worklist_item(db, rows[index + 1], names_by_id=names_by_id)
        if index + 1 < len(rows)
        else None
    )
    return index + 1, len(rows), previous, following


def approval_summary(db: Session, user: User) -> ApprovalSummaryResponse:
    """Counts + oldest row for the generic Approvals landing rule, over the
    caller's FULL authorized set (not one page)."""
    can_sign = perm_service.has_capability(db, user, "books.approve")
    signature_rows = _approval_worklist(db, user, kind="approver", status="pending")
    review_rows = _approval_worklist(db, user, kind="reviewer", status="pending")
    can_view_sent = perm_service.can_open_papers(db, user)
    submitted = _sent_counts(db, user) if can_view_sent else {}
    sent_total = submitted.get("pending", 0)
    sent_items: list[ApprovalLogItem] = []
    if sent_total:
        sent_items, _ = approval_log_sent(
            db, user=user, limit=1, offset=0, status="pending", sort="oldest"
        )
    # Signer-returned submissions only: records this caller SENT that a
    # signer returned for changes — not their own received-approver history.
    returned_total = submitted.get("returned", 0)

    def _oldest(rows: list[_WorklistRow]) -> ApprovalLogItem | None:
        if not rows:
            return None
        newest_first = _sort_worklist(rows, sort="oldest")[:1]
        return _build_worklist_item(
            db, newest_first[0], names_by_id=_worklist_names(db, newest_first)
        )

    available_kinds: list[Literal["approver", "reviewer"]] = []
    # The full history is loaded only when nothing cheaper answers the question.
    if can_sign or _approval_worklist(db, user, kind="approver", status="all"):
        available_kinds.append("approver")
    if review_rows or _approval_worklist(db, user, kind="reviewer", status="all"):
        available_kinds.append("reviewer")
    actionable_books = {row.book.id for row in signature_rows} | {
        row.book.id for row in review_rows
    }
    return ApprovalSummaryResponse(
        can_view_sent=can_view_sent,
        available_received_kinds=available_kinds,
        signature=ApprovalSummaryBucket(count=len(signature_rows), oldest=_oldest(signature_rows)),
        review=ApprovalSummaryBucket(count=len(review_rows), oldest=_oldest(review_rows)),
        sent=ApprovalSummaryBucket(count=sent_total, oldest=sent_items[0] if sent_items else None),
        returned_count=returned_total,
        actionable_count=len(actionable_books),
    )


def folder_filing_details(
    db: Session, folder_id: int, book_ids: list[int]
) -> dict[int, tuple[str | None, str | None, datetime]]:
    """Filing provenance for the visible page only, with batched name resolution."""
    if not book_ids:
        return {}
    filed = db.scalars(
        select(BookFolderItem).where(
            BookFolderItem.folder_id == folder_id, BookFolderItem.book_id.in_(book_ids)
        )
    ).all()
    user_ids = {item.added_by_user_id for item in filed}
    names = resolve_names_by_ids(db, user_ids)
    names_ar = resolve_names_ar_by_ids(db, user_ids)
    return {
        item.book_id: (
            names.get(item.added_by_user_id),
            names_ar.get(item.added_by_user_id),
            # Stored naive UTC and assigned after validation, so tag it as ORMBase would.
            item.created_at.replace(tzinfo=UTC),
        )
        for item in filed
    }


def user_display_name(db: Session, user: User) -> str:
    """Public form of the display-name resolution for an already-fetched user."""
    return _resolve_user_name(db, user)


def _resolve_user_name(db: Session, user: User) -> str:
    """Display name precedence: linked employee's English name → display_name → email."""
    employee = db.get(Employee, user.employee_id) if user.employee_id else None
    if employee is not None:
        return employee.name_en
    if user.display_name:
        return user.display_name
    return user.email


def resolve_names_by_ids(db: Session, user_ids: set[int]) -> dict[int, str]:
    """Batch version of :func:`_resolve_user_name` for a set of user ids — one
    query for the users and one for their linked employees, instead of two
    ``db.get`` per user. Same name precedence. Use when resolving submitter /
    reviewer names across a list (avoids the N+1 the audit flagged)."""
    if not user_ids:
        return {}
    users = db.execute(select(User).where(User.id.in_(user_ids))).scalars().all()
    emp_ids = {u.employee_id for u in users if u.employee_id}
    emps: dict[str, Employee] = {}
    if emp_ids:
        emps = {
            e.id: e for e in db.execute(select(Employee).where(Employee.id.in_(emp_ids))).scalars()
        }
    out: dict[int, str] = {}
    for u in users:
        emp = emps.get(u.employee_id) if u.employee_id else None
        out[u.id] = emp.name_en if emp is not None else (u.display_name or u.email)
    return out


def resolve_names_ar_by_ids(db: Session, user_ids: set[int]) -> dict[int, str | None]:
    """Linked employee Arabic names in one batch; missing names stay null."""
    if not user_ids:
        return {}
    return dict(
        db.execute(
            select(User.id, Employee.name_ar)
            .outerjoin(Employee, User.employee_id == Employee.id)
            .where(User.id.in_(user_ids))
        ).all()
    )


def resolve_titles_by_ids(
    db: Session, user_ids: set[int]
) -> dict[int, tuple[str | None, str | None]]:
    """Linked employee designations in one batch; missing titles stay null."""
    if not user_ids:
        return {}
    return {
        user_id: (title, title_ar)
        for user_id, title, title_ar in db.execute(
            select(User.id, Employee.position, Employee.position_ar)
            .outerjoin(Employee, User.employee_id == Employee.id)
            .where(User.id.in_(user_ids))
        )
    }


def submitter_name(db: Session, book: Book) -> str | None:
    """Resolve the display name of the user who submitted ``book`` for approval."""
    if book.submitted_by_user_id is None:
        return None
    user = db.get(User, book.submitted_by_user_id)
    return _resolve_user_name(db, user) if user is not None else None


def submitter_g_number(db: Session, book: Book) -> str | None:
    """Return the G-number (employee_id) of the user who submitted ``book``."""
    if book.submitted_by_user_id is None:
        return None
    u = db.get(User, book.submitted_by_user_id)
    return u.employee_id if (u and u.employee_id) else None


def resolve_user_name_by_id(db: Session, user_id: int) -> str | None:
    """Resolve display name for any user id — used when building version payloads."""
    user = db.get(User, user_id)
    return _resolve_user_name(db, user) if user is not None else None


def list_approver_candidates(db: Session) -> list[ApproverOptionRead]:
    """Return active users who hold the ``books.approve`` capability.

    Admins always qualify (they hold all capabilities). For other roles,
    capability is resolved via perm_service (role defaults + per-user overrides).
    Locked / disabled / pending users are excluded.

    Display name: linked employee's English name, then user.display_name, then email.
    Lives in book_service because it returns a book-domain schema type and is the
    natural companion to submit_for_approval; name-resolution mirrors auth_service.admin_read.
    """
    users = (
        db.execute(select(User).where(User.status == "active").order_by(User.id)).scalars().all()
    )
    names = resolve_names_by_ids(db, {user.id for user in users})
    names_ar = resolve_names_ar_by_ids(db, {user.id for user in users})
    branch_user_ids = manager_service.branch_manager_user_ids(db)

    deactivated = manager_service.deactivated_account_ids(db)

    out: list[ApproverOptionRead] = []
    for user in users:
        if user.id in deactivated or not perm_service.has_capability(db, user, "books.approve"):
            continue
        # Lenient by design: a signature-less approver is still eligible to be
        # picked here — the signature is enforced later, at sign-time, and the
        # submit dialog shows a "no signature on file" warning. Filtering them
        # out here empties the picker and hides the Submit button entirely when
        # no approver happens to have a signature yet.
        out.append(
            ApproverOptionRead(
                id=user.id,
                name=names[user.id],
                name_ar=names_ar.get(user.id),
                is_default=user.is_default_manager,
                is_branch_manager=user.id in branch_user_ids,
            )
        )
    return out


# ---------------------------------------------------------------------------
# Reviewer actions (Task 5)
# ---------------------------------------------------------------------------

_REVIEW_DECISIONS: frozenset[str] = frozenset({"reviewed", "changes_requested"})


def _my_pending_reviewer_step(book: Book, user_id: int) -> BookApprovalStep | None:
    version = _current_version(book)
    if version is None:
        return None
    for s in version.approval_steps:
        if s.kind == "reviewer" and s.assignee_user_id == user_id and s.state == "pending":
            return s
    return None


def record_review(
    db: Session,
    book_id: int,
    *,
    user_id: int,
    version_id: int,
    decision: str,
    note: str | None = None,
) -> Book:
    """Record an advisory reviewer verdict. Never recomputes approval_state."""
    if decision not in _REVIEW_DECISIONS:
        raise ValidationFailedError("BAD_DECISION", f"{decision!r} is not a valid review decision")
    book = _get_book_with_versions(db, book_id)
    _require_current_revision(db, book, version_id)
    _require_assignment_action(db, book, user_id, reviewer=True)
    step = _my_pending_reviewer_step(book, user_id)
    if step is None:
        raise ValidationFailedError("NOT_A_REVIEWER", "You have no pending review on this record")
    if decision == "changes_requested" and not (note and note.strip()):
        raise ValidationFailedError("REASON_REQUIRED", "A note is required to request changes")
    step.state = decision
    step.note = note.strip() if note and note.strip() else None
    step.decided_at = datetime.now(UTC).replace(tzinfo=None)
    version = _current_version(book)
    assert version is not None
    retain_revision_access(db, version, step)
    db.commit()
    db.refresh(book)
    return book


def mark_seen(db: Session, book_id: int, *, user_id: int) -> bool:
    """Acknowledge the assignee's first view and the submitter's current outcome."""
    book = _get_book_with_versions(db, book_id)
    version = _current_version(book)
    if version is None:
        return False
    now = datetime.now(UTC).replace(tzinfo=None)
    changed = False
    for step in version.approval_steps:
        if step.assignee_user_id == user_id and step.seen_at is None:
            step.seen_at = now
            changed = True
            break
    if book.submitted_by_user_id == user_id and (user := db.get(User, user_id)) is not None:
        stmt = _unseen_decisions_query(db, user).where(Book.id == book_id)
        outcomes = cast(
            Sequence[BookApprovalStep],
            db.scalars(stmt.with_only_columns(BookApprovalStep)).all(),
        )
        for outcome in outcomes:
            outcome.outcome_seen_at = now
            changed = True
    if changed:
        db.commit()
    return changed


def add_reviewers(db: Session, book_id: int, *, user_ids: Sequence[int]) -> Book:
    """Append advisory reviewer steps to the current pending version. Skips the
    approver and existing reviewers; requires the book to be pending."""
    book = _get_book_with_versions(db, book_id)
    if book.approval_state != "pending":
        raise ValidationFailedError(
            "NOT_PENDING", "Reviewers can only be added to a pending record"
        )
    version = _current_version(book)
    assert version is not None
    if version.approval_context is None:
        timestamps = [step.created_at for step in version.approval_steps if step.created_at]
        capture_approval_context(
            db,
            book,
            version,
            submitted_by_user_id=book.submitted_by_user_id,
            submitted_at=min(timestamps) if timestamps else None,
        )
    existing = {s.assignee_user_id for s in version.approval_steps}
    next_order = max((s.step_order for s in version.approval_steps), default=-1) + 1
    for uid in user_ids:
        if uid in existing:
            continue
        u = db.get(User, uid)
        if u is None or u.status != "active":
            raise ValidationFailedError(
                "REVIEWER_NOT_ELIGIBLE", f"Reviewer {uid} is not an active user"
            )
        version.approval_steps.append(
            BookApprovalStep(
                book_id=book.id,
                step_order=next_order,
                stage_label="Review",
                assignee_user_id=uid,
                kind="reviewer",
                state="pending",
            )
        )
        existing.add(uid)
        next_order += 1
    db.commit()
    db.refresh(book)
    return book


def remove_reviewer(db: Session, book_id: int, *, user_id: int) -> Book:
    """Drop a pending reviewer step (no-op if absent). Never touches the approver."""
    book = _get_book_with_versions(db, book_id)
    version = _current_version(book)
    if version is not None:
        for s in list(version.approval_steps):
            if s.kind == "reviewer" and s.assignee_user_id == user_id and s.state == "pending":
                version.approval_steps.remove(s)
        db.commit()
        db.refresh(book)
    return book


def list_reviewer_candidates(db: Session) -> list[ApproverOptionRead]:
    """Active accounts pickable as reviewers (any active user; no signature needed)."""
    users = (
        db.execute(select(User).where(User.status == "active").order_by(User.id)).scalars().all()
    )
    names = resolve_names_by_ids(db, {user.id for user in users})
    names_ar = resolve_names_ar_by_ids(db, {user.id for user in users})
    return [
        ApproverOptionRead(id=u.id, name=names[u.id], name_ar=names_ar.get(u.id), is_default=False)
        for u in users
    ]


def resolve_doc_manager_user(db: Session, book: Book) -> tuple[int | None, str | None, bool]:
    """(user_id, display_name, has_signature) of the account linked to the doc's
    manager. has_signature drives the submit dialog's 'add a signature' warning."""
    if book.doc_manager_id is None:
        return None, None, False
    mgr = db.get(Manager, book.doc_manager_id)
    if mgr is None or mgr.user_id is None:
        return None, None, False
    user = db.get(User, mgr.user_id)
    # Same resolution as sign-time: the linked employee's profile signature,
    # or the unlinked account's own signature — else the dialog warns about a
    # signature the signer actually has.
    has_sig = user is not None and user_signature_service.resolve_signature(user) is not None
    return mgr.user_id, resolve_user_name_by_id(db, mgr.user_id), has_sig


def build_step_read(db: Session, step: BookApprovalStep) -> BookApprovalStepRead:
    """Serialize a step with the assignee's resolved display name."""
    item = BookApprovalStepRead.model_validate(step)
    item.assignee_name = resolve_user_name_by_id(db, step.assignee_user_id)
    item.assignee_name_ar = resolve_names_ar_by_ids(db, {step.assignee_user_id}).get(
        step.assignee_user_id
    )
    return item


# ---------------------------------------------------------------------------
# Attachment helpers (mirrors ledger_service)
# ---------------------------------------------------------------------------


def _safe_filename(raw: str) -> str:
    """Strip directory components and forbidden chars."""
    candidate = raw.replace("\\", "/").rsplit("/", 1)[-1]
    candidate = Path(candidate).name
    cleaned = _UNSAFE_CHARS.sub("_", candidate).strip(". ")
    if not cleaned:
        raise ValidationFailedError("BOOK_BAD_FILENAME", "Filename is empty or invalid", raw=raw)
    return cleaned


def _book_attachment_dir(book_id: int) -> Path:
    """Absolute path to the attachment folder for one book."""
    return get_settings().data_dir / "book_attachments" / str(book_id)


def resolve_attachment_path(relative_path: str) -> Path | None:
    """Resolve a stored attachment path (relative to ``data_dir``) to an
    absolute path on disk, with a containment check. Returns ``None`` when
    the resolved path is missing or escapes the data dir."""
    data_dir = get_settings().data_dir.resolve()
    candidate = (data_dir / relative_path).resolve()
    if data_dir not in candidate.parents and candidate != data_dir:
        return None
    if not candidate.is_file():
        return None
    return candidate


# ---------------------------------------------------------------------------
# Imported-record document resolution
#
# v3-imported books store the file's OLD absolute location in ``doc_path``
# (e.g. ``Y:\...\employee_files\G3289\leaves\LeaveApp_...docx`` or a UNC /
# per-user AppData path) and carry no generated Document/BookVersion. The
# importer already copied the file into the employee's vault, so we locate it
# there by (G-number + filename stem) and serve it in place — no DB rewrite,
# no second copy. A .pdf rendition (if present) is preferred for inline view.
# ---------------------------------------------------------------------------


@lru_cache(maxsize=4096)
def _resolve_imported_paths(
    doc_path: str, employee_id: str | None
) -> tuple[str | None, str, str] | None:
    """Find the local vault file for an imported record.

    Returns ``(pdf_rel, original_rel, filename)`` where ``*_rel`` are
    ``data_dir``-relative POSIX paths (``pdf_rel`` is ``None`` when no PDF
    rendition exists) and ``filename`` is the original file's name. Returns
    ``None`` when nothing matches in the employee's vault.

    Memoised: ``doc_path``/``employee_id`` are stable per book, so the first
    request warms the cache and later ones skip the filesystem walk.
    """
    if not employee_id:
        return None
    settings = get_settings()
    base = settings.vault_dir / employee_id
    if not base.is_dir():
        return None
    stem = PurePath(doc_path.replace("\\", "/")).stem
    matches = [p for p in base.rglob("*") if p.is_file() and p.stem == stem]
    if not matches:
        return None
    data_dir = settings.data_dir.resolve()

    def rel(p: Path) -> str:
        return p.resolve().relative_to(data_dir).as_posix()

    pdf = next((p for p in matches if p.suffix.lower() == ".pdf"), None)
    original = pdf or matches[0]
    return (rel(pdf) if pdf is not None else None, rel(original), original.name)


def imported_document_of(book: Book) -> ImportedDocRead | None:
    """Build the ``ImportedDocRead`` payload for a book, or ``None``.

    Only applies to imported records: a book with a stale ``doc_path`` and no
    current-version generated document. Books with a real generated Document
    are served by the normal ``/documents/{id}/download`` path and return
    ``None`` here so the client doesn't show a duplicate paper.
    """
    if not book.doc_path:
        return None
    current = book.versions[-1] if book.versions else None
    if current is not None and current.document_id is not None:
        return None
    resolved = _resolve_imported_paths(book.doc_path, book.employee_id)
    if resolved is None:
        return None
    pdf_rel, _original_rel, filename = resolved
    fmt = filename.rsplit(".", 1)[-1].lower() if "." in filename else ""
    base = f"/api/v1/books/{book.id}/imported-document"
    return ImportedDocRead(
        pdf_url=(f"{base}?format=pdf" if pdf_rel is not None else None),
        download_url=f"{base}?format=original",
        filename=filename,
        format=fmt,
    )


def resolve_imported_file(book: Book, *, prefer: str) -> Path | None:
    """Resolve an imported record to the absolute vault file to serve.

    ``prefer='pdf'`` returns the PDF rendition (``None`` if absent);
    ``prefer='original'`` returns the best available file in its stored format.
    Reuses ``resolve_attachment_path`` for the containment + existence guard.
    """
    if not book.doc_path:
        return None
    resolved = _resolve_imported_paths(book.doc_path, book.employee_id)
    if resolved is None:
        return None
    pdf_rel, original_rel, _filename = resolved
    rel = pdf_rel if prefer == "pdf" else original_rel
    if rel is None:
        return None
    return resolve_attachment_path(rel)


def _image_to_pdf_bytes(data: bytes, ext: str) -> bytes:
    """Convert an uploaded image scan to a one-page PDF byte stream.

    The scan-back flip stores the upload as ``signed_pdf_path``, and every
    consumer of that column (the locked-document download, the film-strip
    signed frame) assumes a renderable PDF — a raw JPEG/PNG there would
    download as a corrupt renamed ``.pdf`` and fail pdf.js. Raises 422 when
    the bytes are not a readable image.
    """
    import pymupdf  # PyMuPDF — heavyweight; only the scan-back flip pays for it

    try:
        with pymupdf.open(stream=data, filetype=ext.lstrip(".")) as img:
            pdf_bytes: bytes = img.convert_to_pdf()
    except Exception as exc:
        raise ValidationFailedError(
            "BOOK_SCAN_CONVERT_FAILED",
            "Could not read the scanned image; upload a valid PDF, PNG or JPEG scan",
        ) from exc
    return pdf_bytes


def _unique_attachment_dest(target_dir: Path, name: str) -> Path:
    """First non-existing path for ``name`` (``name``, ``stem-2.ext``, ``stem-3.ext``…).

    An upload must never silently overwrite an earlier file's bytes: stored
    ``attachment_paths`` / ``signed_pdf_path`` entries keep pointing at the old
    name, so an overwrite would swap a filed paper's content — including the
    locked signed artifact — with no state change.
    """
    dest = target_dir / name
    if not dest.exists():
        return dest
    stem = Path(name).stem
    suffix = Path(name).suffix
    counter = 2
    while True:
        candidate = target_dir / f"{stem}-{counter}{suffix}"
        if not candidate.exists():
            return candidate
        counter += 1


def add_attachment(
    db: Session,
    book_id: int,
    filename: str,
    data: bytes,
    *,
    user: User | None = None,
    as_signed: bool = False,
) -> Book:
    """Save ``data`` under ``data/book_attachments/<book_id>/`` and update the row.

    Scan-back flip (spec 2026-06-11 §4): when the book is a ``scan``-path form
    sitting in ``awaiting_scan``, the uploaded file IS the signed copy — it is
    written to the current version's ``signed_pdf_path`` (not appended to
    ``attachment_paths``), stamped with the uploading ``user``, and the book
    flips to ``approved``. The flipped artifact is always stored as a real PDF
    (image scans are converted) under a version-scoped name
    (``signed-v<n>.pdf``). Every other upload appends normally; filename
    collisions are de-duped so no upload overwrites an earlier file's bytes.
    """
    book = get_book(db, book_id)

    if len(data) == 0:
        raise ValidationFailedError("BOOK_EMPTY_FILE", "Uploaded file is empty")
    if len(data) > MAX_ATTACHMENT_BYTES:
        raise ValidationFailedError(
            "BOOK_FILE_TOO_LARGE",
            f"File exceeds {MAX_ATTACHMENT_BYTES} bytes",
            max_bytes=MAX_ATTACHMENT_BYTES,
            size=len(data),
        )

    safe_name = _safe_filename(filename)
    ext = Path(safe_name).suffix.lower()
    if ext not in ALLOWED_DOC_EXTS:
        raise ValidationFailedError(
            "BOOK_BAD_EXTENSION",
            f"File type {ext!r} is not allowed",
            allowed=sorted(ALLOWED_DOC_EXTS),
        )

    version = _current_version(book)
    barcodes = []
    if version is not None and version.template_id == "General Book":
        from app.core.extraction.ocr import decode_codes_from_bytes

        barcodes = [code for code in decode_codes_from_bytes(data) if code.source == "code39"]
    # Reading barcodes takes seconds: a manager may have decided meanwhile.
    book = _reload_book(db, book_id)
    version = _current_version(book)
    if barcodes:
        if any(code.ref.casefold() != book.ref_number.casefold() for code in barcodes):
            raise ValidationFailedError(
                "BOOK_BARCODE_REF_MISMATCH",
                "الرقم المرجعي في الباركود لا يطابق السجل المحدد",
            )
        if book.approval_state != "awaiting_scan":
            raise ValidationFailedError(
                "BOOK_NOT_AWAITING_SCAN",
                "هذا السجل غير جاهز لاستلام النسخة الموقعة",
            )

    # Decide the branch BEFORE writing: the flip changes the file's on-disk name
    # and (for image scans) its format.
    # awaiting_scan flips on ANY attach (the scan IS the signature for scan-path
    # forms). Draft (none) / Pending get the flip only on an explicit as_signed —
    # the user answered "yes, this is the signed copy" in the UI.
    flip_version = (
        version
        if version is not None
        and (
            book.approval_state == "awaiting_scan"
            or (as_signed and book.approval_state in ("none", "pending"))
        )
        else None
    )
    if flip_version is not None:
        # Recording a physically-signed paper. Authority is the route gate
        # (books.edit) — unified across all flip states; the real signature is
        # on the paper, the app user is recording it.
        if ext != ".pdf":
            data = _image_to_pdf_bytes(data, ext)
        # Deterministic version-scoped name; the collision de-dup below means no
        # later upload can overwrite the signed artifact's bytes.
        safe_name = f"signed-v{flip_version.version_no}.pdf"

    target_dir = _book_attachment_dir(book_id)
    target_dir.mkdir(parents=True, exist_ok=True)
    dest = _unique_attachment_dest(target_dir, safe_name)

    # Containment check: dest must be under data_dir.
    data_dir = get_settings().data_dir.resolve()
    dest_resolved = dest.resolve()
    if data_dir not in dest_resolved.parents:
        raise AppError(
            "BOOK_PATH_ESCAPE",
            "Resolved attachment path escaped the data directory",
            http_status=500,
        )
    dest.write_bytes(data)
    log.info("book attachment: book=%d -> %s (%d bytes)", book_id, dest.name, len(data))

    rel_path = dest_resolved.relative_to(data_dir).as_posix()

    if flip_version is not None:
        # Preserve the uploaded scan as the fixed signed base, then publish the
        # current included papers after it.
        from app.services import included_papers_service

        version = flip_version

        if version.document_id is not None:
            try:
                included_papers_service.publish_signed_package(
                    db,
                    book,
                    version,
                    dest_resolved,
                    physical_scan=True,
                )
            except Exception:
                with contextlib.suppress(OSError):
                    dest_resolved.unlink()
                raise
        else:
            version.signed_base_pdf_path = rel_path
            version.signed_pdf_path = rel_path
            version.signed_embedded_paper_ids = []
            included_papers_service.advance_package_revision(db, book)
        version.signed_by_user_id = user.id if user is not None else None
        version.signed_at = datetime.now(UTC).replace(tzinfo=None)
        # The scan IS the manager's signature → finalize the pending APPROVER
        # step only. Reviewer steps are advisory (reviewer-approvals, 2026-06-23)
        # and must NOT be flipped to approved by a scan; they freeze in place.
        for step in _approver_steps(version):
            if step.state == "pending":
                step.state = "approved"
                if user is not None and step.assignee_user_id == user.id:
                    step.decided_at = version.signed_at
                    retain_revision_access(db, version, step)
        version.status = "approved"
        book.approval_state = "approved"
        book.send_state = "confirmed"
        inmate_violation_whatsapp.queue_send(db, version)
        # The flip is a signing, so it files like one in the Correspondence Log.
        try:
            from app.services import correspondence_service

            correspondence_service.log_event(
                db,
                trigger="book_signed",
                source_kind="generated_doc",
                source_book_id=book.id,
                subject=(book.subject or book.ref_number)[:255],
                employee_id=book.employee_id,
                submitter=(user.employee_id if user is not None else None),
                entry_date=(version.signed_at.date() if version.signed_at else date.today()),
                condition_fields={"category": book.category_id},
                direction="outgoing",
            )
        except Exception:
            log.warning(
                "correspondence auto-log failed on scan-back sign for book %s",
                book.id,
                exc_info=True,
            )
    else:
        current_paths: list[str] = list(book.attachment_paths or [])
        current_paths.append(rel_path)
        book.attachment_paths = current_paths

        # ── Phase 3: file the stamped intake scan in the shared Correspondence Log. ──
        try:
            from app.services import correspondence_service

            correspondence_service.log_event(
                db,
                trigger="intake_classified",
                source_kind="intake_scan",
                source_book_id=book.id,
                subject=(book.subject or book.ref_number)[:255],
                employee_id=book.employee_id,
                submitter=None,
                entry_date=date.today(),
                condition_fields={"kind": "incoming"},
                direction="incoming",
            )
        except Exception:
            log.warning(
                "correspondence auto-log failed on intake attach for book %s",
                book.id,
                exc_info=True,
            )
    # A plain append is not an approval transition, so it never notifies.
    _commit_approval_state(
        db, book, user_id=user.id if user is not None else None, notify=flip_version is not None
    )
    return book


def replace_attachment(db: Session, book_id: int, index: int, filename: str, data: bytes) -> Book:
    """Swap the file at ``attachment_paths[index]`` for ``data`` (undo a wrong
    upload) while keeping the index stable. Validates like ``add_attachment``;
    unlinks the previous file. Raises ``NotFoundError`` on an out-of-range index."""
    book = get_book(db, book_id)
    paths = list(book.attachment_paths or [])
    if index < 0 or index >= len(paths):
        raise NotFoundError("ATTACHMENT_NOT_FOUND", "attachment not found", index=index)
    if len(data) == 0:
        raise ValidationFailedError("BOOK_EMPTY_FILE", "Uploaded file is empty")
    if len(data) > MAX_ATTACHMENT_BYTES:
        raise ValidationFailedError(
            "BOOK_FILE_TOO_LARGE",
            f"File exceeds {MAX_ATTACHMENT_BYTES} bytes",
            max_bytes=MAX_ATTACHMENT_BYTES,
            size=len(data),
        )
    safe_name = _safe_filename(filename)
    ext = Path(safe_name).suffix.lower()
    if ext not in ALLOWED_DOC_EXTS:
        raise ValidationFailedError(
            "BOOK_BAD_EXTENSION",
            f"File type {ext!r} is not allowed",
            allowed=sorted(ALLOWED_DOC_EXTS),
        )
    target_dir = _book_attachment_dir(book_id)
    target_dir.mkdir(parents=True, exist_ok=True)
    dest = _unique_attachment_dest(target_dir, safe_name)
    data_dir = get_settings().data_dir.resolve()
    dest_resolved = dest.resolve()
    if data_dir not in dest_resolved.parents:
        raise AppError(
            "BOOK_PATH_ESCAPE",
            "Resolved attachment path escaped the data directory",
            http_status=500,
        )
    dest.write_bytes(data)
    old_rel = paths[index]
    new_rel = dest_resolved.relative_to(data_dir).as_posix()
    paths[index] = new_rel
    book.attachment_paths = paths  # reassign so the JSON column dirties
    # An auto-filed scan's drawer Undo detaches by stored path: follow the file to
    # its new name, or Undo would silently detach nothing and re-offer the scan.
    old_token = f"book:{book_id}:{old_rel}"
    for item in db.scalars(select(ScanInbox).where(ScanInbox.undo_token == old_token)):
        item.undo_token = f"book:{book_id}:{new_rel}"
    old_abs = resolve_attachment_path(old_rel)
    if old_abs is not None:
        try:
            old_abs.unlink()
        except OSError:
            log.warning("replace_attachment: could not unlink %s", old_abs)
    db.commit()
    db.refresh(book)
    return book


def replace_signed_copy(
    db: Session, book_id: int, filename: str, data: bytes, *, user: User | None = None
) -> Book:
    """Swap the signed artifact's bytes without changing approval state — the
    "I filed the wrong signed scan" fix. Image scans are converted to PDF, as in
    the scan-back flip. Raises when the current version carries no signed copy."""
    book = get_book(db, book_id)
    version = _current_version(book)
    if version is None or not version.signed_pdf_path:
        raise ValidationFailedError("NO_SIGNED_COPY", "This record has no signed copy to replace")
    if len(data) == 0:
        raise ValidationFailedError("BOOK_EMPTY_FILE", "Uploaded file is empty")
    if len(data) > MAX_ATTACHMENT_BYTES:
        raise ValidationFailedError(
            "BOOK_FILE_TOO_LARGE",
            f"File exceeds {MAX_ATTACHMENT_BYTES} bytes",
            max_bytes=MAX_ATTACHMENT_BYTES,
            size=len(data),
        )
    ext = Path(_safe_filename(filename)).suffix.lower()
    if ext not in ALLOWED_DOC_EXTS:
        raise ValidationFailedError(
            "BOOK_BAD_EXTENSION",
            f"File type {ext!r} is not allowed",
            allowed=sorted(ALLOWED_DOC_EXTS),
        )
    if ext != ".pdf":
        data = _image_to_pdf_bytes(data, ext)
    target_dir = _book_attachment_dir(book_id)
    target_dir.mkdir(parents=True, exist_ok=True)
    dest = _unique_attachment_dest(target_dir, f"signed-v{version.version_no}.pdf")
    data_dir = get_settings().data_dir.resolve()
    dest_resolved = dest.resolve()
    if data_dir not in dest_resolved.parents:
        raise AppError(
            "BOOK_PATH_ESCAPE",
            "Resolved attachment path escaped the data directory",
            http_status=500,
        )
    from app.services import included_papers_service, signature_placement_service

    old_paths = {
        path.resolve()
        for path in (
            resolve_attachment_path(version.signed_pdf_path) if version.signed_pdf_path else None,
            resolve_attachment_path(version.signed_base_pdf_path)
            if version.signed_base_pdf_path
            else None,
        )
        if path is not None
    }
    new_paths = {dest_resolved}
    try:
        dest.write_bytes(data)
        if version.document_id is not None:
            included_papers_service.publish_signed_package(
                db,
                book,
                version,
                dest_resolved,
                physical_scan=True,
            )
        else:
            rel_path = dest_resolved.relative_to(data_dir).as_posix()
            version.signed_base_pdf_path = rel_path
            version.signed_pdf_path = rel_path
            version.signed_embedded_paper_ids = []
            included_papers_service.advance_package_revision(db, book)
        new_output = (
            resolve_attachment_path(version.signed_pdf_path) if version.signed_pdf_path else None
        )
        if new_output is not None:
            new_paths.add(new_output.resolve())
        if user is not None:
            version.signed_by_user_id = user.id
        version.signed_at = datetime.now(UTC).replace(tzinfo=None)
        signature_placement_service.invalidate_revision(db, version=version)
        db.commit()
    except Exception:
        db.rollback()
        for path in new_paths:
            with contextlib.suppress(OSError):
                path.unlink()
        raise
    for path in old_paths - new_paths:
        with contextlib.suppress(OSError):
            path.unlink()
    db.refresh(book)
    return book


def _upload_pdf_bytes(filename: str, data: bytes) -> bytes:
    """Validate one uploaded page file like ``add_attachment`` and return it as PDF bytes."""
    if len(data) == 0:
        raise ValidationFailedError("BOOK_EMPTY_FILE", "Uploaded file is empty")
    if len(data) > MAX_ATTACHMENT_BYTES:
        raise ValidationFailedError(
            "BOOK_FILE_TOO_LARGE",
            f"File exceeds {MAX_ATTACHMENT_BYTES} bytes",
            max_bytes=MAX_ATTACHMENT_BYTES,
            size=len(data),
        )
    ext = Path(_safe_filename(filename)).suffix.lower()
    if ext not in ALLOWED_DOC_EXTS:
        raise ValidationFailedError(
            "BOOK_BAD_EXTENSION",
            f"File type {ext!r} is not allowed",
            allowed=sorted(ALLOWED_DOC_EXTS),
        )
    return data if ext == ".pdf" else _image_to_pdf_bytes(data, ext)


def _stored_pdf_bytes(rel_path: str) -> bytes:
    """Read a stored paper as PDF bytes (an image attachment becomes one page)."""
    abs_path = resolve_attachment_path(rel_path)
    if abs_path is None:
        raise NotFoundError("ATTACHMENT_FILE_MISSING", "attachment file missing")
    data = abs_path.read_bytes()
    ext = abs_path.suffix.lower()
    return data if ext == ".pdf" else _image_to_pdf_bytes(data, ext)


def _pdf_page_count(data: bytes) -> int:
    import pymupdf

    try:
        with pymupdf.open(stream=data, filetype="pdf") as doc:
            return int(doc.page_count)
    except Exception as exc:
        raise ValidationFailedError("BOOK_PDF_UNREADABLE", "Could not read the PDF") from exc


def _append_pdf_pages(base: bytes, extra: bytes) -> bytes:
    """``base`` followed by every page of ``extra``."""
    import pymupdf

    try:
        with (
            pymupdf.open(stream=base, filetype="pdf") as doc,
            pymupdf.open(stream=extra, filetype="pdf") as add,
        ):
            doc.insert_pdf(add)
            merged: bytes = doc.tobytes(garbage=3, deflate=True)
    except Exception as exc:
        raise ValidationFailedError(
            "BOOK_PDF_UNREADABLE", "Could not read the PDF; upload a valid PDF, PNG or JPEG"
        ) from exc
    return merged


def _drop_pdf_page(base: bytes, page: int) -> bytes:
    """``base`` without its zero-based ``page``. The only page cannot be removed:
    deleting the whole version is the separate, explicit action."""
    import pymupdf

    with pymupdf.open(stream=base, filetype="pdf") as doc:
        if page < 0 or page >= doc.page_count:
            raise NotFoundError("PAGE_NOT_FOUND", "page not found", page=page)
        if doc.page_count == 1:
            raise ValidationFailedError(
                "BOOK_LAST_PAGE", "This is the only page; delete the version instead"
            )
        doc.delete_page(page)
        trimmed: bytes = doc.tobytes(garbage=3, deflate=True)
    return trimmed


def _attachment_rel(book: Book, index: int) -> str:
    paths = book.attachment_paths or []
    if index < 0 or index >= len(paths):
        raise NotFoundError("ATTACHMENT_NOT_FOUND", "attachment not found", index=index)
    return paths[index]


def append_attachment_pages(
    db: Session, book_id: int, index: int, filename: str, data: bytes
) -> Book:
    """Append the uploaded file's pages to attachment ``index`` (kept at its index)."""
    rel = _attachment_rel(get_book(db, book_id), index)
    merged = _append_pdf_pages(_stored_pdf_bytes(rel), _upload_pdf_bytes(filename, data))
    return replace_attachment(db, book_id, index, f"{PurePath(rel).stem}.pdf", merged)


def delete_attachment_page(db: Session, book_id: int, index: int, page: int) -> Book:
    """Remove one page from attachment ``index``."""
    rel = _attachment_rel(get_book(db, book_id), index)
    trimmed = _drop_pdf_page(_stored_pdf_bytes(rel), page)
    return replace_attachment(db, book_id, index, f"{PurePath(rel).stem}.pdf", trimmed)


def _signed_base_rel(book: Book) -> str:
    version = _current_version(book)
    rel = version and (version.signed_base_pdf_path or version.signed_pdf_path)
    if not rel:
        raise ValidationFailedError("NO_SIGNED_COPY", "This record has no signed copy")
    return rel


def append_signed_copy_pages(
    db: Session, book_id: int, filename: str, data: bytes, *, user: User | None = None
) -> Book:
    """Append pages to the signed scan (its base, before included papers), keeping
    the approval — the "the signed paper had a second sheet" fix."""
    rel = _signed_base_rel(get_book(db, book_id))
    merged = _append_pdf_pages(_stored_pdf_bytes(rel), _upload_pdf_bytes(filename, data))
    return replace_signed_copy(db, book_id, "signed.pdf", merged, user=user)


def delete_signed_copy_page(
    db: Session, book_id: int, page: int, *, user: User | None = None
) -> Book:
    """Remove one page of the signed scan. Pages after the scan come from included
    papers and are managed there, not here."""
    base = _stored_pdf_bytes(_signed_base_rel(get_book(db, book_id)))
    if page >= _pdf_page_count(base):
        raise ValidationFailedError(
            "BOOK_PAGE_FROM_INCLUDED_PAPER",
            "This page comes from an included paper; remove it from Add to PDF",
        )
    trimmed = _drop_pdf_page(base, page)
    return replace_signed_copy(db, book_id, "signed.pdf", trimmed, user=user)


def unfile_signed_copy(db: Session, book_id: int, *, user: User | None = None) -> Book:
    """Undo a filed signed copy: delete the artifact and revert the record to its
    pre-signed state. A scan-path form returns to ``awaiting_scan``; otherwise the
    approver steps the scan auto-approved (``decided_at == signed_at``) are reopened
    and the state recomputed, leaving earlier human approvals intact. Writes an
    ``unfile_signed_copy`` AuditLog row (the original scan-back sign entry is left
    in place — an audit trail of what happened)."""
    from app.core import form_policy
    from app.services import included_papers_service, signature_placement_service

    book = get_book(db, book_id)
    version = _current_version(book)
    if version is None or not version.signed_pdf_path:
        raise ValidationFailedError("NO_SIGNED_COPY", "This record has no signed copy to unfile")
    for step in version.approval_steps:
        retain_revision_access(db, version, step)
    flip_at = version.signed_at
    old_paths = {
        path.resolve()
        for path in (
            resolve_attachment_path(version.signed_pdf_path) if version.signed_pdf_path else None,
            resolve_attachment_path(version.signed_base_pdf_path)
            if version.signed_base_pdf_path
            else None,
        )
        if path is not None
    }
    version.signed_pdf_path = None
    version.signed_base_pdf_path = None
    version.signed_embedded_paper_ids = []
    version.signed_by_user_id = None
    version.signed_at = None
    included_papers_service.advance_package_revision(db, book)
    signature_placement_service.invalidate_revision(db, version=version)
    if form_policy.signing_path_of(version.template_id) == "scan":
        # scan-path forms carry no approver steps (the scan IS the signature).
        version.status = "awaiting_scan"
        book.approval_state = "awaiting_scan"
    else:
        # Reopen only the steps the scan flip auto-approved; human approvals
        # (decided earlier) are preserved. Then recompute the derived state.
        for step in _approver_steps(version):
            if step.state == "approved" and step.decided_at in (None, flip_at):
                step.state = "pending"
                step.decided_at = None
                step.outcome_seen_at = None
        _recompute_approval_state(book)
    db.add(
        AuditLog(
            actor=(user.employee_id if user is not None else None),
            action="unfile_signed_copy",
            entity_type="book",
            entity_id=str(book.id),
            payload=json.dumps({"ref_number": book.ref_number, "reverted_to": book.approval_state}),
        )
    )
    _commit_approval_state(db, book, user_id=user.id if user is not None else None)
    for path in old_paths:
        with contextlib.suppress(OSError):
            path.unlink()
    return book


def detach_attachment(db: Session, book_id: int, rel_path: str) -> Book:
    """Remove a plain attachment (the inverse of the append branch of
    ``add_attachment``): drop ``rel_path`` from ``Book.attachment_paths`` and
    delete the file. Used to UNDO an auto-filed scan. Idempotent."""
    book = _reload_book(db, book_id)
    paths = list(book.attachment_paths or [])
    if rel_path in paths:
        paths.remove(rel_path)
        book.attachment_paths = paths  # reassign so the JSON column dirties
        abs_path = resolve_attachment_path(rel_path)
        if abs_path is not None:
            try:
                abs_path.unlink()
            except OSError:
                log.warning("detach_attachment: could not unlink %s", abs_path)
        db.commit()
        db.refresh(book)
    return book


def list_revision_access(db: Session, book_id: int) -> list[BookRevisionAccess]:
    """Every retained revision grant for a book, newest revision first."""
    return list(
        db.scalars(
            select(BookRevisionAccess)
            .join(BookVersion)
            .where(BookVersion.book_id == book_id)
            .order_by(BookVersion.version_no.desc(), BookRevisionAccess.id)
        )
    )


def revoke_revision_access(
    db: Session,
    *,
    book_id: int,
    access_id: int,
    reason: str,
    actor: User,
) -> list[BookRevisionAccess]:
    """Revoke every retained role grant a user holds on one revision.

    Revoking one responsibility (approver/reviewer) for a person on a
    revision revokes all of that person's grants on that same revision, so a
    different responsibility can't silently keep the same access alive.
    Already-revoked grants keep their original actor/time/reason (idempotent).
    """
    target = db.get(BookRevisionAccess, access_id)
    if target is None or target.version.book_id != book_id:
        raise NotFoundError(
            "REVISION_ACCESS_NOT_FOUND",
            f"Revision access {access_id} not found",
            id=access_id,
        )
    trimmed = (reason or "").strip()
    if not trimmed:
        raise ValidationFailedError("REASON_REQUIRED", "A reason is required to revoke access")
    siblings = list(
        db.scalars(
            select(BookRevisionAccess).where(
                BookRevisionAccess.version_id == target.version_id,
                BookRevisionAccess.user_id == target.user_id,
            )
        )
    )
    now = datetime.now(UTC).replace(tzinfo=None)
    changed_ids: list[int] = []
    for grant in siblings:
        if grant.revoked_at is None:
            grant.revoked_at = now
            grant.revoked_by_user_id = actor.id
            grant.revocation_reason = trimmed
            changed_ids.append(grant.id)
    if changed_ids:
        db.add(
            AuditLog(
                actor=actor.employee_id,
                action="book_revision_access_revoked",
                entity_type="book",
                entity_id=str(book_id),
                payload=json.dumps(
                    {
                        "administrator_user_id": actor.id,
                        "target_user_id": target.user_id,
                        "version_id": target.version_id,
                        "access_ids": changed_ids,
                        "reason": trimmed,
                    }
                ),
            )
        )
        db.commit()
        for grant in siblings:
            db.refresh(grant)
    return siblings


# ---------------------------------------------------------------------------
# SMS helpers
# ---------------------------------------------------------------------------


def messages_for_book(db: Session, book: Book) -> list[OutboundMessage]:
    """Return outbound-message rows sent for this book, newest first.

    Queries the unified ``outbound_messages`` log (covers WhatsApp + SMS).
    Uses the current version's ``template_id`` to look up the event via
    ``notify_format.TEMPLATE_EVENTS``. Returns ``[]`` when the template is
    unmapped or the book has no versions.
    """
    current = book.versions[-1] if book.versions else None
    if current is None or current.template_id is None:
        return []
    event = nf.TEMPLATE_EVENTS.get(current.template_id)
    if event is None:
        return []
    stmt = (
        select(OutboundMessage)
        .where(OutboundMessage.event_ref == f"{event}:{book.id}")
        .order_by(OutboundMessage.id.desc())
    )
    return list(db.execute(stmt).scalars().all())


# Keep the old name as an alias for backward compatibility with legacy callers.
sms_for_book = messages_for_book


__all__ = [
    "LIST_DEFAULT_LIMIT",
    "LIST_MAX_LIMIT",
    "MAX_ATTACHMENT_BYTES",
    "add_attachment",
    "add_note",
    "add_reviewers",
    "assert_record_type_visible",
    "build_step_read",
    "create_book",
    "decide_step",
    "delete_book",
    "detach_attachment",
    "document_visibility_clause",
    "edits_only_own_papers",
    "full_read_access_clause",
    "get_book",
    "get_book_by_ref",
    "get_book_detail",
    "is_deletable",
    "is_document_signed_locked",
    "is_report",
    "list_approver_candidates",
    "list_awaiting",
    "list_book_categories",
    "list_books",
    "list_reviewer_candidates",
    "list_revision_access",
    "mark_seen",
    "may_author",
    "messages_for_book",
    "record_category_in_clause",
    "record_gate_category_in_clause",
    "record_review",
    "record_services_clause",
    "remove_reviewer",
    "replace_attachment",
    "replace_signed_copy",
    "require_author_access",
    "require_included_papers_access",
    "require_revise_access",
    "require_unchanged",
    "resolve_attachment_path",
    "resolve_doc_manager_user",
    "resolve_inmate_report_manager",
    "resolve_user_name_by_id",
    "revision_token",
    "revoke_revision_access",
    "service_clause",
    "services_clause",
    "sign_book",
    "signs_only_own_reports",
    "sms_for_book",
    "submit_for_approval",
    "submitter_g_number",
    "unfile_signed_copy",
    "update_book",
    "user_visibility_clause",
]
