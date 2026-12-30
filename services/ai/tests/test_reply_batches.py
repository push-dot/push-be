"""Many answers in one process store their text half as often. No database."""

from __future__ import annotations

import asyncio

import pytest

from app.harness import jobs


class _Clock:
    def __init__(self) -> None:
        self.now = 1_000.0

    def __call__(self) -> float:
        return self.now


class _Ctx:
    def __init__(self) -> None:
        self.events: list[tuple[str, dict]] = []

    async def emit(self, kind: str, data: dict) -> None:
        self.events.append((kind, data))


def _rows(ctx: _Ctx) -> list[str]:
    return [data["text"] for kind, data in ctx.events if kind == "token"]


@pytest.fixture
def clock(monkeypatch: pytest.MonkeyPatch) -> _Clock:
    made = _Clock()
    monkeypatch.setattr(jobs, "monotonic", made)
    return made


@pytest.fixture(autouse=True)
def _closed_turns():
    before = jobs._ReplyTokens.open
    yield
    jobs._ReplyTokens.open = before


def _reply(ctx: _Ctx) -> jobs._ReplyTokens:
    return jobs._ReplyTokens(ctx, {"id": "job-1"}, "")


async def test_the_first_piece_is_sent_at_once_with_many_open_answers(clock: _Clock):
    jobs._ReplyTokens.open = 31
    ctx = _Ctx()
    await _reply(ctx).add("ab")
    assert _rows(ctx) == ["ab"]
    assert clock.now == 1_000.0


async def test_the_next_piece_waits_a_tenth_alone_and_a_fifth_when_busy(clock: _Clock):
    jobs._ReplyTokens.open = 1
    ctx = _Ctx()
    reply = _reply(ctx)
    await reply.add("ab")
    await reply.add("cd")
    clock.now += 0.1
    await reply.add("ef")
    assert _rows(ctx) == ["ab", "cdef"]
    assert "".join(_rows(ctx)) == "abcdef"

    clock.now = 1_000.0
    jobs._ReplyTokens.open = 31
    ctx = _Ctx()
    reply = _reply(ctx)
    await reply.add("ab")
    assert _rows(ctx) == ["ab"]
    await reply.add("cd")
    clock.now += 0.1
    await reply.add("ef")
    assert _rows(ctx) == ["ab"]
    clock.now += 0.1
    await reply.add("gh")
    assert _rows(ctx) == ["ab", "cdefgh"]
    assert "".join(_rows(ctx)) == "abcdefgh"


async def test_a_longer_flush_wait_still_holds_the_second_piece(clock: _Clock, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(jobs, "_TOKEN_FLUSH_SECONDS", 60)
    jobs._ReplyTokens.open = 31
    ctx = _Ctx()
    reply = _reply(ctx)
    await reply.add("ab")
    await reply.add("cd")
    clock.now += 0.2
    await reply.add("ef")
    assert _rows(ctx) == ["ab"]


async def test_tick_counts_up_and_down_when_cancelled():
    before = jobs._ReplyTokens.open
    task = asyncio.create_task(_reply(_Ctx()).tick())
    await asyncio.sleep(0)
    assert jobs._ReplyTokens.open == before + 1
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert jobs._ReplyTokens.open == before


async def test_tick_wakes_half_as_often_when_many_answers_are_open(clock: _Clock, monkeypatch: pytest.MonkeyPatch):
    seen: list[float] = []

    async def fake_sleep(seconds: float) -> None:
        seen.append(seconds)
        clock.now += seconds
        if len(seen) > 1:
            await asyncio.Event().wait()

    monkeypatch.setattr(jobs.asyncio, "sleep", fake_sleep)

    async def wake(open_count: int) -> None:
        seen.clear()
        jobs._ReplyTokens.open = open_count
        ctx = _Ctx()
        reply = _reply(ctx)
        await reply.add("ab")
        await reply.add("cd")
        task = asyncio.create_task(reply.tick())
        # jobs.asyncio.sleep is the process sleep, so this wait must not call it.
        opened = asyncio.Event()
        asyncio.get_running_loop().call_soon(opened.set)
        await opened.wait()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert seen[0] == (0.2 if open_count > 30 else 0.1)
        assert "".join(_rows(ctx)) == "abcd"
        assert jobs._ReplyTokens.open == open_count

    await wake(1)
    await wake(31)
