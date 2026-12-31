"""GET /api/v1/books/approval-log — the approvals log (#31).

Covers the contract of the two scopes:

- ``sent``: records the caller submitted (and only those), requiring
  ``books.view``, flattened to ApprovalLogItem rows carrying ref / subject /
  category / state / verdict / chain names / thumbnail document id;
- ``received``: pending assigned steps requiring ``books.approve``; callers who
  also hold ``books.view`` additionally see their decided steps from the last
  30 days, with the window boundary inclusive;
- paging: limit/offset with an honest total;
- routing: the literal ``approval-log`` segment must beat ``/{book_id}``.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import Session, sessionmaker

from app.api.deps import get_current_user
from app.db import session as session_mod
from app.db.models import (
    Base,
    Book,
    BookApprovalStep,
    BookCategory,
    BookVersion,
    Document,
    User,
)
from app.db.session import attach_sqlite_pragmas, get_db
from app.main import create_app
from app.services import perm_service
from tests.conftest import make_branch_manager


@pytest.fixture()
def api_db(monkeypatch: pytest.MonkeyPatch, tmp_path) -> Session:
    db_file = tmp_path / "test_books_approval_log.db"
    eng = create_engine(
        f"sqlite:///{db_file}", future=True, connect_args={"check_same_thread": False}
    )
    attach_sqlite_pragmas(eng, wal=False)
    Base.metadata.create_all(eng)
    TestSession = sessionmaker(bind=eng, autoflush=False, expire_on_commit=False, future=True)
    monkeypatch.setattr(session_mod, "engine", eng)
    monkeypatch.setattr(session_mod, "SessionLocal", TestSession)
    db = TestSession()
    perm_service.seed_role_defaults(db)
    db.add(BookCategory(id="HR", name_en="Human Resources", name_ar="الموارد البشرية", prefix="HR"))
    db.commit()
    try:
        yield db
    finally:
        db.close()
        eng.dispose()


def _user(db: Session, email: str, role: str) -> User:
    user = User(email=email, password_hash="x", role=role, status="active")
    db.add(user)
    db.commit()
    db.refresh(user)
    return user


def _days_ago(days: float) -> datetime:
    """Naive-UTC stamp ``days`` back — the clock every step stamp uses."""
    return datetime.now(UTC).replace(tzinfo=None) - timedelta(days=days)


def _client(db: Session, user: User) -> TestClient:
    app = create_app()
    app.dependency_overrides[get_db] = lambda: db
    app.dependency_overrides[get_current_user] = lambda: user
    return TestClient(app, raise_server_exceptions=True)


def _submitted_book(
    db: Session,
    *,
    book_id: int,
    ref: str,
    submitter: User,
    approver: User,
    state: str = "pending",
    subject: str | None = None,
    document_id: int | None = None,
    approver_state: str = "pending",
    decided_at: datetime | None = None,
) -> Book:
    """A submitted record: one version carrying one approver step."""
    if document_id is not None:
        db.add(
            Document(
                id=document_id,
                template_id="general_book",
                ref_number=ref,
                submission_id=f"sub-{document_id}",
            )
        )
    book = Book(
        id=book_id,
        category_id="HR",
        ref_number=ref,
        subject=subject,
        approval_state=state,
        submitted_by_user_id=submitter.id,
    )
    version = BookVersion(
        id=book_id,
        book_id=book_id,
        version_no=1,
        trigger="initial",
        status=state,
        document_id=document_id,
    )
    step = BookApprovalStep(
        book_id=book_id,
        step_order=0,
        stage_label="Approve",
        assignee_user_id=approver.id,
        kind="approver",
        state=approver_state,
    )
    if decided_at is not None:
        step.decided_at = decided_at
    version.approval_steps.append(step)
    book.versions.append(version)
    db.add(book)
    db.commit()
    return book


# ── sent scope ────────────────────────────────────────────────────────────────


def test_sent_scope_lists_only_caller_submissions(api_db: Session):
    submitter = _user(api_db, "submitter@x.ae", "manager")
    other = _user(api_db, "other@x.ae", "manager")
    approver = _user(api_db, "approver@x.ae", "manager")
    _submitted_book(
        api_db,
        book_id=1,
        ref="HR-0001",
        submitter=submitter,
        approver=approver,
        state="approved",
        approver_state="approved",
        subject="Leave request — Ahmed",
        document_id=77,
        decided_at=_days_ago(1),
    )
    _submitted_book(api_db, book_id=2, ref="HR-0002", submitter=other, approver=approver)

    body = (
        _client(api_db, submitter)
        .get("/api/v1/books/approval-log", params={"scope": "sent"})
        .json()
    )

    assert body["total"] == 1
    assert len(body["items"]) == 1
    row = body["items"][0]
    assert row["book_id"] == 1
    assert row["ref_number"] == "HR-0001"
    assert row["subject"] == "Leave request — Ahmed"
    assert row["category_name_en"] == "Human Resources"
    assert row["category_name_ar"] == "الموارد البشرية"
    assert row["status"] == "approved"
    assert row["verdict"] == "approved"
    assert row["decided_at"] is not None
    assert row["document_id"] == 77
    assert row["submitted_by_name"] == "submitter@x.ae"
    assert row["access_scope"] == "full"


def test_sent_scope_pending_row_has_null_verdict_and_decided_at(api_db: Session):
    submitter = _user(api_db, "submitter@x.ae", "operator")
    approver = _user(api_db, "approver@x.ae", "manager")
    _submitted_book(api_db, book_id=1, ref="HR-0001", submitter=submitter, approver=approver)

    row = (
        _client(api_db, submitter)
        .get("/api/v1/books/approval-log", params={"scope": "sent"})
        .json()["items"][0]
    )

    assert row["status"] == "pending"
    assert row["verdict"] is None
    assert row["decided_at"] is None
    assert row["submitted_at"] is not None
    assert row["approver_name"] == "approver@x.ae"


def test_sent_scope_status_filter_narrows_to_one_state(api_db: Session):
    submitter = _user(api_db, "submitter@x.ae", "operator")
    approver = _user(api_db, "approver@x.ae", "manager")
    _submitted_book(api_db, book_id=1, ref="HR-0001", submitter=submitter, approver=approver)
    _submitted_book(
        api_db,
        book_id=2,
        ref="HR-0002",
        submitter=submitter,
        approver=approver,
        state="returned",
        approver_state="returned",
        decided_at=_days_ago(1),
    )

    client = _client(api_db, submitter)
    pending = client.get(
        "/api/v1/books/approval-log", params={"scope": "sent", "status": "pending"}
    ).json()
    assert [row["book_id"] for row in pending["items"]] == [1]

    returned = client.get(
        "/api/v1/books/approval-log", params={"scope": "sent", "status": "returned"}
    ).json()
    assert [row["book_id"] for row in returned["items"]] == [2]


def test_sent_scope_rejected_verdict(api_db: Session):
    submitter = _user(api_db, "submitter@x.ae", "operator")
    approver = _user(api_db, "approver@x.ae", "manager")
    _submitted_book(
        api_db,
        book_id=1,
        ref="HR-0001",
        submitter=submitter,
        approver=approver,
        state="rejected",
        approver_state="rejected",
        decided_at=_days_ago(2),
    )

    row = (
        _client(api_db, submitter)
        .get("/api/v1/books/approval-log", params={"scope": "sent"})
        .json()["items"][0]
    )
    assert row["verdict"] == "rejected"
    assert row["decided_at"] is not None


def test_sent_scope_allows_caller_with_books_view(api_db: Session):
    """No books.approve is needed when the caller holds books.view."""
    plain = _user(api_db, "plain@x.ae", "operator")
    response = _client(api_db, plain).get("/api/v1/books/approval-log", params={"scope": "sent"})
    assert response.status_code == 200
    assert response.json() == {"items": [], "total": 0, "limit": 100, "offset": 0}


# ── received scope ────────────────────────────────────────────────────────────


def test_received_scope_lists_my_pending_step(api_db: Session):
    me = _user(api_db, "me@x.ae", "manager")
    submitter = _user(api_db, "submitter@x.ae", "operator")
    _submitted_book(api_db, book_id=1, ref="HR-0001", submitter=submitter, approver=me)

    body = _client(api_db, me).get("/api/v1/books/approval-log").json()

    assert body["total"] == 1
    row = body["items"][0]
    assert row["book_id"] == 1
    assert row["status"] == "pending"
    assert row["access_scope"] == "full"
    assert row["assigned_signer_user_id"] == me.id


def test_received_scope_excludes_other_assignees_steps(api_db: Session):
    me = _user(api_db, "me@x.ae", "manager")
    colleague = _user(api_db, "colleague@x.ae", "manager")
    submitter = _user(api_db, "submitter@x.ae", "operator")
    _submitted_book(api_db, book_id=1, ref="HR-0001", submitter=submitter, approver=colleague)

    body = _client(api_db, me).get("/api/v1/books/approval-log").json()
    assert body["total"] == 0
    assert body["items"] == []


def test_received_scope_decided_history_requires_all_status(api_db: Session):
    """A decided step is history, not the default ``pending`` filter — it needs
    an explicit status (or ``all``) to surface, and carries no cutoff."""
    me = _user(api_db, "me@x.ae", "manager")
    submitter = _user(api_db, "submitter@x.ae", "operator")
    _submitted_book(
        api_db,
        book_id=1,
        ref="HR-0001",
        submitter=submitter,
        approver=me,
        state="rejected",
        approver_state="rejected",
        decided_at=_days_ago(5),
    )

    client = _client(api_db, me)
    default_page = client.get("/api/v1/books/approval-log").json()
    assert default_page["total"] == 0

    row = client.get("/api/v1/books/approval-log", params={"status": "all"}).json()["items"][0]
    assert row["book_id"] == 1
    assert row["status"] == "rejected"
    assert row["verdict"] == "rejected"
    assert row["decided_at"] is not None


def test_received_scope_history_has_no_30_day_cutoff(api_db: Session):
    """The old rolling window is gone: a decision from well over 30 days ago
    still surfaces under status=all."""
    me = _user(api_db, "me@x.ae", "manager")
    submitter = _user(api_db, "submitter@x.ae", "operator")
    _submitted_book(
        api_db,
        book_id=1,
        ref="HR-0001",
        submitter=submitter,
        approver=me,
        state="rejected",
        approver_state="rejected",
        decided_at=_days_ago(400),
    )

    body = _client(api_db, me).get("/api/v1/books/approval-log", params={"status": "all"}).json()
    assert [row["book_id"] for row in body["items"]] == [1]


def test_received_scope_reviewer_pending_step_counts(api_db: Session):
    """Advisory reviewer steps are a queue too — same semantics as /awaiting."""
    me = _user(api_db, "me@x.ae", "manager")
    approver = _user(api_db, "approver@x.ae", "manager")
    submitter = _user(api_db, "submitter@x.ae", "operator")
    book = _submitted_book(api_db, book_id=1, ref="HR-0001", submitter=submitter, approver=approver)
    book.versions[0].approval_steps.append(
        BookApprovalStep(
            book_id=1,
            step_order=1,
            stage_label="Review",
            assignee_user_id=me.id,
            kind="reviewer",
            state="pending",
        )
    )
    api_db.commit()

    row = (
        _client(api_db, me)
        .get("/api/v1/books/approval-log", params={"kind": "reviewer"})
        .json()["items"][0]
    )
    assert row["book_id"] == 1
    assert row["status"] == "pending"
    assert row["reviewer_names"] == ["me@x.ae"]
    assert row["approver_name"] == "approver@x.ae"


def test_received_scope_late_review_stays_actionable_after_signer_decision(api_db: Session):
    """A reviewer's pending step outlives the signer's decision — late advisory
    feedback never blocks or reflects the signing verdict."""
    reviewer = _user(api_db, "late-reviewer@x.ae", "operator")
    approver = _user(api_db, "approver@x.ae", "manager")
    submitter = _user(api_db, "submitter@x.ae", "operator")
    book = _submitted_book(
        api_db,
        book_id=1,
        ref="HR-0001",
        submitter=submitter,
        approver=approver,
        state="approved",
        approver_state="approved",
        decided_at=_days_ago(1),
    )
    book.versions[0].approval_steps.append(
        BookApprovalStep(
            book_id=1,
            step_order=1,
            stage_label="Review",
            assignee_user_id=reviewer.id,
            kind="reviewer",
            state="pending",
        )
    )
    api_db.commit()

    row = (
        _client(api_db, reviewer)
        .get("/api/v1/books/approval-log", params={"kind": "reviewer"})
        .json()["items"][0]
    )
    assert row["book_id"] == 1
    assert row["status"] == "pending"
    # The review itself is still actionable ("pending"), but record_status
    # carries the signer's real outcome — this is what lets the UI label the
    # row "late advisory feedback" instead of a plain pending review.
    assert row["record_status"] == "approved"


def test_received_scope_requires_no_capability_only_assignment(api_db: Session):
    """A caller with neither ``books.view`` nor ``books.approve`` can still
    open the authenticated received queue; an unassigned caller sees an empty,
    not forbidden, page."""
    from app.db.models import UserPermission

    plain = _user(api_db, "plain@x.ae", "operator")
    api_db.add(UserPermission(user_id=plain.id, capability="books.view", effect="deny"))
    api_db.add(UserPermission(user_id=plain.id, capability="books.approve", effect="deny"))
    api_db.commit()
    response = _client(api_db, plain).get(
        "/api/v1/books/approval-log", params={"scope": "received"}
    )
    assert response.status_code == 200
    assert response.json()["items"] == []


def test_received_scope_reviewer_status_rejects_non_pending_all(api_db: Session):
    me = _user(api_db, "me@x.ae", "manager")
    response = _client(api_db, me).get(
        "/api/v1/books/approval-log",
        params={"kind": "reviewer", "status": "approved"},
    )
    assert response.status_code == 422


def test_received_scope_sent_kind_is_rejected(api_db: Session):
    me = _user(api_db, "me@x.ae", "manager")
    response = _client(api_db, me).get(
        "/api/v1/books/approval-log",
        params={"scope": "sent", "kind": "approver"},
    )
    assert response.status_code == 422


def test_approval_summary_reports_actionable_counts(api_db: Session):
    me = _user(api_db, "summary-signer@x.ae", "manager")
    submitter = _user(api_db, "submitter@x.ae", "operator")
    _submitted_book(api_db, book_id=1, ref="HR-0001", submitter=submitter, approver=me)

    summary = _client(api_db, me).get("/api/v1/books/approval-summary").json()
    assert summary["signature"]["count"] == 1
    assert summary["signature"]["oldest"]["book_id"] == 1
    assert summary["actionable_count"] == 1
    assert "approver" in summary["available_received_kinds"]


@pytest.mark.parametrize(
    ("ref", "template_id", "expected_kind"),
    [("REPORT-0001", "Report", "reviewer"), ("GS-0001", "general_book", "approver")],
)
def test_report_manager_worklist_is_review_not_signature(
    api_db: Session, ref: str, template_id: str, expected_kind: str
):
    from app.services import book_service

    manager = _user(api_db, "report-manager@x.ae", "manager")
    submitter = _user(api_db, "report-author@x.ae", "operator")
    api_db.add(BookCategory(id="GS", name_en="General", name_ar="عام", prefix="GS"))
    book = _submitted_book(api_db, book_id=1, ref=ref, submitter=submitter, approver=manager)
    book.category_id = "GS"
    book.versions[0].template_id = template_id
    api_db.commit()

    assert book_service.your_step_kind(book, manager.id) == expected_kind
    assert book_service.awaiting_count(api_db, user_id=manager.id, reviewer_only=True) == (
        1 if expected_kind == "reviewer" else 0
    )
    client = _client(api_db, manager)
    summary = client.get("/api/v1/books/approval-summary").json()
    assert summary["review"]["count"] == (1 if expected_kind == "reviewer" else 0)
    assert summary["signature"]["count"] == (1 if expected_kind == "approver" else 0)
    assert expected_kind in summary["available_received_kinds"]
    detail = client.get(f"/api/v1/books/{book.id}").json()
    assert detail["your_step_kind"] == expected_kind
    assert detail["can_sign"] is True
    for kind in ("approver", "reviewer"):
        rows = client.get("/api/v1/books/approval-log", params={"kind": kind}).json()["items"]
        assert [row["book_id"] for row in rows] == ([book.id] if kind == expected_kind else [])
    sent = (
        _client(api_db, submitter)
        .get("/api/v1/books/approval-log", params={"scope": "sent"})
        .json()["items"][0]
    )
    assert sent["approver_name"] == (manager.email if expected_kind == "approver" else None)
    assert sent["reviewer_names"] == ([manager.email] if expected_kind == "reviewer" else [])


def test_approval_summary_empty_for_uninvolved_user(api_db: Session):
    bystander = _user(api_db, "bystander@x.ae", "operator")
    summary = _client(api_db, bystander).get("/api/v1/books/approval-summary").json()
    assert summary["signature"]["count"] == 0
    assert summary["review"]["count"] == 0
    assert summary["actionable_count"] == 0


def test_approval_summary_returned_count_is_signer_returned_submissions_only(api_db: Session):
    """`returned_count` counts the CALLER's own SENT submissions a signer
    returned — never the caller's received-approver history. A signer who
    happens to have returned OTHER people's records must not see that
    reflected in their own "needs your changes" count, and an advisory
    reviewer's changes-requested note must not increment it either."""
    submitter = _user(api_db, "returned-submitter@x.ae", "operator")
    signer = _user(api_db, "returned-signer@x.ae", "manager")
    reviewer = _user(api_db, "returned-reviewer@x.ae", "operator")
    # The submitter's own record, returned by the signer.
    _submitted_book(
        api_db,
        book_id=1,
        ref="HR-0001",
        submitter=submitter,
        approver=signer,
        state="returned",
        approver_state="returned",
        decided_at=_days_ago(1),
    )
    # A record the SIGNER themself returned as approver — must not count
    # toward the signer's own returned_count (they didn't submit it).
    _submitted_book(
        api_db,
        book_id=2,
        ref="HR-0002",
        submitter=reviewer,
        approver=signer,
        state="returned",
        approver_state="returned",
        decided_at=_days_ago(1),
    )

    submitter_summary = _client(api_db, submitter).get("/api/v1/books/approval-summary").json()
    assert submitter_summary["returned_count"] == 1

    signer_summary = _client(api_db, signer).get("/api/v1/books/approval-summary").json()
    assert signer_summary["returned_count"] == 0


