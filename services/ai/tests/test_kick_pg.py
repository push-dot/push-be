"""One outbox row read by two dispatchers, against the real claim (CI job test-db). The test rolls back."""

from __future__ import annotations

import asyncio
import os
from uuid import uuid4

import pytest
from fakeredis.aioredis import FakeRedis

from app.infrastructure.store_chat_jobs import ChatJobStore, QueueJobs
from app.queue.dispatcher import Dispatcher
from app.queue.streams import StreamQueue
from tests.test_background_completion_pg import NOW, URL, db  # noqa: F401

pytestmark = pytest.mark.skipif(not URL, reason="BILLING_PG_URL is not set")


async def test_an_outbox_row_read_by_two_dispatchers_starts_the_job_once(db):  # noqa: F811
    user, job_id = uuid4(), uuid4()
    await db.q().execute(
        "INSERT INTO users (id, provider, provider_subject, display_name) VALUES ($1, 'test', $2, 'kick')",
        user, str(user))
    await db.q().execute(
        "INSERT INTO ai_jobs (id, type, queue, user_id, status, attempts, max_attempts, payload) "
        "VALUES ($1, 'chat', 'q:chat', $2, 'QUEUED', 0, 4, '{}')", job_id, user)
    both_read = asyncio.Barrier(2)

    class Outbox:
        async def pending_outbox(self):
            await both_read.wait()
            return [{"id": 1, "job_id": job_id, "queue": "q:chat"}]

        async def mark_dispatched(self, ids, at):
            return None

        async def close(self):
            return None

    queue = StreamQueue(FakeRedis(decode_responses=True))
    boxes = [Dispatcher(queue, lambda: asyncio.sleep(0, Outbox()), "kick") for _ in range(2)]
    await asyncio.wait_for(asyncio.gather(*(box.kick() for box in boxes)), 5)
    messages = await queue.read("ai", "w", ["q:chat"], 10, 0)
    assert [m.job_id for m in messages] == [job_id, job_id]

    jobs = QueueJobs(ChatJobStore(db))
    claims = [await jobs.claim(m.job_id, NOW) for m in messages]

    assert [claim is not None for claim in claims] == [True, False]
    for box in boxes:
        await box.close_kick_db()
