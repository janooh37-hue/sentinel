"""Permission resolution + seeding + per-user override management.

``effective_caps(user)`` is the one function the ``require_capability`` gate
calls. Resolution: role defaults plus user grants minus user denies, with the
admin role short-circuiting to "all" so an admin can never lock themselves out.

The role-default map lives in the ``role_permissions`` table (seeded from
``core.permissions.ROLE_DEFAULTS`` by migration 0018). We read it from the DB
so an operator can later edit presets without a code change; if a role has no
rows yet (fresh ``metadata.create_all`` in tests) we fall back to the in-code
defaults so the gate works without a seed step.
"""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Final

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.errors import AppError
from app.core.permissions import (
    ALL_CAPABILITIES,
    AUTO_GRANTED_SERVICE_CAPABILITY_IDS,
    AUTO_GRANTED_SERVICE_RECORDS_CAPABILITY_IDS,
    CAPABILITY_IDS,
    CATEGORY_CAP_PREFIX,
    CLASSIFICATION_CATEGORY_CAPABILITY_IDS,
    PAPER_ACCESS_CAPS,
    ROLE_DEFAULTS,
    ROLE_DYNAMIC_DEFAULTS,
    SENSITIVE_CAPABILITY_IDS,
    SERVICE_CAP_PREFIX,
    SERVICE_CAPABILITY_IDS,
    SERVICE_RECORDS_CAP_PREFIX,
    SERVICE_RECORDS_CAPABILITY_IDS,
    WRITE_CATEGORY_CAPABILITY_IDS,
    default_caps_for_role,
)
from app.core.roles import ADMIN_ROLE
from app.core.scoped_roles import scoped_role
from app.db.models import RolePermission, User, UserPermission


def _role_and_dynamic_caps(db: Session, role: str) -> tuple[set[str], set[str]]:
    """Load role defaults and the recognized implicit service/category grants.

    A scoped role (``core.scoped_roles``) has a fixed, narrow scope and receives
    only the dynamic ids its ceiling names, never the general implicit grants.
    """
    scoped = scoped_role(role)
    if scoped is not None:
        role_caps: set[str] = set(
            db.scalars(select(RolePermission.capability).where(RolePermission.role == role))
        ) or set(default_caps_for_role(role))
        dynamic_caps = {
            cap
            for cap in scoped.ceiling
            if cap.startswith(SERVICE_CAP_PREFIX) or cap.startswith(SERVICE_RECORDS_CAP_PREFIX)
        }
        return role_caps, dynamic_caps
    role_caps = set(
        db.scalars(select(RolePermission.capability).where(RolePermission.role == role))
    )
    narrowed = ROLE_DYNAMIC_DEFAULTS.get(role)
    dynamic_caps = (
        set(narrowed)
        if narrowed is not None
        else set(AUTO_GRANTED_SERVICE_CAPABILITY_IDS)
        | set(AUTO_GRANTED_SERVICE_RECORDS_CAPABILITY_IDS)
        | set(CLASSIFICATION_CATEGORY_CAPABILITY_IDS)
        | set(WRITE_CATEGORY_CAPABILITY_IDS)
    )
    if not role_caps:
        role_caps = set(default_caps_for_role(role))
    return role_caps, dynamic_caps


def role_default_caps_with_dynamic(db: Session, role: str) -> set[str]:
    """Role defaults plus implicit service/category capabilities."""
    role_caps, dynamic_caps = _role_and_dynamic_caps(db, role)
    caps = role_caps | dynamic_caps
    scoped = scoped_role(role)
    if scoped is not None:
        # Hard ceiling: a stale/edited role_permissions row can never widen
        # a scoped role beyond its fixed scope.
        caps &= scoped.ceiling
    return caps


def category_capability_ids(db: Session) -> set[str]:
    """The fifteen record-category capability ids, independent of stored prefixes."""
    return set(CLASSIFICATION_CATEGORY_CAPABILITY_IDS)


def dynamic_capability_ids(db: Session) -> set[str]:
    """Implicitly granted service and category capabilities."""
    return (
        set(SERVICE_CAPABILITY_IDS)
        | set(SERVICE_RECORDS_CAPABILITY_IDS)
        | category_capability_ids(db)
        | set(WRITE_CATEGORY_CAPABILITY_IDS)
    )


