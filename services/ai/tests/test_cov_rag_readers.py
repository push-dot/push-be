import io
import zipfile
from uuid import UUID

import pytest

from app.rag import readers
from app.rag.readers import DOCX, docx_text, read_posting, read_source
from tests.r2_fake import object_key

SOURCE = UUID("55555555-5555-4555-8555-555555555555")
POSTING = UUID("66666666-6666-4666-8666-666666666666")
USER = UUID("33333333-3333-4333-8333-333333333333")
COMPANY = UUID("77777777-7777-4777-8777-777777777777")
W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'


def make_docx(body: str) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as archive:
        archive.writestr("word/document.xml", f"<w:document {W}><w:body>{body}</w:body></w:document>")
    return buf.getvalue()


class RowQuery:
    def __init__(self, row):
        self.row = row
        self.calls = []

    async def fetchrow(self, sql, *args):
        self.calls.append((sql, args))
        return self.row


def source_row(mime, content):
    return {"id": SOURCE, "user_id": USER, "mime_type": mime, "file_name": "f", "path": "p",
            "object_key": object_key(content)}


def test_docx_text_joins_runs_per_paragraph_and_trims():
    data = make_docx(
        "<w:p><w:r><w:t>Hello</w:t></w:r><w:r><w:t xml:space=\"preserve\"> world</w:t></w:r></w:p>"
        "<w:p><w:r><w:t/></w:r></w:p>"
        "<w:p><w:r><w:t>끝</w:t></w:r></w:p>"
        "<w:p/>")
    assert docx_text(data) == "Hello world\n\n끝"


def test_docx_text_rejects_non_docx_archive():
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as archive:
        archive.writestr("other.xml", "<x/>")
    with pytest.raises(KeyError):
        docx_text(buf.getvalue())


async def test_read_source_returns_none_for_missing_row():
    query = RowQuery(None)
    assert await read_source(query, SOURCE) is None
    assert query.calls[0][1] == (SOURCE,)
    assert "FROM sources WHERE id = $1" in query.calls[0][0]


async def test_read_source_decodes_plain_text_with_replacement():
    out = await read_source(RowQuery(source_row("text/plain", "안녕 ".encode() + b"\xff")), SOURCE)
    assert out == {"user_id": USER, "text": "안녕 �", "text_quality": "UNREADABLE", "resident_number": False, "kinds": [], "holds_files": False}


async def test_read_source_marks_long_text_readable():
    out = await read_source(RowQuery(source_row("text/plain", ("가" * 20).encode())), SOURCE)
    assert out["text_quality"] == "READABLE"


async def test_read_source_handles_a_missing_key_and_memoryview():
    assert (await read_source(RowQuery(source_row("text/markdown", None)), SOURCE))["text"] == ""
    out = await read_source(RowQuery(source_row("text/plain", memoryview(b"abc"))), SOURCE)
    assert out["text"] == "abc"


async def test_read_source_extracts_pdf_bytes(monkeypatch):
    seen = []

    async def fake_read(data):
        seen.append(data)
        return "pdf text"

    monkeypatch.setattr(readers, "read_pdf_raw", fake_read)
    out = await read_source(RowQuery(source_row("application/pdf", b"%PDF-1.4")), SOURCE)
    assert out == {"user_id": USER, "text": "pdf text", "text_quality": "UNREADABLE", "resident_number": False, "kinds": [], "holds_files": False}
    assert seen == [b"%PDF-1.4"]


async def test_read_source_prefers_stored_ocr_text(monkeypatch):
    async def no_extract(_data):
        raise AssertionError("stored OCR text must avoid pdf extraction")

    monkeypatch.setattr(readers, "read_pdf_raw", no_extract)
    row = source_row("application/pdf", b"%PDF-1.4")
    row["ocr_text"] = "한서윤 이력서 본문입니다. 결제 서버 장애를 줄였습니다."
    out = await read_source(RowQuery(row), SOURCE)
    assert out == {
        "user_id": USER,
        "text": "한서윤 이력서 본문입니다. 결제 서버 장애를 줄였습니다.",
        "text_quality": "READABLE",
    }


async def test_read_source_marks_failed_pdf_extraction_unreadable(monkeypatch):
    async def broken(data):
        raise ValueError("corrupt pdf")

    monkeypatch.setattr(readers, "read_pdf_raw", broken)
    out = await read_source(RowQuery(source_row("application/pdf", b"bad")), SOURCE)
    assert out == {"user_id": USER, "text": "", "text_quality": "UNREADABLE", "resident_number": False, "kinds": [], "holds_files": False}


async def test_read_source_extracts_docx():
    data = make_docx("<w:p><w:r><w:t>경력 요약</w:t></w:r></w:p>")
    out = await read_source(RowQuery(source_row(DOCX, data)), SOURCE)
    assert out["text"] == "경력 요약"


async def test_read_posting_missing_returns_none():
    assert await read_posting(RowQuery(None), POSTING) is None


@pytest.mark.parametrize("requirements, tail", [
    (["Python", "SQL"], ["Python", "SQL"]),
    ("Go", ["Go"]),
    (None, []),
    ([3, "AWS"], ["3", "AWS"]),
])
async def test_read_posting_joins_title_description_requirements(requirements, tail):
    row = {"id": POSTING, "company_id": COMPANY, "title": "Backend", "description": "Build APIs",
           "requirements": requirements}
    out = await read_posting(RowQuery(row), POSTING)
    assert out == {"company_id": COMPANY, "text": "\n".join(["Backend", "Build APIs", *tail])}


async def test_read_posting_tolerates_null_title_and_description():
    row = {"id": POSTING, "company_id": None, "title": None, "description": None, "requirements": []}
    assert await read_posting(RowQuery(row), POSTING) == {"company_id": None, "text": "\n"}


def test_docx_text_refuses_a_zip_bomb_without_inflating_it(monkeypatch):
    monkeypatch.setattr(readers, "MAX_DOCX_XML", 1000)
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("word/document.xml", "<w:document " + W + ">" + " " * 100_000 + "</w:document>")
    with pytest.raises(ValueError, match="too large"):
        docx_text(buf.getvalue())


def test_docx_text_caps_inflation_when_declared_size_lies(monkeypatch):
    monkeypatch.setattr(readers, "MAX_DOCX_XML", 1000)
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("word/document.xml", "<w:document " + W + ">" + " " * 100_000 + "</w:document>")
    real_getinfo = zipfile.ZipFile.getinfo

    def lying(self, name):
        info = real_getinfo(self, name)
        info.file_size = 10  # forged header
        return info

    monkeypatch.setattr(zipfile.ZipFile, "getinfo", lying)
    with pytest.raises(zipfile.BadZipFile):
        docx_text(buf.getvalue())
