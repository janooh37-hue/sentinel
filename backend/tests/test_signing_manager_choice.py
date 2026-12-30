"""The operator chooses who signs: no service picks a manager, prints a fixed name or
drops the choice, and a branch-manager slot takes branch managers only."""

from collections.abc import Callable, Iterator
from datetime import date
from pathlib import Path

import docx
import pymupdf
import pytest
from docx.oxml.ns import qn
from PIL import Image
from sqlalchemy.orm import Session

from app.api.errors import AppError, ConflictError, ValidationFailedError
from app.config import Settings, get_settings
from app.core import form_policy
from app.core.docx_engine import DocxEngine
from app.db.models import (
    Book,
    BookCategory,
    BookEditSession,
    BookVersion,
    Employee,
    ItemPermit,
    Manager,
    Permit,
    TimesheetRosterAssignment,
    User,
)
from app.schemas.duty import DutyTransferMove
from app.schemas.item_permit import ItemPermitCreate, ItemPermitUpdate
from app.schemas.permit import (
    PermitCreate,
    PermitPersonCreate,
    PermitUpdate,
    PermitValidityPeriod,
)
from app.schemas.settings import AppSettingsUpdate
from app.services import (
    book_service,
    document_service,
    duty_service,
    item_permit_service,
    manager_service,
    notify_dispatch,
    permit_service,
    settings_service,
    user_signature_service,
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


# ── Permit letters sent, edited or renewed with another manager ──────────────


@pytest.fixture()
def office(db_session: Session, tmp_path, monkeypatch) -> Iterator[Session]:
    """Every service on one scratch data folder, and a saved signature for every account."""
    monkeypatch.setenv("GSSG_DATA_DIR", str(tmp_path / "data"))
    get_settings.cache_clear()
    monkeypatch.setattr(document_service, "convert_docx_to_pdf", lambda _: None)
    signature = tmp_path / "signature.png"
    Image.new("RGBA", (100, 40), (0, 0, 0, 255)).save(signature)
    monkeypatch.setattr(user_signature_service, "resolve_signature", lambda _: signature)
    db_session.add_all([BookCategory(id=key, prefix=key) for key in ("GS", "HR", "SC", "NAT")])
    db_session.add(Employee(id="G1001", name_en="Carrier", name_ar="الحامل", status="Active"))
    db_session.commit()
    yield db_session
    get_settings.cache_clear()


def _letter_path(db: Session, version: BookVersion) -> Path:
    path = document_service._authored_docx_of(db, version)
    assert path is not None
    return path


def _text(path: Path) -> str:
    return "\n".join(p.text for p in docx.Document(str(path)).paragraphs).replace("ـ", "")


type AnyPermit = Permit | ItemPermit
KINDS = pytest.mark.parametrize("kind", ["security", "item"])


def _issue(db: Session, kind: str, author: User, manager: Manager | None) -> AnyPermit:
    manager_id = manager.id if manager is not None else None
    if kind == "security":
        payload = _permit(manager_id=manager_id, send_for_approval=False)
        return permit_service.create_permit(db, payload, actor=author.email)
    item = ItemPermitCreate(
        employee_id="G1001",
        items=[{"name": "Cable", "quantity": 1}],
        manager_id=manager_id,
        send_for_approval=False,
    )
    return item_permit_service.create_item_permit(db, item, user=author)


def _send(db: Session, row: AnyPermit, author: User, manager: Manager) -> AnyPermit:
    if isinstance(row, Permit):
        return permit_service.submit_permit_book(
            db, row.id, manager_id=manager.id, actor=author.email
        )
    return item_permit_service.submit_item_permit_book(
        db, row.id, manager_id=manager.id, user=author
    )


def _edit(db: Session, row: AnyPermit, author: User, **changes) -> AnyPermit:
    if isinstance(row, Permit):
        return permit_service.update_permit(db, row.id, PermitUpdate(**changes), actor=author.email)
    return item_permit_service.update_item_permit(
        db, row.id, ItemPermitUpdate(**changes), user=author
    )


def _state(db: Session, row: AnyPermit) -> tuple[object, ...]:
    """What a refused change must leave alone."""
    db.expire_all()
    book, version = _current(db, row.book_id)
    path = _letter_path(db, version)
    return (
        row.manager_id,
        book.doc_manager_id,
        book.approval_state,
        version.id,
        version.document_id,
        path.read_bytes(),
        [step.assignee_user_id for step in version.approval_steps],
    )


@KINDS
@pytest.mark.parametrize("state", ["none", "pending", "returned"])
def test_a_permit_sent_to_another_manager_names_them(office, kind, state):
    author = make_user(office, role="admin", email="op@x.ae")
    first, first_account = _signer(office, "first", title="مسمى الأول")
    second, second_account = _signer(office, "second", title="مسمى الثاني")
    row = _issue(office, kind, author, first)
    if state != "none":
        row = _send(office, row, author, first)
    book, version = _current(office, row.book_id)
    if state == "returned":
        book_service.decide_step(
            office,
            book.id,
            user_id=first_account.id,
            version_id=version.id,
            decision="returned",
            note="fix",
        )

    row = _send(office, row, author, second)

    book, version = _current(office, row.book_id)
    assert row.manager_id == book.doc_manager_id == second.id
    assert book.approval_state == "pending"
    assert [s.assignee_user_id for s in version.approval_steps] == [second_account.id]
    text = _text(_letter_path(office, version))
    assert "المدير second" in text and "مسمى الثاني" in text
    assert "المدير first" not in text and "مسمى الأول" not in text


@KINDS
def test_the_title_of_the_chosen_signer_row_is_printed(office, kind):
    author = make_user(office, role="admin", email="op@x.ae")
    usual, account = _signer(office, "usual", title="المسمى المعتاد")
    acting = Manager(name_en="usual", name_ar="المدير usual", title="ACTING", user_id=account.id)
    account.role = "admin"
    office.add(acting)
    office.commit()
    row = _send(office, _issue(office, kind, author, usual), author, acting)
    book, version = _current(office, row.book_id)

    book_service.sign_book(office, book.id, user_id=account.id, version_id=version.id)

    signed = _text(get_settings().data_dir / version.signed_pdf_path)
    assert "ACTING" in signed and "المسمى المعتاد" not in signed


@KINDS
def test_a_failed_send_keeps_the_old_letter_and_manager(office, kind):
    author = make_user(office, role="admin", email="op@x.ae")
    first, _ = _signer(office, "first")
    locked, _ = _signer(office, "locked", status="locked")
    row = _issue(office, kind, author, first)
    before = _state(office, row)

    with pytest.raises(ValidationFailedError) as refused:
        _send(office, row, author, locked)

    assert refused.value.code == "APPROVER_NOT_ELIGIBLE"
    assert _state(office, row) == before


@KINDS
def test_an_edit_whose_letter_fails_keeps_the_old_manager(office, monkeypatch, kind):
    author = make_user(office, role="admin", email="op@x.ae")
    first, _ = _signer(office, "first")
    second, _ = _signer(office, "second")
    row = _issue(office, kind, author, first)
    before = _state(office, row)
    produce = document_service.artifact_service.produce_from_template

    def fail(**_):
        raise RuntimeError("disk full")

    monkeypatch.setattr(document_service.artifact_service, "produce_from_template", fail)
    with pytest.raises((AppError, RuntimeError)):
        _edit(office, row, author, manager_id=second.id)
    assert _state(office, row) == before

    monkeypatch.setattr(document_service.artifact_service, "produce_from_template", produce)
    row = _edit(office, row, author, manager_id=second.id)
    book, version = _current(office, row.book_id)
    assert row.manager_id == book.doc_manager_id == second.id
    assert "المدير second" in _text(_letter_path(office, version))


def _saved_in_word(db: Session, row: AnyPermit) -> Path:
    _, version = _current(db, row.book_id)
    version.fields = {}
    db.commit()
    return _letter_path(db, version)


def _retype(path: Path, changes: dict[str, str]) -> None:
    paper = docx.Document(str(path))
    for paragraph in paper.paragraphs:
        for old, new in changes.items():
            if paragraph.text.strip().replace("ـ", "") == old:
                paragraph.text = new
    paper.save(str(path))


@KINDS
@pytest.mark.parametrize("change", [_send, "edit"])
def test_a_word_letter_is_not_replaced_or_sent_over_another_name(office, kind, change):
    author = make_user(office, role="admin", email="op@x.ae")
    first, _ = _signer(office, "first", title="مسمى الأول")
    second, _ = _signer(office, "second", title="مسمى الثاني")
    row = _issue(office, kind, author, first)
    _saved_in_word(office, row)
    before = _state(office, row)

    with pytest.raises(ConflictError) as refused:
        if change == "edit":
            _edit(office, row, author, manager_id=second.id)
        else:
            _send(office, row, author, second)

    assert refused.value.code == "PERMIT_LETTER_EDITED_IN_WORD"
    assert _state(office, row) == before


@KINDS
def test_a_word_letter_retyped_for_the_new_manager_is_sent_as_it_is(office, kind):
    author = make_user(office, role="admin", email="op@x.ae")
    first, _ = _signer(office, "first", title="مسمى الأول")
    second, second_account = _signer(office, "second", title="مسمى الثاني")
    row = _issue(office, kind, author, first)
    path = _saved_in_word(office, row)

    # The name alone would still be signed over the first manager's title.
    _retype(path, {"المدير first": "المدير second"})
    with pytest.raises(ConflictError):
        _send(office, row, author, second)
    _retype(path, {"مسمى الأول": "مسمى الثاني"})
    words = path.read_bytes()

    row = _send(office, row, author, second)

    book, version = _current(office, row.book_id)
    assert row.manager_id == book.doc_manager_id == second.id
    assert [s.assignee_user_id for s in version.approval_steps] == [second_account.id]
    assert version.fields == {} and _letter_path(office, version).read_bytes() == words


@KINDS
def test_a_letter_open_in_word_is_not_replaced(office, tmp_path, kind):
    author = make_user(office, role="admin", email="op@x.ae")
    first, _ = _signer(office, "first")
    second, _ = _signer(office, "second")
    row = _issue(office, kind, author, first)
    office.add(
        BookEditSession(
            book_id=row.book_id,
            user_id=author.id,
            token="open",
            working_path=str(tmp_path / "open.docx"),
            state="active",
        )
    )
    office.commit()
    before = _state(office, row)

    with pytest.raises(ConflictError):
        _send(office, row, author, second)

    assert _state(office, row) == before


# ── A manager who was deactivated ────────────────────────────────────────────


def test_a_new_paper_refuses_a_deactivated_manager(docs):
    author = make_user(docs, role="admin", email="op@x.ae")
    gone, _ = _signer(docs, "gone")
    gone.active = False
    docs.commit()
    with pytest.raises(ValidationFailedError) as refused:
        document_service.generate_document(
            docs,
            employee_id=None,
            template_id="Material Request Form",
            fields={"items": [{"description": "Cable", "qty": "1"}]},
            manager_id=gone.id,
            current_user=author,
        )
    assert refused.value.code == "MANAGER_INACTIVE"
    assert docs.query(Book).count() == 0


@pytest.mark.parametrize("chosen", [True, False], ids=["chosen", "from the old permit"])
def test_a_renewal_refuses_a_deactivated_manager(docs, chosen):
    author = make_user(docs, role="admin", email="op@x.ae")
    gone, _ = _signer(docs, "gone")
    permit = _issue(docs, "security", author, gone)
    gone.active = False
    docs.commit()

    with pytest.raises(ValidationFailedError) as refused:
        permit_service.renew_permit(
            docs,
            permit.id,
            validity=PermitValidityPeriod(value=1, unit="month"),
            manager_id=gone.id if chosen else None,
            actor=author.email,
        )

    docs.rollback()
    assert refused.value.code == "MANAGER_INACTIVE"
    assert docs.query(Permit).count() == 1


@KINDS
def test_a_permit_change_refuses_a_deactivated_manager_before_saving(office, kind):
    author = make_user(office, role="admin", email="op@x.ae")
    gone, _ = _signer(office, "gone")
    other, _ = _signer(office, "other")
    row = _issue(office, kind, author, gone)
    gone.active = False
    office.commit()
    before = _state(office, row)
    changes: list[Callable[[], object]] = [
        lambda: _issue(office, kind, author, gone),
        lambda: _edit(office, row, author, **renamed),
    ]
    renamed = {"company": "Renamed"} if kind == "security" else {"site": "Renamed"}
    if kind == "security":
        person = PermitPersonCreate(name="B", uae_id="784-2", nationality="مصر", role="Fitter")
        changes.append(lambda: permit_service.add_person(office, row.id, person))
    for change in changes:
        with pytest.raises(ValidationFailedError) as refused:
            change()
        office.rollback()
        assert refused.value.code == "MANAGER_INACTIVE"
    assert _state(office, row) == before
    assert office.query(type(row)).count() == 1

    row = _edit(office, row, author, manager_id=other.id, **renamed)
    assert row.manager_id == other.id


# ── Nobody chosen ────────────────────────────────────────────────────────────


def test_the_hidden_default_manager_is_never_used(docs):
    author = make_user(docs, role="admin", email="op@x.ae")
    hidden, _ = _signer(docs, "hidden")
    settings_service.update_settings(docs, AppSettingsUpdate(default_manager_id=hidden.id))
    permit = permit_service.create_permit(docs, _permit(), actor=author.email)
    renewal = permit_service.renew_permit(
        docs,
        permit.id,
        validity=PermitValidityPeriod(value=1, unit="month"),
        actor=author.email,
    )
    for row in (permit, renewal):
        book, version = _current(docs, row.book_id)
        assert (book.approval_state, book.doc_manager_id) == ("none", None)
        assert version.approval_steps == []
        assert "hidden" not in str(version.fields)


@pytest.mark.parametrize("title", ["ضابط مناوب", None])
def test_a_signer_without_a_manager_row_prints_their_own_name(office, title):
    author = make_user(office, role="admin", email="op@x.ae")
    signer = make_user(office, role="admin", email="signer@x.ae")
    office.add(Employee(id="G2002", name_en="Signer", name_ar="اسم الموقع", position_ar=title))
    office.flush()
    signer.employee_id = "G2002"
    office.commit()
    result = document_service.generate_document(
        office,
        employee_id=None,
        template_id="General Book",
        classification_code="5/1",
        fields={"subject": "s", "body": "<p>b</p>"},
        current_user=author,
    )
    book, version = _current(office, result.book_id)
    book_service.submit_for_approval(
        office,
        book.id,
        priority="Normal",
        approver_user_id=signer.id,
        reviewer_user_ids=[],
        submitted_by_user_id=author.id,
    )
    book_service.sign_book(office, book.id, user_id=signer.id, version_id=version.id)
    lines = _text(get_settings().data_dir / version.signed_pdf_path).split("\n")
    name = lines.index("اسم الموقع")
    assert lines[name + 1].strip() == (title or "")


# ── Resignation letters ──────────────────────────────────────────────────────


def _resign(
    db: Session, author: User, manager: Manager | None = None, *, revise: Book | None = None
) -> Book:
    result = document_service.generate_document(
        db,
        employee_id="G1001",
        template_id="Resignation Letter",
        fields={"reason": "<p>Family</p>", "resignation_date": "2027-03-01"},
        manager_id=manager.id if manager is not None else None,
        current_user=author,
        revise_of_book_id=revise.id if revise is not None else None,
    )
    return db.get_one(Book, result.book_id)


def _file_scan(db: Session, book: Book, author: User) -> None:
    with pymupdf.open() as scan:
        scan.new_page()
        data = scan.tobytes()
    book_service.add_attachment(db, book.id, "signed.pdf", data, user=author, as_signed=True)
    _, version = _current(db, book.id)
    assert book.approval_state == version.status == "approved"
    assert version.signed_pdf_path is not None


def _earlier_letter(db: Session, monkeypatch, author: User) -> Book:
    """A letter saved before the form awaited a signed scan: an unsigned draft."""
    with monkeypatch.context() as before:
        before.delitem(form_policy.SIGNING_PATHS, "Resignation Letter")
        book = _resign(db, author)
    assert book.approval_state == "none"
    return book


def test_a_resignation_letter_waits_for_its_signed_scan(office):
    author = make_user(office, role="admin", email="op@x.ae")
    manager, _ = _signer(office, "chosen")
    saved = manager_service.signature_path(office, manager)
    saved.parent.mkdir(parents=True)
    Image.new("RGBA", (100, 40), (0, 0, 0, 255)).save(saved)

    book = _resign(office, author, manager)
    _, version = _current(office, book.id)
    assert (book.approval_state, version.manager_sig_embedded) == ("awaiting_scan", False)
    assert notify_dispatch.send_timing("Resignation Letter") == "on_save"

    book = _resign(office, author, manager, revise=book)
    assert book.approval_state == "awaiting_scan"
    _file_scan(office, book, author)


@pytest.mark.parametrize("revised", [False, True])
def test_an_earlier_resignation_draft_can_be_revised_and_filed(office, monkeypatch, revised):
    author = make_user(office, role="admin", email="op@x.ae")
    manager, _ = _signer(office, "chosen")
    book = _earlier_letter(office, monkeypatch, author)
    if revised:
        assert _resign(office, author, manager, revise=book).id == book.id
        assert book.approval_state == "awaiting_scan"
    _file_scan(office, book, author)


@pytest.mark.parametrize("decision", ["approved", "returned", "rejected"])
def test_a_resignation_already_sent_for_approval_can_be_decided(office, monkeypatch, decision):
    author = make_user(office, role="admin", email="op@x.ae")
    manager, _ = _signer(office, "chosen")
    signer = make_user(office, role="admin", email="signer@x.ae")
    book = _earlier_letter(office, monkeypatch, author)
    book_service.submit_for_approval(
        office,
        book.id,
        priority="Normal",
        approver_user_id=signer.id,
        reviewer_user_ids=[],
        submitted_by_user_id=author.id,
    )
    _, version = _current(office, book.id)
    assert book.approval_state == "pending"

    if decision == "approved":
        book_service.sign_book(office, book.id, user_id=signer.id, version_id=version.id)
    else:
        book_service.decide_step(
            office,
            book.id,
            user_id=signer.id,
            version_id=version.id,
            decision=decision,
            note="fix",
        )
    assert book.approval_state == decision
    if decision != "approved":
        assert _resign(office, author, manager, revise=book).approval_state == "awaiting_scan"
        _file_scan(office, book, author)
