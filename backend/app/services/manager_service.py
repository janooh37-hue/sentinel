"""Manager service — CRUD + signature-file management + picker support."""

from __future__ import annotations

import contextlib
import re
from pathlib import Path
from typing import Final

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.api.errors import AppError, NotFoundError, ValidationFailedError
from app.config import get_settings
from app.core import signature as signature_core
from app.core.book_text import normalize_ar
from app.core.form_policy import BRANCH_SIGNED_FORMS
from app.db.models import Manager, User
from app.schemas.manager import ManagerCreate, ManagerUpdate
from app.services import org_tree_service, perm_service, user_signature_service

#: A signing title that names a branch manager, acting («ع\ مدير فرع …») or not.
#: Deputies and assistants start with another word, so they do not match.
_BRANCH_MANAGER_TITLE: Final = re.compile(
    r"(?:ع\s*[\\/.]\s*)?(?:مديره?\s+(?:ال)?فرع\b|branch\s+manager\b)", re.IGNORECASE
)


def list_managers(db: Session, *, include_inactive: bool = False) -> list[Manager]:
    """Managers sorted by name_en. Active-only unless ``include_inactive``."""
    stmt = select(Manager).order_by(Manager.name_en)
    if not include_inactive:
        stmt = stmt.where(Manager.active.is_(True))
    return list(db.execute(stmt).scalars().all())


def sole_active_manager_id(db: Session, user_id: int) -> int | None:
    """The account's signer row: its one active ``Manager``, else ``None``
    (none, or ambiguous because several are linked)."""
    ids = list(
        db.scalars(select(Manager.id).where(Manager.user_id == user_id, Manager.active.is_(True)))
    )
    return ids[0] if len(ids) == 1 else None


def _is_branch_title(title: str | None) -> bool:
    return _BRANCH_MANAGER_TITLE.match(normalize_ar(title or "")) is not None


def branch_manager_user_ids(db: Session) -> set[int]:
    """Active accounts of branch managers: the linked employee holds the Branch
    Manager designation, or the account signs under a branch-manager title."""
    holders = org_tree_service.employees_holding(db, "branch_manager")
    user_ids = set(
        db.scalars(select(User.id).where(User.status == "active", User.employee_id.in_(holders)))
    )
    titled = db.execute(
        select(User.id, Manager.title)
        .join(User, User.id == Manager.user_id)
        .where(Manager.active.is_(True), User.status == "active")
    )
    return user_ids | {user_id for user_id, title in titled if _is_branch_title(title)}


def is_branch_manager(manager: Manager, branch_user_ids: set[int]) -> bool:
    """Whether this signer row may sign as a branch manager."""
    return manager.user_id in branch_user_ids or _is_branch_title(manager.title)


def effective_signer(
    db: Session,
    manager_id: int | None,
    *,
    stored: int | None = None,
    template_id: str | None = None,
) -> Manager | None:
    """The one rule for who a new or resent paper names: the manager chosen for it, else
    the ``stored`` one of the paper or permit it comes from, else nobody.

    They must still sign, and as a branch manager where the form is signed by one. Call
    it before anything is saved."""
    chosen = manager_id if manager_id is not None else stored
    if chosen is None:
        return None
    manager = _get_or_404(db, chosen)
    if not manager.active:
        raise _inactive(chosen)
    if template_id in BRANCH_SIGNED_FORMS and not is_branch_manager(
        manager, branch_manager_user_ids(db)
    ):
        raise ValidationFailedError(
            "BRANCH_APPROVER_NOT_ELIGIBLE", "This form is signed by a branch manager."
        )
    return manager


def _inactive(manager_id: int | None) -> ValidationFailedError:
    return ValidationFailedError(
        "MANAGER_INACTIVE",
        "The chosen signing manager is no longer active. Choose another manager.",
        id=manager_id,
    )


def deactivated_account_ids(db: Session) -> set[int]:
    """Accounts whose signing managers were all deactivated, so they no longer sign."""
    return set(
        db.scalars(
            select(Manager.user_id)
            .where(Manager.user_id.is_not(None))
            .group_by(Manager.user_id)
            .having(~func.max(Manager.active))
        )
    )


def require_signing_account(db: Session, user_id: int, *, named: int | None) -> None:
    """``effective_signer`` for a paper sent to an account: refuse one that no longer
    signs, or that would sign as the deactivated manager the paper is ``named`` for."""
    manager = db.get(Manager, named) if named is not None else None
    if user_id in deactivated_account_ids(db) or (
        manager is not None and manager.user_id == user_id and not manager.active
    ):
        raise _inactive(named)


def signing_user_id(manager: Manager) -> int:
    """The login account that signs as ``manager``; refuses one without any."""
    if manager.user_id is None:
        raise ValidationFailedError(
            "APPROVER_REQUIRED",
            "The chosen signing manager has no login account. Link the manager to an "
            "account in Settings → Managers, or pick another one.",
        )
    return manager.user_id


def _get_or_404(db: Session, manager_id: int) -> Manager:
    mgr = db.get(Manager, manager_id)
    if mgr is None:
        raise NotFoundError("MANAGER_NOT_FOUND", f"Manager {manager_id} not found", id=manager_id)
    return mgr


def _linked_employee_id(db: Session, user_id: int | None) -> str | None:
    linked = db.get(User, user_id) if user_id is not None else None
    return linked.employee_id if linked is not None else None


