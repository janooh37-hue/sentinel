"""The employee page: sign-in, own data, and requests to the office.

Rules this module keeps:

* Every read takes its employee from the open page, never from the request.
* The first sign-in on a phone needs a code sent to the mobile the office has on
  file, and the last digits of the Emirates ID number when that is on file too.
  After that the phone's own fingerprint, face or PIN opens the page.
* Only a person no code can reach signs in with the full Emirates ID number. Others may
  have seen the card, so the office approves each phone first, one phone at a time. This
  way is closed to everyone who has WhatsApp and never opens because the gateway is down.
* With neither, the page says to visit the office. An unknown number gets the same answer.
* Codes are never written to the message log.
* A phone stops working when the registered mobile changes or the person stops
  working here, whichever way the change was made.
* The employee asks; the office changes. A new mobile or bank account is saved
  only after the office called the number already on file, or saw the person.
"""

from __future__ import annotations

import io
import json
import logging
import multiprocessing
import re
import secrets
import threading
import time
from calendar import monthrange
from datetime import date, datetime, timedelta
from itertools import islice
from multiprocessing.connection import Connection
from multiprocessing.process import BaseProcess
from pathlib import Path
from typing import Any, Literal
from weakref import WeakValueDictionary
from zoneinfo import ZoneInfo

import pymupdf
import webauthn
from PIL import Image, ImageOps, UnidentifiedImageError
from sqlalchemy import func, select, update
from sqlalchemy.orm import Session
from webauthn.helpers import base64url_to_bytes, bytes_to_base64url
from webauthn.helpers.exceptions import WebAuthnException
from webauthn.helpers.structs import (
    AuthenticatorAttachment,
    AuthenticatorSelectionCriteria,
    PublicKeyCredentialDescriptor,
    ResidentKeyRequirement,
    UserVerificationRequirement,
)

from app.api.errors import AppError, ConflictError, NotFoundError, ValidationFailedError
from app.config import get_settings
from app.core.clock import utcnow
from app.core.employee_number import with_letter
from app.core.phone import normalize_phone
from app.core.security import hash_token
from app.db.models import (
    AuditLog,
    Employee,
    PortalCode,
    PortalCodeTry,
    PortalDevice,
    PortalIdTry,
    PortalPasskey,
    PortalRequest,
    PortalSession,
    User,
)
from app.db.repos._locking import begin_immediate_if_idle
from app.schemas.employee import WORKING_STATUSES, EmployeeUpdate
from app.schemas.portal import (
    PortalAttendance,
    PortalAttendanceDay,
    PortalBalance,
    PortalDocType,
    PortalDocument,
    PortalFile,
    PortalIdSignInOut,
    PortalLeave,
    PortalLinkOut,
    PortalMe,
    PortalPhoneRead,
    PortalReadiness,
    PortalRequestList,
    PortalRequestRead,
    PortalRequestStaffRead,
    PortalViolation,
)
from app.services import (
    attendance_history_service,
    employee_service,
    leave_service,
    notify_format,
    openwa_client,
    perm_service,
    photo_service,
    vault_service,
    violation_service,
)
from app.services.portal_catalog import SERVICES, Field, Service
from app.services.workforce_scope_service import WorkforceScope, WorkforceScopeEntry

log = logging.getLogger(__name__)

CODE_MINUTES = 10
RESEND_SECONDS = 60
MAX_CODES_PER_HOUR = 5
MAX_CODES_PER_DAY = 10
MAX_CODE_TRIES = 5
MAX_STRANGER_CODE_TRIES = 5
MAX_STRANGER_CODE_TRIES_FOR_ALL = 20
MAX_ID_TRIES_PER_DAY = 5
MAX_NEW_PHONES_PER_DAY = 3
# Every code leaves through one WhatsApp number; a flood would get it blocked.
MAX_CODES_PER_HOUR_FOR_ALL = 100
ID_DIGITS = 4
# An open page closes after half an hour without use, and at the latest after eight hours.
IDLE = timedelta(minutes=30)
LONGEST = timedelta(hours=8)
# A phone is set up right after a code sign-in, not later from a page left open.
SETUP_WINDOW = timedelta(minutes=15)
MAX_PHONES = 5
_CHALLENGE_SECONDS = 300
MAX_PENDING_REQUESTS = 10
MAX_FILE_BYTES = 10 * 1024 * 1024
MAX_PDF_PAGES = 10
_LONGEST_SIDE = 2400
_MAX_PHOTO_PIXELS = 60_000_000
_FILE_TYPES = {".pdf": "application/pdf", ".jpg": "image/jpeg"}
_RENDER_SECONDS = 5.0
_ORPHAN_FILE_AGE_SECONDS = 24 * 60 * 60
_MONTHS_BACK = 6
_ZONE = ZoneInfo("Asia/Dubai")
_PDF_ERRORS = (RuntimeError, ValueError, ZeroDivisionError, pymupdf.mupdf.FzErrorBase)
_SURROGATE = re.compile(r"[\ud800-\udfff]")
_render_locks: WeakValueDictionary[str, threading.Lock] = WeakValueDictionary()
_render_locks_guard = threading.Lock()
_IBAN_RE = re.compile(r"^AE\d{21}$")
_PASSPORT_RE = re.compile(r"^[A-Z0-9]{5,15}$")
# Whether a number has WhatsApp changes rarely; asking the gateway each time would not help it.
_WHATSAPP_SECONDS = 600
_whatsapp_known: dict[str, tuple[bool, float]] = {}


# ─── small helpers ───────────────────────────────────────────────────────────


def _safe_text(value: str) -> str:
    """Text safe to encode as UTF-8, even when one old row carries a lone surrogate."""
    return _SURROGATE.sub("\ufffd", value)


def _safe_json(value: object) -> object:
    if isinstance(value, str):
        return _safe_text(value)
    if isinstance(value, list):
        return [_safe_json(item) for item in value]
    if isinstance(value, dict):
        return {_safe_text(key): _safe_json(item) for key, item in value.items()}
    return value


def _require_text(
    value: str, code: str = "PORTAL_FIELD", message: str = "Check what you wrote."
) -> str:
    """Refuse text that cannot be saved as UTF-8 (a lone surrogate)."""
    if _SURROGATE.search(value):
        raise ValidationFailedError(code, message)
    return value


def _audit(db: Session, *, actor: str, action: str, employee_id: str, **payload: object) -> None:
    db.add(
        AuditLog(
            actor=_safe_text(actor),
            action=action,
            entity_type="employee",
            entity_id=employee_id,
            payload=json.dumps(_safe_json(payload), ensure_ascii=False),
            ts=utcnow(),
        )
    )


def _digits(raw: str) -> str:
    """Digits only, from any keyboard: ``٩٠٠٤`` is 9004."""
    return "".join(str(int(ch)) for ch in raw if ch.isdecimal())


def _number(raw: str) -> str:
    """``9004``, ``g9004`` and ``G 9004`` are the same person."""
    number = re.sub(r"\s", "", _latin(raw))
    return with_letter(number) if number else ""


def _phone(employee: Employee) -> str | None:
    return normalize_phone(employee.contact, default_cc=get_settings().sms_country_code)


def _hint(value: str | None, keep: int = 4) -> str | None:
    """The last characters only: enough to recognise your own number."""
    clean = re.sub(r"\s", "", value or "")
    return clean[-keep:] if len(clean) > keep else None


def _code_hash(employee_id: str, code: str) -> str:
    return hash_token(f"portal:{employee_id}:{code}")


def _browser_hash(token: str | None) -> str:
    return hash_token(f"portal-browser:{token or ''}")


def _lang(employee: Employee) -> str:
    return "en" if employee.msg_language == "en" else "ar"


def page_url() -> str | None:
    host = get_settings().portal_host
    return f"https://{host}/" if host else None


def _valid_emirates_id(raw: str) -> str | None:
    digits = _digits(raw)
    return digits if len(digits) == 15 and digits.startswith("784") else None


def _emirates_id(employee: Employee) -> str | None:
    return _valid_emirates_id(employee.uae_id_no or "")


def _phone_anchor(phone: str) -> str:
    return hash_token(phone)


def _id_anchor(employee: Employee, emirates_id: str) -> str:
    # The mobile is part of it: once the office adds or changes one, this way closes.
    return hash_token(f"id:{emirates_id}:{_phone(employee) or ''}")


# ─── which way this person signs in ──────────────────────────────────────────


