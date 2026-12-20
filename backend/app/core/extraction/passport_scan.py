"""Read a passport's MRZ across pages and rotations.

Find and OCR likely MRZ strips separately from surrounding cover sheets, labels
and photos. Fall back to whole-page OCR and use the TD3 checksums, not crop
geometry, to accept a number.
"""

from __future__ import annotations

import io
import logging
import math
import re
import subprocess
import time
from collections.abc import Iterator
from dataclasses import dataclass
from itertools import islice
from pathlib import Path
from typing import cast

from PIL import Image, ImageChops

from app.core.extraction.ocr import (
    OCR_GATE,
    OcrTimeoutError,
    OcrUnavailableError,
    _resolve_tesseract_cmd,
    extract_text_only,
    load_image,
    pdf_to_images,
)
from app.core.extraction.passport_mrz import extract_passport, td3_identity, validated_td3_texts
from app.core.extraction.passport_printed import extract_printed_passport_no
from app.core.extraction.types import Extraction

log = logging.getLogger(__name__)

# Cap pages scanned per document so a pathological large PDF can't run away.
MAX_PAGES = 8
# MRZ reads better at higher DPI than the general 200-DPI rasterise.
PASSPORT_DPI = 300
# The MRZ is OCR-B on [A-Z0-9<]; restricting the charset (and dropping Arabic,
# which corrupts the Latin MRZ font) is the single biggest accuracy lever.
_MRZ_WHITELIST = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789<"
_MRZ_CONFIG = f"--psm 6 -c tessedit_char_whitelist={_MRZ_WHITELIST}"
_ROTATIONS = (0, 90, 180, 270)
_OCRB_DIR = Path(__file__).resolve().parents[3] / "assets" / "ocrb"

# Geometry runs on a bounded preview; Tesseract reads crops from the original.
_PREVIEW_EDGE = 900
_MIN_STRIP_WIDTH = 104
_MAX_STRIPS = 4
_DESKEW_ANGLES = (0, -2, 2, -4, 4, -6, 6, -8, 8)
_CELL_WIDTH = 4
_EDGE_THRESHOLD = 20
_EDGE_MASK = [0] * _EDGE_THRESHOLD + [255] * (256 - _EDGE_THRESHOLD)
# Join nearby vertical ink edges across glyphs, but not spaced-out columns.
_INK_RUN = re.compile(rb"\xff(?:\x00{0,2}\xff)*")


@dataclass(frozen=True)
class MrzCandidate:
    number: str
    confidence: float
    valid: bool
    page_index: int
    rotation: int


def pages_from_bytes(raw: bytes) -> list[Image.Image]:
    """Rasterise a passport upload to a capped list of page images.

    A ``%PDF`` upload is rasterised at :data:`PASSPORT_DPI`; anything else is
    loaded as a single image. Capped to :data:`MAX_PAGES`. Corrupt input raises
    :class:`InvalidImageError` (the caller degrades to a review result).
    """
    if raw.startswith(b"%PDF"):
        return list(islice(pdf_to_images(raw, dpi=PASSPORT_DPI), MAX_PAGES))
    return [load_image(raw)]


def ocr_mrz_pass(image: Image.Image) -> str:
    """MRZ-optimised Tesseract pass (English only, --psm 6, whitelist charset).

    Acquires the shared OCR gate for the single call so a multi-page brute
    force can't starve a concurrent live upload. Raises
    :class:`OcrUnavailableError` when the Tesseract binary is missing.
    """
    cmd = _resolve_tesseract_cmd()
    if cmd is None:
        raise OcrUnavailableError("Tesseract is not installed.")
    import pytesseract

    pytesseract.pytesseract.tesseract_cmd = cmd
    with OCR_GATE:
        return pytesseract.image_to_string(image, lang="eng", config=_MRZ_CONFIG)  # type: ignore[no-any-return]


@dataclass(slots=True)
class _InkBand:
    left: int
    top: int
    right: int
    bottom: int

    @property
    def width(self) -> int:
        return self.right - self.left

    @property
    def height(self) -> int:
        return self.bottom - self.top

    @property
    def center_y(self) -> float:
        return (self.top + self.bottom) / 2


