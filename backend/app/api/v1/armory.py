"""Capability-gated Armory store: safes, stock, signed papers and licences."""

from datetime import datetime
from typing import Annotated

from fastapi import (
    APIRouter,
    Depends,
    File,
    Header,
    Path,
    Query,
    Response,
    UploadFile,
)
from pydantic import StringConstraints
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from app.api._responses import content_disposition, maybe_base64
from app.api.deps import get_current_user, require_capability
from app.api.openapi import sends_etag
from app.db.models import User
from app.db.session import get_db
from app.schemas import armory as s
from app.services import armory_catalog_service as catalog
from app.services import armory_guard_service as guards
from app.services import armory_paper_service as papers
from app.services import armory_service as core

router = APIRouter(
    prefix="/armory", tags=["armory"], dependencies=[Depends(require_capability("armory.view"))]
)
_EDIT = [Depends(require_capability("armory.edit"))]
_Db = Annotated[Session, Depends(get_db)]
_User = Annotated[User, Depends(get_current_user)]
_PathId = Annotated[int, Path(ge=1)]
_QueryId = Annotated[int | None, Query(ge=1)]
_QueryText = Annotated[
    Annotated[str, StringConstraints(strip_whitespace=True, max_length=120)] | None, Query()
]
_Page = Annotated[int, Query(ge=1)]
_PageSize = Annotated[int, Query(ge=1, le=core.PAGE_SIZE_MAX)]
_IfMatch = Annotated[str | None, Header(alias="If-Match")]


# ── Safes ────────────────────────────────────────────────────────────────────


@router.get("/safes", response_model=list[s.ArmorySafeRead])
def list_armory_safes(db: _Db) -> list[s.ArmorySafeRead]:
    return catalog.list_safes(db)


@router.post("/safes", response_model=s.ArmorySafeRead, status_code=201, dependencies=_EDIT)
def create_armory_safe(payload: s.ArmorySafeWrite, db: _Db, user: _User) -> s.ArmorySafeRead:
    return catalog.save_safe(db, user, payload)


@router.put("/safes/{safe_id}", response_model=s.ArmorySafeRead, dependencies=_EDIT)
def update_armory_safe(
    safe_id: _PathId, payload: s.ArmorySafeUpdate, db: _Db, user: _User
) -> s.ArmorySafeRead:
    return catalog.save_safe(db, user, payload, safe_id=safe_id)


# ── Items and stock ──────────────────────────────────────────────────────────


@router.get("/items", response_model=list[s.ArmoryItemRead])
def list_armory_items(
    db: _Db, safe_id: _QueryId = None, q: _QueryText = None
) -> list[s.ArmoryItemRead]:
    return catalog.list_items(db, safe_id=safe_id, q=q)


@router.post("/items", response_model=s.ArmoryItemDetailRead, status_code=201, dependencies=_EDIT)
def create_armory_item(payload: s.ArmoryItemCreate, db: _Db, user: _User) -> s.ArmoryItemDetailRead:
    return catalog.create_item(db, user, payload)


@router.get("/items/{item_id}", response_model=s.ArmoryItemDetailRead)
def get_armory_item(item_id: _PathId, db: _Db, safe_id: _QueryId = None) -> s.ArmoryItemDetailRead:
    return catalog.item_detail(db, item_id, safe_id=safe_id)


@router.put("/items/{item_id}", response_model=s.ArmoryItemDetailRead, dependencies=_EDIT)
def update_armory_item(
    item_id: _PathId, payload: s.ArmoryItemUpdate, db: _Db, user: _User
) -> s.ArmoryItemDetailRead:
    return catalog.update_item(db, user, item_id, payload)


@router.post(
    "/items/{item_id}/serials",
    response_model=s.ArmoryItemDetailRead,
    status_code=201,
    dependencies=_EDIT,
)
def register_armory_serials(
    item_id: _PathId, payload: s.ArmorySerialRegistrationCreate, db: _Db, user: _User
) -> s.ArmoryItemDetailRead:
    return catalog.register_serials(db, user, item_id, payload)


@router.post(
    "/serials/{serial_id}/movements", response_model=s.ArmorySerialRead, dependencies=_EDIT
)
def move_armory_serial(
    serial_id: _PathId, payload: s.ArmorySerialMovementCreate, db: _Db, user: _User
) -> s.ArmorySerialRead:
    return catalog.move_serial(db, user, serial_id, payload)


# ── Papers ───────────────────────────────────────────────────────────────────


@router.get("/papers", response_model=s.ArmoryPaperPage)
def list_armory_papers(
    db: _Db,
    kind: s.ArmoryPaperKind | None = None,
    state: s.ArmoryPaperFilter = "all",
    safe_id: _QueryId = None,
    q: _QueryText = None,
    page: _Page = 1,
    page_size: _PageSize = core.PAGE_SIZE_DEFAULT,
) -> s.ArmoryPaperPage:
    return papers.list_papers(
        db, kind=kind, state=state, safe_id=safe_id, q=q, page=page, page_size=page_size
    )


