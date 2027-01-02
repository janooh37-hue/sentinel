"""Multi-user authentication endpoints.

POST /auth/register                  → request access (or bootstrap the first admin)
POST /auth/login                      → verify + set the gssg_session cookie
POST /auth/logout                     → revoke session + clear cookie
GET  /auth/me                         → the signed-in user (401 if not signed in)
POST /auth/verify-password            → re-auth for the lock screen
POST /auth/complete-password-setup    → replace an admin-issued temporary password

Admin (require_admin):
GET   /auth/users
POST  /auth/users                        (create; returns a one-time temporary password)
POST  /auth/users/{id}/approve
POST  /auth/users/{id}/reset-password
PATCH /auth/users/{id}/role
PATCH /auth/users/{id}/link
PATCH /auth/users/{id}/line-manager
POST  /auth/users/{id}/disable | /unlock
POST  /auth/users/{id}/default-manager

Admin or manager (require_admin_or_manager):
GET /auth/secret-clearance
PUT /auth/users/{id}/secret-clearance
"""

from __future__ import annotations

from typing import Annotated, Literal

from fastapi import APIRouter, Depends, File, Request, Response, UploadFile, status
from pydantic import BaseModel
from sqlalchemy.orm import Session

from app.api.deps import COOKIE_NAME, get_current_user, require_admin, require_admin_or_manager
from app.api.errors import AppError
from app.config import get_settings
from app.core import ratelimit
from app.core.record_lock import record_lock
from app.core.roles import ADMIN_ROLE
from app.core.scoped_roles import scoped_role
from app.db.models import User
from app.db.session import get_db
from app.schemas.auth import (
    AdminUserCreateRequest,
    AdminUserCreateResult,
    AdminUserRead,
    ApproveRequest,
    AuditEntryRead,
    CapabilityRead,
    CompletePasswordSetupRequest,
    DefaultManagerRequest,
    LockLayoutRequest,
    LockTimerRequest,
    LoginRequest,
    LogoutRequest,
    PlaceOfWorkRead,
    RegisterRequest,
    RegisterResult,
    RejectRequest,
    ResetPasswordRequest,
    RolePermissionRead,
    SessionUser,
    SetEmployeePlacesRequest,
    SetLineManagerRequest,
    SetPermissionBulkRequest,
    SetPermissionRequest,
    SetRoleRequest,
    SetUserEmployeeLinkRequest,
    UserPermissionRead,
    VerifyPasswordRequest,
)
from app.services import (
    auth_service,
    book_send_service,
    book_service,
    capability_catalog_service,
    employee_place_service,
    perm_service,
    user_signature_service,
)


class SecretClearanceRead(BaseModel):
    user_id: int
    name: str
    name_ar: str | None
    g_number: str | None
    role: str
    cleared: bool
    locked: bool


class SecretClearanceUpdate(BaseModel):
    enabled: bool


router = APIRouter(prefix="/auth", tags=["auth"])

_MAX_AGE = int(auth_service.SESSION_TTL.total_seconds())


def _actor(admin: User) -> str:
    """Human-readable actor label for the audit log."""
    return admin.display_name or admin.email


def _set_session_cookie(response: Response, token: str) -> None:
    # Secure is gated on settings so LAN-HTTP dev works (False by default)
    # while production-HTTPS (Caddy terminator) flips it on via
    # GSSG_SECURE_COOKIES=1 in the service environment.
    response.set_cookie(
        COOKIE_NAME,
        token,
        max_age=_MAX_AGE,
        httponly=True,
        samesite="lax",
        secure=get_settings().secure_cookies,
        path="/",
    )


@router.post("/register", response_model=RegisterResult)
def register(
    payload: RegisterRequest,
    request: Request,
    response: Response,
    db: Annotated[Session, Depends(get_db)],
) -> RegisterResult:
    # Throttle anonymous account creation (internet-reachable via gssg.app):
    # every attempt costs a password hash, and unbounded signups would flood
    # the pending-approval queue — companion to the login limiter (AUTH-03).
    ratelimit.enforce(ratelimit.register_limiter, request)
    user, is_first = auth_service.register(
        db,
        email=payload.email,
        password=payload.password,
        g_number=payload.g_number,
        display_name=payload.display_name,
    )
    if is_first:
        token = auth_service.start_session(db, user)
        _set_session_cookie(response, token)
        return RegisterResult(
            status="active",
            is_first=True,
            user=auth_service.to_session_user(db, user),
        )
    return RegisterResult(status="pending", is_first=False, user=None)


