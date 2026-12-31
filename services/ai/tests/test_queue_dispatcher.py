import asyncio
import signal
from datetime import UTC, datetime, timedelta
from uuid import UUID, uuid4

import pytest
from fastapi.testclient import TestClient

from app.queue.backoff import backoff_seconds
from app.queue.config import (
    FOLLOWUP_KEY,
    FOLLOWUP_SLACK_S,
    IDLE_OUTBOX_S,
    PROMOTE_S,
    RELEASE_S,
    SWEEP_S,
    heartbeat_limits,
    visibility_limits,
)
from app.queue.dispatcher import Dispatcher, kick_app
from app.queue.streams import StreamQueue
from tests.queue_redis import GroupCheckedRedis as FakeRedis

NOW = datetime(2026, 10, 22, 12, 0, tzinfo=UTC)
CHAT = UUID("11111111-1111-4111-8111-111111111111")
DOC = UUID("22222222-2222-4222-8222-222222222222")
SECRET = "dispatch-test-secret"


class MemoryDB:
    def __init__(self, holder, jobs, outbox):
        self.holder = holder
        self.jobs = jobs
        self.outbox = outbox
        holder["live"] += 1

    async def close(self):
        self.holder["live"] -= 1

    async def pending_outbox(self):
        return [row for row in self.outbox if row["dispatched_at"] is None]

    async def mark_dispatched(self, ids, at):
        for row in self.outbox:
            if row["id"] in ids:
                row["dispatched_at"] = at

    async def running_jobs(self):
        return [job for job in self.jobs if job["status"] == "RUNNING"]

    async def mark_retry(self, ids, now, beats=None):
        out = []
        for job in self.jobs:
            if job["id"] in set(ids) and job["status"] == "RUNNING" and (beats or {}).get(job["id"], job["heartbeat_at"]) == job["heartbeat_at"]:
                job["attempts"] += 1
                job["status"] = "DEAD" if job["attempts"] >= job["max_attempts"] else "RETRY"
                job["run_after"] = now
                job["updated_at"] = now
                out.append({"id": job["id"], "queue": job["queue"], "status": job["status"]})
        return out

    async def pending_jobs(self, now):
        return [
            job for job in self.jobs
            if job["status"] in ("QUEUED", "RETRY") and job["run_after"] <= now
        ]

    async def reconcile_credits(self, now):
        return 0

    async def purge_finished(self, now):
        return 0

    async def compact_finished(self, now):
        return 0

    async def sweep_orphan_checkpoints(self):
        return 0

    async def expire_approvals(self, now):
        return None

    async def expire_syncs(self, now):
        return 0

    async def expire_handovers(self, now):
        return 0

    async def neon_stats(self):
        return {"dbSizeBytes": 0, "ragNodes": 0}

    async def open_billing_alerts(self):
        return 0


def opener(holder, jobs, outbox):
    async def open_db():
        holder["opened"] += 1
        return MemoryDB(holder, jobs, outbox)

    return open_db


def dispatcher(redis, jobs=None, outbox=None, holder=None):
    state = holder if holder is not None else {"live": 0, "opened": 0}
    return Dispatcher(StreamQueue(redis), opener(state, jobs or [], outbox or []), SECRET), state


def job(id_, type_, queue, status, heartbeat_at=None, run_after=None, updated_at=None,
        attempts=0, max_attempts=4):
    return {
        "attempts": attempts,
        "max_attempts": max_attempts,
        "id": id_,
        "type": type_,
        "queue": queue,
        "status": status,
        "heartbeat_at": heartbeat_at,
        "run_after": NOW if run_after is None else run_after,
        "updated_at": updated_at,
    }


async def stream_job_ids(redis, queue):
    rows = await redis.xrange(queue)
    return [fields["jobId"] for _, fields in rows]


def test_a_retry_is_promoted_before_its_first_backoff_ends():
    assert backoff_seconds(1) > PROMOTE_S


def test_backoff_sequence():
    assert backoff_seconds(1) == 30
    assert backoff_seconds(2) == 120
    assert backoff_seconds(3) == 600
    assert backoff_seconds(4) == 3600
    assert backoff_seconds(9) == 3600


@pytest.mark.asyncio
async def test_dispatch_moves_outbox_rows_to_streams():
    redis = FakeRedis(decode_responses=True)
    outbox = [{"id": 1, "job_id": CHAT, "queue": "q:chat", "dispatched_at": None}]
    box, _ = dispatcher(redis, outbox=outbox)
    await box.run_once(NOW)
    assert await stream_job_ids(redis, "q:chat") == [str(CHAT)]
    assert outbox[0]["dispatched_at"] == NOW


