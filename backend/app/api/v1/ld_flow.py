"""Route preview, serialized review decisions, and isolated oversight."""

from typing import Annotated

from fastapi import APIRouter, Depends, Query, Response, UploadFile
from sqlalchemy import and_, or_, select

from app.api.deps import require_capability
from app.api.v1.book_post import DB, Actor, WriteDB
from app.db.ld_flow import LedgerFlow, LedgerRestrictedAttempt
from app.db.models import BookPost
from app.schemas.book_post import PostDetail, PostDraft, PostFile, PostWarning
from app.schemas.ld_flow import (
    PostFlowAction,
    PostFlowAudit,
    PostFlowException,
    PostReshare,
    PostRoutePreview,
    PostRouteRequest,
)
from app.services import book_post_read as read
from app.services import book_post_service as service
from app.services import ld_flow
from app.services import ld_flow_policy as policy
from app.services.book_post_common import people

router = APIRouter(
    prefix="/book-post/flow",
    tags=["Books Ledger"],
    dependencies=[Depends(require_capability("books.ledger"))],
)


@router.post("/route")
def route(data: PostRouteRequest, db: DB, user: Actor) -> PostRoutePreview:
    return ld_flow.preview(db, user, data)


@router.get("/exceptions", dependencies=[Depends(require_capability("books.routing_admin"))])
def exceptions(db: DB, user: Actor) -> list[PostFlowException]:
    rows = db.execute(
        select(BookPost, LedgerFlow)
        .join(LedgerFlow, LedgerFlow.post_id == BookPost.id)
        .where(
            or_(
                LedgerFlow.state == "review",
                and_(LedgerFlow.state == "released", LedgerFlow.recall_suspended.is_(True)),
            )
        )
        .order_by(BookPost.updated_at, BookPost.id)
    ).all()
    ids = {flow.reviewer_id for _, flow in rows if flow.reviewer_id is not None}
    ordinary = policy.eligible_reviewers(db, ids, "general")
    secret = policy.eligible_reviewers(db, ordinary, "secret")
    unavailable = policy.invalid_origin_ids(db)
    return [
        PostFlowException(
            id=post.id,
            ref=flow.ref,
            department=flow.department,
            revision=post.revision,
            updated_at=post.updated_at,
            can_review=ld_flow.can_view(db, user, post) and ld_flow.can_review(db, user, post),
            can_reassign=flow.state == "review",
            can_emergency_recall=True,
        )
        for post, flow in rows
        if flow.ref is not None
        and (
            flow.state == "released"
            or post.id in unavailable
            or flow.reviewer_id not in (secret if flow.level == "secret" else ordinary)
        )
    ]


@router.get("/audit", dependencies=[Depends(require_capability("books.routing_admin"))])
def audit(
    db: DB,
    user: Actor,
    offset: Annotated[int, Query(ge=0)] = 0,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
) -> list[PostFlowAudit]:
    rows = list(
        db.scalars(
            select(LedgerRestrictedAttempt)
            .order_by(LedgerRestrictedAttempt.id.desc())
            .offset(offset)
            .limit(limit)
        )
    )
    names = people(db, {uid for row in rows for uid in (row.actor_id, row.recipient_id)})
    return [
        PostFlowAudit(
            post_id=row.post_id,
            actor=names[row.actor_id],
            recipient=names[row.recipient_id],
            record_ref=row.record_ref,
            at=row.at,
            outcome=row.outcome,
        )
        for row in rows
    ]


@router.get("/{post_id}/check")
def check(post_id: int, db: DB, user: Actor) -> list[PostWarning]:
    return ld_flow.check(db, user, ld_flow.review_target(db, user, post_id), reviewer=True)


@router.put("/{post_id}/edit")
def edit(post_id: int, data: PostDraft, db: WriteDB, user: Actor) -> PostDetail:
    return read.detail(db, user, ld_flow.edit(db, user, post_id, data))


@router.post("/{post_id}/files", status_code=201)
def upload(post_id: int, revision: int, db: WriteDB, user: Actor, file: UploadFile) -> PostFile:
    post = ld_flow.review_target(db, user, post_id, revision)
    return PostFile.model_validate(
        service.upload(db, post, file.filename or "", file.file, actor=user)
    )


@router.delete("/{post_id}/files/{file_id}", status_code=204)
def remove(post_id: int, file_id: int, revision: int, db: WriteDB, user: Actor) -> None:
    post = ld_flow.review_target(db, user, post_id, revision)
    service.remove_file(db, post, file_id, actor=user)


@router.post("/{post_id}/reshare", status_code=201)
def reshare(post_id: int, revision: int, data: PostReshare, db: WriteDB, user: Actor) -> PostFile:
    flow = ld_flow.get_flow(db, post_id)
    post = (
        ld_flow.review_target(db, user, post_id, revision)
        if flow is not None and flow.state == "review"
        else service.draft(db, user, post_id, revision)
    )
    return PostFile.model_validate(service.reshare(db, user, post, data))


@router.post(
    "/{post_id}/actions",
    response_model=PostDetail,
    responses={204: {"description": "Updated; no current detail access"}},
)
def actions(post_id: int, data: PostFlowAction, db: WriteDB, user: Actor) -> PostDetail | Response:
    post = ld_flow.perform(db, user, post_id, data)
    return Response(status_code=204) if post is None else read.detail(db, user, post)
