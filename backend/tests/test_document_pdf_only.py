from __future__ import annotations

from pathlib import Path

import pytest
from sqlalchemy.orm import Session

from app.api.errors import NotFoundError
from app.api.v1.documents import DocumentRead, download_document
from app.db.models import Document, User


def test_pdf_only_document_rejects_docx_download(
    db_session: Session,
    admin_user: User,
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    monkeypatch.setenv("GSSG_DATA_DIR", str(tmp_path))
    from app.config import get_settings

    get_settings.cache_clear()
    row = Document(
        employee_id=None,
        template_id="Inmate Conduct Violations",
        ref_number="NAT-0001",
        docx_path=None,
        pdf_path="book_attachments/1/original-v1.pdf",
        submission_id="submission",
        role="primary",
    )
    db_session.add(row)
    db_session.commit()
    assert DocumentRead.model_validate(row).docx_path is None

    with pytest.raises(NotFoundError) as exc:
        download_document(row.id, db_session, admin_user, "docx", False, None)

    assert exc.value.code == "DOCX_NOT_AVAILABLE"
    get_settings.cache_clear()
