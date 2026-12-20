"""Record folder hierarchy layered over the original ownership and shares."""

from collections.abc import Iterable

from sqlalchemy import and_, delete, exists, func, literal, or_, select
from sqlalchemy.dialects.sqlite import insert
from sqlalchemy.orm import Session
from sqlalchemy.sql.elements import ColumnElement

from app.api.errors import AppError, ConflictError
from app.db.ld_folders import BookFolderTree
from app.db.models import BookFolder, BookFolderItem, BookFolderShare, Employee, User
from app.schemas.book import BookFolderRead

Audience = list[frozenset[str]]
_ASCII_LOWER = str.maketrans("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz")


def _department_key(value: str) -> str:
    # Match the legacy SQLite lower(trim(...)) audience comparison.
    return "d:" + value.strip(" ").translate(_ASCII_LOWER)


def audience_group(user_ids: Iterable[int], departments: Iterable[str]) -> frozenset[str]:
    return frozenset([*(f"u:{uid}" for uid in user_ids), *map(_department_key, departments)])


def team_visibility(user: User) -> ColumnElement[bool]:
    """One SQL guard for listing, filing and Record list/search by folder ID."""
    department = (
        select(func.lower(func.trim(Employee.department)))
        .where(Employee.id == user.employee_id)
        .scalar_subquery()
    )
    shares = (
        select(BookFolderShare.id)
        .where(BookFolderShare.folder_id == BookFolder.id)
        .correlate(BookFolder)
    )
    local_denied = and_(
        exists(shares),
        ~exists(
            shares.where(
                or_(
                    BookFolderShare.user_id == user.id,
                    func.lower(func.trim(BookFolderShare.department)) == department,
                )
            )
        ),
    )
    groups = func.json_each(BookFolderTree.retained_audience).table_valued("value")
    tokens = func.json_each(groups.c.value).table_valued("value")
    token_matches = (
        select(1)
        .select_from(tokens)
        .where(
            or_(
                tokens.c.value == f"u:{user.id}",
                tokens.c.value == literal("d:") + department,
            )
        )
        .correlate(groups)
    )
    group_denies = (
        select(1).select_from(groups).where(~exists(token_matches)).correlate(BookFolderTree)
    )
    retained_denied = exists(
        select(BookFolderTree.folder_id)
        .where(BookFolderTree.folder_id == BookFolder.id, exists(group_denies))
        .correlate(BookFolder)
    )
    hidden = (
        select(BookFolder.id.label("folder_id"))
        .where(BookFolder.owner_user_id.is_(None), or_(local_denied, retained_denied))
        .cte("ld_hidden_book_folders", recursive=True)
    )
    hidden = hidden.union(
        select(BookFolderTree.folder_id).join(
            hidden, BookFolderTree.parent_id == hidden.c.folder_id
        )
    )
    return BookFolder.id.not_in(select(hidden.c.folder_id))


def _local(db: Session, folder_id: int) -> Audience:
    rows = list(db.scalars(select(BookFolderShare).where(BookFolderShare.folder_id == folder_id)))
    group = audience_group(
        (row.user_id for row in rows if row.user_id is not None),
        (row.department for row in rows if row.department is not None),
    )
    return [group] if group else []


def _path(db: Session, folder_id: int | None) -> list[int]:
    path: list[int] = []
    while folder_id is not None:
        path.append(folder_id)
        tree = db.get(BookFolderTree, folder_id)
        folder_id = tree.parent_id if tree is not None else None
    return path


def _retained(tree: BookFolderTree | None) -> Audience:
    return [frozenset(group) for group in tree.retained_audience] if tree is not None else []


def _effective(db: Session, folder_id: int | None) -> Audience:
    return [
        group
        for ancestor_id in _path(db, folder_id)
        for group in [*_local(db, ancestor_id), *_retained(db.get(BookFolderTree, ancestor_id))]
    ]


def _no_wider(next_audience: Audience, previous: Audience) -> bool:
    # Every former restriction is implied by a new one. This compares selectors,
    # not today's member snapshot: changing departments cannot reopen a move.
    return all(any(new <= old for new in next_audience) for old in previous)


def _minimal(groups: Audience) -> list[list[str]]:
    unique = sorted(set(groups), key=lambda group: (len(group), sorted(group)))
    kept: Audience = []
    for group in unique:
        if not any(existing <= group for existing in kept):
            kept.append(group)
    return [sorted(group) for group in kept]


def require_narrower_shares(db: Session, folder_id: int, group: frozenset[str]) -> None:
    tree = db.get(BookFolderTree, folder_id)
    if tree is None or tree.parent_id is None:
        return  # Preserve explicit root Team-folder sharing.
    inherited = [*_effective(db, tree.parent_id), *_retained(tree)]
    previous = [*inherited, *_local(db, folder_id)]
    updated = [*inherited, *([group] if group else [])]
    if not _no_wider(updated, previous):
        raise AppError(
            "FOLDER_AUDIENCE_WIDEN", "A subfolder can only narrow its audience.", http_status=422
        )


