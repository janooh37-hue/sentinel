"""Bounds shared by the parsers inside the disposable worker only."""

from pathlib import PurePath

MAX_INPUT = 25 * 1024 * 1024
MAX_OUTPUT = 32 * 1024 * 1024
MAX_TEXT = 2 * 1024 * 1024
MAX_PIXELS = 20_000_000
OFFICE = {".doc", ".docx", ".ppt", ".pptx", ".odt", ".rtf"}
SHEETS = {".xls", ".xlsx", ".ods"}
ARCHIVES = {".zip", ".7z", ".rar", ".tar", ".gz", ".tgz"}
TEXT = {".txt", ".csv", ".md", ".html", ".htm", ".xml", ".json", ".eml", ".ics", ".vcf"}
IMAGES = {".jpeg", ".jpg", ".png", ".gif", ".webp", ".bmp", ".svg", ".heic"}
MEMBERS = OFFICE | SHEETS | TEXT | IMAGES | {".pdf", ".msg"}
OLE = b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"
ZIP = (b"PK\x03\x04", b"PK\x05\x06", b"PK\x07\x08")


class Rejected(Exception):
    def __init__(self, code: str) -> None:
        self.code = f"PREVIEW_{code}"
        super().__init__(self.code)


def extension(name: str) -> str:
    return PurePath(name).suffix.lower()


def verify_member(name: str, data: bytes) -> None:
    """Check signatures before returning extractable bytes to the viewer."""
    ext = extension(name)
    if not data or data.startswith((b"MZ", b"\x7fELF", b"#!", b"\0asm")):
        raise Rejected("INVALID")
    signatures = {
        ".pdf": (b"%PDF-",),
        ".jpg": (b"\xff\xd8\xff",),
        ".jpeg": (b"\xff\xd8\xff",),
        ".png": (b"\x89PNG\r\n\x1a\n",),
        ".gif": (b"GIF87a", b"GIF89a"),
        ".bmp": (b"BM",),
        ".doc": (OLE,),
        ".xls": (OLE, b"\x09\x08", b"\x09\x04", b"\x09\x02", b"\x09\x00"),
        ".ppt": (OLE,),
        ".msg": (OLE,),
        ".docx": (*ZIP, OLE),
        ".xlsx": (*ZIP, OLE),
        ".pptx": (*ZIP, OLE),
        ".odt": ZIP,
        ".ods": ZIP,
    }
    if ext in signatures and not data.startswith(signatures[ext]):
        raise Rejected("INVALID")
    if ext == ".webp" and not (data.startswith(b"RIFF") and data[8:12] == b"WEBP"):
        raise Rejected("INVALID")
    if ext == ".heic" and data[4:8] != b"ftyp":
        raise Rejected("INVALID")
    if ext in TEXT and b"\x00" in data[:4096] and not data.startswith((b"\xff\xfe", b"\xfe\xff")):
        raise Rejected("INVALID")
