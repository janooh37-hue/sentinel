"""App feedback routes (``/api/v1/feedback``).

Submitter routes (``/feedback``, ``/feedback/mine*``) are self-service for every
signed-in user, both scoped roles included (``core/scoped_roles.py``): they load
only the caller's own submissions and answer 404 for any other id. Published
general advice (``/feedback/solutions``) is available to all signed-in users.
Feedback inbox routes (``/feedback/inbox*``) each require ``feedback.manage``.
"""

from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, BackgroundTasks, Depends, Query, Request, Response, status
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.deps import get_current_user, require_capability
from app.api.errors import NotFoundError
from app.core.feedback import (
    FEEDBACK_MANAGE_CAP,
    FeedbackCategory,
    FeedbackKind,
    FeedbackPriority,
    FeedbackQueue,
    FeedbackStatus,
)
from app.db.models import FeedbackSavedReply, User
from app.db.session import get_db
from app.schemas.feedback import (
    FeedbackBriefCreate,
    FeedbackCreate,
    FeedbackInboxDetail,
    FeedbackInboxPage,
    FeedbackMessageCreate,
    FeedbackMineDetail,
    FeedbackMineItem,
    FeedbackOwnerMessageCreate,
    FeedbackRelatedCreate,
    FeedbackSavedReplyCreate,
    FeedbackSavedReplyRead,
    FeedbackSolutionPublish,
    FeedbackSolutionRead,
    FeedbackStatusChange,
    FeedbackTriage,
    FeedbackVersion,
)
from app.services import feedback_service

router = APIRouter(prefix="/feedback", tags=["feedback"])

Db = Annotated[Session, Depends(get_db)]


# ─── Submitter ─────────────────────────────────────────────────────────────────


@router.post("", response_model=FeedbackMineDetail, status_code=status.HTTP_201_CREATED)
def create_feedback(
    body: FeedbackCreate,
    request: Request,
    db: Db,
    user: Annotated[User, Depends(get_current_user)],
    tasks: BackgroundTasks,
) -> FeedbackMineDetail:
    row = feedback_service.create(
        db, user, body, user_agent=request.headers.get("user-agent"), tasks=tasks
    )
    return feedback_service.mine_detail(db, row)


@router.get("/mine", response_model=list[FeedbackMineItem])
def list_my_feedback(
    db: Db, user: Annotated[User, Depends(get_current_user)]
) -> list[FeedbackMineItem]:
    return feedback_service.list_mine(db, user)


@router.get("/mine/{submission_id}", response_model=FeedbackMineDetail)
def get_my_feedback(
    submission_id: int, db: Db, user: Annotated[User, Depends(get_current_user)]
) -> FeedbackMineDetail:
    return feedback_service.get_mine(db, user, submission_id)


@router.post("/mine/{submission_id}/messages", response_model=FeedbackMineDetail)
def reply_to_my_feedback(
    submission_id: int,
    body: FeedbackMessageCreate,
    db: Db,
    user: Annotated[User, Depends(get_current_user)],
    tasks: BackgroundTasks,
) -> FeedbackMineDetail:
    return feedback_service.reply_mine(db, user, submission_id, body, tasks=tasks)


@router.post("/mine/{submission_id}/withdraw", response_model=FeedbackMineDetail)
def withdraw_my_feedback(
    submission_id: int,
    db: Db,
    user: Annotated[User, Depends(get_current_user)],
    tasks: BackgroundTasks,
    body: FeedbackVersion,
) -> FeedbackMineDetail:
    return feedback_service.withdraw_mine(db, user, submission_id, body.version, tasks=tasks)


@router.post("/mine/{submission_id}/reopen", response_model=FeedbackMineDetail)
def reopen_my_feedback(
    submission_id: int,
    body: FeedbackMessageCreate,
    db: Db,
    user: Annotated[User, Depends(get_current_user)],
    tasks: BackgroundTasks,
) -> FeedbackMineDetail:
    return feedback_service.reopen_mine(db, user, submission_id, body, tasks=tasks)


