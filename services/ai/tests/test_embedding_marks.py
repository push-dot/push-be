"""The mark of a save being embedded. Two clients on one server stand for two processes."""

from __future__ import annotations

import asyncio

import pytest
from fakeredis import FakeServer
from fakeredis.aioredis import FakeRedis

from app.embedding import marks
from app.embedding.marks import any_marked, marked


@pytest.fixture
def two():
    server = FakeServer()
    return FakeRedis(server=server), FakeRedis(server=server)


async def test_another_process_sees_the_mark_until_the_block_ends(two):
    one, other = two
    assert not await any_marked(other)
    async with marked(one, 60):
        assert await any_marked(other)
    assert not await any_marked(other)


async def test_the_end_of_one_save_keeps_the_mark_of_another(two):
    one, other = two
    async with marked(one, 60):
        async with marked(other, 60):
            pass
        assert await any_marked(other)


async def test_a_block_that_raises_leaves_no_mark(two):
    one, other = two
    with pytest.raises(RuntimeError):
        async with marked(one, 60):
            raise RuntimeError
    assert not await any_marked(other)


async def test_a_cancelled_block_leaves_no_mark(two):
    one, other = two
    started = asyncio.Event()

    async def save():
        async with marked(one, 60):
            started.set()
            await asyncio.Event().wait()

    task = asyncio.create_task(save())
    await started.wait()
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert not await any_marked(other)


async def test_the_mark_of_a_dead_process_ends_after_its_seconds(two, monkeypatch):
    one, other = two
    monkeypatch.setattr(marks.time, "time", lambda: 1_000.0)
    dead = marked(one, 60)
    await dead.__aenter__()  # never left
    assert await any_marked(other)
    assert 0 < await other.ttl(marks.KEY) <= 60
    monkeypatch.setattr(marks.time, "time", lambda: 1_061.0)
    assert not await any_marked(other)


async def test_without_redis_there_is_no_mark():
    async with marked(None, 60):
        assert not await any_marked(None)
