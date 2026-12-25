"""The server never lets a document it opens reach another machine or file."""

from __future__ import annotations

import base64
import io
from pathlib import Path
from zipfile import ZipFile

import pytest
from docx import Document
from docx.opc.constants import RELATIONSHIP_TYPE as RT
from docx.oxml import parse_xml
from docx.oxml.ns import nsdecls
from PIL import Image

from app.api.errors import AppError
from app.core import word_pdf
from app.core.arabic_rtl import html_to_docx
from app.core.docx_external import docx_problem, require_safe_docx

_TEMPLATES = Path(__file__).resolve().parents[1] / "templates"
_R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
_ATTACHED_TEMPLATE = f"{_R}/attachedTemplate"
_WEB = "http://127.0.0.1:18099/x"


def _saved(tmp_path: Path, *, xml: str = "", rel: tuple[str, str] | None = None) -> Path:
    doc = Document()
    paragraph = doc.add_paragraph("text")
    if rel is not None:
        doc.part.relate_to(rel[1], rel[0], is_external=True)
    if xml:
        paragraph._p.append(parse_xml(xml))
    path = tmp_path / "letter.docx"
    doc.save(str(path))
    return path


def _field(*parts: str) -> str:
    runs = "".join(f"<w:instrText>{part}</w:instrText>" for part in parts)
    return (
        f'<w:r {nsdecls("w")}><w:fldChar w:fldCharType="begin"/>{runs}'
        '<w:fldChar w:fldCharType="end"/></w:r>'
    )


@pytest.mark.parametrize("target", [_WEB, r"file:///\\host\share\x", r"\\host\share\x"])
@pytest.mark.parametrize(
    "kind", [RT.IMAGE, _ATTACHED_TEMPLATE, f"{_R}/oleObject", f"{_R}/subDocument"]
)
def test_linked_resources_are_found(tmp_path: Path, kind: str, target: str) -> None:
    assert docx_problem(_saved(tmp_path, rel=(kind, target))) == "WORD_EXTERNAL_CONTENT"


@pytest.mark.parametrize(
    "xml",
    [
        _field(f' INCLUDEPICTURE "{_WEB}" \\d '),
        _field(" INCLUDE", f'TEXT "{_WEB}"'),
        _field(f'INCLUDEPICTURE"{_WEB}"'),
        _field(f'includepicture\\d "{_WEB}"'),
        f'<w:fldSimple {nsdecls("w")} w:instr="LINK Excel.Sheet.8 x"/>',
        f'<w:r {nsdecls("w")}><w:pict><v:shape xmlns:v="urn:schemas-microsoft-com:vml">'
        f'<v:imagedata src="{_WEB}"/></v:shape></w:pict></w:r>',
        f"<w:altChunk {nsdecls('w')}/>",
    ],
    ids=["field", "split-field", "no-space", "switch", "simple-field", "vml", "alt-chunk"],
)
def test_links_written_in_the_body_are_found(tmp_path: Path, xml: str) -> None:
    assert docx_problem(_saved(tmp_path, xml=xml)) == "WORD_EXTERNAL_CONTENT"


def test_a_picture_cannot_borrow_a_hyperlink_address(tmp_path: Path) -> None:
    doc = Document()
    rel_id = doc.part.relate_to(_WEB, RT.HYPERLINK, is_external=True)
    doc.add_paragraph()._p.append(
        parse_xml(
            f"<w:r {nsdecls('w')}><w:drawing><a:blip xmlns:a="
            f'"http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="{_R}" '
            f'r:link="{rel_id}"/></w:drawing></w:r>'
        )
    )
    path = tmp_path / "borrowed.docx"
    doc.save(str(path))
    assert docx_problem(path) == "WORD_EXTERNAL_CONTENT"


@pytest.mark.parametrize("content", [b"{\\rtf1 }", b"<html></html>", b""])
def test_another_format_named_docx_is_refused(tmp_path: Path, content: bytes) -> None:
    path = tmp_path / "x.docx"
    path.write_bytes(content)
    assert docx_problem(path) == "WORD_FILE_UNREADABLE"


