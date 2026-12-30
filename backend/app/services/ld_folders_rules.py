"""Owner-scoped rule matching. Applying a rule adds only filing associations."""

from __future__ import annotations

import hashlib
import json
from collections import defaultdict
from collections.abc import Iterable, Iterator
from datetime import datetime
from functools import cached_property
from typing import TYPE_CHECKING, Literal, cast

from sqlalchemy import exists, func, select, update
from sqlalchemy.orm import Session, defer

from app.api.errors import AppError, ConflictError, NotFoundError
from app.core.clock import utcnow
from app.core.form_kind import resolve_service, word_draft_service
from app.core.scoped_roles import is_scoped_role
from app.db.ld_folders import LedgerFolderRule, LedgerPostFolderItem
from app.db.models import (
    Book,
    BookFolder,
    BookFolderItem,
    BookPost,
    BookRecipient,
    Employee,
    PostAttachment,
    PostDelivery,
    User,
)
from app.schemas.ld_folders import (
    FolderCondition,
    FolderKind,
    FolderRulePreview,
    FolderRuleRead,
    FolderRuleSample,
    FolderRuleWrite,
    RuleField,
)
from app.services import (
    book_post_access,
    book_send_service,
    book_service,
    ld_folders_post,
    ld_folders_record,
    perm_service,
)

if TYPE_CHECKING:
    from app.db.ld_flow import LedgerFlow


def _can_use(db: Session, user: User) -> bool:
    return (
        user.status == "active"
        and not is_scoped_role(user)
        and perm_service.has_capability(db, user, "books.ledger")
    )


def _may_define(db: Session, user: User, kind: FolderKind, department: str | None) -> bool:
    if not _can_use(db, user):
        return False
    if kind == "record":
        return department is None
    if department is None:
        return False
    scope = ld_folders_post.scopes(db, user, department).get(department)
    return scope is not None and scope.member and scope.manage


def _available_targets(
    db: Session, user: User, kind: FolderKind, department: str | None, folder_ids: list[int]
) -> set[int]:
    if kind == "record":
        return set(
            db.scalars(
                select(BookFolder.id).where(
                    BookFolder.id.in_(folder_ids),
                    BookFolder.owner_user_id == user.id,
                )
            )
        )
    return {
        f.id
        for f in ld_folders_post.accessible_folders(db, user)
        if f.department == department and f.id in folder_ids
    }


def _load(db: Session, user: User, kind: FolderKind, rule_id: int) -> LedgerFolderRule:
    row = db.scalar(
        select(LedgerFolderRule).where(
            LedgerFolderRule.id == rule_id,
            LedgerFolderRule.kind == kind,
            LedgerFolderRule.owner_id == user.id,
        )
    )
    if row is None:
        raise NotFoundError("FOLDER_RULE_NOT_FOUND", "Filing rule not found.")
    return row


def _projection(row: LedgerFolderRule, can_edit: bool) -> FolderRuleRead:
    return FolderRuleRead(
        id=row.id,
        name=row.name,
        department=row.department,
        enabled=row.enabled,
        mode=cast(Literal["all", "any"], row.mode),
        conditions=[FolderCondition.model_validate(condition) for condition in row.conditions],
        folder_ids=row.folder_ids,
        can_edit=can_edit,
        invalidated_at=row.invalidated_at,
        notice_unread=row.invalidated_at is not None and row.notice_seen_at is None,
    )


def list_rules(db: Session, user: User, kind: FolderKind) -> list[FolderRuleRead]:
    rows = list(
        db.scalars(
            select(LedgerFolderRule)
            .where(
                LedgerFolderRule.owner_id == user.id,
                LedgerFolderRule.kind == kind,
            )
            .order_by(func.lower(LedgerFolderRule.name), LedgerFolderRule.id)
        )
    )
    permissions = {
        department: _may_define(db, user, kind, department)
        for department in {row.department for row in rows}
    }
    return [_projection(row, permissions[row.department]) for row in rows]


