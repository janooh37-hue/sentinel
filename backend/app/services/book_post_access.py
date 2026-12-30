"""Record references and delivery-local paper access for Books Ledger post."""

from __future__ import annotations

from collections import defaultdict
from collections.abc import Collection, Iterator
from contextlib import contextmanager
from pathlib import Path
from threading import Lock
from typing import Literal, NamedTuple

import pymupdf
from sqlalchemy import Select, and_, delete, false, func, select, true
from sqlalchemy.orm import Session
from sqlalchemy.sql.selectable import ScalarSelect

from app.api.errors import ConflictError, NotFoundError
from app.config import get_settings
from app.core.scoped_roles import is_scoped_role
from app.db.ld_record_route import RecordRoute
from app.db.models import Book, BookPost, BookVersion, Document, PostBook, PostDelivery, User
from app.schemas.book_post import PostLink, PostPermit, PostWarning
from app.services import book_service, perm_service


def _can_use_post(db: Session, user: User) -> bool:
    return (
        user.status == "active"
        and not is_scoped_role(user)
        and perm_service.has_capability(db, user, "books.ledger")
    )


def _type_visible_books(db: Session, user: User) -> Select[int]:
    stmt = select(Book.id).where(Book.deleted_at.is_(None), Book.voided_at.is_(None))
    # Direct BookRecipient sends can override type denials in Books. Post links
    # and permits must not bypass the service/category gates on this surface.
    record_type = book_service._record_type_clause(db, user)
    return stmt.where(record_type) if record_type is not None else stmt


def _permit_levels(db: Session, user: User) -> tuple[str, ...]:
    """Levels a delivery permit can open to ``user``.

    A Records reader already opens every General record their record types allow, so
    only a Directed one needs the sender's permission. Without ``books.view`` a
    linked General record needs it too."""
    if perm_service.has_capability(db, user, "books.view"):
        return ("directed",)
    return ("directed", "general")


def visible_book_ids(db: Session, user: User) -> Select[int]:
    """Live records the caller may see in a post without a delivery permit."""
    if not _can_use_post(db, user):
        return select(Book.id).where(false())
    return _type_visible_books(db, user).where(book_service.full_read_access_clause(db, user))


def sent_book_ids(db: Session, user: User) -> Select[int]:
    """Live Records the caller may open, for the send that delivered them.

    Unlike a link, a direct send is itself the grant: it opens that one Record
    over a record-type denial, exactly as Records does (ADR 0006)."""
    if not _can_use_post(db, user):
        return select(Book.id).where(false())
    return select(Book.id).where(
        Book.deleted_at.is_(None),
        Book.voided_at.is_(None),
        book_service.full_read_access_clause(db, user),
    )


def permitted_reference_posts(db: Session, user: User, q: str) -> Select[int]:
    # Search on a live revision grant is delivery-local, not a record-wide grant.
    permit = func.json_each(PostDelivery.permits).table_valued("value")
    return (
        select(PostDelivery.post_id)
        .join_from(PostDelivery, permit, true())
        .join(
            PostBook,
            and_(
                PostBook.post_id == PostDelivery.post_id,
                PostBook.book_id == func.json_extract(permit.c.value, "$.book_id"),
                PostBook.version_id == func.json_extract(permit.c.value, "$.version_id"),
            ),
        )
        .join(
            BookVersion,
            and_(BookVersion.id == PostBook.version_id, BookVersion.book_id == PostBook.book_id),
        )
        .where(
            PostDelivery.user_id == user.id,
            PostDelivery.revoked_at.is_(None),
            func.json_extract(permit.c.value, "$.user_id") == user.id,
            PostBook.book_id.in_(
                _type_visible_books(db, user).where(
                    Book.confidentiality.in_(_permit_levels(db, user)),
                    Book.ref_number.icontains(q, autoescape=True),
                )
            ),
        )
    )


def _book_access(
    db: Session, user: User, book_ids: Collection[int]
) -> dict[int, Literal["full", "eligible"]]:
    if not book_ids or not _can_use_post(db, user):
        return {}
    full = book_service.full_read_access_clause(db, user)
    levels = _permit_levels(db, user)
    stmt = (
        _type_visible_books(db, user)
        .where(Book.id.in_(book_ids))
        .add_columns(full, Book.confidentiality)
    )
    return {
        book_id: "full" if can_read else "eligible"
        for book_id, can_read, level in db.execute(stmt).tuples()
        if can_read or level in levels
    }


