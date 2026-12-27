"""``G`` staff get the GSSG masters, ``T`` staff the PROTECT ones, unless chosen by hand."""

from __future__ import annotations

import json
import re
import zipfile
from pathlib import Path

import pytest

from app.core.constants import TEMPLATE_FILES
from app.core.docx_engine import DocxEngine, aztec_corner_for
from app.core.stationery import (
    COMPANY_PAPERS,
    PaperRules,
    issued_stationery,
    masters_dir,
    new_stationery,
    stationery_for,
)
from app.schemas.settings import FormPapers
from tests.conftest import make_user

TEMPLATES = Path(__file__).parents[1] / "templates"
FORMS = sorted(TEMPLATE_FILES)
CATEGORIES = {
    form: meta.get("category", "personnel")
    for form, meta in json.loads((TEMPLATES / "_fields.json").read_text(encoding="utf-8")).items()
}


def _tokens(path: Path) -> set[str]:
    found: set[str] = set()
    with zipfile.ZipFile(path) as package:
        for name in package.namelist():
            if name.startswith("word/") and name.endswith(".xml"):
                text = re.sub(r"<[^>]+>", "", package.read(name).decode("utf-8"))
                found.update(re.findall(r"\{[{%].*?[%}]\}", text))
    return found


@pytest.mark.parametrize(
    ("people", "expected"),
    [
        (["G3082"], "gssg"),
        (["g3082"], "gssg"),
        ([" G0123 "], "gssg"),
        (["3082"], "gssg"),  # A number without a letter is a G number.
        (["T0123"], "protect"),
        (["t0123"], "protect"),
        ([None], "protect"),
        ([""], "protect"),
        ([], "protect"),
        (["G3082", "G0001"], "gssg"),
        (["G3082", "T0123"], "protect"),
        (["G3082", ""], "protect"),
    ],
)
def test_the_letter_of_the_number_decides(people, expected):
    assert stationery_for(people) == expected


@pytest.mark.parametrize("template_id", sorted(COMPANY_PAPERS))
def test_company_papers_follow_no_letter_but_can_be_chosen(template_id):
    assert new_stationery(template_id, "G3082") == "protect"
    assert new_stationery(template_id, chosen="gssg") == "gssg"
    assert new_stationery(template_id, rules=PaperRules(forms={template_id: "gssg"})) == "gssg"


def test_the_order_of_the_hand_made_choices():
    setting = PaperRules(forms={"Warning Form": "protect"})
    assert new_stationery("Warning Form", "G3082", rules=setting) == "protect"
    assert new_stationery("Warning Form", "G3082", chosen="gssg", rules=setting) == "gssg"
    assert new_stationery("Leave Permit Form", "G3082", rules=setting) == "gssg"
    assert new_stationery("Leave Permit Form", "T0123", chosen="gssg") == "gssg"
    moved = PaperRules(protect_only=True, forms={"Warning Form": "gssg"})
    assert new_stationery("Warning Form", "G3082", chosen="gssg", rules=moved) == "protect"


@pytest.mark.parametrize(
    "template_id", ["Passport Release List", "Work ID Release List", "UAE ID Release List"]
)
def test_a_release_list_follows_the_staff_on_it(template_id):
    def of(*ids: str) -> str:
        return new_stationery(template_id, None, {"items": [{"employee_id": i} for i in ids]})

    assert of("G3082", "g3083") == "gssg"
    assert of("T0123") == "protect"
    assert of("G3082", "T0123") == "protect"
    assert of() == new_stationery(template_id) == "protect"


def test_every_personnel_form_follows_the_letter():
    personnel = {form for form, category in CATEGORIES.items() if category == "personnel"}
    assert not personnel & COMPANY_PAPERS
    for form in personnel:
        assert new_stationery(form, "G3082") == "gssg"
        assert new_stationery(form, "T0123") == "protect"


@pytest.mark.parametrize("template_id", FORMS)
def test_both_masters_exist_carry_the_same_tokens_and_are_told_apart(template_id):
    name = TEMPLATE_FILES[template_id]
    protect, gssg = TEMPLATES / name, masters_dir(TEMPLATES, "gssg") / name
    assert _tokens(protect) == _tokens(gssg)
    assert issued_stationery(protect) == "protect"
    assert issued_stationery(gssg) == "gssg"


#: Dense grids: each row holds short values on one or two small lines, and a taller
#: row would push the signatures onto another page.
_FIXED_GRIDS = {"Employee Overtime Form", "Staff Attendance Form", "Interview Scores Form"}


