"""Mailbox projections: authorize before search, counts, history and binary reads."""

from collections import defaultdict
from datetime import UTC, date, datetime, time, timedelta
from html import escape
from typing import Literal, cast

from sqlalchemy import ColumnElement, Select, and_, case, exists, func, or_, select
from sqlalchemy.orm import Session, aliased, defer

from app.api.errors import NotFoundError
from app.core.clock import ORGANIZATION_TIMEZONE
from app.db.ld_flow import LedgerFlow, LedgerFlowSharedFile, LedgerPostReference
from app.db.ld_record_route import RecordRoute
from app.db.ld_tasks import LedgerTaskRecipient
from app.db.models import (
    Book,
    BookPost,
    BookRecipient,
    Employee,
    PostAttachment,
    PostBook,
    PostDelivery,
    User,
)
from app.schemas.book_post import (
    BookConfidentiality,
    PostDetail,
    PostFile,
    PostList,
    PostMessage,
    PostRecord,
    PostRow,
    SendPurpose,
)
from app.services import book_post_access as access
from app.services import book_post_activity as activity
from app.services import ld_flow_audience as audience
from app.services import ld_flow_history as history
from app.services import ld_flow_policy as policy
from app.services import ld_flow_projection as projection
from app.services.book_post_common import people

Scope = Literal["inbox", "sent", "drafts", "done", "all"]
Workspace = Literal["department", "review", "team", "archived"]


def get(db: Session, user: User, post_id: int) -> BookPost:
    post = db.scalar(
        select(BookPost).where(BookPost.id == post_id, policy.visibility_clause(db, user))
    )
    if post is None:
        raise NotFoundError("POST_NOT_FOUND", "Correspondence not found.")
    return post


def _visible_parents(db: Session, user: User) -> Select[int, int, str | None]:
    """A new forward does not grant implicit history or ancestor attachment access."""
    child = aliased(BookPost)
    historical = exists(
        select(1)
        .where(LedgerPostReference.post_id == child.id, LedgerPostReference.historical.is_(True))
        .correlate(child)
    )
    child_had_access = or_(
        BookPost.sender_id == child.sender_id,
        exists(
            select(1)
            .where(
                PostDelivery.post_id == BookPost.id,
                PostDelivery.user_id == child.sender_id,
                PostDelivery.revoked_at.is_(None),
            )
            .correlate(BookPost, child)
        ),
    )
    return (
        select(
            child.id.label("child_id"),
            BookPost.id.label("parent_id"),
            func.coalesce(LedgerPostReference.ref, BookPost.ref).label("ref"),
        )
        .join_from(child, BookPost, child.parent_id == BookPost.id)
        .outerjoin(LedgerPostReference, LedgerPostReference.post_id == BookPost.id)
        .where(
            BookPost.ref.is_not(None),
            or_(
                policy.visibility_clause(db, user),
                and_(
                    historical,
                    child.kind == "forward",
                    BookPost.kind.in_(("new", "forward")),
                    child_had_access,
                    policy.source_visible(db, user),
                    policy.clearance_clause(db, user),
                ),
            ),
        )
    )


def _history(db: Session, user: User, post: BookPost) -> list[BookPost]:
    found: list[BookPost] = []
    if post.parent_id is None:
        return found
    edges = _visible_parents(db, user).subquery()
    query = select(BookPost).join(edges, edges.c.parent_id == BookPost.id)
    while post.parent_id is not None:
        parent = db.scalar(query.where(edges.c.child_id == post.id))
        if parent is None:
            break
        found.append(parent)
        post = parent
    found.reverse()
    return found


def context(db: Session, user: User, post_id: int, via: int | None) -> BookPost:
    if via is None or via == post_id:
        return get(db, user, post_id)
    for item in _history(db, user, get(db, user, via)):
        if item.id == post_id:
            return item
    raise NotFoundError("POST_NOT_FOUND", "Correspondence not found.")


def _file_rows(db: Session, post_ids: list[int]) -> dict[int, list[PostFile]]:
    result: dict[int, list[PostFile]] = defaultdict(list)
    for file, share_id in db.execute(
        select(PostAttachment, LedgerFlowSharedFile.file_id)
        .outerjoin(LedgerFlowSharedFile, LedgerFlowSharedFile.file_id == PostAttachment.id)
        .where(PostAttachment.post_id.in_(post_ids), history.active_file_clause())
        .order_by(PostAttachment.id)
    ):
        if share_id is not None:
            post = db.get(BookPost, file.post_id)
            if post is None:
                continue
            try:
                history.attachment(db, post, file.id)
            except NotFoundError:
                continue
        result[file.post_id].append(PostFile.model_validate(file))
    return result