@pytest.mark.asyncio
async def test_a_job_due_a_moment_after_the_kick_goes_on_at_once():
    redis = FakeRedis(decode_responses=True)
    outbox = [{"id": 1, "job_id": CHAT, "queue": "q:chat", "dispatched_at": None,
               "run_after": NOW + timedelta(milliseconds=50)}]
    box, _ = dispatcher(redis, outbox=outbox)
    await box.run_once(NOW)
    assert await stream_job_ids(redis, "q:chat") == [str(CHAT)]
    assert await redis.zcard("q:delayed") == 0


@pytest.mark.asyncio
async def test_a_job_due_later_is_parked_and_released_at_its_time():
    redis = FakeRedis(decode_responses=True)
    due = NOW + timedelta(seconds=5)
    outbox = [{"id": 1, "job_id": CHAT, "queue": "q:chat", "dispatched_at": None, "run_after": due}]
    box, _ = dispatcher(redis, outbox=outbox)
    await box.run_once(NOW)
    assert await redis.zcard("q:delayed") == 1
    assert await StreamQueue(redis).promote_due(due - timedelta(milliseconds=1)) == 0
    assert await StreamQueue(redis).promote_due(due) == 1
    assert await stream_job_ids(redis, "q:chat") == [str(CHAT)]


@pytest.mark.asyncio
async def test_promote_due_moves_delayed_jobs():
    redis = FakeRedis(decode_responses=True)
    queue = StreamQueue(redis)
    await queue.delay("q:chat", CHAT, NOW - timedelta(seconds=1))
    await queue.delay("q:document", DOC, NOW + timedelta(hours=1))
    moved = await queue.promote_due(NOW)
    assert moved == 1
    assert await stream_job_ids(redis, "q:chat") == [str(CHAT)]
    assert await stream_job_ids(redis, "q:document") == []
    assert await redis.zcard("q:delayed") == 1


@pytest.mark.asyncio
async def test_a_failed_promotion_keeps_the_job_delayed():
    redis = FakeRedis(decode_responses=True)

    class FlakyQueue(StreamQueue):
        fail = True

        async def add(self, queue, job_id):
            if self.fail:
                self.fail = False
                raise ConnectionError("redis dropped")
            await super().add(queue, job_id)

    queue = FlakyQueue(redis)
    await queue.delay("q:chat", CHAT, NOW - timedelta(seconds=1))
    with pytest.raises(ConnectionError):
        await queue.promote_due(NOW)
    assert await queue.promote_due(NOW) == 1
    assert await stream_job_ids(redis, "q:chat") == [str(CHAT)]


@pytest.mark.asyncio
async def test_a_malformed_delayed_member_does_not_block_later_due_jobs():
    redis = FakeRedis(decode_responses=True)
    queue = StreamQueue(redis)
    await redis.zadd("q:delayed", {"q:chat|not-a-uuid": NOW.timestamp() - 10})
    await queue.delay("q:chat", CHAT, NOW - timedelta(seconds=1))
    assert await queue.promote_due(NOW) == 1
    assert await stream_job_ids(redis, "q:chat") == [str(CHAT)]
    assert await redis.zcard("q:delayed") == 0


@pytest.mark.asyncio
async def test_the_dispatcher_promotes_delayed_jobs_between_sweeps(monkeypatch):
    redis = FakeRedis(decode_responses=True)
    monkeypatch.setattr("app.queue.dispatcher.PROMOTE_S", 0.01)
    queue = StreamQueue(redis)
    await queue.delay("q:chat", CHAT, NOW - timedelta(seconds=1))
    box = Dispatcher(queue, opener({"live": 0, "opened": 0}, [], []), SECRET, now=lambda: NOW)
    stop = asyncio.Event()
    tasks = box.start_periodic(stop)
    try:
        for _ in range(100):
            if await stream_job_ids(redis, "q:chat"):
                break
            await asyncio.sleep(0.01)
    finally:
        stop.set()
        for task in tasks:
            task.cancel()
    assert await stream_job_ids(redis, "q:chat") == [str(CHAT)]


@pytest.mark.asyncio
async def test_rehydrate_from_jobs_after_redis_flush():
    redis = FakeRedis(decode_responses=True)
    old = NOW - timedelta(seconds=visibility_limits()["q:chat"] + 1)
    jobs = [job(CHAT, "chat", "q:chat", "QUEUED", updated_at=old)]
    box, _ = dispatcher(redis, jobs=jobs)
    await box.run_once(NOW)
    assert await stream_job_ids(redis, "q:chat") == [str(CHAT)]
    await redis.delete("q:chat")
    await box.run_once(NOW)
    assert await stream_job_ids(redis, "q:chat") == [str(CHAT)]