def test_approval_log_neighbors_reports_position_and_adjacent_rows(api_db: Session):
    me = _user(api_db, "neighbors@x.ae", "manager")
    submitter = _user(api_db, "submitter@x.ae", "operator")
    for i in range(1, 4):
        _submitted_book(
            api_db,
            book_id=i,
            ref=f"HR-{i:04d}",
            submitter=submitter,
            approver=me,
        )

    client = _client(api_db, me)
    middle = client.get("/api/v1/books/approval-log/2/neighbors", params={"sort": "oldest"}).json()
    assert middle["position"] == 2
    assert middle["total"] == 3
    assert middle["previous"]["book_id"] == 1
    assert middle["next"]["book_id"] == 3

    missing = client.get(
        "/api/v1/books/approval-log/999/neighbors", params={"sort": "oldest"}
    ).json()
    assert missing["position"] is None
    assert missing["previous"] is None
    assert missing["next"] is None


def test_sent_scope_neighbors_requires_paper_access(api_db: Session):
    from app.db.models import UserPermission

    submitter = _user(api_db, "sent-neighbors@x.ae", "operator")
    denied_submitter = _user(api_db, "denied-sent-neighbors@x.ae", "operator")
    approver = _user(api_db, "sent-neighbors-approver@x.ae", "manager")
    book = _submitted_book(
        api_db,
        book_id=1,
        ref="HR-0001",
        submitter=submitter,
        approver=approver,
    )
    denied_book = _submitted_book(
        api_db,
        book_id=2,
        ref="HR-0002",
        submitter=denied_submitter,
        approver=approver,
    )
    api_db.add_all(
        UserPermission(user_id=denied_submitter.id, capability=capability, effect="deny")
        for capability in ("books.view", "books.ledger")
    )
    api_db.commit()

    allowed = _client(api_db, submitter).get(
        f"/api/v1/books/approval-log/{book.id}/neighbors",
        params={"scope": "sent"},
    )
    assert allowed.status_code == 200, allowed.text

    denied = _client(api_db, denied_submitter).get(
        f"/api/v1/books/approval-log/{denied_book.id}/neighbors",
        params={"scope": "sent"},
    )
    assert denied.status_code == 403
    assert denied.json()["error"]["code"] == "FORBIDDEN"
    assert denied.json()["error"]["details"] == {"capability": "books.view"}


