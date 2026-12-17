"""Read renewal fields without the barcode and confidence passes used for correspondence."""

from __future__ import annotations

import io
import os
import subprocess
import time
from contextlib import closing

import pymupdf
from PIL import Image

from app.core.extraction import ocr, passport_scan
from app.core.extraction.renewal_fields import extract_renewal_fields
from app.core.extraction.types import DocType as ScanType
from app.core.extraction.types import Extraction
from app.services.expiry_service import DocType

# Shared across all pages, orientations and Tesseract calls in a single review.
_OCR_SECONDS = 8.0
_QUEUE_SECONDS = 1.0


class ScannerBusyError(RuntimeError):
    """No OCR slot became available within the queue limit."""


def _pdf_source(data: bytes, kind: DocType) -> tuple[list[str], set[int]]:
    text: list[str] = []
    scans: set[int] = set()
    try:
        with pymupdf.open(stream=data, filetype="pdf") as doc:
            if not doc.page_count or doc.needs_pass:
                raise ocr.InvalidImageError("Empty or encrypted PDF.")
            for index, page in enumerate(doc):
                layer = page.get_text()
                text.append(layer)
                # A scanner footer or searchable cover says nothing about the next image.
                if layer.strip() and not page.get_image_info():
                    continue
                if kind == "passport":
                    # A searchable MRZ alone cannot rule out a different printed date.
                    scans.add(index)
                else:
                    fields = extract_renewal_fields(layer, kind)
                    if not (fields.field("uae_id_no") and fields.field("expiry")):
                        scans.add(index)
    except (pymupdf.FileDataError, pymupdf.EmptyFileError, RuntimeError) as exc:
        raise ocr.InvalidImageError("Unreadable PDF.") from exc
    return text, scans


def _page_text(image: Image.Image, deadline: float) -> str:
    cmd = ocr._resolve_tesseract_cmd()
    if not cmd:
        raise ocr.OcrUnavailableError("Tesseract unavailable.")
    # No temporary identity files. One text pass; word confidence isn't used by renewal.
    with image.convert("L") as gray, io.BytesIO() as data:
        gray.thumbnail((2100, 2100), Image.Resampling.BILINEAR)
        gray.save(data, format="PPM")
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise ocr.OcrTimeoutError("Document OCR deadline reached.")
        try:
            result = subprocess.run(
                [cmd, "stdin", "stdout", "-l", "eng+ara", "--psm", "6"],
                input=data.getvalue(),
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                timeout=remaining,
                env={**os.environ, "OMP_THREAD_LIMIT": "1"},
                check=True,
            )
        except subprocess.TimeoutExpired as exc:
            raise ocr.OcrTimeoutError("Document OCR deadline reached.") from exc
        except (OSError, subprocess.CalledProcessError) as exc:
            raise ocr.OcrUnavailableError("Document OCR unavailable.") from exc
    return result.stdout.decode("utf-8", errors="replace")


def _read_page(image: Image.Image, kind: DocType, deadline: float) -> str:
    if time.monotonic() >= deadline:
        raise ocr.OcrTimeoutError("Document OCR deadline reached.")
    if kind == "passport":
        strips = passport_scan.read_passport_strips(image, deadline=deadline)
        # Read the printed labels once, using the orientation already found by OCR-B.
        rotation = next(iter(strips.values()), None)
        if rotation is not None:
            with closing(image.transpose(rotation)) as upright:
                text = _page_text(upright, deadline)
        else:
            text = _page_text(image, deadline)
        return "\n".join((*strips, text)) if strips else text

    text = _page_text(image, deadline)
    if extract_renewal_fields(text, kind).doc_type == ScanType.UNKNOWN:
        # A passport in the wrong folder still needs the identity/type guard.
        strips = passport_scan.read_passport_strips(image, deadline=deadline)
        if strips:
            return "\n".join((*strips, text))
    return text


def read_renewal(data: bytes, kind: DocType) -> Extraction:
    is_pdf = data.startswith(b"%PDF")
    text, scans = _pdf_source(data, kind) if is_pdf else ([], set())
    if is_pdf and not scans:
        return extract_renewal_fields("\n".join(text), kind)

    if not ocr.OCR_GATE.acquire(timeout=_QUEUE_SECONDS):
        raise ScannerBusyError("No OCR worker available.")
    # Only a completed read can authorize filing. A partial one may miss conflicting
    # identities or produce a different ID on the second check during confirmation.
    try:
        deadline = time.monotonic() + _OCR_SECONDS
        if is_pdf:
            with closing(ocr.pdf_to_images(data, page_indices=scans)) as images:
                for image in images:
                    with closing(image):
                        text.append(_read_page(image, kind, deadline))
        else:
            with closing(ocr.load_image(data)) as image:
                text.append(_read_page(image, kind, deadline))
    finally:
        ocr.OCR_GATE.release()
    return extract_renewal_fields("\n".join(text), kind)
