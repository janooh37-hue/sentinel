"""Transactional Books mail drafts and attachments; routing owns submission."""

import re
from html import unescape
from pathlib import Path
from typing import BinaryIO

import nh3
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.api.errors import ConflictError, NotFoundError, ValidationFailedError
from app.db.ld_flow import LedgerFlow, LedgerFlowSharedFile, PostLevel
from app.db.models import BookPost, PostAttachment, User
from app.schemas.book_post import PostDraft, PostSend
from app.schemas.ld_flow import PostReshare
from app.services import book_post_access as access
from app.services import ld_flow
from app.services import ld_flow_audience as audience
from app.services import ld_flow_history as history
from app.services import ld_flow_policy as policy
from app.services.book_post_common import now
from app.services.ld_flow_history import attachment as attachment

MAX_BYTES = 20 * 1024 * 1024
EXTENSIONS = {
    ".pdf",
    ".doc",
    ".docx",
    ".xls",
    ".xlsx",
    ".ppt",
    ".pptx",
    ".txt",
    ".csv",
    ".png",
    ".jpg",
    ".jpeg",
    ".webp",
}
TAGS = {"p", "br", "strong", "b", "i", "em", "u", "ul", "ol", "li", "div", "blockquote"}


def draft(db: Session, user: User, post_id: int, revision: int | None = None) -> BookPost:
    post = db.get(BookPost, post_id)
    flow = policy.get_flow(db, post_id)
    if (
        post is None
        or post.sender_id != user.id
        or not policy.can_use(db, user)
        or (flow is None and post.ref is not None)
        or (
            flow is not None
            and (
                flow.state not in ("draft", "returned") or not policy.cleared(db, user, flow.level)
            )
        )
    ):
        raise NotFoundError("DRAFT_NOT_FOUND", "Draft no longer available.")
    if revision is not None and post.revision != revision:
        raise ConflictError(
            "DRAFT_CHANGED", "Draft changed on another device. Reopen it before continuing."
        )
    return post


def require_level_change(db: Session, user: User, old: PostLevel, new: PostLevel) -> None:
    if not policy.cleared(db, user, new):
        raise ValidationFailedError("POST_CLEARANCE", "Secret clearance is required.")
    if ld_flow.LEVEL_RANK[new] < ld_flow.LEVEL_RANK[old] and not policy.routing_admin(db, user):
        raise ValidationFailedError(
            "POST_LEVEL", "Only an authorized reviewer can lower confidentiality."
        )


def apply_content(
    db: Session,
    user: User,
    post: BookPost,
    data: PostDraft,
    *,
    reviewer: bool = False,
    current_record_id: int | None = None,
) -> None:
    flow = policy.get_flow(db, post.id)
    assert flow is not None
    if post.parent_id != data.parent_id or post.kind != data.kind:
        raise ConflictError("POST_SOURCE", "Cannot change the original conversation.")
    if not policy.cleared(db, user, data.level):
        raise ValidationFailedError("POST_CLEARANCE", "Secret clearance is required.")
    access.bind(
        db,
        user,
        post,
        list(dict.fromkeys(data.book_ids)),
        reviewer=reviewer,
        current_record_id=current_record_id,
    )
    post.subject = data.subject.strip()
    post.body_html = nh3.clean(data.body_html, tags=TAGS, attributes={}, link_rel=None)
    post.body_text = unescape(
        re.sub(r"<[^>]*>", "", re.sub(r"<br>|</(?:p|div|li|blockquote)>", "\n", post.body_html))
    ).strip()
    flow.named_ids = list(dict.fromkeys(data.recipient_ids))
    flow.departments = list(dict.fromkeys(data.departments))
    flow.level, flow.priority = data.level, data.priority
    post.draft_ids = flow.named_ids


def save(
    db: Session,
    user: User,
    data: PostDraft,
    post_id: int | None = None,
    *,
    current_record_id: int | None = None,
) -> BookPost:
    flow: LedgerFlow | None
    if post_id is None:
        department = audience.origin(db, user, data.department)
        post = BookPost(
            sender_id=user.id,
            revision=1,
            kind=data.kind,
            parent_id=data.parent_id,
            subject="",
            body_html="",
            body_text="",
        )
        db.add(post)
        db.flush()
        flow = LedgerFlow(post_id=post.id, department=department)
        db.add(flow)
        db.flush()
    else:
        post = draft(db, user, post_id, data.revision)
        flow = policy.get_flow(db, post.id)
        department = audience.origin(
            db, user, data.department or (flow.department if flow else None)
        )
        if flow is None:
            flow = LedgerFlow(post_id=post.id, department=department)
            db.add(flow)
            db.flush()
        elif flow.state == "returned":
            require_level_change(db, user, flow.level, data.level)
        flow.department = department
    audience.targets(
        db,
        user,
        department,
        data.recipient_ids,
        data.departments,
        data.level,
        data.kind,
        data.parent_id,
        sending=False,
        resolve_route=False,
    )
    apply_content(db, user, post, data, current_record_id=current_record_id)
    if post_id is not None:
        history.record_edit(db, post, user, "correct")
    db.flush()
    return post


