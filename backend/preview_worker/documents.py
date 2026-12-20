"""Static renderers for formats that cannot be safely rendered by the browser."""

import email.policy
import re
import subprocess
import time
import warnings
import zipfile
from email.parser import BytesParser
from html.parser import HTMLParser
from pathlib import Path

from policy import MAX_OUTPUT, MAX_PIXELS, MAX_TEXT, OLE, Rejected

OOXML = {".docx": "word/document.xml", ".pptx": "ppt/presentation.xml", ".xlsx": "xl/workbook.xml"}
ODF = {
    ".odt": b"application/vnd.oasis.opendocument.text",
    ".ods": b"application/vnd.oasis.opendocument.spreadsheet",
}
LEGACY = {".doc": ("WordDocument",), ".ppt": ("PowerPoint Document",), ".xls": ("Workbook", "Book")}
WORKSPACE = Path("/work")


def _office_type(path: Path) -> bool:
    """Check the declared container and return a known encryption flag."""
    ext = path.suffix
    with path.open("rb") as handle:
        first = handle.read(16)
    if first.startswith(OLE):
        from olefile import OleFileIO

        with OleFileIO(path) as ole:
            if ext in OOXML and ole.exists("EncryptedPackage") and ole.exists("EncryptionInfo"):
                return True
            if ext in LEGACY and any(ole.exists(stream) for stream in LEGACY[ext]):
                return False
        raise Rejected("INVALID")
    if ext == ".rtf" and first.lstrip().startswith(b"{\\rtf"):
        return False
    # Some authentic early BIFF workbooks predate the OLE container.
    if ext == ".xls" and first.startswith((b"\x09\x08", b"\x09\x04", b"\x09\x02", b"\x09\x00")):
        return False
    if ext not in OOXML and ext not in ODF:
        raise Rejected("INVALID")
    with zipfile.ZipFile(path) as package:
        entries = package.infolist()
        if len(entries) > 4096 or sum(i.file_size for i in entries) > 128 * 1024 * 1024:
            raise Rejected("LIMIT")
        names = {i.filename for i in entries}
        if len(names) != len(entries):
            raise Rejected("INVALID")
        if ext in OOXML and {"[Content_Types].xml", OOXML[ext]} <= names:
            return False
        if ext in ODF and {"mimetype", "content.xml", "META-INF/manifest.xml"} <= names:
            with package.open("mimetype") as stream:
                if stream.read(128) != ODF[ext]:
                    raise Rejected("INVALID")
            with package.open("META-INF/manifest.xml") as stream:
                manifest = stream.read(1024 * 1024 + 1)
            if len(manifest) > 1024 * 1024:
                raise Rejected("LIMIT")
            return b"encryption-data" in manifest
    raise Rejected("INVALID")


def _office_family(ext: str) -> tuple[str, str]:
    if ext in {".ppt", ".pptx"}:
        return "com.sun.star.presentation.PresentationDocument", "impress_pdf_Export"
    if ext in {".xls", ".xlsx", ".ods"}:
        return "com.sun.star.sheet.SpreadsheetDocument", "calc_pdf_Export"
    return "com.sun.star.text.TextDocument", "writer_pdf_Export"


