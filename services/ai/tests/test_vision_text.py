from __future__ import annotations

import asyncio
import base64
import io
import random
import struct
import sys
from types import SimpleNamespace
from uuid import UUID

import pytest
from langchain_core.messages import AIMessage

from app.domain.entities import ai_cost_micro_credits
from app.domain.errors import DomainError
from app.ingest import vision_text
from app.ingest.text_quality import READABLE
from app.ingest.vision_text import (
    OcrRenderError,
    _pack,
    _png_bytes,
    _render_pages,
    _unpack,
    ensure_ocr_text,
    render_pdf_pages,
    vision_read_pdf,
)
from tests.permits import PERMIT
from tests.r2_fake import object_key

USER = UUID("88888888-8888-4888-8888-888888888888")
SOURCE = UUID("13131313-1313-4313-8313-131313131313")
OCR_TEXT = "한서윤 이력서 본문입니다. 결제 서버 장애를 줄였습니다."


@pytest.fixture(autouse=True)
def _scan_ocr_on(monkeypatch):
    monkeypatch.setenv("SCAN_OCR_ENABLED", "true")


def test_caps_live_in_one_place():
    assert vision_text.VISION_MAX_PAGES == 5
    assert vision_text.VISION_RENDER_DPI == 200
    assert vision_text.VISION_MAX_DIMENSION == 2048
    assert vision_text.VISION_MAX_IMAGE_BYTES == 2 << 20
    assert vision_text.VISION_MAX_CHARS == 50_000
    assert vision_text.VISION_RENDER_DEADLINE_S == 30
    assert vision_text.VISION_LLM_TIMEOUT_S == 60
    assert vision_text.VISION_RENDER_SLOTS == 2


def test_frames_are_length_prefixed_and_validated():
    frames = [b"first", b"", b"third"]
    assert _unpack(_pack(frames)) == frames
    assert _unpack(b"") == []
    with pytest.raises(OcrRenderError):
        _unpack(b"\x00\x00")
    with pytest.raises(OcrRenderError):
        _unpack(struct.pack(">I", 10) + b"short")


class _Page:
    def __init__(self, image):
        self.image = image
        self.scale = None
        self.closed = False

    def render(self, scale):
        self.scale = scale
        return SimpleNamespace(to_pil=lambda: self.image)

    def close(self):
        self.closed = True


class _Pdf:
    def __init__(self, pages):
        self.pages = pages
        self.closed = False

    def __iter__(self):
        return iter(self.pages)

    def close(self):
        self.closed = True


def _fake_pdf(monkeypatch, pages):
    pdf = _Pdf(pages)
    monkeypatch.setitem(sys.modules, "pypdfium2", SimpleNamespace(PdfDocument=lambda data: pdf))
    return pdf


def test_render_pages_caps_page_count_and_uses_the_dpi(monkeypatch):
    from PIL import Image

    pages = [_Page(Image.new("RGB", (100, 100), "white")) for _ in range(10)]
    pdf = _fake_pdf(monkeypatch, pages)
    frames = _render_pages(b"%PDF")
    assert len(frames) == vision_text.VISION_MAX_PAGES
    assert all(frame.startswith(b"\x89PNG") for frame in frames)
    assert pages[0].scale == vision_text.VISION_RENDER_DPI / 72
    assert all(page.closed for page in pages[: vision_text.VISION_MAX_PAGES])
    assert not pages[vision_text.VISION_MAX_PAGES].closed
    assert pdf.closed


def test_render_pages_caps_dimensions(monkeypatch):
    from PIL import Image

    _fake_pdf(monkeypatch, [_Page(Image.new("RGB", (5000, 1000), "white"))])
    [frame] = _render_pages(b"%PDF")
    with Image.open(io.BytesIO(frame)) as image:
        assert max(image.size) == vision_text.VISION_MAX_DIMENSION


def test_png_bytes_downscales_to_the_byte_cap(monkeypatch):
    from PIL import Image

    monkeypatch.setattr(vision_text, "VISION_MAX_IMAGE_BYTES", 50_000)
    noise = Image.frombytes("RGB", (512, 512), random.Random(0).randbytes(512 * 512 * 3))
    frame = _png_bytes(noise)
    assert len(frame) <= 50_000
    with Image.open(io.BytesIO(frame)) as image:
        assert max(image.size) < 512


