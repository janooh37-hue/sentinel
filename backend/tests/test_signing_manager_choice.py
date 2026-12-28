"""The operator chooses who signs: no service picks a manager, prints a fixed name or
drops the choice, and a branch-manager slot takes branch managers only."""

from datetime import date
from pathlib import Path

import docx
import pytest
from docx.oxml.ns import qn
from sqlalchemy.orm import Session

from app.api.errors import ValidationFailedError
from app.config import Settings
from app.core.docx_engine import DocxEngine
from app.db.models import (
    Book,
    BookCategory,
    BookVersion,
    Employee,
    Manager,
    TimesheetRosterAssignment,
    User,
)
from app.schemas.duty import DutyTransferMove
from app.schemas.item_permit import ItemPermitCreate
from app.schemas.permit import PermitCreate, PermitValidityPeriod
from app.services import (
    book_service,
    document_service,
    duty_service,
    item_permit_service,
    manager_service,
    permit_service,
)
from tests.conftest import make_branch_manager, make_user

_TEMPLATES = Path(__file__).resolve().parents[1] / "templates"


def _signer(db: Session, name: str, *, title: str | None = None, **user) -> tuple[Manager, User]:
    account = make_user(db, role="manager", email=f"{name}@signer.test", **user)
    manager = Manager(name_en=name, name_ar=f"المدير {name}", title=title, user_id=account.id)
    db.add(manager)
    db.commit()
    return manager, account


@pytest.fixture()
def docs(db_session: Session, tmp_path, monkeypatch) -> Session:
    settings = Settings(data_dir=tmp_path / "data")
    monkeypatch.setattr(document_service, "get_settings", lambda: settings)
    monkeypatch.setattr(document_service, "convert_docx_to_pdf", lambda _: None)
    db_session.add_all([BookCategory(id=key, prefix=key) for key in ("GS", "HR", "SC", "NAT")])
    db_session.commit()
    return db_session


def _current(db: Session, book_id: int | None) -> tuple[Book, BookVersion]:
    book = db.get_one(Book, book_id)
    return book, max(book.versions, key=lambda version: version.version_no)


# ── Who counts as a branch manager ───────────────────────────────────────────


@pytest.mark.parametrize(
    ("title", "expected"),
    [
        ("مدير فرع الخدمات العامة", True),
        ("مـديــــر فـــرع شؤون النزلاء - الوثبة 2", True),
        ("ع\\ مدير فرع الأمن والحراسة", True),
        ("مديرة الفرع", True),
        ("Branch Manager - Inmate Affairs", True),
        ("نائب مدير فرع الخدمات العامة", False),
        ("مساعد مشرف", False),
        ("مدير مركز الإصلاح والتأهيل", False),
        (None, False),
    ],
)
def test_a_signing_title_marks_a_branch_manager(db_session, title, expected):
    _, account = _signer(db_session, "titled", title=title)
    assert (account.id in manager_service.branch_manager_user_ids(db_session)) is expected


def test_the_designation_held_now_marks_a_branch_manager(db_session):
    holder = make_user(db_session, role="manager", email="holder@x.ae")
    former = make_user(db_session, role="manager", email="former@x.ae")
    locked = make_user(db_session, role="manager", email="locked@x.ae")
    for user in (holder, former, locked):
        make_branch_manager(db_session, user)
    db_session.add(
        TimesheetRosterAssignment(
            employee_id=former.employee_id, designation_id=None, effective_from=date(2021, 1, 1)
        )
    )
    locked.status = "locked"
    db_session.commit()
    assert manager_service.branch_manager_user_ids(db_session) == {holder.id}
    flags = {o.id: o.is_branch_manager for o in book_service.list_approver_candidates(db_session)}
    assert flags[holder.id] is True and flags[former.id] is False


def test_an_inmate_violation_report_is_sent_to_a_branch_manager_only(docs):
    author = make_user(docs, role="admin", email="author@x.ae")
    _, branch = _signer(docs, "branch", title="مدير فرع شؤون النزلاء")
    _, other = _signer(docs, "project", title="مدير المركز")
    book = Book(category_id="NAT", ref_number="NAT-1", created_by_user_id=author.id)
    book.versions.append(
        BookVersion(version_no=1, template_id="Inmate Conduct Violations", fields={"a": 1})
    )
    docs.add(book)
    docs.commit()

    def send(approver: User) -> Book:
        return book_service.submit_for_approval(
            docs,
            book.id,
            priority="Normal",
            approver_user_id=approver.id,
            reviewer_user_ids=[],
            submitted_by_user_id=author.id,
        )

    with pytest.raises(ValidationFailedError) as refused:
        send(other)
    assert refused.value.code == "BRANCH_APPROVER_NOT_ELIGIBLE"
    assert send(branch).versions[0].approval_steps[0].assignee_user_id == branch.id


# ── Services that picked the manager themselves, or lost the choice ──────────


def test_a_material_request_goes_only_to_the_manager_picked_on_the_form(docs):
    author = make_user(docs, role="admin", email="author@x.ae")
    _, default = _signer(docs, "default")
    default.is_default_manager = True
    chosen, chosen_account = _signer(docs, "chosen")
    paper_only = Manager(name_en="No account")
    docs.add(paper_only)
    docs.commit()

    def request(manager_id: int | None) -> Book:
        result = document_service.generate_document(
            docs,
            employee_id=None,
            template_id="Material Request Form",
            fields={"items": [{"description": "Cable", "qty": "1"}]},
            manager_id=manager_id,
            current_user=author,
            commit=True,
        )
        return docs.get_one(Book, result.book_id)

    for without_signer in (None, paper_only.id):
        waiting = request(without_signer)
        assert waiting.approval_state == "none"
        assert waiting.versions[-1].approval_steps == []

    sent = request(chosen.id)
    assert sent.approval_state == "pending"
    assert [s.assignee_user_id for s in sent.versions[-1].approval_steps] == [chosen_account.id]


