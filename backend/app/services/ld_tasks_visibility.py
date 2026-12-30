"""Relational delivery policy and personal inbox projections, never opening receipts."""

from collections.abc import Iterator, Sequence
from contextlib import contextmanager
from datetime import datetime
from typing import Literal

from sqlalchemy import ColumnElement, Select, and_, case, exists, false, or_, select
from sqlalchemy.orm import InstrumentedAttribute, Session
from sqlalchemy.sql import CompoundSelect

from app.core.clock import utcnow
from app.db.ld_tasks import (
    LedgerDepartmentTask,
    LedgerPostPreference,
    LedgerRecordPreference,
    LedgerTaskEnvelope,
    LedgerTaskNamedRecipient,
    LedgerTaskRecipient,
)
from app.db.models import BookPost, BookRecipient, PostDelivery, User

TaskQueue = Literal["active", "completed", "archived"]


@contextmanager
def projection_stints(db: Session, user: User) -> Iterator[None]:
    """One read projection, never across requests, transfers, or access changes."""
    key = ("ledger_stints", user.id)
    db.info[key] = cutoffs(db, user)
    try:
        yield
    finally:
        db.info.pop(key, None)


def cutoffs(db: Session, user: User, department: str | None = None) -> dict[str, datetime | None]:
    from app.services import ld_org

    stints: dict[str, datetime | None] | None = db.info.get(("ledger_stints", user.id))
    if stints is None:
        stints = ld_org.current_stints(db, user)
    if department is None:
        return stints
    return {department: stints[department]} if department in stints else {}


def _stint_predicate(mine: dict[str, datetime | None]) -> ColumnElement[bool]:
    clauses = [
        LedgerTaskEnvelope.department == name
        if since is None
        else and_(LedgerTaskEnvelope.department == name, LedgerTaskEnvelope.released_at >= since)
        for name, since in mine.items()
    ]
    return or_(*clauses) if clauses else false()


def _audience(
    mine: dict[str, datetime | None], queue: TaskQueue | None = None
) -> ColumnElement[bool]:
    if not mine:
        return false()
    snapshot = (
        select(LedgerTaskRecipient.delivery_id)
        .join(
            LedgerTaskEnvelope,
            and_(
                LedgerTaskEnvelope.department == LedgerTaskRecipient.department,
                LedgerTaskEnvelope.post_id == PostDelivery.post_id,
            ),
        )
        .where(LedgerTaskRecipient.delivery_id == PostDelivery.id, _stint_predicate(mine))
        .correlate(PostDelivery)
    )
    if queue is not None:
        # Earlier envelopes retain their authorized history, search and folder
        # access, but aren't a second actionable row in this department queue.
        snapshot = snapshot.join(
            LedgerDepartmentTask,
            and_(
                LedgerDepartmentTask.root_id == LedgerTaskEnvelope.root_id,
                LedgerDepartmentTask.department == LedgerTaskEnvelope.department,
                LedgerDepartmentTask.latest_post_id == LedgerTaskEnvelope.post_id,
            ),
        )
        match queue:
            case "archived":
                snapshot = snapshot.where(LedgerDepartmentTask.archived_at.is_not(None))
            case "completed":
                snapshot = snapshot.where(
                    LedgerDepartmentTask.archived_at.is_(None),
                    LedgerDepartmentTask.state == "completed",
                )
            case "active":
                snapshot = snapshot.where(
                    LedgerDepartmentTask.archived_at.is_(None),
                    LedgerDepartmentTask.state != "completed",
                )
    return snapshot.exists()


def _personal_delivery() -> ColumnElement[bool]:
    return or_(
        exists().where(LedgerTaskNamedRecipient.delivery_id == PostDelivery.id),
        ~exists().where(LedgerTaskEnvelope.post_id == PostDelivery.post_id),
    )


def _received(user_id: int, mine: dict[str, datetime | None]) -> tuple[ColumnElement[bool], ...]:
    return (
        PostDelivery.user_id == user_id,
        PostDelivery.revoked_at.is_(None),
        or_(_personal_delivery(), _audience(mine)),
    )


