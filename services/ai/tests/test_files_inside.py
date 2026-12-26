"""A file inside a DOCX or a PDF, and the bookmarks of a PDF. Every number here is made up."""

from __future__ import annotations

from uuid import uuid4

import pytest
from pypdf.annotations import Link
from pypdf.generic import ArrayObject, NameObject, NumberObject, TextStringObject

from app.domain.sensitive_values import removal_reason
from app.ingest.docx_check import check_docx
from app.ingest.pdf_check import check_pdf, pdf_holds_files
from app.rag import readers
from tests.test_docx_check import _docx, _part, _run
from tests.test_pdf_check import NUMBER, TEXT, _pdf
from tests.test_pdf_other_text import MASKED, _dictionary, _made

BODY = _part(_run(TEXT))


@pytest.mark.parametrize("part", [
    "word/embeddings/oleObject1.bin", "word/embeddings/sheet.xlsx", "word/activeX/activeX1.xml",
    "word/attached.PDF", "customXml/inside.docx", "ppt.pptx", "word/blob.bin",
])
async def test_a_docx_with_a_file_inside_keeps_only_its_text(part):
    found = await check_docx(_docx(BODY, **{"/" + part: "<a/>"}))
    assert (found["holdsFiles"], found["residentNumber"], found["kinds"]) == (True, False, [])
    assert found["text"].startswith(TEXT)


async def test_pictures_and_printer_settings_are_not_files():
    found = await check_docx(_docx(BODY, **{
        "/word/media/image1.png": "x", "/word/printerSettings/printerSettings1.bin": "x",
        "/word/fonts/font1.odttf": "x", "/docProps/thumbnail.jpeg": "x"}))
    assert (found["holdsFiles"], found["text"]) == (False, None)


def _pinned(writer) -> None:
    note = writer._add_object(_dictionary(
        Type=NameObject("/Annot"), Subtype=NameObject("/FileAttachment"),
        Rect=ArrayObject([NumberObject(n) for n in (50, 500, 70, 520)])))
    writer.pages[0][NameObject("/Annots")] = ArrayObject([note])


@pytest.mark.parametrize("change", [lambda w: w.add_attachment("a.bin", b"\xff\xfe\x00"), _pinned])
async def test_a_pdf_with_an_attached_file_keeps_only_its_text(change):
    data = _made(change)
    found = await check_pdf(data)
    assert (found["holdsFiles"], found["residentNumber"], found["notRead"]) == (True, False, None)
    assert found["text"].startswith(TEXT)
    assert await pdf_holds_files(data) is True


async def test_an_ordinary_pdf_stays_whole():
    data = _pdf([TEXT])
    found = await check_pdf(data)
    assert (found["holdsFiles"], found["text"]) == (False, None)
    assert await pdf_holds_files(data) is False
    assert await pdf_holds_files(b"not a pdf") is False


def _bookmark(writer) -> None:
    parent = writer.add_outline_item("Career", 0)
    writer.add_outline_item(NUMBER, 0, parent=parent)


def _bookmark_address(writer) -> None:
    link = Link(rect=(0, 0, 1, 1), url="mailto:a@example.com?subject=" + NUMBER.replace("-", "%2D"))
    item = writer.add_outline_item("Mail", 0).get_object()
    del item[NameObject("/A")]
    item[NameObject("/A")] = _dictionary(S=NameObject("/URI"), URI=TextStringObject(link["/A"]["/URI"]))


@pytest.mark.parametrize("change", [_bookmark, _bookmark_address])
async def test_a_number_in_a_bookmark_is_found(change):
    found = await check_pdf(_made(change))
    assert (found["readable"], found["residentNumber"]) == (True, True)
    assert MASKED in found["text"]
    assert NUMBER not in found["text"]


@pytest.mark.parametrize(("mime", "data"), [
    ("application/pdf", _made(_pinned)),
    (readers.DOCX, _docx(BODY, **{"/word/embeddings/oleObject1.bin": "x"})),
])
async def test_the_later_read_of_a_stored_file_says_that_a_file_is_inside(monkeypatch, mime, data):
    async def stored(_row):
        return data

    class Query:
        async def fetchrow(self, *_args):
            return {"user_id": uuid4(), "mime_type": mime, "ocr_text": ""}

    monkeypatch.setattr(readers, "stored_bytes", stored)
    source = await readers.read_source(Query(), uuid4())
    assert (source["holds_files"], source["resident_number"]) == (True, False)


def test_the_reason_without_a_number_is_the_files():
    assert removal_reason([]) == "HOLDS_FILES"
    assert removal_reason(["RESIDENT_NUMBER"]) == "RESIDENT_NUMBER"
    assert removal_reason(["ACCOUNT"]) == "SENSITIVE_NUMBER"