@router.post("/login", response_model=SessionUser)
def login(
    payload: LoginRequest,
    request: Request,
    response: Response,
    db: Annotated[Session, Depends(get_db)],
) -> SessionUser:
    # Global per-IP throttle so credential-stuffing / enumeration spray can't
    # hammer login at full speed (the per-account lockout doesn't cover spray
    # across many accounts) — AUTH-03.
    ratelimit.enforce(ratelimit.login_limiter, request)
    user = auth_service.authenticate(db, payload.email, payload.password)
    token = auth_service.start_session(db, user, user_agent=request.headers.get("user-agent"))
    _set_session_cookie(response, token)
    response.headers["Cache-Control"] = "no-store"
    return auth_service.to_session_user(db, user, raw_token=token)


@router.post("/logout", status_code=status.HTTP_204_NO_CONTENT)
def logout(
    request: Request,
    db: Annotated[Session, Depends(get_db)],
    payload: LogoutRequest | None = None,
) -> Response:
    token = request.cookies.get(COOKIE_NAME)
    if token:
        auth_service.revoke_session(db, token, payload)
    resp = Response(status_code=status.HTTP_204_NO_CONTENT)
    resp.delete_cookie(COOKIE_NAME, path="/")
    return resp


@router.get("/me", response_model=SessionUser)
def me(
    request: Request,
    response: Response,
    user: Annotated[User, Depends(get_current_user)],
    db: Annotated[Session, Depends(get_db)],
) -> SessionUser:
    response.headers["Cache-Control"] = "no-store"
    return auth_service.to_session_user(db, user, raw_token=request.cookies.get(COOKIE_NAME))


@router.post("/verify-password", status_code=status.HTTP_204_NO_CONTENT)
def verify_password(
    payload: VerifyPasswordRequest,
    user: Annotated[User, Depends(get_current_user)],
    db: Annotated[Session, Depends(get_db)],
) -> Response:
    """Re-auth the signed-in user (lock-screen unlock).

    Routes through the shared failed-attempt counter + lockout so the lock
    screen can't bypass the login lockout.
    """
    auth_service.verify_password_for(db, user, payload.password)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/complete-password-setup", status_code=status.HTTP_204_NO_CONTENT)
def complete_password_setup(
    payload: CompletePasswordSetupRequest,
    request: Request,
    response: Response,
    db: Annotated[Session, Depends(get_db)],
) -> Response:
    """Replace an admin-issued temporary password before first sign-in.

    Public (no session yet) — shares the login rate-limit budget. Does not
    set a cookie; the frontend performs a normal login afterward.
    """
    ratelimit.enforce(ratelimit.login_limiter, request)
    auth_service.complete_password_setup(
        db,
        email=payload.email,
        temporary_password=payload.temporary_password,
        new_password=payload.new_password,
    )
    response.headers["Cache-Control"] = "no-store"
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/me/signature", response_model=SessionUser)
def upload_my_signature(
    user: Annotated[User, Depends(get_current_user)],
    db: Annotated[Session, Depends(get_db)],
    file: Annotated[UploadFile, File()],
) -> SessionUser:
    data = file.file.read()
    with record_lock("user", user.id):
        user_signature_service.save_signature(db, user, file.filename or "sig.png", data)
        return auth_service.to_session_user(db, user)


@router.delete("/me/signature", status_code=status.HTTP_204_NO_CONTENT)
def delete_my_signature(
    user: Annotated[User, Depends(get_current_user)],
    db: Annotated[Session, Depends(get_db)],
) -> Response:
    user_signature_service.clear_signature(db, user)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.patch("/me/lock-timer", response_model=SessionUser)
def set_my_lock_timer(
    body: LockTimerRequest,
    user: Annotated[User, Depends(get_current_user)],
    db: Annotated[Session, Depends(get_db)],
) -> SessionUser:
    """Set the signed-in user's per-account lock-screen idle timeout."""

    updated = auth_service.set_lock_timer(db, user, body.idle_lock_seconds)
    return auth_service.to_session_user(db, updated)


@router.patch("/me/lock-layout", response_model=SessionUser)
def set_my_lock_layout(
    body: LockLayoutRequest,
    user: Annotated[User, Depends(get_current_user)],
    db: Annotated[Session, Depends(get_db)],
) -> SessionUser:
    """Set the signed-in user's per-account lock-screen layout."""

    updated = auth_service.set_lock_layout(db, user, body.lock_layout)
    return auth_service.to_session_user(db, updated)


