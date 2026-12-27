"""Approval signs the paper that was generated, not what the profiles say now."""

import base64
import io
import logging
import re
import zipfile

import pytest
from PIL import Image

from app.db.models import (
    Book,
    BookCategory,
    Employee,
    GeneralBookRecipient,
    Manager,
    Submitter,
    User,
)
from app.schemas.settings import AppSettingsUpdate
from app.services import (
    artifact_service,
    book_service,
    document_service,
    settings_service,
)
from tests.fleet_support import FleetEnv, fleet_env, general_book
from tests.fleet_support import submit as fleet_submit
from tests.test_leave_sign_gate import _make_gate_env, finish_signing, generate, submit

__all__ = ["fleet_env"]  # A fixture from the shared fleet harness.

OLD_TITLE = "العنوان القديم"
NEW_TITLE = "العنوان الجديد"


@pytest.fixture()
def env(db_session, tmp_path, monkeypatch):
    env = _make_gate_env(db_session, tmp_path, monkeypatch)
    env.settings = document_service.get_settings()
    env.employee.name_en = "Old Employee Name"
    env.employee.name_ar = "الاسم القديم للموظف"
    env.employee.position = "Guard"
    env.manager.name_ar = "المدير القديم"
    env.manager.title = OLD_TITLE
    db_session.add(BookCategory(id="GS", prefix="GS"))
    db_session.commit()
    return env


@pytest.fixture()
def renders(env, monkeypatch):
    """The template inputs of every render, oldest first."""
    seen = []
    produce = artifact_service.produce_from_template

    def spy(**kwargs):
        seen.append((kwargs["template_id"], dict(kwargs["data"])))
        return produce(**kwargs)

    monkeypatch.setattr(artifact_service, "produce_from_template", spy)
    return seen


def change_profiles(env):
    env.employee.name_en = "New Employee Name"
    env.employee.name_ar = "الاسم الجديد للموظف"
    env.employee.position = "Supervisor"
    env.manager.name_en = "New Manager"
    env.manager.name_ar = "المدير الجديد"
    env.manager.title = NEW_TITLE
    env.db.commit()


def paper_text(path):
    with zipfile.ZipFile(path) as package:
        parts = [
            n
            for n in package.namelist()
            if re.fullmatch(r"word/(document|header\d|footer\d)\.xml", n)
        ]
        return "".join(re.sub(r"<[^>]+>", "", package.read(n).decode()) for n in parts)


def signed_text(env, book):
    env.db.refresh(book)
    assert book.approval_state == "approved"
    return paper_text(env.settings.data_dir / book.versions[-1].signed_pdf_path)


def generate_book(env, **kwargs):
    result = document_service.generate_document(
        env.db,
        employee_id=None,
        template_id="General Book",
        classification_code="5/1",
        converter=lambda _: None,
        **kwargs,
    )
    return env.db.get_one(Book, result.book_id)


@pytest.mark.parametrize(
    "template,printed,changed",
    [
        (
            "Leave Permit Form",
            ["الاسم القديم للموظف", "المدير القديم", OLD_TITLE],
            ["الاسم الجديد للموظف", "المدير الجديد", NEW_TITLE],
        ),
        (
            "Administrative Leave Form",
            ["الاسم القديم للموظف", "المدير القديم", OLD_TITLE],
            ["الاسم الجديد للموظف", "المدير الجديد", NEW_TITLE],
        ),
        (
            "Leave Application Form",
            ["Old Employee Name", "Guard"],
            ["New Employee Name", "Supervisor"],
        ),
    ],
)
def test_later_profile_edits_do_not_reach_the_signed_paper(env, template, printed, changed):
    book, _leave = generate(env, template)
    change_profiles(env)
    submit(env, book)
    finish_signing(env, book)
    text = signed_text(env, book)
    for value in printed:
        assert value in text
    for value in changed:
        assert value not in text


