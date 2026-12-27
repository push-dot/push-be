"""What POST /internal/pdf/check says about real PDFs, and that a scan is read nowhere while SCAN_OCR_ENABLED is off."""

from __future__ import annotations

import zlib
from uuid import UUID

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.api.routers.internal import router
from app.ingest import vision_text
from app.ingest.pdf_check import check_pdf

TEXT = "Backend engineer with five years of payment systems"
# A made-up number: 1 January 1990.
NUMBER = "900101-1234567"


# CI has no library that writes PDFs, so the few objects are written here. A picture is its grey values.
PHOTO = bytes([255] * 1000 + [0] * 1000)
WHITE = bytes([255] * 2000)


def _file(*pages: tuple[bytes, bytes], size: tuple[int, int] = (40, 50)) -> bytes:
    """(drawing commands, grey picture named /P) for each page."""
    objects = [b"<</Type/Catalog/Pages 2 0 R>>", b"", b"<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>"]
    kids = []
    for commands, picture in pages:
        at = len(objects) + 1
        kids.append(b"%d 0 R" % at)
        packed = zlib.compress(picture)
        objects += [
            b"<</Type/Page/Parent 2 0 R/MediaBox[0 0 600 800]/Contents %d 0 R"
            b"/Resources<</Font<</F 3 0 R>>/XObject<</P %d 0 R>>>>>>" % (at + 1, at + 2),
            b"<</Length %d>>stream\n%s\nendstream" % (len(commands), commands),
            b"<</Type/XObject/Subtype/Image/Width %d/Height %d/ColorSpace/DeviceGray/BitsPerComponent 8"
            b"/Filter/FlateDecode/Length %d>>stream\n%s\nendstream" % (*size, len(packed), packed),
        ]
    objects[1] = b"<</Type/Pages/Kids[%s]/Count %d>>" % (b" ".join(kids), len(kids))
    out, starts = b"%PDF-1.7\n", []
    for number, body in enumerate(objects, 1):
        starts.append(len(out))
        out += b"%d 0 obj%s endobj\n" % (number, body)
    table = b"".join(b"%010d 00000 n \n" % start for start in starts)
    return out + (b"xref\n0 %d\n0000000000 65535 f \n%strailer<</Size %d/Root 1 0 R>>\nstartxref\n%d\n%%%%EOF"
                  % (len(objects) + 1, table, len(objects) + 1, len(out)))


def _pdf(*pages) -> bytes:
    """Each page is a list of drawings: a text line or a picture."""
    made = []
    for drawings in pages:
        commands = [b"BT /F 12 Tf 50 %d Td (%s) Tj ET" % (750 - 20 * at, item.encode()) if isinstance(item, str)
                    else b"q 600 0 0 800 0 0 cm /P Do Q" for at, item in enumerate(drawings)]
        made.append((b"\n".join(commands), next((item for item in drawings if isinstance(item, bytes)), WHITE)))
    return _file(*made)


@pytest.mark.parametrize(("pages", "readable", "scanned"), [
    ([[TEXT]], True, False),
    ([[PHOTO]], False, True),
    # Readable pages and one scanned page.
    ([[TEXT], [PHOTO], [TEXT]], True, True),
    # A page number on a scan does not make it readable text.
    ([[TEXT], [PHOTO, "- 2 -"]], True, True),
    # A cover with a short title, a blank page and a page of white are no scans.
    ([["Portfolio"], [], [WHITE], [TEXT]], True, False),
    # A picture on a page that has text.
    ([[PHOTO, TEXT]], True, False),
])
async def test_which_pages_count_as_a_scan(pages, readable, scanned):
    found = await check_pdf(_pdf(*pages))
    assert found == {"readable": readable, "scannedPage": scanned, "residentNumber": False, "kinds": [], "holdsFiles": False, "text": None, "notRead": None}


async def test_text_drawn_as_lines_counts_as_a_scan():
    lines = b"\n".join(b"%d 700 m %d 720 l S" % (x, x + 10) for x in range(50, 500, 20))
    assert (await check_pdf(_file((lines, WHITE))))["scannedPage"] is True


async def test_a_number_comes_back_masked():
    found = await check_pdf(_pdf([TEXT, f"ID {NUMBER}"]))
    assert found["residentNumber"] is True
    assert "900101-1******" in found["text"]
    assert NUMBER not in found["text"]
    assert TEXT in found["text"]


@pytest.mark.parametrize("data", [b"", b"%PDF-1.7 broken", b"no pdf"])
async def test_a_file_that_cannot_be_opened_is_not_readable(data):
    assert await check_pdf(data) == {"readable": False, "scannedPage": False, "residentNumber": False, "kinds": [], "holdsFiles": False, "text": None, "notRead": "LOCKED_OR_DAMAGED"}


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
