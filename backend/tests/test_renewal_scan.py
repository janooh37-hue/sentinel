import io
import subprocess

import pymupdf
import pytest
from PIL import Image, ImageDraw, ImageFont

from app.api.errors import AppError
from app.core.extraction import ocr, passport_scan
from app.services import renewal_scan
from app.services.expiry_renewal import _extract
from tests.test_passport_scan import _VALID_TD3, _mixed_scan


def image_pdf(image: Image.Image, stamp: str = "Scanned with an office scanner") -> bytes:
    with pymupdf.open() as doc, io.BytesIO() as data:
        image.save(data, format="PNG")
        page = doc.new_page(width=image.width * 72 / 200, height=image.height * 72 / 200)
        page.insert_image(page.rect, stream=data.getvalue())
        if stamp:
            page.insert_text((4, 12), stamp, fontsize=8)
        return doc.tobytes()


def test_searchable_renewal_needs_no_barcode_or_raster_pass(monkeypatch):
    def reject(*args, **kwargs):
        pytest.fail("searchable ID documents must not be rasterized")

    monkeypatch.setattr(ocr, "pdf_to_images", reject)
    with pymupdf.open() as doc:
        doc.new_page().insert_text((25, 30), _VALID_TD3, fontname="cour")
        result = _extract(doc.tobytes(), "passport")
    assert result.field("passport_no").value == "E12345678"
    assert result.field("expiry").value == "2033-01-01"


@pytest.mark.skipif(not ocr.tesseract_available(), reason="requires Tesseract")
def test_rotated_passport_behind_scanner_text_reads_both_fields():
    image = _mixed_scan(4).transpose(Image.Transpose.ROTATE_90)
    result = _extract(image_pdf(image), "passport")
    assert result.field("passport_no").value == "E12345678"
    assert result.field("expiry").value == "2033-01-01"


@pytest.mark.skipif(not ocr.tesseract_available(), reason="requires Tesseract")
@pytest.mark.parametrize("rotation", [0, 90, 180, 270])
def test_scanned_passport_conflicting_printed_expiry_requires_correction(rotation):
    image = _mixed_scan(0)
    ImageDraw.Draw(image).text(
        (1040, 570), "Expiry Date: 19 SEP 2031", font=ImageFont.load_default(size=28), fill=0
    )
    result = _extract(image_pdf(image.rotate(rotation, expand=True)), "passport")
    assert result.field("passport_no").value == "E12345678"
    assert result.field("expiry") is None


def test_searchable_zone_does_not_hide_a_conflicting_printed_scan(monkeypatch):
    raw = image_pdf(Image.new("L", (1480, 900), 255), stamp="")
    with pymupdf.open(stream=raw, filetype="pdf") as doc:
        doc[0].insert_text((20, 30), _VALID_TD3, fontname="cour")
        raw = doc.tobytes()
    monkeypatch.setattr(renewal_scan, "_page_text", lambda *_: "Expiry Date: 19 SEP 2031")
    result = _extract(raw, "passport")
    assert result.field("passport_no").value == "E12345678"
    assert result.field("expiry") is None


@pytest.mark.parametrize("different_number", [True, False])
def test_searchable_id_must_agree_with_visible_scan(monkeypatch, different_number):
    layer = "Resident Identity Card 784-1990-1234567-1\nExpiry Date: 19/09/2031"
    raw = image_pdf(Image.new("L", (1200, 720), 255), stamp=layer)
    visible = layer.replace("567-1", "567-2") if different_number else layer.replace("2031", "2032")
    monkeypatch.setattr(renewal_scan, "_page_text", lambda *_: visible)
    if different_number:
        with pytest.raises(AppError) as exc:
            _extract(raw, "uae_id")
        assert exc.value.code == "RENEWAL_IDENTITY"
    else:
        result = _extract(raw, "uae_id")
        assert result.field("uae_id_no").value == "784-1990-1234567-1"
        assert result.field("expiry") is None


def test_noisy_duplicate_strips_do_not_hide_another_passport(monkeypatch):
    other = _VALID_TD3.replace("E123456782", "E223456785")[:-1] + "8"
    readings = iter([_VALID_TD3, _VALID_TD3.replace("EXAMPLE", "EXAMPKE"), other])

    def crops(image, *, sideways, generic):
        for _ in range(0 if sideways else 3):
            yield Image.new("L", (100, 10))

    monkeypatch.setattr(passport_scan, "_mrz_crops", crops)
    monkeypatch.setattr(passport_scan, "_ocrb_pass", lambda *args, **kwargs: next(readings))
    monkeypatch.setattr(renewal_scan, "_page_text", lambda *_: "")
    with pytest.raises(AppError) as exc:
        _extract(image_pdf(_mixed_scan(0)), "passport")
    assert exc.value.code == "RENEWAL_IDENTITY"


