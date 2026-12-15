"""Manage the two office duty lists and issue weekly papers without a Book."""

from datetime import date
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Response
from sqlalchemy.orm import Session

from app.api.deps import get_current_user, require_capability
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

router = APIRouter(
    prefix="/friday-duty",
    tags=["friday-duty"],
    dependencies=[Depends(require_capability("friday_duty.manage"))],
)
Db = Annotated[Session, Depends(get_db)]
Actor = Annotated[User, Depends(get_current_user)]


@router.get("/week")
def week(
    db: Db, day: date | None = None, revision: int | None = None, revise: bool = False
) -> FridayWeek:
    return service.week(db, day or service.upcoming(), revision=revision, revise=revise)


@router.put("/groups")
def set_groups(db: Db, actor: Actor, day: date, body: FridayGroupsWrite) -> FridayWeek:
    return service.set_groups(db, actor, day, body)


@router.put("/week")
def save_week(db: Db, actor: Actor, day: date, body: FridayWrite) -> FridayWeek:
    return service.save_week(db, actor, day, body)


@router.get("/history")
def history(db: Db) -> list[FridaySummary]:
    return service.history(db)


@router.get("/overview")
def overview(db: Db, start: date | None = None, end: date | None = None) -> FridayOverview:
    return service.overview(db, start, end)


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
    db: Db, day: date, kind: Literal["xlsx", "pdf"], revision: int | None = None
) -> Response:
    return _paper(service.issued(db, day, revision), kind)


@router.post("/preview")
def preview(db: Db, day: date, body: FridayWrite) -> Response:
    return _paper(service.preview(db, day, body), "pdf", preview=True)
