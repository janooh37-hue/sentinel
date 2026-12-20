"""Filing stays independent from visibility, workflow and intentional opening."""

import pytest
from sqlalchemy import select

from app.api.errors import ConflictError
from app.db.models import BookFolderItem, Employee
from app.schemas.book import BookFolderSharesUpdate
from app.schemas.ld_folders import FolderBatch, FolderCondition, FolderRuleWrite
from app.services import book_folder_service, ld_folders, ld_folders_record, ld_folders_rules
from tests.test_book_confidentiality import API, ApiHarness, _error
from tests.test_book_confidentiality import confidentiality_api as confidentiality_api
from tests.test_books_desk_list import _create_folder, _folders, _rows


def test_move_and_delete_preserve_inherited_record_audience(
    confidentiality_api: ApiHarness,
) -> None:
    api = confidentiality_api
    manager = api.users["M"]
    reader = api.users["B"]
    employee = Employee(
        id="G-FOLDER", name_en="Folder reader", name_ar="قارئ المجلد", department="Finance"
    )
    api.db.add(employee)
    api.db.flush()
    reader.employee_id = employee.id
    api.db.commit()

    api.as_user("M")
    restricted = _create_folder(api, "Finance only", team=True)["id"]
    public = _create_folder(api, "Shared index", team=True)["id"]
    book_folder_service.update_shares(
        api.db, manager, restricted, BookFolderSharesUpdate(everyone=False, departments=["Finance"])
    )
    child = ld_folders_record.create_subfolder(
        api.db, manager, restricted, name="Checks", team=True
    )
    api.db.commit()
    assert child.parent_id == restricted
    with pytest.raises(ConflictError, match="inside itself"):
        ld_folders_record.move_folder(api.db, manager, restricted, child.id)
    ld_folders_record.move_folder(api.db, manager, child.id, public)
    api.db.commit()
    book_folder_service.file_book(api.db, manager, api.records["general"].id, child.id)
    # Deleting the broader parent promotes the child; neither move drops the Finance limit.
    assert api.client.delete(f"{API}/books/folders/{public}").status_code == 204
    api.as_user("B")
    assert {folder["id"]: folder["count"] for folder in _folders(api)} == {
        restricted: 0,
        child.id: 1,
    }
    assert [item["id"] for item in _rows(api, folder_id=child.id)] == [api.records["general"].id]
    employee.department = "Stores"
    api.db.commit()
    assert _folders(api) == []
    _error(api.client.get(f"{API}/books", params={"folder_id": child.id}), 404, "FOLDER_NOT_FOUND")
    assert api.records["general"].id in {item["id"] for item in _rows(api)}


def test_rule_preview_apply_and_destination_notice_use_current_access(
    confidentiality_api: ApiHarness,
) -> None:
    api = confidentiality_api
    api.as_user("B")
    actor = api.users["B"]
    first = _create_folder(api, "Checks")["id"]
    second = _create_folder(api, "Register")["id"]
    rule = ld_folders_rules.save_rule(
        api.db,
        actor,
        "record",
        FolderRuleWrite(
            name="Acceptance items",
            conditions=[
                FolderCondition(field="subject", value="acceptance"),
                FolderCondition(field="has_attachment", value="no"),
            ],
            folder_ids=[first, second],
        ),
    )
    api.db.commit()
    before = ld_folders_rules.preview_rule(api.db, actor, "record", rule.id)
    assert before.count == 1
    assert [item.reference for item in before.sample] == [api.records["general"].ref_number]
    assert before.additions == 2
    result = ld_folders.file_batch(
        api.db,
        actor,
        "record",
        FolderBatch(
            folder_id=first,
            ids=[api.records["general"].id, api.records["secret"].id],
        ),
    )
    api.db.commit()
    assert (result.changed, result.skipped) == (1, 1)
    with pytest.raises(ConflictError, match="matches changed"):
        ld_folders_rules.apply_existing(api.db, actor, "record", rule.id, before.token)
    current = ld_folders_rules.preview_rule(api.db, actor, "record", rule.id)
    assert ld_folders_rules.apply_existing(api.db, actor, "record", rule.id, current.token) == 1
    api.db.commit()
    # Applying automatically is idempotent; even a matching inaccessible Record cannot be filed.
    for book in (api.records["general"], api.records["secret"]):
        ld_folders.apply_record(api.db, book)
    api.db.commit()
    assert {
        folder: int(book)
        for folder, book in api.db.execute(select(BookFolderItem.folder_id, BookFolderItem.book_id))
    } == {first: api.records["general"].id, second: api.records["general"].id}
    ld_folders_record.remove_folder(api.db, actor, first, second)
    api.db.commit()
    (paused,) = ld_folders_rules.list_rules(api.db, actor, "record")
    assert not paused.enabled and paused.notice_unread and paused.folder_ids == [second]
    assert ld_folders_rules.list_rules(api.db, api.users["A"], "record") == []
    assert paused.invalidated_at is not None
    ld_folders_rules.mark_notice_seen(api.db, actor, "record", rule.id, paused.invalidated_at)
    api.db.commit()
    (seen,) = ld_folders_rules.list_rules(api.db, actor, "record")
    assert not seen.notice_unread and seen.invalidated_at is not None
    assert [item["id"] for item in _rows(api, folder_id=second)] == [api.records["general"].id]