@pytest.mark.parametrize("template_id", FORMS)
def test_an_answer_is_never_cut_by_a_row_of_fixed_height(template_id):
    from docx import Document
    from docx.oxml.ns import qn

    for stationery in ("protect", "gssg"):
        path = masters_dir(TEMPLATES, stationery) / TEMPLATE_FILES[template_id]
        for row in Document(str(path)).element.body.iter(qn("w:tr")):
            height = row.find(f"{qn('w:trPr')}/{qn('w:trHeight')}")
            if height is None or height.get(qn("w:hRule")) != "exact":
                continue
            text = "".join(t.text or "" for t in row.iter(qn("w:t")))
            if "{{" in text:
                assert template_id in _FIXED_GRIDS, (stationery, text[:80])


@pytest.mark.parametrize("template_id", FORMS)
def test_every_protect_page_carries_the_company_contacts(template_id):
    from docx import Document
    from docx.oxml.ns import qn

    path = masters_dir(TEMPLATES, "protect") / TEMPLATE_FILES[template_id]
    for section in Document(str(path)).sections:
        footers = [section.footer]
        if section.different_first_page_header_footer:
            footers.append(section.first_page_footer)
        for footer in footers:
            root = footer.part.element
            # Pictures on most forms, one line of text on the release lists.
            parts = [node.get("descr") or "" for node in root.iter(qn("wp:docPr"))]
            parts += [node.text or "" for node in root.iter(qn("w:t"))]
            shown = " | ".join(parts)
            assert "Abu Dhabi, United Arab Emirates" in shown
            assert "info@protectsecurity.ae" in shown
            assert "protectsecurity.ae" in shown.replace("info@protectsecurity.ae", "")
            for position in root.iter(qn("wp:positionV")):
                offset = position.find(qn("wp:posOffset"))
                if position.get("relativeFrom") == "page" and offset is not None:
                    # A long answer stops above the contacts instead of printing over them.
                    writing_area_end = section.page_height - section.bottom_margin
                    assert int(offset.text) >= writing_area_end


#: Their table starts at the page corner, so the stamp must push it clear of the scan code.
_BELOW_THE_CODE = {"Acknowledgment Form", "Material Request Form", "Violation Form"}


@pytest.mark.parametrize("template_id", FORMS)
def test_the_stamped_reference_leaves_room_on_a_gssg_form(template_id):
    """These forms have no header of their own; issuing adds a one-line ``Ref:`` header.

    On a full page that line must not push the last row onto another page.
    """
    from docx import Document

    path = masters_dir(TEMPLATES, "gssg") / TEMPLATE_FILES[template_id]
    sections = list(Document(str(path)).sections)
    if all(section.header.is_linked_to_previous for section in sections):
        below = template_id in _BELOW_THE_CODE
        assert {section.header_distance.pt for section in sections} == {36 if below else 12}


def test_an_overtime_row_prints_its_date_instead_of_the_row_number(tmp_path):
    from docx import Document

    for stationery in ("protect", "gssg"):
        out = tmp_path / f"{stationery}.docx"
        DocxEngine(masters_dir(TEMPLATES, stationery)).fill(  # type: ignore[arg-type]
            "Employee Overtime Form", {"items": [{"ot_date": "15/01/2027"}]}, out
        )
        table = next(t for t in Document(str(out)).tables if "Emp. ID" in t.rows[1].cells[1].text)
        assert [table.rows[i].cells[0].text.strip() for i in (2, 3)] == ["15/01/2027", "2"]


def test_a_lost_or_damaged_original_has_no_known_paper(tmp_path):
    damaged = tmp_path / "paper.docx"
    damaged.write_bytes(b"not a package")
    for path in (None, tmp_path / "missing.docx", damaged):
        assert issued_stationery(path) is None


def test_the_reference_code_avoids_each_logo():
    for form in FORMS:
        assert aztec_corner_for(form, "protect") in {"top-right", "bottom-right", None}
    assert aztec_corner_for("Leave Application Form", "gssg") == "top-left"
    assert aztec_corner_for("Warning Form", "gssg") == "top-right"
    assert aztec_corner_for("Leave Undertaking", "gssg") == "bottom-right"


