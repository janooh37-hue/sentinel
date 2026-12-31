"""Shared work remains independent of both individual receipts and other departments."""

from datetime import datetime, timedelta

import pytest
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.errors import ConflictError
from app.core.clock import utcnow
from app.db.ld_flow import LedgerFlow
from app.db.ld_org import LedgerMemberRole, LedgerMembership
from app.db.models import (
    Book,
    BookCategory,
    BookPost,
    BookRecipient,
    Employee,
    PostDelivery,
    PostNotice,
    PostView,
    User,
)
from app.schemas.ld_org import OrgDepartmentChange
from app.schemas.ld_tasks import LedgerBulkRequest, LedgerWorkAction, TaskAction
from app.services import book_post_activity as activity
from app.services import (
    book_post_read,
    book_send_service,
    ld_flow,
    ld_org,
    ld_org_admin,
    ld_tasks,
    ld_tasks_bulk,
)
from app.services.book_post_common import stamp


def _user(db: Session, code: str, department: str) -> User:
    employee = Employee(id=code, name_en=f"Officer {code}", department=department, status="Active")
    db.add(employee)
    db.flush()
    user = User(
        employee_id=employee.id,
        email=f"{code.lower()}@example.test",
        password_hash="x",
        role="operator",
        status="active",
    )
    db.add(user)
    db.flush()
    return user


def _manager(db: Session, user: User, department: str) -> None:
    db.add(
        LedgerMemberRole(
            department=department, user_id=user.id, can_manage=True, assigned_at=utcnow()
        )
    )
    db.flush()


def _deliver(
    db: Session,
    sender: User,
    departments: list[str],
    *,
    named: tuple[User, ...] = (),
    parent: BookPost | None = None,
    released_at: datetime | None = None,
) -> BookPost:
    post = BookPost(
        sender_id=sender.id,
        parent_id=parent.id if parent else None,
        kind="reply" if parent else "new",
        subject="Monthly returns",
        body_html="<p>Check the unit returns</p>",
        body_text="Check the unit returns",
    )
    db.add(post)
    db.flush()
    stamp(post)
    db.add(
        LedgerFlow(
            post_id=post.id,
            department="Operations",
            departments=departments,
            root_id=parent.id if parent else post.id,
            ref=f"COR-{parent.id if parent else post.id:05}",
            state="released",
            released_at=released_at or utcnow(),
        )
    )
    destination = {u.id for department in departments for u in ld_org.inbox_members(db, department)}
    destination.update(u.id for u in named)
    db.add_all(PostDelivery(post_id=post.id, user_id=uid) for uid in destination)
    ld_tasks.release(db, post, departments, [u.id for u in named])
    activity.sent(db, sender, post)
    db.commit()
    return post


def _act(db: Session, user: User, post: BookPost, department: str, action: TaskAction) -> None:
    current = next(
        row
        for row in ld_tasks.work_read(db, user, post).departments
        if row.department == department
    )
    ld_tasks.act(
        db,
        user,
        post,
        LedgerWorkAction(department=department, action=action, revision=current.revision),
    )
    db.commit()


def _bulk(db: Session, user: User, action: LedgerBulkRequest, *, change: bool = False) -> None:
    result = ld_tasks_bulk.bulk(db, user, action)
    db.commit()
    if change:
        assert result.changed == action.ids
        assert not result.skipped
    else:
        assert not result.changed
        assert [item.reason for item in result.skipped] == ["open_required"]


