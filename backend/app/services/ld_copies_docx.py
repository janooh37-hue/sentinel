"""Validate Office packages before a proposal can reach the official Word worker."""

from io import BytesIO
from typing import BinaryIO
from urllib.parse import urlsplit
from zipfile import BadZipFile, ZipFile
from zlib import error as ZlibError

from docx import Document as WordDocument
from docx.opc.part import XmlPart
from docx.oxml.ns import qn
from lxml import etree

from app.api.errors import ConflictError, ValidationFailedError
from app.core.signature_layout import parse_marker_descr

DOCX_MEDIA = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
MAX_DOCX = 20 * 1024 * 1024
_MAX_EXPANDED = 80 * 1024 * 1024
_MAX_MEMBERS = 1024
_CONTENT_TYPES = "[Content_Types].xml"
_MAIN_PART = "word/document.xml"
_WORD_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
_STRICT_WORD_NS = "http://purl.oclc.org/ooxml/wordprocessingml/main"
_REL_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
_PACKAGE_REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships"
_BLOCKED_PARTS = frozenset({"embeddings", "activex", "webextensions", "_xmlsignatures"})
_BLOCKED_TYPES = ("macroenabled", "vbaproject", "oleobject", "activex", "webextension")
_ALLOWED_FIELDS = frozenset(
    [
        "AUTHOR",
        "CREATEDATE",
        "DATE",
        "DOCPROPERTY",
        "DOCVARIABLE",
        "EQ",
        "FILENAME",
        "IF",
        "LASTSAVEDBY",
        "MERGEFIELD",
        "NUMCHARS",
        "NUMPAGES",
        "NUMWORDS",
        "PAGE",
        "PAGEREF",
        "PRINTDATE",
        "REF",
        "SAVEDATE",
        "SECTION",
        "SECTIONPAGES",
        "SEQ",
        "STYLEREF",
        "SUBJECT",
        "TIME",
        "TITLE",
        "TOC",
    ]
)


def _bad_docx() -> ValidationFailedError:
    return ValidationFailedError(
        "LEDGER_COPY_BAD_DOCX",
        "Choose a valid Word document without external resources, embedded files or signatures.",
    )


def _too_big() -> ValidationFailedError:
    return ValidationFailedError("LEDGER_COPY_FILE_SIZE", "Choose a DOCX file up to 20 MB.")


def _allowed_field(parts: list[str]) -> None:
    words = "".join(parts).split(None, 1)
    if words and words[0].upper() not in _ALLOWED_FIELDS:
        raise _bad_docx()


def _inspect_xml(name: str, raw: bytes) -> bool:
    root = etree.fromstring(raw, parser=etree.XMLParser(resolve_entities=False, no_network=True))
    if root.getroottree().docinfo.doctype:
        raise _bad_docx()
    if name == _MAIN_PART and root.tag not in (
        f"{{{_WORD_NS}}}document",
        f"{{{_STRICT_WORD_NS}}}document",
    ):
        raise _bad_docx()
    if name == _CONTENT_TYPES:
        if not any(
            node.get("PartName") == "/" + _MAIN_PART
            and node.get("ContentType") == DOCX_MEDIA + ".main+xml"
            for node in root
        ):
            raise _bad_docx()
        if any(
            label in node.get("ContentType", "").lower()
            for node in root
            for label in _BLOCKED_TYPES
        ):
            raise _bad_docx()
    if name.endswith(".rels"):
        for rel in root.iter(f"{{{_PACKAGE_REL_NS}}}Relationship"):
            target = rel.get("Target", "")
            url = urlsplit(target)
            if rel.get("TargetMode", "").lower() == "external":
                # Word does not dereference ordinary hyperlinks during conversion.
                if not rel.get("Type", "").endswith("/hyperlink") or url.scheme not in (
                    "https",
                    "http",
                    "mailto",
                ):
                    raise _bad_docx()
            elif url.scheme or url.netloc or "\\" in target:
                raise _bad_docx()
        return False

    has_signature = False
    fields: list[list[str] | None] = []
    for node in root.iter(etree.Element):
        tag = etree.QName(node)
        if tag.localname == "docPr" and parse_marker_descr(node.get("descr")) is not None:
            has_signature = True
        if tag.namespace not in (_WORD_NS, _STRICT_WORD_NS):
            continue
        ns = f"{{{tag.namespace}}}"
        if tag.localname == "fldSimple":
            _allowed_field([node.get(ns + "instr", "")])
        elif tag.localname == "fldChar":
            kind = node.get(ns + "fldCharType")
            if kind == "begin":
                fields.append([])
            elif fields and kind in ("separate", "end"):
                instruction = fields.pop()
                if instruction is not None:
                    _allowed_field(instruction)
                if kind == "separate":
                    fields.append(None)
        elif tag.localname in ("instrText", "delInstrText") and node.text:
            if fields and (instruction := fields[-1]) is not None:
                instruction.append(node.text)
            elif node.text.strip():
                raise _bad_docx()
        elif tag.localname in ("object", "altChunk"):
            raise _bad_docx()
    for instruction in fields:
        if instruction is not None:
            _allowed_field(instruction)
    return has_signature


