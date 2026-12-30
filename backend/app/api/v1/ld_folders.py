"""Books Ledger folder management, scoped filing and automatic rules."""

from typing import Annotated

from fastapi import APIRouter, Depends, Path

from app.api.deps import require_capability
from app.schemas.book import BookFolderRead, BookFolderUpdate
from app.schemas.ld_folders import (
    Department,
    FolderBatch,
    FolderBatchResult,
    FolderBatchSelection,
    FolderChoice,
    FolderDelete,
    FolderDepartmentRead,
    FolderKind,
    FolderMove,
    FolderNoticeReceipt,
    FolderRuleApplied,
    FolderRuleApply,
    FolderRulePreview,
    FolderRuleRead,
    FolderRuleWrite,
    PostFolderAudience,
    PostFolderAudienceRead,
    PostFolderCreate,
    RecordSubfolderCreate,
)
from app.services import ld_folders, ld_folders_post, ld_folders_record, ld_folders_rules

from .book_post import DB, Actor, WriteDB

router = APIRouter(
    prefix="/book-post/folders",
    dependencies=[Depends(require_capability("books.ledger"))],
    tags=["Books Ledger"],
)
FolderId = Annotated[int, Path(gt=0)]


@router.post("/record/subfolders", status_code=201)
def create_record_subfolder(
    db: WriteDB, user: Actor, body: RecordSubfolderCreate
) -> BookFolderRead:
    return ld_folders_record.create_subfolder(
        db, user, body.parent_id, name=body.name, team=body.team
    )


@router.patch("/record/{folder_id}/parent", status_code=204)
def move_record_folder(db: WriteDB, user: Actor, folder_id: FolderId, body: FolderMove) -> None:
    ld_folders_record.move_folder(db, user, folder_id, body.parent_id)


@router.post("/record/{folder_id}/delete", status_code=204)
def delete_record_folder(db: WriteDB, user: Actor, folder_id: FolderId, body: FolderDelete) -> None:
    ld_folders_record.remove_folder(db, user, folder_id, body.destination_id)


@router.get("/post")
def list_post_folders(
    db: DB, user: Actor, department: Department | None = None
) -> list[FolderDepartmentRead]:
    return ld_folders_post.list_folders(db, user, department)


@router.post("/post", status_code=204)
def create_post_folder(db: WriteDB, user: Actor, body: PostFolderCreate) -> None:
    ld_folders_post.create_folder(db, user, body.department, body.name, body.parent_id)


@router.patch("/post/{folder_id}/name", status_code=204)
def rename_post_folder(
    db: WriteDB, user: Actor, folder_id: FolderId, body: BookFolderUpdate
) -> None:
    ld_folders_post.rename_folder(db, user, folder_id, body.name)


@router.patch("/post/{folder_id}/parent", status_code=204)
def move_post_folder(db: WriteDB, user: Actor, folder_id: FolderId, body: FolderMove) -> None:
    ld_folders_post.move_folder(db, user, folder_id, body.parent_id)


@router.post("/post/{folder_id}/delete", status_code=204)
def delete_post_folder(db: WriteDB, user: Actor, folder_id: FolderId, body: FolderDelete) -> None:
    ld_folders_post.remove_folder(db, user, folder_id, body.destination_id)


@router.get("/post/{folder_id}/audience")
def get_post_folder_audience(db: DB, user: Actor, folder_id: FolderId) -> PostFolderAudienceRead:
    return ld_folders_post.audience(db, user, folder_id)


@router.put("/post/{folder_id}/audience", status_code=204)
def set_post_folder_audience(
    db: WriteDB, user: Actor, folder_id: FolderId, body: PostFolderAudience
) -> None:
    ld_folders_post.set_audience(db, user, folder_id, body.user_ids)


@router.post("/{kind}/choices")
def folder_choices(
    db: DB, user: Actor, kind: FolderKind, body: FolderBatchSelection
) -> list[FolderChoice]:
    return ld_folders.choices(db, user, kind, set(body.ids))


@router.post("/{kind}/file")
def file_items(db: WriteDB, user: Actor, kind: FolderKind, body: FolderBatch) -> FolderBatchResult:
    return ld_folders.file_batch(db, user, kind, body)


@router.get("/{kind}/rules")
def list_filing_rules(db: DB, user: Actor, kind: FolderKind) -> list[FolderRuleRead]:
    return ld_folders_rules.list_rules(db, user, kind)


@router.post("/{kind}/rules", status_code=201)
def create_filing_rule(
    db: WriteDB, user: Actor, kind: FolderKind, body: FolderRuleWrite
) -> FolderRuleRead:
    return ld_folders_rules.save_rule(db, user, kind, body)


@router.post("/{kind}/notices/seen", status_code=204)
def mark_notice_seen(db: WriteDB, user: Actor, kind: FolderKind, body: FolderNoticeReceipt) -> None:
    ld_folders_rules.mark_notice_seen(db, user, kind, body.id, body.invalidated_at)


@router.put("/{kind}/rules/{rule_id}")
def update_filing_rule(
    db: WriteDB, user: Actor, kind: FolderKind, rule_id: FolderId, body: FolderRuleWrite
) -> FolderRuleRead:
    return ld_folders_rules.save_rule(db, user, kind, body, rule_id)


@router.delete("/{kind}/rules/{rule_id}", status_code=204)
def delete_filing_rule(db: WriteDB, user: Actor, kind: FolderKind, rule_id: FolderId) -> None:
    ld_folders_rules.remove_rule(db, user, kind, rule_id)


@router.get("/{kind}/rules/{rule_id}/preview")
def preview_filing_rule(
    db: DB, user: Actor, kind: FolderKind, rule_id: FolderId
) -> FolderRulePreview:
    return ld_folders_rules.preview_rule(db, user, kind, rule_id)


@router.post("/{kind}/rules/{rule_id}/apply")
def apply_filing_rule(
    db: WriteDB, user: Actor, kind: FolderKind, rule_id: FolderId, body: FolderRuleApply
) -> FolderRuleApplied:
    return FolderRuleApplied(
        added=ld_folders_rules.apply_existing(db, user, kind, rule_id, body.token)
    )
