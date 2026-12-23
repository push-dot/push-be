"""What POST /internal/pdf/check says about real PDFs, and that a scan is read nowhere while SCAN_OCR_ENABLED is off."""

from __future__ import annotations

import io
from uuid import UUID

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image, ImageDraw
from reportlab.lib.utils import ImageReader
from reportlab.pdfgen.canvas import Canvas

from app.api.routers.internal import router
from app.ingest import vision_text
from app.ingest.pdf_check import check_pdf

TEXT = "Backend engineer with five years of payment systems"
# A made-up number: 1 January 1990.
NUMBER = "900101-1234567"


def _photo(words: str = "SCANNED PAGE") -> ImageReader:
    image = Image.new("RGB", (600, 800), "white")
    ImageDraw.Draw(image).text((60, 100), words, fill="black")
    return ImageReader(image)


def _pdf(*pages) -> bytes:
    """Each page is a list of drawings: a text line or a picture."""
    out = io.BytesIO()
    canvas = Canvas(out, pagesize=(600, 800))
    for drawings in pages:
        for at, item in enumerate(drawings):
            if isinstance(item, str):
                canvas.drawString(50, 750 - 20 * at, item)
            else:
                canvas.drawImage(item, 0, 0, 600, 800)
        canvas.showPage()
    canvas.save()
    return out.getvalue()


@pytest.mark.parametrize(("pages", "readable", "scanned"), [
    ([[TEXT]], True, False),
    ([[_photo()]], False, True),
    # Readable pages and one scanned page.
    ([[TEXT], [_photo()], [TEXT]], True, True),
    # A page number on a scan does not make it readable text.
    ([[TEXT], [_photo(), "- 2 -"]], True, True),
    # A cover with a short title, a blank page and a page of white are no scans.
    ([["Portfolio"], [], [ImageReader(Image.new("RGB", (60, 80), "white"))], [TEXT]], True, False),
    # A picture on a page that has text.
    ([[_photo(), TEXT]], True, False),
])
async def test_which_pages_count_as_a_scan(pages, readable, scanned):
    found = await check_pdf(_pdf(*pages))
    assert found == {"readable": readable, "scannedPage": scanned, "residentNumber": False, "text": None}


async def test_text_drawn_as_lines_counts_as_a_scan():
    out = io.BytesIO()
    canvas = Canvas(out, pagesize=(600, 800))
    for x in range(50, 500, 20):
        canvas.line(x, 700, x + 10, 720)
    canvas.save()
    assert (await check_pdf(out.getvalue()))["scannedPage"] is True


async def test_a_number_comes_back_masked():
    found = await check_pdf(_pdf([TEXT, f"ID {NUMBER}"]))
    assert found["residentNumber"] is True
    assert "900101-1******" in found["text"]
    assert NUMBER not in found["text"]
    assert TEXT in found["text"]


@pytest.mark.parametrize("data", [b"", b"%PDF-1.7 broken", b"no pdf"])
async def test_a_file_that_cannot_be_opened_is_not_readable(data):
    assert await check_pdf(data) == {"readable": False, "scannedPage": False, "residentNumber": False, "text": None}


def test_the_route_is_internal():
    app = FastAPI()
    app.include_router(router)
    client = TestClient(app)
    body = _pdf([TEXT])
    assert client.post("/internal/pdf/check", content=body).status_code == 404
    answer = client.post("/internal/pdf/check", content=body, headers={"x-push-internal": "1"})
    assert answer.status_code == 200
    assert answer.json()["data"]["readable"] is True


async def test_a_stored_scan_is_not_sent_while_the_setting_is_off(monkeypatch):
    monkeypatch.delenv("SCAN_OCR_ENABLED", raising=False)
    # Development too: the setting is off on staging.
    monkeypatch.setenv("APP_ENV", "development")
    written = []

    class Db:
        def q(self):
            return self

        async def fetchrow(self, *_args):
            return {"object_key": "k", "mime_type": "application/pdf", "ocr_text": None, "agreed": True, "needs": None,
                    "is_employer": False}

        async def execute(self, sql, *args):
            written.append((sql.split(" SET ")[1].split(" ")[0], args[-1]))

    async def fail(*_args, **_kwargs):
        raise AssertionError("a page image was made")

    monkeypatch.setattr(vision_text, "vision_read_pdf", fail)
    monkeypatch.setattr(vision_text, "render_pdf_pages", fail)
    user = UUID("88888888-8888-4888-8888-888888888888")
    assert await vision_text.ensure_ocr_text(Db(), user, user, config=None, plan="FREE") == ""
    # Stored empty: a finished reading that found nothing, so the app does not ask for an agreement.
    assert written == [("ocr_text", "")]
