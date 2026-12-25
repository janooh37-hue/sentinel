"""Put rendered library copies on the right letterhead, never the source."""

import re
from copy import deepcopy
from io import BytesIO
from pathlib import Path
from typing import Any

from docx import Document
from docx.oxml.ns import qn
from docx.shared import Mm

# python-docx's image identity, not a trust decision. A saved letter can have
# the old logo but a new footer, or the reverse, so inspect them independently.
_OLD_WORDMARK = "60212c649d10d75a2ffccb3f619889a4227dff90"


def _copy_artwork(source: Any, target: Any) -> list[Any]:
    """Use the destination package's relationships, not the master's rIds."""
    root = deepcopy(source.element)
    prefix = qn("r:id").removesuffix("id")  # Pictures use r:embed, links r:id.
    for node in root.iter():
        for name, rel_id in node.attrib.items():
            if not name.startswith(prefix) or rel_id not in source.rels:
                continue
            rel = source.rels[rel_id]
            if rel.is_external:
                local_id = target.relate_to(rel.target_ref, rel.reltype, is_external=True)
            else:
                local_id, _ = target.get_or_add_image(BytesIO(rel.target_part.blob))
            node.set(name, local_id)
    return list(root)


def _contact_offsets(footer: Any) -> dict[tuple[str, str], Any]:
    offsets = {}
    for anchor in footer.element.iter(qn("wp:anchor")):
        props = anchor.find(qn("wp:docPr"))
        if props is None or props.get("name") not in {
            "PROTECT location",
            "PROTECT email",
            "PROTECT site",
        }:
            continue
        name = props.get("name")
        # The location is left anchored and Word centers the email. Move
        # the website with the right edge so it cannot cover the email.
        for axis in ("V", "H") if name == "PROTECT site" else ("V",):
            position = anchor.find(qn(f"wp:position{axis}"))
            if position is not None and position.get("relativeFrom") == "page":
                offset = position.find(qn("wp:posOffset"))
                if offset is not None:
                    offsets[name, axis] = offset
    return offsets


def _fit_footer(doc: Any, section: Any, ref: Any, master: Any) -> Any:
    """Keep page-relative contacts the same distance from the bottom on linked paper."""
    source = doc.part.related_parts[ref.rId]
    delta = {
        "V": (section.page_height or master.page_height) - master.page_height,
        "H": (section.page_width or master.page_width) - master.page_width,
    }
    expected = {
        key: str(int(node.text) + delta[key[1]])
        for key, node in _contact_offsets(master.footer.part).items()
    }
    offsets = _contact_offsets(source)
    if all(node.text == expected.get(key, node.text) for key, node in offsets.items()):
        return ref

    # An inherited footer, or an explicit reference shared with another
    # section, must not be moved on preceding pages. Keep all custom content
    # and its relationship IDs in the same package.
    copy, rid = doc.part.add_footer_part()
    copy.element[:] = deepcopy(list(source.element))
    for rel in source.rels.values():
        target = rel.target_ref if rel.is_external else rel.target_part
        copy.rels.add_relationship(rel.reltype, target, rel.rId, rel.is_external)
    for key, node in _contact_offsets(copy).items():
        if key in expected:
            node.text = expected[key]
    if ref.getparent() is section._sectPr:
        old_id = ref.rId
        ref.rId = rid
        if not any(r.rId == old_id for r in doc.element.iter(qn("w:footerReference"))):
            doc.part.drop_rel(old_id)
        return ref
    return section._sectPr.add_footerReference(ref.type_, rid)


_SUBMITTER = re.compile(r"\{\{\s*submitter_g\s*\}\}")
_OLD_CONTACT = re.compile(r"(?i:(?:info@|www\.)gss-group\.net)|" + _SUBMITTER.pattern)


def _has_footer_content(block: Any) -> bool:
    return any(t.text and t.text.strip() for t in block.iter(qn("w:t"))) or any(
        block.find(".//" + qn(tag)) is not None
        for tag in ("w:drawing", "w:pict", "w:object", "w:fldChar", "w:fldSimple", "w:sdt")
    )


