"""Turns whose memory save failed are saved later (CI job test-db sets BILLING_PG_URL).

Every test has its own hour in a past year, so the pick-up sees no other test's turns.
"""

from __future__ import annotations

import asyncio
import logging
import os
import random
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import pytest

from app.harness.personal import conversation_memory as cm
from app.infrastructure.store_chat_jobs import assistant_message_id, user_message_id
from tests.queue_redis import GroupCheckedRedis

asyncpg = pytest.importorskip("asyncpg")
URL = os.environ.get("BILLING_PG_URL", "")
needs_db = pytest.mark.skipif(not URL, reason="BILLING_PG_URL is not set")


class Embedder:
    model = "BAAI/bge-m3"

    def __init__(self, during=None):
        self.during = during

    async def embed(self, texts):
        if self.during is not None:
            await self.during()
        return [[0.1] * 1024 for _ in texts]


@pytest.fixture
async def db():
    from app.db import DB, _init_conn

    pool = await asyncpg.create_pool(URL, init=_init_conn, min_size=0, max_size=4)
    made: list = []
    try:
        yield DB(pool), made
    finally:
        for table in ("messages", "conversations", "operations"):
            await pool.execute(f"DELETE FROM {table} WHERE user_id = ANY($1::uuid[])", made)
        await pool.execute("DELETE FROM users WHERE id = ANY($1::uuid[])", made)
        await pool.close()


def hour() -> datetime:
    return datetime(2001, 1, 1, tzinfo=UTC) + timedelta(hours=random.randrange(10**5))


async def person(db, made, at: datetime, *, consent: bool = True):
    user = uuid4()
    made.append(user)
    await db.q().execute(
        "INSERT INTO users (id, provider, provider_subject, display_name) VALUES ($1, 'test', $2, 'pickup')",
        user,
        str(user),
    )
    await db.q().execute(
        "INSERT INTO user_consents (user_id, conversation_memory, conversation_memory_at) VALUES ($1, $2, $3)",
        user,
        consent,
        at - timedelta(days=1),
    )
    return user


async def turn(
    db, user, at: datetime, *, job_status: str = "DONE", reply: str = "세 곳을 찾았어요"
):
    job, conversation, operation = uuid4(), uuid4(), uuid4()
    await db.q().execute(
        "INSERT INTO conversations (id, user_id, title) VALUES ($1, $2, 't')", conversation, user
    )
    await db.q().execute(
        "INSERT INTO ai_jobs (id, type, queue, user_id, status, max_attempts, payload, conversation_id, updated_at) "
        "VALUES ($1, 'chat', 'q:chat', $2, $3, 3, '{}', $4, $5)",
        job,
        user,
        job_status,
        conversation,
        at,
    )
    await db.q().execute(
        "INSERT INTO operations (id, user_id, type, status) VALUES ($1, $2, 'CHAT_MESSAGE', 'SUCCEEDED')",
        operation,
        user,
    )
    for message, role, text in (
        (user_message_id(job), "USER", "백엔드 공고 찾아줘"),
        (assistant_message_id(job), "ASSISTANT", reply),
    ):
        await db.q().execute(
            "INSERT INTO messages (id, user_id, conversation_id, role, text, operation_id, created_at) "
            "VALUES ($1, $2, $3, $4, $5, $6, $7)",
            message,
            user,
            conversation,
            role,
            text,
            operation,
            at,
        )
    return conversation, assistant_message_id(job)


async def kept(db, user) -> int:
    return await db.q().fetchval(
        "SELECT count(*) FROM conversation_memories WHERE user_id = $1", user
    )


async def pick_up(db, at: datetime, embedder=None) -> int:
    return await cm.save_missed(
        db, embedder or Embedder(), cm.Pickup(at - timedelta(minutes=1)), at + timedelta(minutes=10)
    )


@needs_db
async def test_a_failed_save_is_picked_up_once(db):
    db, made = db
    at = hour()
    user = await person(db, made, at)
    conversation, message = await turn(db, user, at)

    async def down():
        raise TimeoutError

    with pytest.raises(TimeoutError):
        await cm.remember_turn(db, Embedder(down), user, conversation, message, "질문", "답")

    assert await pick_up(db, at) == 1
    assert await pick_up(db, at) == 0
    assert await kept(db, user) == 1