@pytest.mark.parametrize("template_id", FORMS)
def test_each_form_renders_on_both_papers(tmp_path, template_id):
    for stationery, number in (("gssg", "G3082"), ("protect", "T0123")):
        out = tmp_path / f"{stationery}.docx"
        DocxEngine(masters_dir(TEMPLATES, stationery)).fill(
            template_id, {"name": "Test Employee", "employee_id": number}, out
        )
        assert issued_stationery(out) == stationery
        assert not _tokens(out)


def test_the_employee_time_sheet_follows_the_letter():
    from app.core.timesheet_xlsx import _load

    titles = {
        stationery: _load(stationery)[1]["D1"].value or ""  # type: ignore[arg-type]
        for stationery in ("gssg", "protect")
    }
    assert "PROTECT" in titles["protect"]
    assert "PROTECT" not in titles["gssg"]


@pytest.fixture()
def generation(db_session, tmp_path, monkeypatch):
    from app.config import Settings
    from app.db.models import BookCategory, Employee
    from app.services import artifact_service, document_service

    db_session.add_all(
        [
            BookCategory(id="HR", prefix="HR"),
            Employee(id="G3082", name_en="Test Golf"),
            Employee(id="T3082", name_en="Test Tango"),
        ]
    )
    db_session.commit()
    settings = Settings(data_dir=tmp_path / "data", templates_dir=document_service._TEMPLATES_DIR)
    monkeypatch.setattr(document_service, "get_settings", lambda: settings)
    monkeypatch.setattr(artifact_service, "get_settings", lambda: settings)

    def generate(employee_id: str, template_id: str, fields: dict, **options):
        return document_service.generate_document(
            db_session,
            employee_id=employee_id,
            template_id=template_id,
            fields=fields,
            converter=lambda _path: None,
            **options,
        )

    return generate


@pytest.mark.parametrize("commit", [False, True])
@pytest.mark.parametrize(("employee_id", "expected"), [("G3082", "gssg"), ("T3082", "protect")])
def test_generation_and_its_companion_use_the_employees_paper(
    generation, employee_id, expected, commit
):
    result = generation(
        employee_id,
        "Leave Application Form",
        {
            "leave_type": "Annual Leave",
            "start_date": "01/02/2027",
            "end_date": "03/02/2027",
            "total_days": "3",
        },
        commit=commit,
    )
    papers = {d.template_id: Path(d.docx_path) for d in result.documents}
    assert set(papers) == {"Leave Application Form", "Leave Undertaking"}
    assert {issued_stationery(path) for path in papers.values()} == {expected}


def test_a_hand_made_choice_beats_the_letter_and_is_kept_for_a_revision(generation, db_session):
    from app.db.models import BookVersion
    from app.services import settings_service

    def paper_of(**options):
        result = generation(
            "G3082", "Salary Deduction Form", {"_stationery": "gssg", "reason": "x"}, **options
        )
        (document,) = result.documents
        version = db_session.query(BookVersion).filter_by(book_id=result.book_id).one()
        return issued_stationery(Path(document.docx_path)), version.fields.get("_stationery")

    # Only the request's own choice counts, never one smuggled in with the fields.
    assert paper_of() == ("gssg", None)
    assert paper_of(stationery="protect") == ("protect", "protect")

    settings_service.update_form_papers(
        db_session, FormPapers(forms={"Salary Deduction Form": "protect"}), actor="test"
    )
    assert paper_of() == ("protect", None)
    assert paper_of(stationery="gssg") == ("gssg", "gssg")
    settings_service.update_form_papers(db_session, FormPapers(protect_only=True), actor="test")
    assert paper_of(stationery="gssg") == ("protect", "gssg")