def _ink_bands(edges: Image.Image) -> Iterator[_InkBand]:
    mask = edges.reduce((_CELL_WIDTH, 1)).point(_EDGE_MASK)
    stride, height = mask.size
    width = edges.width
    pixels = mask.tobytes()
    active: list[_InkBand] = []
    for y in range(height):
        current: list[_InkBand] = []
        offset = y * stride
        for run in _INK_RUN.finditer(pixels, offset, offset + stride):
            left = (run.start() - offset) * _CELL_WIDTH
            right = min(width, (run.end() - offset) * _CELL_WIDTH)
            if right - left < _MIN_STRIP_WIDTH:
                continue
            for i, band in enumerate(active):
                overlap = min(right, band.right) - max(left, band.left)
                if overlap >= 0.8 * max(right - left, band.width):
                    active.pop(i)
                    band.left = min(left, band.left)
                    band.right = max(right, band.right)
                    band.bottom = y + 1
                    current.append(band)
                    break
            else:
                current.append(_InkBand(left, y, right, y + 1))
        for band in active:
            if band.bottom == y:
                # A glyph's crossbar can briefly break the horizontal ink run.
                current.append(band)
            elif 2 <= band.height <= band.width / 14:
                yield band
        active = current
    for band in active:
        if 2 <= band.height <= band.width / 14:
            yield band


@dataclass(frozen=True, slots=True)
class _Strip:
    x: float
    y: float
    width: float
    height: float
    cos: float
    sin: float
    score: float


def _aligned_strips(edges: Image.Image, angle: int) -> Iterator[_Strip]:
    aligned = edges.rotate(angle, Image.Resampling.BILINEAR) if angle else edges
    bands = sorted(_ink_bands(aligned), key=lambda band: band.center_y)
    cx, cy = edges.width / 2, edges.height / 2
    radians = math.radians(angle)
    cos, sin = math.cos(radians), math.sin(radians)

    for i, upper in enumerate(bands):
        # Both rows must look like aligned, equal-width lines of 44 glyphs.
        pitch = upper.width / 44
        upper_y = upper.center_y
        for j in range(i + 1, len(bands)):
            lower = bands[j]
            step = (lower.center_y - upper_y) / pitch
            if step > 4:
                break
            if step < 1 or lower.top < upper.bottom:
                continue
            mismatch = abs(upper.left - lower.left) + abs(upper.right - lower.right)
            if mismatch > 4 * pitch:
                continue
            left, right = min(upper.left, lower.left), max(upper.right, lower.right)
            x = (left + right) / 2 - cx
            y = (upper.top + lower.bottom) / 2 - cy
            score = (
                (upper.height + lower.height) / (2 * pitch)
                - mismatch / (4 * pitch)
                - 0.15 * abs(step - 2)
            )
            # Map the center back into the unrotated preview. The crop will
            # deskew just this rectangle, without rotating the full raster.
            yield _Strip(
                x=cx + cos * x - sin * y,
                y=cy + sin * x + cos * y,
                width=right - left + 3 * pitch,
                height=lower.bottom - upper.top + 2 * pitch,
                cos=cos,
                sin=sin,
                score=score,
            )


def _strip_image(image: Image.Image, preview: Image.Image, strip: _Strip) -> Image.Image:
    sx, sy = image.width / preview.width, image.height / preview.height
    # Aim for at least ~30 pixels per character cell, without OCRing a large page.
    width = max(1400, min(1800, round(strip.width * sx)))
    sample = strip.width / width
    height = round(strip.height / sample)
    a, b = strip.cos * sample, strip.sin * sample
    x = strip.x - (a * width - b * height) / 2
    y = strip.y - (b * width + a * height) / 2
    return image.transform(
        (width, height),
        Image.Transform.AFFINE,
        (a * sx, -b * sx, x * sx, b * sy, a * sy, y * sy),
        Image.Resampling.BICUBIC,
        fillcolor="white",
    )


def _strip_candidates(
    image: Image.Image, edge: int, *, sideways: bool, generic: bool
) -> Iterator[Image.Image]:
    scale = min(1.0, edge / max(image.size))
    width, height = (max(1, round(axis * scale)) for axis in image.size)
    if (height if sideways else width) < _MIN_STRIP_WIDTH:
        return
    preview = image if scale == 1 else image.resize((width, height), Image.Resampling.BOX)
    if preview.mode != "L":
        preview = preview.convert("L")
    # Horizontal differences ignore wide solid regions such as a cover's
    # shaded boxes; glyphs produce closely spaced vertical edges.
    oriented = preview.transpose(Image.Transpose.ROTATE_90) if sideways else preview
    edges = ImageChops.difference(oriented, ImageChops.offset(oriented, 2))
    _, peak = cast(tuple[int, int], edges.getextrema())  # L-mode has one channel.
    if peak < _EDGE_THRESHOLD:
        return
    strips = sorted(
        (strip for angle in _DESKEW_ANGLES for strip in _aligned_strips(edges, angle)),
        key=lambda strip: strip.score,
        reverse=True,
    )
    selected: list[_Strip] = []
    for strip in strips:
        # Generic scans include dense tables and forms. Avoid running the
        # specialist on short labels or rows unlike a two-line TD3 zone.
        if generic and (
            strip.width < 0.3 * oriented.width or not 7 <= strip.width / strip.height <= 12
        ):
            continue
        # Neighboring angle estimates tend to find the same physical strip.
        if any(
            abs(strip.x - prior.x) + strip.width / 2 < 0.6 * prior.width
            and abs(strip.y - prior.y) < min(strip.height, prior.height) / 2
            for prior in selected
        ):
            continue
        selected.append(strip)
        if sideways:
            # Invert the preview's quarter turn; never rotate a full-size scan.
            strip = _Strip(
                width - strip.y,
                strip.x,
                strip.width,
                strip.height,
                -strip.sin,
                strip.cos,
                strip.score,
            )
        yield _strip_image(image, preview, strip)


