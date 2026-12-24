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
from typing import Literal
from urllib.parse import unquote, urlsplit
from zipfile import BadZipFile, ZipFile, ZipInfo
from zlib import error as ZlibError

from lxml import etree

from app.api.errors import AppError

Problem = Literal["WORD_EXTERNAL_CONTENT", "WORD_FILE_UNREADABLE"]

_MESSAGES: dict[Problem, str] = {
    "WORD_EXTERNAL_CONTENT": (
        "This Word file loads linked content from another location. Embed or remove linked "
        "pictures and files, replace a template stored on a network with Normal, save in "
        "Word, then try again."
    ),
    "WORD_FILE_UNREADABLE": (
        "The server cannot read this Word file. Remove its password if it has one, save it "
        "again as a Word document (.docx), then try again."
    ),
}
_CONTENT_TYPES = "[content_types].xml"
_MAX_XML = 200 * 1024 * 1024
_R_NAMESPACES = (
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
    "http://purl.oclc.org/ooxml/officeDocument/relationships",
)
_HYPERLINK_TYPES = frozenset(f"{ns}/hyperlink" for ns in _R_NAMESPACES)
_TEMPLATE_TYPES = frozenset(f"{ns}/attachedTemplate" for ns in _R_NAMESPACES)
# picAttrSrcUrl credits the web page of an embedded "Online Pictures" image.
_HYPERLINK_TAGS = frozenset(
    {"hyperlink", "hlinkClick", "hlinkHover", "hlinkMouseOver", "picAttrSrcUrl"}
)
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
_SVG_REMOTE = re.compile(r"""url\(\s*+['"]?+\s*+(?!#|data:)|@import""", re.IGNORECASE)


class _LinkedSvgError(Exception):
    pass


def _declared_xml(archive: ZipFile) -> tuple[set[str], tuple[str, ...]]:
    """The part names and the extensions the package declares as XML."""
    names: set[str] = set()
    extensions: set[str] = set()
    listing = next(m for m in archive.infolist() if m.filename.lower() == _CONTENT_TYPES)
    if listing.file_size > _MAX_XML:
        raise ValueError("too much XML")
    parser = etree.XMLParser(resolve_entities=False, no_network=True)
    for node in etree.fromstring(archive.read(listing), parser=parser).iter(etree.Element):
        if not node.get("ContentType", "").strip().lower().endswith("xml"):
            continue
        if part := node.get("PartName"):
            names.add(unquote(part).lstrip("/").lower())
        if extension := node.get("Extension"):
            extensions.add(f".{extension.lower()}")
    return names, tuple(extensions)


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
        raise _LinkedSvgError
    for node in root.iter(etree.Element):
        tag = etree.QName(node).localname
        for attr, value in node.attrib.items():
            if etree.QName(attr).localname in ("href", "src"):
                if tag != "a" and not value.strip().startswith(("#", "data:")):
                    raise _LinkedSvgError
            elif _SVG_REMOTE.search(value):
                raise _LinkedSvgError
        if tag == "style" and _SVG_REMOTE.search("".join(node.itertext())):
            raise _LinkedSvgError


def _xml_parts(archive: ZipFile) -> Iterator[tuple[str, etree._Element]]:
    declared, extensions = _declared_xml(archive)
    seen: set[str] = set()
    total = 0
    for member in archive.infolist():
        name = member.filename.lower()
        if name in seen:
            raise ValueError("duplicate part")
        seen.add(name)
        if member.is_dir():
            continue
        # A part's name alone does not decide its type.
        named_xml = name.endswith((".xml", ".rels", ".vml"))
        if (
            not named_xml
            and name not in declared
            and not name.endswith(extensions)
            # An embedded font is scrambled and can start with "<" by chance.
            and (name.endswith(".odttf") or not _starts_like_xml(archive, member))
        ):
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


def _decoded(target: str) -> str:
    """``target`` with every layer of %-escapes removed (``%5C`` hides ``\\``)."""
    while (plain := unquote(target)) != target:
        target = plain
    return target.strip()


def _hyperlink_ids(rels: etree._Element) -> set[str] | None:
    """Ids of the part's web links; ``None`` if anything else is external."""
    links: set[str] = set()
    for rel in rels.iter("{*}Relationship"):
        target = _decoded(rel.get("Target", ""))
        kind = rel.get("Type", "")
        if rel.get("TargetMode", "").strip().lower() == "external":
            if kind in _HYPERLINK_TYPES:
                links.add(rel.get("Id", ""))
            elif kind not in _TEMPLATE_TYPES or not _LOCAL_TEMPLATE.match(target):
                return None
        elif target.startswith(("//", "\\")) or urlsplit(target).scheme:
            return None
    return links


def _is_remote_field(parts: list[str]) -> bool:
    # The field name may run straight into its argument: INCLUDEPICTURE"http://…".
    name = re.match(r"\W*([A-Za-z]+)", "".join(parts))
    return name is not None and name[1].upper() in _REMOTE_FIELDS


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


def _links_out(archive: ZipFile) -> bool:
    parts = dict(_xml_parts(archive))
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


def docx_problem(path: Path) -> Problem | None:
    """Why the server's Word must not open ``path``, or ``None`` if it may."""
    try:
        # ZipFile accepts a package appended to another file, such as an RTF
        # document. Word goes by the first bytes and would open that instead.
        with path.open("rb") as stream:
            if stream.read(4) != b"PK\x03\x04":
                return "WORD_FILE_UNREADABLE"
        with ZipFile(path) as archive:
            if min(m.header_offset for m in archive.infolist()) != 0:
                return "WORD_FILE_UNREADABLE"
            return "WORD_EXTERNAL_CONTENT" if _links_out(archive) else None
    except _LinkedSvgError:
        return "WORD_EXTERNAL_CONTENT"
    except (
        BadZipFile,
        ZlibError,
        etree.XMLSyntaxError,
        EOFError,
        NotImplementedError,
        RuntimeError,
        StopIteration,
        ValueError,
    ):
        return "WORD_FILE_UNREADABLE"


def require_safe_docx(path: Path) -> None:
    if problem := docx_problem(path):
        raise AppError(problem, _MESSAGES[problem], http_status=422)
