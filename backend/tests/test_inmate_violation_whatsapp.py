"""Approved Inmate Conduct Violations post their signed PDF to the chosen group.

``openwa_client`` is monkeypatched (dev has no WhatsApp); the background
executor is replaced by a recorder so each test runs the queued delivery
deterministically on its own thread.
"""

from __future__ import annotations

import io
import threading
from collections.abc import Iterator
from datetime import datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pymupdf
import pytest
from fastapi.testclient import TestClient
from PIL import Image
from sqlalchemy import delete, select
from sqlalchemy.orm import Session, sessionmaker

from app.api.deps import get_optional_user
from app.config import get_settings
from app.core.roles import ADMIN_ROLE, MANAGER_ROLE, OPERATOR_ROLE
from app.db import session as session_mod
from app.db.models import (
    AuditLog,
    Book,
    BookCategory,
    BookVersion,
    Employee,
    GroupAnnouncement,
    GroupAnnouncementSend,
    Manager,
    User,
)
from app.db.session import get_db
from app.main import create_app
from app.services import (
    announce_service,
    book_service,
    document_service,
    inmate_violation_whatsapp,
    notify_dispatch,
    openwa_client,
    scheduler_service,
    user_signature_service,
)

GROUP = ("120363@g.us", "غرفة العمليات")


def _write_pdf(docx_path: Path) -> Path:
    out = docx_path.with_suffix(".pdf")
    doc = pymupdf.open()
    doc.new_page().insert_text((72, 72), "SIGNED")
    doc.save(out)
    doc.close()
    return out


