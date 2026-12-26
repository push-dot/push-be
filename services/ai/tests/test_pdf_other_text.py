"""The upload check reads the text of a PDF that is on no page. Every number here is made up."""

from __future__ import annotations

import io

import pytest
from pypdf import PdfReader, PdfWriter
from pypdf.annotations import FreeText, Link, Text
from pypdf.generic import (
    ArrayObject,
    DecodedStreamObject,
    DictionaryObject,
    NameObject,
    TextStringObject,
)

from app.ingest import pdf_check
from app.ingest.pdf_check import check_pdf
from tests.test_pdf_check import NUMBER, TEXT, _pdf

MASKED = "900101-1******"


def _made(change) -> bytes:
    writer = PdfWriter(clone_from=PdfReader(io.BytesIO(_pdf([TEXT]))))
    change(writer)
    out = io.BytesIO()
    writer.write(out)
    return out.getvalue()


def _dictionary(**entries) -> DictionaryObject:
    return DictionaryObject({NameObject("/" + key): value for key, value in entries.items()})


def _stream(data: bytes) -> DecodedStreamObject:
    stream = DecodedStreamObject()
    stream.set_data(data)
    return stream


def _xmp(writer) -> None:
    xml = f'<x:xmpmeta xmlns:x="adobe:ns:meta/"><x:title>{NUMBER}</x:title></x:xmpmeta>'.encode()
    writer._root_object[NameObject("/Metadata")] = writer._add_object(_stream(xml))


def _form_field(writer) -> None:
    child = writer._add_object(_dictionary(T=TextStringObject("rrn"), V=TextStringObject(NUMBER)))
    parent = writer._add_object(_dictionary(T=TextStringObject("person"), Kids=ArrayObject([child])))
    writer._root_object[NameObject("/AcroForm")] = _dictionary(Fields=ArrayObject([parent]))


def _xfa(writer) -> None:
    data = writer._add_object(_stream(f"<data><rrn>{NUMBER}</rrn></data>".encode()))
    writer._root_object[NameObject("/AcroForm")] = _dictionary(
        Fields=ArrayObject(), XFA=ArrayObject([TextStringObject("datasets"), data]))


PLACES = {
    "title": lambda w: w.add_metadata({"/Title": NUMBER}),
    "custom property": lambda w: w.add_metadata({"/EmployeeNumber": NUMBER}),
    "xmp": _xmp,
    "form field": _form_field,
    "xfa form": _xfa,
    "comment": lambda w: w.add_annotation(0, Text(rect=(50, 500, 70, 520), text=NUMBER)),
    "free text": lambda w: w.add_annotation(0, FreeText(rect=(50, 500, 300, 520), text=NUMBER)),
    "link address": lambda w: w.add_annotation(
        0, Link(rect=(50, 500, 300, 520), url="mailto:a@example.com?subject=" + NUMBER.replace("-", "%2D"))),
    "embedded file name": lambda w: w.add_attachment(f"{NUMBER}.bin", b"\xff\xfe\x00"),
    "embedded text": lambda w: w.add_attachment("notes.txt", NUMBER.encode()),
}


@pytest.mark.parametrize("place", PLACES)
async def test_a_number_outside_the_pages_is_found(place):
    found = await check_pdf(_made(PLACES[place]))
    assert (found["readable"], found["residentNumber"], found["notRead"]) == (True, True, None)
    assert MASKED in found["text"]
    assert NUMBER not in found["text"]
    assert found["text"].startswith(TEXT)


async def test_text_outside_the_pages_does_not_make_a_pdf_readable():
    writer = PdfWriter()
    writer.add_blank_page(600, 800)
    writer.add_metadata({"/Title": TEXT})
    out = io.BytesIO()
    writer.write(out)
    found = await check_pdf(out.getvalue())
    assert (found["readable"], found["residentNumber"]) == (False, False)


@pytest.mark.parametrize("algorithm", ["RC4-128", "AES-256"])
async def test_a_pdf_that_only_restricts_its_owner_is_still_read(algorithm):
    data = _made(lambda w: (w.add_metadata({"/Title": NUMBER}),
                            w.encrypt(user_password="", owner_password="owner", algorithm=algorithm)))
    found = await check_pdf(data)
    assert (found["notRead"], found["residentNumber"]) == (None, True)


def test_the_limit_holds_for_all_text_together(monkeypatch):
    data = _made(PLACES["title"])
    monkeypatch.setattr(pdf_check, "MAX_TEXT_CHARS", len(TEXT) + 5)
    assert pdf_check.inspect_pdf(data) == {"tooLong": True}
