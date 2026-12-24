"""``G`` staff get the GSSG masters, ``T`` staff the PROTECT ones."""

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
    form_stationery,
    issued_stationery,
    masters_dir,
    stationery_for,
)

TEMPLATES = Path(__file__).parents[1] / "templates"
FORMS = sorted(TEMPLATE_FILES.keys() - COMPANY_PAPERS)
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
def test_company_papers_never_follow_a_letter(template_id):
    assert form_stationery(template_id, "G3082", {}) == "protect"
    # Not even when an older copy was printed on GSSG paper.
    old = masters_dir(TEMPLATES, "gssg") / TEMPLATE_FILES["Warning Form"]
    assert issued_stationery(old, template_id, "G3082", {}) == "protect"


@pytest.mark.parametrize(
    "template_id", ["Passport Release List", "Work ID Release List", "UAE ID Release List"]
)
def test_a_release_list_follows_the_staff_on_it(template_id):
    def of(*ids: str) -> str:
        return form_stationery(template_id, None, {"items": [{"employee_id": i} for i in ids]})

    assert of("G3082", "g3083") == "gssg"
    assert of("T0123") == "protect"
    assert of("G3082", "T0123") == "protect"
    assert of() == form_stationery(template_id, None, {}) == "protect"


def test_every_personnel_form_follows_the_letter():
    personnel = {form for form, category in CATEGORIES.items() if category == "personnel"}
    assert personnel <= set(FORMS)
    for form in personnel:
        assert form_stationery(form, "G3082", {}) == "gssg"
        assert form_stationery(form, "T0123", {}) == "protect"


@pytest.mark.parametrize("template_id", FORMS)
def test_both_masters_exist_carry_the_same_tokens_and_are_told_apart(template_id):
    name = TEMPLATE_FILES[template_id]
    protect, gssg = TEMPLATES / name, masters_dir(TEMPLATES, "gssg") / name
    assert _tokens(protect) == _tokens(gssg)
    assert issued_stationery(protect, template_id, "G3082", {}) == "protect"
    assert issued_stationery(gssg, template_id, "T0123", {}) == "gssg"


def test_a_lost_or_damaged_original_falls_back_to_the_letter(tmp_path):
    damaged = tmp_path / "paper.docx"
    damaged.write_bytes(b"not a package")
    for path in (None, tmp_path / "missing.docx", damaged):
        assert issued_stationery(path, "Warning Form", "G3082", {}) == "gssg"
        assert issued_stationery(path, "Warning Form", "T0123", {}) == "protect"


def test_the_reference_code_avoids_each_logo():
    for form in FORMS:
        assert aztec_corner_for(form, "protect") in {"top-right", "bottom-right"}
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
        assert issued_stationery(out, template_id, None, {}) == stationery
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
    for template_id, path in papers.items():
        assert issued_stationery(path, template_id, None, {}) == expected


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
            version=version,
            signer_signature_path=str(signature),
            output_dir=tmp_path / "signed",
            converter=lambda _path: None,
        )
        assert issued_stationery(signed.docx_path, "Salary Deduction Form", None, {}) == expected
