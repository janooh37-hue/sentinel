"""The employee page's own API, served only by ``app/portal_main.py``.

It accepts only the page's own cookie. The staff app does not mount these
routes, and this program does not mount any staff route.
"""

from __future__ import annotations

import json
from datetime import date
from typing import Annotated

from fastapi import (
    APIRouter,
    BackgroundTasks,
    Cookie,
    Depends,
    File,
    Form,
    Header,
    Query,
    Request,
    Response,
    UploadFile,
    status,
)
from fastapi.responses import FileResponse
from sqlalchemy.orm import Session

from app.api.errors import AppError, ValidationFailedError
from app.core.clock import utcnow
from app.core.ratelimit import RateLimiter, enforce
from app.core.security import hash_token
from app.db.models import Employee, PortalSession
from app.db.session import get_db
from app.schemas.portal import (
    PortalAttendance,
    PortalCheckIn,
    PortalCheckOut,
    PortalCodeIn,
    PortalCodeOut,
    PortalDocType,
    PortalIdSignInIn,
    PortalIdSignInOut,
    PortalKeyIn,
    PortalKeyOptions,
    PortalLeave,
    PortalMe,
    PortalMobileIn,
    PortalPhoneRead,
    PortalRequestRead,
    PortalServiceRead,
    PortalSignInIn,
    PortalUnlockIn,
    PortalViolation,
)
from app.services import portal_service
from app.services.portal_catalog import SERVICES

# The page's address is a single host, so the browser keeps this cookie to it alone.
COOKIE = "__Host-gssg_me"
# Names a phone the office approved. It opens nothing without the Emirates ID number.
PHONE_COOKIE = "__Host-gssg_me_phone"
# Names the browser that asked for a code. Only that browser can use the code.
CODE_COOKIE = "__Host-gssg_me_code"
_PHONE_COOKIE_SECONDS = 365 * 24 * 3600
_CODE_COOKIE_SECONDS = 365 * 24 * 3600

# Count one IPv4 address or IPv6 /64 so rotating addresses cannot exhaust the shared codes.
code_limiter = RateLimiter(max_hits=20, window_seconds=3600, group_ipv6=True)
code_day_limiter = RateLimiter(max_hits=60, window_seconds=24 * 3600, group_ipv6=True)
sign_in_limiter = RateLimiter(max_hits=120, window_seconds=600, group_ipv6=True)


def _private(response: Response) -> None:
    response.headers["Cache-Control"] = "no-store"


router = APIRouter(prefix="/portal", tags=["portal"], dependencies=[Depends(_private)])

DB = Annotated[Session, Depends(get_db)]
UserAgent = Annotated[str, Header()]


_PAGE_HEADER = "X-Portal-Page"


def _signed_in(
    db: DB,
    request: Request,
    token: Annotated[str | None, Cookie(alias=COOKIE)] = None,
) -> tuple[PortalSession, Employee]:
    # The cookie is shared across tabs. A draft belongs to the session that loaded it.
    # This marker is not a credential: only the HttpOnly cookie can open a page.
    marker = hash_token(f"portal-page:{token}")
    if request.headers.get(_PAGE_HEADER, marker) != marker:
        raise AppError("PORTAL_SIGN_IN", "Sign in again.", http_status=401)
    session, employee = portal_service.session_from_token(db, token)
    # A reload must not grant another full idle period near the absolute limit.
    end = min(
        session.last_seen_at + portal_service.IDLE, session.created_at + portal_service.LONGEST
    )
    # The response may be a file or a validation error, not FastAPI's injected
    # response. Attach the deadline to the authenticated request instead.
    request.state.portal_headers = {
        _PAGE_HEADER: marker,
        "X-Portal-Seconds-Left": str(max(0, int((end - utcnow()).total_seconds()))),
        "Cache-Control": "no-store",
    }
    return session, employee


SignedIn = Annotated[tuple[PortalSession, Employee], Depends(_signed_in)]


def _keep_open(response: Response, token: str) -> None:
    response.headers[_PAGE_HEADER] = hash_token(f"portal-page:{token}")
    response.set_cookie(COOKIE, token, httponly=True, samesite="strict", secure=True, path="/")


def _opened(token: str) -> Response:
    response = Response(status_code=status.HTTP_204_NO_CONTENT)
    _keep_open(response, token)
    return response


# ─── signing in ──────────────────────────────────────────────────────────────


