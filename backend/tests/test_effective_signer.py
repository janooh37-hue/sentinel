"""One rule for who a paper names (``manager_service.effective_signer``), on every path
that creates, derives, makes, renews, edits or sends one."""

from collections.abc import Callable
from datetime import UTC, date, datetime
from types import SimpleNamespace

import docx
import pytest
from fastapi import BackgroundTasks
from sqlalchemy import func, select

from app.api.errors import AppError
from app.api.v1 import documents
from app.config import get_settings
from app.core import clock
from app.core.constants import DEFAULT_MANAGER_TITLE, INMATE_AFFAIRS_MANAGER_TITLE
from app.db.models import (
    Book,
    BookCategory,
    BookVersion,
    Document,
    Employee,
    ItemPermit,
    Leave,
    Manager,
    Permit,
)
from app.schemas.book import BookDeriveRequest
from app.schemas.duty import DutyCoverLetterRequest, DutyTransferMove
from app.schemas.permit import PermitPersonCreate, PermitValidityPeriod, VehicleLicenceScan
from app.services import (
    book_link_service,
    book_service,
    document_service,
    duty_cover_service,
    duty_service,
    item_permit_service,
    leave_service,
    manager_service,
    permit_service,
    word_book_service,
)
from tests.conftest import make_branch_manager, make_user
from tests.test_signing_manager_choice import (
    _current,
    _edit,
    _issue,
    _letter_path,
    _permit,
    _saved_in_word,
    _send,
    _signer,
    _text,
    office,
)

__all__ = ["office"]

INMATE = "Inmate Conduct Violations"
FIELDS: dict[str, dict[str, object]] = {
    "General Book": {"subject": "s", "body": "<p>b</p>"},
    "Warning Form": {"violation_type": "x"},
    "Resignation Letter": {"reason": "<p>r</p>", "resignation_date": "2027-03-01"},
    INMATE: {"report_date": "2026-10-20", "report_time": "09:15", "inmates": []},
}


@pytest.fixture()
def env(office) -> SimpleNamespace:
    author = make_user(office, role="admin", email="op@x.ae")
    office.get_one(Employee, "G1001").duty_unit = "A"  # So that a move needs a letter.
    office.add(BookCategory(id="INV", prefix="INV"))
    office.add(Leave(
        employee_id="G1001", leave_type="Annual Leave", start_date=date(2026, 12, 1),
        end_date=date(2026, 12, 5), days=5, status="Approved",
    ))  # fmt: skip
    office.commit()
    return SimpleNamespace(db=office, author=author)


def _generate(env, manager_id, template="General Book", *, revise=None) -> Book:
    personnel = template in ("Warning Form", "Resignation Letter")
    result = document_service.generate_document(
        env.db,
        employee_id="G1001" if personnel else None,
        template_id=template,
        classification_code="5/1" if template == "General Book" else None,
        fields=dict(FIELDS[template]),
        manager_id=manager_id,
        current_user=env.author,
        revise_of_book_id=revise,
    )
    return env.db.get_one(Book, result.book_id)


def _route(env, template="General Book", revise=None, **manager) -> None:
    """The interactive route, refused before its background job is queued."""
    documents.generate_document(
        documents.DocumentGenerateRequest(
            template_id=template,
            fields=FIELDS[template],
            classification_code="5/1" if template == "General Book" else None,
            commit=True,
            revise_of_book_id=revise,
            **manager,
        ),
        BackgroundTasks(),
        env.author,
        env.db,
    )


def _word(env, manager_id):
    return word_book_service.create_word_book(
        env.db,
        user=env.author,
        classification_code="5/1",
        recipient_id=None,
        subject="s",
        cc=[],
        manager_id=manager_id,
    )


def _derive(env, manager_id):
    original = env.db.scalars(select(Book).order_by(Book.id)).first()
    return book_link_service.derive(
        env.db,
        env.author,
        original,
        BookDeriveRequest(kind="reply", manager_id=manager_id, classification_code="5/1"),
    )