def _strip_old_footer(part: Any) -> None:
    """Remove the legacy contact row and rule, not the operator's other footer blocks."""
    root = part.element
    rel_prefix = qn("r:id").removesuffix("id")

    def references() -> set[str]:
        return {
            value
            for node in root.iter()
            for key, value in node.attrib.items()
            if key.startswith(rel_prefix)
        }

    old_refs = references()
    contact_rows = {
        row
        for table in root.findall(qn("w:tbl"))
        for row in table.findall(qn("w:tr"))
        if "gss-group.net" in "".join(t.text or "" for t in row.iter(qn("w:t"))).lower()
    }
    for paragraph in list(root.iter(qn("w:p"))):
        for run in paragraph.findall(qn("w:r")):
            drawing = run.find(".//" + qn("wp:docPr"))
            if drawing is None:
                continue
            name = drawing.get("name")
            if name == "Graphic 1" and run.find(f".//{qn('a:srgbClr')}[@val='B92027']") is not None:
                paragraph.remove(run)
            elif name in {
                "Textbox 11",
                "Textbox 12",
                "Textbox 13",
                "Image 7",
                "Image 8",
                "Image 9",
            }:
                row = next(paragraph.iterancestors(qn("w:tr")), None)
                if row is not None and row in contact_rows:
                    paragraph.remove(run)

        # Some saved copies flatten the contacts into ordinary, split text
        # runs. Delete just those spans, keeping adjacent wording and styles.
        nodes = list(paragraph.iter(qn("w:t")))
        text = "".join(t.text or "" for t in nodes)
        for match in reversed(list(_OLD_CONTACT.finditer(text))):
            start = 0
            for node in nodes:
                value = node.text or ""
                end = start + len(value)
                if start < match.end() and end > match.start():
                    node.text = (
                        value[: max(0, match.start() - start)] + value[match.end() - start :]
                    )
                start = end
        if paragraph.getparent() is root and not _has_footer_content(paragraph):
            root.remove(paragraph)

    for row in contact_rows:
        if not _has_footer_content(row):
            table = row.getparent()
            table.remove(row)
            if table.find(qn("w:tr")) is None:
                root.remove(table)

    for rid in old_refs - references():
        part.drop_rel(rid)


def _old_header_runs(part: Any) -> list[Any]:
    runs = []
    for paragraph in part.element.findall(qn("w:p")):
        for run in paragraph.findall(qn("w:r")):
            if run.find(".//" + qn("w:txbxContent")) is not None:
                continue  # Both the modern and fallback reference/date text boxes.
            extent = run.find(".//" + qn("wp:extent"))
            if extent is None or int(extent.get("cx")) < Mm(50):
                continue
            if run.find(f".//{qn('a:srgbClr')}[@val='B92027']") is not None or any(
                getattr(part.related_parts.get(blip.get(qn("r:embed"))), "sha1", None)
                == _OLD_WORDMARK
                for blip in run.iter(qn("a:blip"))
            ):
                runs.append(run)
    return runs


def refresh_book_stationery(doc: Any, *, master_path: Path) -> None:
    """Run before Jinja so the new footer receives the current submitter."""
    master = None
    protected_headers: set[str] = set()
    protected_footers: dict[str, Any] = {}
    refreshed_footers: set[str] = set()
    even_pages = doc.settings.odd_and_even_pages_header_footer
    for section in doc.sections:
        for ref in (*section._sectPr.headerReference_lst, *section._sectPr.footerReference_lst):
            part = doc.part.related_parts[ref.get(qn("r:id"))]
            header = ref.tag == qn("w:headerReference")
            kind = ref.get(qn("w:type"))
            if header:
                protected_headers.discard(kind)
                current_logo = any(
                    n.get("name") == "PROTECT logo" for n in part.element.iter(qn("wp:docPr"))
                )
                if current_logo:
                    protected_headers.add(kind)
                runs = _old_header_runs(part)
                if not runs:
                    continue
            else:
                protected_footers.pop(kind, None)
                refreshed_footers.discard(kind)
                if any(n.get("name") == "PROTECT email" for n in part.element.iter(qn("wp:docPr"))):
                    protected_footers[kind] = ref
                    continue
                text = "".join(t.text or "" for t in part.element.iter(qn("w:t")))
                if "gss-group.net" not in text.lower() or not _SUBMITTER.search(text):
                    continue
            if master is None:
                master = Document(str(master_path)).sections[0]
            if header:
                removed = {b.get(qn("r:embed")) for r in runs for b in r.iter(qn("a:blip"))}
                for run in runs:
                    run.getparent().remove(run)
                for image in removed - {
                    b.get(qn("r:embed")) for b in part.element.iter(qn("a:blip"))
                }:
                    if image is not None:
                        part.drop_rel(image)
                if not current_logo:
                    part.element.extend(_copy_artwork(master.header.part, part))
                    protected_headers.add(kind)
            else:
                _strip_old_footer(part)
                artwork = _copy_artwork(master.footer.part, part)
                if len(part.element):
                    # The anchored strip occupies no flow height in Word. Keep
                    # retained notes above it, not behind the contact icons.
                    spacing = artwork[0].find(f"{qn('w:pPr')}/{qn('w:spacing')}")
                    spacing.set(qn("w:line"), str(Mm(13).twips))
                part.element.extend(artwork)
                refreshed_footers.add(kind)
                protected_footers[kind] = ref

        # Headers and footers inherit by type, but page margins never inherit.
        active = {"default"}
        if section.different_first_page_header_footer:
            active.add("first")
        if even_pages:
            active.add("even")
        footer_types = protected_footers.keys() & active
        has_header = not protected_headers.isdisjoint(active)
        if not has_header and not footer_types:
            continue
        if master is None:
            master = Document(str(master_path)).sections[0]
        for kind in footer_types:
            protected_footers[kind] = _fit_footer(doc, section, protected_footers[kind], master)
        if not refreshed_footers.isdisjoint(active):
            section.footer_distance = master.footer_distance
        if footer_types and (section.bottom_margin or 0) < Mm(26):
            section.bottom_margin = Mm(26)
        if (
            has_header
            and master.top_margin is not None
            and (section.top_margin or 0) < master.top_margin
        ):
            section.top_margin = master.top_margin


