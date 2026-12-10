"""App feedback routes (``/api/v1/feedback``).

Submitter routes (``/feedback``, ``/feedback/mine*``) are self-service for every
signed-in user, both scoped roles included (``core/scoped_roles.py``): they load
only the caller's own submissions and answer 404 for any other id. Feedback
inbox routes (``/feedback/inbox*``) each require ``feedback.manage``.
"""

from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends, Query, Request, status
from sqlalchemy.orm import Session

from app.api.deps import get_current_user, require_capability
from app.core.feedback import FEEDBACK_MANAGE_CAP, FeedbackKind, FeedbackStatus
from app.db.models import User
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
    FeedbackStatusChange,
)
from app.services import feedback_service

router = APIRouter(prefix="/feedback", tags=["feedback"])

Db = Annotated[Session, Depends(get_db)]


# ─── Submitter ─────────────────────────────────────────────────────────────────


@router.post("", response_model=FeedbackMineDetail, status_code=status.HTTP_201_CREATED)
def create_feedback(
    body: FeedbackCreate, request: Request, db: Db, user: Annotated[User, Depends(get_current_user)]
) -> FeedbackMineDetail:
    row = feedback_service.create(db, user, body, user_agent=request.headers.get("user-agent"))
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
) -> FeedbackMineDetail:
    return feedback_service.reply_mine(db, user, submission_id, body.body)


@router.post("/mine/{submission_id}/withdraw", response_model=FeedbackMineDetail)
def withdraw_my_feedback(
    submission_id: int, db: Db, user: Annotated[User, Depends(get_current_user)]
) -> FeedbackMineDetail:
    return feedback_service.withdraw_mine(db, user, submission_id)


@router.post("/mine/{submission_id}/reopen", response_model=FeedbackMineDetail)
def reopen_my_feedback(
    submission_id: int,
    body: FeedbackMessageCreate,
    db: Db,
    user: Annotated[User, Depends(get_current_user)],
) -> FeedbackMineDetail:
    return feedback_service.reopen_mine(db, user, submission_id, body.body)


# ─── Feedback inbox (feedback.manage) ──────────────────────────────────────────


@router.get("/inbox", response_model=FeedbackInboxPage)
def list_feedback_inbox(
    db: Db,
    _owner: Annotated[User, Depends(require_capability(FEEDBACK_MANAGE_CAP))],
    status_filter: Annotated[FeedbackStatus | None, Query(alias="status")] = None,
    kind: FeedbackKind | None = None,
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
        unread=unread,
        q=q,
        route=route_pattern,
        limit=limit,
        offset=offset,
    )


@router.get("/inbox/{submission_id}", response_model=FeedbackInboxDetail)
def get_feedback_inbox_item(
    submission_id: int,
    db: Db,
    _owner: Annotated[User, Depends(require_capability(FEEDBACK_MANAGE_CAP))],
) -> FeedbackInboxDetail:
    return feedback_service.get_inbox(db, submission_id)


@router.post("/inbox/{submission_id}/messages", response_model=FeedbackInboxDetail)
def post_feedback_owner_message(
    submission_id: int,
    body: FeedbackOwnerMessageCreate,
    db: Db,
    owner: Annotated[User, Depends(require_capability(FEEDBACK_MANAGE_CAP))],
) -> FeedbackInboxDetail:
    return feedback_service.owner_message(db, owner, submission_id, body)


@router.post("/inbox/{submission_id}/status", response_model=FeedbackInboxDetail)
def set_feedback_status(
    submission_id: int,
    body: FeedbackStatusChange,
    db: Db,
    owner: Annotated[User, Depends(require_capability(FEEDBACK_MANAGE_CAP))],
) -> FeedbackInboxDetail:
    return feedback_service.owner_status(db, owner, submission_id, body)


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
