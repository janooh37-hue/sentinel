"""Pydantic schemas for the multi-user auth endpoints.

We avoid pydantic ``EmailStr`` (it pulls the optional ``email-validator``
dependency that isn't bundled); a light ``@`` check in the service is enough
for an internal IONOS-only roster.
"""

from __future__ import annotations

from datetime import datetime
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from app.core.employee_site import EmployeeSite
from app.schemas._base import ORMBase


class RegisterRequest(BaseModel):
    """Request-access (or bootstrap-admin) payload."""

    email: str = Field(min_length=3, max_length=256)
    g_number: str | None = Field(default=None, max_length=16)
    password: str = Field(min_length=8, max_length=128)
    display_name: str | None = Field(default=None, max_length=256)


class LoginRequest(BaseModel):
    email: str = Field(min_length=3, max_length=256)
    password: str = Field(min_length=1, max_length=128)


class LogoutRequest(BaseModel):
    """Bind a shared-browser sign-out to the account the tab displayed."""

    expected_user_id: int
    push_endpoint: str | None = None


class VerifyPasswordRequest(BaseModel):
    password: str = Field(min_length=1, max_length=128)


class LockTimerRequest(BaseModel):
    """Set the signed-in user's lock-screen idle timeout."""

    idle_lock_seconds: Literal[30, 60, 120, 300, 900, 1800]


class LockLayoutRequest(BaseModel):
    """Set the signed-in user's lock-screen layout."""

    lock_layout: Literal["band", "stack", "console"]


class SessionUser(BaseModel):
    """The signed-in user, shaped for the frontend auth context."""

    id: int
    email: str
    employee_id: str | None = None
    name_en: str | None = None
    name_ar: str | None = None
    position: str | None = None
    department: str | None = None
    photo_url: str | None = None
    role: str
    status: str
    is_admin: bool = False
    is_manager: bool = False
    # The scoped role (core.scoped_roles): "inmate_reporter", "fleet_reporter" or null.
    scoped_role: str | None = None
    has_signature: bool = False
    idle_lock_seconds: int = 1800
    lock_layout: str = "band"
    # Key for the encrypted on-device copy (frontend lib/deviceCache). Only
    # ``/auth/me`` and ``/auth/login`` fill it, and neither may be cached.
    device_cache_key: str | None = None


class RegisterResult(BaseModel):
    """Outcome of ``POST /auth/register``.

    ``status='active'`` means the account was the first one and was
    auto-promoted to admin (``user`` is populated + a session is set);
    ``status='pending'`` means it awaits admin approval.
    """

    status: str
    is_first: bool
    user: SessionUser | None = None


class EmployeePlace(BaseModel):
    """A site, a unit there, or one duty location in that unit."""

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    site: EmployeeSite
    duty_unit: str | None = Field(default=None, min_length=1, max_length=128)
    duty_post: str | None = Field(default=None, min_length=1, max_length=128)

    @model_validator(mode="after")
    def _post_needs_its_unit(self) -> EmployeePlace:
        if self.duty_post is not None and self.duty_unit is None:
            raise ValueError("a duty location needs its unit")
        return self


#: Null is every employee; an empty list is only the person's own record.
EmployeePlaces = Annotated[list[EmployeePlace], Field(max_length=200)] | None


class PlaceOfWorkRead(EmployeePlace):
    """A place of work and the employees recorded exactly there."""

    employee_ids: list[str]


class SetEmployeePlacesRequest(BaseModel):
    places: EmployeePlaces


class AdminUserRead(ORMBase):
    id: int
    email: str
    employee_id: str | None = None
    display_name: str | None = None
    name_en: str | None = None
    role: str
    status: str
    failed_attempts: int
    last_login_at: datetime | None = None
    created_at: datetime | None = None
    is_default_manager: bool = False
    password_change_required: bool = False
    # Fleet reporters only: the admin-set approving account (not the org supervisor).
    line_manager_user_id: int | None = None
    # Whose names this account may choose in services.
    employee_places: EmployeePlaces = None


class InitialPermission(BaseModel):
    """One difference from the role's defaults, set with the account itself."""

    capability: str = Field(min_length=1, max_length=64)
    effect: Literal["grant", "deny"]


class AdminUserCreateRequest(BaseModel):
    """Admin-issued account creation — a temporary password is generated."""

    email: str = Field(min_length=3, max_length=256)
    employee_id: str | None = Field(max_length=16)
    display_name: str | None = Field(default=None, max_length=256)
    role: Literal[
        "operator", "manager", "admin", "inmate_reporter", "fleet_reporter", "correspondent"
    ] = "operator"
    permissions: list[InitialPermission] = Field(default_factory=list, max_length=400)
    employee_places: EmployeePlaces = None