def _has_whatsapp(phone: str) -> bool | None:
    """None when the gateway cannot say."""
    now = time.monotonic()
    known = _whatsapp_known.get(phone)
    if known is not None and known[1] > now:
        return known[0]
    answer = openwa_client.is_registered(phone)
    if answer is not None:
        _whatsapp_known[phone] = (answer, now + _WHATSAPP_SECONDS)
    return answer


def sign_in_way(db: Session, raw_number: str) -> Literal["code", "id", "office"]:
    """A code wherever one can arrive. An unknown number answers like an incomplete record."""
    _require_text(raw_number)
    employee = db.get(Employee, _number(raw_number))
    if employee is None or employee.status not in WORKING_STATUSES:
        return "office"
    phone = _phone(employee)
    # Only a clear "no WhatsApp" opens the weaker way, never a gateway that is off or failing.
    if phone is not None and (
        not get_settings().openwa_enabled or _has_whatsapp(phone) is not False
    ):
        return "code"
    return "id" if _emirates_id(employee) is not None else "office"


# ─── signing in with a code ──────────────────────────────────────────────────


def _code_limit_reached(db: Session, now: datetime) -> bool:
    sent = db.scalar(
        select(func.count())
        .select_from(PortalCode)
        .where(PortalCode.created_at > now - timedelta(hours=1))
    )
    return (sent or 0) >= MAX_CODES_PER_HOUR_FOR_ALL


def require_available(db: Session) -> None:
    if not get_settings().openwa_enabled:
        raise AppError(
            "PORTAL_UNAVAILABLE", "Sign-in codes cannot be sent right now.", http_status=503
        )
    if _code_limit_reached(db, utcnow()):
        raise AppError("PORTAL_BUSY", "Too many people are signing in. Try later.", http_status=503)


def issue_code(db: Session, raw_number: str, browser_token: str) -> None:
    """Send a new code when this is a working employee with a mobile on file."""
    begin_immediate_if_idle(db)
    try:
        _require_text(raw_number)
    except ValidationFailedError:
        db.rollback()
        return
    employee = db.get(Employee, _number(raw_number))
    phone = _phone(employee) if employee is not None else None
    if (
        employee is None
        or phone is None
        or employee.status not in WORKING_STATUSES
        or not get_settings().openwa_enabled
    ):
        db.rollback()
        return
    now = utcnow()
    sent = list(
        db.scalars(
            select(PortalCode.created_at)
            .where(
                PortalCode.employee_id == employee.id,
                PortalCode.created_at > now - timedelta(days=1),
            )
            .order_by(PortalCode.created_at.desc())
        )
    )
    in_hour = sum(1 for at in sent if at > now - timedelta(hours=1))
    if (
        len(sent) >= MAX_CODES_PER_DAY
        or in_hour >= MAX_CODES_PER_HOUR
        or (sent and sent[0] > now - timedelta(seconds=RESEND_SECONDS))
        # Several sends can pass the route check before the first background job runs.
        or _code_limit_reached(db, now)
    ):
        db.rollback()
        return
    code = f"{secrets.randbelow(10**6):06d}"
    # Only the newest code for the same browser works.
    browser_hash = _browser_hash(browser_token)
    db.execute(
        update(PortalCode)
        .where(
            PortalCode.employee_id == employee.id,
            PortalCode.browser_hash == browser_hash,
            PortalCode.used_at.is_(None),
        )
        .values(used_at=now)
    )
    db.add(
        PortalCode(
            employee_id=employee.id,
            code_hash=_code_hash(employee.id, code),
            phone_hash=_phone_anchor(phone),
            browser_hash=browser_hash,
            expires_at=now + timedelta(minutes=CODE_MINUTES),
            created_at=now,
        )
    )
    text = (
        f"Your code to open your GSSG page: {code}\n"
        f"It works for {CODE_MINUTES} minutes. Never give it to anyone, not even the office."
        if _lang(employee) == "en"
        else f"رمز فتح صفحتك في GSSG: {code}\n"
        f"الرمز صالح لمدة {CODE_MINUTES} دقائق. لا تعطه لأي شخص، ولا حتى لموظفي المكتب."
    )
    db.commit()
    # Straight to the gateway: the message log keeps bodies, and a code must not be readable there.
    if not openwa_client.send(phone, text).ok:
        log.warning("portal: a sign-in code could not be sent")


def issue_code_in_background(raw_number: str, browser_token: str) -> None:
    from app.db import session as session_mod

    try:
        with session_mod.SessionLocal() as db:
            issue_code(db, raw_number, browser_token)
    except Exception:
        log.exception("portal: issuing a sign-in code failed")


def device_label(user_agent: str) -> str:
    for needle, label in (
        ("iPhone", "iPhone"),
        ("iPad", "iPad"),
        ("Android", "Android"),
        ("Windows", "Windows"),
        ("Macintosh", "Mac"),
    ):
        if needle in user_agent:
            return label
    return "—"


def _open_code(
    db: Session, raw_number: str, raw_code: str, browser_token: str | None
) -> tuple[PortalCode, Employee, str]:
    """The waiting code these digits belong to. A wrong try is counted and saved."""
    failure = AppError("PORTAL_CODE_WRONG", "This code is not correct.", http_status=401)
    _require_text(raw_number)
    _require_text(raw_code)
    employee_id = _number(raw_number)
    # The write lock first, so parallel guesses are counted one by one.
    begin_immediate_if_idle(db)
    now = utcnow()
    employee = db.get(Employee, employee_id)
    if employee is None:
        db.rollback()
        raise failure
    browser_hash = _browser_hash(browser_token)
    row = db.scalar(
        select(PortalCode)
        .where(
            PortalCode.employee_id == employee_id,
            PortalCode.browser_hash == browser_hash,
            PortalCode.used_at.is_(None),
            PortalCode.expires_at > now,
        )
        .order_by(PortalCode.id.desc())
        .limit(1)
    )
    if row is None:
        # A different browser, or no waiting code: count it apart from the owner's tries.
        _count_stranger_code_try(db, employee_id, browser_hash, now)
        raise failure
    phone = _phone(employee)
    if (
        phone is None
        or not secrets.compare_digest(row.code_hash, _code_hash(employee_id, _digits(raw_code)))
        or employee.status not in WORKING_STATUSES
        or _phone_anchor(phone) != row.phone_hash
    ):
        _count_wrong(db, row)
        raise failure
    return row, employee, row.phone_hash


def _count_stranger_code_try(
    db: Session, employee_id: str, browser_hash: str, now: datetime
) -> None:
    since = now - timedelta(days=1)
    mine = (
        db.scalar(
            select(func.count())
            .select_from(PortalCodeTry)
            .where(
                PortalCodeTry.employee_id == employee_id,
                PortalCodeTry.browser_hash == browser_hash,
                PortalCodeTry.created_at > since,
            )
        )
        or 0
    )
    total = (
        db.scalar(
            select(func.count())
            .select_from(PortalCodeTry)
            .where(
                PortalCodeTry.employee_id == employee_id,
                PortalCodeTry.created_at > since,
            )
        )
        or 0
    )
    if mine >= MAX_STRANGER_CODE_TRIES or total >= MAX_STRANGER_CODE_TRIES_FOR_ALL:
        db.rollback()
        return
    db.add(PortalCodeTry(employee_id=employee_id, browser_hash=browser_hash, created_at=now))
    db.commit()


def _count_wrong(db: Session, row: PortalCode) -> None:
    row.tries += 1
    if row.tries >= MAX_CODE_TRIES:
        row.used_at = utcnow()
    db.commit()


def check_code(db: Session, raw_number: str, raw_code: str, browser_token: str | None) -> bool:
    """Check the code first, using nothing up. True when the Emirates ID digits are needed too."""
    _row, employee, _phone_hash = _open_code(db, raw_number, raw_code, browser_token)
    needs_id = _emirates_id(employee) is not None
    db.rollback()
    return needs_id


def sign_in(
    db: Session,
    raw_number: str,
    raw_code: str,
    raw_id: str,
    browser_token: str | None,
) -> tuple[str, str]:
    """The code opens the page, with the Emirates ID digits when the office has the number."""
    _require_text(raw_id)
    row, employee, phone_hash = _open_code(db, raw_number, raw_code, browser_token)
    emirates_id = _emirates_id(employee)
    if emirates_id is not None and not secrets.compare_digest(
        emirates_id[-ID_DIGITS:], _digits(raw_id)
    ):
        _count_wrong(db, row)
        raise AppError("PORTAL_ID_WRONG", "These digits are not correct.", http_status=401)
    row.used_at = utcnow()
    token = _open_session(db, employee, phone_hash, None)
    _audit(
        db,
        actor=f"employee:{employee.id}",
        action="portal.sign_in",
        employee_id=employee.id,
        way="code",
    )
    db.commit()
    return token, employee.id


