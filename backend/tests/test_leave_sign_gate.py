"""Generated leave records are settled by their record's signing chain, not Leaves PATCH."""

import copy
import hashlib
import io
import threading
import zipfile
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, date, datetime
from types import SimpleNamespace
from unittest.mock import Mock

import docx
import pytest
from PIL import Image
from sqlalchemy import create_engine, select, text, update
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session, sessionmaker

from app.api.errors import AppError
from app.config import Settings
from app.core import docx_engine, form_policy, leave_lifecycle, signature_layout
from app.db import session as session_mod
from app.db.models import (
    REF_SEQUENCE_ID,
    AuditLog,
    Base,
    Book,
    BookCategory,
    BookEditSession,
    BookRefSequence,
    Document,
    Employee,
    Leave,
    LedgerEntry,
    Manager,
    OutboundMessage,
    ScanInbox,
    User,
)
from app.db.session import attach_sqlite_pragmas
from app.schemas.leave import LeaveUpdate
from app.services import (
    absence_service,
    artifact_service,
    book_service,
    document_service,
    included_papers_service,
    leave_service,
    notify_dispatch,
    openwa_client,
    perm_service,
    scan_inbox_service,
    sms_templates,
    word_book_service,
)
from tests.conftest import make_branch_manager, make_user


@pytest.fixture()
def gate_env(db_session, tmp_path, monkeypatch):
    return _make_gate_env(db_session, tmp_path, monkeypatch)


@pytest.fixture()
def wal_gate_env(tmp_path, monkeypatch):
    """``gate_env`` on a file-backed WAL database, for races between sessions."""
    engine = create_engine(
        f"sqlite:///{tmp_path / 'gate.db'}",
        future=True,
        connect_args={"check_same_thread": False},
    )
    attach_sqlite_pragmas(engine, wal=True)
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False, future=True)
    monkeypatch.setattr(session_mod, "engine", engine)
    monkeypatch.setattr(session_mod, "SessionLocal", factory)
    db = factory()
    perm_service.seed_role_defaults(db)
    try:
        yield _make_gate_env(db, tmp_path, monkeypatch)
    finally:
        db.close()
        engine.dispose()


def _make_gate_env(db_session, tmp_path, monkeypatch):
    settings = Settings(data_dir=tmp_path / "data", templates_dir=document_service._TEMPLATES_DIR)
    for module in (document_service, artifact_service, book_service):
        monkeypatch.setattr(module, "get_settings", lambda: settings)
    for template in ("Leave Permit Form", "Administrative Leave Form"):
        monkeypatch.setitem(form_policy.SIGNING_PATHS, template, "chain")
    employee = Employee(id="G-GATE", name_en="Gate Employee", status="Active")
    signer = User(email="signer@gate.test", password_hash="x", role="admin", status="active")
    branch = User(email="branch@gate.test", password_hash="x", role="manager", status="active")
    db_session.add_all([employee, signer, branch, BookCategory(id="HR", prefix="HR")])
    db_session.flush()
    manager = Manager(name_en="Gate Manager", user_id=signer.id)
    db_session.add(manager)
    make_branch_manager(db_session, branch)
    signature = tmp_path / "signature.png"
    Image.new("RGBA", (100, 40), (0, 0, 0, 255)).save(signature)
    monkeypatch.setattr(
        book_service.user_signature_service, "resolve_signature", lambda _: signature
    )
    render_signed = document_service.render_signed_artifact
    monkeypatch.setattr(
        document_service,
        "render_signed_artifact",
        lambda *args, **kwargs: render_signed(*args, **kwargs, converter=lambda _: None),
    )
    monkeypatch.setattr(notify_dispatch, "_autosend_enabled", lambda _: True)
    send = Mock()
    monkeypatch.setattr(notify_dispatch, "send_for_event", send)
    return SimpleNamespace(
        db=db_session, employee=employee, signer=signer, branch=branch, manager=manager, send=send
    )


def generate(env, template="Leave Permit Form", **kwargs):
    fields = {
        "date": "20/10/2026",
        "start_date": "20/10/2026",
        "end_date": "21/10/2026",
        "duration": "2",
        "duration_hours": "3",
        **kwargs.pop("fields", {}),
    }
    result = document_service.generate_document(
        env.db,
        employee_id=env.employee.id,
        template_id=template,
        fields=fields,
        manager_id=kwargs.pop("manager_id", env.manager.id),
        current_user=env.signer,
        converter=lambda _: None,
        **kwargs,
    )
    book = env.db.get_one(Book, result.book_id)
    document = env.db.get_one(Document, book.versions[-1].document_id)
    return book, env.db.get_one(Leave, document.leave_id)


def submit(env, book):
    return book_service.submit_for_approval(
        env.db,
        book.id,
        submitted_by_user_id=env.signer.id,
        approver_user_id=env.signer.id,
        branch_approver_user_id=(
            env.branch.id if book.versions[-1].template_id == "Administrative Leave Form" else None
        ),
        priority="normal",
        reviewer_user_ids=[],
    )


def finish_signing(env, book):
    version = book.versions[-1]
    if version.template_id == "Administrative Leave Form":
        book_service.sign_book(env.db, book.id, user_id=env.branch.id, version_id=version.id)
    book_service.sign_book(env.db, book.id, user_id=env.signer.id, version_id=version.id)


@pytest.mark.parametrize("template", ["Leave Permit Form", "Administrative Leave Form"])
def test_generated_leave_waits_for_signing_and_sends_once(gate_env, monkeypatch, template):
    env = gate_env
    book, leave = generate(env, template)
    version = book.versions[-1]
    assert leave.status == "Pending"
    assert form_policy.signing_path_of(version.template_id) == "chain"
    assert version.manager_sig_embedded is False
    assert leave_lifecycle.allowed_transitions(leave.leave_type, leave.status) == frozenset()
    assert not leave_lifecycle.needs_action(
        leave.leave_type, leave.status, "2026-10-21", "2026-10-20"
    )
    notify_dispatch.auto_send_for_book(env.db, book.id)
    env.send.assert_not_called()
    autosend = Mock(wraps=notify_dispatch.auto_send_for_book)
    monkeypatch.setattr(notify_dispatch, "auto_send_for_book", autosend)
    submit(env, book)
    env.send.assert_not_called()
    finish_signing(env, book)
    assert book.approval_state == "approved"
    assert leave.status == "Approved"
    autosend.assert_called_once_with(env.db, book.id, sent_by=env.signer.id, choice=None)
    assert env.send.call_count == 1
    assert env.send.call_args.args[1] == (
        "leave_permit" if template == "Leave Permit Form" else "admin_leave"
    )
    audit = env.db.scalar(
        select(AuditLog).where(
            AuditLog.action == "leave.status_changed", AuditLog.entity_id == str(leave.id)
        )
    )
    assert audit is not None


def test_reject_and_return_send_nothing(gate_env):
    env = gate_env
    book, leave = generate(env, "Administrative Leave Form")
    submit(env, book)
    book_service.decide_step(
        env.db,
        book.id,
        user_id=env.branch.id,
        version_id=book.versions[-1].id,
        decision="returned",
        note="Correct dates",
    )
    assert leave.status == "Pending"
    submit(env, book)
    book_service.decide_step(
        env.db,
        book.id,
        user_id=env.branch.id,
        version_id=book.versions[-1].id,
        decision="rejected",
        note="Not granted",
    )
    assert leave.status == "Rejected"
    env.send.assert_not_called()