@router.get("/papers/{paper_id}", response_model=s.ArmoryPaperRead)
def get_armory_paper(paper_id: _PathId, db: _Db) -> s.ArmoryPaperRead:
    return papers.get_paper(db, paper_id)


@router.post("/papers/{paper_id}/cancel", response_model=s.ArmoryPaperRead, dependencies=_EDIT)
def cancel_armory_paper(
    paper_id: _PathId, payload: s.ArmoryCancel, db: _Db, user: _User
) -> s.ArmoryPaperRead:
    return papers.cancel(db, user, paper_id, payload)


@router.post("/receipts", response_model=s.ArmoryPaperRead, status_code=201, dependencies=_EDIT)
def create_armory_receipt(
    payload: s.ArmoryReceiptCreate, db: _Db, user: _User
) -> s.ArmoryPaperRead:
    return papers.get_paper(db, catalog.create_receipt(db, user, payload))


@router.post("/handings", response_model=s.ArmoryPaperRead, status_code=201, dependencies=_EDIT)
def create_armory_handing(
    payload: s.ArmoryHandingCreate, db: _Db, user: _User
) -> s.ArmoryPaperRead:
    return papers.create_handing(db, user, payload)


@router.post(
    "/handings/{handing_id}/returns",
    response_model=s.ArmoryPaperRead,
    status_code=201,
    dependencies=_EDIT,
)
def create_armory_return(
    handing_id: _PathId, payload: s.ArmoryReturnCreate, db: _Db, user: _User
) -> s.ArmoryPaperRead:
    return papers.create_return(db, user, handing_id, payload)


@router.put("/papers/{paper_id}/file", response_model=s.ArmoryPaperRead, dependencies=_EDIT)
async def upload_armory_paper_file(
    paper_id: _PathId,
    db: _Db,
    user: _User,
    file: Annotated[UploadFile, File()],
    seen: Annotated[datetime | None, Query()] = None,
) -> s.ArmoryPaperRead:
    data = await file.read(papers.FILE_MAX_BYTES + 1)
    return await run_in_threadpool(
        papers.attach_file,
        db,
        user,
        paper_id,
        filename=file.filename or "signed-paper",
        data=data,
        media_type=file.content_type or "",
        seen=seen,
    )


@router.get("/papers/{paper_id}/file")
def download_armory_paper_file(
    paper_id: _PathId, db: _Db, encoding: Annotated[str | None, Query()] = None
) -> Response:
    row, path = papers.resolve_file(db, paper_id)
    raw = path.read_bytes()
    if (encoded := maybe_base64(raw, encoding)) is not None:
        return encoded
    return Response(
        content=raw,
        media_type=row.media_type,
        headers={
            "Content-Disposition": content_disposition("inline", row.name, fallback="signed-paper"),
            "X-Content-Type-Options": "nosniff",
        },
    )


# ── People and licences ──────────────────────────────────────────────────────


@router.get("/people", response_model=list[s.ArmoryPersonCandidateRead], dependencies=_EDIT)
def list_armory_people(
    db: _Db,
    user: _User,
    purpose: s.ArmoryPeoplePurpose,
    q: _QueryText = None,
    limit: Annotated[int, Query(ge=1, le=50)] = 20,
) -> list[s.ArmoryPersonCandidateRead]:
    return guards.list_people(db, user, purpose=purpose, q=q, limit=limit)


@router.get("/guards", response_model=s.ArmoryGuardPage)
def list_armory_guards(
    db: _Db,
    q: _QueryText = None,
    licence_status: s.ArmoryLicenceStatus | None = None,
    include_former: bool = False,
    page: _Page = 1,
    page_size: _PageSize = core.PAGE_SIZE_DEFAULT,
) -> s.ArmoryGuardPage:
    return guards.list_guards(
        db,
        q=q,
        licence_status=licence_status,
        include_former=include_former,
        page=page,
        page_size=page_size,
    )


@router.get("/guards/{employee_id}", response_model=s.ArmoryGuardRead)
@sends_etag
def get_armory_guard(employee_id: str, db: _Db, response: Response) -> s.ArmoryGuardRead:
    guard = guards.get_guard(db, employee_id)
    response.headers["ETag"] = core.etag(guard.qualification.version)
    return guard


@router.put("/guards/{employee_id}", response_model=s.ArmoryGuardRead, dependencies=_EDIT)
@sends_etag
def save_armory_qualification(
    employee_id: str,
    payload: s.ArmoryQualificationUpsert,
    db: _Db,
    user: _User,
    response: Response,
    if_match: _IfMatch = None,
) -> s.ArmoryGuardRead:
    guard = guards.save_qualification(db, user, employee_id, payload, if_match)
    response.headers["ETag"] = core.etag(guard.qualification.version)
    return guard