def save_rule(
    db: Session, user: User, kind: FolderKind, body: FolderRuleWrite, rule_id: int | None = None
) -> FolderRuleRead:
    row = _load(db, user, kind, rule_id) if rule_id is not None else None
    if not _may_define(db, user, kind, body.department) or (
        row is not None
        and row.department != body.department
        and not _may_define(db, user, kind, row.department)
    ):
        raise AppError(
            "FORBIDDEN", "You cannot manage filing rules in this workspace.", http_status=403
        )
    destinations = _available_targets(db, user, kind, body.department, body.folder_ids)
    if destinations != set(body.folder_ids):
        raise AppError(
            "FOLDER_RULE_DESTINATION", "Choose filing destinations you can use.", http_status=422
        )
    if row is None:
        row = LedgerFolderRule(owner_id=user.id, kind=kind)
        db.add(row)
    row.name = body.name
    row.department = body.department
    row.enabled = body.enabled
    row.mode = body.mode
    row.conditions = [
        {"field": condition.field, "value": condition.value} for condition in body.conditions
    ]
    row.folder_ids = sorted(destinations)
    row.invalidated_at = None
    row.notice_seen_at = None
    db.flush()
    return _projection(row, True)


def remove_rule(db: Session, user: User, kind: FolderKind, rule_id: int) -> None:
    db.delete(_load(db, user, kind, rule_id))


def mark_notice_seen(
    db: Session, user: User, kind: FolderKind, rule_id: int, invalidated_at: datetime
) -> None:
    db.execute(
        update(LedgerFolderRule)
        .where(
            LedgerFolderRule.owner_id == user.id,
            LedgerFolderRule.kind == kind,
            LedgerFolderRule.id == rule_id,
            LedgerFolderRule.invalidated_at == invalidated_at,
            LedgerFolderRule.notice_seen_at.is_(None),
        )
        .values(notice_seen_at=utcnow())
    )


def invalidate_destination(db: Session, kind: FolderKind, folder_id: int) -> None:
    matches = func.json_each(LedgerFolderRule.folder_ids).table_valued("value")
    now = utcnow()
    for rule in db.scalars(
        select(LedgerFolderRule).where(
            LedgerFolderRule.kind == kind,
            exists(select(1).select_from(matches).where(matches.c.value == folder_id)),
        )
    ):
        rule.folder_ids = [target for target in rule.folder_ids if target != folder_id]
        rule.enabled = False
        rule.invalidated_at = now
        rule.notice_seen_at = None


def _identity_rows(db: Session, ids: set[int]) -> dict[int, tuple[str, ...]]:
    if not ids:
        return {}
    return {
        uid: tuple(
            value
            for value in (employee_id, en, ar, display or (email if not en else None))
            if value
        )
        for (
            uid,
            employee_id,
            en,
            ar,
            display,
            email,
        ) in db.execute(
            select(
                User.id,
                Employee.id,
                Employee.name_en,
                Employee.name_ar,
                User.display_name,
                User.email,
            )
            .outerjoin(Employee, User.employee_id == Employee.id)
            .where(User.id.in_(ids))
        )
    }


class _Fields:
    def __init__(self, db: Session, user: User) -> None:
        self.db = db
        self.user = user

    @cached_property
    def participants(self) -> tuple[set[int], set[int]]:
        raise NotImplementedError

    @cached_property
    def identities(self) -> dict[int, tuple[str, ...]]:
        sender_ids, recipient_ids = self.participants
        return _identity_rows(self.db, sender_ids | recipient_ids)

    @cached_property
    def roles(self) -> tuple[tuple[str, ...], tuple[str, ...]]:
        sender_ids, recipient_ids = self.participants
        ids = sender_ids | recipient_ids
        departments: set[str] = set()
        designations: set[str] = set()
        if ids:
            for department, unit, designation, designation_ar, post in self.db.execute(
                select(
                    Employee.department,
                    Employee.duty_unit,
                    Employee.position,
                    Employee.position_ar,
                    Employee.duty_post,
                )
                .join(User, User.employee_id == Employee.id)
                .where(User.id.in_(ids))
            ):
                departments.update(value for value in (department, unit) if value)
                designations.update(value for value in (designation, designation_ar, post) if value)
        return tuple(departments), tuple(designations)

    def get(self, field: RuleField) -> Iterable[str | None]:
        if field in ("sender", "recipient"):
            return (
                value
                for uid in self.participants[field == "recipient"]
                for value in self.identities.get(uid, ())
            )
        if field in ("department", "designation"):
            return self.roles[field == "designation"]
        raise NotImplementedError