def new_phone_token() -> str:
    return secrets.token_urlsafe(32)


def sign_in_with_id(
    db: Session, raw_number: str, raw_id: str, phone_token: str, label: str
) -> tuple[PortalIdSignInOut, str | None]:
    """The full Emirates ID number, on a phone the office approved.

    Only for a person no code can reach. Returns the answer, and the token once it is open.
    """
    failure = AppError("PORTAL_ID_WRONG", "This number is not correct.", http_status=401)
    _require_text(raw_number)
    _require_text(raw_id)
    # Before the write lock: this may ask the WhatsApp gateway.
    way = sign_in_way(db, raw_number)
    db.rollback()
    if way != "id":
        raise failure
    begin_immediate_if_idle(db)
    employee = db.get(Employee, _number(raw_number), populate_existing=True)
    emirates_id = _emirates_id(employee) if employee is not None else None
    if employee is None or emirates_id is None or employee.status not in WORKING_STATUSES:
        db.rollback()
        raise failure
    now = utcnow()
    anchor = _id_anchor(employee, emirates_id)
    asked = db.scalar(
        select(PortalRequest)
        .join(PortalDevice, PortalDevice.request_id == PortalRequest.id)
        .where(
            PortalDevice.employee_id == employee.id,
            PortalDevice.token_hash == hash_token(phone_token),
            PortalDevice.phone_hash == anchor,
            PortalDevice.revoked_at.is_(None),
        )
        .order_by(PortalDevice.id.desc())
        .limit(1)
    )
    # One approved phone and one shared budget for every other browser. Neither a
    # fresh cookie nor a successful sign-in replenishes either rolling allowance.
    approved = asked is not None and asked.status == "accepted"
    tries = db.scalar(
        select(func.count())
        .select_from(PortalIdTry)
        .where(
            PortalIdTry.employee_id == employee.id,
            PortalIdTry.approved == approved,
            PortalIdTry.created_at > now - timedelta(days=1),
        )
    )
    if (tries or 0) >= MAX_ID_TRIES_PER_DAY:
        db.rollback()
        raise AppError("PORTAL_ID_LOCKED", "Too many wrong tries today.", http_status=429)
    if not secrets.compare_digest(emirates_id, _digits(raw_id)):
        db.add(PortalIdTry(employee_id=employee.id, approved=approved, created_at=now))
        db.commit()
        raise failure
    if approved:
        token = _open_session(db, employee, anchor, None)
        _audit(
            db,
            actor=f"employee:{employee.id}",
            action="portal.sign_in",
            employee_id=employee.id,
            way="emirates_id",
        )
        db.commit()
        return PortalIdSignInOut(state="open"), token
    if asked is not None and asked.status == "declined":
        # The answer stands for a day; then this phone may ask again.
        if asked.handled_at is not None and asked.handled_at > now - timedelta(days=1):
            db.commit()
            return PortalIdSignInOut(state="declined", decline_reason=asked.decline_reason), None
        asked = None
    if asked is None:
        asked = _ask_for_phone(db, employee, phone_token, anchor, label)
    db.commit()
    return PortalIdSignInOut(state="waiting", match=str(asked.details["match"])), None


def _ask_for_phone(
    db: Session, employee: Employee, phone_token: str, anchor: str, label: str
) -> PortalRequest:
    now = utcnow()
    recent = db.scalar(
        select(func.count())
        .select_from(PortalDevice)
        .where(
            PortalDevice.employee_id == employee.id,
            PortalDevice.created_at > now - timedelta(days=1),
        )
    )
    if (recent or 0) >= MAX_NEW_PHONES_PER_DAY:
        db.rollback()
        raise AppError("PORTAL_ID_LOCKED", "Too many phones asked today.", http_status=429)
    request = PortalRequest(
        employee_id=employee.id,
        kind="sign_in",
        details={"device": label, "match": f"{secrets.randbelow(9000) + 1000}"},
        status="pending",
        created_at=now,
        updated_at=now,
    )
    db.add(request)
    db.flush()
    db.add(
        PortalDevice(
            employee_id=employee.id,
            request_id=request.id,
            token_hash=hash_token(phone_token),
            phone_hash=anchor,
            created_at=now,
        )
    )
    return request


def _close_other_phones(db: Session, request: PortalRequest) -> None:
    """One approved phone at a time: approving a new one also shuts out a lost or wrong one."""
    device = db.scalar(select(PortalDevice).where(PortalDevice.request_id == request.id))
    if device is None or device.revoked_at is not None:
        db.rollback()
        raise ConflictError("PORTAL_REQUEST_HANDLED", "This phone request is no longer active.")
    _close_all_access(
        db, device.employee_id, utcnow(), keep_device_id=device.id, keep_request_id=request.id
    )


def _close_all_access(
    db: Session,
    employee_id: str,
    now: datetime,
    *,
    keep_session_id: int | None = None,
    keep_device_id: int | None = None,
    keep_request_id: int | None = None,
) -> None:
    """Close every way into this employee's page: codes, phones, sessions and approvals."""
    db.execute(
        update(PortalCode)
        .where(PortalCode.employee_id == employee_id, PortalCode.used_at.is_(None))
        .values(used_at=now)
    )
    db.execute(
        update(PortalPasskey)
        .where(PortalPasskey.employee_id == employee_id, PortalPasskey.revoked_at.is_(None))
        .values(revoked_at=now)
    )
    sessions = update(PortalSession).where(
        PortalSession.employee_id == employee_id, PortalSession.revoked_at.is_(None)
    )
    if keep_session_id is not None:
        sessions = sessions.where(PortalSession.id != keep_session_id)
    db.execute(sessions.values(revoked_at=now))
    devices = update(PortalDevice).where(
        PortalDevice.employee_id == employee_id, PortalDevice.revoked_at.is_(None)
    )
    if keep_device_id is not None:
        devices = devices.where(PortalDevice.id != keep_device_id)
    db.execute(devices.values(revoked_at=now))
    pending_requests = update(PortalRequest).where(
        PortalRequest.employee_id == employee_id,
        PortalRequest.kind == "sign_in",
        PortalRequest.status == "pending",
    )
    if keep_request_id is not None:
        pending_requests = pending_requests.where(PortalRequest.id != keep_request_id)
    db.execute(pending_requests.values(status="declined", handled_at=now, updated_at=now))


def _open_session(db: Session, employee: Employee, phone_hash: str, passkey_id: int | None) -> str:
    token = secrets.token_urlsafe(32)
    now = utcnow()
    db.add(
        PortalSession(
            employee_id=employee.id,
            passkey_id=passkey_id,
            token_hash=hash_token(token),
            phone_hash=phone_hash,
            created_at=now,
            last_seen_at=now,
        )
    )
    return token


def announce_sign_in(employee_id: str, label: str) -> None:
    """Tell the person that a phone was signed in with a code, so nobody does it unnoticed.

    Not for every later opening by fingerprint: that is one more message a day per person
    through a number that WhatsApp may block.
    """
    from app.db import session as session_mod

    with session_mod.SessionLocal() as db:
        employee = db.get(Employee, employee_id)
        phone = _phone(employee) if employee is not None else None
        if employee is None or phone is None:
            return
        lang = _lang(employee)
    at = datetime.now(_ZONE).strftime("%d/%m %H:%M")
    where = "" if label == "—" else f" ({label})"
    _tell(
        phone,
        f"Your GSSG page was opened on {at}{where}. If this was not you, tell the office."
        if lang == "en"
        else f"تم فتح صفحتك في GSSG بتاريخ {at}{where}. إذا لم تكن أنت، أبلغ المكتب.",
    )


def _tell(phone: str, text: str) -> None:
    if get_settings().openwa_enabled and not openwa_client.send(phone, text).ok:
        log.warning("portal: a notice could not be sent")


def session_from_token(db: Session, token: str | None) -> tuple[PortalSession, Employee]:
    failure = AppError("PORTAL_SIGN_IN", "Sign in again.", http_status=401)
    if not token:
        raise failure
    now = utcnow()
    session = db.scalar(
        select(PortalSession).where(
            PortalSession.token_hash == hash_token(token),
            PortalSession.revoked_at.is_(None),
            PortalSession.last_seen_at > now - IDLE,
            PortalSession.created_at > now - LONGEST,
        )
    )
    employee = db.get(Employee, session.employee_id) if session is not None else None
    if session is None or employee is None or not _still_valid(employee, session.phone_hash):
        raise failure
    if now - session.last_seen_at > timedelta(minutes=1):  # one write a minute is enough
        session.last_seen_at = now
        db.commit()
    return session, employee