@router.post("/code", response_model=PortalCodeOut)
def ask_for_code(
    body: PortalCodeIn,
    request: Request,
    response: Response,
    db: DB,
    background: BackgroundTasks,
    browser: Annotated[str | None, Cookie(alias=CODE_COOKIE)] = None,
) -> PortalCodeOut:
    enforce(code_limiter, request)
    enforce(code_day_limiter, request)
    way = portal_service.sign_in_way(db, body.employee_number)
    browser_token = browser or portal_service.new_phone_token()
    if way == "code":
        portal_service.require_available(db)
        # After the answer: sending through the gateway can take a while.
        background.add_task(
            portal_service.issue_code_in_background, body.employee_number, browser_token
        )
    response.set_cookie(
        CODE_COOKIE,
        browser_token,
        max_age=_CODE_COOKIE_SECONDS,
        httponly=True,
        samesite="strict",
        secure=True,
        path="/",
    )
    return PortalCodeOut(
        way=way,
        resend_after_seconds=portal_service.RESEND_SECONDS,
        valid_minutes=portal_service.CODE_MINUTES,
    )


@router.post("/code/check", response_model=PortalCheckOut)
def check_code(
    body: PortalCheckIn,
    request: Request,
    db: DB,
    browser: Annotated[str | None, Cookie(alias=CODE_COOKIE)] = None,
) -> PortalCheckOut:
    enforce(sign_in_limiter, request)
    return PortalCheckOut(
        needs_id=portal_service.check_code(db, body.employee_number, body.code, browser)
    )


@router.post("/sign-in/id", response_model=PortalIdSignInOut)
def sign_in_with_id(
    body: PortalIdSignInIn,
    request: Request,
    response: Response,
    db: DB,
    phone: Annotated[str | None, Cookie(alias=PHONE_COOKIE)] = None,
    user_agent: UserAgent = "",
) -> PortalIdSignInOut:
    enforce(sign_in_limiter, request)
    phone = phone or portal_service.new_phone_token()
    answer, token = portal_service.sign_in_with_id(
        db,
        body.employee_number,
        body.emirates_id,
        phone,
        portal_service.device_label(user_agent),
    )
    response.set_cookie(
        PHONE_COOKIE,
        phone,
        max_age=_PHONE_COOKIE_SECONDS,
        httponly=True,
        samesite="strict",
        secure=True,
        path="/",
    )
    if token is not None:
        _keep_open(response, token)
    return answer


@router.post("/sign-in", status_code=status.HTTP_204_NO_CONTENT)
def sign_in(
    body: PortalSignInIn,
    request: Request,
    db: DB,
    background: BackgroundTasks,
    user_agent: UserAgent = "",
    browser: Annotated[str | None, Cookie(alias=CODE_COOKIE)] = None,
) -> Response:
    enforce(sign_in_limiter, request)
    token, employee_id = portal_service.sign_in(
        db, body.employee_number, body.code, body.id_digits, browser
    )
    background.add_task(
        portal_service.announce_sign_in, employee_id, portal_service.device_label(user_agent)
    )
    response = _opened(token)
    response.background = background
    return response


@router.post("/unlock/options", response_model=PortalKeyOptions)
def unlock_options(body: PortalUnlockIn, request: Request) -> PortalKeyOptions:
    enforce(sign_in_limiter, request)
    return PortalKeyOptions(options=portal_service.unlock_options(body.credential_id))


@router.post("/unlock", status_code=status.HTTP_204_NO_CONTENT)
def unlock(body: PortalKeyIn, request: Request, db: DB) -> Response:
    enforce(sign_in_limiter, request)
    return _opened(portal_service.unlock(db, body.credential))


@router.post("/logout", status_code=status.HTTP_204_NO_CONTENT)
def logout(db: DB, who: SignedIn) -> Response:
    portal_service.close_session(db, who[0])
    response = Response(status_code=status.HTTP_204_NO_CONTENT)
    response.delete_cookie(COOKIE, path="/", secure=True)
    return response


@router.get("/phones", response_model=list[PortalPhoneRead])
def phones(db: DB, who: SignedIn) -> list[PortalPhoneRead]:
    return portal_service.list_phones(db, who[0])


@router.post("/phones/options", response_model=PortalKeyOptions)
def phone_setup_options(db: DB, who: SignedIn) -> PortalKeyOptions:
    return PortalKeyOptions(options=portal_service.phone_setup_options(db, *who))


