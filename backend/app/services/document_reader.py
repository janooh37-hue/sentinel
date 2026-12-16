from __future__ import annotations

from contextlib import closing
from dataclasses import dataclass, field
from typing import Literal, Protocol

from PIL import Image

from app.core.extraction import ocr, passport_scan
from app.core.extraction.classifier import classify
from app.core.extraction.passport_mrz import validated_td3_texts
from app.core.extraction.types import DocType
from app.core.qr import Decoded

TextSource = Literal["pdf_text", "ocr", "unavailable"]


@dataclass(frozen=True, slots=True)
class OcrPageEvidence:
    page_index: int
    text: str
    confidence: float
    language: str = "ara+eng"


@dataclass(frozen=True, slots=True)
class DocumentRead:
    text: str
    text_source: TextSource
    qr_refs: tuple[str, ...] = field(default_factory=tuple)
    codes: tuple[Decoded, ...] = field(default_factory=tuple)
    ocr_pages: tuple[OcrPageEvidence, ...] = field(default_factory=tuple)
    unavailable_reason: str | None = None


class DocumentReader(Protocol):
    def __call__(self, raw: bytes) -> DocumentRead: ...


def read_document(raw: bytes) -> DocumentRead:
    with ocr.OCR_GATE:
        qr_refs = tuple(ocr.qr_refs_from_bytes(raw))
        codes = tuple(ocr.decode_codes_from_bytes(raw))
        if raw.startswith(b"%PDF"):
            layer = ocr.pdf_text_layer(raw)
            if sum(char.isalnum() for char in layer) >= 16:
                return DocumentRead(
                    text=layer,
                    text_source="pdf_text",
                    qr_refs=qr_refs,
                    codes=codes,
                )
        pages: list[OcrPageEvidence] = []
        strips: set[str] = set()

        def read_page(index: int, image: Image.Image) -> None:
            result = ocr.extract_text(image)
            pages.append(OcrPageEvidence(index, result.text, result.confidence, result.language))
            if qr_refs or codes or index >= passport_scan.MAX_PAGES or len(strips) > 1:
                return
            kind, _, _ = classify(result.text)
            if kind not in (DocType.UNKNOWN, DocType.PASSPORT):
                return
            pairs = set(validated_td3_texts(result.text))
            strips.update(pairs or passport_scan.read_passport_strips(image))

        try:
            if raw.startswith(b"%PDF"):
                with closing(ocr.pdf_to_images(raw)) as images:
                    for index, image in enumerate(images):
                        with closing(image):
                            read_page(index, image)
            else:
                with closing(ocr.load_image(raw)) as image:
                    read_page(0, image)
        except ocr.OcrUnavailableError as exc:
            return DocumentRead(
                text="",
                text_source="unavailable",
                qr_refs=qr_refs,
                codes=codes,
                unavailable_reason=str(exc),
            )
        text = "\n".join(page.text for page in pages)
        # Keep literal page evidence. Only supplement an unambiguous passport;
        # a different document type in the packet must keep its existing route.
        if len(strips) == 1 and len(pages) <= passport_scan.MAX_PAGES:
            pair = strips.pop()
            if pair not in text and classify(text)[0] in (DocType.UNKNOWN, DocType.PASSPORT):
                text = f"{text}\n{pair}"
        return DocumentRead(
            text=text,
            text_source="ocr",
            qr_refs=qr_refs,
            codes=codes,
            ocr_pages=tuple(pages),
        )


__all__ = [
    "DocumentRead",
    "DocumentReader",
    "OcrPageEvidence",
    "TextSource",
    "read_document",
]
