from __future__ import annotations

import json
import time
from datetime import UTC, datetime
from pathlib import Path
from uuid import uuid4

import pytest

from app.domain.sensitive_numbers import (
    mask_sensitive,
    mask_sensitive_numbers,
)
from app.domain.sensitive_values import mask_sensitive_numbers_in

VECTORS = json.loads((Path(__file__).resolve().parents[3] / "packages/contracts/sensitive-number-vectors.json").read_text(encoding="utf-8"))
NOW = datetime.fromisoformat(VECTORS["today"]).replace(tzinfo=UTC)


@pytest.mark.parametrize("case", VECTORS["masked"], ids=[case["text"] for case in VECTORS["masked"]])
def test_a_sensitive_number_is_masked(case):
    assert mask_sensitive(case["text"], NOW) == (case["masked"], case["kinds"])
    assert mask_sensitive_numbers(case["masked"], NOW) == case["masked"]
    assert len(mask_sensitive_numbers(case["text"], NOW)) == len(case["masked"])


@pytest.mark.parametrize("text", VECTORS["kept"], ids=VECTORS["kept"])
def test_other_numbers_stay(text):
    assert mask_sensitive(text, NOW) == (text, [])


@pytest.mark.parametrize("id_", ["d99e095f-0798-4570-8392-1765fd4189e8", "50110758-7583-4cb5-9979-5822c4c000cc", "7f2a9177-1019-4727-9758-cc9ce4cf538b"])
def test_an_id_a_program_made_stays(id_):
    assert mask_sensitive_numbers(f"문서 {id_}", NOW) == f"문서 {id_}"


def test_a_lone_surrogate_does_not_break_it():
    assert mask_sensitive_numbers("\ud800 900101-1234567 \udc00", NOW) == "\ud800 900101-1****** \udc00"


def test_strings_inside_json_are_masked_and_numbers_stay_numbers():
    value = {"a": ["줄\n9001011234567", 9001011234567, None], "b": {"c": True}}
    assert mask_sensitive_numbers_in(value, NOW) == {"a": ["줄\n9001011******", 9001011234567, None], "b": {"c": True}}


# Five times the limit a text of 1 MB must hold, so a busy runner is not a failure and square work still is.
@pytest.mark.parametrize(
    "unit",
    ["900101-12-", "1 ", " " * 99 + "1", "경력 3년차 개발자예요. 2026년에 시작했어요. ", "https://a.example/?q=1&", "https://a.example/1 ", "1"],
    ids=["digits and hyphens", "blanks", "long blanks", "Korean text", "one link", "many links", "digits only"])
def test_1_mb_is_searched_in_linear_time(unit):
    text = unit * (1_000_000 // len(unit) + 1)
    started = time.process_time()
    mask_sensitive_numbers(text)
    assert time.process_time() - started < 7.5


def test_the_outbound_guard_reads_full_width_digits():
    from app.harness.outbound_guard import outbound_guard

    assert "rrn" in outbound_guard({"text": "\uff19\uff10\uff10\uff11\uff10\uff11\uff0d\uff11\uff12\uff13\uff14\uff15\uff16\uff17"})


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
            return b"900101-1234567", b""

    async def spawn(*args, **kwargs):
        return Child()

    monkeypatch.setattr(pdf_text.asyncio, "create_subprocess_exec", spawn)
    assert await pdf_text.read_pdf_text(b"%PDF") == "900101-1******"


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
    assert done == [("drop", user, source, masked, ["RESIDENT_NUMBER"]), ("quality", "READABLE"), ("index", masked)]

    done.clear()
    Db.raw = "900101-1234568"
    await run(SimpleNamespace(job=job))
    assert done[0] == ("drop", user, source, "900101-1******", ["RESIDENT_NUMBER"])

    done.clear()
    Db.raw = page
    await run(SimpleNamespace(job=job))
    assert [step[0] for step in done] == ["quality", "index"]