@needs_db
async def test_two_workers_at_once_save_it_once(db):
    db, made = db
    at = hour()
    user = await person(db, made, at)
    await turn(db, user, at)

    assert sum(await asyncio.gather(pick_up(db, at), pick_up(db, at))) == 1
    assert await kept(db, user) == 1


@needs_db
@pytest.mark.parametrize(
    "change",
    [
        "UPDATE user_consents SET conversation_memory = false WHERE user_id = $1 AND $2::timestamptz IS NOT NULL",
        "UPDATE user_consents SET conversation_memory_at = $2 WHERE user_id = $1",
        "UPDATE user_consents SET conversation_memory_cleared_at = $2 WHERE user_id = $1",
        "UPDATE users SET deletion_requested_at = $2 WHERE id = $1",
    ],
    ids=["switched-off", "agreed-later", "memory-deleted", "account-in-deletion"],
)
async def test_a_turn_without_the_right_to_a_memory_is_not_picked_up(db, change):
    db, made = db
    at = hour()
    user = await person(db, made, at)
    await turn(db, user, at)
    await db.q().execute(change, user, at + timedelta(seconds=1))

    assert await pick_up(db, at) == 0
    assert await kept(db, user) == 0


@needs_db
@pytest.mark.parametrize(
    "how", [{"job_status": "CANCELLED"}, {"reply": "  "}], ids=["cancelled", "empty"]
)
async def test_a_cancelled_or_empty_answer_is_not_picked_up(db, how):
    db, made = db
    at = hour()
    user = await person(db, made, at)
    await turn(db, user, at, **how)

    assert await pick_up(db, at) == 0


@needs_db
async def test_memories_deleted_while_the_text_is_embedded_stay_deleted(db):
    db, made = db
    at = hour()
    user = await person(db, made, at)
    await turn(db, user, at)

    async def clear():
        await db.q().execute(
            "UPDATE user_consents SET conversation_memory_cleared_at = $2 WHERE user_id = $1",
            user,
            at + timedelta(seconds=1),
        )

    assert await pick_up(db, at, Embedder(clear)) == 0
    assert await kept(db, user) == 0


@needs_db
async def test_a_turn_that_just_finished_or_finished_before_the_start_is_left(db):
    db, made = db
    at = hour()
    user = await person(db, made, at)
    await turn(db, user, at)

    early = cm.Pickup(at - timedelta(hours=1))
    assert await cm.save_missed(db, Embedder(), early, at + timedelta(minutes=4)) == 0
    late = cm.Pickup(at + timedelta(minutes=1))
    assert await cm.save_missed(db, Embedder(), late, at + timedelta(hours=1)) == 0


async def test_a_failed_read_saves_nothing():
    class Broken:
        def q(self):
            return self

        async def fetch(self, *args):
            raise asyncpg.UndefinedColumnError("conversation_memory_cleared_at")

    now = datetime.now(UTC)
    pickup = cm.Pickup(now - timedelta(hours=1))
    assert await cm.save_missed(Broken(), Embedder(), pickup, now) == 0


@needs_db
async def test_the_mark_stays_only_while_something_is_left(db, monkeypatch):
    db, made = db
    at = hour()
    user = await person(db, made, at)
    await turn(db, user, at)
    monkeypatch.setattr(cm, "_unsaved", False)
    pickup = cm.Pickup(at - timedelta(minutes=1))

    # Too young to take: looked at again. Taken: nothing is left.
    assert await cm.save_missed(db, Embedder(), pickup, at + timedelta(minutes=4)) == 0
    assert cm._unsaved
    monkeypatch.setattr(cm, "_unsaved", False)
    assert await cm.save_missed(db, Embedder(), pickup, at + timedelta(minutes=10)) == 1
    assert not cm._unsaved


async def one_pass(db, pickup, now: datetime, embedder=None) -> int:
    return await cm.save_missed(db, embedder or Embedder(), pickup, now)


def since(at: datetime) -> cm.Pickup:
    return cm.Pickup(at - timedelta(days=30))


@needs_db
async def test_a_turn_of_six_days_ago_is_saved_and_one_of_eight_is_not(db):
    db, made = db
    at = hour()
    user = await person(db, made, at - timedelta(days=9))
    await turn(db, user, at - timedelta(days=8))
    _conversation, young = await turn(db, user, at - timedelta(days=6))

    assert await one_pass(db, since(at), at) == 1
    assert await db.q().fetchval(
        "SELECT message_id FROM conversation_memories WHERE user_id = $1", user) == young


