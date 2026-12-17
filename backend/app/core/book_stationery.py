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


def _copy_artwork(source: Any, target: Any, height_delta: int) -> list[Any]:
    """Use the destination package's image relationships, not the master's rIds."""
    root = deepcopy(source.element)
    for blip in root.iter(qn("a:blip")):
        image = source.related_parts[blip.get(qn("r:embed"))]
        local_id, _ = target.get_or_add_image(BytesIO(image.blob))
        blip.set(qn("r:embed"), local_id)
    # Saved landscape letters are already rotated. The rail sizes to the
    # margins in Word; the floating contact strip is positioned from page top.
    if height_delta and root.tag == qn("w:ftr"):
        for anchor in root.iter(qn("wp:anchor")):
            offset = anchor.find(f"{qn('wp:positionV')}/{qn('wp:posOffset')}")
            offset.text = str(int(offset.text) + height_delta)
    return list(root)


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
    protected_footers: set[str] = set()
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
                protected_footers.discard(kind)
                if any(n.get("name") == "PROTECT email" for n in part.element.iter(qn("wp:docPr"))):
                    protected_footers.add(kind)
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
                    part.element.extend(_copy_artwork(master.header.part, part, 0))
                    protected_headers.add(kind)
            else:
                height = master.page_height
                delta = (section.page_height or height) - height if height is not None else 0
                part.element[:] = []
                for rid in list(part.rels):
                    part.drop_rel(rid)
                part.element.extend(_copy_artwork(master.footer.part, part, delta))
                section.footer_distance = master.footer_distance
                protected_footers.add(kind)

        # Headers and footers inherit by type, but page margins never inherit.
        active = {"default"}
        if section.different_first_page_header_footer:
            active.add("first")
        if even_pages:
            active.add("even")
        if not protected_headers.isdisjoint(active):
            if master is None:
                master = Document(str(master_path)).sections[0]
            if master.top_margin is not None and (section.top_margin or 0) < master.top_margin:
                section.top_margin = master.top_margin
        if not protected_footers.isdisjoint(active) and (section.bottom_margin or 0) < Mm(26):
            section.bottom_margin = Mm(26)
