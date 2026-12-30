from __future__ import annotations

from datetime import date
from typing import Annotated

from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session

from app.api.deps import require_capability
from app.api.errors import ConflictError
from app.core.duty import unit_site
from app.core.employee_site import DEFAULT_SITE, EmployeeSite
from app.db.models import User
from app.db.session import get_db
from app.schemas.digest import (
    DigestPreview,
    DigestSendRequest,
    DigestSendResult,
    DigestSkipOut,
)
from app.services import digest_service as ds

router = APIRouter(prefix="/digests", tags=["digests"])


@router.get("/leave/preview", response_model=DigestPreview)
def preview_leave_digest(
    duty_unit: str,
    db: Annotated[Session, Depends(get_db)],
    _user: Annotated[User, Depends(require_capability("settings.edit"))],
    site: EmployeeSite = DEFAULT_SITE,
) -> DigestPreview:
    month = date.today()
    pairs = ds.build_unit_digest(db, duty_unit, month, site)
    named_site = unit_site(duty_unit, site)
    return DigestPreview(
        duty_unit=duty_unit,
        month=f"{month:%Y-%m}",
        count=len(pairs),
        sample_ar=ds.render_leave_digest(duty_unit, month, pairs, "ar", named_site),
        sample_en=ds.render_leave_digest(duty_unit, month, pairs, "en", named_site),
    )


@router.post("/leave/send", response_model=DigestSendResult)
def send_leave_digest(
    payload: DigestSendRequest,
    db: Annotated[Session, Depends(get_db)],
    user: Annotated[User, Depends(require_capability("settings.edit"))],
) -> DigestSendResult:
    month, unit = date.today(), payload.duty_unit or None
    with ds.SEND_LOCK:
        if not payload.repeat and ds.may_have_been_sent(db, unit, month, payload.site):
            raise ConflictError(
                "DIGEST_ALREADY_SENT", "This month's digest was already sent, or may have arrived."
            )
        if unit is None:
            res = ds.send_all_digests(db, month=month, sent_by=user.id)
        else:
            res = ds.send_unit_digest(db, unit, month=month, sent_by=user.id, site=payload.site)
    return DigestSendResult(
        sent=res.sent,
        unknown=res.unknown,
        skips=[DigestSkipOut(duty_unit=s.duty_unit, reason=s.reason) for s in res.skips],
    )