@router.get("/me/capabilities", response_model=list[str])
def my_capabilities(
    user: Annotated[User, Depends(get_current_user)],
    db: Annotated[Session, Depends(get_db)],
) -> list[str]:
    """The signed-in user's own effective capabilities — drives the UI gates.

    ``books.author`` is included when ``books.create`` brings it
    (``book_service.may_author``), so the UI need not know who was denied it."""
    caps = perm_service.effective_caps(db, user)
    if "books.create" in caps and book_service.may_author(db, user):
        caps.add("books.author")
    return sorted(caps)


# ─── Admin user management ──────────────────────────────────────────────────────


@router.get("/users", response_model=list[AdminUserRead])
def list_users(
    _admin: Annotated[User, Depends(require_admin)],
    db: Annotated[Session, Depends(get_db)],
) -> list[AdminUserRead]:
    return auth_service.list_users(db)


@router.post(
    "/users",
    response_model=AdminUserCreateResult,
    status_code=status.HTTP_201_CREATED,
)
def create_user(
    body: AdminUserCreateRequest,
    admin: Annotated[User, Depends(require_admin)],
    db: Annotated[Session, Depends(get_db)],
    response: Response,
) -> AdminUserCreateResult:
    """Admin-issued account. Response carries the one-time temporary
    password — it is never retained or shown again after this call."""
    user, temporary_password = auth_service.create_user(
        db,
        email=body.email,
        employee_id=body.employee_id,
        role=body.role,
        display_name=body.display_name,
        permissions=[(item.capability, item.effect) for item in body.permissions],
        employee_places=body.employee_places,
        actor=_actor(admin),
    )
    response.headers["Cache-Control"] = "no-store"
    return AdminUserCreateResult(
        user=auth_service.admin_read(db, user), temporary_password=temporary_password
    )


@router.get("/audit", response_model=list[AuditEntryRead])
def list_audit(
    _admin: Annotated[User, Depends(require_admin)],
    db: Annotated[Session, Depends(get_db)],
    limit: int = 50,
) -> list[AuditEntryRead]:
    return auth_service.list_audit(db, limit=min(max(limit, 1), 200))


@router.post("/users/{user_id}/approve", response_model=AdminUserRead)
def approve_user(
    user_id: int,
    body: ApproveRequest,
    admin: Annotated[User, Depends(require_admin)],
    db: Annotated[Session, Depends(get_db)],
) -> AdminUserRead:
    user = auth_service.approve_user(
        db,
        user_id,
        role=body.role,
        employee_id=body.employee_id,
        permissions=(
            None
            if body.permissions is None
            else [(item.capability, item.effect) for item in body.permissions]
        ),
        employee_places=body.employee_places,
        actor=_actor(admin),
    )
    return auth_service.admin_read(db, user)


@router.post("/users/{user_id}/reject", response_model=AdminUserRead)
def reject_user(
    user_id: int,
    body: RejectRequest,
    admin: Annotated[User, Depends(require_admin)],
    db: Annotated[Session, Depends(get_db)],
) -> AdminUserRead:
    user = auth_service.reject_user(db, user_id, reason=body.reason, actor=_actor(admin))
    return auth_service.admin_read(db, user)


@router.post("/users/{user_id}/reset-password", response_model=AdminUserRead)
def reset_password(
    user_id: int,
    body: ResetPasswordRequest,
    admin: Annotated[User, Depends(require_admin)],
    db: Annotated[Session, Depends(get_db)],
) -> AdminUserRead:
    user = auth_service.reset_password(db, user_id, body.password, actor=_actor(admin))
    return auth_service.admin_read(db, user)


@router.patch("/users/{user_id}/role", response_model=AdminUserRead)
def set_role(
    user_id: int,
    body: SetRoleRequest,
    admin: Annotated[User, Depends(require_admin)],
    db: Annotated[Session, Depends(get_db)],
) -> AdminUserRead:
    user = auth_service.set_role(db, user_id, body.role, actor=_actor(admin))
    return auth_service.admin_read(db, user)


@router.patch("/users/{user_id}/link", response_model=AdminUserRead)
def set_user_link(
    user_id: int,
    body: SetUserEmployeeLinkRequest,
    admin: Annotated[User, Depends(require_admin)],
    db: Annotated[Session, Depends(get_db)],
) -> AdminUserRead:
    """Administrator-reviewed assignment or clearing of an account's employee identity."""
    user = auth_service.set_user_employee_link(
        db, user_id, employee_id=body.employee_id, actor=_actor(admin)
    )
    return auth_service.admin_read(db, user)