def test_png_bytes_refuses_an_image_that_cannot_fit(monkeypatch):
    from PIL import Image

    monkeypatch.setattr(vision_text, "VISION_MAX_IMAGE_BYTES", 100)
    with pytest.raises(OcrRenderError):
        _png_bytes(Image.new("RGB", (500, 500), "white"))


class _Proc:
    def __init__(self, out=b"", returncode=0, hang=False):
        self.out = out
        self.returncode = returncode
        self.hang = hang
        self.killed = False
        self.data = None

    async def communicate(self, data):
        self.data = data
        if self.hang:
            await asyncio.sleep(60)
        return self.out, b""

    def kill(self):
        self.killed = True
        self.returncode = -9

    async def wait(self):
        return self.returncode


def _spawn(monkeypatch, proc):
    calls = []

    async def fake_exec(*args, **kwargs):
        calls.append((args, kwargs))
        return proc

    monkeypatch.setattr(vision_text.asyncio, "create_subprocess_exec", fake_exec)
    return calls


async def test_render_pdf_pages_runs_an_isolated_child(monkeypatch):
    proc = _Proc(out=_pack([b"one", b"two"]))
    calls = _spawn(monkeypatch, proc)
    assert await render_pdf_pages(b"%PDF") == [b"one", b"two"]
    assert proc.data == b"%PDF"
    args, kwargs = calls[0]
    assert args[0] == sys.executable
    assert args[1:3] == ("-P", vision_text.__file__)
    assert args[3] == str(vision_text.VISION_RENDER_DEADLINE_S + 1)
    assert kwargs["stderr"] == asyncio.subprocess.DEVNULL


async def test_render_pdf_pages_kills_a_child_at_the_deadline(monkeypatch):
    monkeypatch.setattr(vision_text, "VISION_RENDER_DEADLINE_S", 0.01)
    proc = _Proc(returncode=None, hang=True)
    _spawn(monkeypatch, proc)
    with pytest.raises(OcrRenderError):
        await render_pdf_pages(b"%PDF")
    assert proc.killed


async def test_render_pdf_pages_rejects_a_failed_or_corrupt_child(monkeypatch):
    _spawn(monkeypatch, _Proc(returncode=1))
    with pytest.raises(OcrRenderError):
        await render_pdf_pages(b"%PDF")
    _spawn(monkeypatch, _Proc(out=b"\x00\x00"))
    with pytest.raises(OcrRenderError):
        await render_pdf_pages(b"%PDF")


async def test_render_pdf_pages_reads_a_real_image_only_pdf():
    from PIL import Image

    images = [Image.new("RGB", (200, 100), "white"), Image.new("RGB", (200, 100), "black")]
    buf = io.BytesIO()
    images[0].save(buf, format="PDF", save_all=True, append_images=images[1:])
    frames = await render_pdf_pages(buf.getvalue())
    assert len(frames) == 2
    assert all(frame.startswith(b"\x89PNG") for frame in frames)


class _Model:
    def __init__(self, reply):
        self.reply = reply
        self.messages = None

    async def ainvoke(self, messages):
        self.messages = messages
        return self.reply


def _capture_chat(monkeypatch, reply):
    seen = {}
    model = _Model(reply)

    def fake_chat_model_for(levers, **kwargs):
        seen["levers"] = levers
        seen["kwargs"] = kwargs
        return model

    monkeypatch.setattr("app.framework.llm.chat_model_for", fake_chat_model_for)
    return seen, model


async def test_vision_read_pdf_sends_image_parts_and_uses_the_vision_pin(monkeypatch):
    monkeypatch.setattr(vision_text, "render_pdf_pages", _returns([b"one", b"two"]))
    seen, model = _capture_chat(monkeypatch, AIMessage(content="transcribed"))
    out = await vision_read_pdf(b"%PDF", permit=PERMIT, config=None, plan="PRO")
    assert out == "transcribed"
    assert seen["levers"].model == "deepseek/deepseek-v4.1-flash-1017"
    assert seen["levers"].effort == ""
    assert seen["kwargs"]["vision"] is True
    assert seen["kwargs"]["streaming"] is False
    assert seen["kwargs"]["temperature"] == 0
    parts = model.messages[0].content
    assert parts[0]["type"] == "text"
    assert [part["type"] for part in parts[1:]] == ["image_url", "image_url"]
    assert parts[1]["image_url"]["url"] == (
        "data:image/png;base64," + base64.b64encode(b"one").decode()
    )