def delivery_ids(db: Session, user: User) -> Select[int]:
    """Active direct or department-derived delivery IDs, suitable for SQL predicates."""
    return select(PostDelivery.post_id).where(*_received(user.id, cutoffs(db, user)))


def delivery_visible(db: Session, user: User, post: BookPost) -> bool:
    return db.scalar(delivery_ids(db, user).where(PostDelivery.post_id == post.id)) is not None


def has_department_delivery(db: Session, user: User, post: BookPost) -> bool:
    return bool(departments_for(db, user, post.id))


def departments_for(db: Session, user: User, post_id: int) -> set[str]:
    mine = cutoffs(db, user)
    if not mine:
        return set()
    return set(
        db.scalars(
            select(LedgerTaskEnvelope.department)
            .join(PostDelivery, PostDelivery.post_id == LedgerTaskEnvelope.post_id)
            .join(
                LedgerTaskRecipient,
                and_(
                    LedgerTaskRecipient.delivery_id == PostDelivery.id,
                    LedgerTaskRecipient.department == LedgerTaskEnvelope.department,
                ),
            )
            .where(
                LedgerTaskEnvelope.post_id == post_id,
                PostDelivery.user_id == user.id,
                PostDelivery.revoked_at.is_(None),
                _stint_predicate(mine),
            )
        )
    )


def recipient(db: Session, user: User, post_id: int) -> PostDelivery | None:
    return db.scalar(
        select(PostDelivery).where(
            PostDelivery.post_id == post_id, *_received(user.id, cutoffs(db, user))
        )
    )


def archived_at(
    db: Session, post: BookPost, pref: LedgerPostPreference | None, delivery: PostDelivery | None
) -> datetime | None:
    if pref is not None and pref.archived_at is not None:
        return pref.archived_at
    if delivery is not None and delivery.legacy_id is not None:
        return db.scalar(
            select(BookRecipient.archived_at).where(BookRecipient.id == delivery.legacy_id)
        )
    return None


def _mirror_preference(db: Session, row: BookRecipient) -> LedgerPostPreference | None:
    return db.scalar(
        select(LedgerPostPreference)
        .join(PostDelivery, PostDelivery.post_id == LedgerPostPreference.post_id)
        .where(
            PostDelivery.legacy_id == row.id,
            LedgerPostPreference.user_id == row.user_id,
        )
    )


def set_record_archive(db: Session, row: BookRecipient, value: bool) -> None:
    row.archived_at = utcnow() if value else None
    pref = _mirror_preference(db, row)
    if pref is not None:
        pref.archived_at = None


def set_post_archive(
    db: Session, user_id: int, post: BookPost, delivery: PostDelivery | None, value: bool
) -> None:
    if delivery is not None and delivery.legacy_id is not None:
        row = db.get_one(BookRecipient, delivery.legacy_id)
        row.archived_at = utcnow() if value else None
        if value:
            return
    if value:
        pref = post_preference(db, user_id, post.id)
        if pref.archived_at is None:
            pref.archived_at = utcnow()
    else:
        existing = db.get(LedgerPostPreference, (post.id, user_id))
        if existing is not None:
            existing.archived_at = None


def personal_archive_clause(
    user_id: int, post_id: InstrumentedAttribute[int]
) -> ColumnElement[bool]:
    return exists().where(
        LedgerPostPreference.post_id == post_id,
        LedgerPostPreference.user_id == user_id,
        LedgerPostPreference.archived_at.is_not(None),
    )


def _receipt_done() -> ColumnElement[bool]:
    """Done on the Record alone: reviewed sends once kept the two apart.

    Shared work is completed by its handler, never by one recipient's Record.
    """
    return and_(
        exists(
            select(1)
            .select_from(BookRecipient)
            .where(BookRecipient.id == PostDelivery.legacy_id, BookRecipient.done_at.is_not(None))
            .correlate(PostDelivery)
        ),
        ~exists(
            select(1)
            .select_from(LedgerTaskRecipient)
            .where(LedgerTaskRecipient.delivery_id == PostDelivery.id)
            .correlate(PostDelivery)
        ),
    )