@pytest.mark.asyncio
async def test_rehydrate_lost_job_when_stream_is_not_empty():
    redis = FakeRedis(decode_responses=True)
    queue = StreamQueue(redis)
    held = UUID("33333333-3333-4333-8333-333333333333")
    fresh = UUID("44444444-4444-4444-8444-444444444444")
    old = NOW - timedelta(seconds=visibility_limits()["q:chat"] + 5)
    await queue.add("q:chat", DOC)
    await queue.delay("q:chat", held, NOW + timedelta(hours=1))
    jobs = [
        job(CHAT, "chat", "q:chat", "QUEUED", updated_at=old),
        job(fresh, "chat", "q:chat", "QUEUED", updated_at=NOW),
        job(DOC, "chat", "q:chat", "QUEUED", updated_at=old),
        job(held, "chat", "q:chat", "RETRY", updated_at=old),
    ]
    box, _ = dispatcher(redis, jobs=jobs)
    await box.run_once(NOW)
    assert await stream_job_ids(redis, "q:chat") == [str(DOC), str(CHAT)]
    await box.run_once(NOW)
    assert await stream_job_ids(redis, "q:chat") == [str(DOC), str(CHAT)]
    assert await redis.zcard("q:delayed") == 1


@pytest.mark.asyncio
async def test_heartbeat_limit_reads_env_override(monkeypatch):
    monkeypatch.setenv("HEARTBEAT_LIMIT_CHAT_S", "30")
    redis = FakeRedis(decode_responses=True)
    jobs = [job(CHAT, "chat", "q:chat", "RUNNING", NOW - timedelta(seconds=31))]
    box, _ = dispatcher(redis, jobs=jobs)
    await box.run_once(NOW)
    assert jobs[0]["status"] == "RETRY"


@pytest.mark.asyncio
async def test_stale_running_job_returns_to_retry():
    redis = FakeRedis(decode_responses=True)
    jobs = [
        job(CHAT, "chat", "q:chat", "RUNNING", NOW - timedelta(seconds=heartbeat_limits()["chat"] + 1)),
        job(DOC, "document", "q:document", "RUNNING", NOW - timedelta(seconds=heartbeat_limits()["document"] - 1)),
    ]
    box, _ = dispatcher(redis, jobs=jobs)
    await box.run_once(NOW)
    assert jobs[0]["status"] == "RETRY"
    assert jobs[1]["status"] == "RUNNING"


@pytest.mark.asyncio
async def test_no_db_connection_held_between_runs():
    redis = FakeRedis(decode_responses=True)
    holder = {"live": 0, "opened": 0}
    box, _ = dispatcher(redis, holder=holder)
    await box.run_once(NOW)
    assert holder["live"] == 0
    await box.run_once(NOW)
    assert holder["live"] == 0
    assert holder["opened"] == 2


def test_kick_triggers_immediate_dispatch():
    redis = FakeRedis(decode_responses=True)
    outbox = [{"id": 7, "job_id": CHAT, "queue": "q:chat", "dispatched_at": None}]
    box, holder = dispatcher(redis, outbox=outbox)
    client = TestClient(kick_app(box))
    res = client.post("/internal/kick", json={"queue": "q:chat"}, headers={"x-push-dispatch-secret": SECRET})
    assert res.status_code == 200
    assert outbox[0]["dispatched_at"] is not None
    assert holder == {"live": 1, "opened": 1}


def test_kick_rejects_without_secret():
    redis = FakeRedis(decode_responses=True)
    outbox = [{"id": 7, "job_id": CHAT, "queue": "q:chat", "dispatched_at": None}]
    box, holder = dispatcher(redis, outbox=outbox)
    client = TestClient(kick_app(box))
    missing = client.post("/internal/kick", json={"queue": "q:chat"})
    wrong = client.post("/internal/kick", json={"queue": "q:chat"}, headers={"x-push-dispatch-secret": "nope"})
    assert missing.status_code == 401
    assert wrong.status_code == 401
    assert outbox[0]["dispatched_at"] is None
    assert holder["opened"] == 0


@pytest.mark.asyncio
async def test_stale_job_is_requeued_even_after_its_message_was_acked():
    # A reclaimer that saw RUNNING acks the dead worker's message; the job must not strand.
    redis = FakeRedis(decode_responses=True)
    queue = StreamQueue(redis)
    await queue.add("q:chat", CHAT)
    (msg,) = await queue.read("ai", "dead-worker", ["q:chat"], 1, 0)
    await queue.ack("q:chat", "ai", msg.id)
    stale = NOW - timedelta(seconds=heartbeat_limits()["chat"] + 1)
    jobs = [job(CHAT, "chat", "q:chat", "RUNNING", stale, updated_at=stale)]
    box, _ = dispatcher(redis, jobs=jobs)
    stats = await box.run_once(NOW)
    assert stats.requeued == 1
    assert jobs[0]["status"] == "RETRY"
    assert jobs[0]["attempts"] == 1
    (again,) = await queue.read("ai", "worker-b", ["q:chat"], 1, 0)
    assert again.job_id == CHAT


