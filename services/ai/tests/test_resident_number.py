from __future__ import annotations

import json
import time
from datetime import UTC, datetime
from pathlib import Path

import pytest

from app.domain.resident_number import mask_resident_numbers

VECTORS = json.loads((Path(__file__).resolve().parents[3] / "packages/contracts/resident-number-vectors.json").read_text(encoding="utf-8"))
NOW = datetime.fromisoformat(VECTORS["today"]).replace(tzinfo=UTC)


@pytest.mark.parametrize(("text", "masked"), VECTORS["masked"])
def test_a_registration_number_keeps_seven_digits(text, masked):
    assert mask_resident_numbers(text, NOW) == masked
    assert mask_resident_numbers(masked, NOW) == masked


@pytest.mark.parametrize("text", VECTORS["kept"])
def test_other_numbers_stay(text):
    assert mask_resident_numbers(text, NOW) == text


def test_a_millisecond_timestamp_stays():
    now = datetime(2027, 1, 27, tzinfo=UTC)
    assert mask_resident_numbers("1801011234567", now) == "1801011234567"


@pytest.mark.parametrize("text", ["9" * 200_000, "900101-" * 30_000, "https://" * 30_000], ids=["digits", "dates", "links"])
def test_long_text_scans_in_linear_time(text):
    started = time.perf_counter()
    mask_resident_numbers(text)
    assert time.perf_counter() - started < 2.0


async def test_a_tool_result_is_masked_before_the_bot_or_the_store_sees_it():
    from pydantic import BaseModel

    from app.harness.policy import Tier
    from app.harness.tools import ToolContext, ToolSpec, run_tool

    class Args(BaseModel):
        pass

    async def read(ctx, args):
        return {"rows": [{"text": "번호 900101-1234567"}], "count": 1}

    ctx = ToolContext(
        user_id="u", company_id=None, conversation_id="c", job_id="j", tool_call_id="t",
        db=None, core=None, access_mode="AUTO")
    result, ok = await run_tool(ToolSpec("read_page", Tier.READ, Args, read, lambda _: ""), ctx, Args())
    assert (result, ok) == ({"rows": [{"text": "번호 900101-1******"}], "count": 1}, True)


async def test_text_read_from_a_file_is_masked(monkeypatch):
    from uuid import uuid4

    from app.rag import readers

    async def content(row):
        return "이름 홍길동\n900101-1234567".encode()

    class Query:
        async def fetchrow(self, sql, source_id):
            return {"user_id": uuid4(), "mime_type": "text/plain", "ocr_text": ""}

    monkeypatch.setattr(readers, "stored_bytes", content)
    assert (await readers.read_source(Query(), uuid4()))["text"] == "이름 홍길동\n900101-1******"


async def test_text_read_from_a_pdf_is_masked(monkeypatch):
    from app.ingest import pdf_text

    class Child:
        returncode = 0

        async def communicate(self, data):
            return "900101-1234567".encode(), b""

    async def spawn(*args, **kwargs):
        return Child()

    monkeypatch.setattr(pdf_text.asyncio, "create_subprocess_exec", spawn)
    assert await pdf_text.read_pdf_text(b"%PDF") == "900101-1******"