def test_classified_paper_keeps_recipient_manager_and_submitter(env):
    recipient = GeneralBookRecipient(name="الجهة القديمة")
    env.db.add(recipient)
    env.signer.employee_id = env.employee.id
    env.db.commit()
    book = generate_book(
        env,
        fields={"subject": "s", "body": "<p>b</p>", "recipient_id": recipient.id},
        manager_id=env.manager.id,
        current_user=env.signer,
    )
    recipient.name = "الجهة الجديدة"
    other = Employee(id="G-OTHER", name_en="Other", status="Active")
    env.db.add(other)
    env.signer.employee_id = other.id
    change_profiles(env)
    submit(env, book)
    finish_signing(env, book)
    text = signed_text(env, book)
    for value in ("الجهة القديمة", "المدير القديم", OLD_TITLE, "G-GATE"):
        assert value in text
    for value in ("الجهة الجديدة", "المدير الجديد", NEW_TITLE, "G-OTHER"):
        assert value not in text


def test_paper_without_a_manager_names_the_signer(env):
    settings_service.get_settings(env.db).default_manager_id = None
    env.signer.role = "admin"
    env.db.commit()
    book = generate_book(env, fields={"subject": "s", "body": "<p>b</p>"}, current_user=env.signer)
    assert book.doc_manager_id is None
    submit(env, book)
    finish_signing(env, book)
    text = signed_text(env, book)
    assert "المدير القديم" in text
    assert OLD_TITLE in text


def test_version_without_a_snapshot_signs_from_the_live_rows(env):
    book, _leave = generate(env)
    version = book.versions[-1]
    signing = {k: v for k, v in version.fields["_signing"].items() if k != "render"}
    version.fields = {**version.fields, "_signing": signing}
    change_profiles(env)
    submit(env, book)
    finish_signing(env, book)
    text = signed_text(env, book)
    assert "الاسم الجديد للموظف" in text
    assert NEW_TITLE in text


def test_snapshot_holds_text_only_and_ignores_the_client(env):
    signature = env.settings.vault_dir
    submitter = Submitter(name="Front Desk", stored_sig_path=str(signature / "desk.png"))
    signature.mkdir(parents=True)
    Image.new("RGBA", (100, 40), (0, 0, 0, 255)).save(signature / "desk.png")
    env.db.add(submitter)
    env.db.commit()
    book, _leave = generate(
        env,
        "Leave Application Form",
        submitter_id=submitter.id,
        embed_signature={"employee": True},
        fields={
            "employee_sig_path": "data:image/png;base64,AAAA",
            "_signing": {"render": {"data": {"name": "Forged"}, "template_sha256": "0"}},
        },
    )
    render = book.versions[-1].fields["_signing"]["render"]
    assert render["data"]["name"] == "Old Employee Name"
    assert len(render["template_sha256"]) == 64
    assert not [k for k in render["data"] if k.endswith("_sig_path")]
    stored = repr(render)
    assert str(env.settings.data_dir) not in stored
    assert "data:image" not in stored


def test_revision_takes_its_own_snapshot(env):
    book = generate_book(
        env,
        fields={"subject": "s", "body": "<p>b</p>"},
        manager_id=env.manager.id,
        current_user=env.signer,
    )
    stale = book.versions[-1].fields
    change_profiles(env)
    generate_book(
        env,
        fields=dict(stale),  # A client sending the old snapshot back is ignored.
        manager_id=env.manager.id,
        current_user=env.signer,
        revise_of_book_id=book.id,
    )
    env.db.refresh(book)
    data = book.versions[-1].fields["_signing"]["render"]["data"]
    assert data["manager_title"] == NEW_TITLE


def test_changed_template_signs_frozen_inputs_and_logs_both_hashes(env, caplog):
    book, _leave = generate(env)
    version = book.versions[-1]
    signing = dict(version.fields["_signing"])
    current = signing["render"]["template_sha256"]
    signing["render"] = {**signing["render"], "template_sha256": "0" * 64}
    version.fields = {**version.fields, "_signing": signing}
    change_profiles(env)
    submit(env, book)
    with caplog.at_level(logging.WARNING, logger=document_service.__name__):
        finish_signing(env, book)
    assert OLD_TITLE in signed_text(env, book)
    [message] = [r.getMessage() for r in caplog.records if "Template changed" in r.getMessage()]
    assert "0" * 64 in message and current in message
    assert "Employee Name" not in message and "G-GATE" not in message


