"""A company turn of a member who was removed, as core leaves it (no membership, the job CANCELLED): the real worker
ends it, or never starts it, and the hold goes back. Whole path (tests/provider_turn.py), Postgres (BILLING_PG_URL)."""

from __future__ import annotations

import asyncio
import os

import pytest

from app.infrastructure.store_conversations import ConversationStore
from app.infrastructure.store_operations import OperationStore
from tests.provider_turn import GRANT, USAGE, Provider, answer, chat, shorten

asyncpg = pytest.importorskip("asyncpg")
pytestmark = pytest.mark.skipif(not os.environ.get("BILLING_PG_URL"), reason="BILLING_PG_URL not set")


@pytest.fixture(autouse=True)
def _short_waits(monkeypatch):
    shorten(monkeypatch)


@pytest.fixture
async def pool():
    made = await asyncpg.create_pool(os.environ["BILLING_PG_URL"], min_size=1, max_size=4)
    yield made
    await made.close()


async def _remove(pool, person):
    await pool.execute("DELETE FROM company_members WHERE user_id = $1", person.user)
    await pool.execute(
        "UPDATE ai_jobs SET status = 'CANCELLED' WHERE user_id = $1 AND status IN ('QUEUED', 'RETRY', 'RUNNING')", person.user)


async def _member(pool, url):
    person = await chat(pool, url, kind="employer_ai")
    person.svc.conversations, person.svc.ops = ConversationStore(person.db), OperationStore(person.db)
    return person


async def _stored(pool, person):
    return await pool.fetchval("SELECT count(*) FROM messages WHERE conversation_id = $1", person.conversation)


async def test_a_running_answer_stops_and_its_hold_goes_back(pool):
    removed = []

    async def remove():
        await _remove(pool, person)
        removed.append(True)

    more = [part for n in range(20) for part in ({"pause": 0.1}, {"content": f"w{n} "})]
    async with Provider(("stream", [{"content": "first "}, {"until": remove}, *more], "stop", USAGE)) as provider:
        person = await _member(pool, provider.url)
        job = await person.send()
        assert await asyncio.wait_for(person.work(), 40) == "cancelled"
        got = await person.seen(job)
    assert removed
    assert (got.status, got.ends, got.hold, got.balance) == ("CANCELLED", ["cancelled"], ("RELEASED", 0), GRANT)
    assert "w19" not in got.said
    assert await _stored(pool, person) == 0


async def test_a_waiting_run_never_asks_the_model_and_its_hold_goes_back(pool):
    async with Provider(answer()) as provider:
        person = await _member(pool, provider.url)
        job = await person.send()
        await _remove(pool, person)
        await asyncio.wait_for(person.work(), 40)
        got = await person.seen(job)
    assert provider.asked == []
    assert (got.status, got.ends, got.hold, got.balance) == ("CANCELLED", ["cancelled"], ("RELEASED", 0), GRANT)
    assert await _stored(pool, person) == 0