def _submit(env, book_id, approver_id=None):
    return book_service.submit_for_approval(
        env.db,
        book_id,
        priority="Normal",
        approver_user_id=approver_id,
        reviewer_user_ids=[],
        submitted_by_user_id=env.author.id,
    )


def _renew(env, permit, manager_id=None):
    return permit_service.renew_permit(
        env.db,
        permit.id,
        validity=PermitValidityPeriod(value=1, unit="month"),
        manager_id=manager_id,
        actor=env.author.email,
    )


def _snapshot(env) -> tuple[object, ...]:
    env.db.rollback()
    env.db.expire_all()
    return (
        [
            env.db.scalar(select(func.count()).select_from(model))
            for model in (Book, BookVersion, Document, Permit, ItemPermit)
        ],
        env.db.execute(
            select(Book.id, Book.approval_state, Book.doc_manager_id, Book.doc_path)
        ).all(),
        env.db.execute(select(Permit.id, Permit.manager_id, Permit.updated_at)).all(),
        env.db.execute(select(ItemPermit.id, ItemPermit.manager_id, ItemPermit.site)).all(),
        env.db.execute(select(Leave.status, Leave.return_date)).all(),
    )


type Path_ = Callable[[SimpleNamespace, Manager, SimpleNamespace], object]

# ``old`` holds one paper of each kind, all made for the stored manager.
CHOSEN: dict[str, Path_] = {
    "generate": lambda env, m, old: _generate(env, m.id),
    "revise": lambda env, m, old: _generate(env, m.id, revise=old.book.id),
    "generate route": lambda env, m, old: _route(env, manager_id=m.id),
    "word book": lambda env, m, old: _word(env, m.id),
    "reply": lambda env, m, old: _derive(env, m.id),
    "duty transfer": lambda env, m, old: duty_service.transfer(
        env.db,
        moves=[DutyTransferMove(employee_id="G1001", to_unit="B")],
        manager_id=m.id,
        current_user=env.author,
    ),
    "duty cover letter": lambda env, m, old: duty_cover_service._generate_letter(
        env.db, [], DutyCoverLetterRequest(manager_id=m.id), env.author
    ),
    "leave return": lambda env, m, old: leave_service.file_return(
        env.db, old.leave.id, resumption_date=date(2026, 12, 6), manager_id=m.id
    ),
    "submit to the account": lambda env, m, old: _submit(env, old.book.id, m.user_id),
    "new permit": lambda env, m, old: _issue(env.db, "security", env.author, m),
    "new item permit": lambda env, m, old: _issue(env.db, "item", env.author, m),
    "edit permit": lambda env, m, old: _edit(env.db, old.permit, env.author, manager_id=m.id),
    "edit item permit": lambda env, m, old: _edit(env.db, old.item, env.author, manager_id=m.id),
    "renew permit": lambda env, m, old: _renew(env, old.permit, m.id),
    "send permit": lambda env, m, old: _send(env.db, old.permit, env.author, m),
    "send item permit": lambda env, m, old: _send(env.db, old.item, env.author, m),
}
PERSON = PermitPersonCreate(name="B", uae_id="784-2", nationality="مصر", role="Fitter")
STORED: dict[str, Path_] = {
    "revise route": lambda env, m, old: _route(env, revise=old.book.id),
    "submit": lambda env, m, old: _submit(env, old.book.id),
    "submit to its account": lambda env, m, old: _submit(env, old.book.id, m.user_id),
    "send permit": lambda env, m, old: permit_service.submit_permit_book(
        env.db, old.permit.id, actor=env.author.email
    ),
    "send item permit": lambda env, m, old: item_permit_service.submit_item_permit_book(
        env.db, old.item.id, user=env.author
    ),
    "edit permit": lambda env, m, old: _edit(env.db, old.permit, env.author, company="New"),
    "edit item permit": lambda env, m, old: _edit(env.db, old.item, env.author, site="New"),
    "renew permit": lambda env, m, old: _renew(env, old.permit),
    "add a person": lambda env, m, old: permit_service.add_person(env.db, old.permit.id, PERSON),
    "remove a person": lambda env, m, old: permit_service.remove_person(
        env.db, old.permit.id, old.permit.people[0].id
    ),
    "remove a vehicle": lambda env, m, old: permit_service.remove_vehicle(
        env.db, old.permit.id, old.permit.vehicles[0].id
    ),
    "scan that fills a vehicle": lambda env, m, old: permit_service._save_vehicle_document(
        env.db,
        old.permit.id,
        old.permit.vehicles[0].id,
        "l.pdf",
        b"%PDF",
        filled=VehicleLicenceScan(colour="White"),
        actor=None,
    ),
}