class _RecordFields(_Fields):
    def __init__(self, db: Session, user: User, book: Book) -> None:
        super().__init__(db, user)
        self.book = book

    @cached_property
    def deliveries(self) -> list[BookRecipient]:
        stmt = select(BookRecipient).where(
            BookRecipient.book_id == self.book.id, BookRecipient.revoked_at.is_(None)
        )
        if (
            self.book.created_by_user_id != self.user.id
            and not book_send_service._is_manager_or_admin(self.user)
        ):
            stmt = stmt.where(
                (BookRecipient.sent_by_user_id == self.user.id)
                | (BookRecipient.user_id == self.user.id)
            )
        return list(self.db.scalars(stmt))

    @cached_property
    def participants(self) -> tuple[set[int], set[int]]:
        sender_ids = {delivery.sent_by_user_id for delivery in self.deliveries}
        if not sender_ids and self.book.created_by_user_id is not None:
            sender_ids.add(self.book.created_by_user_id)
        return sender_ids, {delivery.user_id for delivery in self.deliveries}

    @cached_property
    def record_type(self) -> tuple[str | None, ...]:
        book = self.book
        version = max(book.versions, key=lambda row: row.version_no, default=None)
        service = (
            word_draft_service(book.category_id, book.ref_number, book.classification_code)
            if version is None and book_service.has_active_edit_session(self.db, book.id)
            else None
        ) or resolve_service(
            book.subject, version.template_id if version else None, versioned=version is not None
        )
        from app.core.record_categories import record_category

        return (
            service,
            record_category(
                service_id=service,
                classification_code=book.classification_code,
                category_id=book.category_id,
            ),
        )

    def get(self, field: RuleField) -> Iterable[str | None]:
        book = self.book
        if field == "subject":
            return (book.subject,)
        if field == "keywords":
            return (book.subject, book.search_text, book.notes)
        if field == "record_type":
            return self.record_type
        if field == "reference":
            return (book.ref_number,)
        if field == "confidentiality":
            return (book.confidentiality,)
        if field == "priority":
            return (book.priority,)
        if field == "has_attachment":
            return ("yes" if book.attachment_paths or book.merged_attachment_paths else "no",)
        if field == "status":
            if book.voided_at:
                return ("voided",)
            # Match inbox_clause: unfinished, then completed, then all archived.
            queue = None
            for receipt in self.deliveries:
                if receipt.user_id != self.user.id:
                    continue
                if receipt.archived_at is not None:
                    queue = queue or "archived"
                elif receipt.done_at is not None:
                    queue = "completed"
                else:
                    queue = None
                    break
            return (book.approval_state, book.send_state, queue)
        return super().get(field)


