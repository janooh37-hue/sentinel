"""Manage the two office duty lists and issue weekly papers without a Book."""

from datetime import date
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Response
from sqlalchemy.orm import Session

from app.api.deps import get_current_user, require_capability
from app.api.errors import AppError
from app.db.models import User
from app.db.session import get_db
from app.schemas.friday_duty import (
    FridayGroupsWrite,
    FridayOverview,
    FridaySummary,
    FridayWeek,
    FridayWrite,
)
from app.services import friday_duty_service as service
from app.services import perm_service

router = APIRouter(prefix="/friday-duty", tags=["friday-duty"])
Db = Annotated[Session, Depends(get_db)]
Actor = Annotated[User, Depends(get_current_user)]


def _forbidden(capability: str) -> AppError:
    return AppError(
        "FORBIDDEN",
        f"Missing capability: {capability}",
        http_status=403,
        details={"capability": capability},
    )


@router.get("/week")
def week(
    db: Db,
    user: Actor,
    day: date | None = None,
    revision: int | None = None,
    revise: bool = False,
) -> FridayWeek:
    can_manage = perm_service.has_capability(db, user, "friday_duty.manage")
    if not can_manage and not perm_service.has_capability(db, user, "friday_duty.view"):
        raise _forbidden("friday_duty.view")
    if can_manage:
        return service.week(db, day or service.upcoming(), revision=revision, revise=revise)
    if revise:
        raise _forbidden("friday_duty.manage")
    return service.issued(db, day or service.upcoming(), revision)


@router.put("/groups", dependencies=[Depends(require_capability("friday_duty.manage"))])
def set_groups(db: Db, actor: Actor, day: date, body: FridayGroupsWrite) -> FridayWeek:
    return service.set_groups(db, actor, day, body)


@router.put("/week", dependencies=[Depends(require_capability("friday_duty.manage"))])
def save_week(db: Db, actor: Actor, day: date, body: FridayWrite) -> FridayWeek:
    return service.save_week(db, actor, day, body)


@router.get("/history")
def history(db: Db, user: Actor) -> list[FridaySummary]:
    can_manage = perm_service.has_capability(db, user, "friday_duty.manage")
    if not can_manage and not perm_service.has_capability(db, user, "friday_duty.view"):
        raise _forbidden("friday_duty.view")
    return service.history(db, issued_only=not can_manage)


@router.get("/overview")
def overview(
    db: Db, user: Actor, start: date | None = None, end: date | None = None
) -> FridayOverview:
    can_manage = perm_service.has_capability(db, user, "friday_duty.manage")
    if not can_manage and not perm_service.has_capability(db, user, "friday_duty.view"):
        raise _forbidden("friday_duty.view")
    return service.overview(db, start, end, issued_only=not can_manage)


def _paper(roster: FridayWeek, kind: Literal["xlsx", "pdf"], *, preview: bool = False) -> Response:
    from app.core.friday_paper import render_pdf, render_xlsx

    if kind == "xlsx":
        media = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        content = render_xlsx(roster.day, roster.rows)
    else:
        media = "application/pdf"
        content = render_pdf(roster.day, roster.rows)
    version = "draft" if preview else f"v{roster.revision}"
    filename = f"Friday-{roster.day}-{version}.{kind}"
    disposition = "inline" if preview else "attachment"
    return Response(
        content,
        media_type=media,
        headers={
            "Content-Disposition": f'{disposition}; filename="{filename}"',
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
        },
    )


@router.get("/export/{kind}")
def export(
    db: Db,
    user: Actor,
    day: date,
    kind: Literal["xlsx", "pdf"],
    revision: int | None = None,
) -> Response:
    can_manage = perm_service.has_capability(db, user, "friday_duty.manage")
    if not can_manage and not perm_service.has_capability(db, user, "friday_duty.view"):
        raise _forbidden("friday_duty.view")
    return _paper(service.issued(db, day, revision), kind)


@router.post("/preview", dependencies=[Depends(require_capability("friday_duty.manage"))])
def preview(db: Db, day: date, body: FridayWrite) -> Response:
    return _paper(service.preview(db, day, body), "pdf", preview=True)