def _require_sender(db: Session, user: User, post: BookPost) -> None:
    if post.sender_id != user.id or not _can_use_post(db, user):
        raise NotFoundError("POST_NOT_FOUND", "Post not found.")


def _current_version_id() -> ScalarSelect[int]:
    return (
        select(BookVersion.id)
        .where(BookVersion.book_id == Book.id)
        .order_by(BookVersion.version_no.desc())
        .limit(1)
        .correlate(Book)
        .scalar_subquery()
    )


def _pins(db: Session, post: BookPost, book_id: int | None = None) -> dict[int, int]:
    stmt = (
        select(PostBook.book_id, PostBook.version_id)
        .where(PostBook.post_id == post.id)
        .order_by(PostBook.id)
    )
    if book_id is not None:
        stmt = stmt.where(PostBook.book_id == book_id)
    return {bid: vid for bid, vid in db.execute(stmt).tuples()}


def _authorized_pins(
    db: Session, user: User, book_ids: Collection[int], previous: dict[int, int]
) -> dict[int, int]:
    if not book_ids:
        return {}
    stmt = (
        visible_book_ids(db, user).where(Book.id.in_(book_ids)).add_columns(_current_version_id())
    )
    current = {book_id: version_id or 0 for book_id, version_id in db.execute(stmt).tuples()}
    if len(current) != len(book_ids):
        raise NotFoundError("POST_LINK_NOT_FOUND", "Linked book not available.")

    # Keep valid historical pins and never reinterpret an unversioned pin as a
    # revision. Only a draft save may replace a pin that no longer exists.
    older = {
        previous[book_id]
        for book_id in book_ids
        if previous.get(book_id) and previous[book_id] != current[book_id]
    }
    saved = (
        {
            book_id: version_id
            for book_id, version_id in db.execute(
                select(BookVersion.book_id, BookVersion.id).where(BookVersion.id.in_(older))
            ).tuples()
            if previous.get(book_id) == version_id
        }
        if older
        else {}
    )
    return {book_id: saved.get(book_id, current[book_id]) for book_id in book_ids}


def bind(
    db: Session,
    user: User,
    post: BookPost,
    book_ids: list[int],
    *,
    reviewer: bool = False,
    current_record_id: int | None = None,
) -> None:
    from app.services import ld_flow_policy as policy

    flow = policy.get_flow(db, post.id)
    if reviewer:
        if not policy.can_review(db, user, post):
            raise NotFoundError("POST_NOT_FOUND", "Post not found.")
    else:
        _require_sender(db, user, post)
        if post.ref is not None and (flow is None or flow.state != "returned"):
            raise ConflictError("POST_LINK_CHANGED", "Sent post links cannot be changed.")
    previous = _pins(db, post)
    inherited: dict[int, int] = {}
    # A new official send grants the current Record. Only attached references
    # (and all links on ordinary correspondence) inherit the parent's pins.
    historical = (
        [bid for bid in book_ids if bid != current_record_id]
        if current_record_id is not None
        else book_ids
    )
    if post.kind == "forward" and post.parent_id and historical:
        inherited = dict(
            db.execute(
                select(PostBook.book_id, PostBook.version_id).where(
                    PostBook.post_id == post.parent_id, PostBook.book_id.in_(historical)
                )
            )
            .tuples()
            .all()
        )
    if reviewer or (flow is not None and flow.state == "returned"):
        # The editor cannot remove a link they cannot even identify. A
        # revision-limited link can be retained without reissuing its access.
        visible = {link.book_id for link in links(db, user, post) if link.book_id is not None}
        retained = [bid for bid in previous if bid not in visible and bid not in book_ids]
        added = [book_id for book_id in book_ids if book_id not in previous]
        pinned = _authorized_pins(db, user, added, inherited)
        pins = {
            book_id: previous[book_id] if book_id in previous else pinned[book_id]
            for book_id in (*book_ids, *retained)
        }
    else:
        pins = _authorized_pins(db, user, list(dict.fromkeys(book_ids)), inherited | previous)
    # Only the original sender correcting a returned official Record can
    # replace its revision. Ordinary attachments retain their historical pins.
    if flow is not None and (flow.state == "returned" or reviewer):
        route = db.get(RecordRoute, post.id)
        if route is not None and route.book_id in book_ids:
            if not reviewer:
                current = _authorized_pins(db, user, [route.book_id], {})[route.book_id]
                if current != route.version_id:
                    route.version_id = current
                    flow.approved = []
                    flow.permits = [p for p in flow.permits if p["book_id"] != route.book_id]
                pins[route.book_id] = current
            # Later saves and reviewer edits must preserve the corrected pin,
            # not revert to the version attached to the parent conversation.
            if pins[route.book_id] == route.version_id:
                inherited.pop(route.book_id, None)
    if any(pins[bid] != version for bid, version in inherited.items()):
        raise ConflictError("POST_LINK_CHANGED", "The original revision is unavailable.")
    if list(previous.items()) != list(pins.items()):
        db.execute(delete(PostBook).where(PostBook.post_id == post.id))
        db.add_all(
            PostBook(post_id=post.id, book_id=book_id, version_id=version_id)
            for book_id, version_id in pins.items()
        )
        db.flush()