def _still_valid(employee: Employee, anchor: str) -> bool:
    """The mobile, or the Emirates ID and no mobile change, that this sign-in was tied to."""
    phone, emirates_id = _phone(employee), _emirates_id(employee)
    return employee.status in WORKING_STATUSES and (
        (phone is not None and _phone_anchor(phone) == anchor)
        or (emirates_id is not None and _id_anchor(employee, emirates_id) == anchor)
    )


def _locked_session(db: Session, session: PortalSession) -> tuple[PortalSession, Employee]:
    """Re-read the open page and its employee under the write lock before writing."""
    failure = AppError("PORTAL_SIGN_IN", "Sign in again.", http_status=401)
    current = db.get(PortalSession, session.id, populate_existing=True)
    if current is None or current.revoked_at is not None:
        db.rollback()
        raise failure
    now = utcnow()
    if current.last_seen_at <= now - IDLE or current.created_at <= now - LONGEST:
        db.rollback()
        raise failure
    employee = db.get(Employee, current.employee_id, populate_existing=True)
    if employee is None or not _still_valid(employee, current.phone_hash):
        db.rollback()
        raise failure
    return current, employee


def close_session(db: Session, session: PortalSession) -> None:
    session.revoked_at = utcnow()
    db.commit()


# ─── opening with the phone itself ───────────────────────────────────────────


class _Challenges:
    """Questions sent to phones, each good for one answer. One process serves the page."""

    def __init__(self) -> None:
        self._waiting: dict[bytes, tuple[str, float]] = {}
        self._lock = threading.Lock()

    def ask(self, purpose: str) -> bytes:
        challenge = secrets.token_bytes(32)
        now = time.monotonic()
        with self._lock:
            self._waiting = {k: v for k, v in self._waiting.items() if v[1] > now}
            self._waiting[challenge] = (purpose, now + _CHALLENGE_SECONDS)
        return challenge

    def take(self, credential: dict[str, Any], purpose: str) -> bytes | None:
        """The challenge this answer names, once, if it was asked for this purpose."""
        try:
            client = json.loads(base64url_to_bytes(credential["response"]["clientDataJSON"]))
            challenge = base64url_to_bytes(client["challenge"])
        except (KeyError, TypeError, ValueError):
            return None
        with self._lock:
            found = self._waiting.pop(challenge, None)
        good = found is not None and found[0] == purpose and found[1] > time.monotonic()
        return challenge if good else None


_challenges = _Challenges()


def _rp_id() -> str:
    return get_settings().portal_host.split(":")[0]


def _origin() -> str:
    return f"https://{get_settings().portal_host}"


def _phones(db: Session, employee_id: str) -> list[PortalPasskey]:
    return list(
        db.scalars(
            select(PortalPasskey)
            .where(PortalPasskey.employee_id == employee_id, PortalPasskey.revoked_at.is_(None))
            .order_by(PortalPasskey.last_used_at.desc())
        )
    )


def _require_fresh_code(session: PortalSession) -> None:
    if session.passkey_id is not None or utcnow() - session.created_at > SETUP_WINDOW:
        raise AppError("PORTAL_SIGN_IN", "Sign in again to set up this phone.", http_status=401)


def phone_setup_options(db: Session, session: PortalSession, employee: Employee) -> dict[str, Any]:
    _require_fresh_code(session)
    options = webauthn.generate_registration_options(
        rp_id=_rp_id(),
        rp_name="GSSG",
        user_id=hash_token(f"portal-user:{employee.id}")[:32].encode(),
        user_name=employee.id,
        user_display_name=notify_format.employee_name(employee, _lang(employee)),
        challenge=_challenges.ask(f"setup:{session.id}"),
        authenticator_selection=AuthenticatorSelectionCriteria(
            authenticator_attachment=AuthenticatorAttachment.PLATFORM,
            resident_key=ResidentKeyRequirement.PREFERRED,
            user_verification=UserVerificationRequirement.REQUIRED,
        ),
    )
    return dict(json.loads(webauthn.options_to_json(options)))


def _retire_key(db: Session, key: PortalPasskey, now: datetime) -> None:
    key.revoked_at = key.revoked_at or now
    db.execute(
        update(PortalSession)
        .where(PortalSession.passkey_id == key.id, PortalSession.revoked_at.is_(None))
        .values(revoked_at=now)
    )


def set_up_phone(
    db: Session,
    session: PortalSession,
    _employee: Employee,
    credential: dict[str, Any],
    user_agent: str,
) -> None:
    _require_fresh_code(session)
    failure = AppError("PORTAL_PHONE_FAILED", "This phone could not be set up.", http_status=400)
    challenge = _challenges.take(credential, f"setup:{session.id}")
    if challenge is None:
        raise failure
    try:
        verified = webauthn.verify_registration_response(
            credential=credential,
            expected_challenge=challenge,
            expected_rp_id=_rp_id(),
            expected_origin=_origin(),
            require_user_verification=True,
        )
    except (WebAuthnException, ValueError, KeyError, TypeError):
        raise failure from None
    begin_immediate_if_idle(db)
    # Verification ran outside the lock. A sign-out, departure or another
    # approval may have closed this session before we can register the key.
    current, employee = _locked_session(db, session)
    _require_fresh_code(current)
    phones = _phones(db, employee.id)
    now = utcnow()
    for old in phones[MAX_PHONES - 1 :]:  # the longest unused make room
        _retire_key(db, old, now)
    key = PortalPasskey(
        employee_id=employee.id,
        credential_id=bytes_to_base64url(verified.credential_id),
        public_key=verified.credential_public_key,
        sign_count=verified.sign_count,
        phone_hash=current.phone_hash,
        label=device_label(user_agent),
        created_at=now,
        last_used_at=now,
    )
    db.add(key)
    db.flush()
    current.passkey_id = key.id
    _audit(
        db,
        actor=f"employee:{employee.id}",
        action="portal.phone.set_up",
        employee_id=employee.id,
        device=key.label,
    )
    db.commit()


def unlock_options(credential_id: str) -> dict[str, Any]:
    """The same for a known and an unknown key."""
    try:
        allowed = PublicKeyCredentialDescriptor(id=base64url_to_bytes(credential_id))
    except ValueError:
        raise ValidationFailedError("PORTAL_PHONE_UNKNOWN", "Sign in with a code.") from None
    options = webauthn.generate_authentication_options(
        rp_id=_rp_id(),
        challenge=_challenges.ask("unlock"),
        allow_credentials=[allowed],
        user_verification=UserVerificationRequirement.REQUIRED,
    )
    return dict(json.loads(webauthn.options_to_json(options)))


def unlock(db: Session, credential: dict[str, Any]) -> str:
    failure = AppError("PORTAL_PHONE_UNKNOWN", "Sign in with a code.", http_status=401)
    challenge = _challenges.take(credential, "unlock")
    if challenge is None:
        raise failure
    begin_immediate_if_idle(db)
    key = db.scalar(
        select(PortalPasskey).where(
            PortalPasskey.credential_id == str(credential.get("id")),
            PortalPasskey.revoked_at.is_(None),
        )
    )
    employee = db.get(Employee, key.employee_id) if key is not None else None
    if key is None or employee is None or not _still_valid(employee, key.phone_hash):
        db.rollback()
        raise failure
    try:
        verified = webauthn.verify_authentication_response(
            credential=credential,
            expected_challenge=challenge,
            expected_rp_id=_rp_id(),
            expected_origin=_origin(),
            credential_public_key=key.public_key,
            credential_current_sign_count=key.sign_count,
            require_user_verification=True,
        )
    except (WebAuthnException, ValueError, KeyError, TypeError):
        db.rollback()
        raise failure from None
    key.sign_count = verified.new_sign_count
    key.last_used_at = utcnow()
    token = _open_session(db, employee, key.phone_hash, key.id)
    db.commit()
    return token


def list_phones(db: Session, session: PortalSession) -> list[PortalPhoneRead]:
    return [
        PortalPhoneRead(
            id=row.id,
            label=row.label,
            created_at=row.created_at,
            last_used_at=row.last_used_at,
            current=row.id == session.passkey_id,
        )
        for row in _phones(db, session.employee_id)
    ]


