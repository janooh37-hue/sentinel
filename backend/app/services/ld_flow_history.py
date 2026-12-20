"""Version and attachment history is never a grant to its old contents."""

from collections.abc import Iterable
from dataclasses import dataclass

from sqlalchemy import ColumnElement, exists, func, select
from sqlalchemy.orm import Session

from app.api.errors import NotFoundError
from app.db.ld_flow import LedgerFlow, LedgerFlowEvent, LedgerFlowSharedFile, LedgerFlowVersion
from app.db.models import BookPost, PostAttachment, PostBook, User
from app.schemas.book_post import PostFile, PostRouteVersion
from app.services import book_post_access as access
from app.services import ld_flow_policy as policy
from app.services.book_post_common import now, people


def active_file_clause() -> ColumnElement[bool]:
    removed = func.json_each(LedgerFlow.removed_file_ids).table_valued("value")
    return ~exists(
        select(1)
        .select_from(LedgerFlow, removed)
        .where(LedgerFlow.post_id == PostAttachment.post_id, removed.c.value == PostAttachment.id)
        .correlate(PostAttachment)
    )


def current_files(db: Session, post_id: int) -> list[PostAttachment]:
    return list(
        db.scalars(
            select(PostAttachment)
            .where(PostAttachment.post_id == post_id, active_file_clause())
            .order_by(PostAttachment.id)
        )
    )


def file_not_found() -> NotFoundError:
    return NotFoundError("POST_FILE_NOT_FOUND", "Attachment not found.")


def event(
    db: Session,
    post: BookPost,
    actor_id: int | None,
    action: str,
    reason: str | None = None,
    *,
    audience: list[int] | None = None,
    revision: int | None = None,
) -> None:
    flow = policy.get_flow(db, post.id)
    assert flow is not None
    db.add(
        LedgerFlowEvent(
            post_id=post.id,
            actor_id=actor_id,
            action=action,
            revision=revision or post.revision,
            reason=reason or None,
            audience=audience,
            level=flow.level,
        )
    )


def snapshot(db: Session, post: BookPost, flow: LedgerFlow, actor: User) -> None:
    pins = [
        {"book_id": book_id, "version_id": version_id}
        for book_id, version_id in db.execute(
            select(PostBook.book_id, PostBook.version_id)
            .where(PostBook.post_id == post.id)
            .order_by(PostBook.id)
        )
    ]
    file_ids = list(
        db.scalars(
            select(PostAttachment.id)
            .where(PostAttachment.post_id == post.id, active_file_clause())
            .order_by(PostAttachment.id)
        )
    )
    flow.content_revision = post.revision
    db.add(
        LedgerFlowVersion(
            post_id=post.id,
            revision=post.revision,
            actor_id=actor.id,
            subject=post.subject,
            body_html=post.body_html,
            named_ids=flow.named_ids,
            departments=flow.departments,
            level=flow.level,
            priority=flow.priority,
            file_ids=file_ids,
            pins=pins,
        )
    )


def record_edit(db: Session, post: BookPost, actor: User, action: str = "edit") -> None:
    flow = policy.get_flow(db, post.id)
    if flow is None:
        raise NotFoundError("POST_NOT_FOUND", "Correspondence not found.")
    post.revision += 1
    post.updated_at = now()
    if flow.original_revision is not None:
        snapshot(db, post, flow, actor)
        event(db, post, actor.id, action)
    db.flush()


def _versions(db: Session, user: User, post: BookPost) -> list[LedgerFlowVersion]:
    if not policy.can_see_versions(db, user, post):
        return []
    stmt = select(LedgerFlowVersion).where(LedgerFlowVersion.post_id == post.id)
    if not policy.cleared(db, user, "secret"):
        stmt = stmt.where(LedgerFlowVersion.level != "secret")
    return list(db.scalars(stmt.order_by(LedgerFlowVersion.revision)))


def historic_pin(db: Session, user: User, post: BookPost, bid: int, vid: int) -> bool:
    return any(
        {"book_id": bid, "version_id": vid} in version.pins for version in _versions(db, user, post)
    )


@dataclass(frozen=True)
class Attachment:
    file: PostAttachment
    source: PostAttachment

    @property
    def id(self) -> int:
        return self.file.id

    @property
    def post_id(self) -> int:
        return self.file.post_id

    @property
    def name(self) -> str:
        return self.file.name

    @property
    def size(self) -> int:
        return self.file.size

    @property
    def data(self) -> bytes:
        return self.source.data


def _member_file(db: Session, post: BookPost, file_id: int, user: User | None) -> PostAttachment:
    file = db.get(PostAttachment, file_id)
    if file is None or file.post_id != post.id:
        raise file_not_found()
    flow = policy.get_flow(db, post.id)
    if (
        flow is not None
        and file_id in flow.removed_file_ids
        and (
            user is None
            or not any(file_id in version.file_ids for version in _versions(db, user, post))
        )
    ):
        raise file_not_found()
    return file


def attachment(
    db: Session,
    post: BookPost,
    file_id: int,
    *,
    user: User | None = None,
) -> Attachment:
    """Resolve one intentional reshare without copying bytes or exposing its siblings."""
    from app.services import book_post_read as read

    file = _member_file(db, post, file_id, user)
    source = file
    while (share := db.get(LedgerFlowSharedFile, source.id)) is not None:
        actor = db.get(User, share.actor_id)
        if actor is None:
            raise file_not_found()
        try:
            parent = read.context(db, actor, share.source_post_id, share.via_id)
            source = _member_file(db, parent, share.source_id, actor)
        except NotFoundError as err:
            raise file_not_found() from err
    return Attachment(file=file, source=source)


def available_files(
    db: Session,
    post: BookPost,
    files: Iterable[PostAttachment],
    shared_ids: set[int],
) -> list[PostFile]:
    available = []
    for file in files:
        if file.id in shared_ids:
            try:
                attachment(db, post, file.id)
            except NotFoundError:
                continue
        available.append(PostFile.model_validate(file))
    return available


def project_versions(db: Session, user: User, post: BookPost) -> list[PostRouteVersion]:
    versions = _versions(db, user, post)
    if not versions:
        return []
    ids = {version.actor_id for version in versions}
    ids.update(uid for version in versions for uid in version.named_ids)
    names = people(db, ids)
    file_ids = {fid for version in versions for fid in version.file_ids}
    files = {}
    for file in (
        db.scalars(
            select(PostAttachment).where(
                PostAttachment.post_id == post.id, PostAttachment.id.in_(file_ids)
            )
        )
        if file_ids
        else ()
    ):
        try:
            attachment(db, post, file.id, user=user)
        except NotFoundError:
            continue
        files[file.id] = PostFile.model_validate(file)
    return [
        PostRouteVersion(
            revision=version.revision,
            actor=names[version.actor_id],
            at=version.at,
            subject=version.subject,
            body_html=version.body_html,
            recipients=[names[uid] for uid in version.named_ids],
            departments=version.departments,
            level=version.level,
            priority=version.priority,
            files=[files[fid] for fid in version.file_ids if fid in files],
            links=access.links_for_pins(
                db,
                user,
                post,
                {pin["book_id"]: pin["version_id"] for pin in version.pins},
                include_permits=False,
            ),
        )
        for version in versions
    ]