def test_admin_override_settles_leave_and_notifications_are_best_effort(gate_env, monkeypatch):
    env = gate_env
    book, leave = generate(env)
    send = Mock(side_effect=RuntimeError("gateway unavailable"))
    monkeypatch.setattr(notify_dispatch, "auto_send_for_book", send)
    book_service.override_state(env.db, book.id, target_state="approved", actor=env.signer)
    assert leave.status == "Approved"
    assert book.approval_state == "approved"
    send.assert_called_once()
    book_service.override_state(
        env.db, book.id, target_state="rejected", actor=env.signer, reason="Correction"
    )
    assert leave.status == "Rejected"
    book_service.override_state(
        env.db, book.id, target_state="returned", actor=env.signer, reason="Revise"
    )
    assert leave.status == "Pending"
    env.send.assert_not_called()


def test_revision_reuses_leave_even_when_dates_change(gate_env):
    env = gate_env
    book, leave = generate(env, "Administrative Leave Form")
    submit(env, book)
    book_service.decide_step(
        env.db,
        book.id,
        user_id=env.branch.id,
        version_id=book.versions[-1].id,
        decision="rejected",
        note="Correct dates",
    )
    env.send.reset_mock()
    revised, revised_leave = generate(
        env,
        "Administrative Leave Form",
        revise_of_book_id=book.id,
        fields={"start_date": "22/10/2026", "end_date": "23/10/2026"},
    )
    assert revised.id == book.id
    assert revised_leave.id == leave.id
    assert env.db.query(Leave).count() == 1
    assert revised_leave.start_date == date(2026, 10, 22)
    assert revised_leave.status == "Rejected"
    notify_dispatch.auto_send_for_book(env.db, book.id)
    env.send.assert_not_called()
    submit(env, revised)
    assert revised_leave.status == "Pending"


def decide(env, book, decision):
    book_service.decide_step(
        env.db,
        book.id,
        user_id=(
            env.branch.id
            if book.versions[-1].template_id == "Administrative Leave Form"
            else env.signer.id
        ),
        version_id=book.versions[-1].id,
        decision=decision,
        note=decision,
    )


def _issued_on(excinfo):
    assert excinfo.value.code == "LEAVE_ALREADY_ISSUED"
    return excinfo.value.details["ref_number"]


@pytest.mark.parametrize("template", ["Leave Permit Form", "Report", "Vehicle Fines"])
def test_pages_cannot_change_between_the_last_check_and_the_approval(
    wal_gate_env, monkeypatch, template
):
    env = wal_gate_env
    book, _ = generate(env)
    submit(env, book)
    if template == "Report":
        env.db.add(BookCategory(id="GS", prefix="GS"))
        env.db.flush()
        book.category_id = "GS"
        book.ref_number = "REPORT-0001"
    elif template == "Vehicle Fines":
        book.versions[-1].approval_steps[0].stage_label = "line_manager"
    book.versions[-1].template_id = template
    env.db.commit()
    refused = []
    checked = book_service._require_shown_package
    calls = []

    def another_person_adds_a_page():
        with session_mod.SessionLocal() as other:
            other.execute(text("PRAGMA busy_timeout = 0"))
            with pytest.raises(OperationalError, match="locked"):
                other.execute(update(Book).values(included_papers_revision=99))
            refused.append(True)

    def check(*args):
        checked(*args)
        calls.append(True)
        if len(calls) == 2:
            another_person_adds_a_page()

    monkeypatch.setattr(book_service, "_require_shown_package", check)
    book_service.sign_book(
        env.db,
        book.id,
        user_id=env.signer.id,
        version_id=book.versions[-1].id,
        package_revision=book.included_papers_revision,
    )
    assert refused == [True]
    assert book.approval_state == "approved"


@pytest.mark.parametrize("action", ["returned", "rejected", "forwarded"])
@pytest.mark.parametrize("signed_first", [False, True])
def test_other_decisions_cannot_overwrite_a_signature(
    wal_gate_env, monkeypatch, action, signed_first
):
    env = wal_gate_env
    book, _ = generate(env)
    submit(env, book)
    version = book.versions[-1]
    version.approval_steps[0].stage_label = "line_manager"
    env.db.add(Manager(name_en="Branch Manager", user_id=env.branch.id))
    env.db.commit()

    def decide():
        if action == "forwarded":
            return book_service.forward_to_branch(
                env.db,
                book.id,
                user_id=env.signer.id,
                version_id=version.id,
                branch_approver_user_id=env.branch.id,
            )
        return book_service.decide_step(
            env.db,
            book.id,
            user_id=env.signer.id,
            version_id=version.id,
            decision=action,
            note="Check dates",
        )

    if signed_first:
        with session_mod.SessionLocal() as signer:
            book_service.sign_book(signer, book.id, user_id=env.signer.id, version_id=version.id)
        with pytest.raises(AppError) as refused:
            decide()
        assert refused.value.code in {"NO_PENDING_STEP", "NOT_LINE_MANAGER_STAGE"}
        env.db.rollback()
        assert book.approval_state == "approved"
        return

    check = book_service._require_assignment_action

    def race(*args):
        check(*args)
        with session_mod.SessionLocal() as signer:
            signer.execute(text("PRAGMA busy_timeout = 0"))
            with pytest.raises(OperationalError, match="locked"):
                signer.execute(
                    update(Book).where(Book.id == book.id).values(approval_state="approved")
                )

    monkeypatch.setattr(book_service, "_require_assignment_action", race)
    decide()
    assert book.approval_state == ("pending" if action == "forwarded" else action)


@pytest.mark.parametrize("when", ["before", "while signing"])
def test_pages_the_signer_was_not_shown_are_not_signed(gate_env, monkeypatch, when):
    env = gate_env
    book, _ = generate(env)
    submit(env, book)
    version = book.versions[-1]
    shown = book.included_papers_revision

    def add_a_page() -> None:
        env.db.execute(
            update(Book)
            .where(Book.id == book.id)
            .values(included_papers_revision=Book.included_papers_revision + 1)
        )
        env.db.commit()

    render = document_service.render_signed_artifact
    if when == "before":
        add_a_page()
    else:

        def render_slowly(*args, **kwargs):
            artifact = render(*args, **kwargs)
            add_a_page()
            return artifact

        monkeypatch.setattr(document_service, "render_signed_artifact", render_slowly)

    with pytest.raises(AppError) as refused:
        book_service.sign_book(
            env.db,
            book.id,
            user_id=env.signer.id,
            version_id=version.id,
            package_revision=shown,
        )
    assert (refused.value.code, refused.value.http_status) == ("REVISION_CHANGED", 409)
    env.db.rollback()
    env.db.expire_all()
    assert book.approval_state == "pending"
    assert env.send.call_count == 0

    monkeypatch.setattr(document_service, "render_signed_artifact", render)
    book_service.sign_book(
        env.db,
        book.id,
        user_id=env.signer.id,
        version_id=version.id,
        package_revision=book.included_papers_revision,
    )
    assert book.approval_state == "approved"


@pytest.mark.parametrize("template", ["Leave Permit Form", "Administrative Leave Form"])
def test_legacy_record_keeps_its_issued_leave(gate_env, monkeypatch, template):
    """A record issued before the sign gate (no snapshot, leave Approved, employee
    told) keeps main's behaviour when it is later sent for signature."""
    env = gate_env
    book, leave = generate(env, template)
    for version in book.versions:
        version.fields = {k: v for k, v in version.fields.items() if k != "_signing"}
    leave.status = "Approved"
    env.db.commit()
    reevaluate = Mock()
    monkeypatch.setattr(leave_service, "_enqueue_leave_reevaluation", reevaluate)
    submit(env, book)
    decide(env, book, "rejected")
    env.db.refresh(leave)
    assert book.approval_state == "rejected"
    assert leave.status == "Approved"
    assert reevaluate.call_count == 0
    assert env.send.call_count == 0
    assert env.db.query(OutboundMessage).count() == 0
    # A legacy permit signed on main keeps its issue time as the validity start.
    book.versions[-1].signed_at = datetime(2026, 10, 21, 2, 16)
    event = notify_dispatch._load_book_event(env.db, book.id)
    assert event.created_at == book.created_at