def _same_tree(folder: BookFolder, target: BookFolder) -> None:
    if folder.owner_user_id != target.owner_user_id:
        raise AppError(
            "FOLDER_WRONG_TREE", "Choose a folder in the same workspace.", http_status=422
        )


def create_subfolder(
    db: Session, user: User, parent_id: int, *, name: str, team: bool
) -> BookFolderRead:
    from app.services import book_folder_service as legacy

    parent = legacy.get_folder(db, user, parent_id, manage=True)
    if (parent.owner_user_id is None) != team:
        raise AppError(
            "FOLDER_WRONG_TREE", "Choose a folder in the same workspace.", http_status=422
        )
    folder = BookFolder(owner_user_id=parent.owner_user_id, name=name, created_by_user_id=user.id)
    db.add(folder)
    db.flush()
    db.add(BookFolderTree(folder_id=folder.id, parent_id=parent.id, retained_audience=[]))
    db.flush()
    return legacy.list_folders(db, user, folder_id=folder.id)[0]


def _change_parent(db: Session, folder_id: int, parent_id: int | None) -> None:
    tree = db.get(BookFolderTree, folder_id)
    old_parent = tree.parent_id if tree is not None else None
    if old_parent == parent_id:
        return
    retained = [*_retained(tree), *_effective(db, old_parent)]
    if tree is None:
        db.add(
            BookFolderTree(
                folder_id=folder_id, parent_id=parent_id, retained_audience=_minimal(retained)
            )
        )
    else:
        tree.parent_id = parent_id
        tree.retained_audience = _minimal(retained)


def move_folder(db: Session, user: User, folder_id: int, parent_id: int | None) -> None:
    from app.services import book_folder_service as legacy

    folder = legacy.get_folder(db, user, folder_id, manage=True)
    if parent_id is not None:
        parent = legacy.get_folder(db, user, parent_id, manage=True)
        _same_tree(folder, parent)
        if folder_id in _path(db, parent_id):
            raise ConflictError(
                "FOLDER_CYCLE", "A folder cannot be placed inside itself or a subfolder."
            )
    _change_parent(db, folder_id, parent_id)


def remove_folder(db: Session, user: User, folder_id: int, destination_id: int | None) -> None:
    from app.services import book_folder_service as legacy
    from app.services import ld_folders_rules

    folder = legacy.get_folder(db, user, folder_id, manage=True)
    tree = db.get(BookFolderTree, folder_id)
    parent_id = tree.parent_id if tree is not None else None
    if destination_id is not None:
        target = legacy.get_folder(db, user, destination_id, manage=True)
        _same_tree(folder, target)
        if folder_id in _path(db, destination_id):
            raise ConflictError("FOLDER_CYCLE", "A folder cannot be moved into its own subtree.")
        if not _no_wider(_effective(db, destination_id), _effective(db, folder_id)):
            raise AppError(
                "FOLDER_AUDIENCE_WIDEN",
                "Choose a destination with no wider audience.",
                http_status=422,
            )
        db.execute(
            insert(BookFolderItem)
            .from_select(
                ["folder_id", "book_id", "added_by_user_id", "created_at"],
                select(
                    literal(destination_id),
                    BookFolderItem.book_id,
                    BookFolderItem.added_by_user_id,
                    BookFolderItem.created_at,
                ).where(BookFolderItem.folder_id == folder_id),
            )
            .on_conflict_do_nothing(index_elements=["folder_id", "book_id"])
        )
    children = list(
        db.scalars(select(BookFolderTree.folder_id).where(BookFolderTree.parent_id == folder_id))
    )
    for child_id in children:
        _change_parent(db, child_id, destination_id if destination_id is not None else parent_id)
    db.flush()
    ld_folders_rules.invalidate_destination(db, "record", folder_id)
    db.execute(delete(BookFolderItem).where(BookFolderItem.folder_id == folder_id))
    db.execute(delete(BookFolderShare).where(BookFolderShare.folder_id == folder_id))
    if tree is not None:
        db.delete(tree)
        db.flush()
    db.delete(folder)


def stage_filing(
    db: Session, user_id: int, book_id: int, folder_id: int, *, remove: bool = False
) -> bool:
    if remove:
        stmt = delete(BookFolderItem).where(
            BookFolderItem.folder_id == folder_id, BookFolderItem.book_id == book_id
        )
        return db.execute(stmt.returning(BookFolderItem.id)).scalar_one_or_none() is not None
    upsert = insert(BookFolderItem).values(
        folder_id=folder_id, book_id=book_id, added_by_user_id=user_id
    )
    return (
        db.execute(
            upsert.on_conflict_do_nothing(index_elements=["folder_id", "book_id"]).returning(
                BookFolderItem.id
            )
        ).scalar_one_or_none()
        is not None
    )