def _require_employee_signature_edit(db: Session, actor: User, user_id: int | None) -> str | None:
    employee_id = _linked_employee_id(db, user_id)
    if employee_id is not None and not perm_service.has_capability(db, actor, "employees.edit"):
        raise AppError(
            "FORBIDDEN",
            "Missing capability: employees.edit",
            http_status=403,
            details={"capability": "employees.edit"},
        )
    return employee_id


def create_manager(db: Session, data: ManagerCreate, *, actor: User) -> Manager:
    employee_id = _require_employee_signature_edit(db, actor, data.user_id)
    mgr = Manager(
        name_en=data.name_en,
        name_ar=data.name_ar,
        title=data.title,
        active=data.active,
        user_id=data.user_id,
    )
    db.add(mgr)
    db.flush()
    if employee_id is not None:
        user_signature_service.consolidate_or_raise(
            db, employee_id, data_dir=get_settings().data_dir
        )
    db.commit()
    db.refresh(mgr)
    return mgr


def update_manager(db: Session, manager_id: int, data: ManagerUpdate, *, actor: User) -> Manager:
    """Partial update. Only fields explicitly set on ``data`` are written."""
    mgr = _get_or_404(db, manager_id)
    changes = data.model_dump(exclude_unset=True)
    target_employee_id = None
    if "user_id" in changes:
        _require_employee_signature_edit(db, actor, mgr.user_id)
        target_employee_id = _require_employee_signature_edit(db, actor, changes["user_id"])
    for field, value in changes.items():
        setattr(mgr, field, value)
    if target_employee_id is not None:
        db.flush()
        user_signature_service.consolidate_or_raise(
            db, target_employee_id, data_dir=get_settings().data_dir
        )
    db.commit()
    db.refresh(mgr)
    return mgr


def manager_signature_path(manager_id: int) -> Path:
    """Canonical STANDALONE signature file for a manager, with containment
    guard. Only used when the manager has no linked-account employee
    profile — see `signature_path`."""
    root = get_settings().data_dir.resolve()
    path = (root / "signatures" / "managers" / f"manager_{manager_id}.png").resolve()
    if root not in path.parents:
        raise ValueError("invalid manager signature path")
    return path


def _profile_path(db: Session, manager: Manager) -> Path | None:
    """Employee profile signature path when `manager` is linked to a login
    account carrying an employee record, else None."""
    employee_id = _linked_employee_id(db, manager.user_id)
    if employee_id is None:
        return None
    return signature_core.employee_signature_path(get_settings().vault_dir, employee_id)


def signature_path(db: Session, manager: Manager) -> Path:
    """Canonical signature file for `manager`.

    A manager linked to a login account with an employee profile shares that
    employee's saved signature — even when the file doesn't exist yet, so a
    deleted profile signature never falls back to a stale manager-only image.
    An unlinked (names-only) manager keeps its own file: a legacy `sig_path`
    written before the canonical layout still wins while it exists, since
    nothing migrates those rows."""
    profile = _profile_path(db, manager)
    if profile is not None:
        return profile
    if manager.sig_path and Path(manager.sig_path).is_file():
        return Path(manager.sig_path)
    return manager_signature_path(manager.id)


def signature_str(db: Session, manager: Manager) -> str | None:
    """`signature_path` as a string when the file exists, else None — what
    the DOCX templates and the manager-signature gate both need."""
    try:
        path = signature_path(db, manager)
    except signature_core.SignatureError:
        return None
    return str(path) if path.is_file() else None


def has_signature(db: Session, manager: Manager) -> bool:
    return signature_str(db, manager) is not None


def save_manager_signature(db: Session, manager_id: int, data: bytes, *, actor: User) -> Path:
    """Normalize to PNG and write to the manager's canonical signature path.

    A manager linked to an account with an employee profile writes THAT file
    (and drops any legacy standalone `sig_path`) instead of a second
    manager-only image. A standalone manager keeps its own file/`sig_path`.
    """
    mgr = _get_or_404(db, manager_id)
    _require_employee_signature_edit(db, actor, mgr.user_id)
    png = signature_core.normalize_to_png(data)  # raises SignatureError on bad input
    signature_core.validate(png)
    profile = _profile_path(db, mgr)
    path = profile or manager_signature_path(manager_id)
    signature_core.write_png(path, png)
    if profile is not None:
        # Profile file is the only copy now — retire the manager-only one.
        manager_signature_path(manager_id).unlink(missing_ok=True)
    mgr.sig_path = None if profile is not None else str(path)
    db.commit()
    return path


def delete_manager_signature(db: Session, manager_id: int, *, actor: User) -> None:
    """Remove the manager's signature file and null `sig_path`. Idempotent.

    A linked manager's delete removes the employee profile file — the SAME
    file the linked account and employee profile use. Any legacy standalone
    file goes either way."""
    mgr = _get_or_404(db, manager_id)
    _require_employee_signature_edit(db, actor, mgr.user_id)
    with contextlib.suppress(signature_core.SignatureError):
        signature_path(db, mgr).unlink(missing_ok=True)
    manager_signature_path(manager_id).unlink(missing_ok=True)
    mgr.sig_path = None
    db.commit()


def manager_user_name(db: Session, manager: Manager) -> str | None:
    """Display name of the linked login account, or None."""
    if manager.user_id is None:
        return None
    from app.services import book_service  # local import — avoids cycle

    return book_service.resolve_user_name_by_id(db, manager.user_id)