def office(path: Path, password: str | None) -> bytes:
    import uno
    import unohelper
    from com.sun.star.beans import PropertyValue
    from com.sun.star.document.MacroExecMode import NEVER_EXECUTE
    from com.sun.star.document.UpdateDocMode import NO_UPDATE
    from com.sun.star.task import XInteractionHandler
    from com.sun.star.uno import Exception as UnoException

    def prop(key, value):
        item = PropertyValue()
        item.Name, item.Value = key, value
        return item

    class RejectInteractions(unohelper.Base, XInteractionHandler):
        locked = False

        def handle(self, request):
            if "PasswordRequest" in str(type(request.getRequest())):
                self.locked = True
            for option in request.getContinuations():
                abort = option.queryInterface(
                    uno.getTypeByName("com.sun.star.task.XInteractionAbort")
                )
                if abort is not None:
                    abort.select()
                    return

    encrypted = _office_type(path)
    if encrypted and not password:
        raise Rejected("LOCKED")
    profile = WORKSPACE / "profile"
    user = profile / "user"
    user.mkdir(parents=True)
    # Belt and suspenders for import filters that defer to profile preferences.
    (user / "registrymodifications.xcu").write_text(
        '<?xml version="1.0"?>'
        '<oor:items xmlns:oor="http://openoffice.org/2001/registry">'
        '<item oor:path="/org.openoffice.Office.Common/Security/Scripting">'
        '<prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>3</value></prop>'
        '<prop oor:name="DisableMacrosExecution" oor:op="fuse"><value>true</value></prop>'
        "</item></oor:items>",
        encoding="utf-8",
    )
    address = "pipe,name=ledgerpreview;urp;StarOffice.ComponentContext"
    family, output_filter = _office_family(path.suffix)
    target = WORKSPACE / "output.pdf"
    with subprocess.Popen(
        [
            "/usr/bin/soffice",
            f"-env:UserInstallation={profile.as_uri()}",
            "--headless",
            "--nologo",
            "--nodefault",
            "--nofirststartwizard",
            "--norestore",
            f"--accept={address}",
        ],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    ) as office_process:
        try:
            context = uno.getComponentContext()
            resolver = context.ServiceManager.createInstanceWithContext(
                "com.sun.star.bridge.UnoUrlResolver", context
            )
            endpoint = None
            deadline = time.monotonic() + 8
            while office_process.poll() is None and time.monotonic() < deadline:
                try:
                    endpoint = resolver.resolve(f"uno:{address}")
                    break
                except UnoException:
                    time.sleep(0.05)
            if endpoint is None:
                raise Rejected("UNAVAILABLE")
            desktop = endpoint.ServiceManager.createInstanceWithContext(
                "com.sun.star.frame.Desktop", endpoint
            )
            interaction = RejectInteractions()
            options = [
                prop("Hidden", True),
                prop("ReadOnly", True),
                prop("MacroExecutionMode", NEVER_EXECUTE),
                prop("UpdateDocMode", NO_UPDATE),
                prop("InteractionHandler", interaction),
            ]
            if password:
                options.append(prop("Password", password))
            try:
                document = desktop.loadComponentFromURL(path.as_uri(), "_blank", 0, tuple(options))
            except UnoException as exc:
                raise Rejected("LOCKED" if encrypted or interaction.locked else "INVALID") from exc
            if document is None:
                raise Rejected("LOCKED" if encrypted or interaction.locked else "INVALID")
            try:
                if not document.supportsService(family):
                    raise Rejected("INVALID")
                if output_filter == "calc_pdf_Export":
                    document.enableAutomaticCalculation(False)
                    if not any(sheet.IsVisible for sheet in document.Sheets):
                        raise Rejected("INVALID")
                # A normal Calc print export excludes hidden sheets. Never use
                # SinglePageSheets, which deliberately includes hidden sheets.
                filter_data = tuple(
                    prop(key, False)
                    for key in (
                        "SinglePageSheets",
                        "ExportHiddenSlides",
                        "ExportNotes",
                        "ExportNotesPages",
                        "ExportOnlyNotesPages",
                        "ExportFormFields",
                        "ExportBookmarks",
                    )
                )
                document.storeToURL(
                    target.as_uri(),
                    (
                        prop("FilterName", output_filter),
                        prop("Overwrite", True),
                        prop(
                            "FilterData", uno.Any("[]com.sun.star.beans.PropertyValue", filter_data)
                        ),
                    ),
                )
            except UnoException as exc:
                raise Rejected("INVALID") from exc
            finally:
                document.dispose()
        finally:
            if office_process.poll() is None:
                office_process.terminate()
                try:
                    office_process.wait(timeout=1)
                except subprocess.TimeoutExpired:
                    office_process.kill()
    return _bytes(target)


def _bytes(path: Path) -> bytes:
    if path.stat().st_size > MAX_OUTPUT:
        raise Rejected("LIMIT")
    return path.read_bytes()


def svg(path: Path) -> bytes:
    from defusedxml import ElementTree

    root = ElementTree.parse(path, forbid_dtd=True).getroot()
    if root.tag not in ("svg", "{http://www.w3.org/2000/svg}svg"):
        raise Rejected("INVALID")
    for node in root.iter():
        if node.tag.rsplit("}", 1)[-1] in {"script", "foreignObject"}:
            raise Rejected("INVALID")
    target = WORKSPACE / "output.png"
    # stdin gives librsvg no base URL, so external file references cannot resolve.
    with path.open("rb") as source:
        status = subprocess.run(
            [
                "/usr/bin/rsvg-convert",
                "--keep-aspect-ratio",
                "--width=4096",
                "--height=4096",
                "--output",
                str(target),
            ],
            stdin=source,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=False,
        ).returncode
    if status:
        raise Rejected("INVALID")
    return _bytes(target)


def heic(path: Path) -> bytes:
    from PIL import Image, ImageOps
    from pillow_heif import register_heif_opener

    register_heif_opener()
    Image.MAX_IMAGE_PIXELS = MAX_PIXELS
    target = WORKSPACE / "output.png"
    with warnings.catch_warnings():
        warnings.simplefilter("error", Image.DecompressionBombWarning)
        try:
            with Image.open(path, formats=("HEIF",)) as image:
                if image.width * image.height > MAX_PIXELS:
                    raise Rejected("LIMIT")
                rendered = ImageOps.exif_transpose(image)
                rendered.info.clear()
                rendered.save(target, format="PNG")
        except (Image.DecompressionBombWarning, Image.DecompressionBombError) as exc:
            raise Rejected("LIMIT") from exc
    return _bytes(target)


