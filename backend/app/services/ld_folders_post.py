"""Department folder structure and per-envelope authorization."""

from __future__ import annotations

from collections import defaultdict
from collections.abc import Iterator
from dataclasses import dataclass
from typing import TYPE_CHECKING

from sqlalchemy import delete, exists, func, literal, or_, select
from sqlalchemy.dialects.sqlite import insert
from sqlalchemy.orm import Session

from app.api.errors import AppError, ConflictError, NotFoundError
from app.db.ld_folders import LedgerPostFolder, LedgerPostFolderItem
from app.db.models import BookPost, User
from app.schemas.ld_folders import (
    FolderDepartmentRead,
    PostFolderAudienceRead,
    PostFolderPerson,
    PostFolderRead,
)
from app.services import perm_service

if TYPE_CHECKING:
    from sqlalchemy import Select
    from sqlalchemy.sql.elements import ColumnElement

    from app.db.ld_flow import LedgerFlow


@dataclass
class FolderScope:
    member: bool
    manage: bool


def scopes(db: Session, user: User, department: str | None) -> dict[str, FolderScope]:
    from app.services import ld_org

    mine = set(ld_org.inbox_departments(db, user))
    admin = perm_service.has_capability(db, user, "books.routing_admin")
    if admin:
        policy = ld_org.Policy.load(db)
        valid = {key for key in policy.known_keys(db) if policy.active(key)} | mine
    else:
        valid = mine
    keys = valid if department is None else valid & {department}
    return {
        key: FolderScope(key in mine, admin or user.id in ld_org.managers(db, key))
        for key in sorted(keys, key=str.casefold)
    }


def _ancestors(
    folders: dict[int, LedgerPostFolder], folder_id: int | None
) -> Iterator[LedgerPostFolder]:
    while folder_id is not None:
        folder = folders[folder_id]
        yield folder
        folder_id = folder.parent_id


def _narrow(left: set[int] | None, right: set[int] | None) -> set[int] | None:
    if left is None:
        return right
    return left if right is None else left & right


def _allowed_ids(folders: dict[int, LedgerPostFolder], folder_id: int | None) -> set[int] | None:
    allowed: set[int] | None = None
    for folder in _ancestors(folders, folder_id):
        for selection in (folder.audience_user_ids, folder.retained_user_ids):
            if selection is not None:
                allowed = _narrow(allowed, set(selection))
    return allowed


def _is_subset(next_audience: set[int] | None, previous: set[int] | None) -> bool:
    return previous is None or (next_audience is not None and next_audience <= previous)


def can_file(scope: FolderScope, user: User, allowed_ids: set[int] | None) -> bool:
    return scope.member and (allowed_ids is None or user.id in allowed_ids)


def _folder_map(db: Session, departments: list[str]) -> dict[int, LedgerPostFolder]:
    return {
        row.id: row
        for row in db.scalars(
            select(LedgerPostFolder)
            .where(LedgerPostFolder.department.in_(departments))
            .order_by(func.lower(LedgerPostFolder.name), LedgerPostFolder.id)
        )
    }


def accessible_folders(db: Session, user: User) -> list[LedgerPostFolder]:
    scope_by_department = scopes(db, user, None)
    folders = _folder_map(db, [key for key, scope in scope_by_department.items() if scope.member])
    return [
        folder
        for folder in folders.values()
        if can_file(scope_by_department[folder.department], user, _allowed_ids(folders, folder.id))
    ]


def get_folder(
    db: Session, user: User, folder_id: int, *, manage: bool = False
) -> tuple[LedgerPostFolder, dict[int, LedgerPostFolder]]:
    folder = db.get(LedgerPostFolder, folder_id)
    if folder is not None:
        scope = scopes(db, user, folder.department).get(folder.department)
        if scope is not None:
            folders = _folder_map(db, [folder.department])
            if manage and scope.manage:
                return folder, folders
            if not manage and can_file(scope, user, _allowed_ids(folders, folder.id)):
                return folder, folders
    raise NotFoundError("FOLDER_NOT_FOUND", "Folder not found.")