def remove_phone(db: Session, session: PortalSession, phone_id: int) -> None:
    begin_immediate_if_idle(db)
    current, employee = _locked_session(db, session)
    row = db.get(PortalPasskey, phone_id, populate_existing=True)
    if row is None or row.employee_id != employee.id or row.revoked_at is not None:
        db.rollback()
        raise NotFoundError("PORTAL_PHONE_NOT_FOUND", "Phone not found")
    now = utcnow()
    # Removing the phone you are using still signs you out; removing another phone
    # leaves only this session open.
    keep_session = None if row.id == current.passkey_id else current.id
    _close_all_access(db, employee.id, now, keep_session_id=keep_session)
    db.commit()


# ─── my own data ─────────────────────────────────────────────────────────────


def _pending(db: Session, employee_id: str) -> list[PortalRequest]:
    return list(
        db.scalars(
            select(PortalRequest).where(
                PortalRequest.employee_id == employee_id, PortalRequest.status == "pending"
            )
        )
    )


def me(db: Session, session: PortalSession, employee: Employee) -> PortalMe:
    today = datetime.now(_ZONE).date()
    documents = [
        PortalDocument(
            doc_type=doc_type,
            # The Emirates ID digits are part of the sign-in, so they are never shown.
            number_hint=None if doc_type == "uae_id" else _hint(number),
            on_file=_emirates_id(employee) is not None if doc_type == "uae_id" else bool(number),
            expiry_date=expiry,
            days_remaining=(expiry - today).days if expiry else None,
        )
        for doc_type, number, expiry in (
            ("uae_id", employee.uae_id_no, employee.uae_id_expiry),
            ("passport", employee.passport_no, employee.passport_expiry),
        )
    ]
    balance = leave_service.compute_balance(db, employee.id, as_of=today)
    pending = _pending(db, employee.id)
    return PortalMe(
        employee_id=employee.id,
        name_en=employee.name_en,
        name_ar=employee.name_ar,
        position_en=employee.position,
        position_ar=employee.position_ar,
        department=employee.department,
        joined=employee.doj,  # what the leave balance counts from
        language="en" if employee.msg_language == "en" else "ar",
        # So a person notices when someone else opened the page.
        last_opened=db.scalar(
            select(func.max(PortalSession.created_at)).where(
                PortalSession.employee_id == employee.id, PortalSession.id != session.id
            )
        ),
        photo_version=photo_service.get_photo_version(db, employee.id),
        mobile_hint=_hint(_phone(employee), 3),
        iban_hint=_hint(employee.iban),
        documents=documents,
        balance=PortalBalance(
            annual_remaining=balance.annual_remaining,
            annual_total=balance.annual_total,
            annual_taken=balance.annual_taken,
            sick_remaining=balance.sick_remaining,
            eligible=balance.eligible,
        ),
        pending_requests=len(pending),
        pending_fields=sorted(
            {_safe_text(str(row.details.get("field"))) for row in pending if row.kind == "profile"}
            | {"iban" for row in pending if row.kind == "salary_transfer"}
        ),
    )


def my_leaves(db: Session, employee: Employee) -> list[PortalLeave]:
    return [
        PortalLeave(
            type_en=notify_format.type_label(row.leave_type, "en"),
            type_ar=notify_format.type_label(row.leave_type, "ar"),
            start_date=row.start_date,
            end_date=row.end_date,
            days=row.days,
            status=row.status,
        )
        for row in leave_service.list_for_employee(db, employee.id)[:50]
        if row.days > 0  # a return to duty is recorded beside the leaves with no days
    ]


def my_violations(db: Session, employee: Employee) -> list[PortalViolation]:
    """Type, date and deduction. The office's description may name other people."""
    return [
        PortalViolation(
            type_en=notify_format.type_labels(row.violation_type, "en"),
            type_ar=notify_format.type_labels(row.violation_type, "ar"),
            date=row.date,
            deduction_days=row.deduction_days,
            status=row.status,
        )
        for row in violation_service.list_for_employee(db, employee.id)[:50]
    ]


def my_attendance(db: Session, employee: Employee, month: str | None) -> PortalAttendance:
    today = datetime.now(_ZONE).date()
    first = today.replace(day=1)
    if month:
        try:
            first = date.fromisoformat(f"{month}-01")
        except ValueError:
            raise ValidationFailedError("PORTAL_MONTH", "Choose a month.") from None
    oldest = today.replace(day=1)
    for _ in range(_MONTHS_BACK):
        oldest = (oldest - timedelta(days=1)).replace(day=1)
    if first > today or first < oldest:
        raise ValidationFailedError("PORTAL_MONTH", "This month is not available here.")
    last = min(today, first.replace(day=monthrange(first.year, first.month)[1]))
    history = attendance_history_service.employee_punch_history(
        db,
        scope=WorkforceScope(
            entries=(WorkforceScopeEntry(scope_kind="self", employee_id=employee.id),)
        ),
        employee_id=employee.id,
        from_date=first,
        to_date=last,
        # Scans already in the database only: this page must never make the
        # attendance server do work.
        provider=None,
        zone=_ZONE,
    )
    days: list[PortalAttendanceDay] = []
    raw_days = history["days"]
    for day in raw_days if isinstance(raw_days, list) else []:
        start = day["first_seen_at"].astimezone(_ZONE)
        end = day["last_seen_at"].astimezone(_ZONE)
        days.append(
            PortalAttendanceDay(
                date=day["operational_date"],
                first_seen=start.strftime("%H:%M"),
                last_seen=end.strftime("%H:%M") if day["punch_count"] > 1 else None,
            )
        )
    return PortalAttendance(
        month=first.strftime("%Y-%m"), linked=bool(history["linked"]), days=days
    )


# ─── asking the office ───────────────────────────────────────────────────────


def _latin(raw: str) -> str:
    return "".join(str(int(ch)) if ch.isdecimal() else ch for ch in raw)


def _clean_iban(raw: str) -> str:
    iban = re.sub(r"\s", "", _latin(raw)).upper()
    # The two check digits catch a wrong or swapped digit before the salary goes there.
    if not _IBAN_RE.fullmatch(iban) or int(f"{iban[4:]}1014{iban[2:4]}") % 97 != 1:
        raise ValidationFailedError("PORTAL_IBAN", "This IBAN is not correct.")
    return iban


def _clean_field(field: Field, raw: str) -> str:
    value = raw.strip()
    failure = ValidationFailedError("PORTAL_FIELD", "Check what you wrote.", field=field.key)
    if field.kind == "iban":
        return _clean_iban(value)
    if field.kind == "date":
        try:
            return date.fromisoformat(value).isoformat()
        except ValueError:
            raise failure from None
    if field.kind == "number":
        value = _latin(value)
        if not re.fullmatch(r"[0-9]{1,7}", value) or int(value) == 0:
            raise failure
        return str(int(value))
    if (field.kind == "choice" and value not in field.options) or len(value) > (
        500 if field.kind == "note" else 120
    ):
        raise failure
    return value


def _clean_values(service: Service, values: dict[str, str]) -> dict[str, object]:
    fields = {field.key: field for field in service.fields}
    if values.keys() - fields.keys():
        raise ValidationFailedError("PORTAL_FIELD", "Check what you wrote.")
    for raw in values.values():
        _require_text(raw)
    details: dict[str, object] = {}
    for key, field in fields.items():
        if values.get(key, "").strip():
            details[key] = _clean_field(field, values[key])
        elif field.required:
            raise ValidationFailedError("PORTAL_FIELD", "Something is missing.", field=key)
    if service.key == "leave" and str(details["end_date"]) < str(details["start_date"]):
        raise ValidationFailedError("PORTAL_FIELD", "Check the dates.", field="end_date")
    return details


def _remove_named_files(names: list[str], request_id: int | None = None) -> None:
    folder = _files_folder()
    for name in names:
        path = folder / name
        try:
            path.unlink(missing_ok=True)
        except OSError:
            # A Windows preview can keep a file locked after the answer commits.
            log.warning("portal: deferred file removal for request %s", request_id)
            try:
                path.with_suffix(path.suffix + ".delete").touch()
            except OSError:
                log.exception("portal: could not queue file removal for request %s", request_id)