def _sendable_pins(db: Session, user: User, post: BookPost) -> dict[int, int]:
    _require_sender(db, user, post)
    pins = _pins(db, post)
    if _authorized_pins(db, user, pins.keys(), pins) != pins:
        raise ConflictError("POST_LINK_CHANGED", "A linked paper changed. Review the links first.")
    return pins


def _recipients(db: Session, ids: Collection[int]) -> dict[int, User]:
    return {u.id: u for u in db.scalars(select(User).where(User.id.in_(ids)))} if ids else {}


def warnings(
    db: Session, user: User, post: BookPost, recipient_ids: list[int]
) -> list[PostWarning]:
    return warnings_for_pins(db, _sendable_pins(db, user, post), recipient_ids)


def warnings_for_pins(
    db: Session, pins: dict[int, int], recipient_ids: Collection[int]
) -> list[PostWarning]:
    if not pins:
        return []
    recipients = _recipients(db, recipient_ids)
    result = []
    for user_id in dict.fromkeys(recipient_ids):
        target = recipients.get(user_id)
        access = _book_access(db, target, pins.keys()) if target is not None else {}
        for book_id, version_id in pins.items():
            if access.get(book_id) != "full":
                result.append(
                    PostWarning(
                        book_id=book_id,
                        version_id=version_id,
                        user_id=user_id,
                        eligible=version_id > 0 and access.get(book_id) == "eligible",
                    )
                )
    return result


def _invalid_permit() -> ConflictError:
    return ConflictError("POST_PERMIT_INVALID", "Linked paper access changed. Review it again.")


def grant(
    db: Session,
    user: User,
    post: BookPost,
    deliveries: list[PostDelivery],
    permits: list[PostPermit],
) -> None:
    pins = _sendable_pins(db, user, post)
    delivery_ids = {d.user_id for d in deliveries}
    if len(delivery_ids) != len(deliveries) or any(
        d.post_id != post.id or d.revoked_at is not None for d in deliveries
    ):
        raise _invalid_permit()
    confirmed: dict[int, dict[int, int]] = defaultdict(dict)
    for permit in permits:
        if (
            permit.user_id not in delivery_ids
            or permit.version_id <= 0
            or pins.get(permit.book_id) != permit.version_id
            or permit.book_id in confirmed[permit.user_id]
        ):
            raise _invalid_permit()
        confirmed[permit.user_id][permit.book_id] = permit.version_id

    recipients = _recipients(db, confirmed.keys())
    for user_id, books in confirmed.items():
        target = recipients.get(user_id)
        if target is None:
            raise _invalid_permit()
        access = _book_access(db, target, books.keys())
        if any(access.get(book_id) != "eligible" for book_id in books):
            raise _invalid_permit()

    # Validate every confirmation before changing any delivery, including when
    # the caller supplies a mix of valid and stale confirmations.
    for delivery in deliveries:
        delivery.permits = [
            {"book_id": book_id, "version_id": version_id, "user_id": delivery.user_id}
            for book_id, version_id in confirmed.get(delivery.user_id, {}).items()
        ]