def test_duplicate_is_refused_while_the_owner_is_live(gate_env):
    env = gate_env
    book, leave = generate(env)
    for state in ("none", "pending", "approved"):
        if state == "pending":
            submit(env, book)
        elif state == "approved":
            book_service.sign_book(
                env.db, book.id, user_id=env.signer.id, version_id=book.versions[-1].id
            )
        with pytest.raises(document_service.ValidationFailedError) as excinfo:
            generate(env)
        assert _issued_on(excinfo) == book.ref_number
        env.db.rollback()
    env.db.refresh(leave)
    assert leave.status == "Approved"
    assert env.db.query(Book).count() == 1


@pytest.mark.parametrize("template", ["Leave Permit Form", "Administrative Leave Form"])
def test_a_duplicate_committed_mid_generation_is_refused_without_burning_a_ref(
    gate_env, monkeypatch, template
):
    """The ownership plan runs under the write lock, so a rival generation that
    commits while this one is in flight is seen; the refusal writes nothing."""
    env = gate_env
    allocate = document_service.allocate_ref_with_retry
    rival = {}

    def rival_commits_first(db, category):
        if not rival:
            rival["book"] = None
            rival["book"], rival["leave"] = generate(env, template)
            rival["next_ref"] = db.get_one(BookRefSequence, REF_SEQUENCE_ID).next_value
        return allocate(db, category)

    monkeypatch.setattr(document_service, "allocate_ref_with_retry", rival_commits_first)
    with pytest.raises(document_service.ValidationFailedError) as excinfo:
        generate(env, template)
    assert _issued_on(excinfo) == rival["book"].ref_number
    env.db.rollback()
    assert env.db.get_one(BookRefSequence, REF_SEQUENCE_ID).next_value == rival["next_ref"]
    assert env.db.query(Book).count() == 1
    assert env.db.query(Leave).count() == 1
    env.db.refresh(rival["leave"])
    assert rival["leave"].status == "Pending"


@pytest.mark.parametrize("template", ["Leave Permit Form", "Administrative Leave Form"])
def test_a_reissue_takes_over_a_rejected_leave(gate_env, template):
    env = gate_env
    rejected, leave = generate(env, template)
    submit(env, rejected)
    decide(env, rejected, "rejected")
    assert leave.status == "Rejected"
    reissue, same_leave = generate(env, template)
    assert same_leave.id == leave.id
    assert leave.status == "Pending"
    # The rejected original no longer decides the leave.
    book_service.override_state(env.db, rejected.id, target_state="approved", actor=env.signer)
    env.db.refresh(leave)
    assert leave.status == "Pending"
    submit(env, reissue)
    finish_signing(env, reissue)
    env.db.refresh(leave)
    assert leave.status == "Approved"
    assert env.send.call_count == 1
    book_service.override_state(
        env.db, rejected.id, target_state=book_service.VOIDED_STATE, actor=env.signer
    )
    env.db.refresh(leave)
    assert leave.status == "Approved"
    assert env.db.query(Leave).count() == 1


@pytest.mark.parametrize("template", ["Leave Permit Form", "Administrative Leave Form"])
def test_overriding_a_rejected_owner_waits_for_a_takeover_in_flight(
    wal_gate_env, monkeypatch, template
):
    """The approval mirror reads ownership under the write lock, so overriding a
    rejected owner while a re-issue takes its leave over cannot settle that leave."""
    env = wal_gate_env
    rejected, leave = generate(env, template)
    submit(env, rejected)
    decide(env, rejected, "rejected")
    planned, release, owner_read = threading.Event(), threading.Event(), threading.Event()
    plan, owner = document_service.plan_gated_leave, book_service.leave_owner

    def paused_plan(*args, **kwargs):
        result = plan(*args, **kwargs)
        planned.set()
        assert release.wait(10)
        return result

    def observed_owner(*args, **kwargs):
        if threading.current_thread().name.startswith("override"):
            owner_read.set()
        return owner(*args, **kwargs)

    monkeypatch.setattr(document_service, "plan_gated_leave", paused_plan)
    monkeypatch.setattr(book_service, "leave_owner", observed_owner)

    def override():
        with Session(env.db.bind, autoflush=False, expire_on_commit=False) as db:
            actor = db.get_one(User, env.signer.id)
            book_service.override_state(db, rejected.id, target_state="approved", actor=actor)

    with (
        ThreadPoolExecutor(1) as takeover_pool,
        ThreadPoolExecutor(1, thread_name_prefix="override") as override_pool,
    ):
        takeover = takeover_pool.submit(generate, env, template)
        assert planned.wait(10)
        overriding = override_pool.submit(override)
        # Unlocked, the override reads ownership at once; locked, it waits for the takeover.
        owner_read.wait(1)
        release.set()
        reissue, reissued_leave = takeover.result(15)
        overriding.result(15)
    assert reissued_leave.id == leave.id
    env.db.expire_all()
    assert env.db.get_one(Book, rejected.id).approval_state == "approved"
    assert book_service.leave_owner(env.db, leave.id) is env.db.get_one(Book, reissue.id)
    assert env.db.get_one(Leave, leave.id).status == "Pending"
    assert env.send.call_count == 0


@pytest.mark.parametrize("template", ["Leave Permit Form", "Administrative Leave Form"])
def test_a_word_revision_of_a_rejected_owner_waits_for_a_takeover_in_flight(
    wal_gate_env, monkeypatch, template
):
    """A Word revision reads leave ownership under the write lock, so finishing one
    on a rejected owner while a re-issue takes its leave over cannot take it back."""
    env = wal_gate_env
    monkeypatch.setattr(word_book_service, "get_settings", document_service.get_settings)
    rejected, leave = generate(env, template)
    submit(env, rejected)
    decide(env, rejected, "rejected")
    word_book_service.reopen_word_session(env.db, user=env.signer, book_id=rejected.id)
    session = env.db.query(BookEditSession).filter_by(book_id=rejected.id, state="active").one()
    session.last_put_at = datetime.now(UTC).replace(tzinfo=None)
    env.db.commit()
    planned, release, owner_read = threading.Event(), threading.Event(), threading.Event()
    plan, owner = document_service.plan_gated_leave, book_service.leave_owner

    def paused_plan(*args, **kwargs):
        result = plan(*args, **kwargs)
        planned.set()
        assert release.wait(10)
        return result

    def observed_owner(*args, **kwargs):
        if threading.current_thread().name.startswith("word"):
            owner_read.set()
        return owner(*args, **kwargs)

    monkeypatch.setattr(document_service, "plan_gated_leave", paused_plan)
    monkeypatch.setattr(book_service, "leave_owner", observed_owner)

    def finish():
        with Session(env.db.bind, autoflush=False, expire_on_commit=False) as db:
            user = db.get_one(User, env.signer.id)
            word_book_service.finish_word_session(
                db, user=user, book_id=rejected.id, converter=lambda _: None
            )

    with (
        ThreadPoolExecutor(1) as takeover_pool,
        ThreadPoolExecutor(1, thread_name_prefix="word") as word_pool,
    ):
        takeover = takeover_pool.submit(generate, env, template)
        assert planned.wait(10)
        finishing = word_pool.submit(finish)
        # Unlocked, the finish reads ownership at once; locked, it waits for the takeover.
        owner_read.wait(1)
        release.set()
        reissue, reissued_leave = takeover.result(15)
        finishing.result(15)
    monkeypatch.setattr(book_service, "leave_owner", owner)
    assert reissued_leave.id == leave.id
    env.db.expire_all()
    reissue = env.db.get_one(Book, reissue.id)
    assert book_service.leave_owner(env.db, leave.id) is reissue
    submit(env, reissue)
    finish_signing(env, reissue)
    assert env.db.get_one(Leave, leave.id).status == "Approved"
    assert env.send.call_count == 1


