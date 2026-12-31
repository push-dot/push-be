"""When past conversations are saved and searched: the pages, the pause while answers run, and the lock.

No database: the two reads of the pick-up are answered from a list. test_memory_pickup_pg.py runs the SQL.
"""

from __future__ import annotations

import asyncio
import json
import logging
from contextlib import nullcontext
from datetime import UTC, datetime, timedelta
from uuid import UUID, uuid4

import pytest
from fakeredis.aioredis import FakeRedis

from app.harness.jobs import _ReplyTokens
from app.harness.personal import conversation_memory as cm
from app.harness.runtime_save import _remember_turn
from app.infrastructure.store_chat_jobs import assistant_message_id
from tests.queue_redis import GroupCheckedRedis

NOW = datetime(2026, 5, 1, 12, tzinfo=UTC)


class Turns:
    """Finished chat jobs, and which of their turns have no memory yet."""

    def __init__(self) -> None:
        self.jobs: list[tuple[datetime, UUID]] = []
        self.missed: dict[UUID, datetime] = {}  # reply id -> when the reply was written
        self.pages = 0
        self.saved: list[UUID] = []
        self.failing: set[UUID] = set()

    def add(self, at: datetime, *, missed: bool = True) -> UUID:
        job = uuid4()
        self.jobs.append((at, job))
        reply = assistant_message_id(job)
        if missed:
            self.missed[reply] = at
        return reply

    def q(self) -> Turns:
        return self

    def _waiting(self, replies: list[UUID]) -> list[dict]:
        found = sorted((self.missed[r], r) for r in replies if r in self.missed)
        return [{"user_id": "u", "conversation_id": "c", "message_id": reply, "asked": "q", "reply": "a",
                 "finished_at": at} for at, reply in found]

    async def fetch(self, sql: str, *args):
        if "FROM ai_jobs" not in sql:
            return self._waiting(args[1])
        after, last, until = args
        self.pages += 1
        rows = sorted(j for j in self.jobs if j > (after, last) and j[0] <= until)
        return [{"id": job, "updated_at": at} for at, job in rows[:cm.PICKUP_PAGE]]

    async def fetchval(self, _sql: str, *args):
        return len(self._waiting(args[1]))


@pytest.fixture
def turns(monkeypatch):
    made = Turns()

    async def remember(_db, _embedder, _user, _conversation, message, *_text, **_over):
        if message in made.failing:
            raise TimeoutError
        await asyncio.sleep(0)
        made.saved.append(message)
        del made.missed[message]
        return True

    class Embedder:
        model = "m"

    monkeypatch.setattr(cm, "remember_turn", remember)
    monkeypatch.setattr(cm, "shared_embedder", Embedder)
    monkeypatch.setattr(cm, "_unsaved", False)
    monkeypatch.setattr(_ReplyTokens, "open", 0)
    monkeypatch.delenv("EMBEDDING_PROVIDER", raising=False)
    monkeypatch.delitem(cm._shared, "redis", raising=False)
    return made


def start(at: datetime = NOW) -> cm.Pickup:
    return cm.Pickup(at - cm.PICKUP_WINDOW)


async def run_round(turns: Turns, pickup: cm.Pickup, now: datetime = NOW) -> None:
    await cm._round(turns, cm.shared_embedder(), pickup, now)


def test_busy_is_more_than_eight_open_answers(monkeypatch):
    monkeypatch.setattr(_ReplyTokens, "open", cm.BUSY_ANSWERS)
    assert not cm.busy()
    monkeypatch.setattr(_ReplyTokens, "open", cm.BUSY_ANSWERS + 1)
    assert cm.busy()


async def test_six_days_old_is_saved_and_eight_days_old_is_not(turns):
    turns.add(NOW - timedelta(days=8))
    young = turns.add(NOW - timedelta(days=6))
    await run_round(turns, cm.Pickup(NOW - timedelta(days=30)))
    assert turns.saved == [young]


async def test_the_oldest_turn_is_saved_first(turns):
    third, first, second = (turns.add(NOW - timedelta(hours=h)) for h in (1, 3, 2))
    await run_round(turns, start())
    assert turns.saved == [first, second, third]