class HTMLText(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.parts: list[str] = []
        self.hidden = 0

    def handle_starttag(self, tag, attrs):
        if tag in {"script", "style", "head"}:
            self.hidden += 1
        elif tag in {"p", "br", "div", "li", "tr", "blockquote"} and not self.hidden:
            self.parts.append("\n")

    def handle_endtag(self, tag):
        if self.hidden and tag in {"script", "style", "head"}:
            self.hidden -= 1

    def handle_data(self, data):
        if not self.hidden:
            self.parts.append(data)


def _html_text(data: str | bytes) -> str:
    parser = HTMLText()
    parser.feed(data.decode("utf-8", errors="replace") if isinstance(data, bytes) else data)
    parser.close()
    return "".join(parser.parts)


def _line(value) -> str:
    return " ".join(str(value or "").split())[:4096]


def _mail_text(headers, body: str, attachments) -> bytes:
    lines = [f"{key}: {_line(value)}" for key, value in headers if value]
    names = [_line(name) for name in attachments if name][:100]
    if names:
        lines.append("Attachments:")
        lines.extend(f" - {name}" for name in names)
    return _encode("\n".join(lines) + "\n\n" + body)


def eml(path: Path) -> bytes:
    with path.open("rb") as source:
        message = BytesParser(policy=email.policy.default).parse(source)
    if not any(message.get(key) for key in ("From", "To", "Subject", "Date", "MIME-Version")):
        raise Rejected("INVALID")
    part = message.get_body(preferencelist=("plain", "html"))
    body = part.get_content() if part is not None else ""
    if not isinstance(body, str):
        raise Rejected("INVALID")
    if part is not None and part.get_content_type() == "text/html":
        body = _html_text(body)
    headers = [(key, message.get(key)) for key in ("From", "To", "Cc", "Date", "Subject")]
    return _mail_text(headers, body, (part.get_filename() for part in message.iter_attachments()))


def msg(path: Path) -> bytes:
    from extract_msg import openMsg
    from extract_msg.exceptions import InvalidFileFormatError

    try:
        with openMsg(path, delayAttachments=True) as message:
            body = getattr(message, "body", None) or _html_text(
                getattr(message, "htmlBody", None) or ""
            )
            headers = [
                (key, getattr(message, attr, None))
                for key, attr in (
                    ("From", "sender"),
                    ("To", "to"),
                    ("Cc", "cc"),
                    ("Date", "date"),
                    ("Subject", "subject"),
                )
            ]
            return _mail_text(
                headers,
                body,
                (
                    getattr(att, "longFilename", None)
                    or getattr(att, "shortFilename", None)
                    or getattr(att, "name", None)
                    for att in message.attachments
                ),
            )
    except InvalidFileFormatError as exc:
        raise Rejected("INVALID") from exc


def _encode(text: str) -> bytes:
    # Strip controls that can interfere with adjacent UI. Preserve intentional
    # language direction inside the original body and normal line/tab breaks.
    text = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]", "", text)
    encoded = text.encode("utf-8", errors="replace")
    if len(encoded) > MAX_TEXT:
        raise Rejected("LIMIT")
    if not encoded.strip():
        raise Rejected("INVALID")
    return encoded


def calendar_or_contact(path: Path) -> bytes:
    import vobject

    fields = {
        "VEVENT": ("summary", "dtstart", "dtend", "location", "organizer", "description", "status"),
        "VTODO": ("summary", "dtstart", "due", "description", "status"),
        "VJOURNAL": ("summary", "dtstart", "description"),
        "VCARD": ("fn", "n", "org", "title", "email", "tel", "adr", "url", "note"),
    }
    if path.stat().st_size > MAX_TEXT:
        raise Rejected("LIMIT")
    result = []
    with path.open(encoding="utf-8-sig") as stream:
        for document in vobject.readComponents(stream, transform=False):
            if document.name == "VCALENDAR" and path.suffix == ".ics":
                blocks = (child for child in document.components() if child.name in fields)
            elif document.name == "VCARD" and path.suffix == ".vcf":
                blocks = (document,)
            else:
                raise Rejected("INVALID")
            for block in blocks:
                if len(result) >= 100:
                    raise Rejected("LIMIT")
                lines = [block.name]
                for key in fields[block.name]:
                    lines.extend(
                        f"{key.upper()}: {_line(component.value)}"
                        for component in block.contents.get(key, ())
                    )
                result.append("\n".join(lines))
    return _encode("\n\n".join(result))
