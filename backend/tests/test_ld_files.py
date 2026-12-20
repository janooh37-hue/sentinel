"""Attachment receipts and source guards exercise real routes and database rows."""

import io
import os
import zipfile
from datetime import date
from pathlib import Path
from typing import Annotated

import pymupdf
import pytest
from fastapi import Depends, FastAPI, Request
from fastapi.testclient import TestClient
from openpyxl import Workbook
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.api.deps import get_optional_user
from app.api.errors import install_handlers
from app.api.v1.ld_files import router
from app.config import get_settings
from app.core.clock import utcnow
from app.db.ld_flow import LedgerPostReference
from app.db.models import (
    BookPost,
    LedgerEntry,
    PostAttachment,
    PostDelivery,
    PostView,
    User,
    UserPermission,
)
from app.db.session import get_db
from tests.conftest import make_user

PREFIX = "/api/v1/book-post/files"


@pytest.fixture
def api():
    def actor(request: Request, db: Annotated[Session, Depends(get_db)]) -> User | None:
        uid = request.headers.get("X-Test-Actor")
        return db.get(User, int(uid)) if uid is not None else None

    app = FastAPI()
    install_handlers(app)
    app.dependency_overrides[get_optional_user] = actor
    app.include_router(router, prefix="/api/v1")
    with TestClient(app) as client:
        yield client


def _as(user: User) -> dict[str, str]:
    return {"X-Test-Actor": str(user.id)}


def _post(
    db: Session, sender: User, recipient: User | None, parent: BookPost | None = None
) -> BookPost:
    post = BookPost(
        sender_id=sender.id,
        subject="Synthetic correspondence",
        body_html="",
        body_text="",
        kind="new" if parent is None else "forward",
        parent_id=parent.id if parent else None,
    )
    db.add(post)
    db.flush()
    if recipient is not None:
        post.ref = f"SND-2000-{post.id:05d}"
        db.add(PostDelivery(post_id=post.id, user_id=recipient.id, permits=[]))
    db.commit()
    return post


def _file(db: Session, post: BookPost) -> PostAttachment:
    data = b"Synthetic attachment"
    file = PostAttachment(post_id=post.id, name="letter.docx", size=len(data), data=data)
    db.add(file)
    db.commit()
    return file


def test_forwarded_attachment_events_are_sender_only_and_recall_revokes_source(api, api_db):
    sender = make_user(api_db, email="sender@example.test")
    forwarder = make_user(api_db, email="forwarder@example.test")
    recipient = make_user(api_db, email="recipient@example.test")
    root = _post(api_db, sender, forwarder)
    forwarded = _post(api_db, forwarder, recipient, root)
    attachment = _file(api_db, root)
    base = f"{PREFIX}/{root.id}/{attachment.id}"
    receipts = f"{PREFIX}/{root.id}/events"
    via = {"via": forwarded.id}

    assert api.head(f"{base}/preview", headers=_as(recipient)).status_code == 404
    # Only forwards that existed at cutover inherited the original attachment.
    assert api.head(f"{base}/preview", headers=_as(recipient), params=via).status_code == 404
    api_db.add(
        LedgerPostReference(
            post_id=forwarded.id,
            root_id=root.id,
            ref="COR-2000-00001",
            previous=True,
            historical=True,
        )
    )
    api_db.commit()
    assert api.head(f"{base}/preview", headers=_as(recipient), params=via).status_code == 204
    assert api.get(receipts, headers=_as(sender)).json() == []
    for action in ("preview", "preview", "download"):
        response = api.post(
            f"{base}/event", headers=_as(recipient), params=via, json={"action": action}
        )
        assert response.status_code == 204
    assert api.get(receipts, headers=_as(forwarder)).status_code == 404
    rows = api.get(receipts, headers=_as(sender)).json()
    assert [(row["action"], row["user_id"], row["file_name"]) for row in rows] == [
        (action, recipient.id, "letter.docx") for action in ("download", "preview", "preview")
    ]
    assert api_db.scalar(select(func.count()).select_from(PostView)) == 0
    delivery = api_db.scalar(select(PostDelivery).where(PostDelivery.post_id == root.id))
    assert delivery is not None and delivery.read_at is None
    delivery.revoked_at = utcnow()
    api_db.commit()

    assert api.head(f"{base}/preview", headers=_as(recipient), params=via).status_code == 404
    assert api.post(f"{base}/preview", headers=_as(recipient), params=via).status_code == 404
    assert (
        api.post(
            f"{base}/event", headers=_as(recipient), params=via, json={"action": "preview"}
        ).status_code
        == 404
    )
    assert api.get(receipts, headers=_as(sender)).json() == rows