def _records(
    db: Session,
    user: User,
    posts: list[BookPost],
    deliveries: dict[int, list[PostDelivery]],
) -> dict[int, PostRecord]:
    """Describe direct and reviewed Record sends the same way."""
    book_ids = {p.id: p.source_book_id for p in posts if p.source_book_id is not None}
    purposes: dict[int, str] = {}
    for route in db.scalars(
        select(RecordRoute)
        .join(
            PostBook,
            and_(PostBook.post_id == RecordRoute.post_id, PostBook.book_id == RecordRoute.book_id),
        )
        .where(RecordRoute.post_id.in_([p.id for p in posts if p.id not in book_ids]))
    ):
        book_ids[route.post_id] = route.book_id
        purposes[route.post_id] = route.purpose
    if not book_ids:
        return {}
    legacy_ids = [
        d.legacy_id
        for post_id in book_ids
        for d in deliveries.get(post_id, ())
        if d.legacy_id is not None
    ]
    sends = {
        row.id: row
        for row in db.scalars(select(BookRecipient).where(BookRecipient.id.in_(legacy_ids)))
    }
    books = {
        book.id: book
        for book in db.execute(
            select(Book.id, Book.ref_number, Book.confidentiality, Book.priority).where(
                Book.id.in_(set(book_ids.values())),
                Book.id.in_(access.sent_book_ids(db, user)),
            )
        )
    }
    # One recipient's Record never completes work shared by a department.
    shared = set(
        db.scalars(
            select(LedgerTaskRecipient.delivery_id)
            .join(PostDelivery, PostDelivery.id == LedgerTaskRecipient.delivery_id)
            .where(PostDelivery.post_id.in_(book_ids))
        )
    )
    records: dict[int, PostRecord] = {}
    for post in posts:
        book_id = book_ids.get(post.id)
        if book_id is None:
            continue
        rows = [
            (d, sends.get(d.legacy_id) if d.legacy_id is not None else None)
            for d in deliveries.get(post.id, ())
        ]
        purpose = purposes.get(post.id) or next(
            (send.purpose for _, send in rows if send is not None), None
        )
        if purpose is None:
            continue
        active = (
            [(d, send) for d, send in rows if d.revoked_at is None]
            if post.sender_id == user.id
            else []
        )
        book = books.get(book_id)
        records[post.id] = PostRecord(
            book_id=book.id if book else None,
            ref=book.ref_number if book else None,
            confidentiality=cast(BookConfidentiality, book.confidentiality) if book else "general",
            urgent=book is not None and book.priority == "High",
            purpose=cast(SendPurpose, purpose),
            recipients=len(active),
            # Opening the paper in Records marks its receipt, not the message.
            opened=sum(
                d.read_at is not None or (send is not None and send.read_at is not None)
                for d, send in active
            ),
            done=sum(
                d.done_at is not None
                or (send is not None and send.done_at is not None and d.id not in shared)
                for d, send in active
            ),
        )
    return records


def source_post(db: Session, user: User, book_id: int) -> int | None:
    """The caller's own correspondence for a Record: received first, then sent."""
    received = policy.active_received(db, user)
    # A returned send keeps its route after its Record link is removed.
    routed = (
        select(RecordRoute.post_id)
        .join(
            PostBook,
            and_(PostBook.post_id == RecordRoute.post_id, PostBook.book_id == RecordRoute.book_id),
        )
        .where(RecordRoute.book_id == book_id)
    )
    return db.scalar(
        select(BookPost.id)
        .where(
            or_(BookPost.source_book_id == book_id, BookPost.id.in_(routed)),
            BookPost.ref.is_not(None),
            policy.visibility_clause(db, user),
            or_(BookPost.sender_id == user.id, received),
        )
        .order_by(case((received, 0), else_=1), BookPost.updated_at.desc(), BookPost.id.desc())
        .limit(1)
    )


