"""Saving a finished turn to past conversations: after the turn, and also when the embedding server
is busy. A made-up embedding server, real Postgres (BILLING_PG_URL), the whole turn path."""

from __future__ import annotations

import asyncio
import json
import os
import time
from datetime import timedelta
from uuid import uuid4

import httpx
import pytest
from langchain_core.messages import HumanMessage

from app.db import DB
from app.embedding import tei
from app.framework import tasks
from app.harness.personal import conversation_memory as cm
from app.harness.runtime_state import _stable_ids
from app.infrastructure.store_chat_jobs import assistant_message_id, user_message_id
from tests.provider_turn import Provider, answer, chat, shorten


@pytest.fixture
async def pool():
    url = os.environ.get("BILLING_PG_URL")
    if not url:
        pytest.skip("BILLING_PG_URL not set")
    asyncpg = pytest.importorskip("asyncpg")
    made = await asyncpg.create_pool(url, min_size=1, max_size=10)
    yield made
    await made.close()


def _vectors(request: httpx.Request) -> httpx.Response:
    inputs = json.loads(request.content)["inputs"]
    return httpx.Response(200, json=[[0.1] * 1024 for _ in inputs])


def _embedder(handler) -> tei.TeiEmbedder:
    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    return tei.TeiEmbedder("http://embed", client)


async def _allow_memory(pool, user) -> None:
    await pool.execute(
        "UPDATE user_consents SET conversation_memory = true, "
        "conversation_memory_version = '2.0' WHERE user_id = $1",
        user,
    )


async def _message(pool, message, user, conversation) -> None:
    await pool.execute(
        "INSERT INTO messages (id, user_id, conversation_id, role, text) "
        "VALUES ($1, $2, $3, 'ASSISTANT', 'a')",
        message,
        user,
        conversation,
    )


async def _old_talk(pool, user) -> None:
    conversation, message = uuid4(), uuid4()
    await pool.execute(
        "INSERT INTO conversations (id, user_id, title) VALUES ($1, $2, 't')", conversation, user
    )
    await _message(pool, message, user, conversation)
    assert await cm.remember_turn(
        DB(pool), _embedder(_vectors), user, conversation, message, "백엔드 공고 찾아줘", "세 곳이에요")


async def _rows(pool, user) -> int:
    return await pool.fetchval(
        "SELECT count(*) FROM conversation_memories WHERE user_id = $1", user
    )


async def test_24_saves_at_once_all_reach_a_server_that_takes_8(pool):
    open_now, most, refused = 0, 0, 0

    async def busy_server(request):
        nonlocal open_now, most, refused
        if open_now >= 8:
            refused += 1
            return httpx.Response(429)
        open_now += 1
        most = max(most, open_now)
        await asyncio.sleep(0.3)
        open_now -= 1
        return _vectors(request)

    person = await chat(pool, "http://unused")
    await _allow_memory(pool, person.user)
    messages = [uuid4() for _ in range(24)]
    for message in messages:
        await _message(pool, message, person.user, person.conversation)
    embedder = _embedder(busy_server)

    await asyncio.gather(*(
        cm.remember_turn(
            DB(pool), embedder, person.user, person.conversation, message, "질문", "답"
        )
        for message in messages
    ))

    assert await _rows(pool, person.user) == 24
    assert (refused, most) == (0, 3)


@pytest.mark.parametrize("first", [429, 503, httpx.ConnectError("refused")])
async def test_a_busy_or_unreachable_server_is_asked_again(monkeypatch, first):
    monkeypatch.setattr(tei, "_RETRY_AFTER_S", (0.01,))
    asked = 0

    async def once_busy(request):
        nonlocal asked
        asked += 1
        if asked == 1:
            if isinstance(first, Exception):
                raise first
            return httpx.Response(first)
        return _vectors(request)

    assert len(await _embedder(once_busy).embed(["a"])) == 1
    assert asked == 2


@pytest.mark.parametrize(("code", "asked_times"), [(500, 1), (429, 3)])
async def test_other_errors_and_the_last_try_reach_the_caller(monkeypatch, code, asked_times):
    monkeypatch.setattr(tei, "_RETRY_AFTER_S", (0.01, 0.01))
    asked = 0

    async def refuses(_request):
        nonlocal asked
        asked += 1
        return httpx.Response(code)

    with pytest.raises(httpx.HTTPStatusError):
        await _embedder(refuses).embed(["a"])
    assert asked == asked_times


