"""Archive listing and single-entry reads; no archive path is ever extracted."""

import ctypes as c
import gzip
import hashlib
import json
import os
import stat
import unicodedata
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path

from policy import MAX_INPUT, MEMBERS, ZIP, Rejected, extension, verify_member

ENTRY_LIMIT = 250
TOTAL_LIMIT = 128 * 1024 * 1024
BLOCK = 64 * 1024


@dataclass(frozen=True, slots=True)
class ExtractedMember:
    name: str
    data: bytes


def _checked_size(size: int) -> None:
    if not 0 < size <= MAX_INPUT:
        raise Rejected("LIMIT")


def _archive_error(lib, handle, password: str | None) -> None:
    message = (lib.archive_error_string(handle) or b"").lower()
    if any(word in message for word in (b"passphrase", b"password", b"encrypt")):
        if password and any(word in message for word in (b"unsupported", b"not supported")):
            raise Rejected("UNSUPPORTED")
        raise Rejected("LOCKED")
    raise Rejected("INVALID")


def _signature(path: Path, name: str) -> tuple[str, str]:
    ext = extension(name)
    with path.open("rb") as source:
        prefix = source.read(8)
    if ext == ".zip" and prefix.startswith(ZIP):
        return "zip", "none"
    if ext == ".7z" and prefix.startswith(b"7z\xbc\xaf'\x1c"):
        return "7zip", "none"
    if ext == ".rar":
        if prefix.startswith(b"Rar!\x1a\x07\x00"):
            return "rar", "none"
        if prefix == b"Rar!\x1a\x07\x01\x00":
            return "rar5", "none"
    if ext == ".tar":
        return "tar", "none"
    if ext in {".tgz", ".gz"} and prefix.startswith(b"\x1f\x8b\x08"):
        return ("tar" if ext == ".tgz" or name.lower().endswith(".tar.gz") else "raw"), "gzip"
    raise Rejected("INVALID")


def _libarchive():
    lib = c.CDLL("libarchive.so.13")
    ptr, string = c.c_void_p, c.c_char_p
    declarations = {
        "archive_read_new": (ptr, []),
        "archive_read_free": (c.c_int, [ptr]),
        "archive_read_set_format": (c.c_int, [ptr, c.c_int]),
        "archive_read_append_filter": (c.c_int, [ptr, c.c_int]),
        "archive_read_add_passphrase": (c.c_int, [ptr, string]),
        "archive_read_open_filename": (c.c_int, [ptr, string, c.c_size_t]),
        "archive_read_next_header": (c.c_int, [ptr, c.POINTER(ptr)]),
        "archive_read_data": (c.c_ssize_t, [ptr, ptr, c.c_size_t]),
        "archive_error_string": (string, [ptr]),
        "archive_entry_pathname_utf8": (string, [ptr]),
        "archive_entry_filetype": (c.c_uint, [ptr]),
        "archive_entry_hardlink": (string, [ptr]),
        "archive_entry_symlink": (string, [ptr]),
        "archive_entry_size": (c.c_int64, [ptr]),
    }
    for name, (result, args) in declarations.items():
        fn = getattr(lib, name)
        fn.restype, fn.argtypes = result, args
    return lib


# libarchive's public archive.h format ids. Set, rather than auto-detect,
# so a mislabeled file cannot select unrelated parsers or external filters.
_FORMAT = {"tar": 0x30000, "zip": 0x50000, "rar": 0xD0000, "7zip": 0xE0000, "rar5": 0x100000}
_FILTER = {"none": 0, "gzip": 1}


@contextmanager
def _open(path: Path, fmt: str, flt: str, password: str | None):
    lib = _libarchive()
    handle = lib.archive_read_new()
    if not handle:
        raise Rejected("UNAVAILABLE")
    try:
        if lib.archive_read_set_format(handle, _FORMAT[fmt]) or (
            flt != "none" and lib.archive_read_append_filter(handle, _FILTER[flt])
        ):
            raise Rejected("UNAVAILABLE")
        if password and lib.archive_read_add_passphrase(handle, password.encode("utf-8")):
            raise Rejected("LOCKED")
        if lib.archive_read_open_filename(handle, os.fsencode(path), BLOCK):
            _archive_error(lib, handle, password)
        yield lib, handle
    finally:
        lib.archive_read_free(handle)


def _name(raw: bytes | None) -> str | None:
    if not raw or len(raw) > 1024:
        return None
    try:
        name = raw.decode("utf-8")
    except UnicodeDecodeError:
        return None
    if (
        "\\" in name
        or ":" in name
        or any(part in {"", ".", ".."} or part.endswith((".", " ")) for part in name.split("/"))
        or any(unicodedata.category(ch) in {"Cc", "Cf"} for ch in name)
    ):
        return None
    return name