def effective_caps(db: Session, user: User) -> set[str]:
    """Resolve the user's effective capabilities.

    Admins always get the full set (lockout protection). Everyone else gets
    ``role_defaults plus grants minus denies``.

    Memoized on the ``User`` instance (request-scoped — one instance per request
    via ``get_current_user``) so the repeated ``has_capability`` checks a single
    request makes don't re-run the two permission queries each time.
    """
    cached: frozenset[str] | None = getattr(user, "_effective_caps_cache", None)
    if cached is not None:
        return set(cached)

    role_caps, dynamic_caps = _role_and_dynamic_caps(db, user.role)
    if user.role == ADMIN_ROLE:
        # Admin gets every recognized dynamic capability (including opt-in
        # new-form services), not just the auto-granted subset — lockout
        # protection must never depend on an opt-in rollout.
        caps = set(ALL_CAPABILITIES) | dynamic_capability_ids(db)
    else:
        caps = role_caps | dynamic_caps
        overrides = (
            db.execute(select(UserPermission).where(UserPermission.user_id == user.id))
            .scalars()
            .all()
        )
        now = datetime.now(UTC).replace(tzinfo=None)
        for ov in overrides:
            if ov.effect == "grant":
                if ov.expires_at is not None and ov.expires_at <= now:
                    if ov.capability in role_caps or ov.capability in dynamic_caps:
                        caps.discard(ov.capability)
                    continue
                caps.add(ov.capability)
            elif ov.effect == "deny":
                caps.discard(ov.capability)
        scoped = scoped_role(user.role)
        if scoped is not None:
            # Hard ceiling: a grant override (or a stale/edited role_permissions
            # default) can never widen a scoped role past its fixed scope. A deny
            # override still narrows it — it was already applied above.
            caps &= scoped.ceiling

    user._effective_caps_cache = frozenset(caps)
    return caps


def has_capability(db: Session, user: User, capability: str) -> bool:
    if user.role == ADMIN_ROLE:
        return True
    return capability in effective_caps(db, user)


def can_open_papers(db: Session, user: User) -> bool:
    """Whether the user has a place to open papers: Records or Books Ledger.

    Which papers is the record rules' decision (``book_service``)."""
    return any(has_capability(db, user, capability) for capability in PAPER_ACCESS_CAPS)


def _invalidate_caps_cache(db: Session, user_id: int) -> None:
    """Drop the memoized caps for a user after their permissions change.

    Uses the session identity map: ``db.get`` returns the *same* User instance
    the caller may still hold (no query on a hit), so a re-check in the same
    request/session sees the change instead of a stale cached set."""
    target = db.get(User, user_id)
    if target is not None:
        target._effective_caps_cache = None


# ─── Override management (admin matrix) ───────────────────────────────────────


def get_user_overrides(db: Session, user_id: int) -> dict[str, str]:
    """Return ``{capability: effect}`` for the user's overrides. A denial that an expired
    temporary grant replaced counts already, before the sweep restores it."""
    rows = (
        db.execute(select(UserPermission).where(UserPermission.user_id == user_id)).scalars().all()
    )
    return {
        r.capability: "deny"
        if _stands_denied(r.effect, r.expires_at, r.restores_deny)
        else r.effect
        for r in rows
    }


def temporary_grants(db: Session, user_id: int) -> set[str]:
    """Capabilities the user holds only until a set time."""
    return set(
        db.scalars(
            select(UserPermission.capability).where(
                UserPermission.user_id == user_id,
                UserPermission.effect == "grant",
                UserPermission.expires_at.is_not(None),
            )
        )
    )


def _validate_temporary_dynamic_grant(
    capability: str,
    effect: str | None,
    expires_at: datetime | None,
    dynamic_caps: set[str],
    existing: UserPermission | None,
) -> None:
    unswept_expired_grant = (
        existing is not None
        and existing.effect == "grant"
        and existing.expires_at is not None
        and existing.expires_at <= datetime.now(UTC).replace(tzinfo=None)
    )
    restores_prior_deny = (
        existing is not None and existing.effect == "deny"
    ) or unswept_expired_grant
    if (
        effect == "grant"
        and expires_at is not None
        and capability in dynamic_caps
        and not restores_prior_deny
    ):
        raise AppError(
            "TEMPORARY_GRANT_REQUIRES_DENY",
            "A temporary dynamic grant must replace an existing deny override.",
            http_status=400,
        )


def _validate_override_item(
    db: Session,
    capability: str,
    effect: str | None,
    *,
    dynamic_caps: set[str] | None = None,
) -> set[str]:
    dynamic_caps = dynamic_capability_ids(db) if dynamic_caps is None else dynamic_caps
    if capability not in CAPABILITY_IDS and capability not in dynamic_caps:
        raise AppError("UNKNOWN_CAPABILITY", f"Unknown capability {capability!r}")
    if effect not in ("grant", "deny", None):
        raise AppError("INVALID_EFFECT", f"Effect must be grant/deny/null, got {effect!r}")
    if effect == "grant" and capability in SENSITIVE_CAPABILITY_IDS:
        raise AppError(
            "FORBIDDEN_OVERRIDE",
            f"{capability!r} cannot be granted via a per-user override; "
            "it is granted by the admin role only.",
            http_status=400,
        )
    return dynamic_caps