# ── pagination ────────────────────────────────────────────────────────────────


def test_sent_scope_pagination(api_db: Session):
    submitter = _user(api_db, "submitter@x.ae", "operator")
    approver = _user(api_db, "approver@x.ae", "manager")
    tied = _days_ago(1)
    for i in range(1, 4):
        book = _submitted_book(
            api_db, book_id=i, ref=f"HR-{i:04d}", submitter=submitter, approver=approver
        )
        book.versions[0].approval_context = {"submitted_at": tied.isoformat()}
    api_db.commit()

    client = _client(api_db, submitter)
    page1 = client.get(
        "/api/v1/books/approval-log", params={"scope": "sent", "limit": 2, "offset": 0}
    ).json()
    assert page1["total"] == 3
    assert len(page1["items"]) == 2
    assert page1["limit"] == 2
    assert page1["offset"] == 0
    page2 = client.get(
        "/api/v1/books/approval-log", params={"scope": "sent", "limit": 2, "offset": 2}
    ).json()
    assert page2["total"] == 3
    assert len(page2["items"]) == 1
    all_refs = {r["ref_number"] for r in page1["items"]} | {page2["items"][0]["ref_number"]}
    assert all_refs == {"HR-0001", "HR-0002", "HR-0003"}
    newest = client.get(
        "/api/v1/books/approval-log",
        params={"scope": "sent", "sort": "newest", "limit": 3},
    ).json()
    assert [row["book_id"] for row in newest["items"]] == [1, 2, 3]


