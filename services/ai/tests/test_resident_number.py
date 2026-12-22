from __future__ import annotations

import json
import time
from datetime import UTC, datetime
from pathlib import Path
from uuid import uuid4

import pytest

from app.domain.resident_number import holds_resident_number, mask_resident_numbers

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


@pytest.mark.parametrize(("text", "sure"), [
    ("900101-1234568", True),  # the check digit fits
    ("900101-1234567", False),  # it does not, and nothing says what the number is
    ("주민등록번호 | 900101-1234567", True),
    ("이름\n홍길동\n주민등록번호\n연락처\n010-1234-5678\n201105-3234568", True),  # given out since October 2020
    ("201105-3234568", False),
    ("외국인등록번호 850715-5123456", True),
    ("850715-5123452", True),
    ("계좌번호 9001011234568", False),
    ("900230-1234567 주민등록번호", False),
    ("전화 010-1234-5678", False),
])
def test_an_original_is_deleted_only_when_the_number_is_sure(text, sure):
    assert holds_resident_number(text, NOW) is sure


async def test_the_ingest_job_replaces_an_original_with_a_number_before_it_says_the_file_is_checked(monkeypatch) -> None:
    from types import SimpleNamespace

    from app.rag import readers
    from app.workers.handlers import ingest as handler

    user, source = uuid4(), uuid4()
    done: list[tuple] = []
    page = "경력을 적은 줄이에요. " * 20

    class Db:
        raw = ""

        async def fetchrow(self, sql, *_args):
            return {"id": source, "user_id": user, "mime_type": "application/pdf", "file_name": "a.pdf",
                    "path": "db://x", "object_key": "k", "ocr_text": ""}

    class Sources:
        async def drop_original(self, *args):
            done.append(("drop", *args))

        async def set_text_quality(self, _user, _id, quality):
            done.append(("quality", quality))

    async def stored(_row):
        return b"%PDF"

    async def raw_text(_data):
        return Db.raw

    async def ingest_text(*args, **_kw):
        done.append(("index", args[-1]))
        return 1

    async def no_scan(*_args, **_kw):
        raise AssertionError("a page with a number found in its text is not sent to the vision model")

    monkeypatch.setattr(readers, "stored_bytes", stored)
    monkeypatch.setattr(readers, "read_pdf_raw", raw_text)
    monkeypatch.setattr(handler, "_sources", lambda _query: Sources())
    monkeypatch.setattr(handler, "_ocr_or_consent", no_scan)
    run = handler.make_ingest(lambda: Db(), None, SimpleNamespace(ingest_text=ingest_text), config=None)
    job = {"user_id": user, "company_id": None, "payload": {"sourceId": str(source)}}

    Db.raw = "900101-1234568\n" + page
    await run(SimpleNamespace(job=job))
    masked = "900101-1******\n" + page
    assert done == [("drop", user, source, masked), ("quality", "READABLE"), ("index", masked)]

    done.clear()
    Db.raw = "900101-1234568"
    await run(SimpleNamespace(job=job))
    assert done[0] == ("drop", user, source, "900101-1******")

    done.clear()
    Db.raw = page
    await run(SimpleNamespace(job=job))
    assert [step[0] for step in done] == ["quality", "index"]