def test_a_lock_timeout_aborts_reply_filing_instead_of_half_filing(gate_env, monkeypatch):
    """A lock timeout in the gated approval mirror rolls the reply filing back so the
    row retries, rather than committing the attachment and parking it for a second file."""
    env = gate_env
    monkeypatch.setattr(scan_inbox_service, "get_settings", document_service.get_settings)
    book, _leave = generate(env)
    submit(env, book)
    now = datetime.now(UTC).replace(tzinfo=None)
    parent = LedgerEntry(
        entry_date=date.today(),
        direction="outgoing",
        channel="email",
        counterparty="other@example.com",
        subject="handoff",
        owner_user_id=env.signer.id,
        related_book_id=book.id,
        message_id="<handoff@example.com>",
    )
    env.db.add(parent)
    entry = LedgerEntry(
        entry_date=date.today(),
        direction="incoming",
        channel="email",
        counterparty="other@example.com",
        subject="reply",
        attachment_paths=[],
        tags=["email"],
        owner_user_id=env.signer.id,
        to_recipients=[],
        cc_recipients=[],
        bcc_recipients=[],
        created_at=now,
        in_reply_to="<handoff@example.com>",
        read_at=now,
    )
    env.db.add(entry)
    env.db.flush()
    source = document_service.get_settings().data_dir / "scan_inbox" / "reply.pdf"
    source.parent.mkdir(parents=True, exist_ok=True)
    source.write_bytes(b"%PDF-1.4 signed reply")
    item = ScanInbox(
        source="email_attachment",
        ledger_entry_id=entry.id,
        owner_user_id=env.signer.id,
        file_path="scan_inbox/reply.pdf",
        filename="reply.pdf",
        state="pending_ocr",
    )
    env.db.add(item)
    env.db.commit()

    def locked(_db):
        raise OperationalError("BEGIN IMMEDIATE", {}, Exception("database is locked"))

    monkeypatch.setattr(book_service, "begin_immediate_if_idle", locked)
    with pytest.raises(OperationalError):
        scan_inbox_service.auto_file_email_reply(env.db, ledger_entry_id=entry.id, book_id=book.id)
    env.db.rollback()
    env.db.expire_all()
    assert not env.db.get_one(Book, book.id).attachment_paths
    assert env.db.get_one(ScanInbox, item.id).state == "pending_ocr"


@pytest.mark.parametrize("template", ["Leave Permit Form", "Administrative Leave Form"])
def test_a_revision_cannot_move_onto_a_live_records_leave(gate_env, template):
    env = gate_env
    first, first_leave = generate(env, template)
    submit(env, first)
    decide(env, first, "rejected")
    moved = {"date": "22/10/2026", "start_date": "22/10/2026", "end_date": "23/10/2026"}
    second, second_leave = generate(env, template, fields=moved)
    with pytest.raises(document_service.ValidationFailedError) as excinfo:
        generate(env, template, revise_of_book_id=first.id, fields=moved)
    assert _issued_on(excinfo) == second.ref_number
    env.db.rollback()
    env.db.refresh(first_leave)
    env.db.refresh(second_leave)
    assert (first_leave.start_date, first_leave.status) == (date(2026, 10, 20), "Rejected")
    assert (second_leave.start_date, second_leave.status) == (date(2026, 10, 22), "Pending")


@pytest.mark.parametrize("template", ["Leave Permit Form", "Administrative Leave Form"])
def test_a_revision_onto_a_rejected_records_leave_takes_it_over(gate_env, template):
    env = gate_env
    first, first_leave = generate(env, template)
    submit(env, first)
    decide(env, first, "rejected")
    moved = {"date": "22/10/2026", "start_date": "22/10/2026", "end_date": "23/10/2026"}
    second, second_leave = generate(env, template, fields=moved)
    submit(env, second)
    decide(env, second, "rejected")
    revised, revised_leave = generate(env, template, revise_of_book_id=second.id, fields={})
    assert revised_leave.id == first_leave.id
    env.db.refresh(second_leave)
    assert first_leave.status == "Pending"
    assert second_leave.status == "Cancelled"
    submit(env, revised)
    # Its first version still links the row it left behind, but no longer owns it.
    reissue, reissued_leave = generate(env, template, fields=moved)
    assert reissue.id != revised.id
    assert reissued_leave.id == second_leave.id
    assert second_leave.status == "Pending"
    env.db.refresh(first_leave)
    assert (first_leave.start_date, first_leave.status) == (date(2026, 10, 20), "Pending")
    finish_signing(env, revised)
    env.db.refresh(first_leave)
    env.db.refresh(second_leave)
    assert first_leave.status == "Approved"
    assert second_leave.status == "Pending"
    assert env.send.call_count == 1


def test_a_non_owner_revision_leaves_the_owners_leave_alone(gate_env):
    env = gate_env
    original, leave = generate(env)
    submit(env, original)
    decide(env, original, "rejected")
    reissue, _leave = generate(env)
    submit(env, reissue)
    book_service.sign_book(
        env.db, reissue.id, user_id=env.signer.id, version_id=reissue.versions[-1].id
    )
    with pytest.raises(document_service.ValidationFailedError) as excinfo:
        generate(env, revise_of_book_id=original.id, fields={})
    assert _issued_on(excinfo) == reissue.ref_number
    env.db.rollback()
    revised, new_leave = generate(env, revise_of_book_id=original.id, fields={"date": "22/10/2026"})
    env.db.refresh(leave)
    assert new_leave.id != leave.id
    assert (leave.start_date, leave.status) == (date(2026, 10, 20), "Approved")
    assert revised.id == original.id


@pytest.mark.parametrize("template", ["Leave Permit Form", "Administrative Leave Form"])
def test_a_revision_keeps_the_notify_opt_out(gate_env, template):
    env = gate_env
    book, leave = generate(env, template, notify_employee=False)
    submit(env, book)
    decide(env, book, "returned")
    # The revise screen hides the switch and sends its default (on).
    revised, _leave = generate(env, template, revise_of_book_id=book.id, notify_employee=True)
    assert revised.versions[-1].fields["_signing"]["notify_employee"] is False
    submit(env, revised)
    finish_signing(env, revised)
    env.db.refresh(leave)
    assert leave.status == "Approved"
    env.send.assert_not_called()


def _word_revision(env, book):
    """Reopen the latest paper in Word and finish it unchanged."""
    word_book_service.reopen_word_session(env.db, user=env.signer, book_id=book.id)
    session = env.db.query(BookEditSession).filter_by(book_id=book.id, state="active").one()
    session.last_put_at = datetime.now(UTC).replace(tzinfo=None)
    env.db.commit()
    word_book_service.finish_word_session(
        env.db, user=env.signer, book_id=book.id, converter=lambda _: None
    )
    env.db.refresh(book)
    return book.versions[-1]