def department_clause(department: str) -> ColumnElement[bool]:
    from app.db.ld_flow import LedgerFlow

    values = func.json_each(LedgerFlow.departments).table_valued("value")
    targeted = exists(
        select(1).select_from(values).where(values.c.value == department).correlate(LedgerFlow)
    )
    return or_(LedgerFlow.department == department, targeted)


def routable_envelopes() -> Select[BookPost, LedgerFlow]:
    from app.db.ld_flow import LedgerFlow, LedgerPostReference

    previous = exists(
        select(LedgerPostReference.post_id).where(
            LedgerPostReference.post_id == LedgerFlow.post_id,
            LedgerPostReference.previous.is_(True),
        )
    )
    return (
        select(BookPost, LedgerFlow)
        .join(LedgerFlow, LedgerFlow.post_id == BookPost.id)
        .where(
            LedgerFlow.root_id.is_not(None),
            LedgerFlow.state.in_(("released", "recalled")),
            ~previous,
        )
    )


def visible_envelopes(db: Session, user: User) -> Select[BookPost, LedgerFlow]:
    from app.services.ld_flow_policy import visibility_clause

    return routable_envelopes().where(visibility_clause(db, user))


def post_ids(db: Session, user: User, folder_id: int) -> set[int]:
    try:
        folder, _ = get_folder(db, user, folder_id)
    except NotFoundError:
        return set()
    from app.db.ld_flow import LedgerFlow

    return set(
        db.scalars(
            visible_envelopes(db, user)
            .where(
                department_clause(folder.department),
                LedgerFlow.root_id.in_(
                    select(LedgerPostFolderItem.root_id).where(
                        LedgerPostFolderItem.folder_id == folder.id
                    )
                ),
            )
            .with_only_columns(BookPost.id, maintain_column_froms=True)
        )
    )


def _counts(db: Session, user: User, fileable: set[int]) -> dict[int, int]:
    from app.db.ld_flow import LedgerFlow

    if not fileable:
        return {}
    targets = func.json_each(LedgerFlow.departments).table_valued("value")
    addressed = exists(
        select(1)
        .select_from(targets)
        .where(
            targets.c.value == LedgerPostFolder.department,
        )
        .correlate(LedgerFlow, LedgerPostFolder)
    )
    stmt = (
        visible_envelopes(db, user)
        .join(
            LedgerPostFolderItem,
            LedgerFlow.root_id == LedgerPostFolderItem.root_id,
        )
        .join(LedgerPostFolder, LedgerPostFolder.id == LedgerPostFolderItem.folder_id)
        .where(
            LedgerPostFolderItem.folder_id.in_(fileable),
            or_(LedgerFlow.department == LedgerPostFolder.department, addressed),
        )
        .with_only_columns(
            LedgerPostFolderItem.folder_id,
            func.count(LedgerPostFolderItem.root_id.distinct()),
            maintain_column_froms=True,
        )
        .group_by(LedgerPostFolderItem.folder_id)
    )
    return {folder_id: count for folder_id, count in db.execute(stmt)}


def department_names(db: Session, keys: set[str]) -> dict[str, tuple[str, str | None]]:
    from app.db.ld_org import LedgerDepartment

    if not keys:
        return {}
    return {
        key: (name, name_ar or None)
        for key, name, name_ar in db.execute(
            select(LedgerDepartment.key, LedgerDepartment.name_en, LedgerDepartment.name_ar).where(
                LedgerDepartment.key.in_(keys)
            )
        )
    }


