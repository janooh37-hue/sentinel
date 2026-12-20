"""Run against an explicitly provisioned, dedicated preview distro or test image."""

import os
import sys
from io import BytesIO

import pymupdf
import pytest
from docx import Document

from app.config import get_settings
from app.services.ld_files import PreviewOptions, render


@pytest.mark.skipif(
    not os.getenv(
        "GSSG_PREVIEW_TEST_DISTRO" if sys.platform == "win32" else "GSSG_PREVIEW_TEST_IMAGE"
    ),
    reason="requires an isolated Ledger preview worker",
)
def test_office_worker_renders_document_text(monkeypatch):
    settings = get_settings()
    if sys.platform == "win32":
        monkeypatch.setattr(settings, "preview_wsl_distro", os.environ["GSSG_PREVIEW_TEST_DISTRO"])
    else:
        monkeypatch.setattr(settings, "preview_image", os.environ["GSSG_PREVIEW_TEST_IMAGE"])
    document = Document()
    document.add_paragraph("Ledger preview smoke")
    source = BytesIO()
    document.save(source)
    result = render("preview.docx", source.tell(), source.getvalue, PreviewOptions())
    assert result.kind == "pdf"
    with pymupdf.open(stream=result.body, filetype="pdf") as pdf:
        assert "Ledger preview smoke" in pdf[0].get_text()
