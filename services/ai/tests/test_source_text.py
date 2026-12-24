from __future__ import annotations

import io
import socket
import zipfile

import pytest

from app.harness.source_text import UNREAD_NOTES, read_source_text
from app.infrastructure.doc_render import render_docx
from app.rag import readers
from app.rag.readers import DOCX
from tests.r2_fake import object_key

USER = "88888888-8888-4888-8888-888888888888"
SOURCE = "13131313-1313-4313-8313-131313131313"


class _Db:
    def __init__(self, row):
        self.row = row

    def q(self):
        return self

    async def fetchrow(self, _sql, *args):
        return self.row


def _row(text: str, *, mime="text/plain", name="resume.txt", ocr_text=None, unread=None) -> dict:
    row = {"file_name": name, "mime_type": mime, "object_key": object_key(text.encode()), "unread": unread}
    if ocr_text is not None:
        row["ocr_text"] = ocr_text
    return row


async def test_reads_a_readable_text_source():
    text = "결제 플랫폼 백엔드 개발자입니다. 주문 API를 만들었습니다."
    found = await read_source_text(_Db(_row(text)), USER, SOURCE)
    assert found == {"title": "resume.txt", "text": text}


@pytest.mark.parametrize("text", ["", "짧음", "�" * 30])
async def test_an_unreadable_source_is_an_error_not_text(text):
    found = await read_source_text(_Db(_row(text)), USER, SOURCE)
    assert found == {"error": "UNREADABLE_SOURCE"}


async def test_stored_ocr_text_is_returned_without_re_extracting(monkeypatch):
    async def no_extract(_data):
        raise AssertionError("OCR text must avoid pdf extraction")

    monkeypatch.setattr("app.harness.source_text.read_pdf_text", no_extract)
    row = _row("", mime="application/pdf", name="cv.pdf", ocr_text="읽은 이력서 본문입니다.")
    found = await read_source_text(_Db(row), USER, SOURCE)
    assert found == {"title": "cv.pdf", "text": "읽은 이력서 본문입니다."}


async def test_an_image_only_pdf_without_ocr_text_stays_unreadable(monkeypatch):
    async def empty(_data):
        return ""

    monkeypatch.setattr("app.harness.source_text.read_pdf_text", empty)
    found = await read_source_text(
        _Db(_row("", mime="application/pdf", name="cv.pdf")), USER, SOURCE)
    assert found == {"error": "UNREADABLE_SOURCE"}


@pytest.mark.parametrize("code", ["CONSENT_REQUIRED", "AI_TRANSFER_UPDATE_REQUIRED", "TRY_AGAIN"])
async def test_an_unread_scan_names_the_reason_and_what_to_tell_the_user(monkeypatch, code):
    async def empty(_data):
        return ""

    monkeypatch.setattr("app.harness.source_text.read_pdf_text", empty)
    found = await read_source_text(
        _Db(_row("", mime="application/pdf", name="cv.pdf", unread=code)), USER, SOURCE)
    assert found == {"error": code, "note": UNREAD_NOTES[code]}


async def test_an_unsupported_type_is_an_error():
    found = await read_source_text(
        _Db(_row("body", mime="application/zip", name="a.zip")), USER, SOURCE
    )
    assert found == {"error": "UNSUPPORTED_TYPE"}


async def test_a_missing_source_or_bad_id_is_none():
    assert await read_source_text(_Db(None), USER, SOURCE) is None
    assert await read_source_text(_Db(_row("x" * 30)), USER, "not-a-uuid") is None
    assert await read_source_text(None, USER, SOURCE) is None


async def test_reads_a_word_file_with_the_registration_number_masked():
    text = "결제 플랫폼 백엔드 개발자입니다. 900101-1234568"
    row = {**_row("", mime=DOCX, name="cv.docx"), "object_key": object_key(render_docx([text]))}
    found = await read_source_text(_Db(row), USER, SOURCE)
    assert "결제 플랫폼 백엔드 개발자입니다." in found["text"]
    assert "1234568" not in found["text"]


