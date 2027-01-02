"""Exercise copies through Department review and the real Records approval API."""

from io import BytesIO
from pathlib import Path
from typing import Annotated

import pymupdf
import pytest
from docx import Document as WordDocument
from fastapi import Depends
from fastapi.testclient import TestClient
from PIL import Image, ImageDraw
from sqlalchemy import select
from sqlalchemy.orm import Session, sessionmaker

from app.api.deps import get_current_user
from app.config import get_settings
from app.db.ld_copies import LedgerWorkingCopy  # noqa: F401 -- isolated test metadata
from app.db.models import (
    Book,
    BookApprovalStep,
    BookCategory,
    BookVersion,
    Document,
    Employee,
    User,
)
from app.db.session import get_db
from app.main import create_app
from app.services import perm_service, user_signature_service
from tests.conftest import make_user

_URL = "/api/v1/book-post"


def _docx(text: str) -> bytes:
    document = WordDocument()
    document.add_paragraph(text)
    document.add_paragraph("Please find the monthly roster attached for your review and approval.")
    document.add_paragraph()
    document.add_paragraph("Test Supervisor")
    out = BytesIO()
    document.save(out)
    return out.getvalue()


@pytest.fixture(params=["manager", "correspondent"])
def desk(request, api_db, monkeypatch, tmp_path):
    with monkeypatch.context() as env:
        env.setenv("GSSG_DATA_DIR", str(tmp_path))
        env.setenv("GSSG_INLINE_PDF", "1")
        get_settings.cache_clear()
        try:
            yield _start_desk(api_db, tmp_path, request.param)
        finally:
            get_settings.cache_clear()


def _start_desk(db, root, author_role):
    users = []
    for index, (position, department) in enumerate(
        (
            ("Officer", "Finance"),
            ("Supervisor", "Finance"),
            ("Department Head", "Operations"),
        )
    ):
        employee = Employee(
            id=f"G700{index}",
            name_en=f"Test {position}",
            position=position,
            department=department,
            status="Active",
        )
        db.add(employee)
        db.flush()
        role = "manager" if index else author_role
        user = make_user(db, role=role, email=f"copier{index}@example.test")
        user.employee_id = employee.id
        users.append(user)
    db.add(BookCategory(id="GS", prefix="GS"))
    db.flush()
    book = Book(
        category_id="GS",
        ref_number="1/5/1",
        subject="Official memo",
        approval_state="approved",
        created_by_user_id=users[0].id,
        confidentiality="general",
    )
    source = root / "original.docx"
    original = _docx("Original approved record")
    source.write_bytes(original)
    signed = root / "signed-original.pdf"
    with pymupdf.open() as pdf:
        pdf.new_page().insert_text((20, 20), "Existing signed evidence")
        pdf.save(signed)
    doc = Document(
        template_id="General Book",
        ref_number=book.ref_number,
        submission_id="copy-fixture",
        docx_path=source.name,
    )
    db.add_all([book, doc])
    db.flush()
    version = BookVersion(
        book_id=book.id,
        version_no=1,
        template_id="General Book",
        document_id=doc.id,
        status="approved",
        signed_pdf_path=signed.name,
        signed_by_user_id=users[1].id,
    )
    db.add(version)
    db.flush()
    db.add(
        BookApprovalStep(
            book_id=book.id,
            version_id=version.id,
            step_order=0,
            stage_label="Approve",
            assignee_user_id=users[1].id,
            state="approved",
        )
    )
    db.commit()
    perm_service.set_user_override(db, users[1].id, "books.edit", "deny")
    app = create_app()
    make_session = sessionmaker(bind=db.get_bind(), autoflush=False, expire_on_commit=False)
    app.state.actor_id = users[0].id

    def per_request_db():
        with make_session() as session:
            yield session

    def current_user(session: Annotated[Session, Depends(get_db)]) -> User:
        user = session.get(User, app.state.actor_id)
        assert user is not None
        return user

    app.dependency_overrides[get_db] = per_request_db
    app.dependency_overrides[get_current_user] = current_user
    return TestClient(app), app, users, book, version, original, signed