def _add_request(
    db: Session,
    session: PortalSession,
    kind: str,
    details: dict[str, object],
    files: dict[str, tuple[str, bytes]],
) -> PortalRequestRead:
    # The lock first: two quick taps must not both pass the checks below.
    begin_immediate_if_idle(db)
    session, employee = _locked_session(db, session)
    pending = [row for row in _pending(db, employee.id) if row.kind != "sign_in"]
    if len(pending) >= MAX_PENDING_REQUESTS:
        db.rollback()
        raise ConflictError(
            "PORTAL_TOO_MANY", "The office has not answered your earlier requests yet."
        )
    if any(row.kind == kind and row.details == details for row in pending):
        db.rollback()
        raise ConflictError("PORTAL_ALREADY_SENT", "You already sent this to the office.")
    now = utcnow()
    row = PortalRequest(
        employee_id=employee.id,
        kind=kind,
        details=details,
        status="pending",
        created_at=now,
        updated_at=now,
    )
    db.add(row)
    names: dict[str, str] = {}
    folder = _files_folder()
    written: list[str] = []
    try:
        folder.mkdir(parents=True, exist_ok=True)
        for key, (suffix, data) in files.items():
            filename = f"{secrets.token_hex(16)}{suffix}"
            written.append(filename)
            (folder / filename).write_bytes(data)
            names[key] = filename
        row.files = names
        db.commit()
    except Exception:
        db.rollback()
        if written:
            _remove_named_files(written)
        raise
    db.refresh(row)
    return _read(row)


def ask_for_service(
    db: Session,
    session: PortalSession,
    key: str,
    values: dict[str, str],
    lacking: list[str],
    files: dict[str, bytes],
) -> PortalRequestRead:
    service = SERVICES.get(key)
    if service is None:
        raise NotFoundError("PORTAL_SERVICE_NOT_FOUND", "Service not found")
    details = _clean_values(service, values)
    papers = {
        paper.key: paper
        for paper in service.papers
        if paper.only_if is None or details.get(paper.only_if[0]) == paper.only_if[1]
    }
    lacks = [name for name, paper in papers.items() if paper.may_lack and name in lacking]
    missing = [
        name
        for name, paper in papers.items()
        if paper.required and name not in files and name not in lacks
    ]
    if missing or files.keys() - papers.keys():
        raise ValidationFailedError("PORTAL_PAPER", "A paper is missing.", papers=missing)
    if lacks:
        details["lacks"] = lacks
    employee_id = session.employee_id
    return _add_request(
        db,
        session,
        key,
        details,
        {name: _render_isolated("file", data, employee_id) for name, data in files.items()},
    )


def ask_for_mobile(db: Session, session: PortalSession, raw: str) -> PortalRequestRead:
    _require_text(raw, "PORTAL_MOBILE", "This mobile number is not complete.")
    phone = normalize_phone(_latin(raw), default_cc=get_settings().sms_country_code)
    if phone is None or not 11 <= len(phone) <= 16:
        raise ValidationFailedError("PORTAL_MOBILE", "This mobile number is not complete.")
    return _add_request(db, session, "profile", {"field": "mobile", "value": phone}, {})


def ask_for_photo(db: Session, session: PortalSession, data: bytes) -> PortalRequestRead:
    """A new profile photo. The office's own photo stays until they accept this one."""
    cleaned = _render_isolated("photo", data, session.employee_id)
    return _add_request(db, session, "profile", {"field": "photo"}, {"photo": cleaned})


def my_photo(db: Session, employee: Employee) -> Path:
    path = photo_service.photo_path(db, employee.id)
    if path is None:
        raise NotFoundError("PORTAL_FILE_NOT_FOUND", "No photo")
    return path


def _render_lock(employee_id: str) -> threading.Lock:
    with _render_locks_guard:
        return _render_locks.setdefault(employee_id, threading.Lock())


def _render_upload_worker(conn: Connection, kind: str, data: bytes) -> None:
    """Keep only rendered pixels. A crash closes the pipe with no result."""
    with conn:
        try:
            if kind == "file" and b"%PDF-" in data[:1024]:
                conn.send((".pdf", _clean_pdf(data)))
            else:
                conn.send((".jpg", _clean_photo(data)))
        except ValidationFailedError as exc:
            conn.send((exc.code, exc.message))


def _start_render_process(kind: str, data: bytes) -> tuple[BaseProcess, Connection]:
    ctx = multiprocessing.get_context("spawn")
    parent, child = ctx.Pipe(duplex=False)
    process = ctx.Process(target=_render_upload_worker, args=(child, kind, data), daemon=True)
    try:
        process.start()
    except Exception:
        parent.close()
        child.close()
        raise
    child.close()
    return process, parent


def _render_isolated(
    kind: Literal["photo", "file"], data: bytes, employee_id: str
) -> tuple[str, bytes]:
    """Render one upload in a fresh process, one at a time per employee, with a hard limit."""
    if len(data) > MAX_FILE_BYTES:
        raise ValidationFailedError("PORTAL_FILE_BIG", "This file is too large.")
    lock = _render_lock(employee_id)
    if not lock.acquire(blocking=False):
        raise AppError(
            "RATE_LIMITED",
            "Another upload is still being checked. Try again in a moment.",
            http_status=429,
        )
    try:
        process, parent = _start_render_process(kind, data)
        try:
            if not parent.poll(_RENDER_SECONDS):
                raise ValidationFailedError("PORTAL_PHOTO", "This file cannot be read.")
            suffix, result = parent.recv()
        finally:
            parent.close()
            process.join(timeout=0.2)
            if process.is_alive():
                process.kill()
                process.join()
            process.close()
        if isinstance(result, str):
            raise ValidationFailedError(suffix, result)
        return suffix, result
    except (EOFError, OSError):
        raise ValidationFailedError("PORTAL_PHOTO", "This file cannot be read.") from None
    finally:
        lock.release()


def _clean_pdf(data: bytes) -> bytes:
    """Draw every page again as a picture and put those in a new PDF."""
    try:
        with pymupdf.open(stream=data, filetype="pdf") as source, pymupdf.open() as clean:
            if source.needs_pass:
                raise ValidationFailedError("PORTAL_PDF_LOCKED", "This PDF has a password.")
            if source.page_count > MAX_PDF_PAGES:
                raise ValidationFailedError("PORTAL_PDF_LONG", "This PDF has too many pages.")
            for page in source:
                width, height = page.rect.width, page.rect.height
                zoom = min(150 / 72, _LONGEST_SIDE / max(width, height))
                picture = page.get_pixmap(matrix=pymupdf.Matrix(zoom, zoom), alpha=False)
                # A4 length at most, whatever size the file claims to be.
                fit = min(1.0, 842 / max(width, height))
                sheet = clean.new_page(width=width * fit, height=height * fit)
                sheet.insert_image(sheet.rect, stream=picture.tobytes("jpeg", jpg_quality=80))
            return bytes(clean.tobytes(garbage=3, deflate=True))
    except _PDF_ERRORS:  # what PyMuPDF raises on a broken file
        raise ValidationFailedError("PORTAL_PHOTO", "This file cannot be read.") from None


def _clean_photo(data: bytes) -> bytes:
    try:
        image = Image.open(io.BytesIO(data), formats=("JPEG", "PNG", "WEBP"))
        if image.width * image.height > _MAX_PHOTO_PIXELS:
            raise ValidationFailedError("PORTAL_PHOTO", "Take the photo again.")
        clean = ImageOps.exif_transpose(image).convert("RGB")
    except (UnidentifiedImageError, OSError, ValueError, Image.DecompressionBombError):
        raise ValidationFailedError("PORTAL_PHOTO", "Take the photo again.") from None
    clean.thumbnail((_LONGEST_SIDE, _LONGEST_SIDE))
    out = io.BytesIO()
    clean.save(out, "JPEG", quality=85)
    return out.getvalue()


def send_document(
    db: Session,
    session: PortalSession,
    doc_type: PortalDocType,
    expiry: date,
    raw_number: str,
    data: bytes,
) -> PortalRequestRead:
    if expiry <= datetime.now(_ZONE).date():
        raise ValidationFailedError("PORTAL_EXPIRY", "The new expiry date must be in the future.")
    if doc_type == "passport":
        _require_text(raw_number, "PORTAL_PASSPORT_NUMBER", "Check the passport number.")
    else:
        _require_text(raw_number, "PORTAL_ID_NUMBER", "Check the Emirates ID number.")
    employee = db.get(Employee, session.employee_id)
    if employee is None:
        raise AppError("PORTAL_SIGN_IN", "Sign in again.", http_status=401)
    details: dict[str, object] = {"field": doc_type, "expiry_date": expiry.isoformat()}
    # A renewed passport has a new number. An Emirates ID number never changes, so it is
    # asked for only when the office does not have it.
    if doc_type == "passport":
        number = re.sub(r"[\s-]", "", _latin(raw_number)).upper()
        if not _PASSPORT_RE.fullmatch(number):
            raise ValidationFailedError("PORTAL_PASSPORT_NUMBER", "Check the passport number.")
        details["number"] = number
    elif _emirates_id(employee) is None:
        digits = _valid_emirates_id(raw_number)
        if digits is None:
            raise ValidationFailedError("PORTAL_ID_NUMBER", "Check the Emirates ID number.")
        details["number"] = f"{digits[:3]}-{digits[3:7]}-{digits[7:14]}-{digits[14]}"
    return _add_request(
        db,
        session,
        "profile",
        details,
        {doc_type: _render_isolated("file", data, session.employee_id)},
    )