def _mrz_crops(
    image: Image.Image, *, sideways: bool = False, generic: bool = False
) -> Iterator[Image.Image]:
    # Keep the vault's full search. For generic scans only try the strongest
    # candidates on each axis. Coarser sampling joins widely spaced glyphs.
    fine = _strip_candidates(image, _PREVIEW_EDGE, sideways=sideways, generic=generic)
    yield from islice(fine, 2 if generic else _MAX_STRIPS)
    if max(image.size) > _PREVIEW_EDGE // 2:
        coarse = _strip_candidates(image, _PREVIEW_EDGE // 2, sideways=sideways, generic=generic)
        yield from islice(coarse, 1)


def _ocrb_pass(crop: Image.Image, *, timeout: float = 10) -> str:
    """Keep the specialist language local to this crop, not global TESSDATA_PREFIX."""
    cmd = _resolve_tesseract_cmd()
    if cmd is None:
        raise OcrUnavailableError("Tesseract is not installed.")
    # Pass an argv array: pytesseract preserves literal quotes around the
    # tessdata path on Windows. Use pipes so no extra scan is saved to disk.
    with io.BytesIO() as data:
        crop.save(data, format="PNG")
        result = subprocess.run(
            [
                cmd,
                "stdin",
                "stdout",
                "--tessdata-dir",
                str(_OCRB_DIR),
                "-l",
                "ocrb_int",
                "--psm",
                "6",
            ],
            input=data.getvalue(),
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=timeout,
            check=True,
        )
    return result.stdout.decode("utf-8", errors="replace")


def _cropped_mrz_ocr(image: Image.Image) -> Iterator[str]:
    for crop in _mrz_crops(image):
        with crop:
            try:
                with OCR_GATE:
                    text = _ocrb_pass(crop)
                yield text
            except (OSError, subprocess.SubprocessError):
                log.debug("OCR-B unavailable; trying English")
            try:
                yield ocr_mrz_pass(crop)
            except OcrUnavailableError:
                raise
            except Exception:
                log.debug("cropped MRZ OCR failed")


def read_passport_strips(
    image: Image.Image, *, deadline: float | None = None
) -> dict[str, Image.Transpose | None]:
    """Map each verified zone to the quarter-turn that makes the page upright.

    Only OCR-B on localized strips. Never re-enter the shared semaphore or
    run whole-page OCR again. Check both reading directions on each axis.
    """
    found: dict[str, Image.Transpose | None] = {}
    for sideways in (False, True):
        for crop in _mrz_crops(image, sideways=sideways, generic=True):
            with crop:
                for reverse in (False, True):
                    oriented = crop.transpose(Image.Transpose.ROTATE_180) if reverse else crop
                    try:
                        if deadline is None:
                            text = _ocrb_pass(oriented)
                        else:
                            remaining = deadline - time.monotonic()
                            if remaining <= 0:
                                raise OcrTimeoutError("Passport scan budget exhausted.")
                            text = _ocrb_pass(oriented, timeout=remaining)
                        pairs = set(validated_td3_texts(text))
                    except subprocess.SubprocessError:
                        if deadline is not None and time.monotonic() >= deadline:
                            raise OcrTimeoutError("Passport scan budget exhausted.") from None
                        # A failed crop says nothing about other strips on this page.
                        break
                    except (OSError, OcrUnavailableError):
                        return found
                    finally:
                        if reverse:
                            oriented.close()
                    if pairs:
                        rotation: Image.Transpose | None
                        if sideways:
                            rotation = (
                                Image.Transpose.ROTATE_270 if reverse else Image.Transpose.ROTATE_90
                            )
                        else:
                            rotation = Image.Transpose.ROTATE_180 if reverse else None
                        for pair in pairs:
                            found.setdefault(pair, rotation)
                        if len(found) > 1 and len({td3_identity(zone) for zone in found}) > 1:
                            return found
                        break
    return found


def validated_mrz_texts(image: Image.Image) -> Iterator[str]:
    """Yield checksum-valid TD3 pairs from localized strips of an oriented image.

    Corrects small strip skew, but does not run OSD, try page rotations, or do
    full-page OCR. No strip means no OCR.
    """
    for text in _cropped_mrz_ocr(image):
        yield from validated_td3_texts(text)


def _best_oriented_mrz(image: Image.Image) -> Extraction | None:
    for text in _cropped_mrz_ocr(image):
        candidate = extract_passport(text)
        if candidate is not None and candidate.doc_type_confidence >= 0.9:
            return candidate
    return extract_passport(ocr_mrz_pass(image))


def _osd_rotation(image: Image.Image) -> int | None:
    """Detected upright rotation (0/90/180/270) via Tesseract OSD, or None.

    OSD needs enough text and can fail on noisy photos — any failure returns
    None so the caller brute-forces all four rotations.
    """
    cmd = _resolve_tesseract_cmd()
    if cmd is None:
        return None
    import pytesseract

    pytesseract.pytesseract.tesseract_cmd = cmd
    try:
        osd = pytesseract.image_to_osd(image, output_type=pytesseract.Output.DICT)
    except Exception:
        return None
    rotation = int(osd.get("rotate", 0)) % 360
    return rotation if rotation in _ROTATIONS else None


def _orientations(image: Image.Image) -> Iterator[tuple[int, Image.Image]]:
    """Yield (degrees, rotated_image) for each 90° rotation.

    OSD's suggestion is tried first to short-circuit sooner; all four are still
    covered because the MRZ checksum is the real arbiter. ``expand=True`` keeps
    the whole page after rotation.
    """
    suggested = _osd_rotation(image)
    order = list(_ROTATIONS)
    if suggested is not None:
        order = [suggested] + [d for d in _ROTATIONS if d != suggested]
    for deg in order:
        yield deg, (image if deg == 0 else image.rotate(-deg, expand=True))


def best_mrz(pages: list[Image.Image]) -> MrzCandidate | None:
    """Best MRZ candidate across pages x rotations, scored by TD3 checksum.

    Short-circuits on the first checksum-valid MRZ (confidence 0.95). Otherwise
    returns the highest-confidence structural candidate (0.55), or None.
    A per-page/rotation Tesseract error is skipped; a missing binary re-raises.
    """
    best: MrzCandidate | None = None
    for idx, page in enumerate(pages):
        for rotation, img in _orientations(page):
            try:
                extraction = _best_oriented_mrz(img)
            except OcrUnavailableError:
                raise
            except Exception:
                log.debug("mrz pass failed (page=%d rot=%d)", idx, rotation, exc_info=True)
                continue
            if extraction is None:
                continue
            field = extraction.field("passport_no")
            if not (field and field.value):
                continue
            cand = MrzCandidate(
                number=field.value[:64],
                confidence=extraction.doc_type_confidence,
                valid=extraction.doc_type_confidence >= 0.9,
                page_index=idx,
                rotation=rotation,
            )
            if cand.valid:
                return cand
            if best is None or cand.confidence > best.confidence:
                best = cand
    return best


def looks_like_mrz(text: str) -> bool:
    """True if any line looks like an MRZ row (several ``<`` fill characters)."""
    for line in text.upper().splitlines():
        stripped = line.strip().replace(" ", "")
        if stripped.count("<") >= 3 and len(stripped) >= 20:
            return True
    return False


def best_printed_number(pages: list[Image.Image]) -> tuple[str, str] | None:
    """Labelled passport number read per page (ara+eng), review-only.

    Runs the label regex on each page independently — never on concatenated
    text — and prefers a page that also contains MRZ-like content (the
    bio-data page), so a reference/partial number on a cover page can't win.
    Falls back to the last matching page otherwise. Returns (number, snippet).
    """
    best: tuple[bool, str, str] | None = None  # (has_mrz_context, number, snippet)
    for page in pages:
        try:
            with OCR_GATE:
                text = extract_text_only(page)
        except OcrUnavailableError:
            raise
        except Exception:
            log.debug("printed pass failed", exc_info=True)
            continue
        hit = extract_printed_passport_no(text)
        if hit is None:
            continue
        number, snippet = hit
        has_mrz = looks_like_mrz(text)
        if best is None or (has_mrz and not best[0]) or (not best[0] and not has_mrz):
            best = (has_mrz, number, snippet)
    if best is None:
        return None
    return best[1], best[2]