def _entry(token: str, name: str, size: int) -> dict[str, str | int | bool]:
    return {
        "id": token,
        "name": name,
        "size": size,
        "can_preview": 0 < size <= MAX_INPUT and extension(name) in MEMBERS,
    }


def _listing(entries: list[dict[str, str | int | bool]], truncated: bool):
    return "archive", json.dumps(
        {"kind": "archive", "entries": entries, "truncated": truncated},
        ensure_ascii=False,
        separators=(",", ":"),
    ).encode("utf-8")


def _regular(lib, handle, size: int, password: str | None) -> bytes:
    _checked_size(size)
    buf = c.create_string_buffer(BLOCK)
    result = bytearray()
    while (n := lib.archive_read_data(handle, buf, BLOCK)) > 0:
        if len(result) + n > size:
            raise Rejected("LIMIT")
        result.extend(memoryview(buf).cast("B")[:n])
    if n < 0:
        _archive_error(lib, handle, password)
    if len(result) != size:
        raise Rejected("INVALID")
    return bytes(result)


def _gzip(path: Path, name: str, version: str, selected: int | None):
    if selected not in (None, 0):
        raise Rejected("CHANGED")
    with path.open("rb") as source:
        header = source.read(65536 + 2048)
    pos = 10
    if header[3] & 4:  # FEXTRA precedes the optional original filename
        pos += 2 + int.from_bytes(header[pos : pos + 2], "little")
    end = header.find(b"\0", pos, pos + 1025) if header[3] & 8 else -1
    raw_name = header[pos:end].decode("latin-1").encode("utf-8") if end >= 0 else None
    display = _name(raw_name) or _name(name[:-3].encode("utf-8"))
    if display is None:
        raise Rejected("INVALID")
    if selected is not None and extension(display) not in MEMBERS:
        raise Rejected("UNSUPPORTED")
    size = 0
    result = bytearray() if selected is not None else None
    try:
        with gzip.open(path, "rb") as source:
            while chunk := source.read(BLOCK):
                size += len(chunk)
                _checked_size(size)
                if result is not None:
                    result.extend(chunk)
    except (OSError, EOFError) as exc:
        raise Rejected("INVALID") from exc
    if result is None:
        return _listing([_entry(f"{version}.0", display, size)], False)
    data = bytes(result)
    verify_member(display, data)
    return ExtractedMember(display, data)


def preview(path: Path, name: str, member: str | None, password: str | None):
    with path.open("rb") as source:
        version = hashlib.file_digest(source, "sha256").hexdigest()
    selected = None
    if member is not None:
        prefix, _, index = member.partition(".")
        if prefix != version or not index.isascii() or not index.isdecimal() or len(index) > 3:
            raise Rejected("CHANGED")
        selected = int(index)
        if not 0 <= selected < ENTRY_LIMIT:
            raise Rejected("CHANGED")
    fmt, flt = _signature(path, name)
    if fmt == "raw":
        return _gzip(path, name, version, selected)

    total = 0
    entries: list[dict[str, str | int | bool]] = []
    with _open(path, fmt, flt, password) as (lib, handle):
        entry = c.c_void_p()
        for index in range(ENTRY_LIMIT + 1):
            status = lib.archive_read_next_header(handle, c.byref(entry))
            if status == 1:  # ARCHIVE_EOF
                break
            if status != 0:
                _archive_error(lib, handle, password)
            size = lib.archive_entry_size(entry)
            total += max(size, 0)
            if index == ENTRY_LIMIT or total > TOTAL_LIMIT:
                if selected is not None:
                    raise Rejected("LIMIT")
                return _listing(entries, True)
            display = _name(lib.archive_entry_pathname_utf8(entry))
            if (
                display is None
                or lib.archive_entry_filetype(entry) != stat.S_IFREG
                or lib.archive_entry_hardlink(entry)
                or lib.archive_entry_symlink(entry)
            ):
                if selected == index:
                    raise Rejected("INVALID")
                continue
            if selected == index:
                if extension(display) not in MEMBERS:
                    raise Rejected("UNSUPPORTED")
                data = _regular(lib, handle, size, password)
                verify_member(display, data)
                return ExtractedMember(display, data)
            if selected is None:
                entries.append(_entry(f"{version}.{index}", display, max(0, size)))
    if selected is not None:
        raise Rejected("CHANGED")
    return _listing(entries, False)