async def test_vision_read_pdf_caps_output_and_handles_no_pages(monkeypatch):
    monkeypatch.setattr(vision_text, "render_pdf_pages", _returns([]))
    assert await vision_read_pdf(b"%PDF", permit=PERMIT, config=None, plan="FREE") == ""
    monkeypatch.setattr(vision_text, "render_pdf_pages", _returns([b"one"]))
    _capture_chat(monkeypatch, AIMessage(content="x" * 60_000))
    out = await vision_read_pdf(b"%PDF", permit=PERMIT, config=None, plan="FREE")
    assert len(out) == vision_text.VISION_MAX_CHARS


async def test_vision_read_pdf_timeout_is_transient(monkeypatch):
    monkeypatch.setattr(vision_text, "render_pdf_pages", _returns([b"one"]))
    monkeypatch.setattr(vision_text, "VISION_LLM_TIMEOUT_S", 0.01)

    class _Slow(_Model):
        async def ainvoke(self, messages):
            await asyncio.sleep(60)

    monkeypatch.setattr("app.framework.llm.chat_model_for", lambda levers, **kw: _Slow(None))
    with pytest.raises(TimeoutError):
        await vision_read_pdf(b"%PDF", permit=PERMIT, config=None, plan="FREE")


def _returns(value):
    async def fake(*args, **kwargs):
        return value

    return fake


class _Db:
    def __init__(self, row):
        self.row = row
        self.executed = []
        self.fetch_args = None

    def q(self):
        return self

    async def fetchrow(self, sql, *args):
        self.fetch_args = args
        return self.row

    async def execute(self, sql, *args):
        self.executed.append((sql, args))
        return "UPDATE 1"


def _row(text=OCR_TEXT, *, mime="application/pdf", ocr_text=None, content=b"%PDF", agreed=True, needs=None,
         is_employer=False):
    return {"object_key": object_key(content), "mime_type": mime, "ocr_text": ocr_text,
            "agreed": agreed, "needs": needs, "is_employer": is_employer}


@pytest.mark.parametrize("agreed,code", [(False, "CONSENT_REQUIRED"), (True, "AI_TRANSFER_UPDATE_REQUIRED")])
async def test_a_scan_is_not_sent_without_the_current_ai_transfer_notice(monkeypatch, agreed, code):
    monkeypatch.setattr(vision_text, "render_pdf_pages", _raises(AssertionError("no render")))
    monkeypatch.setattr(vision_text, "vision_read_pdf", _raises(AssertionError("no OCR call")))
    db = _Db(_row(agreed=agreed, needs="2.0"))
    with pytest.raises(DomainError) as err:
        await ensure_ocr_text(db, USER, SOURCE, config=None, plan="FREE")
    assert (err.value.status, err.value.code) == (403, code)
    assert db.executed == []


async def test_ensure_ocr_text_returns_stored_text_without_calling_the_model(monkeypatch):
    monkeypatch.setattr(vision_text, "vision_read_pdf", _raises(AssertionError("no OCR call")))
    db = _Db(_row(ocr_text="stored"))
    assert await ensure_ocr_text(db, USER, SOURCE, config=None, plan="FREE") == "stored"
    assert db.executed == []


async def test_a_scan_of_a_company_account_is_never_sent(monkeypatch):
    monkeypatch.setattr(vision_text, "vision_read_pdf", _raises(AssertionError("no OCR call")))
    db = _Db(_row(is_employer=True))
    assert await ensure_ocr_text(db, USER, SOURCE, config=None, plan="FREE") == ""
    assert db.executed == []


async def test_ensure_ocr_text_ignores_non_pdf_sources(monkeypatch):
    monkeypatch.setattr(vision_text, "vision_read_pdf", _raises(AssertionError("no OCR call")))
    db = _Db(_row(mime="text/plain", content=b"plain"))
    assert await ensure_ocr_text(db, USER, SOURCE, config=None, plan="FREE") == ""
    assert db.executed == []


async def test_ensure_ocr_text_persists_text_and_readable_quality(monkeypatch):
    monkeypatch.setattr(vision_text, "vision_read_pdf", _returns(OCR_TEXT))
    db = _Db(_row())
    assert await ensure_ocr_text(db, USER, SOURCE, config=None, plan="FREE") == OCR_TEXT
    assert db.fetch_args == (SOURCE, USER)
    assert [sql for sql, _ in db.executed] == [
        "UPDATE sources SET ocr_text = $3 WHERE id = $1 AND user_id = $2",
        "UPDATE sources SET text_quality = $3 WHERE id = $1 AND user_id = $2 "
        "AND NOT (text_quality = 'READABLE' AND $3 = 'UNREADABLE')",
    ]
    assert db.executed[0][1] == (SOURCE, USER, OCR_TEXT)
    assert db.executed[1][1] == (SOURCE, USER, READABLE)


