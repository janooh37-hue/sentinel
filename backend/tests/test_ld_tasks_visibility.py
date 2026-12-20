from sqlalchemy.orm import Session

from app.core.clock import utcnow
from app.db.ld_tasks import LedgerDepartmentTask, LedgerTaskEnvelope, LedgerTaskRecipient
from app.db.models import BookPost, Employee, PostDelivery
from app.services.ld_tasks_visibility import filter_ids
from tests.conftest import make_user


def test_archived_unfinished_work_leaves_inbox_until_restored(db_session: Session) -> None:
    db = db_session
    sender = make_user(db, email="sender@example.test")
    user = make_user(db, email="handler@example.test")
    department = "Finance"
    user.employee = Employee(id="G8502", name_en="Handler", department=department, status="Active")
    post = BookPost(sender_id=sender.id, kind="new", subject="Returns", body_html="", body_text="")
    db.add(post)
    db.flush()
    delivery = PostDelivery(post_id=post.id, user_id=user.id)
    task = LedgerDepartmentTask(
        root_id=post.id, department=department, latest_post_id=post.id, state="in_progress"
    )
    db.add_all([delivery, task])
    db.flush()
    db.add(
        LedgerTaskEnvelope(
            post_id=post.id, department=department, root_id=post.id, released_at=utcnow()
        )
    )
    db.add(LedgerTaskRecipient(delivery_id=delivery.id, department=department))
    db.commit()

    assert filter_ids(db, user, None, department, scope="inbox") == {post.id}
    task.archived_at = utcnow()
    db.commit()
    assert filter_ids(db, user, "archived", department) == {post.id}
    assert filter_ids(db, user, None, department, scope="inbox") == set()
    task.archived_at = None
    db.commit()
    assert filter_ids(db, user, "archived", department) == set()
    assert filter_ids(db, user, None, department, scope="inbox") == {post.id}
