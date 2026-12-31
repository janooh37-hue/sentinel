"""Spawn target for employee uploads. Do not import the application or database here."""

from __future__ import annotations

import faulthandler
import io
from multiprocessing.connection import Connection

import pymupdf
from PIL import Image, ImageOps, UnidentifiedImageError

from app.api.errors import ValidationFailedError

MAX_PDF_PAGES = 10
_LONGEST_SIDE = 2400
_MAX_PHOTO_PIXELS = 60_000_000


def render_upload(conn: Connection, kind: str, data: bytes) -> None:
    """Return only visible pixels. A crash closes the pipe with no result."""
    with conn:
        # A force-killed portal cannot enforce its usual five-second limit.
        faulthandler.dump_traceback_later(10, exit=True)
        try:
            if kind == "file" and b"%PDF-" in data[:1024]:
                conn.send((".pdf", _clean_pdf(data)))
            else:
                conn.send((".jpg", _clean_photo(data)))
        except ValidationFailedError as exc:
            conn.send((exc.code, exc.message))
        finally:
            faulthandler.cancel_dump_traceback_later()


def _clean_pdf(data: bytes) -> bytes:
    """Draw every page again as a picture and put those in a new PDF."""
    try:
        with pymupdf.open(stream=data, filetype="pdf") as source, pymupdf.open() as clean:
            if source.needs_pass:
                raise ValidationFailedError("PORTAL_PDF_LOCKED", "This PDF has a password.")
            if source.page_count > MAX_PDF_PAGES:
                raise ValidationFailedError("PORTAL_PDF_LONG", "This PDF has too many pages.")
            for page in source:
                width, height = page.rect.width, page.rect.height
                zoom = min(150 / 72, _LONGEST_SIDE / max(width, height))
                picture = page.get_pixmap(matrix=pymupdf.Matrix(zoom, zoom), alpha=False)
                # A4 length at most, whatever size the file claims to be.
                fit = min(1.0, 842 / max(width, height))
                sheet = clean.new_page(width=width * fit, height=height * fit)
                sheet.insert_image(sheet.rect, stream=picture.tobytes("jpeg", jpg_quality=80))
            return bytes(clean.tobytes(garbage=3, deflate=True))
    except (RuntimeError, ValueError, ZeroDivisionError, pymupdf.mupdf.FzErrorBase):
        raise ValidationFailedError("PORTAL_PHOTO", "This file cannot be read.") from None


def _clean_photo(data: bytes) -> bytes:
    try:
        with Image.open(io.BytesIO(data), formats=("JPEG", "PNG", "WEBP")) as image:
            if image.width * image.height > _MAX_PHOTO_PIXELS:
                raise ValidationFailedError("PORTAL_PHOTO", "Take the photo again.")
            oriented = ImageOps.exif_transpose(image)
            if oriented.has_transparency_data:
                rgba = oriented.convert("RGBA")
                clean = Image.new("RGB", rgba.size, "white")
                clean.paste(rgba, mask=rgba.getchannel("A"))
            else:
                clean = oriented.convert("RGB")
    except (UnidentifiedImageError, OSError, ValueError, Image.DecompressionBombError):
        raise ValidationFailedError("PORTAL_PHOTO", "Take the photo again.") from None
    clean.thumbnail((_LONGEST_SIDE, _LONGEST_SIDE))
    out = io.BytesIO()
    clean.save(out, "JPEG", quality=85)
    return out.getvalue()