def test_a_clean_package_cannot_vouch_for_the_file_in_front_of_it(tmp_path: Path) -> None:
    clean = _saved(tmp_path)
    assert docx_problem(clean) is None
    linked = tmp_path / "linked"
    linked.mkdir()
    fronts = [b"{\\rtf1 }", b"<html></html>", _saved(linked, rel=(RT.IMAGE, _WEB)).read_bytes()]
    for front in fronts:
        path = tmp_path / "joined.docx"
        path.write_bytes(front + clean.read_bytes())
        assert docx_problem(path) == "WORD_FILE_UNREADABLE"


def test_a_declared_xml_part_is_checked_whatever_its_name_or_encoding(tmp_path: Path) -> None:
    body = f'<?xml version="1.0" encoding="cp037"?><w:document {nsdecls("w")}><w:altChunk/></w:document>'
    source = _saved(tmp_path)
    path = tmp_path / "declared.docx"
    with ZipFile(source) as old, ZipFile(path, "w") as new:
        for name in old.namelist():
            data = old.read(name)
            if name == "[Content_Types].xml":
                override = (
                    b'<Override PartName="/word/other.bin" ContentType="application/vnd.'
                    b'openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'
                )
                data = data.replace(b"</Types>", override)
            new.writestr(name, data)
        new.writestr("word/other.bin", body.encode("cp037"))
    assert docx_problem(path) is not None


@pytest.mark.parametrize(
    "target",
    ["%5C%5Chost%5Cshare%5Cx.dotm", "%255C%255Chost%255Cshare%255Cx.dotm", "%2F%2Fhost/x.dotm"],
)
def test_an_encoded_network_template_is_found(tmp_path: Path, target: str) -> None:
    path = _saved(tmp_path, rel=(_ATTACHED_TEMPLATE, target))
    assert docx_problem(path) == "WORD_EXTERNAL_CONTENT"


def test_an_embedded_font_may_start_with_any_byte(tmp_path: Path) -> None:
    path = _with_part(tmp_path, "word/fonts/font1.odttf", b"<\x81\x02 scrambled")
    assert docx_problem(path) is None


def _with_part(tmp_path: Path, name: str, content: bytes) -> Path:
    path = _saved(tmp_path)
    with ZipFile(path, "a") as archive:
        archive.writestr(name, content)
    return path


@pytest.mark.parametrize("blanks", [0, 64, 200_000])
@pytest.mark.parametrize("encoding", ["utf-8", "utf-16"])
def test_a_document_part_cannot_hide_behind_another_name(
    tmp_path: Path, blanks: int, encoding: str
) -> None:
    body = f"<w:document {nsdecls('w')}><w:altChunk/></w:document>"
    content = (" " * blanks + body).encode(encoding)
    assert (
        docx_problem(_with_part(tmp_path, "word/document.bin", content)) == "WORD_EXTERNAL_CONTENT"
    )


_DOCTYPE = (
    '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" '
    '"http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">'
)
_SVG = '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">'


@pytest.mark.parametrize(
    ("svg", "external"),
    [
        (f'{_DOCTYPE}{_SVG}<rect fill="url(#a)"/><use xlink:href="#a"/></svg>', False),
        (f'{_SVG}<image href="data:image/png;base64,AA=="/></svg>', False),
        (f'{_SVG}<rect fill="url( #a)" style="fill:url( \'data:,x\')"/></svg>', False),
        (f"{_SVG}<rect style=\"fill:url( '{_WEB}')\"/></svg>", True),
        (f'{_SVG}<image xlink:href="{_WEB}"/></svg>', True),
        (f'{_SVG}<rect style="fill:url({_WEB})"/></svg>', True),
        (f'{_SVG}<style>@import "{_WEB}";</style></svg>', True),
        (f'<!DOCTYPE svg [<!ENTITY e SYSTEM "{_WEB}">]>{_SVG}&e;</svg>', True),
    ],
    ids=["doctype", "embedded", "spaced", "spaced-url", "image", "style", "import", "entity"],
)
def test_svg_pictures_may_not_load_anything(tmp_path: Path, svg: str, external: bool) -> None:
    path = _with_part(tmp_path, "word/media/image1.svg", svg.encode())
    assert docx_problem(path) == ("WORD_EXTERNAL_CONTENT" if external else None)