def list_folders(db: Session, user: User, department: str | None) -> list[FolderDepartmentRead]:
    scope_by_department = scopes(db, user, department)
    names = department_names(db, set(scope_by_department))
    folders = _folder_map(db, list(scope_by_department)) if scope_by_department else {}
    audiences = {folder.id: _allowed_ids(folders, folder.id) for folder in folders.values()}
    fileable = {
        folder.id
        for folder in folders.values()
        if can_file(scope_by_department[folder.department], user, audiences[folder.id])
    }
    counts = _counts(db, user, fileable)
    rows: dict[str, list[PostFolderRead]] = defaultdict(list)
    for folder in folders.values():
        scope = scope_by_department[folder.department]
        if folder.id in fileable or scope.manage:
            rows[folder.department].append(
                PostFolderRead(
                    id=folder.id,
                    name=folder.name,
                    parent_id=folder.parent_id,
                    can_file=folder.id in fileable,
                    count=counts.get(folder.id, 0),
                    restricted=audiences[folder.id] is not None,
                )
            )
    return [
        FolderDepartmentRead(
            department=key,
            name=names.get(key, (key, None))[0],
            name_ar=names.get(key, (key, None))[1],
            can_manage=scope.manage,
            can_make_rules=scope.manage and scope.member,
            folders=rows[key],
        )
        for key, scope in scope_by_department.items()
    ]


def _validate_parent(folders: dict[int, LedgerPostFolder], parent_id: int | None) -> None:
    if parent_id is not None and parent_id not in folders:
        raise NotFoundError("FOLDER_NOT_FOUND", "Parent folder not found in this department.")


def create_folder(
    db: Session, user: User, department: str, name: str, parent_id: int | None
) -> None:
    scope = scopes(db, user, department).get(department)
    if scope is None or not scope.manage:
        raise AppError(
            "FORBIDDEN", "Only a department manager may manage these folders.", http_status=403
        )
    if parent_id is not None:
        _validate_parent(_folder_map(db, [department]), parent_id)
    db.add(LedgerPostFolder(department=department, name=name, parent_id=parent_id))


def rename_folder(db: Session, user: User, folder_id: int, name: str) -> None:
    folder, _ = get_folder(db, user, folder_id, manage=True)
    folder.name = name


def _change_parent(
    folder: LedgerPostFolder, folders: dict[int, LedgerPostFolder], parent_id: int | None
) -> None:
    if folder.parent_id == parent_id:
        return
    inherited = _allowed_ids(folders, folder.parent_id)
    retained = set(folder.retained_user_ids) if folder.retained_user_ids is not None else None
    ceiling = _narrow(retained, inherited)
    if ceiling is not None:
        folder.retained_user_ids = sorted(ceiling)
    folder.parent_id = parent_id


def _no_cycle(folder_id: int, folders: dict[int, LedgerPostFolder], parent_id: int | None) -> None:
    if any(ancestor.id == folder_id for ancestor in _ancestors(folders, parent_id)):
        raise ConflictError(
            "FOLDER_CYCLE", "A folder cannot be placed inside itself or a subfolder."
        )


def move_folder(db: Session, user: User, folder_id: int, parent_id: int | None) -> None:
    folder, folders = get_folder(db, user, folder_id, manage=True)
    _validate_parent(folders, parent_id)
    _no_cycle(folder_id, folders, parent_id)
    _change_parent(folder, folders, parent_id)


