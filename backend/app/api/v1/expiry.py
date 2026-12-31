from __future__ import annotations

from datetime import date, timedelta
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, File, Form, Query, UploadFile
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.deps import require_capability
from app.core.clock import organization_today
from app.db.models import Employee, User
from app.db.session import get_db
from app.schemas.expiry import (
    ExpiryBoardOut,
    ExpiryItemOut,
    ExpiryReview,
    ExpiryStageIn,
    ExpiryStageOut,
    ExpirySummaryOut,
)
from app.schemas.vault_file import VaultEntry
from app.services import (
    expiry_board_service,
    expiry_renewal,
    perm_service,
    training_service,
    vault_service,
)
from app.services.expiry_service import (
    DocType,
    ExpiryItem,
    ItemType,
    bucket_for,
    compute_expiry,
)

router = APIRouter(prefix="/expiry", tags=["expiry"])


def _items(
    db: Session, user: User, within: int, doc_type: ItemType | Literal["all"]
) -> list[ExpiryItem]:
    today = organization_today()
    items = [] if doc_type == "training" else _identity_items(db, today, within, doc_type)
    if doc_type in ("all", "training") and perm_service.has_capability(db, user, "training.view"):
        for row in training_service.expiring_certificates(db, until=today + timedelta(days=within)):
            days = (row.expires_on - today).days
            items.append(
                ExpiryItem(
                    row.employee_id,
                    row.name_en,
                    row.name_ar,
                    "training",
                    row.expires_on,
                    days,
                    bucket_for(days),
                    row.course_id,
                    row.course_name,
                )
            )
        items.sort(key=lambda item: item.days_remaining)
    return items


def _identity_items(
    db: Session, today: date, within: int, doc_type: DocType | Literal["all"]
) -> list[ExpiryItem]:
    # Six columns, not the whole profile: this runs on every page load.
    employees = db.execute(
        select(
            Employee.id,
            Employee.name_en,
            Employee.name_ar,
            Employee.status,
            Employee.uae_id_expiry,
            Employee.passport_expiry,
        )
    ).all()
    return compute_expiry(employees, today=today, within=within, doc_type=doc_type)


@router.get("", response_model=list[ExpiryItemOut])
def list_expiry(
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("expiry.view"))],
    within: int = Query(90, ge=0, le=3650),
    type: Literal["all", "uae_id", "passport", "training"] = "all",
) -> list[ExpiryItemOut]:
    return [
        ExpiryItemOut(
            employee_id=i.employee_id,
            name_en=i.name_en,
            name_ar=i.name_ar,
            doc_type=i.doc_type,
            expiry_date=i.expiry_date.isoformat(),
            days_remaining=i.days_remaining,
            bucket=i.bucket,
            course_id=i.course_id,
            course_name=i.course_name,
        )
        for i in _items(db, user, within, type)
    ]


@router.get("/board", response_model=ExpiryBoardOut)
def expiry_board(
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("expiry.view"))],
    within: int = Query(90, ge=0, le=3650),
) -> ExpiryBoardOut:
    """Renewal stages for working employees' Emirates ID and passport only."""
    return expiry_board_service.board(db, within=within)


@router.put("/stage", response_model=ExpiryStageOut)
def set_expiry_stage(
    payload: ExpiryStageIn,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("expiry.view"))],
    _edit: Annotated[User, Depends(require_capability("employees.edit"))],
) -> ExpiryStageOut:
    """Move one renewal card after checking its date and the stage seen."""
    return expiry_board_service.change_stage(
        db,
        user=user,
        employee_id=payload.employee_id,
        doc_type=payload.doc_type,
        expiry_date=payload.expiry_date,
        seen_stage=payload.seen_stage,
        stage=payload.stage,
    )


@router.get("/summary", response_model=ExpirySummaryOut)
def expiry_summary(
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("expiry.view"))],
) -> ExpirySummaryOut:
    items = _items(db, user, 30, "all")
    expired = sum(1 for i in items if i.bucket == "expired")
    critical = sum(1 for i in items if i.bucket == "critical")
    return ExpirySummaryOut(expired=expired, critical=critical, urgent=expired + critical)


_renewal_gates = [
    Depends(require_capability("employees.edit")),
    Depends(require_capability("employees.vault.manage")),
    Depends(require_capability("documents.scan")),
]


@router.post("/review", dependencies=_renewal_gates)
def review_renewal(
    db: Annotated[Session, Depends(get_db)],
    _: Annotated[object, Depends(require_capability("expiry.view"))],
    employee_id: Annotated[str, Form(pattern=r"^[GT][0-9]+$")],
    kind: Annotated[DocType, Form()],
    previous: Annotated[date, Form()],
    file: Annotated[UploadFile, File()],
) -> ExpiryReview:
    return expiry_renewal.review(
        db,
        employee_id,
        kind,
        previous,
        file.filename or "",
        file.file.read(vault_service.MAX_UPLOAD_BYTES + 1),
    )


@router.post("/renew", dependencies=_renewal_gates)
def renew_document(
    db: Annotated[Session, Depends(get_db)],
    _: Annotated[object, Depends(require_capability("expiry.view"))],
    employee_id: Annotated[str, Form(pattern=r"^[GT][0-9]+$")],
    kind: Annotated[DocType, Form()],
    previous: Annotated[date, Form()],
    expiry: Annotated[date, Form()],
    digest: Annotated[str, Form()],
    file: Annotated[UploadFile, File()],
    passport_no: Annotated[str | None, Form(max_length=64)] = None,
) -> VaultEntry:
    return expiry_renewal.renew(
        db,
        employee_id,
        kind,
        previous,
        expiry,
        digest,
        file.filename or "",
        file.file.read(vault_service.MAX_UPLOAD_BYTES + 1),
        passport_no=passport_no,
    )