def test_signing_replays_the_generation_inputs(env, renders):
    book, _leave = generate(env, "Administrative Leave Form")
    generated = renders[0][1]
    change_profiles(env)
    submit(env, book)
    finish_signing(env, book)
    signed = renders[-1][1]
    approval_time = {"today", "branch_manager_notes"}
    assert {
        k: v
        for k, v in signed.items()
        if not k.endswith("_sig_path") and k not in {*approval_time, "sig1_path"}
    } == {
        k: v
        for k, v in generated.items()
        if not k.endswith("_sig_path") and k not in {*approval_time, "sig1_path"}
    }


def fleet_paper_corrected_by_admin(env: FleetEnv, default: Manager) -> Book:
    """A returned fleet paper an editor corrected: it names the default manager."""
    settings_service.update_settings(env.db, AppSettingsUpdate(default_manager_id=default.id))
    book = fleet_submit(env, general_book(env, env.reporter), env.reporter)
    book_service.decide_step(
        env.db,
        book.id,
        user_id=env.line.id,
        version_id=book.versions[-1].id,
        decision="returned",
        note="fix",
    )
    general_book(env, env.admin, revise_of_book_id=book.id)
    return fleet_submit(env, env.book(book.id), env.reporter)


def fleet_signed_text(env: FleetEnv, book: Book, signer: User) -> str:
    book_service.sign_book(env.db, book.id, user_id=signer.id, version_id=book.versions[-1].id)
    book = env.book(book.id)
    assert book.approval_state == "approved"
    return paper_text(env.settings.data_dir / book.versions[-1].signed_pdf_path)


@pytest.mark.parametrize("forwarded", [False, True], ids=["line_manager", "branch"])
def test_fleet_paper_names_the_manager_assigned_at_submit(fleet_env, forwarded):
    env = fleet_env
    default = Manager(name_en="Default", name_ar="المدير الافتراضي", title=OLD_TITLE)
    line = env.db.query(Manager).filter_by(user_id=env.line.id).one()
    line.title = "مسمى المدير المباشر"
    env.db.add(default)
    env.db.commit()
    book = fleet_paper_corrected_by_admin(env, default)
    signer, name = env.line, "المدير المباشر"
    if forwarded:
        book = book_service.forward_to_branch(
            env.db,
            book.id,
            user_id=env.line.id,
            version_id=book.versions[-1].id,
            branch_approver_user_id=env.branch.id,
        )
        signer, name = env.branch, "مدير الفرع"  # This signer row has no title.
    text = fleet_signed_text(env, book, signer)
    assert name in text
    assert "المدير الافتراضي" not in text
    assert OLD_TITLE not in text
    assert ("مسمى المدير المباشر" in text) is not forwarded


def test_title_edit_of_the_assigned_manager_does_not_change_the_paper(fleet_env):
    env = fleet_env
    line = env.db.query(Manager).filter_by(user_id=env.line.id).one()
    line.title = OLD_TITLE
    env.db.commit()
    book = fleet_paper_corrected_by_admin(env, line)  # The paper already names them.
    line.name_ar, line.title = "المدير الجديد", NEW_TITLE
    env.db.commit()
    text = fleet_signed_text(env, book, env.line)
    assert "المدير المباشر" in text and OLD_TITLE in text
    assert "المدير الجديد" not in text and NEW_TITLE not in text


