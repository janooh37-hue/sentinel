"""Worker entrypoint. This executable must run inside the preview sandbox."""

import json
import sys
from pathlib import Path

import archives
import documents
from policy import ARCHIVES, MAX_INPUT, MAX_OUTPUT, OFFICE, SHEETS, Rejected, extension

FORMATS = {
    ".svg": ("image", documents.svg),
    ".heic": ("image", documents.heic),
    ".eml": ("text", documents.eml),
    ".msg": ("text", documents.msg),
    ".ics": ("text", documents.calendar_or_contact),
    ".vcf": ("text", documents.calendar_or_contact),
}


def _supports(ext: str, mode: str) -> bool:
    return ext in SHEETS if mode == "print" else ext in OFFICE or ext in FORMATS


def _request() -> tuple[dict, Path]:
    source = sys.stdin.buffer
    raw = source.readline(8192)
    if not raw.endswith(b"\n"):
        raise Rejected("INVALID")
    header = json.loads(raw)
    name, size, mode = header["name"], header["size"], header["mode"]
    if (
        not isinstance(name, str)
        or not name
        or len(name) > 255
        or any(ch in name for ch in "/\\\x00\r\n")
    ):
        raise Rejected("INVALID")
    if type(size) is not int or not 0 < size <= MAX_INPUT:
        raise Rejected("LIMIT")
    if mode not in {"preview", "print"}:
        raise Rejected("UNSUPPORTED")
    for key in ("password", "member_password"):
        password = header.get(key)
        if password is not None and (
            not isinstance(password, str) or len(password) > 256 or "\0" in password
        ):
            raise Rejected("INVALID")
    member, member_mode = header.get("member"), header.get("member_mode")
    if member is not None and (not isinstance(member, str) or len(member) > 80):
        raise Rejected("CHANGED")
    ext = extension(name)
    if ext in ARCHIVES:
        if mode != "preview" or (
            member_mode is not None and (member is None or member_mode not in {"preview", "print"})
        ):
            raise Rejected("UNSUPPORTED")
    elif member is not None or member_mode is not None or not _supports(ext, mode):
        raise Rejected("UNSUPPORTED")
    path = Path("/work") / f"input{ext}"
    with path.open("xb") as output:
        remaining = size
        while remaining:
            chunk = source.read(min(remaining, 64 * 1024))
            if not chunk:
                raise Rejected("INVALID")
            output.write(chunk)
            remaining -= len(chunk)
    if source.read(1):
        raise Rejected("INVALID")
    return header, path


def _archive(request: dict, path: Path) -> tuple[str, bytes]:
    result = archives.preview(path, request["name"], request.get("member"), request.get("password"))
    if not isinstance(result, archives.ExtractedMember):
        return result
    if (mode := request.get("member_mode")) is None:
        return "member", result.data
    ext = extension(result.name)
    if not _supports(ext, mode):
        raise Rejected("UNSUPPORTED")
    member = path.with_name(f"member{ext}")
    member.write_bytes(result.data)
    del result
    return _convert(member, request.get("member_password"))


def _convert(path: Path, password: str | None) -> tuple[str, bytes]:
    if path.suffix in OFFICE | SHEETS:
        return "pdf", documents.office(path, password)
    kind, render = FORMATS[path.suffix]
    return kind, render(path)


def run() -> tuple[str, bytes]:
    request, path = _request()
    if path.suffix in ARCHIVES:
        return _archive(request, path)
    return _convert(path, request.get("password"))


def main() -> None:
    output = sys.stdout.buffer
    try:
        kind, payload = run()
        if not 0 < len(payload) <= MAX_OUTPUT:
            raise Rejected("LIMIT")
        frame = {"kind": kind, "size": len(payload)}
    except Rejected as exc:
        frame, payload = {"error": exc.code}, b""
    except (ImportError, FileNotFoundError):
        frame, payload = {"error": "PREVIEW_UNAVAILABLE"}, b""
    except MemoryError:
        frame, payload = {"error": "PREVIEW_LIMIT"}, b""
    except Exception:
        # Parser diagnostics may contain sensitive paths, text, or password
        # input. Never forward or log them, even for malformed documents.
        frame, payload = {"error": "PREVIEW_INVALID"}, b""
    output.write(json.dumps(frame, separators=(",", ":")).encode("ascii") + b"\n")
    output.write(payload)


if __name__ == "__main__":
    main()