async def test_a_broken_word_file_is_unreadable():
    found = await read_source_text(_Db(_row("not a zip", mime=DOCX, name="cv.docx")), USER, SOURCE)
    assert found == {"error": "UNREADABLE_SOURCE"}


_W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
_BODY = "결제 플랫폼 백엔드 개발자입니다. 주문 API를 만들었습니다."


def _word(text: str = _BODY, *, before: str = "", extra: dict[str, str] | None = None) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr(
            "word/document.xml",
            f"{before}<w:document {_W}><w:body><w:p><w:r><w:t>{text}</w:t></w:r></w:p></w:body></w:document>")
        for name, content in (extra or {}).items():
            archive.writestr(name, content)
    return buf.getvalue()


async def _read_word(data: bytes) -> dict | None:
    row = {"file_name": "cv.docx", "mime_type": DOCX, "object_key": object_key(data), "unread": None}
    return await read_source_text(_Db(row), USER, SOURCE)


async def test_a_small_word_file_that_unpacks_to_a_huge_one_is_refused():
    data = _word(" " * (readers.MAX_DOCX_XML + 1))
    assert len(data) < 100_000
    assert await _read_word(data) == {"error": "UNREADABLE_SOURCE"}


@pytest.mark.parametrize("encoding", ["utf-8", "utf-16"])
@pytest.mark.parametrize("entity", ['SYSTEM "file://{path}"', '"inside"'])
async def test_a_word_file_that_declares_entities_is_refused(tmp_path, entity, encoding):
    secret = tmp_path / "secret.txt"
    secret.write_text("TOP-SECRET")
    head = f'<?xml version="1.0" encoding="{encoding}"?>'
    doctype = f"<!DOCTYPE d [<!ENTITY x {entity.format(path=secret)}>]>"
    xml = f"{head}{doctype}<w:document {_W}><w:p><w:t>{_BODY}&x;</w:t></w:p></w:document>"
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as archive:
        archive.writestr("word/document.xml", xml.encode(encoding))
    assert await _read_word(buf.getvalue()) == {"error": "UNREADABLE_SOURCE"}


async def test_a_word_file_with_outside_links_opens_no_connection(monkeypatch):
    def no_network(*_args, **_kwargs):
        raise AssertionError("reading a Word file opened a network connection")

    monkeypatch.setattr(socket, "getaddrinfo", no_network)
    monkeypatch.setattr(socket.socket, "connect", no_network)
    links = (
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="r1" Type="attachedTemplate" Target="http://127.0.0.1:9/t.dotx" TargetMode="External"/>'
        "</Relationships>")
    found = await _read_word(_word(extra={
        "word/_rels/document.xml.rels": links, "word/_rels/settings.xml.rels": links}))
    assert found == {"title": "cv.docx", "text": _BODY}


async def test_a_word_file_cut_in_half_is_unreadable():
    data = _word()
    assert await _read_word(data[: len(data) // 2]) == {"error": "UNREADABLE_SOURCE"}


async def test_a_word_file_whose_original_was_removed_is_never_opened_again(monkeypatch):
    """The removal swaps the stored file for its masked text; the reader only knows that new file."""
    def no_word(_data):
        raise AssertionError("the original was opened")

    monkeypatch.setattr("app.harness.source_text.docx_text", no_word)
    masked = f"{_BODY} ******-*******"
    found = await read_source_text(_Db(_row(masked, name="cv.txt")), USER, SOURCE)
    assert found == {"title": "cv.txt", "text": masked}


async def test_a_word_file_whose_stored_bytes_are_gone_is_unreadable():
    row = {"file_name": "cv.docx", "mime_type": DOCX, "object_key": "test/removed", "unread": None}
    assert await read_source_text(_Db(row), USER, SOURCE) == {"error": "UNREADABLE_SOURCE"}