async def test_a_turn_that_always_fails_holds_back_no_other_and_is_tried_again(turns):
    bad, second, third = (turns.add(NOW - timedelta(hours=h)) for h in (3, 2, 1))
    turns.failing.add(bad)
    pickup = start()
    await run_round(turns, pickup)
    assert turns.saved == [second, third] and cm._unsaved
    assert pickup.since == NOW - timedelta(hours=3)
    turns.failing.clear()
    await run_round(turns, pickup, NOW + timedelta(minutes=10))
    assert turns.saved == [second, third, bad]
    assert pickup.since == NOW + timedelta(minutes=10) - cm.PICKUP_AFTER


async def test_a_turn_too_young_is_left_for_the_next_pass(turns):
    turns.add(NOW - timedelta(minutes=1))
    pickup = start()
    await run_round(turns, pickup)
    assert turns.saved == [] and cm._unsaved and pickup.since == NOW - timedelta(minutes=1)


async def test_many_finished_turns_are_read_in_pages(turns):
    for second in range(1_099):
        turns.add(NOW - timedelta(hours=2) + timedelta(seconds=second), missed=False)
    last = turns.add(NOW - timedelta(hours=1))
    await cm.save_missed(turns, cm.shared_embedder(), start(), NOW)
    assert turns.saved == [last] and turns.pages == 3


async def test_busy_stops_the_pass_and_the_next_round_goes_on(turns, monkeypatch):
    first, second = turns.add(NOW - timedelta(hours=2)), turns.add(NOW - timedelta(hours=1))
    monkeypatch.setattr(cm, "busy", lambda: bool(turns.saved))
    pickup = start()
    await run_round(turns, pickup)
    assert turns.saved == [first] and pickup.busy and cm._unsaved
    monkeypatch.setattr(cm, "busy", lambda: False)
    await run_round(turns, pickup)
    assert turns.saved == [first, second] and not pickup.busy


async def test_two_rounds_at_once_with_one_lock_save_every_turn_once(turns, monkeypatch):
    both = [turns.add(NOW - timedelta(hours=2)), turns.add(NOW - timedelta(hours=1))]
    redis = GroupCheckedRedis(decode_responses=True)
    monkeypatch.setitem(cm._shared, "redis", redis)
    await asyncio.gather(run_round(turns, start()), run_round(turns, start()))
    assert turns.saved == both and cm._unsaved
    assert await redis.get(cm.PICKUP_LOCK) is None


async def test_a_lost_lock_stops_the_round(turns, monkeypatch):
    first, _second = turns.add(NOW - timedelta(hours=2)), turns.add(NOW - timedelta(hours=1))

    async def renew() -> bool:
        return not turns.saved

    monkeypatch.setitem(cm._shared, "redis", object())
    monkeypatch.setattr(cm, "job_lock", lambda *_args: nullcontext(renew))
    await run_round(turns, start())
    assert turns.saved == [first] and cm._unsaved


async def test_turns_that_wait_a_day_are_counted_once_an_hour(turns, monkeypatch, caplog):
    turns.add(NOW - timedelta(hours=25))
    turns.add(NOW - timedelta(hours=23))
    monkeypatch.setattr(cm, "busy", lambda: True)
    pickup = start()
    with caplog.at_level(logging.WARNING):
        await run_round(turns, pickup)
        await run_round(turns, pickup, NOW + timedelta(minutes=59))
    assert [json.loads(r.message) for r in caplog.records] == [{"event": "memory.waiting", "count": 1}]


async def test_after_a_stop_for_busy_answers_the_next_round_comes_soon(turns, monkeypatch):
    class Stop(BaseException):
        pass

    waits: list[float] = []

    async def sleep(seconds):
        waits.append(seconds)
        if len(waits) == 3:
            raise Stop

    async def round_(_db, _embedder, pickup, _now):
        pickup.busy = len(waits) == 1
        cm.note_failed_save()

    monkeypatch.setattr(cm, "_round", round_)
    monkeypatch.setattr(cm, "_unsaved", True)
    monkeypatch.setattr(cm.asyncio, "sleep", sleep)
    with pytest.raises(Stop):
        await cm.save_missed_forever(object())
    assert waits == [cm.PICKUP_EVERY_S, cm.PICKUP_BUSY_S, cm.PICKUP_EVERY_S]


