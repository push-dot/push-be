"""The reads before the first model request run side by side. The model is sent the same."""

from __future__ import annotations

import asyncio
import os

import pytest

from app.db import _init_conn
from app.harness import runtime as runtime_module
from app.harness.personal import (
    connections,
    conversation_memory,
    memories,
    memory_consent,
    memory_topics,
    open_questions,
    reference,
    terms,
    upcoming,
)
from app.harness.runtime import HarnessRuntime
from tests.harness_fakes import CONV, USER, Rows, managed_ai, run, service
from tests.provider_turn import Provider, answer, chat, shorten
from tests.test_thread_memory import UsageLC


@pytest.fixture
def reads(monkeypatch):
    """Every read answers with a marker. The first asked answers last, so order cannot come from
    the order they finish in."""
    log = {"open": 0, "most": 0, "asked": []}

    def read(name, value, seconds):
        async def answer(*_args, **_kwargs):
            log["asked"].append(name)
            log["open"] += 1
            log["most"] = max(log["most"], log["open"])
            await asyncio.sleep(seconds)
            log["open"] -= 1
            return value

        return answer

    for module, name, value, seconds in (
        (reference, "reference_lines", ["<samples>"], 0.07),
        (memories, "memory_lines", ["<memories>"], 0.06),
        (memory_topics, "topic_titles", [{"slug": "s", "title": "<topic>"}], 0.05),
        (conversation_memory, "recall_lines", ["<past>"], 0.04),
        (upcoming, "active_work_lines", "<work>", 0.03),
        (upcoming, "company_bot_lines", "<digest>", 0.02),
        (open_questions, "open_questions", "<questions>", 0.01),
    ):
        monkeypatch.setattr(module, name, read(name, value, seconds))
    for module, name, value, seconds in (
        (connections, "unconnected", [], 0.04),
        (memory_consent, "switch_state", True, 0.03),
        (terms, "terms_apply", True, 0.02),
        (upcoming, "upcoming_context", "<upcoming>", 0.01),
    ):
        fake = read(name, value, seconds)
        monkeypatch.setattr(module, name, fake)
        monkeypatch.setattr(runtime_module, name, fake)
    monkeypatch.setattr(conversation_memory, "remember_turn", read("remember", True, 0))
    return log


PUSH_BOT = {"company_id": None, "resume_state": None, "bot_kind": "push"}


async def _sent(reads) -> list[str]:
    UsageLC.calls, UsageLC.models, UsageLC.seen = [], [], []
    await run(
        HarnessRuntime(service(Rows(PUSH_BOT)), model_cls=UsageLC),
        {
            "text": "그 공고 다시",
            "user_id": USER,
            "conversation_id": CONV,
            "job_id": "00000002-0000-4000-8000-000000000000",
            "access_mode": "AUTO",
            "ai": managed_ai(),
            "context": {},
        },
    )
    return [str(message.content) for message in UsageLC.seen[-1]]


MARKERS = [
    "<past>", "<topic>", "<memories>", "<samples>", "<work>", "<digest>",
    "<questions>", "<upcoming>",
]


async def test_the_blocks_keep_their_order_and_at_most_four_reads_are_open(reads):
    sent = await _sent(reads)
    found = [marker for text in sent for marker in MARKERS if marker in text]
    assert found == MARKERS
    assert 1 < reads["most"] <= 4


class _Embedder:
    model = "BAAI/bge-m3"

    async def embed(self, texts):
        return [[0.1] * 1024 for _ in texts]


@pytest.mark.skipif(not os.environ.get("BILLING_PG_URL"), reason="BILLING_PG_URL not set")
@pytest.mark.parametrize("size", [1, 2])
async def test_turns_at_once_on_a_small_pool_do_not_block_each_other(monkeypatch, size):
    """A read never waits for a second connection while its turn holds one: with one connection in
    the pool, such a wait would never end."""
    shorten(monkeypatch)
    monkeypatch.setattr(conversation_memory, "shared_embedder", _Embedder)
    url = os.environ["BILLING_PG_URL"]
    asyncpg = pytest.importorskip("asyncpg")
    pool = await asyncpg.create_pool(url, min_size=1, max_size=4)
    small = await asyncpg.create_pool(url, min_size=0, max_size=size, init=_init_conn)
    try:
        async with Provider(answer()) as provider:
            people = [await chat(pool, provider.url, app_pool=small) for _ in range(6)]
            for person in people:
                await pool.execute(
                    "UPDATE user_consents SET conversation_memory = true, "
                    "conversation_memory_version = 2.0 WHERE user_id = $1",
                    person.user,
                )
                await person.send()
            done = await asyncio.wait_for(
                asyncio.gather(*(person.work() for person in people)), 30
            )
        assert done == ["done"] * 6
    finally:
        small.terminate()
        await pool.close()