def _reject_scoped_role_widening(target: User | None, capability: str, effect: str | None) -> None:
    """403 a grant override that would push a scoped role past its fixed
    ceiling. Changing to a broader role remains a separate admin action; this
    only blocks widening the override matrix underneath the same role."""
    scoped = scoped_role(target.role) if target is not None else None
    if scoped is not None and effect == "grant" and capability not in scoped.ceiling:
        raise AppError(
            f"{scoped.error_prefix}_SCOPE_FIXED",
            f"{capability!r} is outside the {scoped.role} role's fixed scope.",
            http_status=403,
        )


#: Capabilities a person can also have another way: from their position, or for
#: ``books.author`` from ``books.create``. Without a denial they keep that access, so the
#: end of a temporary grant must bring a replaced denial back.
_IMPLIED_CAPS: Final = frozenset({"books.author", "books.ledger_team"})


def _write_override(
    db: Session,
    user_id: int,
    capability: str,
    effect: str | None,
    expires_at: datetime | None,
    existing: UserPermission | None,
) -> None:
    if effect is None:
        if existing is not None:
            db.delete(existing)
        return
    if existing is None:
        existing = UserPermission(user_id=user_id, capability=capability)
        db.add(existing)
        denied = False
    else:
        # Extending a temporary grant keeps the denial that it replaced.
        denied = existing.effect == "deny" or (
            capability in _IMPLIED_CAPS and existing.restores_deny
        )
    existing.effect = effect
    existing.expires_at = expires_at
    if capability in _IMPLIED_CAPS:
        existing.restores_deny = denied and effect == "grant" and expires_at is not None


def _stands_denied(effect: str, expires_at: datetime | None, restores_deny: bool) -> bool:
    return effect == "deny" or (
        restores_deny
        and expires_at is not None
        and expires_at <= datetime.now(UTC).replace(tzinfo=None)
    )


def is_denied(db: Session, user: User, capability: str) -> bool:
    """Whether an administrator denied ``capability``, including a denial that an
    expired temporary grant replaced and the sweep has not restored yet."""
    # Plain columns: the sweep may delete a grant that this session has loaded.
    row = db.execute(
        select(
            UserPermission.effect, UserPermission.expires_at, UserPermission.restores_deny
        ).where(UserPermission.user_id == user.id, UserPermission.capability == capability)
    ).one_or_none()
    return row is not None and _stands_denied(row.effect, row.expires_at, row.restores_deny)


def commit_overrides(db: Session, user_id: int) -> None:
    """Publish staged overrides, decisions and audits before dropping cached caps."""
    db.commit()
    _invalidate_caps_cache(db, user_id)


def set_user_override(
    db: Session,
    user_id: int,
    capability: str,
    effect: str | None,
    *,
    actor: User | None = None,
    expires_at: datetime | None = None,
    commit: bool = True,
) -> None:
    """Set or clear a single per-user override.

    ``effect`` is ``grant`` / ``deny`` to set, or ``None`` to clear (revert to
    the role default). Validates the capability id and effect.

    Defensive guards (defence-in-depth on top of the admin-only route):
    * Sensitive caps (``users.manage`` / ``system.admin``) can never be
      *granted* via an override — admin-grade access comes from the role, not a
      grant, so a grant here can't be used to mint a self-escalation path. A
      ``deny`` is still allowed (it's a no-op on admins, who short-circuit to
      all, and harmless on non-admins who lack the cap by default).
    * An admin can't target their own row, so they can't deny themselves out of
      a capability they're managing.
    """
    dynamic_caps = _validate_override_item(db, capability, effect)
    _reject_scoped_role_widening(db.get(User, user_id), capability, effect)
    if actor is not None and actor.id == user_id:
        raise AppError(
            "FORBIDDEN_OVERRIDE",
            "You cannot change your own permissions.",
            http_status=400,
        )
    existing = db.get(UserPermission, (user_id, capability))
    _validate_temporary_dynamic_grant(
        capability,
        effect,
        expires_at,
        dynamic_caps,
        existing,
    )

    _write_override(db, user_id, capability, effect, expires_at, existing)
    if commit:
        commit_overrides(db, user_id)


