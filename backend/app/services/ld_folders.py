"""Filing association operations shared by the Ledger workspaces."""

from collections import defaultdict

from sqlalchemy import select
from sqlalchemy.orm import Session

from app.db.ld_folders import BookFolderTree, LedgerPostFolderItem
from app.db.models import Book, BookFolder, BookFolderItem, BookPost, User
from app.schemas.ld_folders import FolderBatch, FolderBatchResult, FolderChoice, FolderKind
from app.services import book_folder_service, book_service, ld_folders_post, ld_folders_record
from app.services.ld_folders_post import post_ids as post_ids


def _names(folder_id: int, names: dict[int, str], parents: dict[int, int | None]) -> list[str]:
    path = []
    while folder_id in names:
        path.append(names[folder_id])
        parent_id = parents.get(folder_id)
        if parent_id is None:
            break
        folder_id = parent_id
    return path[::-1]


def _record_ids(db: Session, user: User, ids: set[int]) -> set[int]:
    return set(
        db.scalars(
            select(Book.id).where(
                Book.id.in_(ids),
                Book.deleted_at.is_(None),
                book_service.full_read_access_clause(db, user),
            )
        )
    )


def _post_selection(
    db: Session, user: User, ids: set[int], department: str | None = None
) -> dict[int, tuple[int, set[str]]]:
    """One entry per authorized envelope; writes dedupe by conversation."""
    from app.db.ld_flow import LedgerFlow

    stmt = (
        ld_folders_post.visible_envelopes(db, user)
        .where(BookPost.id.in_(ids))
        .with_only_columns(
            BookPost.id,
            LedgerFlow.root_id,
            LedgerFlow.department,
            LedgerFlow.departments,
            maintain_column_froms=True,
        )
    )
    if department is not None:
        stmt = stmt.where(ld_folders_post.department_clause(department))
    by_post: dict[int, tuple[int, set[str]]] = {}
    for post_id, root, origin, targets in db.execute(stmt):
        if root is not None:
            departments = set(targets)
            if origin is not None:
                departments.add(origin)
            by_post[post_id] = root, departments
    return by_post


def choices(db: Session, user: User, kind: FolderKind, ids: set[int]) -> list[FolderChoice]:
    if kind == "record":
        record_ids = _record_ids(db, user, ids)
        if not record_ids:
            return []
        folders = list(
            db.scalars(
                select(BookFolder)
                .where(book_folder_service.visibility_clause(user))
                .order_by(BookFolder.owner_user_id.is_(None), BookFolder.name, BookFolder.id)
            )
        )
        names = {folder.id: folder.name for folder in folders}
        parents = dict(
            db.execute(
                select(BookFolderTree.folder_id, BookFolderTree.parent_id).where(
                    BookFolderTree.folder_id.in_(names)
                )
            )
            .tuples()
            .all()
        )
        counts: dict[int, int] = defaultdict(int)
        for folder_id in db.scalars(
            select(BookFolderItem.folder_id).where(
                BookFolderItem.folder_id.in_(names),
                BookFolderItem.book_id.in_(record_ids),
            )
        ):
            counts[folder_id] += 1
        return [
            FolderChoice(
                id=folder.id,
                department=None,
                team=folder.owner_user_id is None,
                names=_names(folder.id, names, parents),
                eligible=len(record_ids),
                filed=counts[folder.id],
            )
            for folder in folders
        ]

    post_selection = _post_selection(db, user, ids)
    if not post_selection:
        return []
    dept_roots: dict[str, list[int]] = defaultdict(list)
    for root, departments in post_selection.values():
        for department in departments:
            dept_roots[department].append(root)
    post_folders = [
        folder
        for folder in ld_folders_post.accessible_folders(db, user)
        if folder.department in dept_roots
    ]
    names = {folder.id: folder.name for folder in post_folders}
    parents = {folder.id: folder.parent_id for folder in post_folders}
    filed: dict[int, set[int]] = defaultdict(set)
    for post_folder_id, root_id in db.execute(
        select(LedgerPostFolderItem.folder_id, LedgerPostFolderItem.root_id).where(
            LedgerPostFolderItem.folder_id.in_(names),
            LedgerPostFolderItem.root_id.in_({root for root, _ in post_selection.values()}),
        )
    ):
        filed[post_folder_id].add(root_id)
    dept_names = ld_folders_post.department_names(
        db, {folder.department for folder in post_folders}
    )
    return [
        FolderChoice(
            id=folder.id,
            department=folder.department,
            names=_names(folder.id, names, parents),
            department_name=dept_names.get(folder.department, (folder.department, None))[0],
            department_name_ar=dept_names.get(folder.department, (folder.department, None))[1],
            eligible=len(dept_roots[folder.department]),
            filed=sum(root in filed[folder.id] for root in dept_roots[folder.department]),
        )
        for folder in post_folders
    ]


def file_batch(db: Session, user: User, kind: FolderKind, body: FolderBatch) -> FolderBatchResult:
    ids = set(body.ids)
    if kind == "record":
        book_folder_service.get_folder(db, user, body.folder_id)
        readable = _record_ids(db, user, ids)
        changed = sum(
            ld_folders_record.stage_filing(db, user.id, book_id, body.folder_id, remove=body.remove)
            for book_id in readable
        )
        eligible = len(readable)
    else:
        folder, _ = ld_folders_post.get_folder(db, user, body.folder_id)
        posts = _post_selection(db, user, ids, folder.department)
        changed = sum(
            ld_folders_post.stage_filing(db, user.id, root, folder.id, remove=body.remove)
            for root in {root for root, _ in posts.values()}
        )
        eligible = len(posts)
    return FolderBatchResult(
        changed=changed, unchanged=eligible - changed, skipped=len(ids) - eligible
    )


def apply_record(db: Session, book: Book) -> None:
    from app.services import ld_folders_rules

    ld_folders_rules.apply_record(db, book)


def apply_post(db: Session, post: BookPost) -> None:
    from app.services import ld_folders_rules

    ld_folders_rules.apply_post(db, post)