def _rows(
    db: Session,
    user: User,
    posts: list[BookPost],
    file_posts: set[int],
    previews: dict[int, str] | None = None,
) -> list[PostRow]:
    from app.services import ld_tasks

    if not posts:
        return []
    ids = [p.id for p in posts]
    flows = {
        flow.post_id: flow
        for flow in db.scalars(select(LedgerFlow).where(LedgerFlow.post_id.in_(ids)))
    }
    references = {
        ref.post_id: ref
        for ref in db.scalars(
            select(LedgerPostReference).where(LedgerPostReference.post_id.in_(ids))
        )
    }
    reviewer_ids = {
        flow.reviewer_id
        for flow in flows.values()
        if flow.reviewer_id is not None and flow.state == "review"
    }
    valid_reviewers = policy.eligible_reviewers(db, reviewer_ids, "general")
    unavailable = policy.invalid_origin_ids(db, post_ids=ids) if reviewer_ids else set()
    secret_reviewers = policy.eligible_reviewers(
        db,
        {
            flow.reviewer_id
            for flow in flows.values()
            if flow.level == "secret"
            and flow.reviewer_id is not None
            and flow.reviewer_id in valid_reviewers
        },
        "secret",
    )
    by_post: dict[int, list[PostDelivery]] = defaultdict(list)
    mine = []
    uids = {p.sender_id for p in posts}
    for delivery in db.scalars(
        select(PostDelivery).where(PostDelivery.post_id.in_(ids)).order_by(PostDelivery.id)
    ):
        by_post[delivery.post_id].append(delivery)
        uids.add(delivery.user_id)
        if delivery.user_id == user.id and delivery.revoked_at is None:
            mine.append(delivery)
    personal_read = ld_tasks.personal_read_times(db, user, mine)
    personal_done = ld_tasks.personal_done_times(db, user, mine)
    received = {d.post_id: d for d in mine}
    for p in posts:
        uids.update(p.draft_ids)
        if (flow := flows.get(p.id)) is not None:
            uids.update(flow.named_ids)
    persons = people(db, uids)
    refs: dict[int, tuple[int, str | None]] = {}
    children = [p.id for p in posts if p.parent_id is not None]
    if children:
        edges = _visible_parents(db, user).subquery()
        refs = {
            row.child_id: (row.parent_id, row.ref)
            for row in db.execute(select(edges).where(edges.c.child_id.in_(children)))
        }
    attached = file_posts | set(
        db.scalars(select(PostBook.post_id).where(PostBook.post_id.in_(ids)))
    )
    records = _records(db, user, posts, by_post)
    rows: list[PostRow] = []
    for p in posts:
        deliveries = by_post[p.id]
        flow = flows.get(p.id)
        ref = references.get(p.id)
        own = received.get(p.id)
        recipients = [d.user_id for d in deliveries if d.revoked_at is None]
        revoked = bool(deliveries) and not recipients
        if not recipients:
            recipients = (
                [d.user_id for d in deliveries]
                if revoked
                else (flow.named_ids if flow else p.draft_ids)
            )
        rows.append(
            PostRow(
                id=p.id,
                ref=ref.ref if ref else p.ref,
                subject=p.subject,
                sender=persons[p.sender_id],
                recipients=[persons[uid] for uid in recipients],
                kind=p.kind,
                parent_id=refs[p.id][0] if p.id in refs else None,
                parent_ref=refs[p.id][1] if p.id in refs else None,
                updated_at=p.updated_at,
                read_at=personal_read.get(p.id, own.read_at if own else None),
                done_at=personal_done.get(p.id),
                revoked=revoked or (flow is not None and flow.state == "recalled"),
                has_files=p.id in attached or p.source_book_id is not None,
                preview=previews[p.id] if previews is not None else p.body_text[:180],
                revision=p.revision,
                department=flow.department if flow else None,
                departments=flow.departments if flow else [],
                level=flow.level if flow else "general",
                priority=flow.priority if flow else "normal",
                state=flow.state
                if flow
                else ("draft" if p.ref is None else "recalled" if revoked else "released"),
                reviewer_id=flow.reviewer_id
                if flow
                and p.id not in unavailable
                and flow.reviewer_id
                in (secret_reviewers if flow.level == "secret" else valid_reviewers)
                else None,
                previous=ref.previous if ref else False,
                record=records.get(p.id),
            )
        )
    return rows


