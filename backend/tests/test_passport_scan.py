import io
import subprocess
from unittest.mock import Mock

import pytest
from PIL import Image, ImageDraw, ImageFont

from app.core.constants import nationality_en
from app.core.extraction import passport_scan as ps
from app.core.extraction.ocr import OcrUnavailableError, tesseract_available
from app.core.extraction.passport_mrz import extract_passport
from app.core.nationalities import resolve_country
from app.services.document_reader import read_document
from app.services.extraction_service import run_pipeline

_VALID_TD3 = (
    "P<AREEXAMPLEPASSPORTTESTDATA<<SYNTHETICNAME<\nE123456782ARE9001011M33010181234567891234564"
)
_BAD_TD3 = (
    "P<AREEXAMPLE<<COVER<<<<<<<<<<<<<<<<<<<<<<<<<\nX7654321<5ARE9001011M3301018<<<<<<<<<<<<<<07"
)


@pytest.mark.parametrize(
    "prefix", ["", f"COVER NOTES\n{_BAD_TD3}\nBIODATA\n"], ids=["single-pair", "cover-first"]
)
def test_extract_passport_checks_every_pair_even_with_a_fillerless_second_line(prefix):
    extraction = extract_passport(prefix + _VALID_TD3)
    assert extraction is not None
    assert extraction.doc_type_confidence == pytest.approx(0.95)
    number = extraction.field("passport_no")
    assert number is not None and number.value == "E12345678"


def _mixed_scan(tilt: int) -> Image.Image:
    image = Image.new("L", (1480, 900), 217)
    draw = ImageDraw.Draw(image)
    draw.rectangle((32, 55, 735, 834), fill=255)
    draw.rectangle((818, 340, 1450, 800), fill=249)
    title = ImageFont.load_default(size=50)
    label = ImageFont.load_default(size=24)
    draw.text((86, 114), "TRANSMITTAL COVER", font=title, fill=0)
    draw.text((86, 206), "Deliver to document control", font=label, fill=0)
    draw.text((86, 695), "Batch reference EXAMPLE-2026-001", font=label, fill=0)
    draw.text((86, 722), "Cover page only, retain with packet", font=label, fill=0)
    draw.text((860, 371), "PASSPORT / SPECIMEN", font=label, fill=0)
    draw.rectangle((865, 420, 1015, 648), fill=90)
    draw.text((1040, 450), "Surname: TEST DATA", font=label, fill=0)
    draw.text((1040, 482), "Name: SYNTHETIC", font=label, fill=0)

    # Draw the synthetic zone using the font bundled with Pillow. Fixed pitch
    # and baselines matter more than the host's installed document fonts.
    mrz = ImageFont.load_default(size=20)
    for baseline, line in zip((708, 732), _VALID_TD3.splitlines(), strict=True):
        for j, char in enumerate(line):
            draw.text((852 + (j + 0.5) * 13, baseline), char, font=mrz, fill=0, anchor="ms")

    return image.rotate(tilt, Image.Resampling.BICUBIC, fillcolor=217) if tilt else image


@pytest.mark.parametrize(
    ("tilt", "rotation"), [(0, 0), (4, 90)], ids=["upright", "skewed-sideways"]
)
def test_real_tesseract_reads_small_biodata_zone_alongside_cover(tilt, rotation):
    if not tesseract_available():
        pytest.skip("requires Tesseract")

    upright = _mixed_scan(tilt).convert("RGB")
    assert next(ps.validated_mrz_texts(upright), None) == _VALID_TD3

    scan = upright.transpose(Image.Transpose.ROTATE_90) if rotation else upright
    candidate = ps.best_mrz([scan])
    assert candidate is not None and candidate.valid
    assert candidate.number == "E12345678"
    assert candidate.rotation == rotation


@pytest.mark.parametrize("sideways", [False, True])
def test_scan_to_fill_recovers_employee_fields_from_mixed_scan(sideways):
    if not tesseract_available():
        pytest.skip("requires Tesseract")
    image = _mixed_scan(4 if sideways else 0)
    if sideways:
        image = image.transpose(Image.Transpose.ROTATE_90)
    buf = io.BytesIO()
    image.save(buf, format="PNG")
    read = read_document(buf.getvalue())
    result = run_pipeline(ocr_text=read.text, employees=[])
    assert {f.key: f.value for f in result.extraction.fields} == {
        "passport_no": "E12345678",
        "name_en": "SYNTHETICNAME EXAMPLEPASSPORTTESTDATA",
        "nationality": "الإمارات",
        "dob": "1990-01-01",
        "expiry": "2033-01-01",
    }