@pytest.mark.asyncio
async def test_job_that_keeps_losing_its_worker_goes_dead():
    redis = FakeRedis(decode_responses=True)
    stale = NOW - timedelta(seconds=heartbeat_limits()["chat"] + 1)
    jobs = [job(CHAT, "chat", "q:chat", "RUNNING", stale, attempts=3, max_attempts=4)]
    box, _ = dispatcher(redis, jobs=jobs)
    await box.run_once(NOW)
    assert jobs[0]["status"] == "DEAD"
    assert await stream_job_ids(redis, "q:dead") == [str(CHAT)]
    assert await stream_job_ids(redis, "q:chat") == []


@pytest.mark.asyncio
async def test_rehydrate_ignores_acked_history():
    redis = FakeRedis(decode_responses=True)
    queue = StreamQueue(redis)
    await queue.add("q:chat", CHAT)
    (msg,) = await queue.read("ai", "w", ["q:chat"], 1, 0)
    await queue.ack("q:chat", "ai", msg.id)
    old = NOW - timedelta(seconds=visibility_limits()["q:chat"] + 1)
    jobs = [job(CHAT, "chat", "q:chat", "RETRY", updated_at=old)]
    box, _ = dispatcher(redis, jobs=jobs)
    assert (await box.run_once(NOW)).rehydrated == 1


@pytest.mark.asyncio
async def test_concurrent_promoters_add_each_due_job_once():
    import asyncio
    redis = FakeRedis(decode_responses=True)
    queue = StreamQueue(redis)
    await queue.delay("q:chat", CHAT, NOW - timedelta(seconds=1))
    moved = await asyncio.gather(queue.promote_due(NOW), StreamQueue(redis).promote_due(NOW))
    assert sorted(moved) == [0, 1]
    assert await stream_job_ids(redis, "q:chat") == [str(CHAT)]


@pytest.mark.asyncio
async def test_maintenance_pass_reconciles_credits():
    redis = FakeRedis(decode_responses=True)
    seen = []

    class Recording(MemoryDB):
        async def reconcile_credits(self, now):
            seen.append(now)
            return 2

    holder = {"live": 0, "opened": 0}

    async def open_db():
        return Recording(holder, [], [])

    box = Dispatcher(StreamQueue(redis), open_db, SECRET)
    await box.run_once(NOW, maintain=True)
    assert seen == [NOW]


@pytest.mark.asyncio
async def test_maintenance_pass_expires_browser_handovers():
    redis = FakeRedis(decode_responses=True)
    seen = []

    class Recording(MemoryDB):
        async def expire_handovers(self, now):
            seen.append(now)
            return 0

    holder = {"live": 0, "opened": 0}

    async def open_db():
        return Recording(holder, [], [])

    box = Dispatcher(StreamQueue(redis), open_db, SECRET)
    await box.run_once(NOW, maintain=True)
    assert seen == [NOW]


class Pool:
    def __init__(self):
        self.executed = []
        self.fetched = []

    async def execute(self, sql, *args):
        self.executed.append(sql)

    async def fetch(self, sql, *args):
        self.fetched.append(sql)
        return []


def box_with_pool(pool):
    redis = FakeRedis(decode_responses=True)
    holder = {"live": 0, "opened": 0}

    async def open_db():
        db = MemoryDB(holder, [], [])
        db.conn = pool
        return db

    return Dispatcher(StreamQueue(redis), open_db, SECRET)


@pytest.mark.asyncio
async def test_dispatcher_sweeps_rate_limits_every_loop():
    pool = Pool()
    box = box_with_pool(pool)
    await box.run_once(NOW)
    await box.run_once(NOW, maintain=True)
    await box.run_once(NOW, maintain=True)
    assert [sql for sql in pool.executed if "rate_limits" in sql] == [
        "DELETE FROM rate_limits WHERE expires_at < now()",
        "DELETE FROM rate_limits WHERE expires_at < now()",
    ]


@pytest.mark.asyncio
async def test_dispatcher_purges_accounts_and_companies_every_maintenance_pass():
    from app.account_purge import COMPANY_PURGE_SQL, PURGE_SQL, UNHIDE_SQL
    pool = Pool()
    box = box_with_pool(pool)
    await box.run_once(NOW)
    await box.run_once(NOW, maintain=True)
    await box.run_once(NOW, maintain=True)
    assert pool.fetched == [UNHIDE_SQL, PURGE_SQL, COMPANY_PURGE_SQL] * 2


@pytest.mark.asyncio
async def test_the_dispatcher_requeues_a_dead_workers_job_between_sweeps(monkeypatch):
    redis = FakeRedis(decode_responses=True)
    monkeypatch.setattr("app.queue.dispatcher.PROMOTE_S", 0.01)
    jobs = [job(CHAT, "chat", "q:chat", "RUNNING", NOW - timedelta(seconds=heartbeat_limits()["chat"] + 1))]
    box, _ = dispatcher(redis, jobs=jobs)
    stop = asyncio.Event()
    tasks = box.start_periodic(stop)
    try:
        for _ in range(100):
            if jobs[0]["status"] == "RETRY":
                break
            await asyncio.sleep(0.01)
    finally:
        stop.set()
        for task in tasks:
            task.cancel()
    assert jobs[0]["status"] == "RETRY"