def _inspect(data: bytes) -> bool:
    if not data:
        raise _bad_docx()
    if len(data) > MAX_DOCX:
        raise _too_big()
    try:
        with ZipFile(BytesIO(data)) as archive:
            members = archive.infolist()
            if len(members) > _MAX_MEMBERS or sum(m.file_size for m in members) > _MAX_EXPANDED:
                raise _too_big()
            if not {_CONTENT_TYPES, _MAIN_PART, "_rels/.rels"}.issubset(archive.namelist()):
                raise _bad_docx()
            seen: set[str] = set()
            signature = False
            for member in members:
                name = member.orig_filename.lower()
                parts = name.rstrip("/").split("/")
                if (
                    name in seen
                    or "\\" in name
                    or ":" in name
                    or any(part in {"", ".", ".."} for part in parts)
                    or any(ord(char) < 32 for char in name)
                    or not _BLOCKED_PARTS.isdisjoint(parts)
                    or parts[-1].startswith("vba")
                    or member.flag_bits & 1
                ):
                    raise _bad_docx()
                seen.add(name)
                if name.endswith((".xml", ".rels", ".vml")):
                    signature |= _inspect_xml(member.filename, archive.read(member))
                elif not member.is_dir():
                    # Validate CRCs on media without retaining its expanded bytes.
                    with archive.open(member) as stream:
                        for _ in iter(lambda: stream.read(64 * 1024), b""):
                            pass
            return signature
    except (
        BadZipFile,
        etree.XMLSyntaxError,
        OSError,
        RuntimeError,
        ValueError,
        EOFError,
        ZlibError,
    ) as exc:
        raise _bad_docx() from exc


def uploaded_docx(stream: BinaryIO, filename: str) -> bytes:
    if not filename.lower().endswith(".docx"):
        raise _bad_docx()
    data = stream.read(MAX_DOCX + 1)
    if _inspect(data):
        raise _bad_docx()
    return data


def unsigned_source(stream: BinaryIO, *, manager_sig_embedded: bool) -> bytes:
    """Fork the unsigned primary artifact, never a signed rendition/history path.

    Auto-embedded signatures are stripped from the new copy together with their
    image relationships. Old unmarked auto-signatures cannot be detached safely.
    """
    data = stream.read(MAX_DOCX + 1)
    if not _inspect(data) and not manager_sig_embedded:
        return data
    document = WordDocument(BytesIO(data))
    manager_removed = False
    signature_images: set[bytes] = set()
    for part in document.part.package.parts:
        if not isinstance(part, XmlPart):
            continue
        touched: set[str] = set()
        for marker in list(part.element.iter(qn("wp:docPr"))):
            value = parse_marker_descr(marker.get("descr"))
            drawing = next(marker.iterancestors(qn("w:drawing")), None)
            if value is None or drawing is None:
                continue
            manager_removed |= value[0] in ("manager", "branch_manager")
            touched.update(
                rel
                for node in drawing.iter()
                for attr, rel in node.attrib.items()
                if attr.startswith(f"{{{_REL_NS}}}")
            )
            drawing.getparent().remove(drawing)
        if touched:
            retained = {
                rel
                for node in part.element.iter()
                for attr, rel in node.attrib.items()
                if attr.startswith(f"{{{_REL_NS}}}")
            }
            # If another drawing references the same image, it cannot be
            # distinguished from an unmarked copy of the protected signature.
            if not touched.isdisjoint(retained):
                raise _unavailable_signature()
            for rid in touched:
                relation = part.rels.pop(rid, None)
                if relation is not None and not relation.is_external:
                    target = relation.target_part
                    if target.content_type.startswith("image/"):
                        signature_images.add(target.blob)
    # Relationship IDs are local to each XML part. A header or footer can
    # retain the same image via another ID, or even a second media part.
    if signature_images and any(
        part.content_type.startswith("image/") and part.blob in signature_images
        for part in document.part.package.parts
    ):
        raise _unavailable_signature()
    if manager_sig_embedded and not manager_removed:
        raise _unavailable_signature()
    out = BytesIO()
    document.save(out)
    sanitized = out.getvalue()
    if _inspect(sanitized):
        raise _unavailable_signature()
    return sanitized


def _unavailable_signature() -> ConflictError:
    return ConflictError(
        "LEDGER_COPY_SOURCE_SIGNATURE_UNSAFE",
        "A working copy cannot be prepared without exposing the existing signature.",
    )