def remove_folder(db: Session, user: User, folder_id: int, destination_id: int | None) -> None:
    from app.services import ld_folders_rules

    folder, folders = get_folder(db, user, folder_id, manage=True)
    if destination_id is not None:
        _validate_parent(folders, destination_id)
        _no_cycle(folder_id, folders, destination_id)
        if not _is_subset(_allowed_ids(folders, destination_id), _allowed_ids(folders, folder_id)):
            raise AppError(
                "FOLDER_AUDIENCE_WIDEN",
                "Choose a destination with no wider audience.",
                http_status=422,
            )
        db.execute(
            insert(LedgerPostFolderItem)
            .from_select(
                ["folder_id", "root_id", "filed_by_user_id", "filed_at"],
                select(
                    literal(destination_id),
                    LedgerPostFolderItem.root_id,
                    LedgerPostFolderItem.filed_by_user_id,
                    LedgerPostFolderItem.filed_at,
                ).where(LedgerPostFolderItem.folder_id == folder_id),
            )
            .on_conflict_do_nothing(index_elements=["folder_id", "root_id"])
        )
    parent_id = destination_id if destination_id is not None else folder.parent_id
    for child in folders.values():
        if child.parent_id == folder_id:
            _change_parent(child, folders, parent_id)
    db.flush()
    ld_folders_rules.invalidate_destination(db, "post", folder_id)
    db.delete(folder)


def _selection_limit(
    folder: LedgerPostFolder, folders: dict[int, LedgerPostFolder]
) -> set[int] | None:
    inherited = _allowed_ids(folders, folder.parent_id)
    if folder.retained_user_ids is not None:
        inherited = _narrow(inherited, set(folder.retained_user_ids))
    return inherited


def audience(db: Session, user: User, folder_id: int) -> PostFolderAudienceRead:
    from app.services import ld_org
    from app.services.book_post_common import people

    folder, folders = get_folder(db, user, folder_id, manage=True)
    previous = _allowed_ids(folders, folder.id)
    limit = previous if folder.parent_id is not None else _selection_limit(folder, folders)
    ids = {member.id for member in ld_org.inbox_members(db, folder.department)}
    if limit is not None:
        ids &= limit
    options = people(db, ids)
    selected = (
        None if folder.audience_user_ids is None else sorted(set(folder.audience_user_ids) & ids)
    )
    return PostFolderAudienceRead(
        user_ids=selected,
        can_inherit=folder.parent_id is None
        or _is_subset(_selection_limit(folder, folders), previous),
        people=[
            PostFolderPerson(id=p.id, name=p.name, name_ar=p.name_ar)
            for p in sorted(
                (options[key] for key in ids), key=lambda item: (item.name.casefold(), item.id)
            )
        ],
    )


def set_audience(db: Session, user: User, folder_id: int, user_ids: list[int] | None) -> None:
    from app.services import ld_org

    folder, folders = get_folder(db, user, folder_id, manage=True)
    selected = set(user_ids) if user_ids is not None else None
    if selected is not None:
        members = {member.id for member in ld_org.inbox_members(db, folder.department)}
        if not selected <= members or not _is_subset(selected, _selection_limit(folder, folders)):
            raise AppError(
                "FOLDER_SHARE_USER_INVALID",
                "Choose people within the folder's inherited audience.",
                http_status=422,
            )
    if folder.parent_id is not None:
        next_audience = _narrow(_selection_limit(folder, folders), selected)
        if not _is_subset(next_audience, _allowed_ids(folders, folder.id)):
            raise AppError(
                "FOLDER_AUDIENCE_WIDEN",
                "A subfolder can only narrow its audience.",
                http_status=422,
            )
    folder.audience_user_ids = sorted(selected) if selected is not None else None


def stage_filing(
    db: Session, user_id: int, root_id: int, folder_id: int, *, remove: bool = False
) -> bool:
    if remove:
        removal = delete(LedgerPostFolderItem).where(
            LedgerPostFolderItem.folder_id == folder_id, LedgerPostFolderItem.root_id == root_id
        )
        return (
            db.execute(removal.returning(LedgerPostFolderItem.root_id)).scalar_one_or_none()
            is not None
        )
    stmt = insert(LedgerPostFolderItem).values(
        folder_id=folder_id, root_id=root_id, filed_by_user_id=user_id
    )
    return (
        db.execute(
            stmt.on_conflict_do_nothing(index_elements=["folder_id", "root_id"]).returning(
                LedgerPostFolderItem.root_id
            )
        ).scalar_one_or_none()
        is not None
    )