def test_admin_leave_word_revision_cannot_be_submitted(gate_env, monkeypatch):
    env = gate_env
    monkeypatch.setattr(word_book_service, "get_settings", document_service.get_settings)
    book, leave = generate(env, "Administrative Leave Form", notify_employee=False)
    version = _word_revision(env, book)
    assert version.fields == {}
    with pytest.raises(document_service.ValidationFailedError) as caught:
        submit(env, book)
    assert caught.value.code == "BRANCH_STAGE_WORD_REVISION_UNSUPPORTED"
    assert caught.value.http_status == 422
    assert version.approval_steps == []
    assert book.approval_state == "none"
    assert leave.status == "Pending"
    env.send.assert_not_called()


def test_stage_signature_inherits_previous_signing_snapshot(gate_env, monkeypatch, tmp_path):
    env = gate_env
    monkeypatch.setattr(word_book_service, "get_settings", document_service.get_settings)
    book, _leave = generate(env, "Administrative Leave Form", notify_employee=False)
    original = book.versions[-1]
    before = dict(original.fields["_signing"])
    expected = {k: v for k, v in before.items() if k != "render"}
    version = _word_revision(env, book)
    image = tmp_path / "branch.png"
    Image.new("RGBA", (100, 40), (255, 0, 0, 255)).save(image)
    snapshot = document_service.freeze_stage_signature(
        version,
        stage="branch_manager",
        signature_path=image,
        user_id=env.branch.id,
        note="Checked",
    )
    assert {key: snapshot[key] for key in expected} == expected
    assert "render" not in snapshot  # The earlier paper's text is not the revision's.
    assert snapshot["notify_employee"] is False
    assert snapshot["stages"]["branch_manager"]["user_id"] == env.branch.id
    assert original.fields["_signing"] == before
    assert version.fields == {}


@pytest.mark.parametrize("notify", [True, False])
def test_word_revision_keeps_the_leave_and_the_notify_choice(gate_env, monkeypatch, notify):
    env = gate_env
    monkeypatch.setattr(word_book_service, "get_settings", document_service.get_settings)
    book, leave = generate(env, notify_employee=notify)
    word_version = _word_revision(env, book)
    assert word_version.fields == {}
    submit(env, book)
    book_service.sign_book(env.db, book.id, user_id=env.signer.id, version_id=word_version.id)
    env.db.refresh(leave)
    assert book.approval_state == "approved"
    assert leave.status == "Approved"
    assert env.send.call_count == int(notify)
    # The approval message still states the generated permit's duration.
    event = notify_dispatch._load_book_event(env.db, book.id)
    assert "3 hour(s)" in sms_templates.render_text("leave_permit", "en", event, env.employee)
    assert "ولمدة 3 ساعة" in sms_templates.render_text("leave_permit", "ar", event, env.employee)


def test_structured_revision_after_word_revision_keeps_the_leave(gate_env, monkeypatch):
    env = gate_env
    monkeypatch.setattr(word_book_service, "get_settings", document_service.get_settings)
    book, leave = generate(env)
    _word_revision(env, book)
    _revised, revised_leave = generate(
        env, revise_of_book_id=book.id, fields={"date": "22/10/2026"}
    )
    assert revised_leave.id == leave.id
    assert env.db.query(Leave).count() == 1


def test_revision_does_not_reuse_a_deleted_leave(gate_env):
    env = gate_env
    book, leave = generate(env)
    leave_service.soft_delete_leave(env.db, leave.id)
    revised, revised_leave = generate(env, revise_of_book_id=book.id, fields={"date": "22/10/2026"})
    assert revised_leave.id != leave.id
    assert revised_leave.deleted_at is None
    submit(env, revised)
    book_service.sign_book(
        env.db, book.id, user_id=env.signer.id, version_id=revised.versions[-1].id
    )
    env.db.refresh(revised_leave)
    assert revised_leave.status == "Approved"
    assert env.send.call_count == 1


def test_regranting_approval_does_not_resend(gate_env):
    env = gate_env

    def logged_send(db, event_type, record_id, *, sent_by, wait=True):
        db.add(
            OutboundMessage(
                employee_id=env.employee.id,
                event_type=event_type,
                event_ref=f"{event_type}:{record_id}",
                language="en",
                phone="+971500000000",
                status="sent",
            )
        )
        db.commit()

    env.send.side_effect = logged_send
    book, leave = generate(env)
    for state in ("approved", "none", "approved"):
        book_service.override_state(env.db, book.id, target_state=state, actor=env.signer)
    env.db.refresh(leave)
    assert leave.status == "Approved"
    assert env.send.call_count == 1


def test_pending_gated_leave_does_not_block_absences(gate_env):
    env = gate_env
    book, _leave = generate(env, "Administrative Leave Form")
    start = date(2026, 10, 20)
    pending = absence_service.add_range(env.db, env.employee.id, start=start, end=start)
    assert [row.date for row in pending.created] == [start]
    book_service.override_state(env.db, book.id, target_state="approved", actor=env.signer)
    next_day = date(2026, 10, 21)
    approved = absence_service.add_range(env.db, env.employee.id, start=next_day, end=next_day)
    assert approved.created == []
    assert approved.skipped_on_leave == [next_day]


@pytest.mark.parametrize("gateway_raises", [False, True])
def test_signing_survives_disabled_or_failing_notifications(gate_env, monkeypatch, gateway_raises):
    env = gate_env
    book, leave = generate(env)
    if gateway_raises:
        env.send.side_effect = RuntimeError("gateway unavailable")
    else:
        monkeypatch.setattr(notify_dispatch, "_autosend_enabled", lambda _: False)
    submit(env, book)
    book_service.sign_book(env.db, book.id, user_id=env.signer.id, version_id=book.versions[-1].id)
    env.db.refresh(leave)
    assert leave.status == "Approved"
    assert book.approval_state == "approved"
    assert env.send.call_count == int(gateway_raises)


def test_monthly_admin_count_includes_pending_but_excludes_negative_verdicts(gate_env):
    env = gate_env
    today = date.today()
    for day, status in enumerate(("Pending", "Approved", "Rejected", "Cancelled"), start=1):
        env.db.add(
            Leave(
                employee_id=env.employee.id,
                leave_type="Administrative Leave",
                start_date=today.replace(day=day),
                end_date=today.replace(day=day),
                days=1,
                status=status,
            )
        )
    env.db.commit()
    data = document_service._build_template_data(
        env.db,
        template_id="Administrative Leave Form",
        employee=env.employee,
        employee_id=env.employee.id,
        fields={},
        manager_id=None,
        submitter_id=None,
        embed_signature=None,
        current_user=None,
    )
    assert data["admin_leaves_this_month"] == "2"


def _media(path):
    with zipfile.ZipFile(path) as docx:
        return {
            hashlib.sha256(docx.read(name)).hexdigest()
            for name in docx.namelist()
            if name.startswith("word/media/")
        }


def _document_xml(path):
    with zipfile.ZipFile(path) as docx:
        return docx.read("word/document.xml").decode("utf-8")


def _data_path(env, rel):
    return document_service.get_settings().data_dir / rel


