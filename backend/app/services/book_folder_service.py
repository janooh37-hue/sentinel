"""Personal and shared desk folders; filing never changes a book's workflow."""

from sqlalchemy import and_, case, delete, func, or_, select
from sqlalchemy.orm import Session
from sqlalchemy.sql.elements import ColumnElement

from app.api.errors import AppError, NotFoundError
from app.core.scoped_roles import SCOPED_ROLES, is_scoped_role
from app.db.ld_folders import BookFolderTree
from app.db.models import Book, BookFolder, BookFolderItem, BookFolderShare, Employee, User
from app.db.repos._locking import begin_immediate_if_idle
from app.schemas.book import (
    BookFolderRead,
    BookFolderShareOption,
    BookFolderShareOptions,
    BookFolderSharesUpdate,
    BookFolderShareUser,
)
from app.services import book_send_service, book_service, ld_folders_record


def require_folder_access(user: User) -> None:
    """Every scoped role is excluded from folders: listing, filing, managing, sharing,
    and filtering the register by a folder."""
    if is_scoped_role(user):
        raise AppError(
            "SCOPED_ROLE_FOLDERS_FORBIDDEN", "This role cannot use folders.", http_status=403
        )


def visibility_clause(user: User) -> ColumnElement[bool]:
    """Keep legacy manager visibility; ordinary team users inherit every ancestor's limits."""
    team: ColumnElement[bool] = BookFolder.owner_user_id.is_(None)
    if not book_send_service._is_manager_or_admin(user):
        team = and_(team, ld_folders_record.team_visibility(user))
    return or_(BookFolder.owner_user_id == user.id, team)


def get_folder(db: Session, user: User, folder_id: int, *, manage: bool = False) -> BookFolder:
    require_folder_access(user)
    folder = db.scalar(
        select(BookFolder).where(BookFolder.id == folder_id, visibility_clause(user))
    )
    if folder is None:
        raise NotFoundError("FOLDER_NOT_FOUND", "Folder not found")
    if manage and folder.owner_user_id is None and not book_send_service._is_manager_or_admin(user):
        raise AppError(
            "FORBIDDEN", "Only managers and admins may manage team folders.", http_status=403
        )
    return folder


def list_folders(
    db: Session, user: User, *, book_id: int | None = None, folder_id: int | None = None
) -> list[BookFolderRead]:
    require_folder_access(user)
    stmt = select(BookFolder).where(visibility_clause(user))
    if folder_id is not None:
        stmt = stmt.where(BookFolder.id == folder_id)
    folders = db.scalars(
        stmt.order_by(
            BookFolder.owner_user_id.is_(None), func.lower(BookFolder.name), BookFolder.id
        )
    ).all()
    if not folders:
        return []
    folder_ids = [folder.id for folder in folders]
    trees = {
        tree.folder_id: tree
        for tree in db.scalars(
            select(BookFolderTree).where(BookFolderTree.folder_id.in_(folder_ids))
        )
    }
    counts_stmt = (
        select(
            BookFolderItem.folder_id,
            func.count(Book.id),
            func.max(case((Book.id == book_id, 1), else_=0)),
        )
        .join(Book, Book.id == BookFolderItem.book_id)
        .where(
            BookFolderItem.folder_id.in_(folder_ids),
            Book.deleted_at.is_(None),
            book_service.full_read_access_clause(db, user),
        )
        .group_by(BookFolderItem.folder_id)
    )
    counts = {folder: (count, has_book) for folder, count, has_book in db.execute(counts_stmt)}
    shares: dict[int, list[BookFolderShare]] = {}
    for share in db.scalars(
        select(BookFolderShare)
        .where(BookFolderShare.folder_id.in_(folder_ids))
        .order_by(BookFolderShare.id)
    ):
        shares.setdefault(share.folder_id, []).append(share)
    user_ids = {f.created_by_user_id for f in folders} | {
        share.user_id for rows in shares.values() for share in rows if share.user_id is not None
    }
    names = book_service.resolve_names_by_ids(db, user_ids)
    names_ar = book_service.resolve_names_ar_by_ids(db, user_ids)
    titles = book_service.resolve_titles_by_ids(db, user_ids)
    return [
        BookFolderRead(
            id=f.id,
            name=f.name,
            team=f.owner_user_id is None,
            count=counts.get(f.id, (0, 0))[0],
            can_manage=f.owner_user_id == user.id or book_send_service._is_manager_or_admin(user),
            parent_id=trees[f.id].parent_id if f.id in trees else None,
            retains_audience=f.id in trees and bool(trees[f.id].retained_audience),
            has_book=bool(counts.get(f.id, (0, 0))[1]) if book_id is not None else None,
            created_by_name=names.get(f.created_by_user_id),
            created_by_name_ar=names_ar.get(f.created_by_user_id),
            everyone=f.owner_user_id is None and not shares.get(f.id),
            shared_users=[
                BookFolderShareUser(
                    id=s.user_id,
                    name=names[s.user_id],
                    name_ar=names_ar.get(s.user_id),
                    title=titles.get(s.user_id, (None, None))[0],
                    title_ar=titles.get(s.user_id, (None, None))[1],
                )
                for s in shares.get(f.id, [])
                if s.user_id is not None and s.user_id in names
            ]
            if f.owner_user_id is None
            else [],
            shared_departments=[
                s.department for s in shares.get(f.id, []) if s.department is not None
            ]
            if f.owner_user_id is None
            else [],
        )
        for f in folders
    ]