def test_merging_does_not_move_historical_mail_roles_or_unfinished_work(db_session):
    db = db_session
    sender = _user(db, "G8961", "Operations")
    clerk = _user(db, "G8962", "Payroll")
    accountant = _user(db, "G8963", "Finance")
    _manager(db, clerk, "Payroll")
    old = _deliver(db, sender, ["Payroll"])
    personal = _deliver(db, sender, [], named=(clerk,))
    prior = _deliver(db, sender, ["Finance"])
    change = OrgDepartmentChange(
        key="Payroll", action="merge", target="Finance", primary_ids=[clerk.id], additional_ids=[]
    )
    with pytest.raises(ConflictError):
        ld_org_admin.change_department(db, sender, change)
    assert ld_org.memberships(db, clerk) == ["Payroll"]
    for step in ("claim", "start", "complete"):
        _act(db, clerk, old, "Payroll", step)
    ld_org_admin.change_department(db, sender, change)
    db.commit()
    new = _deliver(db, sender, ["Finance"])
    assert ld_flow.can_view(db, clerk, new)
    assert ld_flow.can_view(db, accountant, new)
    assert not ld_flow.can_view(db, clerk, prior)
    assert not ld_flow.can_view(db, accountant, old)
    assert ld_flow.can_view(db, clerk, personal)
    assert clerk.id not in ld_org.managers(db, "Finance")


def test_primary_inbox_keeps_personal_mail_but_not_another_departments_work(db_session):
    db = db_session
    sender = _user(db, "G8941", "Operations")
    user = _user(db, "G8942", "Finance")
    db.add(LedgerMembership(user_id=user.id, department="Clinic", starts_at=utcnow()))
    db.flush()
    primary = _deliver(db, sender, ["Finance"])
    other = _deliver(db, sender, ["Clinic"])
    personal = _deliver(db, sender, [], named=(user,))
    assert ld_tasks.filter_ids(db, user, "department", "Finance", scope="inbox") == {
        primary.id,
        personal.id,
    }
    assert ld_tasks.filter_ids(db, user, "department", "Clinic", scope="inbox") == {other.id}
    assert ld_tasks.filter_ids(db, user, "department", None, scope="inbox") == {
        primary.id,
        other.id,
        personal.id,
    }


def test_archived_post_to_ones_own_department_stays_out_of_the_others(db_session):
    db = db_session
    user = _user(db, "G8951", "Operations")
    db.add_all(
        LedgerMembership(user_id=user.id, department=name, starts_at=utcnow())
        for name in ("Finance", "Clinic")
    )
    db.flush()
    post = _deliver(db, user, ["Finance"])
    ld_tasks.archive_personally(db, user, post, True)
    db.commit()

    def archived(department):
        page = book_post_read.mailbox(
            db, user, "all", "", None, None, 0, 40, workspace="archived", department=department
        )
        return [row.id for row in page.items]

    assert archived("Finance") == [post.id]
    assert archived("Clinic") == []


def test_claim_is_first_writer_wins_and_other_members_keep_their_unread_state(
    db_session: Session,
) -> None:
    db = db_session
    sender = _user(db, "G8100", "Operations")
    first = _user(db, "G8101", "Finance")
    second = _user(db, "G8102", "Finance")
    post = _deliver(db, sender, ["Finance"])
    stale = ld_tasks.work_read(db, second, post).departments[0]

    _act(db, first, post, "Finance", "claim")
    with pytest.raises(ConflictError) as error:
        ld_tasks.act(
            db,
            second,
            post,
            LedgerWorkAction(department="Finance", action="claim", revision=stale.revision),
        )
    assert error.value.details["handler_id"] == first.id

    _act(db, first, post, "Finance", "start")
    assert ld_tasks.work_read(db, sender, post).departments[0].state == "in_progress"
    _act(db, first, post, "Finance", "complete")
    status = ld_tasks.work_read(db, sender, post).departments[0]
    assert status.completed_at is not None and status.completed_by is not None
    assert status.completed_by.id == first.id
    assert "archive" not in ld_tasks.work_read(db, first, post).departments[0].actions
    assert ld_tasks.filter_ids(db, second, "team", "Finance") == {post.id}
    assert not ld_tasks.filter_ids(db, second, "department", "Finance", scope="inbox")
    assert db.scalar(select(PostDelivery.read_at).where(PostDelivery.user_id == second.id)) is None
    assert db.scalar(select(PostView.id)) is None


