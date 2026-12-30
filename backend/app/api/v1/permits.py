"""Security-permit register endpoints — greenfield feature (2026-07).

Routes (all under ``/api/v1``):
  GET    /permits                       — paginated list with filters
  GET    /permits/summary               — dashboard-tile counts
  GET    /permits/detailed              — full records (people+vehicles) for print
  POST   /permits                       — issue a permit
  GET    /permits/suggestions           — wording already used, for the form
  GET    /permits/{id}                  — detail (with people)
  PATCH  /permits/{id}                  — edit header, people and vehicles
  GET    /permits/{id}/letter-changes   — how a Word-edited letter differs
  POST   /permits/{id}/letter-changes   — take the letter's people and vehicles
  POST   /permits/{id}/renew            — issue the renewal as a new permit
  POST   /permits/{id}/revoke           — revoke early
  POST   /permits/{id}/submit-approval  — send the 1/5 letter for approval
  DELETE /permits/{id}                  — soft-delete (204)
  POST   /permits/{id}/people           — add a person
  POST   /permits/{id}/people/batch     — add several people, one letter version
  DELETE /permits/{id}/people/{pid}     — remove a person (soft)
  GET    /permits/{id}/visits           — list gate crossings
  POST   /permits/{id}/visits           — record a gate crossing (scanner hook)

Naming note: unrelated to ``/permissions`` (RBAC). Capability gates use the
``permits.*`` domain. Global auth is applied at mount time in main.py.
"""

from __future__ import annotations

import mimetypes
from datetime import datetime
from pathlib import Path
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, File, Query, UploadFile, status
from fastapi.responses import Response
from sqlalchemy.orm import Session

from app.api._responses import maybe_base64
from app.api.deps import require_capability
from app.api.errors import ValidationFailedError
from app.core.record_lock import record_lock
from app.db.models import User
from app.db.session import get_db
from app.schemas.permit import (
    PermitCreate,
    PermitLetterChanges,
    PermitLetterError,
    PermitListResponse,
    PermitPeopleCreate,
    PermitPersonCreate,
    PermitRead,
    PermitRenew,
    PermitRevoke,
    PermitSubmitApproval,
    PermitSuggestions,
    PermitSummary,
    PermitUpdate,
    PermitUpdated,
    PermitVehicleCreate,
    PermitVehicleUpdate,
    PermitVisitCreate,
    PermitVisitRead,
    PersonIdScan,
    VehicleLicenceScan,
)
from app.services import permit_letter_sync, permit_service

router = APIRouter(prefix="/permits", tags=["permits"])

LIST_DEFAULT_LIMIT = 50
LIST_MAX_LIMIT = 500


def _file_response(path: Path, encoding: str | None) -> Response:
    """IDM-safe file download shared by every permit attachment endpoint."""
    raw = path.read_bytes()
    if (b64 := maybe_base64(raw, encoding)) is not None:
        return b64
    media = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
    return Response(
        content=raw,
        media_type=media,
        headers={
            "Content-Disposition": f'attachment; filename="{path.name}"',
            "X-Content-Type-Options": "nosniff",
        },
    )


@router.get("", response_model=PermitListResponse)
def list_permits(
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("permits.view"))],
    state: Annotated[str | None, Query()] = None,
    zone: str | None = None,
    company: str | None = None,
    q: str | None = None,
    letter: Annotated[Literal["attention", "pending"] | None, Query()] = None,
    sort: Annotated[Literal["newest", "expiry"], Query()] = "newest",
    include_deleted: bool = False,
    limit: int = Query(LIST_DEFAULT_LIMIT, ge=1, le=LIST_MAX_LIMIT),
    offset: int = Query(0, ge=0),
) -> PermitListResponse:
    rows, total = permit_service.list_permits(
        db,
        state=state,
        zone=zone,
        company=company,
        q=q,
        letter=letter,
        user=user,
        sort=sort,
        include_deleted=include_deleted,
        limit=limit,
        offset=offset,
    )
    return PermitListResponse(
        items=permit_service.to_list_items(db, rows, user=user),
        total=total,
        limit=limit,
        offset=offset,
    )


@router.get("/summary", response_model=PermitSummary)
def permit_summary(
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("permits.view"))],
    zone: str | None = None,
) -> PermitSummary:
    return PermitSummary(**permit_service.summary(db, zone=zone, user=user))