def test_signed_copy_keeps_employee_signature_and_issue_date(gate_env, monkeypatch):
    env = gate_env
    employee = Employee(id="G4401", name_en="Signing Employee", status="Active")
    env.db.add(employee)
    env.db.commit()
    employee_sig = document_service.signature_core.employee_signature_path(
        document_service.get_settings().vault_dir, employee.id
    )
    employee_sig.parent.mkdir(parents=True)
    Image.new("RGBA", (120, 50), (255, 0, 0, 255)).save(employee_sig)
    result = document_service.generate_document(
        env.db,
        employee_id=employee.id,
        template_id="Leave Application Form",
        fields={"start_date": "20/10/2026", "end_date": "21/10/2026"},
        manager_id=env.manager.id,
        embed_signature={"employee": True},
        current_user=env.signer,
        converter=lambda _: None,
    )
    book = env.db.get_one(Book, result.book_id)
    version = book.versions[-1]
    issued = datetime.now().strftime("%d/%m/%Y")
    generated = _data_path(env, env.db.get_one(Document, version.document_id).docx_path)
    submit(env, book)

    class Later(datetime):
        @classmethod
        def now(cls, tz=None):
            return datetime(2030, 1, 1, 9, 0, tzinfo=tz)

    monkeypatch.setattr(document_service, "datetime", Later)
    monkeypatch.setattr(docx_engine, "datetime", Later)
    book_service.sign_book(env.db, book.id, user_id=env.signer.id, version_id=version.id)

    signed = _data_path(env, version.signed_pdf_path)
    assert _media(generated) < _media(signed)  # employee kept, manager added
    assert issued in _document_xml(signed)  # request_date stays the issue date
    manager_row = next(
        [cell.text.strip() for cell in row.cells]
        for table in docx.Document(str(signed)).tables
        for row in table.rows
        if row.cells[0].text.strip() == "Line Manager"
    )
    assert manager_row[-1] == "01/01/2030"  # the manager dates the signature


def test_signed_admin_leave_dates_the_manager_approval(gate_env, monkeypatch):
    env = gate_env
    book, _leave = generate(env, "Administrative Leave Form")
    submit(env, book)

    class Later(datetime):
        @classmethod
        def now(cls, tz=None):
            return datetime(2030, 1, 1, 9, 0, tzinfo=tz)

    monkeypatch.setattr(document_service, "datetime", Later)
    monkeypatch.setattr(docx_engine, "datetime", Later)
    version = book.versions[-1]
    finish_signing(env, book)
    signed = _document_xml(_data_path(env, version.signed_pdf_path))
    assert "01/01/2030" in signed  # manager approval date ({{ today }})


def test_scan_flip_settles_leave_and_unfile_reopens_it(gate_env, monkeypatch):
    env = gate_env
    monkeypatch.setattr(included_papers_service, "get_settings", document_service.get_settings)
    book, leave = generate(env)
    scan = io.BytesIO()
    Image.new("RGB", (200, 280), "white").save(scan, format="PNG")
    book_service.add_attachment(
        env.db, book.id, "scan.png", scan.getvalue(), user=env.signer, as_signed=True
    )
    env.db.refresh(leave)
    assert book.approval_state == "approved"
    assert leave.status == "Approved"
    assert env.send.call_count == 1
    book_service.unfile_signed_copy(env.db, book.id, user=env.signer)
    env.db.refresh(leave)
    assert leave.status == "Pending"
    assert env.send.call_count == 1


@pytest.mark.parametrize("how", ["delete", "void"])
def test_deleting_or_voiding_cancels_the_leave_silently(gate_env, how):
    env = gate_env
    book, leave = generate(env)
    if how == "delete":
        book_service.delete_book(env.db, book.id, user=env.signer)
    else:
        book_service.override_state(
            env.db, book.id, target_state=book_service.VOIDED_STATE, actor=env.signer
        )
    env.db.refresh(leave)
    assert leave.status == "Cancelled"
    env.send.assert_not_called()
    audit = env.db.scalar(
        select(AuditLog).where(
            AuditLog.action == "leave.status_changed", AuditLog.entity_id == str(leave.id)
        )
    )
    assert audit is not None


def test_operator_notify_opt_out_holds_on_approval(gate_env):
    env = gate_env
    book, leave = generate(env, notify_employee=False)
    submit(env, book)
    book_service.sign_book(env.db, book.id, user_id=env.signer.id, version_id=book.versions[-1].id)
    env.db.refresh(leave)
    assert leave.status == "Approved"
    env.send.assert_not_called()


def test_permit_without_doc_manager_carries_the_signer_name(gate_env):
    env = gate_env
    book, _leave = generate(env, manager_id=None)
    assert book.doc_manager_id is None
    book_service.submit_for_approval(
        env.db,
        book.id,
        submitted_by_user_id=env.signer.id,
        approver_user_id=env.signer.id,
        priority="normal",
        reviewer_user_ids=[],
    )
    version = book.versions[-1]
    book_service.sign_book(env.db, book.id, user_id=env.signer.id, version_id=version.id)
    signed = _document_xml(_data_path(env, version.signed_pdf_path))
    assert env.manager.name_en in signed
    assert "w:drawing" in signed


def _log_sends(env):
    """Record each send as an OutboundMessage, so re-grant de-dup can see it."""

    def logged_send(db, event_type, record_id, *, sent_by, wait=True):
        db.add(
            OutboundMessage(
                employee_id=env.employee.id,
                event_type=event_type,
                event_ref=f"{event_type}:{record_id}",
                language="en",
                phone="+971500000000",
                status="sent",
            )
        )
        db.commit()

    env.send.side_effect = logged_send


def _sign(env, book):
    submit(env, book)
    book_service.sign_book(env.db, book.id, user_id=env.signer.id, version_id=book.versions[-1].id)


def _clearance(env, **kwargs):
    result = document_service.generate_document(
        env.db,
        employee_id=env.employee.id,
        template_id="Employee Clearance Form",
        fields={"date": "20/10/2026"},
        manager_id=env.manager.id,
        current_user=env.signer,
        converter=lambda _: None,
        **kwargs,
    )
    return env.db.get_one(Book, result.book_id)


def _application(env, leave_type, **kwargs):
    return generate(
        env,
        "Leave Application Form",
        fields={"leave_type": leave_type, "total_days": "2"},
        **kwargs,
    )


@pytest.mark.parametrize("notify", [True, False])
def test_chain_form_message_waits_for_approval(gate_env, notify):
    env = gate_env
    _log_sends(env)
    book = _clearance(env, notify_employee=notify)
    # What the generate route sends at save.
    notify_dispatch.auto_send_for_book(env.db, book.id)
    env.send.assert_not_called()
    submit(env, book)
    decide(env, book, "returned")
    env.send.assert_not_called()
    _sign(env, book)
    assert book.approval_state == "approved"
    assert [c.args[1:3] for c in env.send.call_args_list] == (
        [("employee_clearance", book.id)] if notify else []
    )
    for state in ("rejected", "approved"):
        book_service.override_state(
            env.db, book.id, target_state=state, actor=env.signer, reason="Repair"
        )
    assert env.send.call_count == int(notify)


@pytest.mark.parametrize(
    ("leave_type", "event"),
    [("Compassionate Leave", "leave_approved"), ("Sick Leave", "sick_leave_registered")],
)
def test_non_annual_leave_application_is_settled_by_signing(gate_env, leave_type, event):
    env = gate_env
    book, leave = _application(env, leave_type)
    assert leave.status == "Pending"
    notify_dispatch.auto_send_for_book(env.db, book.id)
    env.send.assert_not_called()
    submit(env, book)
    decide(env, book, "rejected")
    assert leave.status == "Rejected"
    env.send.assert_not_called()
    _sign(env, book)
    env.db.refresh(leave)
    assert leave.status == "Approved"
    assert [c.args[1:3] for c in env.send.call_args_list] == [(event, leave.id)]
    with pytest.raises(document_service.ValidationFailedError) as excinfo:
        _application(env, leave_type)
    assert _issued_on(excinfo) == book.ref_number
    env.db.rollback()