def detail(db: Session, user: User, post: BookPost) -> PostDetail:
    posts = [*_history(db, user, post), post]
    files = _file_rows(db, [p.id for p in posts])
    messages = [
        PostMessage(
            **row.model_dump(),
            body_html=p.body_html or escape(p.body_text).replace("\n", "<br>"),
            files=files.get(p.id, []),
            links=access.links(db, user, p),
        )
        for p, row in zip(posts, _rows(db, user, posts, set(files)), strict=True)
    ]
    current = messages.pop()
    flow = policy.get_flow(db, post.id)
    routing, permissions = projection.project(db, user, post, flow, current.links)
    named = [person for person in current.recipients] if flow is None else []
    if flow is not None:
        names = people(db, set(flow.named_ids))
        named = [names[uid] for uid in flow.named_ids]
    return PostDetail(
        **current.model_dump(),
        history=messages,
        tracking=activity.tracking(db, user, post) if post.ref else [],
        routing=routing,
        permissions=permissions,
        target_recipients=named,
        reply=audience.reply_audience(db, user, post),
    )


def _midnight(day: date) -> datetime:
    return (
        datetime.combine(day, time.min, ORGANIZATION_TIMEZONE).astimezone(UTC).replace(tzinfo=None)
    )


def _department(db: Session, user: User, department: str) -> ColumnElement[bool]:
    from app.services.ld_tasks_visibility import cutoffs

    destinations = func.json_each(LedgerFlow.departments).table_valued("value")
    addressed = exists(
        select(1)
        .where(
            LedgerFlow.post_id == BookPost.id,
            or_(
                LedgerFlow.department == department,
                exists(
                    select(1)
                    .select_from(destinations)
                    .where(destinations.c.value == department)
                    .correlate(LedgerFlow)
                ),
            ),
        )
        .correlate(BookPost)
    )
    if department != next(iter(cutoffs(db, user)), None):
        return addressed
    # A direct Record send has no department of its own. Like the Inbox, keep
    # it with the primary one, or its sender could never find it again.
    return or_(
        addressed,
        ~exists(
            select(1)
            .where(LedgerFlow.post_id == BookPost.id, LedgerFlow.department.is_not(None))
            .correlate(BookPost)
        ),
    )


def _file_search(db: Session, q: str, visible: ColumnElement[bool]) -> ColumnElement[bool]:
    file_matches = select(PostAttachment.post_id).where(
        PostAttachment.name.icontains(q, autoescape=True),
        history.active_file_clause(),
        ~exists(
            select(1)
            .where(LedgerFlowSharedFile.file_id == PostAttachment.id)
            .correlate(PostAttachment)
        ),
    )
    # A reshared filename is as protected as its bytes. Only test source
    # authority for shared attachments that actually match the search term.
    share_ids = set()
    for post, file_id in db.execute(
        select(BookPost, PostAttachment.id)
        .join(PostAttachment, PostAttachment.post_id == BookPost.id)
        .join(LedgerFlowSharedFile, LedgerFlowSharedFile.file_id == PostAttachment.id)
        .where(
            visible, PostAttachment.name.icontains(q, autoescape=True), history.active_file_clause()
        )
        .options(defer(BookPost.body_html), defer(BookPost.body_text))
    ):
        try:
            history.attachment(db, post, file_id)
        except NotFoundError:
            continue
        share_ids.add(post.id)
    return or_(BookPost.id.in_(file_matches), BookPost.id.in_(share_ids))