def personal_done_times(
    db: Session, user: User, deliveries: Sequence[PostDelivery]
) -> dict[int, datetime | None]:
    """Return effective completion by post ID for this actor's listed deliveries."""
    times = {row.post_id: row.done_at for row in deliveries}
    pending = [row.id for row in deliveries if row.done_at is None and row.legacy_id is not None]
    if pending:
        times.update(
            db.execute(
                select(PostDelivery.post_id, BookRecipient.done_at)
                .join(BookRecipient, BookRecipient.id == PostDelivery.legacy_id)
                .where(
                    PostDelivery.id.in_(pending),
                    PostDelivery.user_id == user.id,
                    _receipt_done(),
                )
            )
            .tuples()
            .all()
        )
    return times


def queue_ids(
    db: Session,
    user: User,
    workspace: str | None,
    department: str | None,
    *,
    scope: str | None = None,
) -> Select[int] | CompoundSelect[int] | None:
    """Apply queue membership before pagination and avoid materializing the mailbox."""
    if workspace not in ("team", "archived") and (
        scope not in ("inbox", "done") or workspace == "review"
    ):
        return None

    mine = cutoffs(db, user)
    selected = (
        mine if department is None else {name: mine[name] for name in mine if name == department}
    )
    delivered = select(PostDelivery.post_id).where(*_received(user.id, mine))
    personal_archive = or_(
        personal_archive_clause(user.id, PostDelivery.post_id),
        # A Record send is one item here and in Records.
        exists(
            select(1)
            .select_from(BookRecipient)
            .where(
                BookRecipient.id == PostDelivery.legacy_id,
                BookRecipient.archived_at.is_not(None),
            )
            .correlate(PostDelivery)
        ),
    )
    matching_department = _audience(selected)
    if department is not None:
        # A named delivery or Record has no department of its own. Keep it
        # in the primary inbox, never in a secondary team's queue.
        if department == next(iter(mine), None) and workspace != "team":
            delivered = delivered.where(or_(matching_department, _personal_delivery()))
        else:
            delivered = delivered.where(matching_department)
    if workspace == "archived":
        archived = delivered.where(or_(personal_archive, _audience(selected, "archived")))
        authored = (
            select(BookPost.id)
            .join(LedgerPostPreference, LedgerPostPreference.post_id == BookPost.id)
            .where(
                BookPost.sender_id == user.id,
                LedgerPostPreference.user_id == user.id,
                LedgerPostPreference.archived_at.is_not(None),
            )
        )
        return archived.union(authored)

    query = delivered.where(~personal_archive)
    if workspace == "team" or scope == "done":
        shared = _audience(selected, "completed")
        if workspace == "team":
            return query.where(shared)
        independent = or_(PostDelivery.done_at.is_not(None), _receipt_done())
    else:
        shared = _audience(selected, "active")
        independent = and_(PostDelivery.done_at.is_(None), ~_receipt_done())
    return query.where(or_(shared, and_(~matching_department, independent)))


def filter_ids(
    db: Session,
    user: User,
    workspace: str | None,
    department: str | None,
    *,
    scope: str | None = None,
) -> set[int] | None:
    query = queue_ids(db, user, workspace, department, scope=scope)
    return set(db.scalars(query)) if query is not None else None


def _post_pref_match() -> tuple[ColumnElement[bool], ...]:
    return (
        LedgerPostPreference.post_id == PostDelivery.post_id,
        LedgerPostPreference.user_id == PostDelivery.user_id,
        LedgerPostPreference.read_overridden.is_(True),
    )


