from __future__ import annotations

import pytest

from app.harness.source_text import UNREAD_NOTES, read_source_text
from app.infrastructure.doc_render import render_docx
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