def _papers(env, stored: Manager) -> SimpleNamespace:
    permit = permit_service.create_permit(
        env.db,
        _permit(manager_id=stored.id, send_for_approval=False, vehicles=[{"plate_no": "A 1"}]),
        actor=env.author.email,
    )
    return SimpleNamespace(
        book=_generate(env, stored.id),
        permit=permit,
        item=_issue(env.db, "item", env.author, stored),
        leave=env.db.scalars(select(Leave)).one(),
    )


@pytest.mark.parametrize("path", CHOSEN)
def test_a_deactivated_manager_is_refused_when_chosen(env, path):
    active, _ = _signer(env.db, "active")
    gone, _ = _signer(env.db, "gone")
    old = _papers(env, active)
    gone.active = False
    env.db.commit()
    before = _snapshot(env)
    with pytest.raises(AppError) as refused:
        CHOSEN[path](env, gone, old)
    assert refused.value.code == "MANAGER_INACTIVE"
    assert _snapshot(env) == before


@pytest.mark.parametrize("path", STORED)
def test_a_deactivated_manager_is_refused_when_kept(env, path):
    gone, _ = _signer(env.db, "gone")
    old = _papers(env, gone)
    gone.active = False
    env.db.commit()
    before = _snapshot(env)
    with pytest.raises(AppError) as refused:
        STORED[path](env, gone, old)
    assert refused.value.code == "MANAGER_INACTIVE"
    assert _snapshot(env) == before


BRANCH: dict[str, Path_] = {
    "generate": lambda env, m, old: _generate(env, m.id, INMATE),
    "generate route": lambda env, m, old: _route(env, INMATE, manager_id=m.id),
    "revise route": lambda env, m, old: _route(env, INMATE, revise=old.book.id),
    "submit": lambda env, m, old: _submit(env, old.book.id),
    "submit to the account": lambda env, m, old: _submit(env, old.book.id, m.user_id),
}


@pytest.mark.parametrize("path", BRANCH)
def test_a_branch_signed_form_takes_a_branch_manager_only(env, path):
    manager, _ = _signer(env.db, "once", title="مدير فرع شؤون النزلاء")
    old = SimpleNamespace(book=_generate(env, manager.id, INMATE))
    manager.title = "مدير المركز"
    env.db.commit()
    before = _snapshot(env)
    with pytest.raises(AppError) as refused:
        BRANCH[path](env, manager, old)
    assert refused.value.code == "BRANCH_APPROVER_NOT_ELIGIBLE"
    assert _snapshot(env) == before


def _paper_of(env, result: object) -> str:
    if isinstance(result, word_book_service.WordSessionInfo):
        [path] = (get_settings().data_dir / "editing" / f"book-{result.book_id}").glob("*.docx")
        return _text(path)
    book_id = result.id if isinstance(result, Book) else result.book_id  # type: ignore[attr-defined]
    path = _letter_path(env.db, _current(env.db, book_id)[1])
    cells = [
        p.text
        for table in docx.Document(str(path)).tables
        for row in table.rows
        for cell in row.cells
        for p in cell.paragraphs
    ]
    return "\n".join([_text(path), *cells]).replace("ـ", "")