def post_read_at_expr() -> ColumnElement[datetime | None]:
    match = _post_pref_match()
    value = select(LedgerPostPreference.read_at).where(*match).correlate(PostDelivery)
    # Opening the paper in Records marks its receipt, not the correspondence audit.
    receipt = (
        select(record_read_at_expr())
        .select_from(BookRecipient)
        .where(BookRecipient.id == PostDelivery.legacy_id)
        .correlate(PostDelivery)
    )
    return case(
        (value.exists(), value.scalar_subquery()),
        (PostDelivery.legacy_id.is_not(None), receipt.scalar_subquery()),
        else_=PostDelivery.read_at,
    )


def personal_read_at(
    db: Session, user: User, post_id: int, receipt: datetime | None
) -> datetime | None:
    pref = db.get(LedgerPostPreference, (post_id, user.id))
    return pref.read_at if pref is not None and pref.read_overridden else receipt


def personal_read_times(
    db: Session, user: User, deliveries: Sequence[PostDelivery]
) -> dict[int, datetime | None]:
    """Return effective read flags by post ID for this actor's listed deliveries."""
    if not deliveries:
        return {}
    return dict(
        db.execute(
            select(PostDelivery.post_id, post_read_at_expr()).where(
                PostDelivery.id.in_([row.id for row in deliveries]),
                PostDelivery.user_id == user.id,
            )
        )
        .tuples()
        .all()
    )


def record_read_at_expr() -> ColumnElement[datetime | None]:
    value = (
        select(LedgerRecordPreference.read_at)
        .where(
            LedgerRecordPreference.recipient_id == BookRecipient.id,
            LedgerRecordPreference.read_overridden.is_(True),
        )
        .correlate(BookRecipient)
    )
    return case((value.exists(), value.scalar_subquery()), else_=BookRecipient.read_at)


def record_read_times(db: Session, rows: Sequence[BookRecipient]) -> dict[int, datetime | None]:
    times = {row.id: row.read_at for row in rows}
    if times:
        times.update(
            (recipient_id, read_at)
            for recipient_id, read_at in db.execute(
                select(LedgerRecordPreference.recipient_id, LedgerRecordPreference.read_at).where(
                    LedgerRecordPreference.recipient_id.in_(times),
                    LedgerRecordPreference.read_overridden.is_(True),
                )
            )
        )
    return times


def post_preference(db: Session, user_id: int, post_id: int) -> LedgerPostPreference:
    pref = db.get(LedgerPostPreference, (post_id, user_id))
    if pref is None:
        pref = LedgerPostPreference(post_id=post_id, user_id=user_id)
        db.add(pref)
    return pref


def record_preference(db: Session, recipient_id: int) -> LedgerRecordPreference:
    pref = db.get(LedgerRecordPreference, recipient_id)
    if pref is None:
        pref = LedgerRecordPreference(recipient_id=recipient_id)
        db.add(pref)
    return pref


def opened_post(db: Session, user: User, post: BookPost) -> None:
    """Only an explicit open clears a manually unread flag."""
    pref = db.get(LedgerPostPreference, (post.id, user.id))
    if pref is not None:
        pref.read_overridden = False
        pref.read_at = None
    delivery = recipient(db, user, post.id)
    if delivery is not None and delivery.legacy_id is not None:
        record = db.get(LedgerRecordPreference, delivery.legacy_id)
        if record is not None:
            record.read_overridden = False
            record.read_at = None


def clear_mirror_read_override(db: Session, row: BookRecipient) -> None:
    pref = _mirror_preference(db, row)
    if pref is not None:
        pref.read_overridden = False
        pref.read_at = None


def opened_record(db: Session, user: User, book_id: int) -> None:
    """Called after full access to the intentionally opened Record is verified."""
    rows = db.scalars(
        select(BookRecipient).where(
            BookRecipient.book_id == book_id,
            BookRecipient.user_id == user.id,
            BookRecipient.revoked_at.is_(None),
        )
    )
    opened_at = utcnow()
    for row in rows:
        clear_mirror_read_override(db, row)
        pref = record_preference(db, row.id)
        if pref.opened_at is None:
            pref.opened_at = opened_at
        if row.read_at is None:
            row.read_at = opened_at
        pref.read_overridden = False
        pref.read_at = None