@pytest.mark.asyncio
async def test_heartbeat_lost_alert_counts_requeues_of_the_light_passes():
    redis = FakeRedis(decode_responses=True)
    jobs = [job(CHAT, "chat", "q:chat", "RUNNING", NOW - timedelta(seconds=heartbeat_limits()["chat"] + 1))]
    box, _ = dispatcher(redis, jobs=jobs)
    await box.run_once(NOW)
    await box.run_once(NOW, maintain=True)
    assert box.db_conditions["heartbeat_lost"][0] is True
    await box.run_once(NOW, maintain=True)
    assert box.db_conditions["heartbeat_lost"][0] is False


@pytest.mark.asyncio
async def test_a_job_that_beat_after_it_was_read_is_not_requeued():
    redis = FakeRedis(decode_responses=True)
    stale = NOW - timedelta(seconds=heartbeat_limits()["chat"] + 1)
    jobs = [job(CHAT, "chat", "q:chat", "RUNNING", stale)]
    state = {"live": 0, "opened": 0}

    class BeatsAfterTheRead(MemoryDB):
        async def running_jobs(self):
            rows = [dict(row) for row in await super().running_jobs()]
            for row in self.jobs:
                row["heartbeat_at"] = NOW
            return rows

    box = Dispatcher(StreamQueue(redis), lambda: asyncio.sleep(0, BeatsAfterTheRead(state, jobs, [])), SECRET)
    state["live"] = 0
    await box.run_once(NOW)
    assert jobs[0]["status"] == "RUNNING"
    assert jobs[0]["attempts"] == 0


def test_an_idle_dispatcher_lets_neon_suspend_and_still_beats_the_hourly_sweep():
    neon_autosuspend_s = 300
    assert neon_autosuspend_s < IDLE_OUTBOX_S < SWEEP_S
    assert neon_autosuspend_s / IDLE_OUTBOX_S <= 0.2


async def idle_dispatcher(redis, outbox):
    holder = {"live": 0, "opened": 0}
    box = Dispatcher(StreamQueue(redis), opener(holder, [], outbox), SECRET)
    await box.tick(NOW)
    holder["opened"] = 0
    return box, holder


@pytest.mark.asyncio
async def test_an_idle_dispatcher_opens_no_db_connection_on_fast_ticks():
    redis = FakeRedis(decode_responses=True)
    box, holder = await idle_dispatcher(redis, [])
    for _ in range(50):
        await box.tick(NOW)
    assert holder["opened"] == 0


@pytest.mark.asyncio
async def test_an_idle_dispatcher_still_promotes_due_retries_then_watches_the_job():
    redis = FakeRedis(decode_responses=True)
    queue = StreamQueue(redis)
    box, holder = await idle_dispatcher(redis, [])
    await queue.delay("q:chat", CHAT, NOW - timedelta(seconds=1))
    await box.tick(NOW)
    assert await stream_job_ids(redis, "q:chat") == [str(CHAT)]
    assert holder["opened"] == 0
    await box.tick(NOW)
    assert holder["opened"] == 1


@pytest.mark.asyncio
async def test_a_kick_dispatches_an_outbox_row_while_idle():
    import httpx
    redis = FakeRedis(decode_responses=True)
    outbox = []
    box, _ = await idle_dispatcher(redis, outbox)
    outbox.append({"id": 9, "job_id": CHAT, "queue": "q:chat", "dispatched_at": None})
    transport = httpx.ASGITransport(app=kick_app(box))
    async with httpx.AsyncClient(transport=transport, base_url="http://dispatch") as client:
        res = await client.post(
            "/internal/kick", json={"queue": "q:chat"}, headers={"x-push-dispatch-secret": SECRET})
    assert res.status_code == 200
    assert await stream_job_ids(redis, "q:chat") == [str(CHAT)]
    assert outbox[0]["dispatched_at"] is not None


@pytest.mark.asyncio
async def test_the_sweep_dispatches_an_outbox_row_whose_kick_was_lost():
    redis = FakeRedis(decode_responses=True)
    outbox = []
    box, _ = await idle_dispatcher(redis, outbox)
    outbox.append({"id": 9, "job_id": CHAT, "queue": "q:chat", "dispatched_at": None})
    await box.tick(NOW)
    assert outbox[0]["dispatched_at"] is None
    await box.run_once(NOW, maintain=True)
    assert await stream_job_ids(redis, "q:chat") == [str(CHAT)]
    assert outbox[0]["dispatched_at"] == NOW


