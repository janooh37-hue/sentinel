"""Refresh former house stationery in rendered library copies, never the source."""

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
    """Use the destination package's image relationships, not the master's rIds."""
    root = deepcopy(source.element)
    for blip in root.iter(qn("a:blip")):
        image = source.related_parts[blip.get(qn("r:embed"))]
        local_id, _ = target.get_or_add_image(BytesIO(image.blob))
        blip.set(qn("r:embed"), local_id)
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
                if any(n.get("name") == "PROTECT email" for n in part.element.iter(qn("wp:docPr"))):
                    protected_footers[kind] = ref
                    continue
                text = "".join(t.text or "" for t in part.element.iter(qn("w:t")))
                if "gss-group.net" not in text or "{{ submitter_g }}" not in text:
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
                part.element[:] = []
                for rid in list(part.rels):
                    part.drop_rel(rid)
                part.element.extend(_copy_artwork(master.footer.part, part))
                section.footer_distance = master.footer_distance
                protected_footers[kind] = ref

        # Headers and footers inherit by type, but page margins never inherit.
        active = {"default"}
        if section.different_first_page_header_footer:
            active.add("first")
        if even_pages:
            active.add("even")
        for kind in protected_footers.keys() & active:
            if master is None:
                master = Document(str(master_path)).sections[0]
            protected_footers[kind] = _fit_footer(doc, section, protected_footers[kind], master)
            if (section.bottom_margin or 0) < Mm(26):
                section.bottom_margin = Mm(26)
        if not protected_headers.isdisjoint(active):
            if master is None:
                master = Document(str(master_path)).sections[0]
            if master.top_margin is not None and (section.top_margin or 0) < master.top_margin:
                section.top_margin = master.top_margin