def test_annual_leave_application_approval_sends_request_received_only(gate_env):
    env = gate_env
    _log_sends(env)
    book, leave = _application(env, "Annual Leave")
    notify_dispatch.auto_send_for_book(env.db, book.id)
    env.send.assert_not_called()
    _sign(env, book)
    env.db.refresh(leave)
    assert book.approval_state == "approved"
    assert leave.status == "Pending"
    for state in ("rejected", "approved"):
        book_service.override_state(
            env.db, book.id, target_state=state, actor=env.signer, reason="Repair"
        )
    env.db.refresh(leave)
    assert leave.status == "Pending"
    assert [c.args[1:3] for c in env.send.call_args_list] == [("leave_requested", leave.id)]
    leave_service.update_leave(env.db, leave.id, LeaveUpdate(status="Approved"))
    assert env.send.call_args.args[1:3] == ("leave_approved", leave.id)
    assert env.send.call_count == 2


@pytest.mark.parametrize("form", ["clearance", "application"])
def test_legacy_chain_record_keeps_mains_behaviour(gate_env, monkeypatch, form):
    env = gate_env
    if form == "clearance":
        book, leave = _clearance(env), None
    else:
        book, leave = _application(env, "Compassionate Leave")
        leave.status = "Approved"
    for version in book.versions:
        version.fields = {k: v for k, v in version.fields.items() if k != "_signing"}
    env.db.commit()
    reevaluate = Mock()
    monkeypatch.setattr(leave_service, "_enqueue_leave_reevaluation", reevaluate)
    submit(env, book)
    decide(env, book, "rejected")
    book_service.override_state(env.db, book.id, target_state="approved", actor=env.signer)
    assert book.approval_state == "approved"
    if leave is not None:
        env.db.refresh(leave)
        assert leave.status == "Approved"
    assert reevaluate.call_count == 0
    env.send.assert_not_called()


def test_leaves_page_cannot_decide_a_sign_gated_application(gate_env):
    env = gate_env
    book, leave = _application(env, "Compassionate Leave")
    for status in ("Approved", "Rejected", "Cancelled"):
        with pytest.raises(document_service.ValidationFailedError) as excinfo:
            leave_service.update_leave(env.db, leave.id, LeaveUpdate(status=status))
        assert excinfo.value.code == "LEAVE_SIGN_GATED"
        assert excinfo.value.details["ref_number"] == book.ref_number
    env.db.refresh(leave)
    assert leave.status == "Pending"
    env.send.assert_not_called()
    _sign(env, book)
    assert [c.args[1] for c in env.send.call_args_list] == ["leave_approved"]


def test_a_revised_leave_type_moves_with_the_leave(gate_env):
    env = gate_env
    book, leave = _application(env, "Sick Leave")
    submit(env, book)
    decide(env, book, "returned")
    _revised, revised_leave = _application(env, "Compassionate Leave", revise_of_book_id=book.id)
    assert revised_leave.id == leave.id
    assert revised_leave.leave_type == "Compassionate Leave"
    _sign(env, book)
    env.db.refresh(leave)
    assert leave.status == "Approved"
    assert [c.args[1] for c in env.send.call_args_list] == ["leave_approved"]


def test_plain_attachment_does_not_send_a_held_approval_message(gate_env, monkeypatch):
    env = gate_env
    book = _clearance(env)
    monkeypatch.setattr(notify_dispatch, "_autosend_enabled", lambda _: False)
    _sign(env, book)
    monkeypatch.setattr(notify_dispatch, "_autosend_enabled", lambda _: True)
    book_service.add_attachment(env.db, book.id, "note.pdf", b"%PDF-1.4 x", user=env.signer)
    assert len(book.attachment_paths) == 1
    env.send.assert_not_called()


@pytest.mark.parametrize(
    ("template", "fields"),
    [
        ("Leave Application Form", {"leave_type": "Annual Leave", "total_days": "2"}),
        ("Duty Resumption Form", {"resumption_date": "22/10/2026"}),
    ],
)
def test_deleted_leave_gets_no_message_on_signing(gate_env, template, fields):
    env = gate_env
    book, leave = generate(env, template, fields=fields)
    leave_service.soft_delete_leave(env.db, leave.id)
    _sign(env, book)
    assert book.approval_state == "approved"
    env.send.assert_not_called()


@pytest.mark.parametrize(
    "selection,expected_code",
    [
        ("missing", "BRANCH_APPROVER_REQUIRED"),
        ("same", "BRANCH_APPROVER_SAME_AS_PROJECT"),
        ("inactive", "BRANCH_APPROVER_NOT_ELIGIBLE"),
        ("unprivileged", "BRANCH_APPROVER_NOT_ELIGIBLE"),
        ("unknown", "BRANCH_APPROVER_NOT_ELIGIBLE"),
        ("another manager", "BRANCH_APPROVER_NOT_ELIGIBLE"),
    ],
)
def test_admin_leave_requires_distinct_eligible_branch_approver(gate_env, selection, expected_code):
    env = gate_env
    book, leave = generate(env, "Administrative Leave Form")
    branch_id = env.branch.id
    if selection == "missing":
        branch_id = None
    elif selection == "same":
        branch_id = env.signer.id
    elif selection == "inactive":
        env.branch.status = "inactive"
    elif selection == "unprivileged":
        env.branch.role = "operator"
    elif selection == "unknown":
        branch_id = 999999
    elif selection == "another manager":
        branch_id = make_user(env.db, role="manager", email="other-manager@gate.test").id
    env.db.commit()
    with pytest.raises(document_service.ValidationFailedError) as caught:
        book_service.submit_for_approval(
            env.db,
            book.id,
            submitted_by_user_id=env.signer.id,
            approver_user_id=env.signer.id,
            branch_approver_user_id=branch_id,
            priority="normal",
            reviewer_user_ids=[],
        )
    assert caught.value.code == expected_code
    assert book.approval_state == "none"
    assert book.versions[-1].approval_steps == []
    assert leave.status == "Pending"
    env.send.assert_not_called()