def set_user_overrides(
    db: Session,
    user_id: int,
    items: list[tuple[str, str | None, datetime | None]],
    *,
    actor: User | None = None,
    commit: bool = True,
) -> None:
    """Apply a batch of override changes all-or-nothing (one commit).

    Validates every item BEFORE touching the session so a bad capability or a
    sensitive grant refuses the whole batch. Reuses set_user_override's rules;
    the per-item commit is skipped by writing rows directly.
    """
    if actor is not None and actor.id == user_id:
        raise AppError(
            "FORBIDDEN_OVERRIDE", "You cannot change your own permissions.", http_status=400
        )
    # Collapse duplicate capabilities keeping the LAST occurrence. Production
    # sessions run autoflush=False, so two items for one capability would both
    # reach db.add() before any flush assigns the first a PK → IntegrityError
    # at commit (500) or silently partial application. dict keeps insertion
    # order, so non-duplicate batches are unchanged.
    collapsed: dict[str, tuple[str | None, datetime | None]] = {}
    for capability, effect, expires_at in items:
        collapsed[capability] = (effect, expires_at)
    items = [(cap, eff, exp) for cap, (eff, exp) in collapsed.items()]
    dynamic_caps = dynamic_capability_ids(db)
    target = db.get(User, user_id)
    existing_by_capability: dict[str, UserPermission | None] = {}
    for capability, effect, expires_at in items:
        _validate_override_item(
            db,
            capability,
            effect,
            dynamic_caps=dynamic_caps,
        )
        _reject_scoped_role_widening(target, capability, effect)
        existing = db.get(UserPermission, (user_id, capability))
        _validate_temporary_dynamic_grant(
            capability,
            effect,
            expires_at,
            dynamic_caps,
            existing,
        )
        existing_by_capability[capability] = existing
    for capability, effect, expires_at in items:
        existing = existing_by_capability[capability]
        _write_override(db, user_id, capability, effect, expires_at, existing)
    if commit:
        commit_overrides(db, user_id)


def denied_record_types(db: Session, user: User) -> tuple[set[str], set[str]]:
    """Return bare service/category ids explicitly hidden from ``user``."""
    denied = dynamic_capability_ids(db) - effective_caps(db, user)
    denied_services = {
        capability.removeprefix(SERVICE_RECORDS_CAP_PREFIX)
        for capability in denied
        if capability.startswith(SERVICE_RECORDS_CAP_PREFIX)
    }
    denied_categories = {
        capability.removeprefix(CATEGORY_CAP_PREFIX)
        for capability in denied
        if capability.startswith(CATEGORY_CAP_PREFIX)
    }
    return denied_services, denied_categories


# ─── Expiry sweep ─────────────────────────────────────────────────────────────


def sweep_expired_grants(db: Session) -> int:
    """Clean expired grants, restoring the denies they replaced and those of role caps."""
    now = datetime.now(UTC).replace(tzinfo=None)
    expired = list(
        db.scalars(
            select(UserPermission).where(
                UserPermission.effect == "grant",
                UserPermission.expires_at.is_not(None),
                UserPermission.expires_at <= now,
            )
        ).all()
    )
    dynamic_caps = dynamic_capability_ids(db)
    affected_user_ids: set[int] = set()
    defaults_by_user: dict[int, set[str]] = {}
    for row in expired:
        affected_user_ids.add(row.user_id)
        if row.user_id not in defaults_by_user:
            user = db.get(User, row.user_id)
            defaults_by_user[row.user_id] = (
                role_default_caps_with_dynamic(db, user.role) if user is not None else set()
            )
        if (
            row.restores_deny
            or row.capability in dynamic_caps
            or row.capability in defaults_by_user[row.user_id]
        ):
            row.effect = "deny"
            row.expires_at = None
            row.restores_deny = False
        else:
            db.delete(row)
    db.commit()
    for user_id in affected_user_ids:
        _invalidate_caps_cache(db, user_id)
    return len(expired)


# ─── Seeding (used by migration 0018 + idempotent boot safety) ────────────────


def seed_role_defaults(db: Session) -> None:
    """Idempotently populate ``role_permissions`` from the in-code presets.

    Only adds missing (role, capability) rows; never deletes, so an operator's
    later edits to presets survive a re-run.
    """
    existing = {(r.role, r.capability) for r in db.execute(select(RolePermission)).scalars().all()}
    for role, caps in ROLE_DEFAULTS.items():
        for cap in caps:
            if (role, cap) not in existing:
                db.add(RolePermission(role=role, capability=cap))
    db.commit()


__all__ = [
    "can_open_papers",
    "category_capability_ids",
    "commit_overrides",
    "denied_record_types",
    "dynamic_capability_ids",
    "effective_caps",
    "get_user_overrides",
    "has_capability",
    "is_denied",
    "role_default_caps_with_dynamic",
    "seed_role_defaults",
    "set_user_override",
    "set_user_overrides",
    "sweep_expired_grants",
    "temporary_grants",
]