def test_routed_versions_are_not_official_until_explicit_records_handoff(desk, api_db):
    client, app, users, book, original_version, original, signed = desk
    signed_bytes = signed.read_bytes()

    def acting(index):
        app.state.actor_id = users[index].id

    def call(method, path, expected=200, **kwargs):
        response = client.request(method, path, **kwargs)
        assert response.status_code == expected, response.text[:600]
        return response

    draft = call(
        "POST",
        _URL + "/drafts",
        201,
        json={
            "department": "Finance",
            "kind": "new",
            "recipient_ids": [users[2].id],
            "subject": "Route this memo",
            "body_html": "Please review the attached Book.",
            "book_ids": [book.id],
            "parent_id": None,
            "revision": 0,
        },
    ).json()
    post_id = draft["id"]
    copies = f"{_URL}/copies/{post_id}"
    send = f"{_URL}/drafts/{post_id}/send"
    actions = f"{_URL}/flow/{post_id}/actions"
    routed = call("POST", send, json={"revision": draft["revision"], "permits": []}).json()
    assert routed["reviewer_id"] == users[1].id
    assert call("GET", copies).json()["sources"] == []
    acting(2)
    call("GET", copies, 404)
    acting(1)
    data = call("GET", copies).json()
    assert data["sources"][0]["version_id"] == original_version.id
    forked = call(
        "POST",
        copies,
        201,
        json={
            "book_id": book.id,
            "version_id": original_version.id,
            "post_revision": data["post_revision"],
        },
    ).json()
    copy_id = forked["copies"][0]["id"]
    download = f"{copies}/{copy_id}/versions"
    assert call("GET", download + "/1").content == original
    publish = f"{copies}/{copy_id}/publish"
    unpublished = {"revision": 2, "post_revision": forked["post_revision"]}
    # The supervisor may write only papers they created, and this is the officer's.
    call("POST", publish, 404, json=unpublished)
    acting(0)
    call("POST", publish, 404, json=unpublished)
    acting(1)

    def upload(current, sequence, content):
        return call(
            "POST",
            f"{download}?post_revision={current['post_revision']}&revision={sequence}",
            201,
            files={"file": ("edited.docx", content)},
        ).json()

    updated = upload(forked, 1, _docx("Supervisor's proposed text"))
    # A different device was still looking at the pre-edit copy.
    call("POST", actions, 409, json={"revision": forked["post_revision"], "action": "approve"})
    call(
        "POST",
        actions,
        204,
        json={
            "revision": updated["post_revision"],
            "action": "return",
            "reason": "Correct the total",
        },
    )
    call("GET", download + "/2", 404)
    acting(0)
    returned = call("GET", copies).json()
    final_docx = _docx("Corrected text for fresh official approval")
    corrected = upload(returned, 2, final_docx)
    call("POST", send, json={"revision": corrected["post_revision"], "permits": []})
    acting(1)
    call("POST", f"{_URL}/{post_id}/open")
    current = call("GET", copies).json()
    call("POST", actions, json={"revision": current["post_revision"], "action": "approve"})
    approved = call("GET", copies).json()
    assert not approved["copies"][0]["can_publish"]
    call("POST", publish, 404, json={"revision": 3, "post_revision": approved["post_revision"]})
    api_db.expire_all()
    assert [version.status for version in book.versions] == ["approved"]
    assert signed.read_bytes() == signed_bytes

    acting(2)
    received = call("GET", copies).json()["copies"][0]
    assert [version["number"] for version in received["versions"]] == [3]
    assert received["reviews"] == [] and not received["can_publish"]
    call("GET", download + "/2", 404)
    assert call("GET", download + "/3").content == final_docx
    call("HEAD", download + "/3", 204)
    perm_service.set_user_override(api_db, users[2].id, "books.servicerecords.General Book", "deny")
    call("GET", download + "/3", 404)
    call("HEAD", download + "/3", 404)
    assert call("GET", copies).json()["copies"] == []

    acting(0)
    released = call("GET", copies).json()
    assert [(r["action"], r["copy_revision"]) for r in released["copies"][0]["reviews"]] == [
        ("return", 2),
        ("approve", 3),
        ("release", 3),
    ]
    payload = {"revision": 3, "post_revision": released["post_revision"]}
    result = call("POST", publish, 201, json=payload).json()
    call("POST", publish, 404, json=payload)
    api_db.expire_all()
    prior, revised = book.versions
    assert prior.id == original_version.id and prior.status == "approved"
    assert prior.signed_pdf_path == signed.name and signed.read_bytes() == signed_bytes
    assert revised.id == result["version_id"] and revised.version_no == 2
    assert (
        revised.status == "none" and revised.signed_pdf_path is None and not revised.approval_steps
    )
    output = api_db.get(Document, revised.document_id)
    assert (
        WordDocument(str(Path(output.docx_path))).paragraphs[0].text
        == "Corrected text for fresh official approval"
    )
    assert call("GET", download + "/1").content == original
    assert call("GET", copies).json()["copies"][0]["published_version_id"] == revised.id

    call("POST", f"/api/v1/books/{book.id}/submit", json={"approver_user_id": users[1].id})
    api_db.expire_all()
    assert book.ref_number == "1/5/1"
    assert revised.status == "pending" and revised.approval_steps[0].assignee_user_id == users[1].id
    assert prior.approval_steps[0].state == "approved"
    assert len(list(api_db.scalars(select(BookVersion).where(BookVersion.book_id == book.id)))) == 2

    signature = BytesIO()
    sample = Image.new("RGBA", (120, 60), (0, 0, 0, 0))
    ImageDraw.Draw(sample).line([(12, 42), (29, 18), (47, 39), (106, 22)], fill="black", width=3)
    sample.save(signature, "PNG")
    user_signature_service.save_signature(api_db, users[1], "synthetic.png", signature.getvalue())
    acting(1)
    call("POST", f"/api/v1/books/{book.id}/sign", json={"version_id": revised.id})
    api_db.expire_all()
    assert revised.status == "approved" and revised.signed_by_user_id == users[1].id
    assert revised.signed_pdf_path and revised.signed_pdf_path != prior.signed_pdf_path
    assert (get_settings().data_dir / revised.signed_pdf_path).is_file()
    assert signed.read_bytes() == signed_bytes