def _read(row: PortalRequest) -> PortalRequestRead:
    details = dict(row.details or {})
    # The comparison number belongs only on the waiting phone and the office screen.
    details.pop("match", None)
    if details.pop("number", None) and details.get("field") == "passport":
        details["number"] = _hint(str((row.details or {})["number"]))
    for key in ("value", "iban"):
        if key in details:
            details[key] = _hint(str(details[key] or ""))
    return PortalRequestRead(
        id=row.id,
        kind=row.kind,
        details={_safe_text(k): _safe_json(v) for k, v in details.items()},
        status=row.status,
        decline_reason=(_safe_text(row.decline_reason) if row.decline_reason is not None else None),
        created_at=row.created_at,
        handled_at=row.handled_at,
    )


def my_requests(db: Session, employee: Employee) -> list[PortalRequestRead]:
    rows = db.scalars(
        select(PortalRequest)
        .where(PortalRequest.employee_id == employee.id)
        .order_by(PortalRequest.id.desc())
        .limit(20)
    )
    return [_read(row) for row in rows]


# ─── the office side ─────────────────────────────────────────────────────────


def _needs_identity(row: PortalRequest) -> bool:
    """Where the salary or the sign-in codes go: first be sure who is asking."""
    return row.kind == "salary_transfer" or (
        row.kind == "profile" and row.details.get("field") == "mobile"
    )


def _is_photo(row: PortalRequest) -> bool:
    return row.kind == "profile" and row.details.get("field") == "photo"


def _staff_read(db: Session, row: PortalRequest) -> PortalRequestStaffRead:
    employee = db.get(Employee, row.employee_id)
    handler = db.get(User, row.handled_by_user_id) if row.handled_by_user_id else None
    # Staff ask the employee for the comparison number; it is never shown here.
    return PortalRequestStaffRead(
        id=row.id,
        kind=row.kind,
        details={_safe_text(k): _safe_json(v) for k, v in row.details.items() if k != "match"},
        status=row.status,
        decline_reason=(_safe_text(row.decline_reason) if row.decline_reason is not None else None),
        created_at=row.created_at,
        handled_at=row.handled_at,
        employee_id=row.employee_id,
        employee_name_en=(
            _safe_text(employee.name_en) if employee else _safe_text(row.employee_id)
        ),
        employee_name_ar=(
            _safe_text(employee.name_ar) if employee and employee.name_ar is not None else None
        ),
        files=[
            PortalFile(key=_safe_text(str(key)), is_pdf=str(name).endswith(".pdf"))
            for key, name in (row.files or {}).items()
        ],
        needs_identity=_needs_identity(row),
        call_mobile=_phone(employee)
        if employee and (_needs_identity(row) or row.kind == "sign_in")
        else None,
        current_photo_version=photo_service.get_photo_version(db, row.employee_id)
        if _is_photo(row)
        else None,
        handled_by_name=(handler.display_name or handler.email) if handler else None,
    )


def pending_count(db: Session) -> int:
    return (
        db.scalar(
            select(func.count()).select_from(PortalRequest).where(PortalRequest.status == "pending")
        )
        or 0
    )


def waiting_phones(db: Session) -> list[tuple[int, Employee]]:
    """Phones that wait for the office's approval, newest first: request id and employee."""
    rows = db.execute(
        select(PortalRequest.id, Employee)
        .join(Employee, Employee.id == PortalRequest.employee_id)
        .where(PortalRequest.kind == "sign_in", PortalRequest.status == "pending")
        .order_by(PortalRequest.id.desc())
    )
    return [(request_id, employee) for request_id, employee in rows]


def list_requests(db: Session, status: str | None, page: int) -> PortalRequestList:
    page_size = 100
    stmt = select(PortalRequest).order_by(
        PortalRequest.status != "pending", PortalRequest.id.desc()
    )
    if status is not None:
        stmt = stmt.where(PortalRequest.status == status)
    rows = iter(db.scalars(stmt.offset((page - 1) * page_size).limit(page_size + 1)))
    items = [_staff_read(db, row) for row in islice(rows, page_size)]
    return PortalRequestList(items=items, next_page=page + 1 if next(rows, None) else None)


def _files_folder() -> Path:
    return get_settings().data_dir / "portal_files"


def request_file(db: Session, request_id: int, key: str) -> tuple[Path, str]:
    """The file and its media type."""
    row = db.get(PortalRequest, request_id)
    name = (row.files or {}).get(key) if row is not None else None
    path = _files_folder() / name if name else None
    if path is None or not path.is_file():
        raise NotFoundError("PORTAL_FILE_NOT_FOUND", "File not found")
    return path, _FILE_TYPES[path.suffix]


def _claim(db: Session, user: User, request_id: int, status: str) -> PortalRequest:
    begin_immediate_if_idle(db)
    row = db.get(PortalRequest, request_id, populate_existing=True)
    if row is None:
        db.rollback()
        raise NotFoundError("PORTAL_REQUEST_NOT_FOUND", "Request not found")
    if row.status != "pending":
        db.rollback()
        raise ConflictError("PORTAL_REQUEST_HANDLED", "This request was already answered.")
    now = utcnow()
    row.status = status
    row.handled_by_user_id = user.id
    row.handled_at = now
    row.updated_at = now
    _audit(
        db,
        actor=user.email,
        action=f"portal.request.{status}",
        employee_id=row.employee_id,
        request_id=row.id,
        kind=row.kind,
        field=row.details.get("field"),
    )
    return row


def _record_change(row: PortalRequest) -> EmployeeUpdate | None:
    """What accepting this saves in the employee's record."""
    if row.kind == "salary_transfer":
        return EmployeeUpdate(iban=str(row.details["iban"]))
    if row.kind != "profile":
        return None
    field = str(row.details["field"])
    if field == "mobile":
        return EmployeeUpdate(contact=str(row.details["value"]))
    changes: dict[str, object] = {
        f"{field}_expiry": date.fromisoformat(str(row.details["expiry_date"]))
    }
    if row.details.get("number"):
        changes[f"{field}_no"] = str(row.details["number"])
    return EmployeeUpdate.model_validate(changes)


def _is_vault_document(row: PortalRequest) -> bool:
    return row.kind == "profile" and row.details.get("field") in ("uae_id", "passport")


def _require_capability(db: Session, user: User, capability: str) -> None:
    if not perm_service.has_capability(db, user, capability):
        raise AppError(
            "FORBIDDEN",
            f"Missing capability: {capability}",
            http_status=403,
            details={"capability": capability},
        )


def _match_ok(row: PortalRequest, raw: str | None) -> bool:
    stored = str((row.details or {}).get("match", ""))
    if len(stored) != ID_DIGITS or not stored.isascii() or not stored.isdigit():
        return False
    if not isinstance(raw, str):
        return False
    try:
        raw.encode("utf-8")
    except UnicodeEncodeError:
        return False
    entered = _digits(raw)
    return len(entered) == ID_DIGITS and secrets.compare_digest(stored, entered)