async def test_a_reading_that_finds_nothing_is_stored_empty_and_not_sent_again(monkeypatch):
    monkeypatch.setattr(vision_text, "vision_read_pdf", _returns("짧음"))
    db = _Db(_row())
    assert await ensure_ocr_text(db, USER, SOURCE, config=None, plan="FREE") == ""
    assert [args[-1] for _sql, args in db.executed] == [""]
    monkeypatch.setattr(vision_text, "vision_read_pdf", _raises(AssertionError("no second OCR call")))
    assert await ensure_ocr_text(_Db(_row(ocr_text="")), USER, SOURCE, config=None, plan="FREE") == ""


async def test_ensure_ocr_text_render_failure_is_a_quality_failure(monkeypatch):
    monkeypatch.setattr(vision_text, "vision_read_pdf", _raises(OcrRenderError("bad pdf")))
    db = _Db(_row())
    assert await ensure_ocr_text(db, USER, SOURCE, config=None, plan="FREE") == ""
    assert db.executed == []


async def test_ensure_ocr_text_transient_provider_error_never_writes(monkeypatch):
    monkeypatch.setattr(vision_text, "vision_read_pdf", _raises(TimeoutError("provider timeout")))
    db = _Db(_row())
    with pytest.raises(TimeoutError):
        await ensure_ocr_text(db, USER, SOURCE, config=None, plan="FREE")
    assert db.executed == []


async def test_ensure_ocr_text_missing_source_is_empty():
    assert await ensure_ocr_text(_Db(None), USER, SOURCE, config=None, plan="FREE") == ""


def _raises(error):
    async def fake(*args, **kwargs):
        raise error

    return fake


class _UsageDb(_Db):
    """A _Db whose fetchval records the ai_usage insert, or raises to model a failed write."""

    def __init__(self, row, *, fail=False):
        super().__init__(row)
        self.fail = fail
        self.usage_inserts = []

    async def fetchval(self, sql, *args):
        if self.fail:
            raise RuntimeError("ai_usage down")
        self.usage_inserts.append(args)
        return 1


def _metered_reply():
    return AIMessage(
        content=OCR_TEXT,
        usage_metadata={"input_tokens": 1200, "output_tokens": 300, "total_tokens": 1500},
    )


async def test_ocr_call_records_a_settled_usage_row_with_the_real_model(monkeypatch):
    monkeypatch.setattr(vision_text, "render_pdf_pages", _returns([b"one"]))
    _capture_chat(monkeypatch, _metered_reply())
    db = _UsageDb(_row())
    assert await ensure_ocr_text(db, USER, SOURCE, config=None, plan="FREE") == OCR_TEXT
    (row,) = db.usage_inserts
    usage_id, user_id, _op, provider, model, managed, tokens_in, tokens_out, cost, status, _at = row
    assert (user_id, provider, model, managed) == (
        USER, "OPENAI", "deepseek/deepseek-v4.1-flash-1017", True)
    assert (tokens_in, tokens_out, status) == (1200, 300, "SETTLED")
    assert cost == ai_cost_micro_credits(
        "OPENAI", "deepseek/deepseek-v4.1-flash-1017", 1200, 300
    )
    # A retry for the same source targets the same row, and it differs from chat/meter ids.
    from app.domain.services.usage_rows import usage_row_id
    assert usage_id != usage_row_id(SOURCE, "chat")
    assert db.executed[0][0].startswith("UPDATE sources SET ocr_text")


async def test_usage_recording_failure_does_not_fail_ocr_extraction(monkeypatch, caplog):
    monkeypatch.setattr(vision_text, "render_pdf_pages", _returns([b"one"]))
    _capture_chat(monkeypatch, _metered_reply())
    db = _UsageDb(_row(), fail=True)
    assert await ensure_ocr_text(db, USER, SOURCE, config=None, plan="FREE") == OCR_TEXT
    assert db.usage_inserts == []
    assert len(db.executed) == 2
    assert "ocr usage recording failed" in caplog.text