def create_folder(db: Session, user: User, *, name: str, team: bool) -> BookFolderRead:
    require_folder_access(user)
    if team and not book_send_service._is_manager_or_admin(user):
        raise AppError(
            "FORBIDDEN", "Only managers and admins may manage team folders.", http_status=403
        )
    folder = BookFolder(
        owner_user_id=None if team else user.id, name=name, created_by_user_id=user.id
    )
    db.add(folder)
    db.commit()
    return list_folders(db, user, folder_id=folder.id)[0]


def rename_folder(db: Session, user: User, folder_id: int, *, name: str) -> BookFolderRead:
    if begin_immediate_if_idle(db):
        db.expire_all()
    folder = get_folder(db, user, folder_id, manage=True)
    folder.name = name
    db.commit()
    return list_folders(db, user, folder_id=folder.id)[0]


def delete_folder(db: Session, user: User, folder_id: int) -> None:
    if begin_immediate_if_idle(db):
        db.expire_all()
    ld_folders_record.remove_folder(db, user, folder_id, None)
    db.commit()


def file_book(
    db: Session, user: User, book_id: int, folder_id: int, *, remove: bool = False
) -> None:
    if begin_immediate_if_idle(db):
        db.expire_all()
    folder = get_folder(db, user, folder_id)
    book = book_service.get_book(db, book_id)
    book_service.require_full_book_access(db, user, book)
    ld_folders_record.stage_filing(db, user.id, book.id, folder.id, remove=remove)
    db.commit()


def _require_team_manager(user: User) -> None:
    if not book_send_service._is_manager_or_admin(user):
        raise AppError(
            "FORBIDDEN", "Only managers and admins may manage team folders.", http_status=403
        )


def share_options(db: Session, user: User) -> BookFolderShareOptions:
    require_folder_access(user)
    _require_team_manager(user)
    users = [
        BookFolderShareOption(
            id=account.id,
            name=employee.name_en
            if employee is not None
            else (account.display_name or account.email),
            name_ar=employee.name_ar if employee is not None else None,
            title=employee.position if employee is not None else None,
            title_ar=employee.position_ar if employee is not None else None,
            department=(employee.department or "").strip() or None
            if employee is not None
            else None,
        )
        for account, employee in db.execute(
            select(User, Employee)
            .outerjoin(Employee, User.employee_id == Employee.id)
            .where(User.status == "active", User.role.not_in(SCOPED_ROLES))
        )
    ]
    users.sort(key=lambda option: (option.name.casefold(), option.id))
    return BookFolderShareOptions(
        users=users,
        departments=sorted(
            {option.department for option in users if option.department}, key=str.casefold
        ),
    )


def update_shares(
    db: Session, user: User, folder_id: int, body: BookFolderSharesUpdate
) -> BookFolderRead:
    if begin_immediate_if_idle(db):
        db.expire_all()
    folder = get_folder(db, user, folder_id)
    _require_team_manager(user)
    if folder.owner_user_id is not None:
        raise AppError("FOLDER_NOT_TEAM", "Personal folders cannot be shared.", http_status=422)
    user_ids = set(body.user_ids) if not body.everyone else set()
    departments = (
        {department.casefold(): department for department in body.departments}
        if not body.everyone
        else {}
    )
    if not body.everyone and not user_ids and not departments:
        raise AppError(
            "FOLDER_SHARES_EMPTY", "Choose at least one user or department.", http_status=422
        )
    valid_ids = (
        set(
            db.scalars(
                select(User.id).where(
                    User.id.in_(user_ids),
                    User.status == "active",
                    User.role.not_in(SCOPED_ROLES),
                )
            )
        )
        if user_ids
        else set()
    )
    if user_ids != valid_ids:
        raise AppError(
            "FOLDER_SHARE_USER_INVALID", "Shared users must be active users.", http_status=422
        )
    group = ld_folders_record.audience_group(user_ids, departments.values())
    ld_folders_record.require_narrower_shares(db, folder_id, group)
    db.execute(delete(BookFolderShare).where(BookFolderShare.folder_id == folder.id))
    db.add_all(BookFolderShare(folder_id=folder.id, user_id=uid) for uid in sorted(user_ids))
    db.add_all(
        BookFolderShare(folder_id=folder.id, department=department)
        for department in sorted(departments.values(), key=str.casefold)
    )
    db.commit()
    return list_folders(db, user, folder_id=folder.id)[0]
