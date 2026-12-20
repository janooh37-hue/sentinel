"""Records desk SQL must retain the same visibility and workflow semantics."""

from datetime import datetime
from importlib import import_module

from sqlalchemy.orm import Session

from app.db.models import (
    Book,
    BookApprovalStep,
    BookCategory,
    BookEditSession,
    BookFolder,
    BookFolderItem,
    BookRecipient,
    BookVersion,
)
from app.schemas.book import BookRead
from app.services import book_post_activity, book_send_service, book_service, notification_service
from tests.conftest import make_user

STAMP = datetime(2026, 8, 3, 10)


def test_quiet_bell_does_not_resolve_organization_or_review_history(db_session, count_queries):
    actor = make_user(db_session, role="admin", email="quiet-bell@example.test")
    db_session.refresh(actor)
    with count_queries() as queries:
        assert book_post_activity.unseen_notice_count(db_session, actor) == 0
    assert queries.count == 1


def test_folder_search_only_snippets_its_current_visible_page(db_session: Session) -> None:
    db = db_session
    db.add(BookCategory(id="GS", prefix="GS"))
    db.commit()
    migration = import_module("app.db.migrations.versions.0057_books_fts")
    for sql in migration.UPGRADE_SQL:
        db.connection().exec_driver_sql(sql)
    db.commit()
    reader = make_user(db, email="search-reader@example.test")
    other = make_user(db, email="search-other@example.test")
    private = Book(
        category_id="GS",
        ref_number="S-1",
        search_text="junction private contents",
        confidentiality="personal",
        created_by_user_id=other.id,
    )
    public = Book(category_id="GS", ref_number="S-2", search_text="junction public contents")
    directed = Book(
        category_id="GS",
        ref_number="S-3",
        search_text="junction sent contents",
        confidentiality="directed",
        created_by_user_id=other.id,
    )
    subject_only = Book(category_id="GS", ref_number="S-4", subject="A junction report")
    deleted = Book(category_id="GS", ref_number="S-5", search_text="junction", deleted_at=STAMP)
    elsewhere = Book(category_id="GS", ref_number="S-6", search_text="junction elsewhere")
    folder = BookFolder(name="Folder", owner_user_id=reader.id, created_by_user_id=reader.id)
    db.add_all([private, public, directed, subject_only, deleted, elsewhere, folder])
    db.flush()
    delivery = BookRecipient(
        book_id=directed.id, user_id=reader.id, sent_by_user_id=other.id, purpose="info"
    )
    db.add(delivery)
    db.add_all(
        BookFolderItem(folder_id=folder.id, book_id=book.id, added_by_user_id=reader.id)
        for book in (private, public, directed, subject_only, deleted)
    )
    db.commit()

    def search(offset: int) -> tuple[list[Book], int, dict[int, str]]:
        return book_service.list_books(
            db, user=reader, folder_id=folder.id, q="junct", sort="ref", limit=1, offset=offset
        )

    rows, total, snippets = search(0)
    assert [row.id for row in rows] == [public.id]
    assert total == 3
    assert set(snippets) == {public.id}
    assert "[junction]" in snippets[public.id]

    rows, total, snippets = search(1)
    assert [row.id for row in rows] == [directed.id]
    assert total == 3
    assert set(snippets) == {directed.id}

    assert search(2) == ([subject_only], 3, {})
    assert search(3) == ([], 3, {})

    delivery.revoked_at = STAMP
    db.commit()
    assert search(1) == ([subject_only], 2, {})
    assert delivery.read_at is None