def test_membership_cutoff_keeps_named_access_and_reopens_only_the_target_department(
    db_session: Session,
) -> None:
    db = db_session
    sender = _user(db, "G8200", "Operations")
    finance = _user(db, "G8201", "Finance")
    clinic = _user(db, "G8202", "Clinic")
    returned = _user(db, "G8203", "Reception")
    cutoff = utcnow() - timedelta(hours=1)
    initial = LedgerMembership(
        user_id=returned.id, department="Finance", starts_at=cutoff - timedelta(days=1)
    )
    db.add(initial)
    db.flush()
    _manager(db, finance, "Finance")
    _manager(db, clinic, "Clinic")
    old = _deliver(db, sender, ["Finance", "Clinic"], released_at=cutoff - timedelta(hours=2))
    named = _deliver(
        db, sender, ["Finance"], named=(returned,), released_at=cutoff - timedelta(hours=2)
    )
    assert ld_flow.can_view(db, returned, old)
    assert ld_flow.can_view(db, returned, named)
    for user, department in ((finance, "Finance"), (clinic, "Clinic")):
        _act(db, user, old, department, "claim")
        _act(db, user, old, department, "complete")
        _act(db, user, old, department, "archive")

    initial.removed_at = cutoff
    db.flush()
    assert not ld_flow.can_view(db, returned, old)
    assert ld_flow.can_view(db, returned, named)
    db.add(
        LedgerMembership(
            user_id=returned.id, department="Finance", starts_at=cutoff + timedelta(minutes=5)
        )
    )
    db.commit()
    assert not ld_flow.can_view(db, returned, old)
    assert not ld_tasks.has_department_delivery(db, returned, named)
    assert ld_tasks.filter_ids(db, returned, "archived", "Finance") == set()

    new = _deliver(db, sender, ["Finance"], parent=old)
    result = {row.department: row for row in ld_tasks.work_read(db, sender, old).departments}
    assert result["Finance"].state == "assigned"
    assert result["Finance"].handler is not None and result["Finance"].handler.id == finance.id
    assert result["Finance"].archived_at is None
    assert result["Clinic"].state == "completed" and result["Clinic"].archived_at is not None
    assert ld_flow.can_view(db, returned, new) and not ld_flow.can_view(db, returned, old)
    assert ld_tasks.filter_ids(db, returned, "department", "Finance", scope="inbox") == {new.id}
    assert ld_tasks.filter_ids(db, clinic, "archived", "Clinic") == {old.id}
    assert ld_tasks.filter_ids(db, finance, "department", "Finance", scope="inbox") == {
        new.id,
        named.id,
    }
    assert [
        notice.kind
        for notice in db.scalars(
            select(PostNotice).where(PostNotice.post_id == new.id, PostNotice.user_id == finance.id)
        )
    ] == ["reply"]


def test_fully_recalled_work_does_not_block_department_removal(db_session):
    db = db_session
    sender = _user(db, "G8240", "Operations")
    clerk = _user(db, "G8241", "Payroll")
    old = _deliver(db, sender, ["Payroll"])
    activity.revoke_deliveries(db, sender, old, [])
    ld_tasks.after_recall(db, old.id)
    db.commit()
    ld_org_admin.change_department(
        db,
        sender,
        OrgDepartmentChange(
            key="Payroll", action="remove", primary_ids=[clerk.id], additional_ids=[]
        ),
    )
    assert not ld_org.memberships(db, clerk)


