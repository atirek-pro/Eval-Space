"""RAG Playground: reading PDFs, one class per "type of data" the user picks.

- PdfReader ("pdf"): the text of each page, read with PyMuPDF (fast).
- MultimodalPdfReader ("multimodal"): read with Unstructured's layout model ("hi_res"), which finds the text, each
  table (kept as HTML, so rows and columns survive) and each picture (described in words by Gemini, so it can be
  searched like text). Needs Poppler and Tesseract installed on the server.

read() returns sections: {"source": file name, "page": 1-based page number, "kind": "text" | "table" | "image",
"text": ...}. The reading runs in a worker thread so the event loop stays free.
"""
import asyncio
import base64
import io
import re
from collections import defaultdict

import pymupdf
from google.genai import types
from PIL import Image
from unstructured.partition.pdf import partition_pdf

from config import get_settings
from eval_features.compare_models.llm import get_gemini_client

MIN_IMAGE_SIDE = 100  # pixels: smaller pictures are icons, bullets or lines, not content
IMAGE_PROMPT = (
    "This picture is from a document. Describe what it shows in a few sentences, including any text, numbers, "
    "labels or chart values in it, so the description can be searched."
)


class PdfUnreadable(Exception):
    """A PDF that's damaged or password-protected. The message is safe to show the user."""


class PdfReader:
    """Text only: one section per page that has text."""

    kind = "pdf"

    async def read(self, name: str, data: bytes) -> list[dict]:
        return await asyncio.to_thread(self._read, name, data)

    def _read(self, name: str, data: bytes) -> list[dict]:
        with open_pdf(name, data) as doc:
            return [_section(name, page.number + 1, "text", text) for page in doc if (text := page.get_text().strip())]


class MultimodalPdfReader(PdfReader):
    """Text, tables and pictures, found by Unstructured. Pictures are described by Gemini after the PDF is read."""

    kind = "multimodal"

    async def read(self, name: str, data: bytes) -> list[dict]:
        elements = await asyncio.to_thread(self._partition, name, data)
        text_by_page = defaultdict(list)
        sections = []
        for element in elements:
            page = element.metadata.page_number or 1
            if element.category == "Table":
                table = _table(element)
                if table:
                    sections.append(_section(name, page, "table", table))
            elif element.category == "Image":
                picture = _picture(element)
                if picture:
                    sections.append(_section(name, page, "image", await describe_image(*picture)))
            elif element.text.strip():
                text_by_page[page].append(element.text.strip())
        sections += [_section(name, page, "text", "\n".join(lines)) for page, lines in text_by_page.items()]
        order = {"text": 0, "table": 1, "image": 2}  # per page: the text first, then its tables, then its pictures
        return sorted((s for s in sections if s["text"]), key=lambda s: (s["page"], order[s["kind"]]))

    def _partition(self, name: str, data: bytes):
        with open_pdf(name, data):  # damaged or locked PDFs get a clear message before the slow part
            pass
        return partition_pdf(
            file=io.BytesIO(data),
            strategy="hi_res",  # the layout model: needed to find tables and pictures
            languages=["eng"],  # for the OCR of scanned text
            infer_table_structure=True,  # tables come back as HTML too
            extract_image_block_types=["Image"],
            extract_image_block_to_payload=True,  # pictures come back as base64, not files on disk
        )


READERS = {reader.kind: reader for reader in (PdfReader, MultimodalPdfReader)}


def get_reader(kind: str) -> PdfReader:
    return READERS[kind]()


def open_pdf(name: str, data: bytes) -> pymupdf.Document:
    """Opens the PDF with PyMuPDF. Raises PdfUnreadable if it's damaged or password-protected."""
    try:
        doc = pymupdf.open(stream=data, filetype="pdf")
    except (pymupdf.FileDataError, RuntimeError):
        raise PdfUnreadable(f"{name} couldn't be read. It may be damaged.")
    if doc.needs_pass:
        doc.close()
        raise PdfUnreadable(f"{name} is password-protected.")
    return doc


async def describe_image(data: bytes, mime_type: str) -> str:
    """Gemini's description of a picture. Raises LLMNotConfigured, or the SDK's errors if the call fails."""
    response = await get_gemini_client().aio.models.generate_content(
        model=get_settings().gemini_model,
        contents=[types.Part.from_bytes(data=data, mime_type=mime_type), IMAGE_PROMPT],
    )
    return (response.text or "").strip()


def _table(element) -> str:
    """The table as HTML (rows and columns kept), or its plain text when the table model left the cells empty."""
    html = (element.metadata.text_as_html or "").strip()
    if html and re.sub(r"<[^>]+>", "", html).strip():
        return html
    return element.text.strip()


def _picture(element) -> tuple[bytes, str] | None:
    """The picture's bytes and type, or None when there's none or it's too small to be content."""
    encoded = element.metadata.image_base64
    if not encoded:
        return None
    data = base64.b64decode(encoded)
    if min(Image.open(io.BytesIO(data)).size) < MIN_IMAGE_SIDE:
        return None
    return data, element.metadata.image_mime_type or "image/jpeg"


def _section(name: str, page: int, kind: str, text: str) -> dict:
    return {"source": name, "page": page, "kind": kind, "text": text}
