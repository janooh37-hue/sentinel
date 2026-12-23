"""Saving through the font cache must produce the file python-docx would have."""

from __future__ import annotations

import zipfile
from io import BytesIO

from docx import Document

from app.config import get_settings
from app.core import _docx_package

_MASTER = "GSSG-GS_300-003_General_Book.docx"


def _parts(data: bytes) -> list[tuple[str, int, int, int, int, bytes]]:
    with zipfile.ZipFile(BytesIO(data)) as archive:
        assert archive.testzip() is None
        return [
            (i.filename, i.compress_type, i.CRC, i.compress_size, i.external_attr, archive.read(i))
            for i in archive.infolist()
        ]


def _save(path) -> bytes:
    out = BytesIO()
    Document(str(path)).save(out)
    return out.getvalue()


def test_cached_fonts_save_the_same_package(monkeypatch) -> None:
    master = get_settings().templates_dir / _MASTER
    _docx_package._deflated.clear()
    first, repeated = _parts(_save(master)), _parts(_save(master))
    assert len(_docx_package._deflated) == 3  # the embedded fonts, compressed once

    monkeypatch.setattr(
        _docx_package._ZipPkgWriter,
        "write",
        lambda self, uri, blob: self._zipf.writestr(uri.membername, blob),
    )
    assert first == repeated == _parts(_save(master))