@router.post("/mine/{submission_id}/confirm", response_model=FeedbackMineDetail)
def confirm_feedback_resolution(
    submission_id: int,
    body: FeedbackVersion,
    db: Db,
    user: Annotated[User, Depends(get_current_user)],
    tasks: BackgroundTasks,
) -> FeedbackMineDetail:
    return feedback_service.confirm_mine(db, user, submission_id, body.version, tasks=tasks)


@router.post("/mine/{submission_id}/seen", status_code=status.HTTP_204_NO_CONTENT)
def mark_my_feedback_seen(
    submission_id: int,
    body: FeedbackVersion,
    db: Db,
    user: Annotated[User, Depends(get_current_user)],
) -> Response:
    feedback_service.mark_seen(db, user, submission_id, body.version, owner=False)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get("/solutions", response_model=list[FeedbackSolutionRead])
def list_feedback_solutions(
    db: Db, response: Response, _user: Annotated[User, Depends(get_current_user)]
) -> list[FeedbackSolutionRead]:
    response.headers["Cache-Control"] = "private, no-store"
    return feedback_service.list_solutions(db)


# ─── Feedback inbox (feedback.manage) ──────────────────────────────────────────


@router.get("/inbox", response_model=FeedbackInboxPage)
def list_feedback_inbox(
    db: Db,
    _owner: Annotated[User, Depends(require_capability(FEEDBACK_MANAGE_CAP))],
    status_filter: Annotated[FeedbackStatus | None, Query(alias="status")] = None,
    kind: FeedbackKind | None = None,
    category: FeedbackCategory | None = None,
    priority: FeedbackPriority | None = None,
    queue: FeedbackQueue | None = None,
    unread: bool | None = None,
    q: Annotated[str | None, Query(max_length=200)] = None,
    route_pattern: Annotated[str | None, Query(max_length=300)] = None,
    limit: Annotated[int, Query(ge=1, le=500)] = 200,
    offset: Annotated[int, Query(ge=0)] = 0,
) -> FeedbackInboxPage:
    return feedback_service.list_inbox(
        db,
        status=status_filter,
        kind=kind,
        category=category,
        priority=priority,
        queue=queue,
        unread=unread,
        q=q,
        route=route_pattern,
        limit=limit,
        offset=offset,
    )


@router.get("/saved-replies", response_model=list[FeedbackSavedReplyRead])
def saved_replies(
    db: Db, _owner: Annotated[User, Depends(require_capability(FEEDBACK_MANAGE_CAP))]
) -> list[FeedbackSavedReply]:
    return list(
        db.scalars(
            select(FeedbackSavedReply).order_by(FeedbackSavedReply.title, FeedbackSavedReply.id)
        )
    )


@router.post(
    "/saved-replies", status_code=status.HTTP_201_CREATED, response_model=FeedbackSavedReplyRead
)
def save_reply(
    body: FeedbackSavedReplyCreate,
    db: Db,
    _owner: Annotated[User, Depends(require_capability(FEEDBACK_MANAGE_CAP))],
) -> FeedbackSavedReply:
    reply = FeedbackSavedReply(**body.model_dump())
    db.add(reply)
    db.commit()
    return reply


@router.delete("/saved-replies/{reply_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_reply(
    reply_id: int, db: Db, _owner: Annotated[User, Depends(require_capability(FEEDBACK_MANAGE_CAP))]
) -> Response:
    reply = db.get(FeedbackSavedReply, reply_id)
    if reply is None:
        raise NotFoundError("FEEDBACK_SAVED_REPLY_NOT_FOUND", "Saved reply not found.")
    db.delete(reply)
    db.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/inbox/{submission_id}/seen", status_code=status.HTTP_204_NO_CONTENT)
def mark_inbox_feedback_seen(
    submission_id: int,
    body: FeedbackVersion,
    db: Db,
    owner: Annotated[User, Depends(require_capability(FEEDBACK_MANAGE_CAP))],
) -> Response:
    feedback_service.mark_seen(db, owner, submission_id, body.version, owner=True)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/inbox/{submission_id}/triage", response_model=FeedbackInboxDetail)