def test_a_letter_saved_on_protect_paper_moves_to_gssg_with_its_own_notes(tmp_path):
    from docx import Document
    from docx.oxml.ns import qn
    from docx.shared import Mm

    saved = tmp_path / "saved.docx"
    doc = Document(str(TEMPLATES / TEMPLATE_FILES["General Book"]))
    for footer in (doc.sections[0].footer, doc.sections[0].first_page_footer):
        footer.add_paragraph("Approval 8472")
        anchor = next(p for p in footer.paragraphs if 'name="PROTECT ' in p._p.xml)
        anchor.add_run("Copy to stores")
    doc.sections[0].header.add_paragraph("Header note")
    doc.save(str(saved))
    before = saved.read_bytes()

    data = {"ref": "1/5/141", "date": "17-12-2026", "subject": "تجربة", "submitter_g": "G-1234"}
    out = tmp_path / "letter.docx"
    DocxEngine(TEMPLATES).fill_general_book_path(
        saved, data, out, stationery="gssg", sandboxed=True
    )
    assert saved.read_bytes() == before
    assert issued_stationery(out) == "gssg"
    section = Document(str(out)).sections[0]
    master = Document(str(TEMPLATES / "gssg" / TEMPLATE_FILES["General Book"])).sections[0]
    assert section.top_margin == master.top_margin
    assert section.bottom_margin == master.bottom_margin >= Mm(37)
    assert "Header note" in "".join(p.text for p in section.header.paragraphs)
    assert "1/5/141" in section.first_page_header._element.xml
    for footer in (section.footer, section.first_page_footer):
        text = "".join(t.text or "" for t in footer._element.iter(qn("w:t")))
        assert "gss-group.net" in text and "Approval 8472" in text
        assert "Copy to stores" in text and "protectsecurity" not in text
        assert text.count("G-1234") == 1
        for blip in footer._element.iter(qn("a:blip")):
            assert blip.get(qn("r:embed")) in footer.part.related_parts
        links = [link.get(qn("r:id")) for link in footer._element.iter(qn("w:hyperlink"))]
        assert links
        for link in links:
            rel = footer.part.rels[link]
            assert rel.is_external and "gss-group.net" in rel.target_ref

    # A letter saved before the move to PROTECT still has its GSSG paper.
    DocxEngine(TEMPLATES).fill_general_book_path(
        TEMPLATES / "gssg" / TEMPLATE_FILES["General Book"], data, out, stationery="gssg"
    )
    assert issued_stationery(out) == "gssg"


def test_only_settings_editors_change_the_form_papers(api_db):
    from fastapi.testclient import TestClient

    from app.api.deps import get_current_user
    from app.db.session import get_db
    from app.main import create_app

    app = create_app()
    app.dependency_overrides[get_db] = lambda: api_db
    client = TestClient(app)
    choice = {"protect_only": False, "forms": {"General Book": "gssg"}}

    def sign_in(role: str) -> None:
        user = make_user(api_db, role=role, email=f"{role}@example.com")
        app.dependency_overrides[get_current_user] = lambda: user

    sign_in("operator")
    assert client.get("/api/v1/settings/form-papers").json() == {"protect_only": False, "forms": {}}
    assert client.patch("/api/v1/settings/form-papers", json=choice).status_code == 403
    sign_in("admin")
    assert client.patch("/api/v1/settings/form-papers", json=choice).json() == choice
    assert client.get("/api/v1/settings/form-papers").json() == choice
    # Two open Settings pages: each saves its own change and keeps the other's.
    client.patch("/api/v1/settings/form-papers", json={"protect_only": True})
    merged = client.patch("/api/v1/settings/form-papers", json={"forms": {"Report": "gssg"}}).json()
    assert merged == {"protect_only": True, "forms": {"General Book": "gssg", "Report": "gssg"}}
    cleared = client.patch("/api/v1/settings/form-papers", json={"forms": {"Report": None}}).json()
    assert cleared == {"protect_only": True, "forms": {"General Book": "gssg"}}
    unknown = {"forms": {"Made Up Form": "gssg"}}
    assert client.patch("/api/v1/settings/form-papers", json=unknown).status_code == 422


def test_a_signed_copy_keeps_the_paper_that_was_reviewed(generation, db_session, tmp_path):
    from PIL import Image

    from app.db.models import BookVersion, Document
    from app.services import document_service

    result = generation("G3082", "Salary Deduction Form", {"reason": "test", "amount": "1"})
    version = db_session.query(BookVersion).filter_by(book_id=result.book_id).one()
    document = db_session.get(Document, version.document_id)
    # Issued before the rule, when everyone was printed on PROTECT.
    earlier = tmp_path / "earlier.docx"
    DocxEngine(TEMPLATES).fill("Salary Deduction Form", {}, earlier)
    signature = tmp_path / "signature.png"
    Image.new("RGBA", (100, 40), (0, 0, 0, 255)).save(signature)

    for source, expected in ((document.docx_path, "gssg"), (str(earlier), "protect")):
        document.docx_path = source
        db_session.commit()
        signed = document_service.render_signed_artifact(
            db_session,
            new_signature=True,
            version=version,
            signer_signature_path=str(signature),
            output_dir=tmp_path / "signed",
            converter=lambda _path: None,
        )
        assert issued_stationery(signed.docx_path) == expected