def test_admin_branch_sign_is_partial_and_final_replays_frozen_signature(
    gate_env, tmp_path, monkeypatch
):
    env = gate_env
    branch_image = tmp_path / "branch.png"
    project_image = tmp_path / "project.png"
    Image.new("RGBA", (100, 40), (255, 0, 0, 255)).save(branch_image)
    Image.new("RGBA", (100, 40), (0, 0, 255, 255)).save(project_image)
    resolve = Mock(
        side_effect=lambda user: branch_image if user.id == env.branch.id else project_image
    )
    monkeypatch.setattr(book_service.user_signature_service, "resolve_signature", resolve)
    book, leave = generate(env, "Administrative Leave Form")
    version = book.versions[-1]
    submit(env, book)
    assert [
        (step.step_order, step.stage_label, step.assignee_user_id, step.kind)
        for step in sorted(version.approval_steps, key=lambda step: step.step_order)
    ] == [
        (0, "branch_manager", env.branch.id, "approver"),
        (1, "project_manager", env.signer.id, "approver"),
    ]
    with pytest.raises(document_service.ValidationFailedError) as caught:
        book_service.sign_book(env.db, book.id, user_id=env.signer.id, version_id=version.id)
    assert caught.value.code == "NOT_YOUR_STEP"
    note = "Branch checked staffing — موافق"
    book_service.sign_book(env.db, book.id, user_id=env.branch.id, version_id=version.id, note=note)
    assert book.approval_state == version.status == "pending"
    assert leave.status == "Pending"
    assert version.signed_pdf_path is None
    assert version.signed_at is None
    assert version.signed_by_user_id is None
    assert version.manager_sig_embedded is False
    assert version.signed_base_pdf_path is None
    assert version.signature_revision == 0
    env.send.assert_not_called()
    partial = env.db.get_one(Document, version.document_id)
    partial_path = _data_path(env, partial.docx_path)
    partial_doc = docx.Document(partial_path)
    assert any(note in cell.text for cell in partial_doc.tables[2].rows[1].cells)
    assert partial_doc.tables[2].rows[3].cells[1]._tc.xpath(".//w:drawing")
    assert not partial_doc.tables[3]._tbl.xpath(".//w:drawing")
    assert [
        drawing.role for drawing in signature_layout.inspect_signature_drawings(partial_path)
    ] == ["branch_manager"]
    frozen = dict(version.fields["_signing"]["stages"]["branch_manager"])
    assert frozen["note"] == note
    assert frozen["user_id"] == env.branch.id
    retained = _data_path(env, frozen["signature_path"])
    assert retained != branch_image
    assert retained.read_bytes() == branch_image.read_bytes()
    assert version.approval_steps[0].note == note
    branch_digest = signature_layout.inspect_signature_drawings(partial_path)[0].image_sha256
    assert branch_digest in _media(partial_path)
    branch_image.unlink()
    resolve.reset_mock()
    # The branch manager signed on an earlier day than the project manager.
    fields = copy.deepcopy(version.fields)
    fields["_signing"]["stages"]["branch_manager"]["signed_on"] = "01/01/2026"
    version.fields = fields
    env.db.flush()
    frozen["signed_on"] = "01/01/2026"
    book_service.sign_book(env.db, book.id, user_id=env.signer.id, version_id=version.id)
    assert [call.args[0].id for call in resolve.call_args_list] == [env.signer.id]
    assert version.fields["_signing"]["stages"]["branch_manager"] == frozen
    assert book.approval_state == version.status == "approved"
    assert leave.status == "Approved"
    assert version.signed_by_user_id == env.signer.id
    assert version.signed_at is not None
    final_path = _data_path(env, version.signed_pdf_path)
    assert branch_digest in _media(final_path)
    final_doc = docx.Document(final_path)
    assert any(note in cell.text for cell in final_doc.tables[2].rows[1].cells)
    assert final_doc.tables[2].rows[3].cells[1]._tc.xpath(".//w:drawing")
    assert final_doc.tables[3]._tbl.xpath(".//w:drawing")
    assert final_doc.tables[2].rows[2].cells[1].text.strip() == "01/01/2026"
    assert sorted(
        drawing.role for drawing in signature_layout.inspect_signature_drawings(final_path)
    ) == ["branch_manager", "manager"]
    assert env.send.call_count == 1


@pytest.mark.parametrize("stage", ["branch_manager", "project_manager"])
def test_admin_leave_rejection_at_either_stage_rejects_without_employee_message(gate_env, stage):
    env = gate_env
    book, leave = generate(env, "Administrative Leave Form")
    submit(env, book)
    version = book.versions[-1]
    if stage == "project_manager":
        book_service.sign_book(
            env.db, book.id, user_id=env.branch.id, version_id=version.id, note="Staffing checked"
        )
    book_service.decide_step(
        env.db,
        book.id,
        user_id=env.branch.id if stage == "branch_manager" else env.signer.id,
        version_id=version.id,
        decision="rejected",
        note="Not granted",
    )
    assert book.approval_state == version.status == "rejected"
    assert leave.status == "Rejected"
    env.send.assert_not_called()


_SEND_FOR_EVENT = notify_dispatch.send_for_event


@pytest.fixture()
def message_env(wal_gate_env, monkeypatch):
    """A signable leave whose employee gets a real message; ``sent`` is the gateway.

    The background hand-off is dropped: the server stops right after the save.
    """
    env = wal_gate_env
    env.employee.contact = "0501234567"
    env.db.commit()
    settings = Settings(
        openwa_enabled=True, openwa_api_base="http://x", openwa_api_key="k", sms_enabled=False
    )
    monkeypatch.setattr(notify_dispatch, "get_settings", lambda: settings)
    monkeypatch.setattr(notify_dispatch, "send_for_event", _SEND_FOR_EVENT)
    monkeypatch.setattr(notify_dispatch, "_deliver_soon", lambda _db, _row_id: None)
    env.sent = []
    monkeypatch.setattr(openwa_client, "is_registered", lambda _phone: True)
    monkeypatch.setattr(
        openwa_client,
        "send",
        lambda phone, _text: env.sent.append(phone) or openwa_client.SendResult(ok=True),
    )
    env.book, env.leave = generate(env)
    submit(env, env.book)
    return env


@pytest.mark.parametrize("shutting_down", [False, True])
def test_message_saved_with_the_signature_survives_a_stop_and_is_sent_once(
    message_env, monkeypatch, shutting_down
) -> None:
    env = message_env
    if shutting_down:  # the background thread takes no more work
        refuse = Mock(side_effect=RuntimeError("cannot schedule new futures after shutdown"))
        monkeypatch.setattr(notify_dispatch, "_deliver_soon", refuse)
    finish_signing(env, env.book)
    assert env.sent == []
    with session_mod.SessionLocal() as restarted:
        notify_dispatch.retry_queued(restarted)
        notify_dispatch.retry_queued(restarted)
        notify_dispatch.auto_send_for_book(restarted, env.book.id)
        assert len(env.sent) == 1
        row = restarted.scalars(select(OutboundMessage)).one()
        assert (row.status, row.event_type) == ("sent", "leave_permit")


def test_refused_signature_leaves_no_message(message_env, monkeypatch) -> None:
    """The database refuses the save that carries both."""
    env = message_env
    commit = env.db.commit

    def refuse_with_message() -> None:
        if any(isinstance(row, OutboundMessage) for row in env.db.new):
            raise OperationalError("commit", {}, Exception("database is locked"))
        commit()

    monkeypatch.setattr(env.db, "commit", refuse_with_message)
    with pytest.raises(OperationalError):
        finish_signing(env, env.book)
    env.db.rollback()
    with session_mod.SessionLocal() as other:
        assert other.get_one(Book, env.book.id).approval_state == "pending"
        assert other.get_one(Leave, env.leave.id).status == "Pending"
        assert other.scalars(select(OutboundMessage)).all() == []


def test_signature_stands_when_its_message_cannot_be_prepared(message_env, monkeypatch) -> None:
    env = message_env

    def broken(*_args, **_kwargs):
        raise KeyError("template")

    monkeypatch.setattr(notify_dispatch.sms_templates, "render_text", broken)
    finish_signing(env, env.book)
    with session_mod.SessionLocal() as other:
        assert other.get_one(Book, env.book.id).approval_state == "approved"
        assert other.get_one(Leave, env.leave.id).status == "Approved"


def test_generation_offers_the_new_record_before_it_is_saved(wal_gate_env) -> None:
    seen: list[tuple[int, bool]] = []

    def before_commit(book_id: int) -> None:
        with session_mod.SessionLocal() as other:
            seen.append((book_id, other.get(Book, book_id) is not None))

    book, _leave = generate(wal_gate_env, before_commit=before_commit)
    assert seen == [(book.id, False)]
