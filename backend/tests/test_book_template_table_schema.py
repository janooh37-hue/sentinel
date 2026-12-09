"""Unsafe template names must be rejected by the deletion service."""

import pytest

from app.api.errors import AppError
from app.services import book_template_service as svc


def test_delete_traversal_rejected(tmp_path, monkeypatch):
    monkeypatch.setattr(svc, "templates_dir", lambda: tmp_path)
    with pytest.raises(AppError) as exc_info:
        svc.delete_template("../evil.docx")
    assert exc_info.value.http_status == 422
    assert exc_info.value.code == "TEMPLATE_BAD_NAME"
