"""Files inside a DOCX or a PDF, and the bookmarks of a PDF. Every number here is made up."""

from __future__ import annotations

import io
import zipfile
from uuid import uuid4

import pytest
from pypdf import PdfWriter
from pypdf.annotations import Link
from pypdf.generic import (
    ArrayObject,
    DecodedStreamObject,
    NameObject,
    NumberObject,
    TextStringObject,
)

from app.domain.sensitive_values import removal_reason
from app.ingest import inside, pdf_check
from app.ingest.docx_check import check_docx
from app.ingest.pdf_check import check_pdf, pdf_holds_files
from app.rag import readers
from tests.test_docx_check import _docx, _part, _run
from tests.test_pdf_check import NUMBER, TEXT, _file, _pdf
from tests.test_pdf_other_text import MASKED, _dictionary, _made

BODY = _part(_run(TEXT))


CARD = "4111111111111111"
OLE = b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"
SHEET = "word/embeddings/Microsoft_Excel_Worksheet.xlsx"


def _zip(parts: dict[str, str | bytes]) -> bytes:
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, content in parts.items():
            archive.writestr(name, content)
    return out.getvalue()


def _xlsx(*cells: str, **parts: str) -> bytes:
    row = "".join(f"<c><v>{value}</v></c>" for value in cells)
    return _zip({"xl/workbook.xml": '<workbook><sheets><sheet name="Sheet1"/></sheets></workbook>',
                 "xl/sharedStrings.xml": "<sst><si><r><t>2024</t></r><r><t> sales</t></r></si></sst>",
                 "xl/worksheets/sheet1.xml": f"<worksheet><sheetData><row>{row}</row></sheetData></worksheet>",
                 **parts})


def _slides(text: str) -> bytes:
    return _zip({"ppt/presentation.xml": "<p/>",
                 "ppt/slides/slide1.xml": f'<p:sld xmlns:p="p" xmlns:a="a"><a:p><a:r><a:t>{text}</a:t></a:r></a:p></p:sld>'})


def _resume(name: str, content: str | bytes) -> bytes:
    return _zip({"word/document.xml": BODY, "word/charts/chart1.xml": "<chart><v>12</v></chart>", name: content})


@pytest.mark.parametrize(("name", "content"), [
    (SHEET, _xlsx("1200", "1350.5", "4.11111111111111E+15")),
    ("word/embeddings/deck.pptx", _slides("portfolio")),
    ("word/embeddings/letter.docx", _docx(BODY)),
    ("word/embeddings/list.csv", "a,b\n1,2\n"),
    ("word/embeddings/paper.pdf", _pdf([TEXT])),
])
async def test_a_file_inside_that_is_read_and_holds_no_number_leaves_the_original_whole(name, content):
    found = await check_docx(_resume(name, content))
    assert (found["holdsFiles"], found["residentNumber"], found["text"]) == (False, False, None)


@pytest.mark.parametrize(("name", "content", "kind"), [
    (SHEET, _xlsx(CARD), "CARD"),
    (SHEET, _xlsx("9.001011234567E12"), "RESIDENT_NUMBER"),
    (SHEET, _xlsx("1", **{"xl/comments1.xml": f"<comments><comment><text><r><t>{NUMBER}</t></r></text></comment></comments>"}),
     "RESIDENT_NUMBER"),
    ("word/embeddings/deck.pptx", _slides(NUMBER), "RESIDENT_NUMBER"),
    ("word/embeddings/letter.docx", _docx(_part(_run(NUMBER))), "RESIDENT_NUMBER"),
    ("anywhere/notes.txt.pdf", NUMBER, "RESIDENT_NUMBER"),
])
async def test_a_number_in_a_file_inside_keeps_the_outer_text_alone(name, content, kind):
    found = await check_docx(_resume(name, content))
    assert (found["residentNumber"], found["kinds"], found["holdsFiles"]) == (True, [kind], False)
    assert found["text"].startswith(TEXT)
    assert "sales" not in found["text"]


@pytest.mark.parametrize(("name", "content"), [
    ("word/embeddings/oleObject1.bin", OLE),
    ("word/embeddings/picture.bin", b"\x89PNG\r\n\x1a\n\x00"),
    ("word/activeX/activeX1.xml", "<a/>"),
    (SHEET, b"PK\x03\x04 broken"),
    ("word/embeddings/plain.xlsx", _zip({"a.txt": "x"})),
    ("word/embeddings/outer.docx", _resume(SHEET, _xlsx("1"))),
    ("word/embeddings/mail.bin", "Content-Transfer-Encoding: base64\n\nOTAwMTAx"),
])
async def test_a_file_inside_that_nobody_read_keeps_the_text_alone(name, content):
    found = await check_docx(_resume(name, content))
    assert (found["holdsFiles"], found["residentNumber"], found["kinds"]) == (True, False, [])
    assert found["text"].startswith(TEXT)