def test_recalled_reply_leaves_older_department_work_actionable(db_session: Session) -> None:
    db = db_session
    sender = _user(db, "G8250", "Operations")
    handler = _user(db, "G8251", "Finance")
    root = _deliver(db, sender, ["Finance"])
    _act(db, handler, root, "Finance", "claim")
    reply = _deliver(db, sender, ["Finance"], parent=root)
    assert ld_tasks.filter_ids(db, handler, "department", "Finance", scope="inbox") == {reply.id}

    activity.revoke_deliveries(db, sender, reply, [])
    ld_tasks.after_recall(db, root.id)
    db.commit()

    assert not ld_flow.can_view(db, handler, reply)
    assert ld_tasks.filter_ids(db, handler, "department", "Finance", scope="inbox") == {root.id}
    _act(db, handler, root, "Finance", "start")
    assert ld_tasks.work_read(db, sender, root).departments[0].state == "in_progress"


def test_departure_returns_unfinished_work_to_queue_and_notifies_visible_manager(
    db_session: Session,
) -> None:
    db = db_session
    sender = _user(db, "G8300", "Operations")
    handler = _user(db, "G8301", "Reception")
    manager = _user(db, "G8302", "Finance")
    grant = LedgerMembership(
        user_id=handler.id, department="Finance", starts_at=utcnow() - timedelta(days=1)
    )
    db.add(grant)
    _manager(db, manager, "Finance")
    post = _deliver(db, sender, ["Finance"])
    _act(db, handler, post, "Finance", "claim")
    grant.removed_at = utcnow()
    db.flush()

    assert not ld_flow.can_view(db, handler, post)
    assert ld_tasks.work_read(db, manager, post).departments[0].handler is None
    ld_tasks.departed(db, handler.id, "Finance")
    db.commit()
    assert "claim" in ld_tasks.work_read(db, manager, post).departments[0].actions
    assert [
        notice.kind
        for notice in db.scalars(
            select(PostNotice).where(PostNotice.user_id == manager.id).order_by(PostNotice.id)
        )
    ] == ["new", "unassigned"]
    _act(db, manager, post, "Finance", "claim")
    attributed = ld_tasks.work_read(db, sender, post).departments[0].handler
    assert attributed is not None and attributed.id == manager.id


def test_bulk_read_is_not_a_post_opening_and_does_not_allow_completion(db_session: Session) -> None:
    db = db_session
    sender = _user(db, "G8400", "Operations")
    handler = _user(db, "G8401", "Finance")
    colleague = _user(db, "G8402", "Finance")
    post = _deliver(db, sender, ["Finance"])
    _act(db, handler, post, "Finance", "claim")
    read = LedgerBulkRequest(kind="post", ids=[post.id], action="read")
    complete = LedgerBulkRequest(kind="post", ids=[post.id], action="complete")
    _bulk(db, handler, read, change=True)
    assert db.scalar(select(PostDelivery.read_at).where(PostDelivery.user_id == handler.id)) is None
    assert (
        db.scalar(
            select(ld_tasks.post_read_at_expr())
            .select_from(PostDelivery)
            .where(PostDelivery.user_id == handler.id)
        )
        is not None
    )
    assert (
        db.scalar(
            select(ld_tasks.post_read_at_expr())
            .select_from(PostDelivery)
            .where(PostDelivery.user_id == colleague.id)
        )
        is None
    )
    _bulk(db, handler, complete)

    activity.opened(db, handler, post, book_id=123)
    db.commit()
    _bulk(db, handler, complete)  # Opening a linked document isn't opening the correspondence.
    activity.opened(db, handler, post)
    ld_tasks.opened_post(db, handler, post)
    db.commit()
    _bulk(db, handler, complete, change=True)
    assert ld_tasks.work_read(db, colleague, post).departments[0].state == "completed"

    _bulk(db, handler, LedgerBulkRequest(kind="post", ids=[post.id], action="archive"), change=True)
    assert ld_tasks.filter_ids(db, handler, "archived", None) == {post.id}
    assert ld_tasks.filter_ids(db, colleague, "archived", None) == set()