def routed_permits(
    db: Session,
    user: User,
    post: BookPost,
    target_ids: set[int],
    previous: list[dict[str, int]],
    proposed: list[PostPermit],
) -> list[dict[str, int]]:
    """Keep exact valid confirmations; only full access can issue a new one."""
    pins = _pins(db, post)
    targets = _recipients(db, target_ids)
    confirmation = {
        (item["user_id"], item["book_id"]): item["version_id"]
        for item in previous
        if item["user_id"] in targets and pins.get(item["book_id"]) == item["version_id"]
    }
    active = _book_access(db, user, pins.keys())
    supplied: set[tuple[int, int]] = set()
    for permit in proposed:
        key = (permit.user_id, permit.book_id)
        if (
            permit.user_id not in targets
            or permit.version_id <= 0
            or pins.get(permit.book_id) != permit.version_id
            or (confirmation.get(key) != permit.version_id and active.get(permit.book_id) != "full")
            or key in supplied
        ):
            raise _invalid_permit()
        supplied.add(key)
        confirmation[key] = permit.version_id
    by_target: dict[int, set[int]] = defaultdict(set)
    for (uid, bid), version_id in confirmation.items():
        if version_id > 0:
            by_target[uid].add(bid)
    permitted = {
        (uid, bid)
        for uid, bids in by_target.items()
        for bid, access in _book_access(db, targets[uid], bids).items()
        if access == "eligible"
    }
    if not supplied.issubset(permitted):
        raise _invalid_permit()
    return [
        {"user_id": uid, "book_id": bid, "version_id": vid}
        for (uid, bid), vid in confirmation.items()
        if (uid, bid) in permitted
    ]


class _ReadableLink(NamedTuple):
    book: Book
    version: BookVersion | None
    current: bool
    access: Literal["full", "limited"]

    @property
    def version_id(self) -> int:
        return self.version.id if self.version is not None else 0


def _readable_links(
    db: Session,
    user: User,
    post: BookPost,
    pins: dict[int, int | None],
    *,
    include_permits: bool = True,
) -> dict[int, _ReadableLink]:
    from app.services import ld_flow_policy as policy

    access = _book_access(db, user, pins.keys())
    permits = None
    if (
        include_permits
        and post.ref is not None
        and any(value == "eligible" and pins[bid] for bid, value in access.items())
    ):
        flow = policy.get_flow(db, post.id)
        if flow is not None and flow.state == "review" and policy.can_review(db, user, post):
            permits = flow.permits
        elif flow is None or policy.can_view(db, user, post):
            permits = db.scalar(
                select(PostDelivery.permits).where(
                    PostDelivery.post_id == post.id,
                    PostDelivery.user_id == user.id,
                    PostDelivery.revoked_at.is_(None),
                )
            )
            if flow is not None and permits:
                from app.services import ld_tasks

                if not ld_tasks.delivery_visible(db, user, post):
                    permits = None
    readable: dict[int, Literal["full", "limited"]] = {}
    for book_id, value in access.items():
        version_id = pins[book_id]
        if value == "full":
            readable[book_id] = "full"
        elif version_id and permits:
            key = {"book_id": book_id, "version_id": version_id, "user_id": user.id}
            if key in permits:
                readable[book_id] = "limited"
    if not readable:
        return {}

    # None marks a legacy live link; 0 marks a new link pinned while the record
    # was unversioned. A missing pin never follows the current revision.
    stmt = select(Book, _current_version_id()).where(Book.id.in_(readable))
    targets = []
    for book, current_id in db.execute(stmt).tuples():
        current_id = current_id or 0
        pinned_id = pins[book.id]
        targets.append((book, current_id, current_id if pinned_id is None else pinned_id))
    version_ids = {version_id for _, _, version_id in targets if version_id}
    versions = (
        {
            version.id: version
            for version in db.scalars(select(BookVersion).where(BookVersion.id.in_(version_ids)))
        }
        if version_ids
        else {}
    )
    result = {}
    for book, current_id, version_id in targets:
        version = versions.get(version_id) if version_id else None
        if (version is not None and version.book_id == book.id) or (version_id == current_id == 0):
            result[book.id] = _ReadableLink(
                book, version, version_id == current_id, readable[book.id]
            )
    return result


def _read_pins(db: Session, post: BookPost, book_id: int | None = None) -> dict[int, int | None]:
    pins: dict[int, int | None] = dict(_pins(db, post, book_id))
    if post.source_book_id is not None and book_id in (None, post.source_book_id):
        pins.setdefault(post.source_book_id, None)
    return pins


def _subject(link: _ReadableLink) -> str | None:
    if link.version is not None:
        for snapshot in (link.version.approval_context, link.version.fields):
            subject = snapshot.get("subject") if isinstance(snapshot, dict) else None
            if isinstance(subject, str) and subject.strip():
                return subject.strip()
    # Do not disclose the live record subject through a revision-only permit.
    return link.book.subject if link.current and link.access == "full" else None