def test_received_scope_pagination_covers_total_not_page(api_db: Session):
    me = _user(api_db, "me@x.ae", "manager")
    submitter = _user(api_db, "submitter@x.ae", "operator")
    for i in range(1, 4):
        _submitted_book(
            api_db,
            book_id=i,
            ref=f"HR-{i:04d}",
            submitter=submitter,
            approver=me,
            state="approved",
            approver_state="approved",
            decided_at=_days_ago(i),  # distinct activity stamps so ordering is stable
        )

    body = (
        _client(api_db, me)
        .get(
            "/api/v1/books/approval-log",
            params={"limit": 2, "offset": 0, "status": "all"},
        )
        .json()
    )
    assert body["total"] == 3
    assert len(body["items"]) == 2


def test_completed_review_survives_resubmission_without_reviving_revocation(api_db: Session):
    from sqlalchemy import select

    from app.db.models import BookRevisionAccess
    from app.services import book_service

    submitter = _user(api_db, "owner@x.ae", "operator")
    signer = _user(api_db, "signer@x.ae", "manager")
    reviewer = _user(api_db, "reviewer@x.ae", "operator")
    book = _submitted_book(
        api_db,
        book_id=1,
        ref="HR-0001",
        submitter=submitter,
        approver=signer,
    )
    book_service.add_reviewers(api_db, book.id, user_ids=[reviewer.id])
    book_service.record_review(
        api_db,
        book.id,
        user_id=reviewer.id,
        decision="reviewed",
        note="Original feedback",
        version_id=book.versions[0].id,
    )
    grant = api_db.scalar(
        select(BookRevisionAccess).where(
            BookRevisionAccess.user_id == reviewer.id,
        )
    )
    assert grant is not None
    revoked_at = _days_ago(0)
    grant.revoked_at = revoked_at
    grant.revoked_by_user_id = submitter.id
    grant.revocation_reason = "Synthetic administrator reason"
    api_db.commit()
    book_service.submit_for_approval(
        api_db,
        book.id,
        priority="Normal",
        approver_user_id=signer.id,
        reviewer_user_ids=[reviewer.id],
        submitted_by_user_id=submitter.id,
    )
    assert grant.note == "Original feedback"
    assert grant.revoked_at == revoked_at
    book_service.record_review(
        api_db,
        book.id,
        user_id=reviewer.id,
        decision="changes_requested",
        note="Later feedback",
        version_id=book.versions[0].id,
    )
    assert grant.note == "Later feedback"
    assert grant.revoked_at == revoked_at
    assert grant.revocation_reason == "Synthetic administrator reason"
    assert book.approval_state == "pending"


def test_state_override_does_not_manufacture_completed_assignment(api_db: Session):
    from sqlalchemy import select

    from app.db.models import BookRevisionAccess
    from app.services import book_service

    administrator = _user(api_db, "administrator@x.ae", "admin")
    signer = _user(api_db, "signer@x.ae", "manager")
    book = _submitted_book(
        api_db,
        book_id=1,
        ref="HR-0001",
        submitter=administrator,
        approver=signer,
    )
    book_service.override_state(
        api_db,
        book.id,
        target_state="rejected",
        actor=administrator,
        reason="Administrative change",
    )
    book_service.override_state(
        api_db,
        book.id,
        target_state="none",
        actor=administrator,
        reason="Draft reset",
    )
    assert list(api_db.scalars(select(BookRevisionAccess))) == []


