"""Find content in a Word file that would make Word connect to another machine.

The server's Word opens files people edited. A linked picture, a remote
template or an include field makes Word fetch that address itself, from inside
the office network and, for a ``\\\\host\\share`` path, with the server's login.
"""

from __future__ import annotations

import posixpath
import re
from collections.abc import Iterator
from pathlib import Path
from urllib.parse import urlsplit
from zipfile import BadZipFile, ZipFile, ZipInfo
from zlib import error as ZlibError

from lxml import etree

from app.api.errors import AppError

_MAX_XML = 200 * 1024 * 1024
_R_NAMESPACES = (
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
    "http://purl.oclc.org/ooxml/officeDocument/relationships",
)
_HYPERLINK_TYPES = frozenset(f"{ns}/hyperlink" for ns in _R_NAMESPACES)
_TEMPLATE_TYPES = frozenset(f"{ns}/attachedTemplate" for ns in _R_NAMESPACES)
_HYPERLINK_TAGS = frozenset({"hyperlink", "hlinkClick", "hlinkHover", "hlinkMouseOver"})
# Word records the author's own template path; a drive path names no other host.
_LOCAL_TEMPLATE = re.compile(r"(?:file:///)?[A-Za-z]:[\\/](?![\\/])|[^\\/:]+$")
_VML = "urn:schemas-microsoft-com:vml"
_OFFICE_HREF = "{urn:schemas-microsoft-com:office:office}href"
_REMOTE_FIELDS = frozenset(
    {
        "DATABASE",
        "DDE",
        "DDEAUTO",
        "IMPORT",
        "INCLUDE",
        "INCLUDEPICTURE",
        "INCLUDETEXT",
        "LINK",
        "RD",
    }
)
_XML_STARTS = (b"<", b"\xef\xbb\xbf", b"\xff\xfe", b"\xfe\xff")
_BLANKS = b" \t\r\n\x00"  # NUL: the other half of a UTF-16 blank or "<"
_SVG_ROOT = "{http://www.w3.org/2000/svg}svg"
_SVG_REMOTE = re.compile(r"""url\(\s*['"]?\s*(?!['"#]|data:)|@import""", re.IGNORECASE)


def _starts_like_xml(archive: ZipFile, member: ZipInfo) -> bool:
    with archive.open(member) as stream:
        for chunk in iter(lambda: stream.read(64 * 1024), b""):
            if text := chunk.lstrip(_BLANKS):
                return text.startswith(_XML_STARTS)
    return False


def _check_svg(root: etree._Element) -> None:
    """An SVG picture may carry the standard DOCTYPE, but may load nothing."""
    dtd = root.getroottree().docinfo.internalDTD
    if dtd is not None and any(True for _ in dtd.iterentities()):
        raise ValueError("entity declaration")
    for node in root.iter(etree.Element):
        tag = etree.QName(node).localname
        for attr, value in node.attrib.items():
            if etree.QName(attr).localname in ("href", "src"):
                if tag != "a" and not value.strip().startswith(("#", "data:")):
                    raise ValueError("linked SVG content")
            elif _SVG_REMOTE.search(value):
                raise ValueError("linked SVG content")
        if tag == "style" and _SVG_REMOTE.search("".join(node.itertext())):
            raise ValueError("linked SVG content")


def _xml_parts(archive: ZipFile) -> Iterator[tuple[str, etree._Element]]:
    seen: set[str] = set()
    total = 0
    for member in archive.infolist():
        name = member.filename.lower()
        if name in seen:
            raise ValueError("duplicate part")
        seen.add(name)
        if member.is_dir():
            continue
        # A part's name does not decide its type, so look at its content.
        named_xml = name.endswith((".xml", ".rels", ".vml"))
        if not named_xml and not _starts_like_xml(archive, member):
            continue
        total += member.file_size
        if total > _MAX_XML:
            raise ValueError("too much XML")
        parser = etree.XMLParser(resolve_entities=False, no_network=True)
        root = etree.fromstring(archive.read(member), parser=parser)
        if not named_xml and root.tag == _SVG_ROOT:
            _check_svg(root)
            continue
        if root.getroottree().docinfo.doctype:
            raise ValueError("document type declaration")
        yield name, root


def _hyperlink_ids(rels: etree._Element) -> set[str] | None:
    """Ids of the part's web links; ``None`` if anything else is external."""
    links: set[str] = set()
    for rel in rels.iter("{*}Relationship"):
        target = rel.get("Target", "").strip()
        kind = rel.get("Type", "")
        if rel.get("TargetMode", "").lower() == "external":
            if kind in _HYPERLINK_TYPES:
                links.add(rel.get("Id", ""))
            elif kind not in _TEMPLATE_TYPES or not _LOCAL_TEMPLATE.match(target):
                return None
        elif target.startswith(("//", "\\")) or urlsplit(target).scheme:
            return None
    return links


def _is_remote_field(parts: list[str]) -> bool:
    words = "".join(parts).split(None, 1)
    return bool(words) and words[0].upper() in _REMOTE_FIELDS


def _part_is_external(root: etree._Element, links: set[str]) -> bool:
    fields: list[list[str]] = []
    for node in root.iter(etree.Element):
        tag = etree.QName(node)
        name = tag.localname
        if name in ("altChunk", "connectString"):
            return True
        if tag.namespace == _VML and (
            node.get("src") or (name in ("imagedata", "fill", "stroke") and node.get(_OFFICE_HREF))
        ):
            return True
        if name not in _HYPERLINK_TAGS and any(
            value in links and etree.QName(attr).namespace in _R_NAMESPACES
            for attr, value in node.attrib.items()
        ):
            return True
        if name == "fldSimple":
            if _is_remote_field([v for k, v in node.attrib.items() if k.endswith("}instr")]):
                return True
        elif name == "fldChar":
            kind = next((v for k, v in node.attrib.items() if k.endswith("}fldCharType")), "")
            if kind == "begin":
                fields.append([])
            elif kind == "end" and fields and _is_remote_field(fields.pop()):
                return True
        elif name == "instrText" and node.text:
            if not fields:
                fields.append([])
            fields[-1].append(node.text)
    return any(_is_remote_field(field) for field in fields)


def has_external_content(path: Path) -> bool:
    """Whether Word could connect elsewhere on opening ``path``. A file that is
    not a readable Word package counts: Word would open it as another format."""
    try:
        with ZipFile(path) as archive:
            parts = dict(_xml_parts(archive))
        if "[content_types].xml" not in parts:
            return True
        links: dict[str, set[str]] = {}
        for name, root in parts.items():
            if name.endswith(".rels"):
                ids = _hyperlink_ids(root)
                if ids is None:
                    return True
                folder, rels_file = posixpath.split(name)
                owner = posixpath.join(posixpath.dirname(folder), rels_file.removesuffix(".rels"))
                links[owner] = ids
        return any(_part_is_external(root, links.get(name, set())) for name, root in parts.items())
    except (
        BadZipFile,
        ZlibError,
        etree.XMLSyntaxError,
        EOFError,
        NotImplementedError,
        RuntimeError,
        ValueError,
    ):
        return True


def require_no_external_content(path: Path) -> None:
    if has_external_content(path):
        raise AppError(
            "WORD_EXTERNAL_CONTENT",
            "This Word file loads linked content from another location. "
            "Embed or remove linked pictures and files, save in Word, then try again.",
            http_status=422,
        )