def test_a_picture_may_credit_the_page_it_came_from(tmp_path: Path) -> None:
    # What Word saves for Insert > Online Pictures: the picture itself is embedded.
    doc = Document()
    picture = io.BytesIO()
    Image.new("RGB", (4, 4)).save(picture, "PNG")
    picture.seek(0)
    doc.add_picture(picture)
    rel_id = doc.part.relate_to(_WEB, RT.HYPERLINK, is_external=True)
    blip = next(doc.element.iter("{http://schemas.openxmlformats.org/drawingml/2006/main}blip"))
    blip.append(
        parse_xml(
            "<a1611:picAttrSrcUrl xmlns:a1611="
            f'"http://schemas.microsoft.com/office/drawing/2016/11/main" xmlns:r="{_R}" '
            f'r:id="{rel_id}"/>'
        )
    )
    path = tmp_path / "credited.docx"
    doc.save(str(path))
    assert docx_problem(path) is None

    blip.set(f"{{{_R}}}link", rel_id)
    doc.save(str(path))
    assert docx_problem(path) == "WORD_EXTERNAL_CONTENT"


def test_ordinary_documents_are_accepted(tmp_path: Path) -> None:
    html = f'<p>نص <a href="{_WEB}">link</a></p>'
    doc = Document()
    html_to_docx(html, doc.add_paragraph())
    picture = io.BytesIO()
    Image.new("RGB", (4, 4)).save(picture, "PNG")
    picture.seek(0)
    doc.add_picture(picture)
    # Word records where the author's own template lives.
    doc.part._settings_part.relate_to(
        r"file:///C:\Users\a\Templates\Normal.dotm", _ATTACHED_TEMPLATE, is_external=True
    )
    doc.add_paragraph()._p.append(parse_xml(_field(" PAGE ")))
    path = tmp_path / "ordinary.docx"
    doc.save(str(path))
    assert docx_problem(path) is None


def test_every_shipped_template_is_accepted() -> None:
    templates = sorted(_TEMPLATES.glob("*.docx"))
    assert templates
    assert [t.name for t in templates if docx_problem(t)] == []


def test_word_is_never_started_for_a_linked_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    opened: list[object] = []
    monkeypatch.setattr(word_pdf.sys, "platform", "win32")
    monkeypatch.setattr(word_pdf, "_word", lambda: opened.append(1))
    path = _saved(tmp_path, rel=(RT.IMAGE, _WEB))

    assert word_pdf.convert(path) is None
    assert opened == []
    with pytest.raises(AppError) as caught:
        require_safe_docx(path)
    assert (caught.value.code, caught.value.http_status) == ("WORD_EXTERNAL_CONTENT", 422)


def test_editor_images_must_carry_their_own_bytes(tmp_path: Path) -> None:
    private = tmp_path / "private.png"
    Image.new("RGB", (7, 5), (1, 2, 3)).save(private)
    data = f"data:image/png;base64,{base64.b64encode(private.read_bytes()).decode()}"

    def media(src: str) -> int:
        doc = Document()
        html_to_docx(f'<p>x <img src="{src}" width="20"></p>', doc.add_paragraph())
        path = tmp_path / "out.docx"
        doc.save(str(path))
        with ZipFile(path) as archive:
            return sum(name.startswith("word/media/") for name in archive.namelist())

    assert media(data) == 1
    assert media(str(private)) == 0
    assert media(private.as_uri()) == 0