@pytest.mark.asyncio
async def test_an_idle_tick_dispatches_an_outbox_row_whose_kick_was_lost():
    redis = FakeRedis(decode_responses=True)
    outbox = []
    box, holder = await idle_dispatcher(redis, outbox)
    outbox.append({"id": 9, "job_id": CHAT, "queue": "q:chat", "dispatched_at": None})
    later = NOW + timedelta(seconds=IDLE_OUTBOX_S)
    await box.tick(later)
    assert await stream_job_ids(redis, "q:chat") == [str(CHAT)]
    assert outbox[0]["dispatched_at"] == later
    assert holder["opened"] == 1 and holder["live"] == 0


@pytest.mark.asyncio
async def test_an_idle_dispatcher_reads_the_outbox_at_most_every_idle_interval():
    redis = FakeRedis(decode_responses=True)
    box, holder = await idle_dispatcher(redis, [])
    steps = 3 * IDLE_OUTBOX_S // PROMOTE_S
    for step in range(1, steps + 1):
        await box.tick(NOW + timedelta(seconds=PROMOTE_S * step))
    assert holder["opened"] == 3


@pytest.mark.asyncio
async def test_fast_ticks_keep_reading_the_db_while_a_job_runs():
    redis = FakeRedis(decode_responses=True)
    beat = NOW - timedelta(seconds=1)
    jobs = [job(CHAT, "chat", "q:chat", "RUNNING", beat)]
    box, holder = dispatcher(redis, jobs=jobs)
    for _ in range(3):
        await box.tick(NOW)
    assert holder["opened"] == 3
    jobs[0]["status"] = "DONE"
    for _ in range(3):
        await box.tick(NOW)
    assert holder["opened"] == 4


async def test_a_parked_job_starts_within_a_second_of_its_time_without_the_database(monkeypatch):
    assert RELEASE_S <= 1
    redis = FakeRedis(decode_responses=True)
    monkeypatch.setattr("app.queue.dispatcher.RELEASE_S", 0.01)
    queue = StreamQueue(redis)
    due = NOW + timedelta(seconds=3)
    await queue.delay("q:chat", CHAT, due)
    clock, holder = [NOW], {"live": 0, "opened": 0}
    box = Dispatcher(queue, opener(holder, [], []), SECRET, now=lambda: clock[0])
    # As after an earlier tick: the tick at start has nothing to read.
    box._busy, box._outbox_read_at = False, NOW
    stop = asyncio.Event()
    tasks = box.start_periodic(stop)
    try:
        await asyncio.sleep(0.05)
        assert not await stream_job_ids(redis, "q:chat")
        clock[0] = due
        for _ in range(100):
            if await stream_job_ids(redis, "q:chat"):
                break
            await asyncio.sleep(0.01)
    finally:
        stop.set()
        for task in tasks:
            task.cancel()
    assert await stream_job_ids(redis, "q:chat") == [str(CHAT)]
    assert holder["opened"] == 0


async def test_two_dispatchers_release_a_parked_job_once():
    redis = FakeRedis(decode_responses=True)
    await StreamQueue(redis).delay("q:chat", CHAT, NOW)
    boxes = [Dispatcher(StreamQueue(redis), opener({"live": 0, "opened": 0}, [], []), SECRET) for _ in range(2)]
    await asyncio.gather(*(box.release_due(NOW) for box in boxes))
    assert await stream_job_ids(redis, "q:chat") == [str(CHAT)]


async def test_a_job_released_during_a_pass_keeps_the_dispatcher_watching():
    redis = FakeRedis(decode_responses=True)
    box, holder = await idle_dispatcher(redis, [])
    plain = box.open_db

    async def release_meanwhile():
        await box.queue.delay("q:chat", CHAT, NOW)
        await box.release_due(NOW)
        return await plain()

    box.open_db = release_meanwhile
    await box.run_once(NOW)
    box.open_db = plain
    opened = holder["opened"]
    await box.tick(NOW)
    assert holder["opened"] == opened + 1


def outbox_row(id_=1, job_id=CHAT):
    return {"id": id_, "job_id": job_id, "queue": "q:chat", "dispatched_at": None}


async def test_a_kick_reads_only_the_outbox_and_leaves_the_pass_to_the_tick():
    redis = FakeRedis(decode_responses=True)
    stale = NOW - timedelta(seconds=heartbeat_limits()["chat"] + 1)
    jobs = [job(DOC, "chat", "q:chat", "RUNNING", stale)]
    box, holder = dispatcher(redis, jobs=jobs, outbox=[outbox_row()])
    await box.kick()
    assert await stream_job_ids(redis, "q:chat") == [str(CHAT)]
    assert jobs[0]["status"] == "RUNNING"
    await box.tick(NOW)
    assert jobs[0]["status"] == "RETRY"
    await box.close_kick_db()
    assert holder["live"] == 0