class Memories:
    """Answers the recall's reads and keeps what it was asked."""

    def __init__(self, *, rows: bool = True) -> None:
        self.rows = rows
        self.asked: list[str] = []
        self.inserted: tuple = ()

    def q(self) -> Memories:
        return self

    async def run(self, work):
        return await work()

    async def fetchval(self, sql, *_args):
        self.asked.append(sql)
        return self.rows

    async def fetch(self, sql, *_args):
        self.asked.append(sql)
        return [{"id": 1, "text": "found"}]

    async def execute(self, sql, *args):
        self.asked.append(sql)
        self.inserted = args
        return "INSERT 0 1"


class Counting:
    model = "m"

    def __init__(self) -> None:
        self.texts: list[str] = []

    async def embed(self, texts):
        self.texts += texts
        return [[0.0] for _ in texts]


async def recalled(db: Memories, embedder: Counting) -> list[str]:
    return await cm.recall(db, embedder, uuid4(), uuid4(), "question", allowed=True)


async def test_without_a_past_conversation_nothing_is_embedded(monkeypatch):
    monkeypatch.setattr(_ReplyTokens, "open", 0)
    db, embedder = Memories(rows=False), Counting()
    assert await recalled(db, embedder) == []
    assert embedder.texts == [] and len(db.asked) == 1


async def test_a_busy_process_searches_the_words_only(monkeypatch):
    monkeypatch.setattr(_ReplyTokens, "open", cm.BUSY_ANSWERS + 1)
    db, embedder = Memories(), Counting()
    assert await recalled(db, embedder) == ["found"]
    assert embedder.texts == []
    assert any("<%" in sql for sql in db.asked) and not any("<=>" in sql for sql in db.asked)


async def test_while_a_turn_is_embedded_a_question_searches_the_words_only(monkeypatch):
    async def yes(*_args):
        return True

    started, release = asyncio.Event(), asyncio.Event()

    class Slow(Counting):
        async def embed(self, texts):
            started.set()
            await release.wait()
            return await super().embed(texts)

    monkeypatch.setattr(cm, "consented", yes)
    monkeypatch.setattr(_ReplyTokens, "open", 0)
    monkeypatch.setitem(cm._shared, "redis", FakeRedis())
    save = asyncio.create_task(cm.remember_turn(Memories(), Slow(), uuid4(), uuid4(), uuid4(), "asked", "answer"))
    await started.wait()

    db, embedder = Memories(), Counting()
    assert await recalled(db, embedder) == ["found"]
    assert embedder.texts == []
    assert any("<%" in sql for sql in db.asked) and not any("<=>" in sql for sql in db.asked)

    release.set()
    assert await save
    db, embedder = Memories(), Counting()
    assert await recalled(db, embedder) == ["found"]
    assert embedder.texts == ["question"]
    assert any("<=>" in sql for sql in db.asked)


async def test_a_busy_process_leaves_the_save_for_later(monkeypatch):
    async def never(*_args, **_kwargs):
        raise AssertionError("no save while busy")

    monkeypatch.setattr(cm, "remember_turn", never)
    monkeypatch.setattr(cm, "_unsaved", False)
    monkeypatch.setattr(_ReplyTokens, "open", cm.BUSY_ANSWERS + 1)
    monkeypatch.delenv("EMBEDDING_PROVIDER", raising=False)
    await _remember_turn(object(), {}, "answer")
    assert cm._unsaved


async def test_the_start_of_a_turn_is_embedded_and_the_whole_turn_kept(monkeypatch):
    async def yes(*_args):
        return True

    monkeypatch.setattr(cm, "consented", yes)
    db, embedder = Memories(), Counting()
    assert await cm.remember_turn(db, embedder, uuid4(), uuid4(), uuid4(), "q" * 600, "a" * 3_000)
    [sent] = embedder.texts
    assert len(sent) == cm.EMBED_CHARS == 800
    assert db.inserted[4].startswith(sent) and len(db.inserted[4]) == cm.TEXT_MAX