def test_timeout_checking_printed_dates_never_approves_a_zone_alone(monkeypatch):
    def timeout(*args):
        raise ocr.OcrTimeoutError()

    monkeypatch.setattr(passport_scan, "_ocrb_pass", lambda *args, **kwargs: _VALID_TD3)
    monkeypatch.setattr(renewal_scan, "_page_text", timeout)
    with pytest.raises(AppError) as exc:
        _extract(image_pdf(_mixed_scan(0)), "passport")
    assert exc.value.code == "RENEWAL_INCOMPLETE"


@pytest.mark.skipif(not ocr.tesseract_available(), reason="requires Tesseract")
def test_scanned_id_with_unrelated_text_layer_reads_the_labelled_expiry(monkeypatch):
    def reject(*args, **kwargs):
        pytest.fail("an identified Emirates ID should not trigger passport strip OCR")

    monkeypatch.setattr(passport_scan, "read_passport_strips", reject)
    with pymupdf.open() as doc:
        page = doc.new_page(width=450, height=260)
        page.insert_text(
            (15, 50),
            "RESIDENT IDENTITY CARD\n784-1990-1234567-1\nDate of Birth: 01/01/1990\n"
            "DATE OF EXPIRY: 19/09/2031",
            fontsize=16,
        )
        image = Image.open(io.BytesIO(page.get_pixmap(dpi=200).tobytes()))
        result = _extract(image_pdf(image), "uae_id")
    assert result.field("uae_id_no").value.replace("-", "") == "784199012345671"
    assert result.field("expiry").value == "2031-09-19"


def test_file_shares_one_ocr_deadline_and_does_not_suggest_incomplete_expiry(monkeypatch):
    raw = image_pdf(Image.new("L", (400, 300), 255), stamp="")
    with pymupdf.open(stream=raw, filetype="pdf") as doc:
        doc.fullcopy_page(0)
        raw = doc.tobytes()
    deadlines = []

    def read(image, deadline):
        deadlines.append(deadline)
        if len(deadlines) == 2:
            raise ocr.OcrTimeoutError()
        return "Resident Identity Card 784-1990-1234567-1\nExpiry Date: 19/09/2031"

    monkeypatch.setattr(renewal_scan, "_page_text", read)
    with pytest.raises(AppError) as exc:
        _extract(raw, "uae_id")
    assert len(deadlines) == 2 and deadlines[0] == deadlines[1]
    assert exc.value.code == "RENEWAL_INCOMPLETE"


def test_timed_out_ocr_blocks_filing_without_retrying_or_leaking_capacity(monkeypatch):
    from threading import BoundedSemaphore

    gate = BoundedSemaphore(1)
    monkeypatch.setattr(ocr, "OCR_GATE", gate)
    monkeypatch.setattr(ocr, "_resolve_tesseract_cmd", lambda: "tesseract")
    calls = []

    def timeout(command, **kwargs):
        calls.append(kwargs["timeout"])
        raise subprocess.TimeoutExpired(command, kwargs["timeout"])

    monkeypatch.setattr(subprocess, "run", timeout)
    raw = image_pdf(Image.new("L", (400, 300), 255))
    with pytest.raises(AppError) as exc:
        _extract(raw, "uae_id")
    assert len(calls) == 1 and 0 < calls[0] <= renewal_scan._OCR_SECONDS
    assert exc.value.code == "RENEWAL_INCOMPLETE"
    assert gate.acquire(blocking=False)


def test_busy_scanner_is_retryable_not_an_unvalidated_manual_review(monkeypatch):
    from threading import BoundedSemaphore

    gate = BoundedSemaphore(1)
    monkeypatch.setattr(ocr, "OCR_GATE", gate)
    monkeypatch.setattr(renewal_scan, "_QUEUE_SECONDS", 0.0)
    raw = image_pdf(Image.new("L", (400, 300), 255))
    with gate, pytest.raises(AppError) as exc:
        _extract(raw, "passport")
    assert exc.value.http_status == 503
    assert exc.value.code == "RENEWAL_BUSY"


def test_searchable_cover_does_not_hide_scanned_id_or_trigger_extra_page_ocr(monkeypatch):
    with pymupdf.open() as doc:
        doc.new_page().insert_text((20, 30), "Document control transmittal")
        with pymupdf.open(stream=image_pdf(Image.new("L", (400, 300), 255))) as scanned:
            doc.insert_pdf(scanned)
        raw = doc.tobytes()
    seen = []

    def read(image, deadline):
        seen.append(image.size)
        return "Resident Identity Card 784-1990-1234567-1\nExpiry Date: 19/09/2031"

    monkeypatch.setattr(renewal_scan, "_page_text", read)
    result = _extract(raw, "uae_id")
    assert seen == [(400, 300)]
    assert result.field("expiry").value == "2031-09-19"