def test_revision_changed_during_signing_does_not_publish_decision(api_db, monkeypatch, tmp_path):
    from sqlalchemy import select

    from app.api.errors import AppError
    from app.db.models import BookRevisionAccess
    from app.services import (
        artifact_service,
        book_service,
        document_service,
        user_signature_service,
    )

    signer = _user(api_db, "racing-signer@x.ae", "manager")
    book = _submitted_book(
        api_db,
        book_id=1,
        ref="HR-0001",
        submitter=signer,
        approver=signer,
    )
    first = book.versions[0]
    signature = tmp_path / "signature.png"
    signature.write_bytes(b"synthetic signature locator")
    monkeypatch.setattr(user_signature_service, "resolve_signature", lambda *_: signature)

    def render_while_revision_changes(*_args, **_kwargs):
        book.versions.append(BookVersion(book_id=book.id, version_no=2, status="none"))
        book.approval_state = "none"
        api_db.commit()
        unpublished = tmp_path / "not-published.pdf"
        return artifact_service.ArtifactResult(
            docx_path=unpublished.with_suffix(".docx"),
            conversion=artifact_service.ConversionOutcome(status="success", pdf_path=unpublished),
            created_paths=(unpublished,),
        )

    monkeypatch.setattr(document_service, "render_signed_artifact", render_while_revision_changes)
    with pytest.raises(AppError) as caught:
        book_service.sign_book(api_db, book.id, user_id=signer.id, version_id=first.id)
    assert caught.value.code == "REVISION_CHANGED"
    assert first.status == "pending"
    assert first.approval_steps[0].state == "pending"
    assert first.signed_pdf_path is None
    assert book.versions[-1].status == "none"
    assert list(api_db.scalars(select(BookRevisionAccess))) == []


def test_unfinished_superseded_reviewer_has_no_retained_read_access(api_db):
    from app.api.errors import AppError
    from app.db.models import UserPermission
    from app.services import book_service

    signer = _user(api_db, "signer@x.ae", "manager")
    reviewer = _user(api_db, "restricted@x.ae", "operator")
    api_db.add(UserPermission(user_id=reviewer.id, capability="books.view", effect="deny"))
    book = _submitted_book(
        api_db,
        book_id=1,
        ref="HR-0001",
        submitter=signer,
        approver=signer,
    )
    first = book.versions[0]
    book_service.add_reviewers(api_db, book.id, user_ids=[reviewer.id])
    assert (
        book_service.resolve_book_read_access(api_db, reviewer, book).selected_version_id
        == first.id
    )
    book.versions.append(BookVersion(book_id=book.id, version_no=2, status="none"))
    book.approval_state = "none"
    api_db.commit()
    with pytest.raises(AppError) as caught:
        book_service.resolve_book_read_access(api_db, reviewer, book, version_id=first.id)
    assert caught.value.code == "FORBIDDEN"
    assert first.approval_steps[-1].state == "pending"


def test_revoked_retained_access_is_skipped_not_a_500_across_the_callers_worklist(api_db: Session):
    """A revoked retained grant leaves historical assignment provenance
    (a completed step) behind, but that provenance is no longer visibility.
    `_approval_worklist` must silently omit that one book — not let
    `resolve_book_read_access`'s FORBIDDEN blow up the caller's entire
    worklist/summary, which would 403 every other unrelated row too."""
    from sqlalchemy import select

    from app.db.models import BookRevisionAccess, UserPermission
    from app.services import book_service

    submitter = _user(api_db, "revoke-submitter@x.ae", "operator")
    signer = _user(api_db, "revoke-signer@x.ae", "manager")
    reviewer = _user(api_db, "revoke-reviewer@x.ae", "operator")
    admin = _user(api_db, "revoke-admin@x.ae", "admin")
    api_db.add(UserPermission(user_id=reviewer.id, capability="books.view", effect="deny"))
    api_db.add(UserPermission(user_id=reviewer.id, capability="books.approve", effect="deny"))
    api_db.commit()

    # A second, unrelated record the reviewer can still see after the first
    # grant is revoked — proves the worklist keeps going instead of failing.
    other_book = _submitted_book(
        api_db,
        book_id=1,
        ref="HR-0001",
        submitter=submitter,
        approver=signer,
    )
    book_service.add_reviewers(api_db, other_book.id, user_ids=[reviewer.id])

    revoked_book = _submitted_book(
        api_db,
        book_id=2,
        ref="HR-0002",
        submitter=submitter,
        approver=signer,
    )
    book_service.add_reviewers(api_db, revoked_book.id, user_ids=[reviewer.id])
    book_service.record_review(
        api_db,
        revoked_book.id,
        user_id=reviewer.id,
        version_id=revoked_book.versions[0].id,
        decision="reviewed",
        note="Completed then revoked",
    )
    grant = api_db.scalar(
        select(BookRevisionAccess).where(BookRevisionAccess.user_id == reviewer.id)
    )
    assert grant is not None
    book_service.revoke_revision_access(
        api_db,
        book_id=revoked_book.id,
        access_id=grant.id,
        actor=admin,
        reason="Synthetic revocation regression test",
    )

    body = (
        _client(api_db, reviewer)
        .get("/api/v1/books/approval-log", params={"kind": "reviewer", "status": "all"})
        .json()
    )
    assert body["total"] == 1
    assert [row["book_id"] for row in body["items"]] == [other_book.id]

    summary = _client(api_db, reviewer).get("/api/v1/books/approval-summary")
    assert summary.status_code == 200, summary.text
    assert summary.json()["review"]["count"] == 1


def test_assigned_signer_can_recheck_the_current_package_without_register_access(api_db):
    from app.db.models import UserPermission
    from app.services import book_service

    submitter = _user(api_db, "submitter@x.ae", "operator")
    signer = _user(api_db, "assigned@x.ae", "manager")
    api_db.add(UserPermission(user_id=signer.id, capability="books.view", effect="deny"))
    book = _submitted_book(
        api_db, book_id=1, ref="HR-0001", submitter=submitter, approver=signer, document_id=111
    )
    version = book.versions[0]
    book_service.capture_approval_context(
        api_db, book, version, submitted_by_user_id=submitter.id, submitted_at=_days_ago(1)
    )
    book.included_papers_revision = 3
    api_db.commit()
    client = _client(api_db, signer)
    endpoint = f"/api/v1/books/{book.id}?version_id={version.id}"
    detail = client.get(endpoint).json()
    assert detail["access_scope"] == "assigned_revision"
    assert detail["can_sign"]
    assert detail["included_papers_revision"] == 3
    assert detail["included_papers"] == []
    assert detail["included_papers_history"] == []

    step = version.approval_steps[0]
    step.state = version.status = book.approval_state = "returned"
    step.decided_at = _days_ago(0)
    book_service.retain_revision_access(api_db, version, step)
    book.included_papers_revision = 4
    api_db.commit()
    retained = client.get(endpoint).json()
    assert not retained["can_sign"]
    assert retained["included_papers_revision"] == 0