class AdminUserCreateResult(BaseModel):
    """Response to ``POST /auth/users``. ``temporary_password`` is shown once."""

    user: AdminUserRead
    temporary_password: str


class CompletePasswordSetupRequest(BaseModel):
    """Public: replace an admin-issued temporary password before first sign-in."""

    email: str = Field(min_length=3, max_length=256)
    temporary_password: str = Field(min_length=1, max_length=128)
    new_password: str = Field(min_length=8, max_length=128)


class ApproveRequest(BaseModel):
    role: str = "operator"
    employee_id: str | None = Field(max_length=16)
    # Replaces every override the account has; omit to leave them untouched.
    permissions: list[InitialPermission] | None = Field(default=None, max_length=400)
    employee_places: EmployeePlaces = None


class SetRoleRequest(BaseModel):
    role: str


class SetLineManagerRequest(BaseModel):
    """Administrator-set line manager of a fleet reporter; null clears it."""

    line_manager_user_id: int | None = Field(default=None, gt=0)


class SetUserEmployeeLinkRequest(BaseModel):
    """Administrator-confirmed employee identity; null clears the link."""

    employee_id: str | None = Field(default=None, max_length=16)


class DefaultManagerRequest(BaseModel):
    """Set/clear the single-holder default-manager flag (spec 2026-06-11 §5)."""

    enabled: bool


class ResetPasswordRequest(BaseModel):
    password: str = Field(min_length=8, max_length=128)


class RejectRequest(BaseModel):
    """Decline a pending request. ``reason`` is recorded in the audit log."""

    reason: str | None = Field(default=None, max_length=512)


class AuditEntryRead(ORMBase):
    """One user-management event, projected for the History tab."""

    id: int
    action: str
    actor: str | None = None
    target_email: str | None = None
    target_g: str | None = None
    target_name: str | None = None
    role: str | None = None
    reason: str | None = None
    ts: datetime


# ─── Permission matrix ──────────────────────────────────────────────────────


class CapabilityRead(BaseModel):
    """One capability in the catalog, with which roles grant it by default."""

    id: str
    domain: str
    label_en: str
    label_ar: str | None
    description_en: str
    description_ar: str | None
    sensitive: bool
    requestable: bool
    default_roles: list[str]
    label: str = Field(
        deprecated=True,
        description="Deprecated English alias for label_en.",
    )
    description: str = Field(
        deprecated=True,
        description="Deprecated English alias for description_en.",
    )


class UserPermissionRead(BaseModel):
    """A user's effective capabilities + the per-capability override state.

    ``effective`` is the resolved set (role defaults ± overrides). ``overrides``
    maps capability id → ``grant``/``deny`` for the rows the admin has set.
    ``role_defaults`` is the user's role preset, so the UI can show
    inherited-vs-overridden.
    """

    user_id: int
    role: str
    is_admin: bool
    effective: list[str]
    role_defaults: list[str]
    overrides: dict[str, str]
    # Held only until a set time, so never part of a copied set.
    temporary: list[str]
    # The most a scoped role can ever hold; null when the role has no ceiling.
    ceiling: list[str] | None


class RolePermissionRead(BaseModel):
    """What a role starts with, for setting access before the account exists."""

    role: str
    role_defaults: list[str]
    ceiling: list[str] | None


class SetPermissionRequest(BaseModel):
    """Set or clear a single per-user capability override.

    ``effect`` is ``grant`` / ``deny`` to set, or ``null`` to clear (revert to
    the role default).  ``expires_at`` makes a grant time-limited; omit (or
    pass ``null``) for a permanent grant.  Expiry is only meaningful for
    ``grant`` effects; it is stored for ``deny`` too but has no resolution
    impact.
    """

    capability: str = Field(min_length=1, max_length=64)
    effect: str | None = None
    expires_at: datetime | None = None


class SetPermissionBulkRequest(BaseModel):
    """Apply several override changes in one all-or-nothing call."""

    items: list[SetPermissionRequest] = Field(min_length=1, max_length=400)


__all__ = [
    "AdminUserRead",
    "ApproveRequest",
    "AuditEntryRead",
    "CapabilityRead",
    "InitialPermission",
    "LoginRequest",
    "RegisterRequest",
    "RegisterResult",
    "RejectRequest",
    "ResetPasswordRequest",
    "RolePermissionRead",
    "SessionUser",
    "SetPermissionBulkRequest",
    "SetPermissionRequest",
    "SetRoleRequest",
    "SetUserEmployeeLinkRequest",
    "UserPermissionRead",
    "VerifyPasswordRequest",
]
