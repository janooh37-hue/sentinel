"""Save DOCX packages without compressing the same embedded fonts every time.

The General Book master embeds 4.4 MB of fonts. A generated paper is saved once
per rendering and stamping step, and python-docx deflates every part on each
save, which took longer than the rendering itself. Large unchanged parts reuse
their earlier compressed bytes; the resulting file is byte-for-byte the same.

Importing this module installs the writer for every ``Document.save``.
"""

from __future__ import annotations

import threading
import time
import zlib
from collections import OrderedDict
from hashlib import sha256
from typing import Any
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

from docx.opc.phys_pkg import _ZipPkgWriter

_MIN_BYTES = 256 * 1024
_MAX_PARTS = 16

_deflated: OrderedDict[bytes, bytes] = OrderedDict()
_lock = threading.Lock()


class _Precompressed:
    """Stands in for zipfile's compressor for one part written in one call."""

    def __init__(self, deflated: bytes) -> None:
        self._deflated = deflated

    def compress(self, _data: bytes) -> bytes:
        return self._deflated

    def flush(self) -> bytes:
        return b""


def _deflate(blob: bytes) -> bytes:
    key = sha256(blob).digest()
    with _lock:
        cached = _deflated.get(key)
        if cached is not None:
            _deflated.move_to_end(key)
            return cached
    # The same settings zipfile uses for ZIP_DEFLATED at its default level.
    compressor = zlib.compressobj(zlib.Z_DEFAULT_COMPRESSION, zlib.DEFLATED, -15)
    deflated = compressor.compress(blob) + compressor.flush()
    with _lock:
        _deflated[key] = deflated
        if len(_deflated) > _MAX_PARTS:
            _deflated.popitem(last=False)
    return deflated


def _write(self: Any, pack_uri: Any, blob: bytes) -> None:
    archive: ZipFile = self._zipf
    if len(blob) < _MIN_BYTES or not pack_uri.membername.endswith(".odttf"):
        archive.writestr(pack_uri.membername, blob)
        return
    # Build the entry the way ``writestr`` does, so its metadata is unchanged too.
    info = _entry(pack_uri.membername, len(blob))
    with archive.open(info, "w") as part:
        if not hasattr(part, "_compressor"):  # a future zipfile: compress normally
            part.write(blob)
            return
        part._compressor = _Precompressed(_deflate(blob))
        part.write(blob)


def _entry(name: str, size: int) -> ZipInfo:
    info = ZipInfo(name, date_time=time.localtime(time.time())[:6])
    info.compress_type = ZIP_DEFLATED
    info.external_attr = 0o600 << 16
    info.file_size = size
    return info


_ZipPkgWriter.write = _write  # type: ignore[method-assign]