@router.post("/phones", status_code=status.HTTP_204_NO_CONTENT, response_model=None)
def set_up_phone(body: PortalKeyIn, db: DB, who: SignedIn, user_agent: UserAgent = "") -> None:
    portal_service.set_up_phone(db, *who, body.credential, user_agent)


@router.post(
    "/phones/{phone_id}/remove", status_code=status.HTTP_204_NO_CONTENT, response_model=None
)
def remove_phone(phone_id: int, db: DB, who: SignedIn) -> None:
    portal_service.remove_phone(db, who[0], phone_id)


# ─── my own data ─────────────────────────────────────────────────────────────


@router.get("/me", response_model=PortalMe)
def me(db: DB, who: SignedIn) -> PortalMe:
    return portal_service.me(db, *who)


@router.get("/leaves", response_model=list[PortalLeave])
def leaves(db: DB, who: SignedIn) -> list[PortalLeave]:
    return portal_service.my_leaves(db, who[1])


@router.get("/violations", response_model=list[PortalViolation])
def violations(db: DB, who: SignedIn) -> list[PortalViolation]:
    return portal_service.my_violations(db, who[1])


@router.get("/attendance", response_model=PortalAttendance)
def attendance(
    db: DB, who: SignedIn, month: Annotated[str | None, Query(pattern=r"^\d{4}-\d{2}$")] = None
) -> PortalAttendance:
    return portal_service.my_attendance(db, who[1], month)


@router.get("/requests", response_model=list[PortalRequestRead])
def requests(db: DB, who: SignedIn) -> list[PortalRequestRead]:
    return portal_service.my_requests(db, who[1])


@router.get("/services", response_model=list[PortalServiceRead])
def services(_who: SignedIn) -> list[PortalServiceRead]:
    return [PortalServiceRead.model_validate(service) for service in SERVICES.values()]


@router.post(
    "/services/{key}", response_model=PortalRequestRead, status_code=status.HTTP_201_CREATED
)
def ask_for_service(
    key: str,
    db: DB,
    who: SignedIn,
    values: Annotated[str, Form(max_length=8000)],
    paper_keys: Annotated[list[str] | None, Form(max_length=4)] = None,
    papers: Annotated[list[UploadFile] | None, File(max_length=4)] = None,
    lacking: Annotated[list[str] | None, Form(max_length=4)] = None,
) -> PortalRequestRead:
    """``values`` is a JSON object of text; ``papers`` go with ``paper_keys`` in order."""
    try:
        given = json.loads(values)
    except ValueError:
        given = None
    keys, uploads = paper_keys or [], papers or []
    if (
        not isinstance(given, dict)
        or not all(isinstance(value, str) for value in given.values())
        or len(keys) != len(uploads)
    ):
        raise ValidationFailedError("PORTAL_FIELD", "Check what you wrote.")
    files = {
        name: upload.file.read(portal_service.MAX_FILE_BYTES + 1)
        for name, upload in zip(keys, uploads, strict=True)
    }
    return portal_service.ask_for_service(db, who[0], key, given, lacking or [], files)


@router.post("/mobile", response_model=PortalRequestRead, status_code=status.HTTP_201_CREATED)
def ask_for_mobile(body: PortalMobileIn, db: DB, who: SignedIn) -> PortalRequestRead:
    return portal_service.ask_for_mobile(db, who[0], body.mobile)


@router.get("/photo", response_class=FileResponse)
def my_photo(who: SignedIn, db: DB) -> FileResponse:
    return FileResponse(portal_service.my_photo(db, who[1]), headers={"Cache-Control": "no-store"})


@router.post("/photo", response_model=PortalRequestRead, status_code=status.HTTP_201_CREATED)
def ask_for_photo(db: DB, who: SignedIn, file: Annotated[UploadFile, File()]) -> PortalRequestRead:
    data = file.file.read(portal_service.MAX_FILE_BYTES + 1)
    return portal_service.ask_for_photo(db, who[0], data)


@router.post("/documents", response_model=PortalRequestRead, status_code=status.HTTP_201_CREATED)
def send_document(
    db: DB,
    who: SignedIn,
    doc_type: Annotated[PortalDocType, Form()],
    expiry_date: Annotated[date, Form()],
    file: Annotated[UploadFile, File()],
    number: Annotated[str, Form(max_length=40)] = "",
) -> PortalRequestRead:
    data = file.file.read(portal_service.MAX_FILE_BYTES + 1)
    return portal_service.send_document(db, who[0], doc_type, expiry_date, number, data)


__all__ = ["router"]