def accept_request(
    db: Session,
    user: User,
    request_id: int,
    *,
    identity_checked: bool,
    match: str | None = None,
) -> PortalRequestStaffRead:
    """Save what changes the record. The office form does the rest, with the papers sent here."""
    pre = db.get(PortalRequest, request_id)
    if pre is None:
        raise NotFoundError("PORTAL_REQUEST_NOT_FOUND", "Request not found")
    if pre.kind in ("profile", "salary_transfer"):
        _require_capability(db, user, "employees.edit")
    if _is_vault_document(pre):
        _require_capability(db, user, "employees.vault.manage")
    row = _claim(db, user, request_id, "accepted")
    if row.kind == "sign_in" and not _match_ok(row, match):
        db.rollback()
        raise ValidationFailedError("PORTAL_MATCH", "The number does not match.")
    if _needs_identity(row) and not identity_checked:
        db.rollback()
        raise ValidationFailedError(
            "PORTAL_IDENTITY_FIRST",
            "Call the mobile already on file, or see the employee with their Emirates ID, first.",
        )
    if row.kind == "sign_in":
        _close_other_phones(db, row)
    patch = None if _is_photo(row) else _record_change(row)
    if patch is None and not _is_photo(row):
        db.commit()
        return _staff_read(db, row)
    if patch is None:
        source = _files_folder() / row.files["photo"]
        try:
            data = source.read_bytes()
        except OSError:
            db.rollback()
            raise NotFoundError("PORTAL_FILE_NOT_FOUND", "File not found") from None
        # Replaces the photo everywhere, and saves the claim with it.
        photo_service.save_photo(db, row.employee_id, source.name, data)
        _drop_files(db, row)
        return _staff_read(db, row)
    employee = db.get(Employee, row.employee_id)
    old_phone = _phone(employee) if employee is not None else None
    # Saves the claim and the change together.
    employee_service.update_employee(db, row.employee_id, patch, actor_user_id=user.id)
    if _needs_identity(row) and employee is not None and old_phone is not None:
        # To the old number: a thief would have asked for a new one.
        what_en, what_ar = (
            ("mobile number", "رقم جوالك")
            if row.kind == "profile"
            else ("bank account", "حسابك البنكي")
        )
        _tell(
            old_phone,
            f"The office changed your {what_en}. If you did not ask for this, call the office now."
            if _lang(employee) == "en"
            else f"غيّر المكتب {what_ar}. إذا لم تطلب ذلك، اتصل بالمكتب الآن.",
        )
    if row.kind == "profile" and row.files:
        try:
            for key, name in row.files.items():
                source = _files_folder() / name
                vault_service.import_bytes(
                    db,
                    employee_id=row.employee_id,
                    kind=key,
                    filename=f"{key}-{row.details['expiry_date']}{source.suffix}",
                    data=source.read_bytes(),
                )
            _drop_files(db, row)
        except (OSError, AppError):
            # The date is saved and the file stays on the request, where the office still sees it.
            log.exception("portal: filing the document of request %s failed", request_id)
            db.rollback()
    return _staff_read(db, row)


def _drop_files(db: Session, row: PortalRequest) -> None:
    names = list((row.files or {}).values())
    row.files = {}
    db.commit()
    _remove_named_files(names, row.id)


def cleanup_request_files() -> None:
    """Remove deferred removals and old files no request names. Never a named file."""
    from app.db import session as session_mod

    try:
        with session_mod.SessionLocal() as db:
            referenced: set[str] = set()
            for files in db.scalars(select(PortalRequest.files)):
                if isinstance(files, dict):
                    referenced.update(str(name) for name in files.values() if name)
    except Exception:
        log.exception("portal: could not read request files to clean")
        return
    folder = _files_folder()
    if not folder.is_dir():
        return
    now = time.time()
    for path in folder.iterdir():
        name = path.name
        marker = name.endswith(".delete")
        base_name = name[:-7] if marker else name
        if not re.fullmatch(r"[0-9a-f]{32}[.](jpg|pdf)", base_name):
            continue
        if base_name in referenced:
            continue
        try:
            if not marker and now - path.stat().st_mtime < _ORPHAN_FILE_AGE_SECONDS:
                continue
            (folder / base_name).unlink(missing_ok=True)
            if marker:
                path.unlink(missing_ok=True)
        except OSError:
            log.warning("portal: a file removal is still blocked: %s", name)


def decline_request(
    db: Session, user: User, request_id: int, reason: str
) -> PortalRequestStaffRead:
    text = _require_text(
        reason, "PORTAL_DECLINE_REASON", "Write a reason for the employee."
    ).strip()
    if not text:
        raise ValidationFailedError("PORTAL_DECLINE_REASON", "Write a reason for the employee.")
    row = _claim(db, user, request_id, "declined")
    row.decline_reason = text
    _drop_files(db, row)
    return _staff_read(db, row)


def link() -> PortalLinkOut:
    return PortalLinkOut(url=page_url(), can_send=get_settings().openwa_enabled)


def readiness(db: Session) -> PortalReadiness:
    """Who can sign in from what is on file. WhatsApp itself is only checked at sign-in."""
    staff = db.scalars(
        select(Employee).where(Employee.status.in_(WORKING_STATUSES)).order_by(Employee.id)
    ).all()
    no_mobile = {row.id for row in staff if _phone(row) is None}
    no_id = {row.id for row in staff if _emirates_id(row) is None}
    return PortalReadiness(
        staff=len(staff),
        ready=len(staff) - len(no_mobile & no_id),
        cannot=sorted(no_mobile & no_id),
        id_only=sorted(no_mobile - no_id),
        code_only=sorted(no_id - no_mobile),
    )


def revoke_access(db: Session, user: User, employee_id: str) -> None:
    """Sign one employee out of every phone and cancel every saved sign-in and unused code."""
    try:
        _require_text(employee_id, "EMPLOYEE_NOT_FOUND", "Employee not found")
    except ValidationFailedError:
        raise NotFoundError("EMPLOYEE_NOT_FOUND", "Employee not found") from None
    target = _number(employee_id)
    begin_immediate_if_idle(db)
    employee = db.get(Employee, target, populate_existing=True) if target else None
    if employee is None:
        db.rollback()
        raise NotFoundError("EMPLOYEE_NOT_FOUND", "Employee not found")
    _close_all_access(db, employee.id, utcnow())
    _audit(
        db,
        actor=user.email,
        action="portal.access.revoke",
        employee_id=employee.id,
    )
    db.commit()


def send_link(db: Session, user: User, employee_id: str) -> None:
    """Send the page's address to one employee. It opens nothing by itself."""
    url = page_url()
    if url is None or not get_settings().openwa_enabled:
        raise AppError("PORTAL_UNAVAILABLE", "The link cannot be sent now.", http_status=503)
    try:
        _require_text(employee_id, "EMPLOYEE_NOT_FOUND", "Employee not found")
    except ValidationFailedError:
        raise NotFoundError("EMPLOYEE_NOT_FOUND", "Employee not found") from None
    employee = db.get(Employee, _number(employee_id))
    if employee is None or employee.status not in WORKING_STATUSES:
        raise NotFoundError("EMPLOYEE_NOT_FOUND", "Employee not found")
    phone = _phone(employee)
    if phone is None:
        raise ValidationFailedError("PORTAL_NO_MOBILE", "This employee has no mobile number.")
    text = (
        f"See your leave, attendance and documents, and ask the office for what you need:\n"
        f"{url}\nYour employee number is {employee.id}."
        if _lang(employee) == "en"
        else f"اطلع على إجازاتك وحضورك ووثائقك، واطلب من المكتب ما تحتاجه:\n"
        f"{url}\nرقمك الوظيفي: {employee.id}."
    )
    db.commit()
    result = openwa_client.send(phone, text)
    if result.unknown:
        raise AppError("PORTAL_SEND_UNKNOWN", "The message may have arrived.", http_status=502)
    if result.not_registered and openwa_client.is_registered(phone) is False:
        raise ValidationFailedError("PORTAL_NO_WHATSAPP", "This number is not on WhatsApp.")
    if not result.ok:
        raise AppError("PORTAL_NOT_SENT", "The message could not be sent.", http_status=502)
    _audit(db, actor=user.email, action="portal.link.send", employee_id=employee.id)
    db.commit()


__all__ = [
    "CODE_MINUTES",
    "RESEND_SECONDS",
    "accept_request",
    "announce_sign_in",
    "ask_for_mobile",
    "ask_for_photo",
    "ask_for_service",
    "check_code",
    "cleanup_request_files",
    "close_session",
    "decline_request",
    "device_label",
    "issue_code",
    "issue_code_in_background",
    "link",
    "list_phones",
    "list_requests",
    "me",
    "my_attendance",
    "my_leaves",
    "my_photo",
    "my_requests",
    "my_violations",
    "new_phone_token",
    "page_url",
    "pending_count",
    "phone_setup_options",
    "readiness",
    "remove_phone",
    "request_file",
    "require_available",
    "revoke_access",
    "send_document",
    "send_link",
    "session_from_token",
    "set_up_phone",
    "sign_in",
    "sign_in_way",
    "sign_in_with_id",
    "unlock",
    "unlock_options",
    "waiting_phones",
]