@router.get("/detailed", response_model=list[PermitRead])
def list_permits_detailed(
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("permits.view"))],
    state: str | None = None,
    zone: str | None = None,
    company: str | None = None,
    q: str | None = None,
    letter: Annotated[Literal["attention", "pending"] | None, Query()] = None,
    sort: Annotated[Literal["newest", "expiry"], Query()] = "newest",
    ids: Annotated[
        str | None, Query(description="Comma-separated permit ids (order preserved)")
    ] = None,
) -> list[PermitRead]:
    """Print up to 500 matching permits with people and vehicles, in selected ID order."""
    wanted = None
    if ids is not None:
        parts = [part.strip() for part in ids.split(",", LIST_MAX_LIMIT)]
        if len(parts) > LIST_MAX_LIMIT:
            raise ValidationFailedError("PERMIT_PRINT_LIMIT", "Select at most 500 permits.")
        wanted = []
        for part in parts:
            if not part.isdecimal() or len(part) > 19 or not 0 < int(part) < 2**63:
                raise ValidationFailedError("PERMIT_BAD_IDS", "Expected positive permit IDs.")
            wanted.append(int(part))
    rows, total = permit_service.list_permits(
        db,
        state=state,
        zone=zone,
        company=company,
        q=q,
        letter=letter,
        user=user,
        sort=sort,
        ids=wanted,
        limit=LIST_MAX_LIMIT,
    )
    if total > LIST_MAX_LIMIT:
        raise ValidationFailedError(
            "PERMIT_PRINT_LIMIT", "Filter the print to at most 500 permits."
        )
    if wanted is not None:
        by_id = {row.id: row for row in rows}
        rows = [by_id[pid] for pid in dict.fromkeys(wanted) if pid in by_id]
    return [permit_service.to_read(r, db=db, user=user) for r in rows]


@router.post("", response_model=PermitRead, status_code=status.HTTP_201_CREATED)
def create_permit(
    payload: PermitCreate,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("permits.create"))],
) -> PermitRead:
    row = permit_service.create_permit(db, payload, actor=user.email)
    return permit_service.to_read(row, db=db, user=user)


@router.post("/scan-vehicle-licence", response_model=VehicleLicenceScan)
def scan_vehicle_licence(
    _user: Annotated[User, Depends(require_capability("permits.edit"))],
    upload: Annotated[UploadFile, File(alias="file")],
) -> VehicleLicenceScan:
    return permit_service.scan_vehicle_licence(upload.file.read())


@router.post("/scan-emirates-id", response_model=PersonIdScan)
def scan_emirates_id(
    _user: Annotated[User, Depends(require_capability("permits.edit"))],
    upload: Annotated[UploadFile, File(alias="file")],
) -> PersonIdScan:
    return permit_service.scan_emirates_id(upload.file.read())


@router.get("/suggestions", response_model=PermitSuggestions)
def permit_suggestions(
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("permits.view"))],
) -> PermitSuggestions:
    return permit_service.suggestions(db)


@router.get("/{permit_id}", response_model=PermitRead)
def get_permit(
    permit_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("permits.view"))],
) -> PermitRead:
    row = permit_service.get_permit(db, permit_id)
    return permit_service.to_read(row, db=db, user=user)


@router.patch("/{permit_id}", response_model=PermitUpdated)
def update_permit(
    permit_id: int,
    payload: PermitUpdate,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("permits.edit"))],
) -> PermitUpdated:
    error = None
    with record_lock("permit", permit_id):
        try:
            row = permit_service.update_permit(db, permit_id, payload, actor=user.email)
        except permit_service.PermitLetterNotMadeError as exc:
            row = permit_service.get_permit(db, permit_id)
            error = PermitLetterError(code=exc.code, message=exc.message)
        read = permit_service.to_read(row, db=db, user=user)
        return PermitUpdated(**read.model_dump(), letter_error=error)


@router.get("/{permit_id}/letter-changes", response_model=PermitLetterChanges)
def get_letter_changes(
    permit_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("permits.edit"))],
) -> PermitLetterChanges:
    row = permit_service.get_permit(db, permit_id)
    return permit_letter_sync.letter_changes(db, row, user=user)