@needs_db
async def test_missed_turns_are_saved_oldest_first_and_a_failing_one_holds_back_none(db, monkeypatch):
    db, made = db
    at = hour()
    user = await person(db, made, at - timedelta(days=2))
    for hours in (1, 3, 2):
        await turn(db, user, at - timedelta(hours=hours), reply=f"{hours}시간 전")
    asked: list[str] = []

    class FailsOnTheOldest(Embedder):
        failing = True

        async def embed(self, texts):
            asked.append(texts[0].rsplit("Bot: ", 1)[1])
            if self.failing and "3시간" in texts[0]:
                raise TimeoutError
            return await super().embed(texts)

    embedder, pickup = FailsOnTheOldest(), since(at)
    assert await one_pass(db, pickup, at, embedder) == 2
    assert asked == ["3시간 전", "2시간 전", "1시간 전"]
    assert pickup.since == at - timedelta(hours=3)
    embedder.failing = False
    assert await one_pass(db, pickup, at + timedelta(minutes=10), embedder) == 1


@needs_db
async def test_many_finished_turns_are_read_in_three_pages(db, monkeypatch):
    db, made = db
    at = hour()
    user = await person(db, made, at - timedelta(days=2))
    await db.q().execute(
        "INSERT INTO ai_jobs (id, type, queue, user_id, status, max_attempts, payload, updated_at) "
        "SELECT gen_random_uuid(), 'chat', 'q:chat', $1, 'DONE', 3, '{}', $2::timestamptz + make_interval(secs => n) "
        "FROM generate_series(1, 1099) AS n",
        user, at - timedelta(hours=2),
    )
    await turn(db, user, at - timedelta(hours=1))
    pages = 0
    real = cm._pages

    async def counted(*args):
        nonlocal pages
        async for page in real(*args):
            pages += 1
            yield page

    monkeypatch.setattr(cm, "_pages", counted)
    assert await one_pass(db, cm.Pickup(at - timedelta(hours=3)), at) == 1
    assert pages == 3


@needs_db
async def test_busy_after_the_first_save_stops_the_pass_and_the_next_round_goes_on(db, monkeypatch):
    db, made = db
    at = hour()
    user = await person(db, made, at - timedelta(days=2))
    for hours in (2, 1):
        await turn(db, user, at - timedelta(hours=hours))
    pickup = since(at)
    monkeypatch.setattr(cm, "busy", iter([False, True]).__next__)

    assert await one_pass(db, pickup, at) == 1
    assert pickup.busy
    monkeypatch.setattr(cm, "busy", lambda: False)
    assert await one_pass(db, pickup, at) == 1
    assert await kept(db, user) == 2


@needs_db
async def test_two_rounds_at_once_with_one_lock_embed_every_turn_once(db, monkeypatch):
    db, made = db
    at = hour()
    user = await person(db, made, at - timedelta(days=2))
    for hours in (2, 1):
        await turn(db, user, at - timedelta(hours=hours))
    asked: list[str] = []

    class Slow(Embedder):
        async def embed(self, texts):
            asked.extend(texts)
            await asyncio.sleep(0.05)
            return await super().embed(texts)

    monkeypatch.setitem(cm._shared, "redis", GroupCheckedRedis(decode_responses=True))
    await asyncio.gather(*(cm._round(db, Slow(), since(at), at) for _ in range(2)))

    assert len(asked) == 2
    assert await kept(db, user) == 2


@needs_db
async def test_a_turn_that_waits_a_day_is_counted_once_an_hour(db, monkeypatch, caplog):
    db, made = db
    at = hour()
    user = await person(db, made, at - timedelta(days=2))
    await turn(db, user, at - timedelta(hours=25))
    monkeypatch.setattr(cm, "busy", lambda: True)
    monkeypatch.delitem(cm._shared, "redis", raising=False)
    pickup = since(at)

    with caplog.at_level(logging.WARNING):
        await cm._round(db, Embedder(), pickup, at)
        await cm._round(db, Embedder(), pickup, at + timedelta(minutes=30))

    assert [r.message for r in caplog.records] == ['{"event": "memory.waiting", "count": 1}']
