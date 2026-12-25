"""A deploy runs two dispatchers for a moment: whatever both do at once is done once.
Real Postgres (BILLING_PG_URL), Redis in memory."""

from __future__ import annotations

import asyncio
import os
import signal
import uuid
from datetime import timedelta
from typing import cast

import httpx
import pytest
from fakeredis.aioredis import FakeRedis

from app.clock import utcnow
from app.queue import dispatcher as dispatcher_module
from app.queue.alerts import Alerts
from app.queue.dispatcher import Dispatcher
from app.queue.streams import StreamQueue
from app.workers.dispatcher_main import open_db

asyncpg = pytest.importorskip("asyncpg")

pytestmark = pytest.mark.skipif(
    not os.environ.get("BILLING_PG_URL"), reason="BILLING_PG_URL not set"
)


class SlowQueue(StreamQueue):
    """An add that takes a while, so the second dispatcher reads while the first still works."""

    async def add(self, queue, job_id):
        await asyncio.sleep(0.2)
        return await super().add(queue, job_id)


@pytest.fixture(autouse=True)
def _database(monkeypatch):
    monkeypatch.setenv("DATABASE_URL", os.environ.get("BILLING_PG_URL", ""))


@pytest.fixture
async def conn():
    made = await asyncpg.connect(os.environ["BILLING_PG_URL"])
    users = []
    yield made, users
    await made.execute("DELETE FROM users WHERE id = ANY($1::uuid[])", users)
    await made.close()


async def _job(conn, *, status="QUEUED", beat=None, outbox=False):
    made, users = conn
    user, job = uuid.uuid4(), uuid.uuid4()
    users.append(user)
    await made.execute(
        "INSERT INTO users (id, provider, provider_subject, display_name) "
        "VALUES ($1, 'email', $2, 'a')",
        user, str(user))
    await made.execute(
        "INSERT INTO ai_jobs "
        "(id, type, queue, user_id, status, max_attempts, payload, heartbeat_at) "
        "VALUES ($1, 'fit', 'q:document', $2, $3, 3, '{}', $4)", job, user, status, beat)
    if outbox:
        await made.execute("INSERT INTO outbox (job_id, queue) VALUES ($1, 'q:document')", job)
    return job


def _two(redis, **kwargs):
    return [Dispatcher(SlowQueue(redis), open_db, "s", **kwargs) for _ in range(2)]


async def _on_stream(redis, job):
    return sum(fields["jobId"] == str(job) for _, fields in await redis.xrange("q:document"))


async def test_one_outbox_row_becomes_one_message(conn):
    redis = FakeRedis(decode_responses=True)
    job = await _job(conn, outbox=True)
    first, second = _two(redis)
    try:
        await asyncio.gather(first.kick(), second.kick())
        assert await _on_stream(redis, job) == 1
    finally:
        await first.close_kick_db()
        await second.close_kick_db()


async def test_one_stale_job_loses_one_attempt_and_is_added_once(conn):
    redis = FakeRedis(decode_responses=True)
    job = await _job(conn, status="RUNNING", beat=utcnow() - timedelta(hours=1))
    first, second = _two(redis)
    await asyncio.gather(first.run_once(utcnow()), second.run_once(utcnow()))
    assert await conn[0].fetchval("SELECT attempts FROM ai_jobs WHERE id = $1", job) == 1
    assert await _on_stream(redis, job) == 1


async def test_one_parked_job_is_started_once():
    redis = FakeRedis(decode_responses=True)
    job = uuid.uuid4()
    first, second = _two(redis)
    await first.queue.delay("q:document", job, utcnow() - timedelta(seconds=1))
    await asyncio.gather(first.release_due(utcnow()), second.release_due(utcnow()))
    assert await _on_stream(redis, job) == 1


class Core:
    def __init__(self):
        self.calls = 0

    async def call(self, method, path, *, user_id):
        await asyncio.sleep(0.1)
        self.calls += 1


async def test_one_followup_calls_core_once():
    redis = FakeRedis(decode_responses=True)
    core = Core()
    first, second = _two(redis, core=core)
    await first.queue.book_followup(str(uuid.uuid4()), utcnow().timestamp() - 1)
    await asyncio.gather(first.run_followups(utcnow()), second.run_followups(utcnow()))
    assert core.calls == 1


class Answer:
    is_success = True


class Channel:
    def __init__(self):
        self.titles = []

    async def post(self, url, *, json, headers=None):
        await asyncio.sleep(0.1)
        self.titles.append(json["embeds"][0]["title"])
        return Answer()


async def test_one_alert_and_one_report_are_sent_once():
    redis = FakeRedis(decode_responses=True)
    channel = Channel()
    pair = [Dispatcher(StreamQueue(redis), open_db, "s", alerts=Alerts(
        cast(httpx.AsyncClient, channel), discord_url="http://discord",
        resend_key="", email_from="", email_to="")) for _ in range(2)]
    for one in pair:
        one.db_conditions = {"db_size": (True, "full")}
    reports = {"new_reports": ("one report", ["r1"])}
    for _ in range(2):
        await asyncio.gather(*(one.check_alerts(utcnow()) for one in pair),
                             *(one.alerts.announce(reports, utcnow(), redis=redis) for one in pair))
    assert sorted(channel.titles) == ["[경보] db_size", "[경보] new_reports"]


async def test_the_first_tick_does_not_wait():
    box = Dispatcher(StreamQueue(FakeRedis(decode_responses=True)), open_db, "s")
    ticked = asyncio.Event()

    async def tick(now):
        ticked.set()

    box.tick = tick
    stop = asyncio.Event()
    tasks = box.start_periodic(stop)
    try:
        await asyncio.wait_for(ticked.wait(), 1)
    finally:
        stop.set()
        await box.stop_periodic(tasks)


async def test_sigterm_lets_the_running_step_finish(monkeypatch):
    monkeypatch.setenv("DISPATCH_PORT", "0")
    box = Dispatcher(StreamQueue(FakeRedis(decode_responses=True)), open_db, "s")
    began, finished = asyncio.Event(), []

    async def tick(now):
        began.set()
        await asyncio.sleep(0.5)
        finished.append(True)

    box.tick = tick
    running = asyncio.create_task(box.run_forever())
    loop = asyncio.get_running_loop()
    try:
        await asyncio.wait_for(began.wait(), 5)
        await asyncio.sleep(0.1)
        signal.raise_signal(signal.SIGTERM)
        await asyncio.wait_for(running, 10)
        assert finished == [True]
    finally:
        loop.remove_signal_handler(signal.SIGTERM)
        loop.remove_signal_handler(signal.SIGINT)


async def test_a_step_that_does_not_end_is_cancelled(monkeypatch):
    monkeypatch.setattr(dispatcher_module, "STOP_WAIT_S", 0.1)
    box = Dispatcher(StreamQueue(FakeRedis(decode_responses=True)), open_db, "s")
    task = asyncio.create_task(asyncio.sleep(60))
    await box.stop_periodic([task])
    assert task.cancelled()