async def test_pictures_and_printer_settings_are_not_files():
    found = await check_docx(_docx(BODY, **{
        "/word/media/image1.png": "x", "/word/printerSettings/printerSettings1.bin": "x",
        "/word/fonts/font1.odttf": "x", "/docProps/thumbnail.jpeg": "x"}))
    assert (found["holdsFiles"], found["text"]) == (False, None)


@pytest.mark.parametrize(("limit", "value"), [("MAX_FILES", 0), ("MAX_UNPACKED", 40)])
def test_over_a_limit_a_file_counts_as_not_read(monkeypatch, limit, value):
    monkeypatch.setattr(inside, limit, value)
    assert inside.inside_text(_resume(SHEET, _xlsx("1")))["unread"] is True


def test_the_parts_of_an_inner_archive_count_against_the_limit(monkeypatch):
    sheet = _xlsx("1")
    monkeypatch.setattr(inside, "MAX_UNPACKED", len(sheet) + 10)
    assert inside.inside_text(_resume(SHEET, sheet))["unread"] is True


def test_the_text_cap_holds_for_all_files_together(monkeypatch):
    monkeypatch.setattr(pdf_check, "MAX_TEXT_CHARS", 3)
    assert inside.inside_text(_resume("word/embeddings/a.csv", "12345"))["unread"] is True


def test_a_packed_attachment_is_not_unpacked_past_the_limit():
    writer = PdfWriter()
    stream = DecodedStreamObject()
    stream.set_data(b"0" * 100_000)
    packed = stream.flate_encode()
    writer._add_object(packed)
    assert pdf_check.unpacked(packed, 1000) is None
    assert pdf_check.unpacked(packed, 200_000) == b"0" * 100_000


def _attach(name: str, content: bytes):
    return lambda w: w.add_attachment(name, content)


@pytest.mark.parametrize(("content", "unread", "number"), [
    (b"<invoice><total>1200</total></invoice>", False, False),
    (f"<invoice><buyer>{NUMBER}</buyer></invoice>".encode(), False, True),
    (_xlsx(CARD), False, True),
    (_pdf([TEXT]), False, False),
    (_made(_attach("again.txt", b"x")), True, False),
    (OLE, True, False),
])
async def test_an_attachment_of_a_pdf_is_read_by_its_bytes(content, unread, number):
    data = _made(_attach("invoice.bin", content))
    found = await check_pdf(data)
    assert (found["holdsFiles"], found["residentNumber"], found["notRead"]) == (unread, number, None)
    assert (found["text"] is None) is not (unread or number)
    assert "invoice><" not in (found["text"] or "")
    assert await pdf_holds_files(data) is True


def _pinned(writer) -> None:
    note = writer._add_object(_dictionary(
        Type=NameObject("/Annot"), Subtype=NameObject("/FileAttachment"),
        Rect=ArrayObject([NumberObject(n) for n in (50, 500, 70, 520)])))
    writer.pages[0][NameObject("/Annots")] = ArrayObject([note])


async def test_a_pinned_attachment_without_content_counts_as_not_read():
    found = await check_pdf(_made(_pinned))
    assert (found["holdsFiles"], found["residentNumber"], found["notRead"]) == (True, False, None)
    assert found["text"].startswith(TEXT)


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
    (readers.DOCX, _resume("word/embeddings/oleObject1.bin", OLE)),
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


@pytest.mark.parametrize(("name", "content"), [
    ("word/embeddings/letter.docx", _zip({"word/document.xml": BODY, "word/media/image1.png": b"a picture"})),
    ("word/embeddings/sales.xlsx", _xlsx("1200", **{"xl/media/image1.png": "a picture"})),
])
async def test_a_file_inside_with_pictures_is_not_read(name, content):
    found = await check_docx(_resume(name, content))
    assert (found["holdsFiles"], found["residentNumber"]) == (True, False) and found["text"]


def _pdf_beside_text(size: tuple[int, int] | None) -> bytes:
    """One page of text, with a picture of this size drawn on it or with none."""
    commands = b"BT /F 12 Tf 50 750 Td (%s) Tj ET" % TEXT.encode()
    if size is None:
        return _file((commands, b""))
    return _file((commands + b"\nq 300 0 0 200 50 300 cm /P Do Q", bytes(size[0] * size[1])), size=size)


def _pdf_with_attachment(content: bytes) -> bytes:
    return _made(lambda writer: writer.add_attachment("paper.pdf", content))


@pytest.mark.parametrize(("size", "unread"), [((200, 100), True), ((400, 4), False), ((40, 50), False), (None, False)])
async def test_a_pdf_inside_with_a_large_picture_beside_its_text_is_not_read(size, unread):
    content = _pdf_beside_text(size)
    in_docx = await check_docx(_resume("word/embeddings/paper.pdf", content))
    in_pdf = await check_pdf(_pdf_with_attachment(content))
    assert [found["holdsFiles"] for found in (in_docx, in_pdf)] == [unread, unread]