@pytest.mark.parametrize(
    ("nationality", "code", "label", "english"),
    [
        ("D<<", "DE", "ألمانيا", "Germany"),
        ("NOR", "NO", "النرويج", "Norway"),
        ("NLD", "NL", "هولندا", "Netherlands"),
        ("ARE", "AE", "الإمارات", "U.A.E"),
    ],
)
def test_passport_nationality_resolves_in_employee_reports(nationality, code, label, english):
    # Nationality is not the issuing state and is not part of the TD3 checksum.
    ex = extract_passport(_VALID_TD3.replace("ARE900101", nationality + "900101"))
    field = ex.field("nationality")
    assert field.value == label
    assert resolve_country(field.value).code == code
    assert nationality_en(field.value) == english


def test_shared_reader_ignores_invalid_and_conflicting_strips(monkeypatch):
    from app.core.extraction import ocr

    monkeypatch.setattr(ocr, "extract_text", lambda _: ocr.OcrResult("Cover", 0.6))
    buf = io.BytesIO()
    _mixed_scan(0).save(buf, format="PNG")
    monkeypatch.setattr(ps, "_ocrb_pass", lambda _: _BAD_TD3)
    assert read_document(buf.getvalue()).text == "Cover"

    other = _VALID_TD3.replace("E123456782", "E223456785")[:-1] + "8"
    readings = iter([_VALID_TD3, other])
    monkeypatch.setattr(ps, "_ocrb_pass", lambda _: next(readings))
    monkeypatch.setattr(
        ps, "_mrz_crops", lambda *args, **kwargs: (Image.new("L", (100, 10)) for _ in range(2))
    )
    assert read_document(buf.getvalue()).text == "Cover"


@pytest.mark.parametrize("conflict", [False, True])
def test_crop_timeout_preserves_valid_read_and_checks_remaining_strips(monkeypatch, conflict):
    from app.core.extraction import ocr

    monkeypatch.setattr(ocr, "extract_text", lambda _: ocr.OcrResult("Cover", 0.6))
    other = _VALID_TD3.replace("E123456782", "E223456785")[:-1] + "8"
    reads = [_VALID_TD3, subprocess.TimeoutExpired("ocr", 10)]
    if conflict:
        reads.append(other)
    monkeypatch.setattr(ps, "_ocrb_pass", Mock(side_effect=reads))
    monkeypatch.setattr(
        ps,
        "_mrz_crops",
        lambda image, *, sideways, generic: (
            Image.new("L", (100, 10)) for _ in range(0 if sideways else len(reads))
        ),
    )
    buf = io.BytesIO()
    _mixed_scan(0).save(buf, format="PNG")
    result = read_document(buf.getvalue())
    if conflict:
        assert result.text == "Cover"
    else:
        assert extract_passport(result.text).field("passport_no").value == "E12345678"


def test_specialist_read_avoids_unnecessary_english_pass(monkeypatch):
    monkeypatch.setattr(ps, "_ocrb_pass", lambda _: _VALID_TD3)
    monkeypatch.setattr(ps, "ocr_mrz_pass", Mock(side_effect=AssertionError("unexpected fallback")))
    assert next(ps.validated_mrz_texts(_mixed_scan(0))) == _VALID_TD3


def test_unavailable_specialist_falls_back_to_english(monkeypatch):
    monkeypatch.setattr(ps, "_ocrb_pass", Mock(side_effect=subprocess.TimeoutExpired("ocr", 10)))
    monkeypatch.setattr(ps, "ocr_mrz_pass", lambda _: _VALID_TD3)
    assert next(ps.validated_mrz_texts(_mixed_scan(0))) == _VALID_TD3


def test_validated_mrz_texts_rejects_bad_checksum(monkeypatch):
    monkeypatch.setattr(ps, "_ocrb_pass", lambda _: _BAD_TD3)
    ocr = Mock(return_value=_BAD_TD3)
    monkeypatch.setattr(ps, "ocr_mrz_pass", ocr)

    assert list(ps.validated_mrz_texts(_mixed_scan(0))) == []
    ocr.assert_called()


def test_validated_mrz_texts_does_not_ocr_blank_page(monkeypatch):
    ocr = Mock(side_effect=AssertionError("blank page must not reach OCR"))
    monkeypatch.setattr(ps, "ocr_mrz_pass", ocr)

    assert list(ps.validated_mrz_texts(Image.new("L", (1200, 900), 255))) == []
    ocr.assert_not_called()


class _FakeImg:
    """Stand-in for a PIL image; identity is all the tests need."""

    def __init__(self, tag: str) -> None:
        self.tag = tag


def test_pages_from_bytes_pdf_rasterises_and_caps(monkeypatch):
    monkeypatch.setattr(
        ps, "pdf_to_images", lambda raw, *, dpi: [_FakeImg(f"p{i}") for i in range(12)]
    )
    pages = ps.pages_from_bytes(b"%PDF-1.7 ...")
    assert len(pages) == ps.MAX_PAGES  # 12 pages capped to 8