def test_department_rules_count_only_readable_envelopes_and_file_whole_correspondence(
    confidentiality_api: ApiHarness,
) -> None:
    from app.core.clock import utcnow
    from app.db.ld_flow import LedgerFlow, LedgerPostReference, PostLevel
    from app.db.ld_folders import LedgerPostFolder, LedgerPostFolderItem
    from app.db.ld_org import LedgerMemberRole
    from app.db.models import BookPost, PostDelivery, UserPermission
    from app.services import ld_folders_post, ld_tasks

    api = confidentiality_api
    sender, reader, another_member, manager = (api.users[name] for name in ("A", "B", "C", "M"))
    for user, unit in (
        (sender, "Stores"),
        (reader, "Finance"),
        (another_member, "Finance"),
        (manager, "Finance"),
    ):
        employee = Employee(
            id=f"G-FOLDERS-{user.id}",
            name_en=f"Folder user {user.id}",
            name_ar=f"مستخدم المجلد {user.id}",
            department=unit,
        )
        api.db.add(employee)
        api.db.flush()
        user.employee_id = employee.id
    api.db.add(
        LedgerMemberRole(
            department="Finance",
            user_id=manager.id,
            can_manage=True,
            assigned_at=utcnow(),
        )
    )
    api.db.add(UserPermission(user_id=manager.id, capability="books.secret", effect="grant"))
    api.db.commit()

    ld_folders_post.create_folder(api.db, manager, "Finance", "Daily receipts", None)
    api.db.commit()
    folder_id = api.db.scalar(
        select(LedgerPostFolder.id).where(LedgerPostFolder.department == "Finance")
    )
    assert folder_id is not None
    ld_folders_post.set_audience(api.db, manager, folder_id, [reader.id, manager.id])
    ld_folders_rules.save_rule(
        api.db,
        manager,
        "post",
        FolderRuleWrite(
            name="Receipts",
            department="Finance",
            conditions=[FolderCondition(field="subject", value="receipt")],
            folder_ids=[folder_id],
        ),
    )
    api.db.commit()

    def released(
        level: PostLevel, parent: BookPost | None = None, *, previous: bool = False
    ) -> BookPost:
        post = BookPost(
            sender_id=sender.id,
            kind="new" if parent is None else "reply",
            parent_id=parent.id if parent is not None else None,
            subject="Test receipt",
            body_text="Folder acceptance",
            body_html="<p>Folder acceptance</p>",
        )
        api.db.add(post)
        api.db.flush()
        root = parent.id if parent is not None else post.id
        post.ref = f"SND-FOLDER-{post.id}"
        api.db.add_all(
            [
                LedgerFlow(
                    post_id=post.id,
                    root_id=root,
                    ref=f"COR-FOLDER-{root}",
                    state="released",
                    level=level,
                    department="Stores",
                    departments=["Finance"],
                    released_at=utcnow(),
                ),
                LedgerPostReference(
                    post_id=post.id,
                    root_id=root,
                    ref=f"COR-FOLDER-{root}",
                    previous=previous,
                    historical=previous,
                ),
                PostDelivery(post_id=post.id, user_id=reader.id),
                PostDelivery(post_id=post.id, user_id=manager.id),
            ]
        )
        ld_tasks.release(api.db, post, ["Finance"], [])
        ld_folders.apply_post(api.db, post)
        api.db.commit()
        return post

    original = released("general")
    reply = released("general", original)
    previous = released("general", previous=True)
    # A real department delivery still never confers Secret clearance.
    secret = released("secret")
    filed_ids = set(
        api.db.scalars(
            select(LedgerPostFolderItem.root_id).where(LedgerPostFolderItem.folder_id == folder_id)
        )
    )
    assert filed_ids == {original.id, secret.id}
    assert ld_folders.post_ids(api.db, reader, folder_id) == {original.id, reply.id}
    assert ld_folders.post_ids(api.db, manager, folder_id) == {original.id, reply.id, secret.id}
    (group,) = ld_folders_post.list_folders(api.db, reader, "Finance")
    assert [(folder.id, folder.count) for folder in group.folders] == [(folder_id, 1)]
    (group,) = ld_folders_post.list_folders(api.db, another_member, "Finance")
    assert group.folders == []
    result = ld_folders.file_batch(
        api.db,
        reader,
        "post",
        FolderBatch(
            folder_id=folder_id,
            ids=[original.id, reply.id, previous.id, secret.id],
        ),
    )
    assert (result.changed, result.unchanged, result.skipped) == (0, 2, 2)

    assert reader.employee is not None
    reader.employee.department = "Stores"
    api.db.commit()
    assert ld_folders.post_ids(api.db, reader, folder_id) == set()