def _is_house_block(block: Any) -> bool:
    """A block of the PROTECT letterhead, not something an operator added.

    The house drawings are taken out first, so text typed in the paragraph that
    anchors them is still there to keep.
    """
    house = [
        drawing
        for drawing in block.iter(qn("wp:docPr"))
        # The artwork, or the reference and date box.
        if (name := drawing.get("name") or "").startswith("PROTECT ") or name == "Text Box 2"
    ]
    if house:
        if block.tag != qn("w:p"):
            return True
        for drawing in house:
            run = [
                node for node in drawing.iterancestors(qn("w:r")) if block in node.iterancestors()
            ]
            if run and run[-1].getparent() is not None:
                run[-1].getparent().remove(run[-1])
        return not _has_footer_content(block)
    text = "".join(t.text or "" for t in block.iter(qn("w:t")))
    if block.tag == qn("w:tbl"):
        return _SUBMITTER.search(text) is not None  # The page and submitter row.
    return not _has_footer_content(block)


def use_gssg_stationery(doc: Any, *, master_path: Path) -> None:
    """Move a letter saved on PROTECT paper onto the GSSG letterhead.

    Operator content in the header and footer stays. A letter without the
    PROTECT artwork was saved on GSSG or plain paper and needs nothing.
    """
    master = Document(str(master_path)).sections[0]
    masters = {
        (
            ref.tag,
            ref.get(qn("w:type")),
        ): master.header.part.package.main_document_part.related_parts[ref.get(qn("r:id"))]
        for ref in (*master._sectPr.headerReference_lst, *master._sectPr.footerReference_lst)
    }
    done: dict[int, bool] = {}
    effective: dict[tuple[str, str], bool] = {}
    for section in doc.sections:
        for ref in (*section._sectPr.headerReference_lst, *section._sectPr.footerReference_lst):
            key = (ref.tag, ref.get(qn("w:type")))
            part = doc.part.related_parts[ref.get(qn("r:id"))]
            if id(part) not in done:
                done[id(part)] = any(
                    (n.get("name") or "").startswith("PROTECT ")
                    for n in part.element.iter(qn("wp:docPr"))
                )
                if done[id(part)]:
                    kept = [block for block in part.element if not _is_house_block(block)]
                    artwork = _copy_artwork(masters.get(key) or masters[ref.tag, "default"], part)
                    header = ref.tag == qn("w:headerReference")
                    part.element[:] = [*artwork, *kept] if header else [*kept, *artwork]
            effective[key] = done[id(part)]
        if any(effective.values()):
            for name in ("header_distance", "footer_distance"):
                setattr(section, name, getattr(master, name))
            if (section.bottom_margin or 0) < (master.bottom_margin or 0):
                section.bottom_margin = master.bottom_margin
            if (section.top_margin or 0) <= Mm(41):  # PROTECT's own; keep a larger choice.
                section.top_margin = master.top_margin