def test_restricted_worklist_row_never_leaks_the_live_current_submitter_name(api_db: Session):
    """`submitted_by_name` (unlike `submitted_by_user_id`) must never fall back
    to the Book's LIVE, current submitter for a restricted (assigned_revision)
    row — that submitter may belong to a later revision the caller has no
    authorization to read. It must come from the assigned revision's own
    frozen `approval_context` snapshot, exactly like `priority` and the
    doc-manager fields already do."""
    from app.db.models import UserPermission
    from app.services import book_service

    original_submitter = _user(api_db, "original-submitter@x.ae", "operator")
    signer = _user(api_db, "leak-signer@x.ae", "manager")
    secret_resubmitter = _user(api_db, "secret-resubmitter@x.ae", "operator")
    api_db.add(UserPermission(user_id=signer.id, capability="books.view", effect="deny"))
    book = _submitted_book(
        api_db,
        book_id=1,
        ref="HR-0001",
        submitter=original_submitter,
        approver=signer,
        state="returned",
        approver_state="returned",
        decided_at=_days_ago(1),
    )
    v1 = book.versions[0]
    book_service.capture_approval_context(
        api_db,
        book,
        v1,
        submitted_by_user_id=original_submitter.id,
        submitted_at=v1.approval_steps[0].created_at,
    )
    book_service.retain_revision_access(api_db, v1, v1.approval_steps[0])
    api_db.commit()

    # The book is later resubmitted by a DIFFERENT person — the live
    # Book.submitted_by_user_id now points at someone the restricted signer
    # (retained access to v1 only) is not authorized to see.
    book.submitted_by_user_id = secret_resubmitter.id
    api_db.commit()

    row = (
        _client(api_db, signer)
        .get("/api/v1/books/approval-log", params={"status": "all"})
        .json()["items"][0]
    )
    assert row["access_scope"] == "assigned_revision"
    assert row["submitted_by_user_id"] is None
    assert row["submitted_by_name"] != "secret-resubmitter@x.ae"
    assert row["submitted_by_name"] == "original-submitter@x.ae"


# ── default sort: newest first ────────────────────────────────────────────────


def _stamp_submitted(book: Book, days: float) -> None:
    book.versions[0].approval_context = {"submitted_at": _days_ago(days).isoformat()}


def _three_by_age(db: Session, **book_kwargs) -> None:
    """Books 1..3 submitted 3, 2 and 1 days ago (book 3 is the newest)."""
    for i, age in ((1, 3), (2, 2), (3, 1)):
        book = _submitted_book(db, book_id=i, ref=f"HR-{i:04d}", **book_kwargs)
        _stamp_submitted(book, age)
    db.commit()


def test_sent_approved_defaults_to_newest_first_and_oldest_flips_it(api_db: Session):
    submitter = _user(api_db, "submitter@x.ae", "operator")
    approver = _user(api_db, "approver@x.ae", "manager")
    _three_by_age(
        api_db,
        submitter=submitter,
        approver=approver,
        state="approved",
        approver_state="approved",
    )

    client = _client(api_db, submitter)
    params = {"scope": "sent", "status": "approved"}
    default = client.get("/api/v1/books/approval-log", params=params).json()
    assert [row["book_id"] for row in default["items"]] == [3, 2, 1]
    oldest = client.get("/api/v1/books/approval-log", params={**params, "sort": "oldest"}).json()
    assert [row["book_id"] for row in oldest["items"]] == [1, 2, 3]


def test_received_pending_defaults_to_newest_first_and_oldest_flips_it(api_db: Session):
    me = _user(api_db, "me@x.ae", "manager")
    submitter = _user(api_db, "submitter@x.ae", "operator")
    _three_by_age(api_db, submitter=submitter, approver=me)

    client = _client(api_db, me)
    params = {"scope": "received", "status": "pending"}
    default = client.get("/api/v1/books/approval-log", params=params).json()
    assert [row["book_id"] for row in default["items"]] == [3, 2, 1]
    oldest = client.get("/api/v1/books/approval-log", params={**params, "sort": "oldest"}).json()
    assert [row["book_id"] for row in oldest["items"]] == [1, 2, 3]


def test_neighbors_default_to_newest_first_and_follow_the_sort(api_db: Session):
    me = _user(api_db, "me@x.ae", "manager")
    submitter = _user(api_db, "submitter@x.ae", "operator")
    _three_by_age(api_db, submitter=submitter, approver=me)

    client = _client(api_db, me)
    default = client.get("/api/v1/books/approval-log/2/neighbors").json()
    assert default["position"] == 2
    assert default["previous"]["book_id"] == 3
    assert default["next"]["book_id"] == 1
    oldest = client.get("/api/v1/books/approval-log/2/neighbors", params={"sort": "oldest"}).json()
    assert oldest["previous"]["book_id"] == 1
    assert oldest["next"]["book_id"] == 3


def test_approval_summary_oldest_waiting_stays_the_oldest(api_db: Session):
    """The default list order flipped; the 'oldest waiting' metadata did not."""
    me = _user(api_db, "me@x.ae", "manager")
    submitter = _user(api_db, "submitter@x.ae", "operator")
    _three_by_age(api_db, submitter=submitter, approver=me)

    summary = _client(api_db, me).get("/api/v1/books/approval-summary").json()
    assert summary["signature"]["count"] == 3
    assert summary["signature"]["oldest"]["book_id"] == 1


def test_approval_summary_sent_oldest_stays_the_oldest(api_db: Session):
    submitter = _user(api_db, "submitter@x.ae", "operator")
    approver = _user(api_db, "approver@x.ae", "manager")
    _three_by_age(api_db, submitter=submitter, approver=approver)

    summary = _client(api_db, submitter).get("/api/v1/books/approval-summary").json()
    assert summary["sent"]["count"] == 3
    assert summary["sent"]["oldest"]["book_id"] == 1