@router.post("/{permit_id}/letter-changes", response_model=PermitRead)
def apply_letter_changes(
    permit_id: int,
    token: str,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("permits.edit"))],
) -> PermitRead:
    """Update the permit from its letter, if the changes are still those of ``token``.
    The letter and its approval stay as they are."""
    with record_lock("permit", permit_id):
        row = permit_letter_sync.apply_letter(db, permit_id, user=user, token=token)
        return permit_service.to_read(row, db=db, user=user)


@router.post("/{permit_id}/renew", response_model=PermitRead)
def renew_permit(
    permit_id: int,
    payload: PermitRenew,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("permits.edit"))],
) -> PermitRead:
    with record_lock("permit", permit_id):
        row = permit_service.renew_permit(
            db,
            permit_id,
            validity=payload.validity,
            reason=payload.reason,
            manager_id=payload.manager_id,
            actor=user.email,
        )
        return permit_service.to_read(row, db=db, user=user)


@router.post("/{permit_id}/revoke", response_model=PermitRead)
def revoke_permit(
    permit_id: int,
    payload: PermitRevoke,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("permits.revoke"))],
) -> PermitRead:
    with record_lock("permit", permit_id):
        row = permit_service.revoke_permit(
            db,
            permit_id,
            reason=payload.reason,
            include_renewal=payload.include_renewal,
            actor=user.email,
        )
        return permit_service.to_read(row, db=db, user=user)


@router.post("/{permit_id}/submit-approval", response_model=PermitRead)
def submit_permit_approval(
    permit_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("permits.edit"))],
    payload: PermitSubmitApproval | None = None,
) -> PermitRead:
    """Send the permit's 1/5 letter to the chosen manager for approval."""
    with record_lock("permit", permit_id):
        row = permit_service.submit_permit_book(
            db, permit_id, manager_id=payload.manager_id if payload else None, actor=user.email
        )
        return permit_service.to_read(row, db=db, user=user)


@router.delete("/{permit_id}", status_code=status.HTTP_204_NO_CONTENT)
def delete_permit(
    permit_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("permits.delete"))],
) -> Response:
    with record_lock("permit", permit_id):
        permit_service.soft_delete_permit(db, permit_id, actor=user.email)
        return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/{permit_id}/people", response_model=PermitRead, status_code=status.HTTP_201_CREATED)
def add_person(
    permit_id: int,
    payload: PermitPersonCreate,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("permits.edit"))],
) -> PermitRead:
    with record_lock("permit", permit_id):
        row = permit_service.add_person(db, permit_id, payload, actor=user.email)
        return permit_service.to_read(row, db=db, user=user)


@router.post(
    "/{permit_id}/people/batch", response_model=PermitRead, status_code=status.HTTP_201_CREATED
)
def add_people(
    permit_id: int,
    payload: PermitPeopleCreate,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("permits.edit"))],
) -> PermitRead:
    with record_lock("permit", permit_id):
        row = permit_service.add_people(db, permit_id, payload.people, actor=user.email)
        return permit_service.to_read(row, db=db, user=user)


@router.delete("/{permit_id}/people/{person_id}", response_model=PermitRead)
def remove_person(
    permit_id: int,
    person_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("permits.edit"))],
) -> PermitRead:
    with record_lock("permit", permit_id):
        row = permit_service.remove_person(db, permit_id, person_id, actor=user.email)
        return permit_service.to_read(row, db=db, user=user)


@router.post("/{permit_id}/people/{person_id}/document", response_model=PermitRead)
def upload_person_document(
    permit_id: int,
    person_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("permits.edit"))],
    upload: Annotated[UploadFile, File(alias="file")],
    fill: bool = True,
    seen_at: datetime | None = None,
) -> PermitRead:
    data = upload.file.read()
    row = permit_service.attach_person_document(
        db,
        permit_id,
        person_id,
        upload.filename or "uae-id",
        data,
        fill=fill,
        seen_at=seen_at,
        actor=user.email,
    )
    return permit_service.to_read(row, db=db, user=user)


@router.get("/{permit_id}/people/{person_id}/document")
def download_person_document(
    permit_id: int,
    person_id: int,
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("permits.view"))],
    encoding: Annotated[str | None, Query(pattern="^base64$")] = None,
) -> Response:
    return _file_response(
        permit_service.get_person_document_file(db, permit_id, person_id), encoding
    )