@router.patch("/users/{user_id}/line-manager", response_model=AdminUserRead)
def set_line_manager(
    user_id: int,
    body: SetLineManagerRequest,
    admin: Annotated[User, Depends(require_admin)],
    db: Annotated[Session, Depends(get_db)],
) -> AdminUserRead:
    """Set or clear the approving account a fleet reporter's papers route to."""
    user = auth_service.set_line_manager(
        db, user_id, body.line_manager_user_id, actor=_actor(admin)
    )
    return auth_service.admin_read(db, user)


@router.post("/users/{user_id}/disable", response_model=AdminUserRead)
def disable_user(
    user_id: int,
    admin: Annotated[User, Depends(require_admin)],
    db: Annotated[Session, Depends(get_db)],
) -> AdminUserRead:
    user = auth_service.set_status(db, user_id, "disabled", actor=_actor(admin))
    return auth_service.admin_read(db, user)


@router.post("/users/{user_id}/unlock", response_model=AdminUserRead)
def unlock_user(
    user_id: int,
    admin: Annotated[User, Depends(require_admin)],
    db: Annotated[Session, Depends(get_db)],
) -> AdminUserRead:
    user = auth_service.set_status(db, user_id, "active", actor=_actor(admin))
    return auth_service.admin_read(db, user)


@router.post("/users/{user_id}/default-manager", response_model=AdminUserRead)
def set_default_manager(
    user_id: int,
    body: DefaultManagerRequest,
    admin: Annotated[User, Depends(require_admin)],
    db: Annotated[Session, Depends(get_db)],
) -> AdminUserRead:
    """Set/clear the single default manager — in_app forms auto-submit to them.

    Eligibility (when enabling): active + ``books.approve`` + uploaded
    signature, else 422 ``NOT_ELIGIBLE``. Any previous holder is cleared in
    the same transaction (single-holder invariant).
    """
    user = auth_service.set_default_manager(db, user_id, enabled=body.enabled, actor=_actor(admin))
    return auth_service.admin_read(db, user)


# ─── Permission matrix (admin) ───────────────────────────────────────────────


@router.get("/capabilities", response_model=list[CapabilityRead])
def list_capabilities(
    _user: Annotated[User, Depends(get_current_user)],
    db: Annotated[Session, Depends(get_db)],
) -> list[CapabilityRead]:
    """The bilingual catalog, available to every signed-in user."""
    return [
        CapabilityRead(
            id=entry.id,
            domain=entry.domain,
            label_en=entry.label_en,
            label_ar=entry.label_ar,
            description_en=entry.description_en,
            description_ar=entry.description_ar,
            sensitive=entry.sensitive,
            requestable=entry.requestable,
            default_roles=list(entry.default_roles),
            label=entry.label_en,
            description=entry.description_en,
        )
        for entry in capability_catalog_service.list_catalog(db)
    ]


@router.get("/secret-clearance", response_model=list[SecretClearanceRead])
def list_secret_clearance(
    _user: Annotated[User, Depends(require_admin_or_manager)],
    db: Annotated[Session, Depends(get_db)],
) -> list[SecretClearanceRead]:
    return [
        SecretClearanceRead(
            user_id=entry.user.id,
            name=entry.name,
            name_ar=entry.name_ar,
            g_number=entry.g_number,
            role=entry.user.role,
            cleared=True if entry.user.role == ADMIN_ROLE else entry.cleared,
            locked=entry.user.role == ADMIN_ROLE,
        )
        for entry in book_send_service.user_directory(db)
    ]