def test_a_transfer_letter_names_the_chosen_manager(docs):
    author = make_user(docs, role="admin", email="author@x.ae")
    chosen, _ = _signer(docs, "chosen", title="مسمى المختار")
    docs.add(Employee(id="G1001", name_en="Moved", status="Active", duty_unit="A"))
    docs.commit()
    result = duty_service.transfer(
        docs,
        moves=[DutyTransferMove(employee_id="G1001", to_unit="B")],
        manager_id=chosen.id,
        current_user=author,
    )
    assert docs.get_one(Book, result.book_id).doc_manager_id == chosen.id


def _permit(**extra) -> PermitCreate:
    return PermitCreate(
        company="ACME",
        access_areas={"al_wathba_1": ["green"], "al_wathba_2": [], "work_residence": False},
        start_date=date(2026, 7, 1),
        validity={"value": 1, "unit": "month"},
        people=[{"name": "Ali", "uae_id": "784-1", "nationality": "مصر", "role": "Electrician"}],
        **extra,
    )


def test_a_permit_letter_is_sent_and_renewed_with_the_chosen_manager(docs):
    author = make_user(docs, role="admin", email="op@x.ae")
    first, _ = _signer(docs, "first")
    second, second_account = _signer(docs, "second")
    third, third_account = _signer(docs, "third")
    no_account = Manager(name_en="No account")
    docs.add(no_account)
    docs.commit()
    permit = permit_service.create_permit(
        docs, _permit(manager_id=first.id, send_for_approval=False), actor=author.email
    )

    with pytest.raises(ValidationFailedError) as refused:
        permit_service.submit_permit_book(
            docs, permit.id, manager_id=no_account.id, actor=author.email
        )
    assert refused.value.code == "APPROVER_REQUIRED"
    docs.refresh(permit)
    assert permit.manager_id == first.id

    permit = permit_service.submit_permit_book(
        docs, permit.id, manager_id=second.id, actor=author.email
    )
    _, version = _current(docs, permit.book_id)
    assert permit.manager_id == second.id
    assert [s.assignee_user_id for s in version.approval_steps] == [second_account.id]

    renewal = permit_service.renew_permit(
        docs,
        permit.id,
        validity=PermitValidityPeriod(value=1, unit="month"),
        manager_id=third.id,
        actor=author.email,
    )
    book, version = _current(docs, renewal.book_id)
    assert renewal.manager_id == book.doc_manager_id == third.id
    assert [s.assignee_user_id for s in version.approval_steps] == [third_account.id]


def test_an_item_permit_letter_is_sent_to_the_chosen_manager(docs):
    author = make_user(docs, role="admin", email="op@x.ae")
    first, _ = _signer(docs, "first")
    second, second_account = _signer(docs, "second")
    docs.add(Employee(id="G1001", name_en="Carrier", status="Active"))
    docs.commit()
    row = item_permit_service.create_item_permit(
        docs,
        ItemPermitCreate(
            employee_id="G1001",
            items=[{"name": "Cable", "quantity": 1}],
            manager_id=first.id,
            send_for_approval=False,
        ),
        user=author,
    )
    row = item_permit_service.submit_item_permit_book(
        docs, row.id, manager_id=second.id, user=author
    )
    _, version = _current(docs, row.book_id)
    assert row.manager_id == second.id
    assert [s.assignee_user_id for s in version.approval_steps] == [second_account.id]


# ── Papers that had one manager typed into them ──────────────────────────────


def _printed(form: str, paper: str, tmp_path: Path, **data: str) -> str:
    out = tmp_path / "paper.docx"
    DocxEngine(_TEMPLATES / paper).fill(form, {"today": "28/12/2026", **data}, out)
    body = docx.Document(str(out)).element.body
    return "".join(node.text or "" for node in body.iter(qn("w:t"))).replace("ـ", "")


@pytest.mark.parametrize("paper", [".", "gssg"])
@pytest.mark.parametrize(
    "form", ["Warning Form", "Resignation Letter", "Resignation Declaration", "General Book"]
)
def test_the_paper_prints_the_chosen_manager_and_no_one_when_none_is(form, paper, tmp_path):
    chosen = _printed(
        form, paper, tmp_path, manager_name="اسم المختار", manager_title="مسمى المختار"
    )
    assert "اسم المختار" in chosen and "مسمى المختار" in chosen
    assert "اليحيائي" not in chosen
    blank = _printed(form, paper, tmp_path)
    assert "اليحيائي" not in blank and "{{" not in blank


@pytest.mark.parametrize("paper", [".", "gssg"])
def test_the_inmate_report_prints_the_title_of_the_branch_manager_who_signs(paper, tmp_path):
    form = "Inmate Conduct Violations"
    signed = _printed(form, paper, tmp_path, manager_name="اسم", manager_title="مدير فرع آخر")
    assert "مدير فرع آخر" in signed and "مدير فرع شؤون النزلاء" not in signed
    assert "مدير فرع شؤون النزلاء" in _printed(form, paper, tmp_path)