def test_admin_leave_api_builds_ordered_chain_and_only_active_stage_is_actionable(api_db):
    from app.services import book_service, notification_service

    submitter = _user(api_db, "branch-submit@x.ae", "admin")
    branch = _user(api_db, "branch-manager@x.ae", "manager")
    make_branch_manager(api_db, branch)
    project = _user(api_db, "project-manager@x.ae", "manager")
    book = _submitted_book(api_db, book_id=1, ref="HR-0001", submitter=submitter, approver=project)
    version = book.versions[0]
    version.template_id = "Administrative Leave Form"
    version.fields = {"start_date": "03/11/2026", "end_date": "03/11/2026"}
    version.approval_steps.clear()
    version.status = book.approval_state = "none"
    api_db.commit()
    client = _client(api_db, submitter)
    missing = client.post(f"/api/v1/books/{book.id}/submit", json={"approver_user_id": project.id})
    assert missing.status_code == 422, missing.text
    assert "BRANCH_APPROVER_REQUIRED" in missing.text
    same = client.post(
        f"/api/v1/books/{book.id}/submit",
        json={"approver_user_id": project.id, "branch_approver_user_id": project.id},
    )
    assert same.status_code == 422, same.text
    assert "BRANCH_APPROVER_SAME_AS_PROJECT" in same.text
    submitted = client.post(
        f"/api/v1/books/{book.id}/submit",
        json={"approver_user_id": project.id, "branch_approver_user_id": branch.id},
    )
    assert submitted.status_code == 200, submitted.text
    steps = sorted(version.approval_steps, key=lambda step: step.step_order)
    assert [(step.step_order, step.stage_label) for step in steps] == [
        (0, "branch_manager"),
        (1, "project_manager"),
    ]
    assert '"stage_label":"branch_manager"' in submitted.text
    assert '"step_order":1' in submitted.text

    def assert_worklist(user, count):
        assert len(book_service.list_awaiting(api_db, user_id=user.id)) == count
        assert book_service.awaiting_count(api_db, user_id=user.id, reviewer_only=False) == count
        assert notification_service.relevant_counts(api_db, user).approvals == count
        user_client = _client(api_db, user)
        summary = user_client.get("/api/v1/books/approval-summary")
        assert summary.status_code == 200, summary.text
        assert summary.json()["signature"]["count"] == count
        assert summary.json()["actionable_count"] == count
        received = user_client.get("/api/v1/books/approval-log")
        assert received.status_code == 200, received.text
        assert [row["book_id"] for row in received.json()["items"]] == ([book.id] if count else [])
        detail = user_client.get(f"/api/v1/books/{book.id}")
        assert detail.status_code == 200, detail.text
        assert detail.json()["can_sign"] is bool(count)

    assert_worklist(branch, 1)
    assert_worklist(project, 0)
    premature = _client(api_db, project).post(
        f"/api/v1/books/{book.id}/sign", json={"version_id": version.id}
    )
    assert premature.status_code == 422, premature.text
    assert "NOT_YOUR_STEP" in premature.text
    steps[0].state = "approved"
    steps[0].decided_at = datetime.now(UTC).replace(tzinfo=None)
    api_db.commit()
    assert_worklist(branch, 0)
    assert_worklist(project, 1)
    sent = client.get(
        "/api/v1/books/approval-log", params={"scope": "sent", "status": "pending"}
    ).json()
    assert sent["total"] == 1
    assert sent["items"][0]["verdict"] is None
    assert sent["items"][0]["status"] == "pending"


@pytest.mark.parametrize("template", ["Leave Permit Form", "general_book"])
def test_non_admin_submit_stays_single_step_and_ignores_branch_selection(api_db, template):
    from app.services import book_service

    submitter = _user(api_db, "single-submit@x.ae", "admin")
    project = _user(api_db, "single-project@x.ae", "manager")
    book = _submitted_book(api_db, book_id=1, ref="HR-0001", submitter=submitter, approver=project)
    version = book.versions[0]
    version.template_id = template
    version.approval_steps.clear()
    version.status = book.approval_state = "none"
    api_db.commit()
    book_service.submit_for_approval(
        api_db,
        book.id,
        submitted_by_user_id=submitter.id,
        approver_user_id=project.id,
        branch_approver_user_id=999999,
        reviewer_user_ids=[],
        priority="Normal",
    )
    assert len(version.approval_steps) == 1
    assert version.approval_steps[0].assignee_user_id == project.id
    assert version.approval_steps[0].step_order == 0


def test_sign_api_accepts_note_and_rejects_over_limit_before_signing(api_db, monkeypatch):
    from unittest.mock import Mock

    from app.services import book_service

    submitter = _user(api_db, "note-submit@x.ae", "admin")
    signer = _user(api_db, "note-signer@x.ae", "manager")
    book = _submitted_book(api_db, book_id=1, ref="HR-0001", submitter=submitter, approver=signer)
    sign = Mock(return_value=book)
    monkeypatch.setattr(book_service, "sign_book", sign)
    client = _client(api_db, signer)
    endpoint = f"/api/v1/books/{book.id}/sign"
    for invalid in ({"note": "x" * 1001}, {"confirmed_closing": "not-a-digest"}):
        rejected = client.post(endpoint, json={"version_id": 1, **invalid})
        assert rejected.status_code == 422, rejected.text
    sign.assert_not_called()
    for note, extra in (
        (None, {}),
        ("x" * 1000, {}),
        ("Reviewed", {"confirmed_closing": "a" * 64}),
    ):
        result = client.post(endpoint, json={"version_id": 1, "note": note, **extra})
        assert result.status_code == 200, result.text
        sign.assert_called_with(
            api_db,
            book.id,
            user_id=signer.id,
            version_id=1,
            note=note,
            package_revision=None,
            confirmed_closing=extra.get("confirmed_closing"),
        )


def _chain_book(
    db: Session,
    book_id: int,
    *,
    created_minute: int,
    steps: list[tuple[User, str, str]],
    superseded: list[tuple[User, str, str]] | None = None,
    ref: str | None = None,
    category: str = "HR",
    template: str | None = None,
    state: str = "pending",
    confidentiality: str = "general",
    deleted: bool = False,
) -> Book:
    """A record whose current revision carries ``steps`` (assignee, kind,
    state) in step order; ``superseded`` adds an older revision's chain."""
    book = Book(
        id=book_id,
        category_id=category,
        ref_number=ref or f"{category}-{book_id:04d}",
        subject=f"Synthetic subject {book_id}",
        approval_state=state,
        confidentiality=confidentiality,
        created_at=datetime(2026, 1, 1) + timedelta(minutes=created_minute),
        deleted_at=datetime(2026, 1, 2) if deleted else None,
    )
    chains = [superseded, steps] if superseded is not None else [steps]
    for version_no, chain in enumerate(chains, start=1):
        version = BookVersion(
            version_no=version_no, trigger="initial", status=state, template_id=template
        )
        for order, (assignee, kind, step_state) in enumerate(chain):
            version.approval_steps.append(
                BookApprovalStep(
                    book_id=book_id,
                    step_order=order,
                    stage_label="Stage",
                    assignee_user_id=assignee.id,
                    kind=kind,
                    state=step_state,
                )
            )
        book.versions.append(version)
    db.add(book)
    db.commit()
    return book