@router.post(
    "/{permit_id}/vehicles", response_model=PermitRead, status_code=status.HTTP_201_CREATED
)
def add_vehicle(
    permit_id: int,
    payload: PermitVehicleCreate,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("permits.edit"))],
) -> PermitRead:
    with record_lock("permit", permit_id):
        row = permit_service.add_vehicle(db, permit_id, payload, actor=user.email)
        return permit_service.to_read(row, db=db, user=user)


@router.patch("/{permit_id}/vehicles/{vehicle_id}", response_model=PermitRead)
def update_vehicle(
    permit_id: int,
    vehicle_id: int,
    payload: PermitVehicleUpdate,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("permits.edit"))],
) -> PermitRead:
    with record_lock("permit", permit_id):
        row = permit_service.update_vehicle(db, permit_id, vehicle_id, payload, actor=user.email)
        return permit_service.to_read(row, db=db, user=user)


@router.delete("/{permit_id}/vehicles/{vehicle_id}", response_model=PermitRead)
def remove_vehicle(
    permit_id: int,
    vehicle_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("permits.edit"))],
) -> PermitRead:
    with record_lock("permit", permit_id):
        row = permit_service.remove_vehicle(db, permit_id, vehicle_id, actor=user.email)
        return permit_service.to_read(row, db=db, user=user)


@router.post("/{permit_id}/vehicles/{vehicle_id}/document", response_model=PermitRead)
def upload_vehicle_document(
    permit_id: int,
    vehicle_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("permits.edit"))],
    upload: Annotated[UploadFile, File(alias="file")],
    fill: bool = True,
    seen_at: datetime | None = None,
) -> PermitRead:
    data = upload.file.read()
    row = permit_service.attach_vehicle_document(
        db,
        permit_id,
        vehicle_id,
        upload.filename or "licence",
        data,
        fill=fill,
        seen_at=seen_at,
        actor=user.email,
    )
    return permit_service.to_read(row, db=db, user=user)


@router.get("/{permit_id}/vehicles/{vehicle_id}/document")
def download_vehicle_document(
    permit_id: int,
    vehicle_id: int,
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("permits.view"))],
    encoding: Annotated[str | None, Query(pattern="^base64$")] = None,
) -> Response:
    return _file_response(
        permit_service.get_vehicle_document_file(db, permit_id, vehicle_id), encoding
    )


@router.post("/{permit_id}/document", response_model=PermitRead)
def upload_permit_document(
    permit_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("permits.edit"))],
    upload: Annotated[UploadFile, File(alias="file")],
    seen_at: datetime | None = None,
) -> PermitRead:
    data = upload.file.read()
    with record_lock("permit", permit_id):
        row = permit_service.attach_document(
            db, permit_id, upload.filename or "permit", data, seen_at=seen_at, actor=user.email
        )
        return permit_service.to_read(row, db=db, user=user)


@router.get("/{permit_id}/document")
def download_permit_document(
    permit_id: int,
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("permits.view"))],
    encoding: Annotated[str | None, Query(pattern="^base64$")] = None,
) -> Response:
    return _file_response(permit_service.get_document_file(db, permit_id), encoding)


@router.delete("/{permit_id}/document", response_model=PermitRead)
def remove_permit_document(
    permit_id: int,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("permits.edit"))],
) -> PermitRead:
    with record_lock("permit", permit_id):
        row = permit_service.remove_document(db, permit_id, actor=user.email)
        return permit_service.to_read(row, db=db, user=user)


@router.get("/{permit_id}/visits", response_model=list[PermitVisitRead])
def list_visits(
    permit_id: int,
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("permits.view"))],
    limit: int = Query(100, ge=1, le=500),
) -> list[PermitVisitRead]:
    rows = permit_service.list_visits(db, permit_id, limit=limit)
    return [PermitVisitRead.model_validate(r) for r in rows]


@router.post(
    "/{permit_id}/visits",
    response_model=PermitVisitRead,
    status_code=status.HTTP_201_CREATED,
)
def record_visit(
    permit_id: int,
    payload: PermitVisitCreate,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("permits.edit"))],
) -> PermitVisitRead:
    row = permit_service.record_visit(db, permit_id, payload, actor=user.email)
    return PermitVisitRead.model_validate(row)


__all__ = ["router"]