class _PostFields(_Fields):
    def __init__(
        self, db: Session, user: User, post: BookPost, flow: LedgerFlow, department: str
    ) -> None:
        super().__init__(db, user)
        self.post = post
        self.flow = flow
        self.department = department

    @cached_property
    def participants(self) -> tuple[set[int], set[int]]:
        stmt = select(PostDelivery.user_id).where(PostDelivery.post_id == self.post.id)
        if self.flow.state != "recalled":
            stmt = stmt.where(PostDelivery.revoked_at.is_(None))
        return {self.post.sender_id}, set(self.db.scalars(stmt))

    @cached_property
    def links(self) -> list[int]:
        return [
            link.book_id
            for link in book_post_access.links(self.db, self.user, self.post)
            if link.book_id is not None
        ]

    def get(self, field: RuleField) -> Iterable[str | None]:
        if field == "department":
            return (self.flow.department, *self.flow.departments, *self.roles[0])
        if field == "subject":
            return (self.post.subject,)
        if field == "keywords":
            return (self.post.subject, self.post.body_text)
        if field == "record_type":
            # Revision-only permits reveal a pinned reference, not the current Record type.
            return (
                tuple(
                    value
                    for book in self.db.scalars(
                        select(Book).where(
                            Book.id.in_(self.links),
                            Book.deleted_at.is_(None),
                            book_service.full_read_access_clause(self.db, self.user),
                        )
                    )
                    for value in _RecordFields(self.db, self.user, book).record_type
                )
                if self.links
                else ()
            )
        if field == "reference":
            return (
                self.flow.ref,
                self.post.ref,
                *(
                    link.ref
                    for link in book_post_access.links(self.db, self.user, self.post)
                    if link.ref is not None
                ),
            )
        if field == "confidentiality":
            return (self.flow.level,)
        if field == "priority":
            return (self.flow.priority,)
        if field == "has_attachment":
            from app.db.models import PostBook

            # The reader always indicates that a restricted attachment exists, without its metadata.
            present = self.post.source_book_id is not None or self.db.scalar(
                select(
                    exists(
                        select(PostAttachment.id).where(
                            PostAttachment.post_id == self.post.id,
                            PostAttachment.id.not_in(self.flow.removed_file_ids),
                        )
                    )
                    | exists(select(PostBook.id).where(PostBook.post_id == self.post.id))
                )
            )
            return ("yes" if present else "no",)
        if field == "status":
            from app.db.ld_tasks import LedgerDepartmentTask

            task = self.db.get(LedgerDepartmentTask, (self.flow.root_id, self.department))
            return (
                self.flow.state,
                ("archived" if task.archived_at else task.state) if task else None,
            )
        return super().get(field)


def _matches(fields: _Fields, rule: LedgerFolderRule) -> bool:
    def check(condition: dict[str, str]) -> bool:
        field = cast(RuleField, condition["field"])
        needle = condition["value"].casefold()
        values = (value.casefold() for value in fields.get(field) if value)
        if field in ("confidentiality", "priority", "has_attachment", "status"):
            return any(needle == value for value in values)
        return any(needle in value for value in values)

    matches = (check(condition) for condition in rule.conditions)
    return all(matches) if rule.mode == "all" else any(matches)


def _existing(
    db: Session, user: User, kind: FolderKind, row: LedgerFolderRule
) -> Iterator[tuple[int, _Fields, str | None, str | None]]:
    keywords = any(condition["field"] == "keywords" for condition in row.conditions)
    if kind == "record":
        stmt = select(Book).where(
            Book.deleted_at.is_(None), book_service.full_read_access_clause(db, user)
        )
        if not keywords:
            stmt = stmt.options(defer(Book.search_text), defer(Book.notes))
        for book in db.scalars(stmt.order_by(Book.id.desc()).execution_options(yield_per=128)):
            yield book.id, _RecordFields(db, user, book), book.ref_number, book.subject
        return
    department = row.department
    assert department is not None  # Stored post rules require this workspace.
    stmt_post = (
        ld_folders_post.visible_envelopes(db, user)
        .where(ld_folders_post.department_clause(department))
        .options(defer(BookPost.body_html))
    )
    if not keywords:
        stmt_post = stmt_post.options(defer(BookPost.body_text))
    for post, flow in db.execute(
        stmt_post.order_by(BookPost.id.desc()).execution_options(yield_per=128)
    ):
        if flow.root_id is not None:
            yield (
                flow.root_id,
                _PostFields(db, user, post, flow, department),
                flow.ref or post.ref,
                post.subject,
            )