def triage_feedback(
    submission_id: int,
    body: FeedbackTriage,
    db: Db,
    _owner: Annotated[User, Depends(require_capability(FEEDBACK_MANAGE_CAP))],
) -> FeedbackInboxDetail:
    return feedback_service.triage(db, submission_id, body)


@router.get("/inbox/{submission_id}", response_model=FeedbackInboxDetail)
def get_feedback_inbox_item(
    submission_id: int,
    db: Db,
    _owner: Annotated[User, Depends(require_capability(FEEDBACK_MANAGE_CAP))],
) -> FeedbackInboxDetail:
    return feedback_service.get_inbox(db, submission_id)


@router.post("/inbox/{submission_id}/solution", response_model=FeedbackInboxDetail)
def publish_feedback_solution(
    submission_id: int,
    body: FeedbackSolutionPublish,
    db: Db,
    _owner: Annotated[User, Depends(require_capability(FEEDBACK_MANAGE_CAP))],
) -> FeedbackInboxDetail:
    return feedback_service.publish_solution(db, submission_id, body)


@router.post("/inbox/{submission_id}/solution/unpublish", response_model=FeedbackInboxDetail)
def unpublish_feedback_solution(
    submission_id: int,
    body: FeedbackVersion,
    db: Db,
    _owner: Annotated[User, Depends(require_capability(FEEDBACK_MANAGE_CAP))],
) -> FeedbackInboxDetail:
    return feedback_service.unpublish_solution(db, submission_id, body.version)


@router.post("/inbox/{submission_id}/messages", response_model=FeedbackInboxDetail)
def post_feedback_owner_message(
    submission_id: int,
    body: FeedbackOwnerMessageCreate,
    tasks: BackgroundTasks,
    db: Db,
    owner: Annotated[User, Depends(require_capability(FEEDBACK_MANAGE_CAP))],
) -> FeedbackInboxDetail:
    return feedback_service.owner_message(db, owner, submission_id, body, tasks=tasks)


@router.post("/inbox/{submission_id}/status", response_model=FeedbackInboxDetail)
def set_feedback_status(
    submission_id: int,
    body: FeedbackStatusChange,
    tasks: BackgroundTasks,
    db: Db,
    owner: Annotated[User, Depends(require_capability(FEEDBACK_MANAGE_CAP))],
) -> FeedbackInboxDetail:
    return feedback_service.owner_status(db, owner, submission_id, body, tasks=tasks)


@router.post("/inbox/{submission_id}/related", response_model=FeedbackInboxDetail)
def link_related_feedback(
    submission_id: int,
    body: FeedbackRelatedCreate,
    db: Db,
    owner: Annotated[User, Depends(require_capability(FEEDBACK_MANAGE_CAP))],
) -> FeedbackInboxDetail:
    return feedback_service.link_related(db, owner, submission_id, body.other_id)


@router.delete("/inbox/{submission_id}/related/{other_id}", response_model=FeedbackInboxDetail)
def unlink_related_feedback(
    submission_id: int,
    other_id: int,
    db: Db,
    _owner: Annotated[User, Depends(require_capability(FEEDBACK_MANAGE_CAP))],
) -> FeedbackInboxDetail:
    return feedback_service.unlink_related(db, submission_id, other_id)


@router.post("/inbox/{submission_id}/briefs", response_model=FeedbackInboxDetail)
def add_feedback_brief(
    submission_id: int,
    body: FeedbackBriefCreate,
    db: Db,
    owner: Annotated[User, Depends(require_capability(FEEDBACK_MANAGE_CAP))],
) -> FeedbackInboxDetail:
    return feedback_service.add_brief(db, owner, submission_id, body)


@router.delete("/inbox/{submission_id}/briefs/{brief_id}", response_model=FeedbackInboxDetail)
def remove_feedback_brief(
    submission_id: int,
    brief_id: int,
    db: Db,
    _owner: Annotated[User, Depends(require_capability(FEEDBACK_MANAGE_CAP))],
) -> FeedbackInboxDetail:
    return feedback_service.remove_brief(db, submission_id, brief_id)