def send(db: Session, user: User, post: BookPost, data: PostSend) -> None:
    draft(db, user, post.id, data.revision)
    ld_flow.submit(db, user, post, data)


def require_message(db: Session, post: BookPost) -> None:
    if not post.subject.strip():
        raise ValidationFailedError("POST_SUBJECT", "Enter a subject before sending.")
    if (
        not post.body_text
        and not access._pins(db, post)
        and not db.scalar(
            select(PostAttachment.id)
            .where(PostAttachment.post_id == post.id, history.active_file_clause())
            .limit(1)
        )
    ):
        raise ValidationFailedError("POST_EMPTY", "Write a message or attach a file or book.")


def _file_budget(db: Session, post: BookPost) -> int:
    count, total = db.execute(
        select(func.count(), func.coalesce(func.sum(PostAttachment.size), 0)).where(
            PostAttachment.post_id == post.id, history.active_file_clause()
        )
    ).one()
    if count >= 20:
        raise ValidationFailedError("POST_FILE_LIMIT", "Attach up to 20 files per message.")
    return MAX_BYTES - int(total)


def upload(
    db: Session, post: BookPost, name: str, stream: BinaryIO, *, actor: User
) -> PostAttachment:
    if (
        not name
        or len(name) > 255
        or re.search(r"[\\/:\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]", name)
        or Path(name).suffix.lower() not in EXTENSIONS
    ):
        raise ValidationFailedError("POST_FILE_TYPE", "Choose a supported document or image.")
    remaining = _file_budget(db, post)
    data = stream.read(remaining + 1)
    if not data or len(data) > remaining:
        raise ValidationFailedError(
            "POST_FILE_SIZE", "Choose non-empty files up to 20 MB combined."
        )
    file = PostAttachment(post_id=post.id, name=name, size=len(data), data=data)
    db.add(file)
    db.flush()
    flow = policy.get_flow(db, post.id)
    if flow is not None:
        history.record_edit(db, post, actor, "attach_file")
    else:
        post.revision += 1
        post.updated_at = now()
    return file


def remove_file(db: Session, post: BookPost, file_id: int, *, actor: User) -> None:
    file = history._member_file(db, post, file_id, None)
    flow = policy.get_flow(db, post.id)
    if flow is not None:
        if flow.original_revision is not None:
            flow.removed_file_ids = [*flow.removed_file_ids, file.id]
        else:
            db.delete(file)
        history.record_edit(db, post, actor, "remove_file")
    else:
        db.delete(file)
        post.revision += 1
        post.updated_at = now()


def reshare(db: Session, user: User, post: BookPost, data: PostReshare) -> PostAttachment:
    from app.services import book_post_read as read

    source_post = read.context(db, user, data.post_id, data.via)
    if source_post.id == post.id or not policy.released(db, source_post):
        raise history.file_not_found()
    source = attachment(db, source_post, data.file_id, user=user)
    if source.size > _file_budget(db, post):
        raise ValidationFailedError(
            "POST_FILE_SIZE", "Choose non-empty files up to 20 MB combined."
        )
    source_flow = policy.get_flow(db, source_post.id)
    dest_flow = policy.get_flow(db, post.id)
    if (
        source_flow is not None
        and source_flow.level != "general"
        and (dest_flow is None or dest_flow.level != source_flow.level)
    ):
        raise ValidationFailedError("POST_LEVEL", "Keep the attachment's original confidentiality.")
    file = PostAttachment(post_id=post.id, name=source.name, size=source.size, data=b"")
    db.add(file)
    db.flush()
    db.add(
        LedgerFlowSharedFile(
            file_id=file.id,
            source_id=source.id,
            source_post_id=source_post.id,
            via_id=data.via,
            actor_id=user.id,
        )
    )
    if dest_flow is not None:
        history.record_edit(db, post, user, "reshare_file")
    else:
        post.revision += 1
        post.updated_at = now()
    return file


def validate_reshares(
    db: Session, post: BookPost, flow: LedgerFlow, targets: audience.Targets
) -> None:
    shares = db.execute(
        select(PostAttachment.id, LedgerFlowSharedFile.source_post_id)
        .join(LedgerFlowSharedFile, LedgerFlowSharedFile.file_id == PostAttachment.id)
        .where(PostAttachment.post_id == post.id, history.active_file_clause())
    )
    for file_id, source_post_id in shares:
        attachment(db, post, file_id)  # Recheck source and every dependent ancestor.
        source_flow = policy.get_flow(db, source_post_id)
        if not source_flow or source_flow.level == "general":
            continue
        if source_flow.level != flow.level:
            raise ValidationFailedError(
                "POST_LEVEL", "Keep the attachment's original confidentiality."
            )
        if flow.level not in ("personal", "directed"):
            continue
        source = db.get(BookPost, source_post_id)
        if source is None:
            raise history.file_not_found()
        eligible = {source.sender_id} | audience._participants(db, source)
        if targets.departments or not set(targets.recipients).issubset(eligible):
            raise ValidationFailedError(
                "POST_LEVEL", "Choose only people already authorized for this attachment."
            )