async def test_a_kick_during_a_long_whole_pass_starts_the_job_at_once():
    redis = FakeRedis(decode_responses=True)
    outbox, state, release = [outbox_row()], {"live": 0, "opened": 0}, asyncio.Event()
    stuck = asyncio.Event()

    class SlowPass(MemoryDB):
        async def pending_jobs(self, now):
            stuck.set()
            await release.wait()
            return []

    async def open_db():
        state["opened"] += 1
        return SlowPass(state, [], outbox)

    box = Dispatcher(StreamQueue(redis), open_db, SECRET)
    whole = asyncio.create_task(box.run_once(NOW))
    # The whole pass reads the pending jobs after it has moved the outbox.
    await asyncio.wait_for(stuck.wait(), 1)
    assert outbox[0]["dispatched_at"]
    outbox.append(outbox_row(2, DOC))
    await asyncio.wait_for(box.kick(), 1)
    assert await stream_job_ids(redis, "q:chat") == [str(CHAT), str(DOC)]
    assert not whole.done()
    release.set()
    await whole
    assert box._busy
    await box.close_kick_db()


async def test_a_kick_and_a_whole_pass_do_not_add_one_outbox_row_twice():
    redis = FakeRedis(decode_responses=True)

    class YieldsAfterTheRead(MemoryDB):
        async def pending_outbox(self):
            rows = await super().pending_outbox()
            await asyncio.sleep(0.01)
            return rows

    state, outbox = {"live": 0, "opened": 0}, [outbox_row()]
    box = Dispatcher(StreamQueue(redis), lambda: asyncio.sleep(0, YieldsAfterTheRead(state, [], outbox)), SECRET)
    await asyncio.gather(box.run_once(NOW), box.kick())
    assert await stream_job_ids(redis, "q:chat") == [str(CHAT)]
    await box.close_kick_db()


async def test_kicks_at_the_same_moment_share_one_read():
    redis = FakeRedis(decode_responses=True)
    reads, state, outbox = [], {"live": 0, "opened": 0}, [outbox_row()]

    class Counted(MemoryDB):
        async def pending_outbox(self):
            reads.append(1)
            return await super().pending_outbox()

    box = Dispatcher(StreamQueue(redis), lambda: asyncio.sleep(0, Counted(state, [], outbox)), SECRET)
    await asyncio.gather(*(box.kick() for _ in range(5)))
    assert len(reads) == 1
    await box.kick()
    assert len(reads) == 2
    await box.close_kick_db()


async def test_a_kick_keeps_its_connection_until_it_is_idle(monkeypatch):
    monkeypatch.setattr("app.queue.dispatcher.POOL_IDLE_S", 0.05)
    box, holder = dispatcher(FakeRedis(decode_responses=True))
    await box.kick()
    await box.kick()
    assert holder == {"live": 1, "opened": 1}
    await asyncio.sleep(0.15)
    assert holder == {"live": 0, "opened": 1}
    await box.kick()
    assert holder == {"live": 1, "opened": 2}
    await box.close_kick_db()


@pytest.mark.parametrize("failure", ["raises", "hangs"])
async def test_a_broken_kept_connection_is_opened_again_and_the_kick_is_not_lost(monkeypatch, failure):
    monkeypatch.setattr("app.queue.dispatcher.KICK_DB_TIMEOUT_S", 0.05)
    redis = FakeRedis(decode_responses=True)
    state, outbox, opened = {"live": 0, "opened": 0}, [], []

    class Breaks(MemoryDB):
        broken = False

        async def pending_outbox(self):
            if self.broken:
                if failure == "hangs":
                    await asyncio.sleep(60)
                raise ConnectionError("gone")
            return await super().pending_outbox()

    async def open_db():
        opened.append(Breaks(state, [], outbox))
        return opened[-1]

    box = Dispatcher(StreamQueue(redis), open_db, SECRET)
    await box.kick()
    opened[0].broken = True
    outbox.append(outbox_row())
    await box.kick()
    assert await stream_job_ids(redis, "q:chat") == [str(CHAT)]
    assert len(opened) == 2 and state["live"] == 1
    await box.close_kick_db()


async def test_messages_older_than_30_days_are_listed_first_and_deleted_only_when_asked():
    redis = FakeRedis(decode_responses=True)
    queue = StreamQueue(redis)
    for days in (45, 31, 29):
        at = int((NOW - timedelta(days=days)).timestamp() * 1000)
        for stream in ("q:chat", "q:dead"):
            await redis.xadd(stream, {"jobId": str(CHAT)}, id=f"{at}-0")

    old = {"count": 2, "oldest": "2026-09-07"}
    assert await queue.expire(NOW, False) == {"q:chat": old, "q:dead": old}
    assert await redis.xlen("q:chat") == 3
    assert await queue.expire(NOW, True) == {"q:chat": old, "q:dead": old}
    assert (await redis.xlen("q:chat"), await redis.xlen("q:dead")) == (1, 1)
    assert await queue.expire(NOW, True) == {}