def test_pages_from_bytes_image_returns_single(monkeypatch):
    sentinel = _FakeImg("img")
    monkeypatch.setattr(ps, "load_image", lambda raw: sentinel)
    pages = ps.pages_from_bytes(b"\xff\xd8\xff jpeg bytes")
    assert pages == [sentinel]


def test_ocr_mrz_pass_raises_when_tesseract_missing(monkeypatch):
    monkeypatch.setattr(ps, "_resolve_tesseract_cmd", lambda: None)
    with pytest.raises(OcrUnavailableError):
        ps.ocr_mrz_pass(_FakeImg("x"))


def _stub_ocr(monkeypatch, read):
    monkeypatch.setattr(ps, "_osd_rotation", lambda _: None)
    monkeypatch.setattr(ps, "_ocrb_pass", read)
    monkeypatch.setattr(ps, "ocr_mrz_pass", read)


def test_best_mrz_picks_biodata_page_over_cover(monkeypatch):
    cover = Image.new("L", (16, 12), 255)
    bio = Image.new("L", (16, 12), 128)
    _stub_ocr(monkeypatch, lambda image: _VALID_TD3 if image.getpixel((0, 0)) == 128 else _BAD_TD3)

    candidate = ps.best_mrz([cover, bio])

    assert candidate is not None and candidate.valid
    assert candidate.number == "E12345678"
    assert candidate.page_index == 1 and candidate.rotation == 0


def test_best_mrz_picks_correct_rotation(monkeypatch):
    page = Image.new("L", (16, 12), 255)
    page.putpixel((0, 0), 0)
    _stub_ocr(
        monkeypatch,
        lambda image: (
            _VALID_TD3 if image.getpixel((image.width - 1, image.height - 1)) == 0 else ""
        ),
    )

    candidate = ps.best_mrz([page])
    assert candidate is not None and candidate.valid and candidate.rotation == 180


def test_best_mrz_keeps_whole_page_fallback_when_crop_checksum_fails(monkeypatch):
    page = _mixed_scan(0)
    _stub_ocr(monkeypatch, lambda image: _VALID_TD3 if image is page else _BAD_TD3)

    candidate = ps.best_mrz([page])

    assert candidate is not None and candidate.valid and candidate.number == "E12345678"


def test_best_mrz_returns_structural_when_no_valid(monkeypatch):
    _stub_ocr(monkeypatch, lambda _: _BAD_TD3)
    candidate = ps.best_mrz([Image.new("L", (16, 12), 255)])

    assert candidate is not None and not candidate.valid
    assert candidate.confidence == pytest.approx(0.55) and candidate.number == "X7654321"


def test_best_mrz_none_when_nothing_found(monkeypatch):
    _stub_ocr(monkeypatch, lambda _: "")
    assert ps.best_mrz([Image.new("L", (16, 12), 255)]) is None


def test_best_mrz_reraises_ocr_unavailable(monkeypatch):
    def boom(_):
        raise OcrUnavailableError("no tesseract")

    _stub_ocr(monkeypatch, boom)
    with pytest.raises(OcrUnavailableError):
        ps.best_mrz([Image.new("L", (16, 12), 255)])


def test_best_printed_number_reraises_ocr_unavailable(monkeypatch):
    def boom(_page):
        raise OcrUnavailableError("no tesseract")

    monkeypatch.setattr(ps, "extract_text", boom)
    with pytest.raises(OcrUnavailableError):
        ps.best_printed_number(["p"])


def test_best_printed_number_skips_page_on_generic_error(monkeypatch):
    def flaky(page):
        if page == "bad":
            raise ValueError("tesseract choked")
        return type("R", (), {"text": "Passport No: A7654321"})

    monkeypatch.setattr(ps, "extract_text", flaky)
    got = ps.best_printed_number(["bad", "good"])
    assert got is not None and got[0] == "A7654321"


def test_best_printed_prefers_mrz_context_page(monkeypatch):
    texts = {
        "cover": "Reference Passport No: X0000000 cover sheet",
        "bio": "Passport No: A7654321\nP<UAEDOE<<JOHN<<<<<<<<<<<<<<<<<<<<<<<<",
    }
    monkeypatch.setattr(ps, "extract_text", lambda page: type("R", (), {"text": texts[page]}))
    # Guard: the cover fixture must itself yield a number, else the preference
    # assertions below would be vacuously satisfied.
    cover_only = ps.best_printed_number(["cover"])
    assert cover_only is not None and cover_only[0] == "X0000000"
    # The MRZ-context (bio) page must win over the cover's number, in either order.
    assert ps.best_printed_number(["cover", "bio"])[0] == "A7654321"
    assert ps.best_printed_number(["bio", "cover"])[0] == "A7654321"