def _plan(
    db: Session, user: User, kind: FolderKind, row: LedgerFolderRule, *, collect: bool = False
) -> tuple[FolderRulePreview, list[tuple[int, int]]]:
    if not _may_define(db, user, kind, row.department):
        raise AppError("FORBIDDEN", "You cannot apply rules in this workspace.", http_status=403)
    destinations = set(row.folder_ids)
    if not destinations or destinations != _available_targets(
        db, user, kind, row.department, row.folder_ids
    ):
        raise AppError(
            "FOLDER_RULE_DESTINATION", "Choose filing destinations you can use.", http_status=422
        )
    if kind == "record":
        present = select(BookFolderItem.book_id, BookFolderItem.folder_id).where(
            BookFolderItem.folder_id.in_(destinations)
        )
    else:
        present = select(LedgerPostFolderItem.root_id, LedgerPostFolderItem.folder_id).where(
            LedgerPostFolderItem.folder_id.in_(destinations)
        )
    filed: dict[int, set[int]] = defaultdict(set)
    for identifier, target in db.execute(present):
        filed[identifier].add(target)
    token = hashlib.sha256(
        json.dumps([user.id, row.id, row.mode, row.conditions, sorted(destinations)]).encode()
    )
    seen: set[int] = set()
    sample: list[FolderRuleSample] = []
    additions: list[tuple[int, int]] = []
    n_additions = 0
    for identifier, fields, reference, subject in _existing(db, user, kind, row):
        if identifier in seen or not _matches(fields, row):
            continue
        seen.add(identifier)
        remaining = sorted(destinations - filed.get(identifier, set()))
        token.update(json.dumps([identifier, remaining]).encode())
        n_additions += len(remaining)
        if collect:
            additions.extend((identifier, target) for target in remaining)
        if len(sample) < 20:
            sample.append(FolderRuleSample(reference=reference, subject=subject))
    return FolderRulePreview(
        count=len(seen), additions=n_additions, sample=sample, token=token.hexdigest()
    ), additions


def preview_rule(db: Session, user: User, kind: FolderKind, rule_id: int) -> FolderRulePreview:
    preview, _ = _plan(db, user, kind, _load(db, user, kind, rule_id))
    return preview


def apply_existing(db: Session, user: User, kind: FolderKind, rule_id: int, token: str) -> int:
    preview, additions = _plan(db, user, kind, _load(db, user, kind, rule_id), collect=True)
    if preview.token != token:
        raise ConflictError(
            "FOLDER_RULE_PREVIEW_CHANGED", "Filing matches changed; preview them again."
        )
    stage = ld_folders_record.stage_filing if kind == "record" else ld_folders_post.stage_filing
    return sum(stage(db, user.id, item, target) for item, target in additions)


def _live_rules(
    db: Session, kind: FolderKind, departments: set[str] | None = None
) -> Iterator[tuple[LedgerFolderRule, User]]:
    stmt = (
        select(LedgerFolderRule, User)
        .join(User, LedgerFolderRule.owner_id == User.id)
        .where(
            LedgerFolderRule.kind == kind,
            LedgerFolderRule.enabled.is_(True),
            User.status == "active",
        )
    )
    if departments is not None:
        stmt = stmt.where(LedgerFolderRule.department.in_(departments))
    yield from db.execute(stmt).tuples()


def apply_record(db: Session, book: Book) -> None:
    if book.deleted_at is not None:
        return
    for rule, owner in _live_rules(db, "record"):
        if not _may_define(db, owner, "record", None):
            continue
        readable = db.scalar(
            select(Book.id).where(
                Book.id == book.id, book_service.full_read_access_clause(db, owner)
            )
        )
        if readable is not None and _matches(_RecordFields(db, owner, book), rule):
            for target in _available_targets(db, owner, "record", None, rule.folder_ids):
                ld_folders_record.stage_filing(db, owner.id, book.id, target)


def apply_post(db: Session, post: BookPost) -> None:
    from app.db.ld_flow import LedgerPostReference
    from app.services import ld_flow

    flow = ld_flow.get_flow(db, post.id)
    if flow is None or flow.root_id is None or flow.state != "released":
        return
    reference = db.get(LedgerPostReference, post.id)
    if reference is not None and reference.previous:
        return
    departments = set(flow.departments)
    if flow.department is not None:
        departments.add(flow.department)
    if not departments:
        return
    ready = False
    for rule, owner in _live_rules(db, "post", departments):
        if rule.department is None or not _may_define(db, owner, "post", rule.department):
            continue
        if not ready:
            db.flush()  # Make staged department tasks and per-user delivery access queryable.
            ready = True
        if ld_flow.can_view(db, owner, post) and _matches(
            _PostFields(db, owner, post, flow, rule.department), rule
        ):
            for target in _available_targets(db, owner, "post", rule.department, rule.folder_ids):
                ld_folders_post.stage_filing(db, owner.id, flow.root_id, target)
