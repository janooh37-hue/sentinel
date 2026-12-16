"""Validate feedback attachments and retain only a fresh JPEG of their pixels."""

from __future__ import annotations

import base64
import binascii
import io
import warnings
from contextlib import ExitStack

from PIL import Image, ImageOps

from app.api.errors import ValidationFailedError

MAX_IMAGES = 2
MAX_IMAGE_BYTES = 2 * 1024 * 1024
_JPEG_PREFIX = "data:image/jpeg;base64,"
MAX_IMAGE_DATA_URL_LENGTH = len(_JPEG_PREFIX) + 4 * ((MAX_IMAGE_BYTES + 2) // 3)
_MAX_PIXELS = 40_000_000
_MAX_DIMENSION = 12_000
_STORED_EDGE = 1600
_FORMATS = {
    _JPEG_PREFIX: "JPEG",
    "data:image/png;base64,": "PNG",
    "data:image/webp;base64,": "WEBP",
}


def _invalid() -> ValidationFailedError:
    return ValidationFailedError(
        "FEEDBACK_IMAGE_INVALID",
        "Attach up to two still JPG, PNG or WebP images, no more than 2 MB each.",
    )


def _decode_url(value: str) -> tuple[bytes, str]:
    if len(value) > MAX_IMAGE_DATA_URL_LENGTH:
        raise _invalid()
    start = value.find(",", 0, len(_JPEG_PREFIX)) + 1
    image_format = _FORMATS.get(value[:start])
    length = len(value) - start
    if image_format is None or not length or length % 4:
        raise _invalid()

    padding = 2 if value.endswith("==") else int(value.endswith("="))
    if length // 4 * 3 - padding > MAX_IMAGE_BYTES:
        raise _invalid()
    # Strict decoding rejects whitespace and misplaced padding, but not unused pad bits.
    if (padding == 2 and value[-3] not in "AQgw") or (
        padding == 1 and value[-2] not in "AEIMQUYcgkosw048"
    ):
        raise _invalid()
    try:
        return binascii.a2b_base64(value[start:], strict_mode=True), image_format
    except ValueError as exc:
        raise _invalid() from exc


def _check_size(width: int, height: int) -> None:
    if not (0 < width <= _MAX_DIMENSION and 0 < height <= _MAX_DIMENSION):
        raise _invalid()
    if width * height > _MAX_PIXELS:
        raise _invalid()


def _check_png(data: bytes) -> None:
    if not data.startswith(b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR") or len(data) < 33:
        raise _invalid()
    _check_size(int.from_bytes(data[16:20], "big"), int.from_bytes(data[20:24], "big"))
    offset = 8
    while offset + 12 <= len(data):
        length = int.from_bytes(data[offset : offset + 4], "big")
        kind = data[offset + 4 : offset + 8]
        offset += 12 + length
        if kind in (b"acTL", b"fcTL", b"fdAT"):
            raise _invalid()
        if kind == b"IEND" and length == 0 and offset == len(data):
            return
    raise _invalid()


def _check_webp(data: bytes) -> None:
    # Pillow creates libwebp's animation decoder at open(), before checking dimensions.
    if (
        len(data) < 20
        or data[:4] != b"RIFF"
        or data[8:12] != b"WEBP"
        or int.from_bytes(data[4:8], "little") + 8 != len(data)
    ):
        raise _invalid()
    offset = 12
    canvas = frame = None
    while offset + 8 <= len(data):
        kind = data[offset : offset + 4]
        length = int.from_bytes(data[offset + 4 : offset + 8], "little")
        start = offset + 8
        offset = start + length + (length & 1)
        if offset > len(data) or kind in (b"ANIM", b"ANMF"):
            raise _invalid()
        if kind == b"VP8X":
            if start != 20 or length != 10 or data[start] & 0x02:
                raise _invalid()
            canvas = (
                int.from_bytes(data[start + 4 : start + 7], "little") + 1,
                int.from_bytes(data[start + 7 : start + 10], "little") + 1,
            )
            _check_size(*canvas)
        elif kind in (b"VP8 ", b"VP8L"):
            if frame is not None:
                raise _invalid()
            if kind == b"VP8 ":
                if length < 10 or data[start + 3 : start + 6] != b"\x9d\x01\x2a":
                    raise _invalid()
                frame = (
                    int.from_bytes(data[start + 6 : start + 8], "little") & 0x3FFF,
                    int.from_bytes(data[start + 8 : start + 10], "little") & 0x3FFF,
                )
            else:
                if length < 5 or data[start] != 0x2F:
                    raise _invalid()
                packed = int.from_bytes(data[start + 1 : start + 5], "little")
                frame = ((packed & 0x3FFF) + 1, ((packed >> 14) & 0x3FFF) + 1)
            _check_size(*frame)
    if offset != len(data) or frame is None or (canvas is not None and canvas != frame):
        raise _invalid()


def _jpeg(source: Image.Image) -> str:
    ImageOps.exif_transpose(source, in_place=True)
    with ExitStack() as stack, io.BytesIO() as output:
        if source.has_transparency_data:
            rgba = source if source.mode == "RGBA" else stack.enter_context(source.convert("RGBA"))
            rgba.thumbnail((_STORED_EDGE, _STORED_EDGE), Image.Resampling.LANCZOS)
            rgb = stack.enter_context(Image.new("RGB", rgba.size, "white"))
            with rgba.getchannel("A") as alpha:
                rgb.paste(rgba, mask=alpha)
        else:
            rgb = source if source.mode == "RGB" else stack.enter_context(source.convert("RGB"))
            rgb.thumbnail((_STORED_EDGE, _STORED_EDGE), Image.Resampling.LANCZOS)

        rgb.info.clear()
        for quality in (88, 72, 55):
            rgb.save(output, format="JPEG", quality=quality)
            if output.tell() <= MAX_IMAGE_BYTES:
                with output.getbuffer() as jpeg:
                    return _JPEG_PREFIX + base64.b64encode(jpeg).decode("ascii")
            output.seek(0)
            output.truncate()
    raise _invalid()


def _sanitize(value: str) -> str:
    data, image_format = _decode_url(value)
    if image_format == "PNG":
        _check_png(data)
    elif image_format == "WEBP":
        _check_webp(data)
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", Image.DecompressionBombWarning)
            warnings.filterwarnings("error", category=UserWarning, module=r"PIL\.")
            with Image.open(io.BytesIO(data), formats=[image_format]) as source:
                # JPEG open reads headers, not pixels. This also checks decoded format and
                # rejects multi-picture JPEGs that Pillow identifies as MPO.
                if source.format != image_format or getattr(source, "n_frames", 1) != 1:
                    raise _invalid()
                _check_size(*source.size)
                return _jpeg(source)
    except (
        OSError,
        ValueError,
        SyntaxError,
        EOFError,
        Image.DecompressionBombError,
        Image.DecompressionBombWarning,
        UserWarning,
    ) as exc:
        raise _invalid() from exc


def sanitize_images(images: list[str]) -> list[str]:
    if len(images) > MAX_IMAGES:
        raise _invalid()
    return [_sanitize(image) for image in images]