def test_inbox_totals_count_only_live_visible_sends_and_distinct_outgoing_records(
    db_session: Session,
) -> None:
    db = db_session
    reader = make_user(db, email="inbox-reader@example.test")
    sender = make_user(db, email="inbox-sender@example.test")
    other = make_user(db, email="inbox-other@example.test")
    db.add(BookCategory(id="GS", prefix="GS"))
    db.flush()

    def record(ref: str, **fields: object) -> Book:
        paper = Book(category_id="GS", ref_number=ref, **fields)
        db.add(paper)
        db.flush()
        return paper

    unread = record("I-1", confidentiality="directed", created_by_user_id=sender.id)
    read = record("I-2")
    done = record("I-3")
    archived = record("I-4")
    recalled = record("I-5", confidentiality="directed", created_by_user_id=sender.id)
    deleted = record("I-6", deleted_at=STAMP)
    uncleared = record("I-7", confidentiality="secret")
    outgoing = record("I-8")
    for paper, purpose, stamps in (
        (unread, "action", {}),
        (read, "info", {"read_at": STAMP}),
        (done, "reply", {"done_at": STAMP}),
        (archived, "circulate", {"archived_at": STAMP, "done_at": STAMP}),
        (recalled, "action", {"revoked_at": STAMP}),
        (deleted, "action", {}),
        (uncleared, "action", {}),
    ):
        db.add(
            BookRecipient(
                book_id=paper.id,
                user_id=reader.id,
                sent_by_user_id=sender.id,
                purpose=purpose,
                **stamps,
            )
        )
    db.add_all(
        BookRecipient(
            book_id=outgoing.id, user_id=target.id, sent_by_user_id=reader.id, purpose="info"
        )
        for target in (sender, other)
    )
    db.commit()

    summary = book_send_service.inbox_summary(db, reader)
    assert (summary.received, summary.unread, summary.sent, summary.archived) == (2, 1, 1, 1)
    assert summary.by_purpose.model_dump() == {"action": 1, "info": 1, "reply": 0, "circulate": 0}
    assert notification_service.relevant_counts(db, reader, precomputed_leaves=0).inbox == 1
    assert [book.id for _, book in book_send_service.unread_received(db, reader)] == [unread.id]
    for scope, expected in (("received", 2), ("sent", 1), ("done", 1), ("archived", 1)):
        _, total, _ = book_service.list_books(db, user=reader, inbox=scope)
        facets, _ = book_service.service_facets(db, reader, inbox=scope)
        assert total == facets.count == expected


def test_record_page_serializes_approval_history_with_a_bounded_query_count(
    db_session: Session, count_queries
) -> None:
    db = db_session
    reviewer = make_user(db, email="page-reviewer@example.test")
    db.add(BookCategory(id="GS", prefix="GS"))
    books = [Book(category_id="GS", ref_number=f"P-{i}") for i in range(12)]
    db.add_all(books)
    db.flush()
    versions = [BookVersion(book_id=book.id, version_no=1, template_id="Report") for book in books]
    db.add_all(versions)
    db.flush()
    db.add_all(
        BookApprovalStep(
            book_id=version.book_id,
            version_id=version.id,
            step_order=1,
            stage_label="review",
            assignee_user_id=reviewer.id,
        )
        for version in versions
    )
    db.commit()

    with count_queries() as queries:
        rows, total, _ = book_service.list_books(db, limit=12)
        page = [BookRead.model_validate(row) for row in rows]

    assert total == len(page) == 12
    assert {row.ref_number for row in page} == {book.ref_number for book in books}
    assert all(row.approval_steps[0].assignee_user_id == reviewer.id for row in page)
    assert queries.count <= 7


def test_facets_distinguish_legacy_active_drafts_and_latest_revision(db_session: Session) -> None:
    db = db_session
    actor = make_user(db, email="facet-reader@example.test")
    db.add(BookCategory(id="GS", prefix="GS"))
    db.flush()
    legacy = Book(category_id="GS", ref_number="F-1", subject="\t ReSiGnAtIoN FoRm — legacy")
    versioned = Book(category_id="GS", ref_number="F-2", subject="Report", approval_state="pending")
    report = Book(category_id="GS", ref_number="REPORT-2026-001", subject="Not a form title")
    alias = Book(category_id="GS", ref_number="F-3", subject="Not a form title")
    db.add_all([legacy, versioned, report, alias])
    db.flush()
    db.add_all(
        [
            BookVersion(book_id=versioned.id, version_no=3, template_id=None),
            BookVersion(book_id=versioned.id, version_no=1, template_id="Report"),
            BookVersion(book_id=alias.id, version_no=1, template_id="Security Permit"),
            BookEditSession(
                book_id=report.id, user_id=actor.id, token="draft", working_path="draft.docx"
            ),
        ]
    )
    db.commit()

    all_records, services = book_service.service_facets(db, actor)
    assert all_records.states == {"none": 3, "pending": 1}
    assert {service.service_id: service.states for service in services} == {
        "Resignation Letter": {"none": 1},
        "Report": {"none": 1},
        "General Book": {"none": 1},
        "other": {"pending": 1},
    }