async def test_restarts_every_half_period_do_not_put_off_the_hourly_pass(monkeypatch):
    monkeypatch.setattr("app.queue.dispatcher.SWEEP_S", 0.4)
    redis = FakeRedis(decode_responses=True)
    ran = []

    async def boot() -> bool:
        box, _ = dispatcher(redis)

        async def run_once(now, *, maintain=False):
            ran.append(maintain)

        monkeypatch.setattr(box, "run_once", run_once)
        # Two processes at once, as during a deploy: one of them runs the pass.
        other, _ = dispatcher(redis)
        monkeypatch.setattr(other, "run_once", run_once)
        return sum(await asyncio.gather(box.sweep_if_due(NOW), other.sweep_if_due(NOW)))

    started = []
    for _ in range(6):
        started.append(await boot())
        await asyncio.sleep(0.21)
    assert started == [1, 0, 1, 0, 1, 0]
    assert ran == [True] * 3


class Core:
    """Core's follow-up route: fails as many calls as it is told to."""

    def __init__(self, failures: int = 0):
        self.failures, self.calls = failures, []

    async def call(self, method, path, *, user_id):
        self.calls.append((method, path, user_id))
        if len(self.calls) <= self.failures:
            raise RuntimeError("down")
        return {}


def book(client, followup_id, at, secret=SECRET):
    return client.post("/internal/followup", json={"id": str(followup_id), "at": at.isoformat().replace("+00:00", "Z")},
                       headers={"x-push-dispatch-secret": secret})


def test_a_booked_followup_calls_core_at_its_time_and_not_before():
    redis = FakeRedis(decode_responses=True)
    core = Core()
    box = Dispatcher(StreamQueue(redis), opener({"live": 0, "opened": 0}, [], []), SECRET, core=core)
    due = NOW + timedelta(minutes=5)
    client = TestClient(kick_app(box))
    assert book(client, CHAT, due, secret="x" * len(SECRET)).status_code == 401
    assert client.post("/internal/followup", json={"id": "no"}, headers={"x-push-dispatch-secret": SECRET}).status_code == 400
    assert book(client, CHAT, due).status_code == 200
    assert book(client, uuid4(), due).status_code == 200

    async def scenario():
        for early in (NOW, due):
            await box.run_followups(early)
        assert core.calls == []
        await box.run_followups(due + timedelta(seconds=FOLLOWUP_SLACK_S))
        await box.run_followups(due + timedelta(hours=1))
        return await redis.zcard(FOLLOWUP_KEY)

    # Two at the same minute are one call: core starts every follow-up that is due.
    assert asyncio.run(scenario()) == 0
    assert core.calls == [("POST", "/api/v1/internal/notifications/followups-due", "")]


@pytest.mark.asyncio
async def test_a_followup_comes_back_a_minute_later_when_core_does_not_answer():
    redis = FakeRedis(decode_responses=True)
    queue = StreamQueue(redis)
    core = Core(failures=1)
    box = Dispatcher(queue, opener({"live": 0, "opened": 0}, [], []), SECRET, core=core)
    await queue.book_followup(str(CHAT), NOW.timestamp())
    await box.run_followups(NOW)
    await box.run_followups(NOW + timedelta(seconds=59))
    assert len(core.calls) == 1
    await box.run_followups(NOW + timedelta(seconds=60))
    assert len(core.calls) == 2 and await redis.zcard(FOLLOWUP_KEY) == 0


@pytest.mark.asyncio
async def test_a_followup_is_given_up_after_ten_retries():
    redis = FakeRedis(decode_responses=True)
    queue = StreamQueue(redis)
    core = Core(failures=100)
    box = Dispatcher(queue, opener({"live": 0, "opened": 0}, [], []), SECRET, core=core)
    await queue.book_followup(str(CHAT), NOW.timestamp())
    for minute in range(20):
        await box.run_followups(NOW + timedelta(minutes=minute))
    assert len(core.calls) == 11 and await redis.zcard(FOLLOWUP_KEY) == 0


@pytest.mark.asyncio
async def test_without_core_settings_followups_are_left_to_the_hourly_run(caplog):
    redis = FakeRedis(decode_responses=True)
    queue = StreamQueue(redis)
    box = Dispatcher(queue, opener({"live": 0, "opened": 0}, [], []), SECRET)
    await queue.book_followup(str(CHAT), NOW.timestamp())
    await box.run_followups(NOW - timedelta(seconds=1))
    assert "follow-up is due" not in caplog.text
    await box.run_followups(NOW)
    await box.run_followups(NOW + timedelta(minutes=1))
    assert caplog.text.count("follow-up is due") == 1
    assert await redis.zcard(FOLLOWUP_KEY) == 1


@pytest.mark.asyncio
async def test_sigterm_lets_the_running_step_finish(monkeypatch):
    pytest.importorskip("uvicorn")
    monkeypatch.setenv("DISPATCH_PORT", "0")
    queue = StreamQueue(FakeRedis(decode_responses=True))
    box = Dispatcher(queue, opener({"live": 0, "opened": 0}, [], []), SECRET)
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