UNTITLED: dict[str, Path_] = {
    **{
        name: (lambda env, m, old, form=name: _generate(env, m.id, form))
        for name in ("General Book", "Warning Form", "Resignation Letter", INMATE)
    },
    **{
        name: CHOSEN[name]
        for name in (
            "word book",
            "reply",
            "new permit",
            "new item permit",
            "edit permit",
            "edit item permit",
            "renew permit",
            "send permit",
            "send item permit",
        )
    },
}


@pytest.mark.parametrize("path", UNTITLED)
def test_a_manager_without_a_title_prints_none(env, path):
    active, _ = _signer(env.db, "active", title="مسمى الأول")
    untitled, account = _signer(env.db, "untitled")
    make_branch_manager(env.db, account)
    old = _papers(env, active)
    text = _paper_of(env, UNTITLED[path](env, untitled, old))
    assert "المدير untitled" in text
    # The resignation letter is addressed to the project manager whoever signs it.
    fixed = 5 if path == "Resignation Letter" else 0
    assert text.count(DEFAULT_MANAGER_TITLE) == fixed
    assert INMATE_AFFAIRS_MANAGER_TITLE not in text and "مسمى الأول" not in text


@pytest.mark.parametrize("kind", ["security", "item"])
def test_a_word_letter_closes_with_a_name_alone_for_a_manager_without_a_title(env, kind):
    first, _ = _signer(env.db, "first", title="مسمى الأول")
    untitled, _ = _signer(env.db, "untitled")
    row = _issue(env.db, kind, env.author, first)
    path = _saved_in_word(env.db, row)

    def retype(old: str, new: str) -> None:
        paper = docx.Document(str(path))
        for paragraph in paper.paragraphs:
            if paragraph.text.strip().replace("ـ", "") == old:
                paragraph.text = new
        paper.save(str(path))

    retype("المدير first", "المدير untitled")
    with pytest.raises(AppError) as refused:  # Still over the first manager's title.
        _send(env.db, row, env.author, untitled)
    assert refused.value.code == "PERMIT_LETTER_EDITED_IN_WORD"
    retype("مسمى الأول", "")
    row = _send(env.db, row, env.author, untitled)
    assert _current(env.db, row.book_id)[0].doc_manager_id == untitled.id


def test_a_revision_told_to_name_nobody_does_not_keep_the_old_manager(env, monkeypatch):
    gone, _ = _signer(env.db, "gone")
    book = _generate(env, gone.id)
    gone.active = False
    env.db.commit()
    queued = []
    monkeypatch.setattr(BackgroundTasks, "add_task", lambda _self, *args: queued.append(args))
    _route(env, revise=book.id, manager_id=None)
    [(_run, _job, payload, _user)] = queued
    assert payload.manager_id is None


def test_an_account_whose_managers_were_deactivated_is_not_offered(env):
    gone, account = _signer(env.db, "gone")
    acting, kept = _signer(env.db, "acting")
    env.db.add(Manager(name_en="acting", user_id=kept.id, active=False))
    assert acting.active
    gone.active = False
    env.db.commit()
    offered = {option.id for option in book_service.list_approver_candidates(env.db)}
    assert kept.id in offered and account.id not in offered


def test_a_branch_designation_starts_at_midnight_in_the_uae(env, monkeypatch):
    holder = make_user(env.db, role="manager", email="holder@x.ae")
    make_branch_manager(env.db, holder)
    assignment = env.db.scalars(
        select(manager_service.org_tree_service.TimesheetRosterAssignment)
    ).one()
    assignment.effective_from = date(2027, 1, 1)
    env.db.commit()

    class Host(datetime):
        @classmethod
        def now(cls, tz=None):  # 2027-01-01 02:00 in the UAE.
            return datetime(2026, 12, 31, 22, tzinfo=UTC).astimezone(tz)

    monkeypatch.setattr(clock, "datetime", Host)
    assert manager_service.branch_manager_user_ids(env.db) == {holder.id}