def test_draft_preview_is_private_and_unavailable_without_the_sandbox(api, api_db, monkeypatch):
    settings = get_settings()
    monkeypatch.setattr(settings, "preview_image", "")
    monkeypatch.setattr(settings, "preview_wsl_distro", "")
    sender = make_user(api_db, email="sender@example.test")
    outsider = make_user(api_db, email="outsider@example.test")
    draft = _post(api_db, sender, None)
    attachment = _file(api_db, draft)
    url = f"{PREFIX}/{draft.id}/{attachment.id}/preview"
    assert api.post(url).status_code == 401
    assert api.post(url, headers=_as(outsider)).status_code == 404
    failed = api.post(url, headers=_as(sender))
    assert (failed.status_code, failed.json()["error"]["code"]) == (503, "PREVIEW_UNAVAILABLE")
    assert api.get(f"{PREFIX}/{draft.id}/events", headers=_as(sender)).json() == []


def test_email_only_users_cannot_derive_foreign_mail(api, api_db, tmp_path: Path, monkeypatch):
    settings = get_settings()
    monkeypatch.setattr(settings, "data_dir", tmp_path)
    monkeypatch.setattr(settings, "preview_image", "")
    monkeypatch.setattr(settings, "preview_wsl_distro", "")
    owner = make_user(api_db, email="owner@example.test")
    other = make_user(api_db, email="other@example.test")
    api_db.add(UserPermission(user_id=owner.id, capability="books.view", effect="deny"))
    entry = LedgerEntry(
        owner_user_id=owner.id,
        entry_date=date(2000, 1, 1),
        direction="incoming",
        channel="email",
        counterparty="Example",
        subject="Synthetic message",
    )
    api_db.add(entry)
    api_db.flush()
    relative = f"ledger_attachments/{entry.id}/letter.docx"
    path = tmp_path / relative
    path.parent.mkdir(parents=True)
    path.write_bytes(b"Synthetic attachment")
    entry.attachment_paths = [relative]
    api_db.commit()

    url = f"{PREFIX}/email/{entry.id}/0/preview"
    assert api.head(url, headers=_as(owner)).status_code == 204
    assert api.head(url, headers=_as(other)).status_code == 404
    assert api.post(url, headers=_as(other)).status_code == 404
    response = api.post(
        f"{PREFIX}/preview",
        headers=_as(owner),
        files={"file": ("letter.docx", b"Synthetic attachment")},
    )
    assert (response.status_code, response.json()["error"]["code"]) == (503, "PREVIEW_UNAVAILABLE")
    entry.deleted_at = utcnow()
    api_db.commit()
    assert api.head(url, headers=_as(owner)).status_code == 404


@pytest.mark.skipif(
    not os.getenv("GSSG_PREVIEW_TEST_IMAGE"), reason="requires the real isolated worker"
)
def test_real_archive_member_print_is_version_bound_and_excludes_hidden_sheets(
    api,
    api_db,
    tmp_path: Path,
    monkeypatch,
):
    settings = get_settings()
    monkeypatch.setattr(settings, "data_dir", tmp_path)
    monkeypatch.setattr(settings, "preview_image", os.environ["GSSG_PREVIEW_TEST_IMAGE"])
    owner = make_user(api_db, email="owner@example.test")
    entry = LedgerEntry(
        owner_user_id=owner.id,
        entry_date=date(2000, 1, 1),
        direction="incoming",
        channel="email",
        counterparty="Example",
        subject="Synthetic archive",
    )
    api_db.add(entry)
    api_db.flush()
    relative = f"ledger_attachments/{entry.id}/attachments.zip"
    original = tmp_path / relative
    original.parent.mkdir(parents=True)
    workbook = Workbook()
    workbook.active["A1"] = "Visible print value"
    hidden = workbook.create_sheet("Hidden")
    hidden.sheet_state = "hidden"
    hidden["A1"] = "The hidden value must never be exported"
    data = io.BytesIO()
    workbook.save(data)
    with zipfile.ZipFile(original, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("../escape.xlsx", data.getvalue())
        archive.writestr("review.xlsx", data.getvalue())
    entry.attachment_paths = [relative]
    api_db.commit()

    url = f"{PREFIX}/email/{entry.id}/0/preview"
    listing = api.post(url, headers=_as(owner)).json()
    [member] = listing["entries"]
    assert member["name"] == "review.xlsx" and member["can_preview"]
    selection = {"member": member["id"], "member_mode": "print"}
    response = api.post(url, headers=_as(owner), data=selection)
    assert response.status_code == 200 and response.headers["X-Preview-Kind"] == "pdf"
    with pymupdf.open(stream=response.content, filetype="pdf") as document:
        visible = "".join(page.get_text() for page in document)
    assert "Visible print value" in visible and "The hidden value" not in visible

    with zipfile.ZipFile(original, "w") as archive:
        archive.writestr("review.xlsx", data.getvalue())
    response = api.post(url, headers=_as(owner), data=selection)
    assert (response.status_code, response.json()["error"]["code"]) == (409, "PREVIEW_CHANGED")