async def test_a_waiting_retry_holds_no_place(monkeypatch):
    monkeypatch.setenv("EMBED_AT_ONCE", "1")
    monkeypatch.setattr(tei, "_gate", None)
    monkeypatch.setattr(tei, "_RETRY_AFTER_S", (0.2,))
    served: list[str] = []

    async def server(request):
        text = json.loads(request.content)["inputs"][0]
        served.append(text)
        return httpx.Response(429) if served == ["first"] else _vectors(request)

    embedder = _embedder(server)
    await asyncio.gather(embedder.embed(["first"]), embedder.embed(["second"]))
    assert served == ["first", "second", "first"]


async def test_a_callers_time_limit_ends_the_retries_on_time(monkeypatch):
    monkeypatch.setattr(tei, "_RETRY_AFTER_S", (0.5, 1, 2, 4))

    async def refuses(_request):
        return httpx.Response(429)

    started = time.monotonic()
    with pytest.raises(TimeoutError):
        await asyncio.wait_for(_embedder(refuses).embed(["a"]), 0.2)
    assert time.monotonic() - started < 0.45


class _Held:
    """Embeds a question at once, and a finished turn only after `release`."""

    model = "BAAI/bge-m3"

    def __init__(self):
        self.saving, self.release = asyncio.Event(), asyncio.Event()

    async def embed(self, texts):
        if texts[0].startswith("사용자: "):
            self.saving.set()
            await self.release.wait()
        return [[0.1] * 1024 for _ in texts]


@pytest.fixture
def held(monkeypatch):
    shorten(monkeypatch)
    embedder = _Held()
    monkeypatch.setattr(cm, "shared_embedder", lambda: embedder)
    return embedder


async def _saved() -> None:
    saves = tasks.running(tasks.MEMORY_SAVE)
    if saves:
        await asyncio.wait(saves, timeout=10)


CHANGES = {
    "nothing": ([], 1),
    "memory switched off": (
        ["UPDATE user_consents SET conversation_memory = false WHERE user_id = $1"], 0),
    "conversation erased": (
        ["DELETE FROM messages WHERE user_id = $1", "DELETE FROM conversations WHERE user_id = $1"],
        0),
    "account deleted": (["UPDATE users SET deletion_requested_at = now() WHERE id = $1"], 0),
}


@pytest.mark.parametrize("change", CHANGES)
async def test_the_turn_ends_first_and_a_later_change_still_counts(pool, held, caplog, change):
    statements, rows = CHANGES[change]
    async with Provider(answer()) as provider:
        person = await chat(pool, provider.url)
        await _allow_memory(pool, person.user)
        job = await person.send("질문이에요")
        assert await asyncio.wait_for(person.work(), 20) == "done"
    await asyncio.wait_for(held.saving.wait(), 5)
    assert await _rows(pool, person.user) == 0
    await _message(pool, _stable_ids(str(job))[1], person.user, person.conversation)
    for statement in statements:
        await pool.execute(statement, person.user)
    held.release.set()
    await _saved()

    assert await _rows(pool, person.user) == rows
    assert "conversation memory save failed" not in caplog.text


PUT_OFF = {
    **CHANGES,
    "memory deleted": (
        ["UPDATE user_consents SET conversation_memory_cleared_at = now() WHERE user_id = $1"], 0),
}


@pytest.mark.parametrize("change", PUT_OFF)
async def test_a_busy_process_saves_the_turn_in_the_next_round(pool, held, monkeypatch, change):
    statements, rows = PUT_OFF[change]
    monkeypatch.setattr(cm, "busy", lambda: True)
    monkeypatch.setattr(cm, "_unsaved", False)
    held.release.set()
    async with Provider(answer()) as provider:
        person = await chat(pool, provider.url)
        await _allow_memory(pool, person.user)
        await pool.execute(
            "UPDATE user_consents SET conversation_memory_at = now() - interval '1 day' WHERE user_id = $1",
            person.user)
        job = await person.send("질문이에요")
        assert await asyncio.wait_for(person.work(), 20) == "done"
    await _saved()
    assert cm._unsaved and not held.saving.is_set()
    assert await _rows(pool, person.user) == 0
    # Read before the change: erasing the conversation removes the job row.
    finished = await pool.fetchval("SELECT updated_at FROM ai_jobs WHERE id = $1", job)
    # The harness keeps the operation and both messages in memory; the look for missed turns reads the database.
    operation = uuid4()
    await pool.execute(
        "INSERT INTO operations (id, user_id, type, status) VALUES ($1, $2, 'CHAT_MESSAGE', 'SUCCEEDED')",
        operation, person.user)
    for message, role, text in (
        (user_message_id(job), "USER", "질문이에요"),
        (assistant_message_id(job), "ASSISTANT", "답이에요"),
    ):
        await pool.execute(
            "INSERT INTO messages (id, user_id, conversation_id, role, text, operation_id, created_at) "
            "VALUES ($1, $2, $3, $4, $5, $6, $7)",
            message, person.user, person.conversation, role, text, operation, finished)
    for statement in statements:
        await pool.execute(statement, person.user)

    monkeypatch.setattr(cm, "busy", lambda: False)
    monkeypatch.delitem(cm._shared, "redis", raising=False)
    await cm.save_missed(DB(pool), held, cm.Pickup(finished - timedelta(seconds=1)), finished + timedelta(minutes=10))

    assert await _rows(pool, person.user) == rows