def links(db: Session, user: User, post: BookPost) -> list[PostLink]:
    pins = _read_pins(db, post)
    result = links_for_pins(db, user, post, pins)
    sent = post.source_book_id
    if sent is None or sent not in pins:
        return result
    position = list(pins).index(sent)
    if result[position].access == "restricted":
        # The send is this Record's own grant, over a record-type denial.
        book = db.scalar(select(Book).where(Book.id == sent, Book.id.in_(sent_book_ids(db, user))))
        if book is not None:
            result[position] = PostLink(
                book_id=sent,
                version_id=pins[sent],
                ref=book.ref_number,
                subject=book.subject,
                access="full",
            )
    return result


def links_for_pins(
    db: Session,
    user: User,
    post: BookPost,
    pins: dict[int, int | None],
    *,
    include_permits: bool = True,
) -> list[PostLink]:
    readable = _readable_links(db, user, post, pins, include_permits=include_permits)
    result = []
    for book_id in pins:
        link = readable.get(book_id)
        if link is None:
            result.append(
                PostLink(book_id=None, version_id=None, ref=None, subject=None, access="restricted")
            )
        else:
            result.append(
                PostLink(
                    book_id=book_id,
                    version_id=link.version_id,
                    ref=link.book.ref_number,
                    subject=_subject(link),
                    access=link.access,
                )
            )
    return result


def _imported_pdf(book: Book) -> Path | None:
    employee_id = book.employee_id
    if not employee_id or employee_id in (".", "..") or any(c in employee_id for c in "/\\:"):
        return None
    employee_dir = get_settings().vault_dir.resolve() / employee_id
    if employee_dir.resolve() != employee_dir:
        return None
    path = book_service.resolve_imported_file(book, prefer="pdf")
    return path if path is not None and path.is_relative_to(employee_dir) else None


def _paper_path(db: Session, link: _ReadableLink) -> Path | None:
    version = link.version
    if version is None:
        return _imported_pdf(link.book)
    locked, relative_path = book_service.is_document_signed_locked(db, version)
    if not locked and version.document_id is not None:
        document = db.get(Document, version.document_id)
        relative_path = document.pdf_path if document is not None else None
    if relative_path and relative_path.casefold().endswith(".pdf"):
        return book_service.resolve_attachment_path(relative_path)
    return None


def paper(db: Session, user: User, post: BookPost, book_id: int, version_id: int) -> Path:
    from app.services.ld_flow_history import historic_pin

    link = _readable_links(db, user, post, _read_pins(db, post, book_id)).get(book_id)
    if (link is None or link.version_id != version_id) and historic_pin(
        db, user, post, book_id, version_id
    ):
        link = _readable_links(db, user, post, {book_id: version_id}, include_permits=False).get(
            book_id
        )
    if link is not None and link.version_id == version_id:
        try:
            path = _paper_path(db, link)
        except (OSError, RuntimeError, ValueError):
            # Invalid stored paths (including a symlink loop or an imported
            # vault file outside data_dir) must not expose system paths.
            path = None
        if path is not None and path.suffix.casefold() == ".pdf":
            return path
    raise NotFoundError("POST_LINK_NOT_FOUND", "Linked paper not available.")


# Only bounded raster pages leave the server, never the underlying PDF or its
# embedded files. PyMuPDF documents must not be used concurrently by threads.
_render_lock = Lock()


@contextmanager
def _preview(path: Path) -> Iterator[pymupdf.Document]:
    try:
        with _render_lock, pymupdf.open(path) as doc:
            if not doc.page_count or doc.needs_pass:
                raise ValueError("No readable pages")
            yield doc
    except (OSError, RuntimeError, ValueError, pymupdf.FileDataError) as exc:
        raise NotFoundError("POST_LINK_NOT_FOUND", "Linked paper not available.") from exc


def page_count(path: Path) -> int:
    with _preview(path) as doc:
        return int(doc.page_count)


def render_page(path: Path, page: int) -> bytes:
    with _preview(path) as doc:
        if not 1 <= page <= doc.page_count:
            raise NotFoundError("POST_PAGE_NOT_FOUND", "Page not available.")
        sheet = doc.load_page(page - 1)
        scale = min(2.0, 2048 / max(1, sheet.rect.width, sheet.rect.height))
        return bytes(
            sheet.get_pixmap(matrix=pymupdf.Matrix(scale, scale), alpha=False).tobytes("png")
        )