def test_inmate_paper_names_the_manager_assigned_at_submit(env, monkeypatch):
    default = Manager(name_en="Default", name_ar="المدير الافتراضي")
    env.db.add_all([default, BookCategory(id="INV", prefix="INV")])
    env.db.add(Employee(id="G-REP", name_en="Reporter"))
    reporter = User(
        email="r@gate.test",
        password_hash="x",
        role="inmate_reporter",
        status="active",
        employee_id="G-REP",
    )
    env.db.add(reporter)
    env.db.commit()
    settings_service.update_settings(env.db, AppSettingsUpdate(default_manager_id=default.id))
    monkeypatch.setattr(
        book_service, "resolve_inmate_report_manager", lambda db: (env.signer, env.manager)
    )
    fields = {
        "report_date": "2026-10-20",
        "report_time": "09:15",
        "inmates": [{"name": "a", "nationality": "الهند", "wing": "", "uid": "", "holding_no": ""}],
        "violation_details": "<p>details</p>",
    }

    def report(user, **kwargs):
        return document_service.generate_document(
            env.db,
            employee_id=None,
            template_id="Inmate Conduct Violations",
            fields={**fields, **kwargs.pop("extra", {})},
            current_user=user,
            converter=lambda _: None,
            **kwargs,
        )

    book = env.db.get_one(Book, report(reporter).book_id)

    def reporter_submits():
        book_service.submit_for_approval(
            env.db,
            book.id,
            submitted_by_user_id=reporter.id,
            approver_user_id=None,
            reviewer_user_ids=[],
            priority="Normal",
        )

    reporter_submits()
    book_service.decide_step(
        env.db,
        book.id,
        user_id=env.signer.id,
        version_id=book.versions[-1].id,
        decision="returned",
        note="fix",
    )
    # An editor corrects the returned paper; it now names the default manager.
    report(env.signer, extra={"reporter_id": "G-REP"}, revise_of_book_id=book.id)
    env.db.refresh(book)
    reporter_submits()
    finish_signing(env, book)
    text = signed_text(env, book)
    # This form prints the designation as fixed text; only the name is a token.
    assert "المدير القديم" in text
    assert "المدير الافتراضي" not in text


def drawing_widths(path):
    with zipfile.ZipFile(path) as package:
        xml = package.read("word/document.xml").decode()
    return [int(width) for width in re.findall(r'<wp:extent cx="(\d+)"', xml)]


def test_signature_size_and_boldness_are_read_at_signing(env, renders):
    settings_service.update_settings(
        env.db, AppSettingsUpdate(signature_size_mm=30, signature_boldness=0)
    )
    book = generate_book(
        env,
        fields={"subject": "s", "body": "<p>b</p>"},
        manager_id=env.manager.id,
        current_user=env.signer,
    )
    settings_service.update_settings(
        env.db, AppSettingsUpdate(signature_size_mm=20, signature_boldness=3)
    )
    submit(env, book)
    finish_signing(env, book)
    env.db.refresh(book)
    signed = env.settings.data_dir / book.versions[-1].signed_pdf_path
    assert drawing_widths(signed) == [20 * 36000]  # EMU per millimetre.
    assert renders[-1][1]["_sig_boldness"] == 3
    frozen = book.versions[0].fields["_signing"]["render"]["data"]
    assert not {"_sig_size_mm", "_sig_boldness"} & set(frozen)


def test_pasted_image_is_stored_once_and_reaches_the_signed_paper(env):
    buffer = io.BytesIO()
    Image.new("RGB", (120, 80), (200, 30, 30)).save(buffer, "PNG")
    pasted = buffer.getvalue()
    source = "data:image/png;base64," + base64.b64encode(pasted).decode()
    book = generate_book(
        env,
        fields={"subject": "s", "body": f'<p>pasted body text</p><p><img src="{source}"></p>'},
        manager_id=env.manager.id,
        current_user=env.signer,
    )
    assert "data:image" not in repr(book.versions[-1].fields["_signing"])
    submit(env, book)
    finish_signing(env, book)
    assert "pasted body text" in signed_text(env, book)
    with zipfile.ZipFile(env.settings.data_dir / book.versions[-1].signed_pdf_path) as package:
        media = [package.read(n) for n in package.namelist() if n.startswith("word/media/")]
    assert pasted in media


