"""Many answers in one process store their text half as often. No database."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest

from app.claimctx import LostClaim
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


async def test_pieces_a_tenth_apart_are_each_one_row(clock: _Clock):
    ctx = _Ctx()
    reply = _reply(ctx)
    await reply.add("a")
    clock.now += 0.1
    await reply.add("b")
    clock.now += 0.1
    await reply.add("c")
    assert _rows(ctx) == ["a", "b", "c"]
    assert "".join(_rows(ctx)) == "abc"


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


async def test_status_returns_before_its_row_and_later_rows_keep_their_order():
    class Slow(_Ctx):
        async def emit(self, kind: str, data: dict) -> None:
            if kind == "status":
                await asyncio.sleep(0.05)
            await super().emit(kind, data)

    ctx = Slow()
    reply = _reply(ctx)
    first = {"text": "하나", "phase": "working"}
    second = {"text": "둘", "phase": "working"}
    await reply.status(first)
    assert ctx.events == []
    await reply.say("글")
    await reply.emit("done", {"ok": True})
    await reply.status(second)
    async with reply.writing:
        reply._raise_behind()
    assert ctx.events == [
        ("status", first),
        ("token", {"text": "글"}),
        ("done", {"ok": True}),
        ("status", second),
    ]


async def test_a_status_error_is_raised_by_the_next_text():
    class Boom(_Ctx):
        async def emit(self, kind: str, data: dict) -> None:
            if kind == "status":
                raise LostClaim()
            await super().emit(kind, data)

    reply = _reply(Boom())
    await reply.status({"text": "하나", "phase": "working"})
    with pytest.raises(LostClaim):
        await reply.say("글")


async def test_a_status_error_ends_the_turn_when_nothing_follows():
    class Ctx:
        def __init__(self) -> None:
            self.job = {
                "id": "job-1", "user_id": "user-1", "conversation_id": "conv-1",
                "payload": {"text": "hi"},
            }

        async def emit(self, kind: str, data: dict) -> None:
            if kind == "status":
                raise LostClaim()

    class Graph:
        async def astream(self, *_args, **_kwargs):
            yield "custom", {"type": "status", "text": "읽는 중", "phase": "working"}

    async def cancelled(_job_id):
        return False

    with pytest.raises(LostClaim):
        await jobs.run_queue_turn(SimpleNamespace(graph=Graph()), Ctx(), cancelled)


async def test_a_cancelled_turn_leaves_no_status_write_running():
    started = asyncio.Event()
    release = asyncio.Event()

    class Ctx:
        def __init__(self) -> None:
            self.job = {
                "id": "job-1", "user_id": "user-1", "conversation_id": "conv-1",
                "payload": {"text": "hi"},
            }
            self.events: list[tuple[str, dict]] = []

        async def emit(self, kind: str, data: dict) -> None:
            if kind == "status":
                started.set()
                await release.wait()
            self.events.append((kind, data))

    class Graph:
        async def astream(self, *_args, **_kwargs):
            yield "custom", {"type": "status", "text": "읽는 중", "phase": "working"}
            yield "custom", {"token": "끝"}

    async def cancelled(_job_id):
        return False

    turn = asyncio.create_task(
        jobs.run_queue_turn(SimpleNamespace(graph=Graph()), Ctx(), cancelled))
    await started.wait()
    turn.cancel()
    await asyncio.sleep(0.05)
    assert not turn.done()
    release.set()
    with pytest.raises(asyncio.CancelledError):
        await turn
    assert not [
        task for task in asyncio.all_tasks()
        if task.get_name() == "jobs.status" and not task.done()
    ]