@pytest.fixture()
def env(api_db: Session, monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Iterator[Any]:
    monkeypatch.setenv("GSSG_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setenv("GSSG_OPENWA_ENABLED", "true")
    get_settings.cache_clear()
    (tmp_path / "data").mkdir()
    monkeypatch.setattr(document_service, "convert_docx_to_pdf", _write_pdf)
    api_db.add(BookCategory(id="INV", prefix="INV"))
    api_db.add(Employee(id="G-2001", name_en="Reporter", name_ar="مقدم التقرير"))
    api_db.commit()
    # The scheduler binds its session factory at import: point it at this database.
    monkeypatch.setattr(
        scheduler_service,
        "SessionLocal",
        sessionmaker(bind=api_db.get_bind(), autoflush=False, expire_on_commit=False),
    )

    queued: list[int] = []
    monkeypatch.setattr(
        inmate_violation_whatsapp,
        "_executor",
        SimpleNamespace(submit=lambda fn, version_id: queued.append(version_id)),
    )
    sends: list[dict[str, Any]] = []

    def send_file(cid: str, *, data: bytes, filename: str, caption: str, mentions: Any = None):
        sends.append({"cid": cid, "data": data, "filename": filename, "caption": caption})
        return openwa_client.SendResult(ok=True, message_id="m1")

    monkeypatch.setattr(openwa_client, "send_file", send_file)
    yield SimpleNamespace(db=api_db, queued=queued, sends=sends)
    get_settings.cache_clear()


def _run_queued(env: Any) -> None:
    for version_id in env.queued:
        inmate_violation_whatsapp.deliver(version_id)
    env.queued.clear()


def _manager_user(db: Session) -> tuple[User, Manager]:
    user = User(email="mgr@x.ae", password_hash="x", role=MANAGER_ROLE, status="active")
    db.add(user)
    db.commit()
    buf = io.BytesIO()
    Image.new("RGBA", (80, 40), (0, 0, 0, 255)).save(buf, format="PNG")
    user_signature_service.save_signature(db, user, "sig.png", buf.getvalue())
    sig = get_settings().data_dir / "mgr_sig.png"
    Image.new("RGBA", (80, 40), (0, 0, 0, 255)).save(sig)
    mgr = Manager(
        name_en="Manager",
        name_ar="المدير",
        title="مدير فرع شؤون النزلاء",
        sig_path=str(sig),
        active=True,
        user_id=user.id,
    )
    db.add(mgr)
    db.commit()
    return user, mgr


def _generate(db: Session, mgr: Manager, *, approve: bool) -> Book:
    result = document_service.generate_document(
        db,
        employee_id=None,
        template_id=inmate_violation_whatsapp.TEMPLATE_ID,
        fields={
            "reporter_id": "G-2001",
            "report_date": "2026-09-30",
            "inmates": [{"name": "Ali Hassan", "nationality": "x", "wing": "A", "uid": "1"}],
        },
        manager_id=mgr.id,
        submitter_id=None,
        embed_signature={"manager": True},
        commit=True,
        current_user=None,
    )
    book = db.get(Book, result.book_id)
    assert book is not None
    assert book.approval_state == "none"
    if approve:
        assert mgr.user_id is not None
        book_service.submit_for_approval(
            db,
            book.id,
            priority="Normal",
            approver_user_id=None,
            reviewer_user_ids=[],
            submitted_by_user_id=mgr.user_id,
        )
        book_service.sign_book(db, book.id, user_id=mgr.user_id, version_id=book.versions[-1].id)
    return book


def _configure(db: Session) -> None:
    inmate_violation_whatsapp.set_group(db, GROUP, actor="test")


def test_chain_approval_sends_signed_pdf_once_to_configured_group(env: Any) -> None:
    _configure(env.db)
    _, mgr = _manager_user(env.db)
    book = _generate(env.db, mgr, approve=True)
    assert book.approval_state == "approved"
    assert env.queued == [book.versions[-1].id]

    _run_queued(env)
    inmate_violation_whatsapp.deliver(book.versions[-1].id)  # replay: never twice

    assert len(env.sends) == 1
    sent = env.sends[0]
    assert sent["cid"] == GROUP[0]
    assert sent["data"].startswith(b"%PDF")
    assert sent["filename"] == f"{book.ref_number}.pdf"
    assert book.ref_number in sent["caption"] and "Ali Hassan" in sent["caption"]
    assert "30/09/2026" in sent["caption"]
    row = env.db.scalars(select(GroupAnnouncementSend)).one()
    assert (row.group_id, row.status) == (GROUP[0], "sent")


def test_caption_caps_inmate_names_and_skips_bad_date() -> None:
    version = BookVersion(
        fields={"inmates": [{"name": f"N{i}"} for i in range(7)], "report_date": "bad"}
    )
    text = inmate_violation_whatsapp.caption(Book(ref_number="NAT/1"), version)
    assert "N4" in text and "N5" not in text and "وآخرون (\u20682\u2069)" in text
    assert "التاريخ" not in text and "Inmate Conduct Violations" not in text


def test_no_group_configured_sends_nothing(env: Any) -> None:
    _, mgr = _manager_user(env.db)
    book = _generate(env.db, mgr, approve=True)
    assert book.approval_state == "approved"
    assert env.queued == []
    inmate_violation_whatsapp.deliver(book.versions[-1].id)
    assert env.sends == []


def test_rolled_back_approval_sends_nothing(env: Any) -> None:
    _configure(env.db)
    _, mgr = _manager_user(env.db)
    book = _generate(env.db, mgr, approve=False)
    version = book.versions[-1]
    version.status = "approved"
    inmate_violation_whatsapp.queue_send(env.db, version)
    env.db.rollback()
    env.db.commit()
    assert env.queued == []


def test_send_failure_keeps_approval(env: Any, monkeypatch: pytest.MonkeyPatch) -> None:
    _configure(env.db)
    _, mgr = _manager_user(env.db)

    def boom(*_args: Any, **_kwargs: Any) -> None:
        raise RuntimeError("gateway down")

    monkeypatch.setattr(openwa_client, "send_file", boom)
    book = _generate(env.db, mgr, approve=True)
    _run_queued(env)  # must not raise

    env.db.expire_all()
    assert env.db.get(Book, book.id).approval_state == "approved"  # type: ignore[union-attr]
    row = env.db.scalars(select(GroupAnnouncementSend)).one()
    # It raised during the call, so the group may have it.
    assert (row.status, row.error) == ("failed", notify_dispatch._OUTCOME_UNKNOWN)


def test_manager_signing_sends_once(env: Any) -> None:
    _configure(env.db)
    mgr_user, mgr = _manager_user(env.db)
    operator = User(email="op@x.ae", password_hash="x", role=OPERATOR_ROLE, status="active")
    env.db.add(operator)
    env.db.commit()
    book = _generate(env.db, mgr, approve=False)
    assert book.approval_state == "none" and env.queued == []

    book_service.submit_for_approval(
        env.db,
        book.id,
        priority="Normal",
        approver_user_id=mgr_user.id,
        reviewer_user_ids=[],
        submitted_by_user_id=operator.id,
    )
    assert env.queued == []
    version_id = book.versions[-1].id
    book_service.sign_book(env.db, book.id, user_id=mgr_user.id, version_id=version_id)
    assert env.queued == [version_id]
    _run_queued(env)
    assert len(env.sends) == 1 and env.sends[0]["data"].startswith(b"%PDF")


def test_scan_back_signed_copy_sends_once(env: Any) -> None:
    _configure(env.db)
    _, mgr = _manager_user(env.db)
    book = _generate(env.db, mgr, approve=False)
    scan = _write_pdf(get_settings().data_dir / "scan.docx").read_bytes()

    book_service.add_attachment(env.db, book.id, "scan.pdf", scan, as_signed=True)
    assert env.queued == [book.versions[-1].id]
    _run_queued(env)
    assert len(env.sends) == 1 and env.sends[0]["cid"] == GROUP[0]


def test_picker_routes_validate_and_store_group(env: Any, monkeypatch: pytest.MonkeyPatch) -> None:
    admin = User(email="a@x.ae", password_hash="x", role=ADMIN_ROLE, status="active")
    env.db.add(admin)
    env.db.commit()
    monkeypatch.setattr(openwa_client, "list_groups", lambda: [openwa_client.Group(*GROUP)])
    app = create_app()
    app.dependency_overrides[get_db] = lambda: env.db
    app.dependency_overrides[get_optional_user] = lambda: admin
    client = TestClient(app)

    assert client.get("/api/v1/announcements/inmate-violation-group").json() == {"group": None}
    bad = client.put("/api/v1/announcements/inmate-violation-group", json={"group_id": "x@g.us"})
    assert bad.status_code == 422
    ok = client.put("/api/v1/announcements/inmate-violation-group", json={"group_id": GROUP[0]})
    assert ok.json() == {"group": {"id": GROUP[0], "name": GROUP[1]}}
    assert inmate_violation_whatsapp.get_group(env.db) == GROUP
    cleared = client.put("/api/v1/announcements/inmate-violation-group", json={"group_id": None})
    assert cleared.json() == {"group": None}
    assert inmate_violation_whatsapp.get_group(env.db) is None


def test_picker_route_requires_broadcast_capability(env: Any) -> None:
    operator = User(email="op2@x.ae", password_hash="x", role=OPERATOR_ROLE, status="active")
    env.db.add(operator)
    env.db.commit()
    app = create_app()
    app.dependency_overrides[get_db] = lambda: env.db
    app.dependency_overrides[get_optional_user] = lambda: operator
    resp = TestClient(app).put(
        "/api/v1/announcements/inmate-violation-group", json={"group_id": GROUP[0]}
    )
    assert resp.status_code == 403


class _Stopped(BaseException):
    """The process dies: nothing after this point runs."""


def _post(db: Session) -> GroupAnnouncementSend:
    db.expire_all()
    return db.scalars(select(GroupAnnouncementSend)).one()


def _approved_post(env: Any) -> Book:
    _configure(env.db)
    _, mgr = _manager_user(env.db)
    return _generate(env.db, mgr, approve=True)


def _gateway_answers(
    env: Any, monkeypatch: pytest.MonkeyPatch, answer: openwa_client.SendResult
) -> list[int]:
    calls: list[int] = []

    def send_file(*_args: Any, **_kwargs: Any) -> openwa_client.SendResult:
        calls.append(1)
        return answer

    monkeypatch.setattr(openwa_client, "send_file", send_file)
    return calls


_REFUSED = openwa_client.SendResult(ok=False, error="connection refused", not_taken=True)


def test_post_is_saved_with_the_approval_and_survives_a_restart(env: Any) -> None:
    book = _approved_post(env)
    env.queued.clear()  # the server stopped before the background thread ran

    post = _post(env.db)
    parent = env.db.get_one(GroupAnnouncement, post.announcement_id)
    assert (post.status, parent.idempotency_key) == (
        "queued",
        f"inmate_violation:{book.versions[-1].id}",
    )
    scheduler_service._run_notify_retry()
    scheduler_service._run_notify_retry()
    assert len(env.sends) == 1 and env.sends[0]["data"].startswith(b"%PDF")
    assert _post(env.db).status == "sent"


def test_a_refused_connection_is_retried_until_it_gets_through(
    env: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    real = openwa_client.send_file
    calls = _gateway_answers(env, monkeypatch, _REFUSED)
    _approved_post(env)
    _run_queued(env)
    post = _post(env.db)
    assert (post.status, post.attempts, post.error) == ("queued", 1, "connection refused")

    assert inmate_violation_whatsapp.retry_due(env.db) == 0  # not due yet
    assert len(calls) == 1
    monkeypatch.setattr(openwa_client, "send_file", real)
    assert inmate_violation_whatsapp.retry_due(env.db, now=post.next_retry_at) == 1
    assert len(env.sends) == 1
    assert (_post(env.db).status, _post(env.db).attempts) == ("sent", 2)


def test_retries_stop_at_the_cap(env: Any, monkeypatch: pytest.MonkeyPatch) -> None:
    calls = _gateway_answers(env, monkeypatch, _REFUSED)
    _approved_post(env)
    _run_queued(env)
    first_retry = last = _post(env.db).next_retry_at
    while (post := _post(env.db)).status == "queued":
        last = post.next_retry_at
        inmate_violation_whatsapp.retry_due(env.db, now=last)
    assert (len(calls), last - first_retry) == (4, timedelta(hours=1))
    assert post.status == "failed" and post.error.startswith("Gave up after 4 attempts")
    # Nothing was delivered, so approving the record again queues the alert again.
    version = env.db.scalars(select(BookVersion)).one()
    inmate_violation_whatsapp.queue_send(env.db, version)
    env.db.commit()
    assert (_post(env.db).status, _post(env.db).attempts) == ("queued", 0)


def test_retries_stop_at_the_time_window(env: Any) -> None:
    _approved_post(env)
    env.queued.clear()
    late = _post(env.db).created_at + timedelta(minutes=90)
    assert inmate_violation_whatsapp.retry_due(env.db, now=late + timedelta(seconds=1)) == 1
    assert env.sends == [] and "too long" in _post(env.db).error


@pytest.mark.parametrize(
    ("answer", "error"),
    [
        (
            openwa_client.SendResult(ok=False, error="timed out", unknown=True),
            "Interrupted while sending; outcome unknown",
        ),
        (openwa_client.SendResult(ok=False, error="HTTP 500: boom"), "HTTP 500: boom"),
    ],
)
def test_a_post_the_gateway_may_have_taken_is_not_retried(
    env: Any, monkeypatch: pytest.MonkeyPatch, answer: openwa_client.SendResult, error: str
) -> None:
    calls = _gateway_answers(env, monkeypatch, answer)
    _approved_post(env)
    _run_queued(env)
    inmate_violation_whatsapp.retry_due(env.db, now=_post(env.db).created_at + timedelta(hours=1))
    assert (len(calls), _post(env.db).status, _post(env.db).error) == (1, "failed", error)


def test_a_stop_during_the_send_is_unknown_and_not_retried(
    env: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls: list[int] = []

    def die(*_args: Any, **_kwargs: Any) -> None:
        calls.append(1)
        raise _Stopped

    monkeypatch.setattr(openwa_client, "send_file", die)
    book = _approved_post(env)
    with pytest.raises(_Stopped):
        inmate_violation_whatsapp.deliver(book.versions[-1].id)
    claimed_at = _post(env.db).claimed_at
    assert claimed_at is not None and inmate_violation_whatsapp.retry_due(env.db) == 0

    later = claimed_at + notify_dispatch.CLAIM_TIMEOUT + timedelta(seconds=1)
    assert announce_service.fail_interrupted_sends(env.db, now=later) == 1
    assert inmate_violation_whatsapp.retry_due(env.db, now=later) == 0
    assert (len(calls), _post(env.db).error) == (1, notify_dispatch._OUTCOME_UNKNOWN)


def test_two_threads_post_once(env: Any, monkeypatch: pytest.MonkeyPatch) -> None:
    book = _approved_post(env)
    version_id = book.versions[-1].id
    real = announce_service.resolve_version_pdf
    both_read = threading.Barrier(2)

    def resolve(db: Session, book_: Book, version: BookVersion) -> tuple[str, bytes]:
        both_read.wait(timeout=10)  # both saw the row queued; neither has claimed it
        return real(db, book_, version)

    monkeypatch.setattr(announce_service, "resolve_version_pdf", resolve)
    threads = [
        threading.Thread(target=inmate_violation_whatsapp.deliver, args=(version_id,))
        for _ in range(2)
    ]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=30)
    assert len(env.sends) == 1
    assert _post(env.db).status == "sent"


@pytest.mark.parametrize(
    ("change", "after"),
    [("secret", ("failed", 0)), ("new scan", ("sent", 1))],
)
def test_a_record_changed_while_its_pdf_is_built_is_not_posted(
    env: Any, monkeypatch: pytest.MonkeyPatch, change: str, after: tuple[str, int]
) -> None:
    book = _approved_post(env)
    book_id, version_id = book.id, book.versions[-1].id
    real = announce_service.resolve_version_pdf

    def resolve(db: Session, book_: Book, version: BookVersion) -> tuple[str, bytes]:
        built = real(db, book_, version)
        with session_mod.SessionLocal() as other:
            if change == "secret":
                other.get_one(Book, book_id).confidentiality = "secret"
            else:
                other.get_one(BookVersion, version_id).signed_at = datetime(2030, 1, 1)
            other.commit()
        return built

    monkeypatch.setattr(announce_service, "resolve_version_pdf", resolve)
    _run_queued(env)
    assert env.sends == []
    assert (_post(env.db).status, _post(env.db).attempts) == ("queued", 0)

    monkeypatch.setattr(announce_service, "resolve_version_pdf", real)
    assert inmate_violation_whatsapp.retry_due(env.db) == 1
    assert (_post(env.db).status, len(env.sends)) == after


def test_a_pdf_that_cannot_be_built_is_tried_again(
    env: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    def broken(*_args: Any) -> None:
        raise announce_service.BookPdfError("locked")

    _approved_post(env)
    monkeypatch.setattr(announce_service, "resolve_version_pdf", broken)
    _run_queued(env)
    post = _post(env.db)
    assert env.sends == [] and (post.status, post.attempts) == ("queued", 1)
    assert "locked" in post.error


@pytest.mark.parametrize(
    ("change", "reason"),
    [
        ("confidentiality", "no longer general"),
        ("version", "no longer approved"),
        ("voided", "no longer approved"),
        ("group", "No WhatsApp group"),
        ("whatsapp", "turned off"),
    ],
)
def test_each_attempt_checks_the_post_is_still_due(
    env: Any, monkeypatch: pytest.MonkeyPatch, change: str, reason: str
) -> None:
    book = _approved_post(env)
    env.queued.clear()
    if change == "confidentiality":
        book.confidentiality = "secret"
    elif change == "version":
        book.versions[-1].status = "rejected"
    elif change == "voided":
        book.voided_at = notify_dispatch._now()
    elif change == "group":
        inmate_violation_whatsapp.set_group(env.db, None, actor="test")
    else:
        monkeypatch.setenv("GSSG_OPENWA_ENABLED", "false")
        get_settings.cache_clear()
    env.db.commit()

    assert inmate_violation_whatsapp.retry_due(env.db) == 1
    post = _post(env.db)
    assert env.sends == [] and post.status == "failed" and reason in post.error


def test_a_version_posted_before_the_outbox_is_not_posted_again(env: Any) -> None:
    _configure(env.db)
    _, mgr = _manager_user(env.db)
    book = _generate(env.db, mgr, approve=False)
    version = book.versions[-1]
    env.db.add(
        AuditLog(
            action=inmate_violation_whatsapp.SENT_ACTION,
            entity_type="book_version",
            entity_id=str(version.id),
        )
    )
    env.db.commit()
    version.status = "approved"
    inmate_violation_whatsapp.queue_send(env.db, version)
    env.db.commit()
    assert env.queued == [] and env.db.scalars(select(GroupAnnouncementSend)).all() == []


def test_rolled_back_approval_queues_no_post(env: Any) -> None:
    _configure(env.db)
    _, mgr = _manager_user(env.db)
    book = _generate(env.db, mgr, approve=False)
    version = book.versions[-1]
    version.status = "approved"
    inmate_violation_whatsapp.queue_send(env.db, version)
    env.db.rollback()
    scheduler_service._run_notify_retry()
    assert env.sends == [] and env.db.scalars(select(GroupAnnouncementSend)).all() == []


def test_a_revised_and_approved_version_posts_once(env: Any) -> None:
    book = _approved_post(env)
    _run_queued(env)
    first = book.versions[-1]
    revision = BookVersion(
        book_id=book.id,
        version_no=first.version_no + 1,
        template_id=first.template_id,
        status="approved",
        document_id=first.document_id,
        fields=first.fields,
    )
    env.db.add(revision)
    env.db.flush()
    inmate_violation_whatsapp.queue_send(env.db, first)  # already posted
    inmate_violation_whatsapp.queue_send(env.db, revision)
    inmate_violation_whatsapp.queue_send(env.db, revision)  # same transaction
    env.db.commit()
    assert env.queued == [revision.id]
    env.db.refresh(book)
    _run_queued(env)
    inmate_violation_whatsapp.deliver(revision.id)
    scheduler_service._run_notify_retry()
    assert len(env.sends) == 2


def _scan_approved(env: Any) -> Book:
    """Approved by filing a signed scan, so it can be unfiled and filed again."""
    _configure(env.db)
    _, mgr = _manager_user(env.db)
    book = _generate(env.db, mgr, approve=False)
    _file_scan(env, book)
    return book


def _file_scan(env: Any, book: Book) -> None:
    data = _write_pdf(get_settings().data_dir / "scan.docx").read_bytes()
    book_service.add_attachment(env.db, book.id, "a.pdf", data, as_signed=True)


@pytest.mark.parametrize("cause", ["unapproved", "group", "refused"])
def test_an_alert_that_ended_undelivered_is_posted_on_reapproval(
    env: Any, monkeypatch: pytest.MonkeyPatch, cause: str
) -> None:
    real = openwa_client.send_file
    if cause == "refused":
        _gateway_answers(env, monkeypatch, _REFUSED)
    book = _scan_approved(env)
    if cause == "refused":
        _run_queued(env)  # tried once and certainly not taken
        assert (_post(env.db).status, _post(env.db).attempts) == ("queued", 1)
        monkeypatch.setattr(openwa_client, "send_file", real)
    env.queued.clear()
    if cause == "group":
        inmate_violation_whatsapp.set_group(env.db, None, actor="test")
    else:
        book_service.unfile_signed_copy(env.db, book.id)
    inmate_violation_whatsapp.retry_due(env.db, now=notify_dispatch._now() + timedelta(hours=1))
    assert _post(env.db).status == "failed"
    if cause == "group":
        inmate_violation_whatsapp.set_group(env.db, GROUP, actor="test")
        book_service.unfile_signed_copy(env.db, book.id)
    parent = env.db.get_one(GroupAnnouncement, _post(env.db).announcement_id)
    parent.created_at -= timedelta(hours=13)  # the first window is over
    env.db.commit()

    _file_scan(env, book)
    _run_queued(env)

    post = _post(env.db)
    assert (len(env.sends), post.status, post.attempts, post.error) == (1, "sent", 1, None)


@pytest.mark.parametrize("ending", ["sent", "unknown", "stopped"])
def test_an_alert_that_may_have_arrived_is_not_posted_again(
    env: Any, monkeypatch: pytest.MonkeyPatch, ending: str
) -> None:
    calls: list[int] = []

    def answer(*_args: Any, **_kwargs: Any) -> openwa_client.SendResult:
        calls.append(1)
        if ending == "stopped":
            raise _Stopped
        return openwa_client.SendResult(ok=ending == "sent", unknown=ending == "unknown")

    monkeypatch.setattr(openwa_client, "send_file", answer)
    book = _scan_approved(env)
    version_id = book.versions[-1].id
    if ending == "stopped":
        with pytest.raises(_Stopped):
            inmate_violation_whatsapp.deliver(version_id)
        env.queued.clear()
        later = _post(env.db).claimed_at + notify_dispatch.CLAIM_TIMEOUT + timedelta(seconds=1)
        announce_service.fail_interrupted_sends(env.db, now=later)
    else:
        _run_queued(env)
    ended = _post(env.db).status

    book_service.unfile_signed_copy(env.db, book.id)
    _file_scan(env, book)
    _run_queued(env)
    inmate_violation_whatsapp.retry_due(env.db, now=notify_dispatch._now() + timedelta(hours=1))

    assert (len(calls), _post(env.db).status) == (1, ended)


def test_a_reapproval_while_the_post_is_being_ended_is_not_lost(
    env: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    book = _scan_approved(env)
    env.queued.clear()
    book_service.unfile_signed_copy(env.db, book.id)
    real = inmate_violation_whatsapp._no_longer_due
    approved_again: list[int] = []

    def check(*args: Any) -> str | None:
        reason = real(*args)
        if not approved_again:  # between the job's look and its write
            approved_again.append(1)
            _file_scan(env, book)
        return reason

    monkeypatch.setattr(inmate_violation_whatsapp, "_no_longer_due", check)
    inmate_violation_whatsapp.retry_due(env.db)
    inmate_violation_whatsapp.retry_due(env.db, now=notify_dispatch._now() + timedelta(hours=1))
    assert (len(env.sends), _post(env.db).status) == (1, "sent")


def test_a_sent_post_is_recorded_without_reading_the_record_again(
    env: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    book_id = _approved_post(env).id

    def send_while_the_record_goes(*_args: Any, **_kwargs: Any) -> openwa_client.SendResult:
        env.db.execute(delete(Book).where(Book.id == book_id))
        env.db.commit()
        return openwa_client.SendResult(ok=True, message_id="m1")

    monkeypatch.setattr(openwa_client, "send_file", send_while_the_record_goes)
    # A session that reloads after a commit shows any later read of the record.
    monkeypatch.setattr(session_mod, "SessionLocal", sessionmaker(bind=env.db.get_bind()))
    _run_queued(env)
    assert _post(env.db).status == "sent"


def test_each_claim_in_a_retry_run_has_its_own_time(
    env: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A long run must not stamp a late claim as old enough to be interrupted."""
    _configure(env.db)
    _, mgr = _manager_user(env.db)
    _generate(env.db, mgr, approve=True)
    _generate(env.db, mgr, approve=True)
    env.queued.clear()
    start = notify_dispatch._now()
    ticks: list[int] = []

    def clock() -> datetime:
        ticks.append(1)
        return start + timedelta(minutes=len(ticks))

    monkeypatch.setattr(notify_dispatch, "_now", clock)
    assert inmate_violation_whatsapp.retry_due(env.db) == 2
    claims = env.db.scalars(
        select(GroupAnnouncementSend.claimed_at).order_by(GroupAnnouncementSend.id)
    ).all()
    assert claims[0] < claims[1]


def test_the_approval_callback_makes_a_first_attempt_only(
    env: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls = _gateway_answers(env, monkeypatch, _REFUSED)
    _approved_post(env)
    scheduler_service._run_notify_retry()  # the scheduler got there first
    post = _post(env.db)
    post.next_retry_at = notify_dispatch._now() - timedelta(seconds=1)  # due: the job's turn
    env.db.commit()

    _run_queued(env)

    assert (len(calls), _post(env.db).attempts) == (1, 1)


def test_a_post_just_put_off_is_not_claimed_again(
    env: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls = _gateway_answers(env, monkeypatch, _REFUSED)
    _approved_post(env)
    env.queued.clear()
    real = inmate_violation_whatsapp._attempt

    def after_another_sender(db: Session, row_id: int, *, now: datetime) -> bool:
        with Session(env.db.get_bind()) as other:  # between the job's list and its claim
            real(other, row_id, now=now)
        return real(db, row_id, now=now)

    monkeypatch.setattr(inmate_violation_whatsapp, "_attempt", after_another_sender)
    inmate_violation_whatsapp.retry_due(env.db)

    assert (len(calls), _post(env.db).attempts) == (1, 1)