def mailbox(
    db: Session,
    user: User,
    scope: Scope,
    q: str,
    start: date | None,
    end: date | None,
    offset: int,
    limit: int,
    *,
    workspace: Workspace | None = None,
    department: str | None = None,
    folder_id: int | None = None,
) -> PostList:
    from app.services import ld_tasks

    visible = policy.visibility_clause(db, user)
    received = policy.active_received(db, user)
    personal_archive = ld_tasks.personal_archive_clause(user.id, BookPost.id)
    sent = BookPost.sender_id == user.id
    editable = or_(
        BookPost.ref.is_(None),
        exists(
            select(1)
            .where(LedgerFlow.post_id == BookPost.id, LedgerFlow.state == "returned")
            .correlate(BookPost)
        ),
    )
    if workspace == "review":
        membership = policy.review_visible(db, user)
    elif workspace == "archived":
        membership = visible
    elif scope == "drafts" and workspace != "team":
        membership = and_(sent, editable)
    elif scope == "sent" and workspace != "team":
        origin = policy.origin_visible(db, user, department)
        membership = and_(or_(sent, origin), BookPost.ref.is_not(None), ~personal_archive)
    elif scope == "all" and workspace != "team":
        membership = visible
    else:
        membership = received
    query = select(BookPost).where(visible, membership)
    # Inbox, Done and received archives use delivery membership below, including
    # personal mail without a destination department. Unread counts do the same.
    if department is not None and (workspace == "review" or scope not in ("inbox", "done")):
        addressed = _department(db, user, department)
        # The archive's own posts have no delivery to match, so match their route.
        query = query.where(or_(~sent, addressed) if workspace == "archived" else addressed)
    if workspace != "review":
        filtered = ld_tasks.queue_ids(db, user, workspace or "department", department, scope=scope)
        if filtered is not None:
            query = query.where(BookPost.id.in_(filtered))
    if folder_id is not None:
        from app.services import ld_folders

        query = query.where(BookPost.id.in_(ld_folders.post_ids(db, user, folder_id)))
    if start is not None:
        query = query.where(BookPost.updated_at >= _midnight(start))
    if end is not None and end < date.max:
        query = query.where(BookPost.updated_at < _midnight(end + timedelta(days=1)))
    if q:
        users = (
            select(User.id)
            .outerjoin(Employee, Employee.id == User.employee_id)
            .where(
                or_(
                    User.display_name.icontains(q, autoescape=True),
                    Employee.name_en.icontains(q, autoescape=True),
                    Employee.name_ar.icontains(q, autoescape=True),
                    User.employee_id.icontains(q, autoescape=True),
                )
            )
        )
        draft_users = func.json_each(BookPost.draft_ids).table_valued("value")
        book_ids = access.visible_book_ids(db, user).where(
            Book.ref_number.icontains(q, autoescape=True)
        )
        aliases = (
            select(LedgerPostReference.ref)
            .join(BookPost, BookPost.id == LedgerPostReference.post_id)
            .where(visible, BookPost.ref.icontains(q, autoescape=True))
            .correlate(None)
        )
        query = query.where(
            or_(
                BookPost.subject.icontains(q, autoescape=True),
                BookPost.body_text.icontains(q, autoescape=True),
                BookPost.ref.icontains(q, autoescape=True),
                BookPost.sender_id.in_(users),
                BookPost.id.in_(
                    select(LedgerPostReference.post_id).where(
                        or_(
                            LedgerPostReference.ref.icontains(q, autoescape=True),
                            LedgerPostReference.ref.in_(aliases),
                        )
                    )
                ),
                BookPost.id.in_(
                    select(PostDelivery.post_id).where(
                        PostDelivery.user_id.in_(users), PostDelivery.revoked_at.is_(None)
                    )
                ),
                select(draft_users.c.value).where(draft_users.c.value.in_(users)).exists(),
                _file_search(db, q, visible),
                BookPost.source_book_id.in_(
                    access.sent_book_ids(db, user).where(
                        Book.ref_number.icontains(q, autoescape=True)
                    )
                ),
                and_(received, BookPost.id.in_(access.permitted_reference_posts(db, user, q))),
                BookPost.id.in_(select(PostBook.post_id).where(PostBook.book_id.in_(book_ids))),
            )
        )
    unread = 0
    if workspace in (None, "department"):
        count_unread = (
            select(func.count())
            .select_from(BookPost)
            .where(
                visible,
                received,
                ~personal_archive,
                BookPost.id.in_(
                    select(PostDelivery.post_id).where(
                        PostDelivery.user_id == user.id,
                        PostDelivery.revoked_at.is_(None),
                        ld_tasks.post_read_at_expr().is_(None),
                    )
                ),
            )
        )
        eligible = ld_tasks.queue_ids(
            db, user, workspace or "department", department, scope="inbox"
        )
        if eligible is not None:
            count_unread = count_unread.where(BookPost.id.in_(eligible))
        unread = db.scalar(count_unread) or 0
    total = db.scalar(query.with_only_columns(func.count(), maintain_column_froms=True)) or 0
    if offset >= total:
        return PostList(items=[], total=total, unread=unread)
    excerpt: ColumnElement[str] = func.substr(BookPost.body_text, 1, 180)
    page = db.execute(
        query.with_only_columns(BookPost, excerpt)
        .options(defer(BookPost.body_html), defer(BookPost.body_text))
        .order_by(BookPost.updated_at.desc(), BookPost.id.desc())
        .offset(offset)
        .limit(limit)
    ).all()
    posts = [post for post, _ in page]
    files = _file_rows(db, [post.id for post in posts])
    return PostList(
        items=_rows(db, user, posts, set(files), {post.id: snippet for post, snippet in page}),
        total=total,
        unread=unread,
    )
