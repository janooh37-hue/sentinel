from __future__ import annotations

import base64
import io
import struct
import zlib

import pytest
from PIL import Image, PngImagePlugin

from app.api.errors import ValidationFailedError
from app.services.feedback_images import MAX_IMAGE_BYTES, sanitize_images


def _encoded(image: Image.Image, image_format: str, **options: object) -> bytes:
    with io.BytesIO() as buffer:
        image.save(buffer, format=image_format, **options)
        return buffer.getvalue()


def _url(data: bytes, mime: str = "jpeg") -> str:
    return f"data:image/{mime};base64,{base64.b64encode(data).decode('ascii')}"


@pytest.mark.parametrize("image_format", ["JPEG", "PNG", "WEBP"])
def test_sanitizes_supported_stills_and_removes_private_metadata(image_format: str) -> None:
    exif = Image.Exif()
    exif[274] = 6  # rotate to portrait
    exif[270] = "private image description"
    options: dict[str, object] = {"exif": exif}
    if image_format == "PNG":
        text = PngImagePlugin.PngInfo()
        text.add_text("Comment", "private image description")
        options["pnginfo"] = text
    elif image_format == "JPEG":
        options["comment"] = b"private image description"
    else:
        options["xmp"] = b"private image description"
    with Image.new("RGB", (2000, 500), "red") as source:
        input_url = _url(_encoded(source, image_format, **options), image_format.lower())

    [result] = sanitize_images([input_url])
    prefix, encoded = result.split(",", 1)
    data = base64.b64decode(encoded)
    assert prefix == "data:image/jpeg;base64"
    assert b"private image description" not in data
    assert len(data) <= MAX_IMAGE_BYTES
    with Image.open(io.BytesIO(data)) as stored:
        assert (stored.format, stored.mode, stored.size) == ("JPEG", "RGB", (400, 1600))
        assert not stored.getexif()
        assert not {"comment", "icc_profile", "xmp"} & stored.info.keys()


def test_transparent_pixels_are_flattened_without_revealing_hidden_color() -> None:
    with Image.new("RGBA", (16, 16), (255, 0, 0, 0)) as source:
        [url] = sanitize_images([_url(_encoded(source, "PNG"), "png")])
    with Image.open(io.BytesIO(base64.b64decode(url.split(",", 1)[1]))) as stored:
        assert stored.getpixel((8, 8)) == (255, 255, 255)


@pytest.mark.parametrize(
    "value",
    [
        "https://example.invalid/photo.jpg",
        "data:image/svg+xml;base64,PHN2Zy8+",
        "data:image/jpeg;charset=utf-8;base64,AAAA",
        "data:image/jpeg;base64,AA A",
        "data:image/jpeg;base64,AAAA===",
        "data:image/jpeg;base64,",
    ],
)
def test_rejects_unsupported_data_url_syntax(value: str) -> None:
    with pytest.raises(ValidationFailedError) as error:
        sanitize_images([value])
    assert error.value.code == "FEEDBACK_IMAGE_INVALID"


def test_rejects_invalid_image_bytes_even_with_a_supported_mime() -> None:
    with Image.new("RGB", (8, 8), "red") as source:
        mislabeled = _url(_encoded(source, "PNG"))
        truncated = _url(_encoded(source, "JPEG")[:-12])
    for invalid in (mislabeled, truncated):
        with pytest.raises(ValidationFailedError):
            sanitize_images([invalid])


@pytest.mark.parametrize("image_format", ["PNG", "WEBP"])
def test_rejects_animated_inputs(image_format: str) -> None:
    with Image.new("RGB", (8, 8), "red") as first, Image.new("RGB", (8, 8), "blue") as second:
        animated = _encoded(
            first, image_format, save_all=True, append_images=[second], duration=100
        )
    with pytest.raises(ValidationFailedError):
        sanitize_images([_url(animated, image_format.lower())])


def test_rejects_single_frame_apng_container() -> None:
    def chunk(name: bytes, payload: bytes) -> bytes:
        body = name + payload
        return struct.pack(">I", len(payload)) + body + struct.pack(">I", zlib.crc32(body))

    with Image.new("RGB", (8, 8), "red") as first:
        png = _encoded(first, "PNG")
    animation = chunk(b"acTL", struct.pack(">II", 1, 0))
    frame = chunk(b"fcTL", struct.pack(">IIIIIHHBB", 0, 8, 8, 0, 0, 1, 10, 0, 0))
    animated = png[:33] + animation + frame + png[33:]
    with Image.open(io.BytesIO(animated)) as source:
        assert not source.is_animated  # One declared frame is still an APNG container.
    with pytest.raises(ValidationFailedError):
        sanitize_images([_url(animated, "png")])


def test_rejects_excess_attachments_and_overlimit_decoded_bytes() -> None:
    with Image.new("RGB", (8, 8), "red") as source:
        image = _encoded(source, "JPEG")
    photo = _url(image)
    assert len(sanitize_images([photo, photo])) == 2
    with pytest.raises(ValidationFailedError):
        sanitize_images([photo, photo, photo])
    # This count and a legal 2 MiB payload have the same padded base64 length.
    with pytest.raises(ValidationFailedError):
        sanitize_images([_url(image.ljust(MAX_IMAGE_BYTES + 1, b"\0"))])


def test_rejects_oversized_webp_canvas_before_opening_decoder(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    with Image.new("RGB", (8, 8), "red") as source:
        extended = bytearray(_encoded(source, "WEBP", xmp=b"metadata"))
    assert extended[12:16] == b"VP8X"
    extended[24:27] = (8_000 - 1).to_bytes(3, "little")
    extended[27:30] = (8_000 - 1).to_bytes(3, "little")

    def must_not_open(*_args: object, **_kwargs: object) -> Image.Image:
        pytest.fail("the declared pixel budget must be checked before libwebp opens the image")

    monkeypatch.setattr(Image, "open", must_not_open)
    with pytest.raises(ValidationFailedError):
        sanitize_images([_url(bytes(extended), "webp")])