@router.put("/users/{user_id}/secret-clearance", status_code=status.HTTP_204_NO_CONTENT)
def set_secret_clearance(
    user_id: int,
    body: SecretClearanceUpdate,
    user: Annotated[User, Depends(require_admin_or_manager)],
    db: Annotated[Session, Depends(get_db)],
) -> Response:
    target = auth_service.require_user(db, user_id)
    if target.role == ADMIN_ROLE:
        raise AppError("CLEARANCE_LOCKED", "Admin clearance cannot be changed.", http_status=409)
    effect = "grant" if body.enabled else None
    perm_service.set_user_override(db, target.id, "books.secret", effect, actor=user, commit=False)
    auth_service.audit_permission_change(
        db, actor=_actor(user), user=target, capability="books.secret", effect=effect
    )
    perm_service.commit_overrides(db, target.id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


def _role_ceiling(role: str) -> list[str] | None:
    scoped = scoped_role(role)
    return sorted(scoped.ceiling) if scoped is not None else None


def _permission_read(db: Session, user: User) -> UserPermissionRead:
    return UserPermissionRead(
        user_id=user.id,
        role=user.role,
        is_admin=user.role == ADMIN_ROLE,
        effective=sorted(perm_service.effective_caps(db, user)),
        role_defaults=sorted(perm_service.role_default_caps_with_dynamic(db, user.role)),
        overrides=perm_service.get_user_overrides(db, user.id),
        temporary=sorted(perm_service.temporary_grants(db, user.id)),
        ceiling=_role_ceiling(user.role),
    )


@router.get("/roles/{role}/permissions", response_model=RolePermissionRead)
def get_role_permissions(
    role: Literal[
        "operator", "manager", "admin", "inmate_reporter", "fleet_reporter", "correspondent"
    ],
    _admin: Annotated[User, Depends(require_admin)],
    db: Annotated[Session, Depends(get_db)],
) -> RolePermissionRead:
    """What the role starts with, so access can be set before the account exists."""
    return RolePermissionRead(
        role=role,
        role_defaults=sorted(perm_service.role_default_caps_with_dynamic(db, role)),
        ceiling=_role_ceiling(role),
    )


@router.get("/users/{user_id}/permissions", response_model=UserPermissionRead)
def get_user_permissions(
    user_id: int,
    _admin: Annotated[User, Depends(require_admin)],
    db: Annotated[Session, Depends(get_db)],
) -> UserPermissionRead:
    """The target user's effective capabilities + per-capability overrides."""
    user = auth_service.require_user(db, user_id)
    return _permission_read(db, user)


@router.put("/users/{user_id}/permissions", response_model=UserPermissionRead)
def set_user_permission(
    user_id: int,
    body: SetPermissionRequest,
    admin: Annotated[User, Depends(require_admin)],
    db: Annotated[Session, Depends(get_db)],
) -> UserPermissionRead:
    """Set or clear one per-user capability override (grant/deny/null)."""
    user = auth_service.require_user(db, user_id)
    perm_service.set_user_override(
        db,
        user.id,
        body.capability,
        body.effect,
        actor=admin,
        expires_at=body.expires_at,
        commit=False,
    )
    auth_service.audit_permission_change(
        db, actor=_actor(admin), user=user, capability=body.capability, effect=body.effect
    )
    perm_service.commit_overrides(db, user.id)
    return _permission_read(db, user)


@router.get("/employee-places", response_model=list[PlaceOfWorkRead])
def list_places_of_work(
    _admin: Annotated[User, Depends(require_admin)],
    db: Annotated[Session, Depends(get_db)],
) -> list[PlaceOfWorkRead]:
    """The places an account's employee lists can be limited to."""
    return [
        PlaceOfWorkRead(**place._asdict(), employee_ids=employee_ids)
        for place, employee_ids in employee_place_service.places_of_work(db).items()
    ]


@router.put("/users/{user_id}/employee-places", response_model=AdminUserRead)
def set_employee_places(
    user_id: int,
    body: SetEmployeePlacesRequest,
    admin: Annotated[User, Depends(require_admin)],
    db: Annotated[Session, Depends(get_db)],
) -> AdminUserRead:
    """Limit the employees an account may choose to these places of work."""
    user = auth_service.set_employee_places(db, user_id, body.places, actor=_actor(admin))
    return auth_service.admin_read(db, user)


@router.put("/users/{user_id}/permissions/bulk", response_model=UserPermissionRead)
def set_user_permissions_bulk(
    user_id: int,
    body: SetPermissionBulkRequest,
    admin: Annotated[User, Depends(require_admin)],
    db: Annotated[Session, Depends(get_db)],
) -> UserPermissionRead:
    """Apply several override changes in one all-or-nothing call."""
    user = auth_service.require_user(db, user_id)
    perm_service.set_user_overrides(
        db,
        user.id,
        [(i.capability, i.effect, i.expires_at) for i in body.items],
        actor=admin,
        commit=False,
    )
    for item in body.items:
        auth_service.audit_permission_change(
            db, actor=_actor(admin), user=user, capability=item.capability, effect=item.effect
        )
    perm_service.commit_overrides(db, user.id)
    return _permission_read(db, user)


__all__ = ["router"]