def test_inmate_report_keeps_the_reporter_and_still_submits(env, monkeypatch):
    env.db.add(Employee(id="G-REP", name_en="Reporter", name_ar="المبلغ القديم"))
    reporter = User(
        email="r@gate.test",
        password_hash="x",
        role="inmate_reporter",
        status="active",
        employee_id="G-REP",
    )
    env.db.add(reporter)
    env.db.add(BookCategory(id="INV", prefix="INV"))
    env.signer.employee_id = None
    env.db.commit()
    settings_service.get_settings(env.db)
    monkeypatch.setattr(
        book_service, "resolve_inmate_report_manager", lambda db: (env.signer, env.manager)
    )
    result = document_service.generate_document(
        env.db,
        employee_id=None,
        template_id="Inmate Conduct Violations",
        fields={
            "report_date": "2026-10-20",
            "report_time": "09:15",
            "inmates": [
                {"name": "a", "nationality": "الهند", "wing": "", "uid": "", "holding_no": ""}
            ],
            "violation_details": "<p>details</p>",
        },
        current_user=reporter,
        converter=lambda _: None,
    )
    book = env.db.get_one(Book, result.book_id)
    assert document_service.inherited_notify_employee(book) == "silent"
    env.db.get_one(Employee, "G-REP").name_ar = "المبلغ الجديد"
    env.db.commit()
    book_service.submit_for_approval(
        env.db,
        book.id,
        submitted_by_user_id=reporter.id,
        approver_user_id=None,
        reviewer_user_ids=[],
        priority="Normal",
    )
    finish_signing(env, book)
    text = signed_text(env, book)
    assert "المبلغ القديم" in text and "المبلغ الجديد" not in text
    assert "المدير القديم" in text


def second_manager(env, *titles):
    """Another signing account with one signer row per title."""
    user = User(email="second@gate.test", password_hash="x", role="manager", status="active")
    env.db.add(user)
    env.db.flush()
    env.db.add_all(
        Manager(name_en=f"Second {title}", name_ar=f"الثاني {title}", title=title, user_id=user.id)
        for title in titles
    )
    env.db.commit()
    return user


def sign_as(env, book, user):
    """Submit to ``user`` through the service, then sign every stage."""
    version = book.versions[-1]
    staged = version.template_id == "Administrative Leave Form"
    book_service.submit_for_approval(
        env.db,
        book.id,
        submitted_by_user_id=env.signer.id,
        approver_user_id=user.id,
        branch_approver_user_id=env.branch.id if staged else None,
        priority="Normal",
        reviewer_user_ids=[],
    )
    if staged:
        book_service.sign_book(env.db, book.id, user_id=env.branch.id, version_id=version.id)
    book_service.sign_book(env.db, book.id, user_id=user.id, version_id=version.id)
    return signed_text(env, book)


@pytest.mark.parametrize(
    "template,named,signer,titled",
    [
        ("General Book", "المدير القديم", "الثاني مسمى", True),
        ("Leave Permit Form", "المدير القديم", "الثاني مسمى", True),
        ("Administrative Leave Form", "المدير القديم", "الثاني مسمى", True),
        ("Passport Release Form", "Gate Manager", "Second مسمى", False),
    ],
)
def test_manager_chosen_at_submit_is_named_over_their_signature(
    env, template, named, signer, titled
):
    env.db.add(Manager(name_en="Branch Row", name_ar="صف الفرع", user_id=env.branch.id))
    env.db.commit()
    if template == "General Book":
        book = generate_book(
            env,
            fields={"subject": "s", "body": "<p>b</p>"},
            manager_id=env.manager.id,
            current_user=env.signer,
        )
    elif template == "Passport Release Form":
        result = document_service.generate_document(
            env.db,
            employee_id=env.employee.id,
            template_id=template,
            fields={},
            manager_id=env.manager.id,
            current_user=env.signer,
            converter=lambda _: None,
        )
        book = env.db.get_one(Book, result.book_id)
    else:
        book, _leave = generate(env, template)
    text = sign_as(env, book, second_manager(env, "مسمى"))
    assert signer in text
    assert named not in text
    assert "صف الفرع" not in text  # The branch stage does not take the manager's block.
    if titled:
        assert "مسمى" in text and OLD_TITLE not in text


def test_signer_with_several_records_is_named_from_one_of_them(env):
    book, _leave = generate(env)
    text = sign_as(env, book, second_manager(env, "أول", "ثان"))
    assert "الثاني أول" in text
    assert "المدير القديم" not in text and OLD_TITLE not in text