def test_earlier_completion_agrees_for_individual_but_not_shared_work(db_session: Session) -> None:
    db = db_session
    sender = _user(db, "G8510", "Operations")
    user = _user(db, "G8511", "Finance")
    db.add(BookCategory(id="GEN", prefix="GEN", name_en="General", name_ar="عام"))
    db.flush()

    def receipt(post: BookPost, ref: str, done_at: datetime | None) -> BookRecipient:
        book = Book(category_id="GEN", ref_number=ref)
        db.add(book)
        db.flush()
        row = BookRecipient(
            book_id=book.id,
            user_id=user.id,
            sent_by_user_id=sender.id,
            purpose="action",
            done_at=done_at,
        )
        db.add(row)
        db.flush()
        delivery = db.scalars(select(PostDelivery).where(PostDelivery.post_id == post.id)).one()
        delivery.legacy_id = row.id
        db.commit()
        return row

    shared = _deliver(db, sender, ["Finance"], named=(user,))
    receipt(shared, "GEN-8510", utcnow())
    single = _deliver(db, sender, [], named=(user,))
    receipt(single, "GEN-8511", utcnow())
    assert ld_tasks.filter_ids(db, user, "department", "Finance", scope="inbox") == {shared.id}
    assert [track.done_at for track in activity.tracking(db, sender, shared)] == [None]
    assert activity.tracking(db, sender, single)[0].done_at is not None
    again = LedgerBulkRequest(kind="post", ids=[single.id], action="complete")
    assert [item.reason for item in ld_tasks_bulk.bulk(db, user, again).skipped] == ["no_change"]

    # Completed here only: opening it settles its Record receipt.
    earlier = _deliver(db, sender, [], named=(user,))
    pending = receipt(earlier, "GEN-8512", None)
    db.scalars(
        select(PostDelivery).where(PostDelivery.post_id == earlier.id)
    ).one().done_at = utcnow()
    db.commit()
    activity.opened(db, user, earlier)
    db.commit()
    assert pending.done_at is not None and pending.read_at is not None


def test_bulk_record_completion_requires_a_real_open_of_that_receipt(db_session: Session) -> None:
    db = db_session
    sender = _user(db, "G8500", "Operations")
    user = _user(db, "G8501", "Finance")
    db.add(BookCategory(id="GEN", prefix="GEN", name_en="General", name_ar="عام"))
    db.flush()
    book = Book(category_id="GEN", ref_number="GEN-8500")
    db.add(book)
    db.flush()
    row = BookRecipient(
        book_id=book.id, user_id=user.id, sent_by_user_id=sender.id, purpose="action"
    )
    db.add(row)
    db.commit()

    _bulk(db, user, LedgerBulkRequest(kind="record", ids=[book.id], action="read"), change=True)
    assert row.read_at is None
    complete = LedgerBulkRequest(kind="record", ids=[book.id, book.id + 1], action="complete")
    result = ld_tasks_bulk.bulk(db, user, complete)
    assert [(item.id, item.reason) for item in result.skipped] == [
        (book.id, "open_required"),
        (book.id + 1, "unavailable"),
    ]

    ld_tasks.opened_record(db, user, book.id)
    db.commit()
    real_first_read = row.read_at
    assert real_first_read is not None
    _bulk(db, user, LedgerBulkRequest(kind="record", ids=[book.id], action="unread"), change=True)
    assert row.read_at == real_first_read
    assert ld_tasks.record_read_times(db, [row]) == {row.id: None}
    assert book_send_service.unread_received_count(db, user) == 1
    assert book_send_service.unread_received(db, user) == []
    assert db.scalar(select(ld_tasks.record_read_at_expr()).select_from(BookRecipient)) is None
    assert book_send_service.mark_read(db, user.id, book.id) == real_first_read
    assert book_send_service.unread_received_count(db, user) == 0
    assert row.read_at == real_first_read
    _bulk(db, user, LedgerBulkRequest(kind="record", ids=[book.id], action="complete"), change=True)
    assert row.done_at is not None and row.read_at == real_first_read