async def test_the_word_search_finds_a_turn_while_busy(pool, monkeypatch):
    monkeypatch.setattr(cm, "busy", lambda: True)
    person = await chat(pool, "http://unused")
    await _allow_memory(pool, person.user)
    message = uuid4()
    await _message(pool, message, person.user, person.conversation)
    saved = _embedder(_vectors)
    assert await cm.remember_turn(
        DB(pool), saved, person.user, person.conversation, message, "백엔드 공고 찾아줘", "세 곳이에요")

    async def never(_request):
        raise AssertionError("no embedding while busy")

    found = await cm.recall(DB(pool), _embedder(never), person.user, uuid4(), "백엔드 공고", allowed=True)
    assert len(found) == 1 and "백엔드" in found[0]


async def test_a_stopping_worker_waits_for_an_open_save(pool, held):
    async with Provider(answer()) as provider:
        person = await chat(pool, provider.url)
        await _allow_memory(pool, person.user)
        person.worker.block_ms = 50
        job = await person.send("질문이에요")
        await _message(pool, _stable_ids(str(job))[1], person.user, person.conversation)
        running = asyncio.create_task(person.worker.run_forever())
        await asyncio.wait_for(held.saving.wait(), 20)
        person.worker.stop()
        asyncio.get_running_loop().call_later(1.5, held.release.set)
        await asyncio.wait_for(running, 20)

    assert await _rows(pool, person.user) == 1


async def test_a_slow_recall_is_left_out_after_two_seconds(pool, monkeypatch):
    class Slow:
        model = "BAAI/bge-m3"

        async def embed(self, texts):
            await asyncio.sleep(30)

    monkeypatch.setattr(cm, "shared_embedder", Slow)
    person = await chat(pool, "http://unused")
    await _allow_memory(pool, person.user)
    await _old_talk(pool, person.user)
    state = {
        "messages": [HumanMessage(content="지난번 이야기")],
        "user_id": str(person.user),
        "conversation_id": str(person.conversation),
    }

    started = time.monotonic()
    assert await asyncio.wait_for(cm.recall_lines(DB(pool), state), 10) == []
    assert 1.9 < time.monotonic() - started < 3


@pytest.mark.parametrize(("first", "asked_times"), [(httpx.ConnectError("down"), 1), (429, 2)])
async def test_recall_asks_again_only_a_busy_server(pool, monkeypatch, first, asked_times):
    """A person is waiting: an unreachable server is left at once. The save keeps its retries
    (test_a_busy_or_unreachable_server_is_asked_again)."""
    monkeypatch.setattr(tei, "_RETRY_AFTER_S", (0.5, 1, 2, 4))
    asked = 0

    async def server(request):
        nonlocal asked
        asked += 1
        if isinstance(first, Exception):
            raise first
        return httpx.Response(first) if asked == 1 else _vectors(request)

    embedder = _embedder(server)
    monkeypatch.setattr(cm, "shared_embedder", lambda: embedder)
    person = await chat(pool, "http://unused")
    await _allow_memory(pool, person.user)
    await _old_talk(pool, person.user)
    state = {
        "messages": [HumanMessage(content="지난번 이야기")],
        "user_id": str(person.user),
        "conversation_id": str(person.conversation),
    }

    started = time.monotonic()
    lines = await cm.recall_lines(DB(pool), state)
    if asked_times == 1:
        assert lines == []
    else:
        assert len(lines) == 1 and "백엔드" in lines[0]
    assert asked == asked_times
    assert time.monotonic() - started < (0.4 if asked_times == 1 else 1.5)