@pytest.mark.parametrize("can_sign", [True, False])
def test_awaiting_list_loads_only_current_actionable_assignments(api_db: Session, can_sign: bool):
    """``list_awaiting`` and ``awaiting_count`` agree over a mixed population:
    only the active stage of the latest revision counts, retained or revoked
    history never does, late advisory reviews and Report manager reviews do.
    The list materialises only the matching records, newest first, and push
    items still go to every assignee whatever their signing capability."""
    from sqlalchemy import event, select
    from sqlalchemy.orm import Session as OrmSession

    from app.db.models import BookRevisionAccess, UserPermission
    from app.services import book_service, notification_service

    me = _user(api_db, "awaiting-me@x.ae", "manager")
    signer = _user(api_db, "awaiting-signer@x.ae", "manager")
    other = _user(api_db, "awaiting-other@x.ae", "operator")
    admin = _user(api_db, "awaiting-admin@x.ae", "admin")
    if not can_sign:
        api_db.add(UserPermission(user_id=me.id, capability="books.approve", effect="deny"))
    api_db.add(BookCategory(id="GS", name_en="General", name_ar="عام", prefix="GS"))
    api_db.commit()

    # Revoked retained review: completed on the current revision, then revoked.
    revoked = _submitted_book(api_db, book_id=20, ref="HR-0020", submitter=other, approver=signer)
    book_service.add_reviewers(api_db, revoked.id, user_ids=[me.id])
    book_service.record_review(
        api_db,
        revoked.id,
        user_id=me.id,
        version_id=revoked.versions[0].id,
        decision="reviewed",
        note="Completed then revoked",
    )
    grant = api_db.scalar(select(BookRevisionAccess).where(BookRevisionAccess.user_id == me.id))
    assert grant is not None
    book_service.revoke_revision_access(
        api_db,
        book_id=revoked.id,
        access_id=grant.id,
        actor=admin,
        reason="Synthetic revocation",
    )

    report = {"category": "GS", "template": "Report"}
    pending, approved = "pending", "approved"
    population = {
        # Current actionable assignments, created out of id order.
        1: {"created_minute": 5, "steps": [(me, "approver", pending)], "confidentiality": "secret"},
        2: {"created_minute": 9, "steps": [(me, "", pending)]},
        3: {
            "created_minute": 1,
            "state": "approved",
            "steps": [(signer, "approver", approved), (me, "reviewer", pending)],
        },
        4: {
            "created_minute": 7,
            "ref": "REPORT-0004",
            **report,
            "steps": [(me, "approver", pending)],
        },
        5: {"created_minute": 3, "steps": [(me, "approver", pending), (me, "reviewer", pending)]},
        6: {
            "created_minute": 8,
            "steps": [(signer, "approver", approved), (me, "approver", pending)],
        },
        # Someone else's chain, a later stage, superseded and retained history,
        # a deleted record, a stage after a rejection and another's Report.
        7: {
            "created_minute": 2,
            "steps": [(signer, "approver", pending), (other, "reviewer", pending)],
        },
        8: {
            "created_minute": 4,
            "steps": [(signer, "approver", pending), (me, "approver", pending)],
        },
        9: {
            "created_minute": 6,
            "steps": [(signer, "approver", pending)],
            "superseded": [(me, "approver", pending), (me, "reviewer", pending)],
        },
        10: {
            "created_minute": 10,
            "steps": [(signer, "approver", pending)],
            "superseded": [(me, "approver", approved)],
        },
        11: {"created_minute": 11, "steps": [(me, "approver", pending)], "deleted": True},
        12: {
            "created_minute": 12,
            "state": "rejected",
            "steps": [(signer, "approver", "rejected"), (me, "approver", pending)],
        },
        13: {
            "created_minute": 13,
            "ref": "REPORT-0013",
            **report,
            "steps": [(signer, "approver", pending)],
        },
    }
    for book_id, spec in population.items():
        _chain_book(api_db, book_id, **spec)

    roles = {
        1: "approver",
        2: "approver",
        3: "reviewer",
        4: "reviewer",
        5: "approver",
        6: "approver",
    }
    newest_first = [2, 6, 4, 1, 5, 3]

    loaded: list[object] = []

    def on_load(target: object, _context: object) -> None:
        loaded.append(target)

    with OrmSession(api_db.get_bind()) as fresh:
        for model in (Book, BookVersion, BookApprovalStep):
            event.listen(model, "load", on_load)
        try:
            rows = book_service.list_awaiting(fresh, user_id=me.id)
        finally:
            for model in (Book, BookVersion, BookApprovalStep):
                event.remove(model, "load", on_load)
        assert [book.id for book in rows] == newest_first
        assert {book.id: book_service.your_step_kind(book, me.id) for book in rows} == roles
        assert {type(o).__name__ for o in loaded} == {"Book", "BookVersion", "BookApprovalStep"}
        assert sorted(o.id for o in loaded if isinstance(o, Book)) == sorted(roles)
        assert all(
            o.book_id in roles for o in loaded if isinstance(o, BookVersion | BookApprovalStep)
        )

    assert book_service.awaiting_count(api_db, user_id=me.id, reviewer_only=False) == 6
    assert book_service.awaiting_count(api_db, user_id=me.id, reviewer_only=True) == 2
    counts = notification_service.relevant_counts(api_db, me)
    assert counts.approvals == (6 if can_sign else 2)

    items = {
        item.ref: item
        for item in notification_service.actionable_items(api_db, me)
        if item.kind in {"approval", "review"}
    }
    assert {ref: item.kind for ref, item in items.items()} == {
        f"book:{book_id}": "review" if role == "reviewer" else "approval"
        for book_id, role in roles.items()
    }
    assert items["book:1"].subject is None
    assert items["book:2"].subject == "Synthetic subject 2"