def test_version_without_a_snapshot_names_the_manager_who_signs(env):
    book, _leave = generate(env)
    version = book.versions[-1]
    signing = {k: v for k, v in version.fields["_signing"].items() if k != "render"}
    version.fields = {**version.fields, "_signing": signing}
    env.db.commit()
    text = sign_as(env, book, second_manager(env, "مسمى"))
    assert "الثاني مسمى" in text
    assert "المدير القديم" not in text and OLD_TITLE not in text


@pytest.mark.parametrize("had_login", [True, False], ids=["from_a_login", "from_no_login"])
@pytest.mark.parametrize(
    "template", ["General Book", "Leave Permit Form", "Administrative Leave Form"]
)
def test_record_handed_to_a_successor_names_the_successor(env, template, had_login):
    if not had_login:
        env.manager.user_id = None
        env.db.commit()
    if template == "General Book":
        book = generate_book(
            env,
            fields={"subject": "s", "body": "<p>b</p>"},
            manager_id=env.manager.id,
            current_user=env.signer,
        )
    else:
        book, _leave = generate(env, template)
    successor = User(email="next@gate.test", password_hash="x", role="manager", status="active")
    env.db.add(successor)
    env.db.flush()
    env.manager.name_en = env.manager.name_ar = "الخلف"
    env.manager.title = NEW_TITLE
    env.manager.user_id = successor.id
    env.db.commit()
    text = sign_as(env, book, successor)
    assert "الخلف" in text and NEW_TITLE in text
    assert "المدير القديم" not in text and OLD_TITLE not in text


@pytest.mark.parametrize("case", ["no_name_at_first", "wrong_name_at_first"])
@pytest.mark.parametrize(
    "template", ["General Book", "Leave Permit Form", "Administrative Leave Form"]
)
def test_signing_again_takes_the_corrected_record(env, template, case):
    nameless = case == "no_name_at_first"
    signer = second_manager(env, *([] if nameless else ["خطأ"]))
    manager_id = None if nameless else env.manager.id
    if nameless:
        settings_service.get_settings(env.db).default_manager_id = None
        env.db.commit()
    if template == "General Book":
        book = generate_book(
            env,
            fields={"subject": "s", "body": "<p>b</p>"},
            manager_id=manager_id,
            current_user=env.signer,
        )
    else:
        book, _leave = generate(env, template, manager_id=manager_id)
    sign_as(env, book, signer)
    record = env.db.query(Manager).filter_by(user_id=signer.id).one_or_none()
    if record is None:
        record = Manager(name_en="x", user_id=signer.id)
        env.db.add(record)
    record.name_ar, record.title = "الاسم الصحيح", NEW_TITLE
    env.db.commit()
    book_service.override_state(env.db, book.id, target_state="pending", actor=env.signer)
    version_id = book.versions[-1].id
    if template == "Administrative Leave Form":  # The override reopens both stages.
        book_service.sign_book(env.db, book.id, user_id=env.branch.id, version_id=version_id)
    book_service.sign_book(env.db, book.id, user_id=signer.id, version_id=version_id)
    text = signed_text(env, book)
    assert "الاسم الصحيح" in text and NEW_TITLE in text
    assert "الثاني خطأ" not in text


def test_both_stages_keep_the_frozen_name_for_the_old_holder_still_assigned(env):
    book, _leave = generate(env, "Administrative Leave Form")
    version_id = book.versions[-1].id
    submit(env, book)  # The project stage goes to the named login.
    successor = User(email="next@gate.test", password_hash="x", role="manager", status="active")
    env.db.add(successor)
    env.db.flush()
    env.manager.name_ar, env.manager.title = "الخلف", NEW_TITLE
    env.manager.user_id = successor.id
    env.db.commit()
    book_service.sign_book(env.db, book.id, user_id=env.branch.id, version_id=version_id)
    env.db.refresh(book)
    stage_one = paper_text(env.settings.data_dir / book.doc_path)
    book_service.sign_book(env.db, book.id, user_id=env.signer.id, version_id=version_id)
    for text in (stage_one, signed_text(env, book)):
        assert "المدير القديم" in text and OLD_TITLE in text
        assert "الخلف" not in text and NEW_TITLE not in text
