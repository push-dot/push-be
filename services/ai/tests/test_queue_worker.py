import asyncio
import json
import logging
from datetime import UTC, datetime, timedelta
from unittest.mock import Mock
from uuid import UUID, uuid4

import pytest
from redis.exceptions import ConnectionError as RedisConnectionError
from redis.exceptions import TimeoutError as RedisTimeoutError

from app.claimctx import LostClaim
from app.queue.fairness import SLOT_STALE_S, try_slot
from app.queue.load_log import log_load
from app.queue.reader import CARE_EVERY_S
from app.queue.streams import StreamQueue
from app.queue.worker import REDIS_SOCKET_TIMEOUT_S, JobContext, Worker
from tests.queue_redis import GroupCheckedRedis as FakeRedis

NOW = datetime(2026, 10, 22, 12, 0, tzinfo=UTC)
FIRST = UUID("11111111-1111-4111-8111-111111111111")
SECOND = UUID("22222222-2222-4222-8222-222222222222")
USER = UUID("33333333-3333-4333-8333-333333333333")
CONV = UUID("44444444-4444-4444-8444-444444444444")


class MemoryJobs:
    def __init__(self):
        self.jobs = {}
        self.events = {}

    async def claim(self, job_id, now):
        job = self.jobs[job_id]
        if job["status"] not in ("QUEUED", "RETRY"):
            return None
        job["status"] = "RUNNING"
        job["heartbeat_at"] = now
        return dict(job)

    async def finish(self, job_id, result, now):
        job = self.jobs[job_id]
        job["status"] = "DONE"
        job["result"] = result
        job["updated_at"] = now

    async def fail(self, job_id, error, now):
        job = self.jobs[job_id]
        if job["status"] != "RUNNING":
            return None
        job["attempts"] += 1
        job["error"] = error
        job["updated_at"] = now
        job["status"] = "DEAD" if job["attempts"] >= job["max_attempts"] else "RETRY"
        return {"status": job["status"], "attempts": job["attempts"], "max_attempts": job["max_attempts"], "queue": job["queue"]}

    async def fail_final(self, job_id, error, now):
        job = self.jobs[job_id]
        job["error"] = error
        job["updated_at"] = now
        job["status"] = "FAILED"

    async def release_claim(self, job_id, now):
        job = self.jobs[job_id]
        if job["status"] == "RUNNING":
            job["status"] = "QUEUED"
            job["updated_at"] = now

    async def hold(self, job_id, run_after, now):
        job = self.jobs[job_id]
        if job["status"] == "RUNNING":
            job["status"] = "QUEUED"
            job["run_after"] = run_after
            job["heartbeat_at"] = None
            job["updated_at"] = now

    async def forward(self, job_id, queue, now):
        job = self.jobs[job_id]
        if job["status"] == "RUNNING":
            job.update(status="QUEUED", queue=queue, heartbeat_at=None, updated_at=now)

    async def touch(self, job_id, now):
        if self.jobs[job_id]["status"] == "RUNNING":
            self.jobs[job_id]["heartbeat_at"] = now
            return True
        return False

    async def emit(self, job_id, kind, payload):
        self.events.setdefault(job_id, []).append((kind, payload))

    async def status(self, job_id):
        job = self.jobs.get(job_id)
        return job and job["status"]

    async def cancel(self, job_id, now):
        job = self.jobs[job_id]
        if job["status"] in ("QUEUED", "RETRY", "RUNNING"):
            job["status"] = "CANCELLED"
            job["updated_at"] = now


def queued(id_, queue="q:chat", conversation_id=None, user_id=USER):
    return {
        "id": id_,
        "type": "chat",
        "queue": queue,
        "status": "QUEUED",
        "user_id": user_id,
        "company_id": None,
        "conversation_id": conversation_id,
        "attempts": 0,
        "max_attempts": 4,
        "payload": {},
        "heartbeat_at": None,
    }


def worker(redis, db, handlers, queues=None, *, concurrency=1, **kwargs):
    return Worker(
        StreamQueue(redis),
        db,
        "ai",
        "worker-a",
        queues or ["q:chat:priority", "q:chat", "q:document"],
        handlers,
        concurrency,
        now=lambda: NOW,
        **kwargs,
    )


async def handler(ctx: JobContext):
    return {"messageId": str(ctx.job["id"])}


@pytest.mark.asyncio
async def test_reclaim_after_heartbeat_timeout():
    redis = FakeRedis(decode_responses=True)
    queue = StreamQueue(redis)
    db = MemoryJobs()
    db.jobs[FIRST] = queued(FIRST)
    await queue.add("q:chat", FIRST)
    await queue.read("ai", "dead-worker", ["q:chat"], 1, 0)
    box = worker(redis, db, {"chat": handler})
    reclaimed = await box.reclaim(min_idle_ms=0)
    assert reclaimed == 1
    await asyncio.gather(*box._jobs)
    assert db.jobs[FIRST]["status"] == "DONE"


@pytest.mark.asyncio
async def test_duplicate_message_does_not_run_when_job_is_not_claimable():
    redis = FakeRedis(decode_responses=True)
    db = MemoryJobs()
    db.jobs[FIRST] = queued(FIRST)
    calls = []

    async def once(ctx):
        calls.append(ctx.job["id"])
        return {"messageId": "m"}

    box = worker(redis, db, {"chat": once})
    await queue_add_and_read(redis, box, FIRST)
    await box.process((await StreamQueue(redis).read("ai", "worker-a", ["q:chat"], 1, 0))[0])
    assert calls == [FIRST]
    assert db.jobs[FIRST]["status"] == "DONE"
    again = await StreamQueue(redis).add("q:chat", FIRST)
    from app.queue.streams import Message
    await box.process(Message("q:chat", again, FIRST))
    assert calls == [FIRST]
    assert db.jobs[FIRST]["status"] == "DONE"


async def queue_add_and_read(redis, box, job_id):
    await box.queue.add("q:chat", job_id)


@pytest.mark.asyncio
async def test_priority_queue_read_first():
    redis = FakeRedis(decode_responses=True)
    queue = StreamQueue(redis)
    db = MemoryJobs()
    db.jobs[FIRST] = queued(FIRST, "q:chat")
    db.jobs[SECOND] = queued(SECOND, "q:chat:priority")
    await queue.add("q:chat", FIRST)
    await queue.add("q:chat:priority", SECOND)
    box = worker(redis, db, {"chat": handler})
    (msg,) = await box.next_messages()
    assert msg.queue == "q:chat:priority"
    assert msg.job_id == SECOND


@pytest.mark.asyncio
async def test_conversation_lock_blocks_second_job():
    redis = FakeRedis(decode_responses=True)
    db = MemoryJobs()
    db.jobs[FIRST] = queued(FIRST, conversation_id=CONV)
    db.jobs[SECOND] = queued(SECOND, conversation_id=CONV)
    started = asyncio.Event()
    release = asyncio.Event()
    calls = []

    async def slow(ctx):
        calls.append(ctx.job["id"])
        if ctx.job["id"] == FIRST:
            started.set()
            await release.wait()
        return {"messageId": "m"}

    box = worker(redis, db, {"chat": slow})
    queue = box.queue
    await queue.add("q:chat", FIRST)
    await queue.add("q:chat", SECOND)
    first, second = await queue.read("ai", "worker-a", ["q:chat"], 2, 0)
    task = asyncio.create_task(box.process(first))
    await started.wait()
    await box.process(second)
    assert calls == [FIRST]
    assert db.jobs[SECOND]["status"] == "QUEUED"
    delayed = await redis.zrange("q:delayed", 0, -1)
    assert str(SECOND) in delayed[0]
    release.set()
    await task
    assert db.jobs[FIRST]["status"] == "DONE"


@pytest.mark.asyncio
@pytest.mark.parametrize("limit", ["user", "company"])
async def test_a_turn_over_the_account_or_company_limit_comes_back_soon(limit):
    redis = FakeRedis(decode_responses=True)
    db = MemoryJobs()
    db.jobs[FIRST] = queued(FIRST, user_id=USER)
    db.jobs[SECOND] = queued(SECOND, user_id=USER)
    scope = f"slots:user:{USER}"
    if limit == "company":
        company = uuid4()
        db.jobs[FIRST]["company_id"] = db.jobs[SECOND]["company_id"] = company
        db.jobs[SECOND]["user_id"] = uuid4()
        scope = f"slots:company:{company}"
    started = asyncio.Event()
    release = asyncio.Event()

    async def slow(ctx):
        if ctx.job["id"] == FIRST:
            started.set()
            await release.wait()
        return {"messageId": "m"}

    box = worker(redis, db, {"chat": slow}, **{f"{limit}_slots": 1})
    queue = box.queue
    await queue.add("q:chat", FIRST)
    await queue.add("q:chat", SECOND)
    first, second = await queue.read("ai", "worker-a", ["q:chat"], 2, 0)
    task = asyncio.create_task(box.process(first))
    await started.wait()
    await box.process(second)
    assert db.jobs[SECOND]["status"] == "QUEUED"
    assert db.jobs[SECOND]["attempts"] == 0
    delayed = await redis.zrange("q:delayed", 0, -1, withscores=True)
    assert str(SECOND) in delayed[0][0]
    assert 2 <= delayed[0][1] - NOW.timestamp() <= 5
    release.set()
    await task
    assert db.jobs[FIRST]["status"] == "DONE"
    assert await redis.zcard(scope) == 0


@pytest.mark.asyncio
async def test_paused_queue_is_not_read():
    redis = FakeRedis(decode_responses=True)
    queue = StreamQueue(redis)
    db = MemoryJobs()
    db.jobs[FIRST] = queued(FIRST, "q:chat:priority")
    db.jobs[SECOND] = queued(SECOND, "q:chat")
    await queue.add("q:chat:priority", FIRST)
    await queue.add("q:chat", SECOND)
    await queue.pause("q:chat:priority")
    box = worker(redis, db, {"chat": handler}, block_ms=0)
    assert [m.job_id for m in await box.next_messages()] == [SECOND]
    assert await box.next_messages() == []
    await queue.resume("q:chat:priority")
    assert [m.job_id for m in await box.next_messages()] == [FIRST]


@pytest.mark.asyncio
async def test_worker_writes_one_json_log_line_per_job(caplog):
    import json
    import logging
    redis = FakeRedis(decode_responses=True)
    db = MemoryJobs()
    db.jobs[FIRST] = queued(FIRST)

    async def logged(ctx):
        ctx.log.update({"docIds": ["d1"], "promptHash": "abc", "tokensIn": 5, "tokensOut": 7})
        return {"messageId": "m"}

    box = worker(redis, db, {"chat": logged})
    await box.queue.add("q:chat", FIRST)
    msg = (await box.queue.read("ai", "worker-a", ["q:chat"], 1, 0))[0]
    with caplog.at_level(logging.INFO, logger="app.queue.worker"):
        await box.process(msg)
    lines = [json.loads(r.message) for r in caplog.records if r.name == "app.queue.worker"]
    assert len(lines) == 1
    line = lines[0]
    assert line["jobId"] == str(FIRST)
    assert line["type"] == "chat"
    assert line["step"] == "done"
    assert line["docIds"] == ["d1"]
    assert line["promptHash"] == "abc"
    assert (line["tokensIn"], line["tokensOut"]) == (5, 7)
    assert isinstance(line["latencyMs"], int)


async def _read_one(box, job_id, queue="q:chat"):
    await box.queue.add(queue, job_id)
    return (await box.queue.read("ai", "worker-a", [queue], 1, 0))[0]


@pytest.mark.asyncio
async def test_loop_survives_a_transient_error(monkeypatch):
    redis = FakeRedis(decode_responses=True)
    db = MemoryJobs()
    db.jobs[FIRST] = queued(FIRST)
    box = worker(redis, db, {"chat": handler}, block_ms=10)
    await box.queue.add("q:chat", FIRST)
    real_claim, calls = db.claim, []

    async def flaky(job_id, now):
        calls.append(job_id)
        if len(calls) == 1:
            raise ConnectionError("neon reset")
        return await real_claim(job_id, now)

    db.claim = flaky
    real_next = box.next_messages

    async def yielding_next():
        await _REAL_SLEEP(0.001)  # fakeredis never blocks, so give the test a turn
        return await real_next()

    box.next_messages = yielding_next
    monkeypatch.setattr("app.queue.reader.asyncio.sleep", _no_sleep)
    box.min_idle_ms = 0  # reclaimed on the next care, at most CARE_EVERY_S later
    loop = asyncio.create_task(box._loop())
    for _ in range(200):
        if db.jobs[FIRST]["status"] == "DONE":
            break
        await _REAL_SLEEP(0.01)
    box.stop()
    await loop
    assert db.jobs[FIRST]["status"] == "DONE"


_REAL_SLEEP = asyncio.sleep


async def _no_sleep(_seconds):
    await _REAL_SLEEP(0)


@pytest.mark.asyncio
# LostClaim: the call's usage was refused because the job closed meanwhile (store_ai.py _OPEN_JOB).
@pytest.mark.parametrize("err", [RuntimeError("provider 500"), LostClaim()])
async def test_failure_after_job_left_running_is_not_retried(err):
    redis = FakeRedis(decode_responses=True)
    db = MemoryJobs()
    db.jobs[FIRST] = queued(FIRST)

    async def cancelled_meanwhile(ctx):
        db.jobs[FIRST]["status"] = "CANCELLED"  # admin cancel while the LLM call runs
        raise err

    released = []

    async def release(_db, job_id):
        released.append(job_id)

    box = worker(redis, db, {"chat": cancelled_meanwhile}, release=release)
    assert await box.process(await _read_one(box, FIRST)) == "lost"
    assert released == [FIRST]
    assert db.jobs[FIRST]["status"] == "CANCELLED"
    assert await redis.zcard("q:delayed") == 0
    assert await redis.xpending("q:chat", "ai") == {"pending": 0, "min": None, "max": None, "consumers": []}


@pytest.mark.asyncio
@pytest.mark.parametrize(("status", "given_back"), [("CANCELLED", [FIRST]), ("DONE", []), ("RUNNING", [])])
async def test_a_turn_stopped_before_it_ran_gives_its_hold_back(status, given_back):
    redis, db, released = FakeRedis(decode_responses=True), MemoryJobs(), []
    db.jobs[FIRST] = {**queued(FIRST), "status": status}

    async def release(_db, job_id):
        released.append(job_id)

    box = worker(redis, db, {"chat": None}, release=release)
    assert await box.process(await _read_one(box, FIRST)) == "skip"
    assert released == given_back


@pytest.mark.asyncio
async def test_long_job_heartbeats_and_renews_conversation_lock():
    redis = FakeRedis(decode_responses=True)
    db = MemoryJobs()
    db.jobs[FIRST] = queued(FIRST, conversation_id=CONV)
    beats = []
    real_touch = db.touch

    async def touch(job_id, now):
        beats.append(await redis.ttl(f"lock:conversation:{CONV}"))
        await real_touch(job_id, now)

    db.touch = touch

    async def slow(ctx):
        await redis.expire(f"lock:conversation:{CONV}", 1)
        await asyncio.sleep(0.05)
        return {"messageId": "m"}

    box = worker(redis, db, {"chat": slow}, beat_s=0.01, lock_ttl=120)
    assert await box.process(await _read_one(box, FIRST)) == "done"
    assert beats, "no heartbeat while the handler ran"
    # The beat after the first renew sees the full TTL again.
    assert max(beats) > 1


@pytest.mark.asyncio
async def test_lost_job_row_stops_the_turn():
    redis = FakeRedis(decode_responses=True)
    db = MemoryJobs()
    db.jobs[FIRST] = queued(FIRST, conversation_id=CONV)
    answers = iter([True])

    async def touch(job_id, now):
        return next(answers, False)  # the row is ours once, then another worker took it

    db.touch = touch

    async def slow(ctx):
        await asyncio.sleep(5)
        return {"messageId": "m"}

    box = worker(redis, db, {"chat": slow}, beat_s=0.01, lock_ttl=120)
    result = await asyncio.wait_for(box.process(await _read_one(box, FIRST)), 1)
    assert result == "lost"
    assert db.jobs[FIRST]["status"] != "DONE"
    assert not any(kind == "done" for kind, _ in db.events.get(FIRST, []))
    assert (await redis.xpending("q:chat", "ai"))["pending"] == 0


@pytest.mark.asyncio
async def test_lost_conversation_lock_stops_the_turn():
    redis = FakeRedis(decode_responses=True)
    db = MemoryJobs()
    db.jobs[FIRST] = queued(FIRST, conversation_id=CONV)

    async def slow(ctx):
        await redis.set(f"lock:conversation:{CONV}", "someone-else")
        await asyncio.sleep(5)
        return {"messageId": "m"}

    box = worker(redis, db, {"chat": slow}, beat_s=0.01, lock_ttl=120)
    result = await asyncio.wait_for(box.process(await _read_one(box, FIRST)), 1)
    assert result == "lost"
    assert db.jobs[FIRST]["status"] != "DONE"
    assert not any(kind == "done" for kind, _ in db.events.get(FIRST, []))
    assert (await redis.xpending("q:chat", "ai"))["pending"] == 0


@pytest.mark.asyncio
async def test_one_heartbeat_error_is_tolerated_two_in_a_row_stop():
    redis = FakeRedis(decode_responses=True)
    db = MemoryJobs()
    db.jobs[FIRST] = queued(FIRST)
    real_touch, calls = db.touch, []

    async def blip_once(job_id, now):
        calls.append(job_id)
        if len(calls) == 1:
            raise RuntimeError("db blip")
        return await real_touch(job_id, now)

    db.touch = blip_once

    async def quick(ctx):
        await asyncio.sleep(0.05)
        return {"messageId": "m"}

    box = worker(redis, db, {"chat": quick}, beat_s=0.01)
    assert await box.process(await _read_one(box, FIRST)) == "done"

    # Part B: two failed beats in a row end the turn.
    db.jobs[FIRST] = queued(FIRST)

    async def always_down(job_id, now):
        raise RuntimeError("db blip")

    db.touch = always_down
    redis = FakeRedis(decode_responses=True)

    async def slow(ctx):
        await asyncio.sleep(5)
        return {"messageId": "m"}

    box = worker(redis, db, {"chat": slow}, beat_s=0.01)
    result = await asyncio.wait_for(box.process(await _read_one(box, FIRST)), 1)
    assert result == "lost"


_MISSING_KEY = (
    "Missing credentials. Please pass an `api_key`, `workload_identity`, "
    "`admin_api_key`."
)


@pytest.mark.asyncio
async def test_missing_provider_key_fails_without_retry():
    redis = FakeRedis(decode_responses=True)
    db = MemoryJobs()
    db.jobs[FIRST] = queued(FIRST)

    async def missing(_ctx):
        raise RuntimeError(_MISSING_KEY)

    box = worker(redis, db, {"chat": missing})
    assert await box.process(await _read_one(box, FIRST)) == "failed"
    assert db.jobs[FIRST]["status"] == "FAILED"
    assert db.jobs[FIRST]["attempts"] == 0
    assert await redis.zcard("q:delayed") == 0
    assert db.events[FIRST] == [("error", {"error": {
        "code": "NOT_CONFIGURED",
        "message": "managed AI is not configured",
        "details": None,
    }})]


@pytest.mark.asyncio
async def test_handler_past_its_deadline_is_failed_for_retry(monkeypatch):
    monkeypatch.setenv("JOB_DEADLINE_CHAT_S", "0")
    redis = FakeRedis(decode_responses=True)
    db = MemoryJobs()
    db.jobs[FIRST] = queued(FIRST)

    async def hangs(ctx):
        await asyncio.sleep(3600)

    box = worker(redis, db, {"chat": hangs})
    assert await box.process(await _read_one(box, FIRST)) == "failed"
    assert db.jobs[FIRST]["status"] == "RETRY"
    assert await redis.zcard("q:delayed") == 1


@pytest.mark.asyncio
async def test_slots_of_a_crashed_worker_age_out():
    redis = FakeRedis(decode_responses=True)
    scope = f"slots:user:{USER}"
    start = NOW.timestamp()
    assert await try_slot(redis, scope, 1, "crashed-job", start)
    assert not await try_slot(redis, scope, 1, "next-job", start + 1)
    assert await try_slot(redis, scope, 1, "next-job", start + SLOT_STALE_S + 1)
    assert await redis.ttl(scope) > 0


@pytest.mark.asyncio
async def test_shutdown_drains_then_hands_back_unfinished_job():
    redis = FakeRedis(decode_responses=True)
    db = MemoryJobs()
    db.jobs[FIRST] = queued(FIRST)
    started = asyncio.Event()

    async def forever(ctx):
        started.set()
        await asyncio.sleep(3600)

    box = worker(redis, db, {"chat": forever}, drain_s=0.05, block_ms=10)
    await box.queue.add("q:chat", FIRST)
    run = asyncio.create_task(box.run_forever())
    await started.wait()
    box.stop()
    await asyncio.wait_for(run, 2)
    assert db.jobs[FIRST]["status"] == "QUEUED"
    assert (await redis.xpending("q:chat", "ai"))["pending"] == 1
    assert await redis.zcard(f"slots:user:{USER}") == 0


@pytest.mark.asyncio
async def test_malformed_message_is_dead_lettered_not_fatal():
    redis = FakeRedis(decode_responses=True)
    db = MemoryJobs()
    db.jobs[FIRST] = queued(FIRST)
    box = worker(redis, db, {"chat": handler})
    await box.queue.read("ai", "worker-a", ["q:chat"], 1, 0)  # create the group
    await redis.xadd("q:chat", {"garbage": "1"})
    await box.queue.add("q:chat", FIRST)
    msgs = await box.queue.read("ai", "worker-a", ["q:chat"], 5, 0)
    assert [m.job_id for m in msgs] == [FIRST]
    assert await redis.xlen("q:dead") == 1
    assert (await redis.xpending("q:chat", "ai"))["pending"] == 1


async def _backlog(queue, db, name, count):
    ids = [uuid4() for _ in range(count)]
    for id_ in ids:
        db.jobs[id_] = queued(id_, name)
        await queue.add(name, id_)
    return ids


async def _picks(box, count):
    return [(await box.next_messages())[0].queue for _ in range(count)]


@pytest.mark.asyncio
async def test_document_queue_is_read_every_fourth_pick_while_chat_keeps_arriving():
    redis = FakeRedis(decode_responses=True)
    queue = StreamQueue(redis)
    db = MemoryJobs()
    await _backlog(queue, db, "q:document", 3)
    box = worker(redis, db, {"chat": handler}, block_ms=0, fair_queue="q:document", fair_every=3)
    order = []
    for _ in range(12):
        await _backlog(queue, db, "q:chat", 1)
        order.extend(await _picks(box, 1))
    assert order == (["q:chat"] * 3 + ["q:document"]) * 3


@pytest.mark.asyncio
async def test_priority_chat_keeps_three_of_four_picks_and_beats_plain_chat():
    redis = FakeRedis(decode_responses=True)
    queue = StreamQueue(redis)
    db = MemoryJobs()
    await _backlog(queue, db, "q:chat:priority", 12)
    await _backlog(queue, db, "q:chat", 12)
    await _backlog(queue, db, "q:document", 4)
    box = worker(redis, db, {"chat": handler}, block_ms=0, fair_queue="q:document", fair_every=3)
    order = await _picks(box, 16)
    assert order == (["q:chat:priority"] * 3 + ["q:document"]) * 4
    assert "q:chat" not in order


@pytest.mark.asyncio
async def test_empty_document_queue_costs_chat_nothing():
    redis = FakeRedis(decode_responses=True)
    queue = StreamQueue(redis)
    db = MemoryJobs()
    await _backlog(queue, db, "q:chat:priority", 6)
    await _backlog(queue, db, "q:chat", 6)
    box = worker(redis, db, {"chat": handler}, block_ms=0, fair_queue="q:document", fair_every=3)
    assert await _picks(box, 12) == ["q:chat:priority"] * 6 + ["q:chat"] * 6


@pytest.mark.asyncio
async def test_without_a_fair_queue_reads_stay_strictly_ordered():
    redis = FakeRedis(decode_responses=True)
    queue = StreamQueue(redis)
    db = MemoryJobs()
    await _backlog(queue, db, "q:chat", 8)
    await _backlog(queue, db, "q:document", 2)
    box = worker(redis, db, {"chat": handler}, block_ms=0)
    assert await _picks(box, 10) == ["q:chat"] * 8 + ["q:document"] * 2


class _Err(Exception):
    def __init__(self, status, headers=None):
        super().__init__(f"Error code: {status}")
        self.status_code = status
        self.response = type("Resp", (), {"status_code": status, "headers": headers or {}})()


@pytest.mark.asyncio
async def test_402_fails_on_first_attempt_without_delay():
    redis = FakeRedis(decode_responses=True)
    db = MemoryJobs()
    db.jobs[FIRST] = queued(FIRST)

    async def no_credit(_ctx):
        raise _Err(402)

    box = worker(redis, db, {"chat": no_credit})
    assert await box.process(await _read_one(box, FIRST)) == "failed"
    assert db.jobs[FIRST]["status"] == "FAILED"
    assert await redis.zcard("q:delayed") == 0


@pytest.mark.asyncio
async def test_429_is_delayed_by_retry_after():
    redis = FakeRedis(decode_responses=True)
    db = MemoryJobs()
    db.jobs[FIRST] = queued(FIRST)

    async def busy(_ctx):
        raise _Err(429, {"retry-after": "7"})

    box = worker(redis, db, {"chat": busy})
    assert await box.process(await _read_one(box, FIRST)) == "failed"
    assert db.jobs[FIRST]["status"] == "RETRY"
    score = await redis.zscore("q:delayed", f"q:chat|{FIRST}")
    assert score is not None
    assert abs(score - (NOW + timedelta(seconds=7)).timestamp()) <= 1


@pytest.mark.asyncio
async def test_turn_that_streamed_text_is_not_rerun():
    redis = FakeRedis(decode_responses=True)
    db = MemoryJobs()
    db.jobs[FIRST] = queued(FIRST)

    async def streamed_then_broke(ctx):
        await ctx.emit("token", {"text": "hi"})
        raise _Err(503)

    box = worker(redis, db, {"chat": streamed_then_broke})
    assert await box.process(await _read_one(box, FIRST)) == "failed"
    assert db.jobs[FIRST]["status"] == "FAILED"
    assert await redis.zcard("q:delayed") == 0
    kind, payload = db.events[FIRST][-1]
    assert kind == "error"
    assert payload["error"]["code"] == "TURN_INTERRUPTED"


@pytest.mark.asyncio
async def test_loop_warns_and_backs_off_on_redis_timeout(monkeypatch, caplog):
    redis = FakeRedis(decode_responses=True)
    box = worker(redis, MemoryJobs(), {"chat": handler})
    calls = []

    async def flaky_next():
        calls.append(1)
        if len(calls) == 1:
            raise RedisTimeoutError("Timeout reading from staging-redis:6379")
        box.stop()
        return []

    box.next_messages = flaky_next
    delays = []
    real_sleep = asyncio.sleep

    async def fake_sleep(seconds):
        delays.append(seconds)
        await real_sleep(0)

    monkeypatch.setattr("app.queue.reader.asyncio.sleep", fake_sleep)
    exception = Mock()
    monkeypatch.setattr("app.queue.worker.logger.exception", exception)
    with caplog.at_level(logging.WARNING, logger="app.queue.worker"):
        await box._loop()
    assert delays == [1]
    warnings = [r for r in caplog.records
                if r.message == "redis unavailable in worker loop; backing off"]
    assert len(warnings) == 1
    assert warnings[0].levelno == logging.WARNING
    assert warnings[0].failures == 1
    assert warnings[0].error == type(RedisTimeoutError()).__name__
    assert not exception.called


@pytest.mark.asyncio
async def test_loop_escalates_to_error_after_five_redis_failures(monkeypatch, caplog):
    redis = FakeRedis(decode_responses=True)
    box = worker(redis, MemoryJobs(), {"chat": handler})

    async def down():
        raise RedisConnectionError("connection refused")

    box.next_messages = down
    delays = []
    real_sleep = asyncio.sleep

    async def fake_sleep(seconds):
        delays.append(seconds)
        if len(delays) == 5:
            box.stop()
        await real_sleep(0)

    monkeypatch.setattr("app.queue.reader.asyncio.sleep", fake_sleep)
    with caplog.at_level(logging.WARNING, logger="app.queue.worker"):
        await box._loop()
    assert delays == [1, 2, 4, 8, 10]
    warnings = [r for r in caplog.records
                if r.message == "redis unavailable in worker loop; backing off"]
    errors = [r for r in caplog.records if r.message == "redis still failing in worker loop"]
    assert len(warnings) == 4
    assert all(r.levelno == logging.WARNING for r in warnings)
    assert len(errors) == 1
    assert errors[0].levelno == logging.ERROR
    assert errors[0].failures == 5
    assert errors[0].exc_info is not None


@pytest.mark.asyncio
async def test_loop_resets_redis_backoff_after_a_successful_iteration(monkeypatch):
    redis = FakeRedis(decode_responses=True)
    box = worker(redis, MemoryJobs(), {"chat": handler})
    calls = []

    async def flaky_next():
        calls.append(1)
        if len(calls) in (1, 3):
            raise RedisTimeoutError("blip")
        return []

    box.next_messages = flaky_next
    delays = []
    real_sleep = asyncio.sleep

    async def fake_sleep(seconds):
        delays.append(seconds)
        if len(delays) == 2:
            box.stop()
        await real_sleep(0)

    monkeypatch.setattr("app.queue.reader.asyncio.sleep", fake_sleep)
    await box._loop()
    assert delays == [1, 1]


@pytest.mark.asyncio
async def test_loop_keeps_generic_branch_for_non_redis_errors(monkeypatch, caplog):
    redis = FakeRedis(decode_responses=True)
    box = worker(redis, MemoryJobs(), {"chat": handler})
    calls = []

    async def flaky_next():
        calls.append(1)
        if len(calls) == 1:
            raise RuntimeError("boom")
        box.stop()
        return []

    box.next_messages = flaky_next
    delays = []
    real_sleep = asyncio.sleep

    async def fake_sleep(seconds):
        delays.append(seconds)
        await real_sleep(0)

    monkeypatch.setattr("app.queue.reader.asyncio.sleep", fake_sleep)
    with caplog.at_level(logging.WARNING, logger="app.queue.worker"):
        await box._loop()
    assert delays == [1]
    errors = [r for r in caplog.records if r.levelno == logging.ERROR]
    assert [r.message for r in errors] == ["worker loop iteration failed"]
    assert errors[0].exc_info is not None
    assert not [r for r in caplog.records if "redis" in r.message]


def test_xreadgroup_block_is_shorter_than_the_socket_timeout():
    box = worker(FakeRedis(decode_responses=True), MemoryJobs(), {"chat": handler})
    assert box.block_ms / 1000 < REDIS_SOCKET_TIMEOUT_S


def _cgroup(folder, usage_usec, memory, limit="805306368"):
    (folder / "cpu.stat").write_text(f"usage_usec {usage_usec}\nuser_usec 1\nsystem_usec 1\n")
    (folder / "memory.current").write_text(f"{memory}\n")
    (folder / "memory.max").write_text(f"{limit}\n")


def _load_lines(caplog):
    lines = [r.getMessage() for r in caplog.records]
    return [json.loads(line) for line in lines if '"worker.load"' in line]


def test_the_load_line_says_what_the_container_used_since_the_last_one(
    tmp_path, monkeypatch, caplog
):
    box = worker(FakeRedis(decode_responses=True), MemoryJobs(), {"chat": handler})
    clock = iter([100.0, 115.0, 130.5])
    monkeypatch.setattr("app.queue.load_log.time", Mock(monotonic=lambda: next(clock)))
    monkeypatch.setattr("app.queue.load_log.CGROUP", tmp_path)
    box._running = 3
    with caplog.at_level(logging.INFO, logger="app.queue.worker"):
        _cgroup(tmp_path, 5_000_000, 100 * 2**20)
        last = log_load(None, box._running)
        _cgroup(tmp_path, 12_500_000, 300 * 2**20)
        last = log_load(last, box._running)
        _cgroup(tmp_path, 13_000_000, 200 * 2**20, limit="max")
        log_load(last, box._running)
    assert _load_lines(caplog) == [
        {"event": "worker.load", "jobs": 3, "cpuSeconds": 7.5, "seconds": 15.0,
         "memoryMb": 300, "memoryLimitMb": 768},
        {"event": "worker.load", "jobs": 3, "cpuSeconds": 0.5, "seconds": 15.5,
         "memoryMb": 200, "memoryLimitMb": None},
    ]


def test_no_cgroup_files_means_no_load_line_and_no_error(tmp_path, monkeypatch, caplog):
    box = worker(FakeRedis(decode_responses=True), MemoryJobs(), {"chat": handler})
    monkeypatch.setattr("app.queue.load_log.CGROUP", tmp_path / "absent")
    box._running = 1
    with caplog.at_level(logging.DEBUG, logger="app.queue.worker"):
        assert log_load((0.0, 0.0), box._running) is None
    assert caplog.records == []


def test_no_running_job_means_no_load_line(tmp_path, monkeypatch, caplog):
    box = worker(FakeRedis(decode_responses=True), MemoryJobs(), {"chat": handler})
    monkeypatch.setattr("app.queue.load_log.CGROUP", tmp_path)
    _cgroup(tmp_path, 5_000_000, 100 * 2**20)
    with caplog.at_level(logging.INFO, logger="app.queue.worker"):
        log_load(log_load(None, box._running), box._running)
    assert _load_lines(caplog) == []


async def test_the_worker_counts_its_running_job_and_ends_the_load_loop(
    tmp_path, monkeypatch, caplog
):
    redis = FakeRedis(decode_responses=True)
    db = MemoryJobs()
    db.jobs[FIRST] = queued(FIRST)
    release = asyncio.Event()

    async def slow(ctx):
        await release.wait()
        return {}

    box = worker(redis, db, {"chat": slow}, block_ms=10)
    monkeypatch.setattr("app.queue.load_log.CGROUP", tmp_path)
    monkeypatch.setattr("app.queue.load_log.LOAD_EVERY_S", 0.01)
    _cgroup(tmp_path, 5_000_000, 100 * 2**20)
    await box.queue.add("q:chat", FIRST)
    with caplog.at_level(logging.INFO, logger="app.queue.worker"):
        run = asyncio.create_task(box.run_forever())
        for _ in range(500):
            if _load_lines(caplog):
                break
            await asyncio.sleep(0.01)
        release.set()
        box.stop()
        await asyncio.wait_for(run, 5)
    assert _load_lines(caplog)[0]["jobs"] == 1
    assert box._running == 0
    assert not [t for t in asyncio.all_tasks() if t.get_name() == "worker.load"]


async def test_a_stopped_consumer_leaves_its_entry_unless_a_message_is_still_pending():
    redis = FakeRedis(decode_responses=True)
    stream = StreamQueue(redis)
    await stream.add("q:chat", uuid4())
    await stream.read("ai", "busy", ["q:chat"], 1, 0)
    await redis.xgroup_createconsumer("q:chat", "ai", "idle")
    for name in ("busy", "idle"):
        await stream.leave("ai", name, ["q:chat"])
    assert [c["name"] for c in await redis.xinfo_consumers("q:chat", "ai")] == ["busy"]
    # The kept message is taken back by another consumer as before.
    assert len(await stream.claim_stale("q:chat", "ai", "next", 0)) == 1


def _watch_care(box):
    claims = []
    rounds = []
    real_claim = box.queue.claim_stale
    real_probe = box._probe_circuit

    async def claim(queue, group, consumer, min_idle_ms, count=32):
        claims.append(queue)
        return await real_claim(queue, group, consumer, min_idle_ms, count)

    async def probe():
        rounds.append(1)
        await real_probe()

    box.queue.claim_stale = claim
    box._probe_circuit = probe
    real_next = box.next_messages

    async def next_messages():
        found = await real_next()
        await asyncio.sleep(0)
        return found

    box.next_messages = next_messages
    return claims, rounds


async def _stop_loops(box, tasks):
    box.stop()
    for task in tasks:
        task.cancel()
    await asyncio.gather(*tasks, return_exceptions=True)


@pytest.mark.asyncio
async def test_twenty_idle_slots_probe_and_reclaim_once():
    redis = FakeRedis(decode_responses=True)
    seen = []

    async def probe(provider):
        seen.append(provider)
        return False

    box = worker(redis, MemoryJobs(), {"chat": handler}, concurrency=20, block_ms=0, probe=probe)
    claims, rounds = _watch_care(box)
    await redis.set("circuit:provider:OPENAI:open", "1")
    tasks = [asyncio.create_task(box._loop()) for _ in range(20)]
    await asyncio.sleep(0.5)
    await _stop_loops(box, tasks)
    assert claims == ["q:chat:priority", "q:chat", "q:document"]
    assert rounds == [1]
    assert seen == ["OPENAI"]


@pytest.mark.asyncio
async def test_one_slot_probes_and_reclaims_again_after_the_interval():
    redis = FakeRedis(decode_responses=True)
    box = worker(redis, MemoryJobs(), {"chat": handler}, block_ms=0, probe=lambda _provider: _false())
    claims, rounds = _watch_care(box)
    await redis.set("circuit:provider:OPENAI:open", "1")
    started = asyncio.get_running_loop().time()
    task = asyncio.create_task(box._loop())
    for _ in range(40):
        if len(rounds) >= 2 and claims.count("q:document") >= 2:
            break
        await asyncio.sleep(0.05)
    elapsed = asyncio.get_running_loop().time() - started
    await _stop_loops(box, [task])
    assert elapsed >= CARE_EVERY_S
    assert rounds == [1, 1]
    assert claims == ["q:chat:priority", "q:chat", "q:document"] * 2


@pytest.mark.asyncio
async def test_a_waiting_probe_does_not_hold_the_job_and_starts_once():
    redis = FakeRedis(decode_responses=True)
    db = MemoryJobs()
    db.jobs[FIRST] = queued(FIRST)
    held = asyncio.Event()
    passes = 0
    box = worker(redis, db, {"chat": handler}, queues=["q:chat"], block_ms=20, drain_s=0.05)

    async def probe() -> None:
        nonlocal passes
        passes += 1
        await held.wait()

    box._probe_circuit = probe
    await box.queue.add("q:chat", FIRST)
    run = asyncio.create_task(box.run_forever())
    await _wait_until(lambda: db.jobs[FIRST]["status"] == "DONE", seconds=1)
    assert box._care is not None and not box._care.done()
    await asyncio.sleep(CARE_EVERY_S + 0.1)
    assert passes == 1
    assert len([task for task in asyncio.all_tasks() if task.get_name() == "worker.care"]) == 1
    box.stop()
    await asyncio.wait_for(run, 2)


async def _false():
    return False


def _hold(started: list[UUID]):
    release = asyncio.Event()

    async def run(ctx: JobContext):
        started.append(ctx.job["id"])
        await release.wait()
        return {}

    return release, run


async def _wait_until(check, seconds=3):
    deadline = asyncio.get_running_loop().time() + seconds
    while asyncio.get_running_loop().time() < deadline:
        if check():
            return
        await asyncio.sleep(0.01)
    raise AssertionError("timed out")


@pytest.mark.asyncio
async def test_fifty_jobs_run_together_and_the_next_one_waits():
    redis = FakeRedis(decode_responses=True)
    db = MemoryJobs()
    ids = [uuid4() for _ in range(51)]
    for id_ in ids:
        db.jobs[id_] = queued(id_, "q:chat")
        await StreamQueue(redis).add("q:chat", id_)
    started: list[UUID] = []
    release, run = _hold(started)
    box = worker(redis, db, {"chat": run}, queues=["q:chat"], concurrency=50, user_slots=51, block_ms=50)
    run_task = asyncio.create_task(box.run_forever())
    await _wait_until(lambda: len(started) == 50)
    assert ids[-1] not in started
    release.set()
    await _wait_until(lambda: len(started) == 51)
    box.stop()
    await asyncio.wait_for(run_task, 2)


@pytest.mark.asyncio
async def test_an_idle_worker_with_two_hundred_places_asks_redis_rarely():
    redis = FakeRedis(decode_responses=True)
    calls = 0
    originals = {}
    for name in ("xreadgroup", "xautoclaim", "mget", "xgroup_create"):
        originals[name] = getattr(redis, name)

        async def wrapped(*args, _name=name, _orig=originals[name], **kwargs):
            nonlocal calls
            calls += 1
            return await _orig(*args, **kwargs)

        setattr(redis, name, wrapped)
    box = worker(redis, MemoryJobs(), {"chat": handler}, queues=["q:chat"], concurrency=200, block_ms=1000)
    task = asyncio.create_task(box._loop())
    await asyncio.sleep(0.2)
    calls = 0
    started = asyncio.get_running_loop().time()
    await asyncio.sleep(2.05)
    elapsed = asyncio.get_running_loop().time() - started
    box.stop()
    task.cancel()
    await asyncio.gather(task, return_exceptions=True)
    assert calls > 0
    assert calls / elapsed < 10


@pytest.mark.asyncio
async def test_two_workers_both_take_from_a_rush_of_one_hundred():
    redis = FakeRedis(decode_responses=True)
    db = MemoryJobs()
    ids = [uuid4() for _ in range(100)]
    queue = StreamQueue(redis)
    for id_ in ids:
        db.jobs[id_] = queued(id_, "q:chat")
        await queue.add("q:chat", id_)
    got = {"a": [], "b": []}

    def take(name: str):
        async def run(ctx: JobContext):
            got[name].append(ctx.job["id"])
            await asyncio.sleep(0.02)
            return {}

        return run

    box_a = worker(redis, db, {"chat": take("a")}, queues=["q:chat"], concurrency=20, user_slots=100, block_ms=20)
    box_b = worker(redis, db, {"chat": take("b")}, queues=["q:chat"], concurrency=20, user_slots=100, block_ms=20)
    box_b.consumer = "worker-b"
    runs = [asyncio.create_task(box_a.run_forever()), asyncio.create_task(box_b.run_forever())]
    await _wait_until(lambda: len(got["a"]) + len(got["b"]) == 100, seconds=5)
    box_a.stop()
    box_b.stop()
    await asyncio.wait(runs, timeout=2)
    assert got["a"] and got["b"]
    assert len(got["a"]) + len(got["b"]) == 100


@pytest.mark.asyncio
async def test_one_persons_ten_messages_do_not_keep_another_waiting():
    redis = FakeRedis(decode_responses=True)
    db = MemoryJobs()
    other = UUID("55555555-5555-4555-8555-555555555555")
    queue = StreamQueue(redis)
    mine = [uuid4() for _ in range(10)]
    theirs = uuid4()
    for id_ in mine:
        db.jobs[id_] = queued(id_, "q:chat", user_id=USER)
        await queue.add("q:chat", id_)
    db.jobs[theirs] = queued(theirs, "q:chat", user_id=other)
    await queue.add("q:chat", theirs)
    started: list[UUID] = []
    release, run = _hold(started)
    box = worker(redis, db, {"chat": run}, queues=["q:chat"], concurrency=8, block_ms=20)
    run_task = asyncio.create_task(box.run_forever())
    await _wait_until(lambda: theirs in started)
    assert sum(1 for id_ in started if id_ in mine) <= box.user_slots
    release.set()
    box.stop()
    await asyncio.wait_for(run_task, 2)


@pytest.mark.asyncio
async def test_a_full_beside_share_lets_a_chat_start_at_once():
    redis = FakeRedis(decode_responses=True)
    db = MemoryJobs()
    queue = StreamQueue(redis)
    docs = [uuid4() for _ in range(3)]
    chat = uuid4()
    for id_ in docs:
        job = queued(id_, "q:document")
        job["type"] = "document"
        db.jobs[id_] = job
        await queue.add("q:document", id_)
    db.jobs[chat] = queued(chat, "q:chat")
    await queue.add("q:chat", chat)
    started: list[UUID] = []
    release, run = _hold(started)
    box = worker(
        redis, db, {"chat": run, "document": run},
        queues=["q:chat", "q:document"], concurrency=10, beside_slots=2, block_ms=20, drain_s=0.05,
    )
    run_task = asyncio.create_task(box.run_forever())
    await _wait_until(lambda: chat in started and sum(id_ in started for id_ in docs) == 2)
    assert chat in started
    assert sum(id_ in started for id_ in docs) == 2
    release.set()
    box.stop()
    await asyncio.wait_for(run_task, 2)


@pytest.mark.asyncio
async def test_three_hundred_jobs_at_once_raise_no_max_connections_error():
    from redis.exceptions import MaxConnectionsError

    redis = FakeRedis(decode_responses=True)
    limit = max(100, 3 * 300)
    state = {"in_flight": 0}
    original = redis.execute_command

    async def execute(*args, **kwargs):
        state["in_flight"] += 1
        try:
            if state["in_flight"] > limit:
                raise MaxConnectionsError("too many connections")
            return await original(*args, **kwargs)
        finally:
            state["in_flight"] -= 1

    redis.execute_command = execute
    db = MemoryJobs()
    ids = [uuid4() for _ in range(300)]
    queue = StreamQueue(redis)
    for id_ in ids:
        db.jobs[id_] = queued(id_, "q:chat")
        await queue.add("q:chat", id_)
    running = {"now": 0, "peak": 0}

    async def run(ctx: JobContext):
        running["now"] += 1
        running["peak"] = max(running["peak"], running["now"])
        await asyncio.sleep(0.05)
        running["now"] -= 1
        return {}

    box = worker(
        redis, db, {"chat": run}, queues=["q:chat"], concurrency=300, user_slots=300, block_ms=20, drain_s=1,
    )
    run_task = asyncio.create_task(box.run_forever())
    await _wait_until(lambda: all(db.jobs[id_]["status"] == "DONE" for id_ in ids), seconds=8)
    assert running["peak"] == 300
    box.stop()
    await asyncio.wait_for(run_task, 2)


@pytest.mark.asyncio
async def test_a_stale_message_is_still_taken_over():
    redis = FakeRedis(decode_responses=True)
    db = MemoryJobs()
    db.jobs[FIRST] = queued(FIRST)
    box = worker(redis, db, {"chat": handler}, block_ms=0, min_idle_ms=0)
    await box.queue.add("q:chat", FIRST)
    await box.queue.read("ai", "dead-worker", ["q:chat"], 1, 0)
    real_next = box.next_messages

    async def next_messages():
        found = await real_next()
        if db.jobs[FIRST]["status"] == "DONE":
            box.stop()
        await asyncio.sleep(0)
        return found

    box.next_messages = next_messages
    await asyncio.wait_for(box._loop(), 2)
    assert db.jobs[FIRST]["status"] == "DONE"


@pytest.mark.asyncio
async def test_a_message_already_read_starts_when_stop_lands():
    redis = FakeRedis(decode_responses=True)
    db = MemoryJobs()
    db.jobs[FIRST] = queued(FIRST)
    calls = []

    async def once(ctx):
        calls.append(ctx.job["id"])
        return await handler(ctx)

    box = worker(redis, db, {"chat": once}, queues=["q:chat"])
    await box.queue.add("q:chat", FIRST)
    real_read = box.queue.read

    async def read(group, consumer, queues, count, block_ms):
        found = await real_read(group, consumer, queues, count, block_ms)
        if found:
            box.stop()
        return found

    box.queue.read = read
    await asyncio.wait_for(box.run_forever(), 2)
    assert calls == [FIRST]
    assert db.jobs[FIRST]["status"] == "DONE"
    assert (await redis.xpending("q:chat", "ai"))["pending"] == 0


@pytest.mark.asyncio
async def test_a_message_already_claimed_starts_when_stop_lands():
    redis = FakeRedis(decode_responses=True)
    db = MemoryJobs()
    db.jobs[FIRST] = queued(FIRST)
    calls = []

    async def once(ctx):
        calls.append(ctx.job["id"])
        return await handler(ctx)

    box = worker(redis, db, {"chat": once}, queues=["q:chat"], block_ms=50, min_idle_ms=0)
    await box.queue.add("q:chat", FIRST)
    await box.queue.read("ai", "dead-worker", ["q:chat"], 1, 0)
    real_claim = box.queue.claim_stale

    async def claim_stale(queue, group, consumer, min_idle_ms, count=32):
        found = await real_claim(queue, group, consumer, min_idle_ms, count)
        if found:
            box.stop()
        return found

    box.queue.claim_stale = claim_stale
    await asyncio.wait_for(box.run_forever(), 2)
    assert calls == [FIRST]
    assert db.jobs[FIRST]["status"] == "DONE"
    assert (await redis.xpending("q:chat", "ai"))["pending"] == 0


async def _five_held_chats():
    redis = FakeRedis(decode_responses=True)
    db = MemoryJobs()
    ids = [uuid4() for _ in range(5)]
    for id_ in ids:
        db.jobs[id_] = queued(id_, "q:chat")
        await StreamQueue(redis).add("q:chat", id_)
    started: list[UUID] = []
    release, run = _hold(started)
    box = worker(
        redis, db, {"chat": run}, queues=["q:chat"],
        concurrency=20, user_slots=20, block_ms=50,
    )
    return redis, db, ids, started, release, box


@pytest.mark.asyncio
async def test_tight_memory_runs_two_of_five_and_leaves_three(monkeypatch, caplog):
    monkeypatch.setattr("app.queue.reader.memory_tight", lambda: True)
    redis, db, ids, started, release, box = await _five_held_chats()
    with caplog.at_level(logging.WARNING, logger="app.queue.worker"):
        run_task = asyncio.create_task(box.run_forever())
        await _wait_until(lambda: len(started) == 2)
        await asyncio.sleep(0.2)
        assert len(started) == 2
        pending = (await redis.xpending("q:chat", "ai"))["pending"]
        assert await redis.xlen("q:chat") - pending == 3
        assert [r.message for r in caplog.records if r.getMessage() == "worker waits: memory is nearly full"] == [
            "worker waits: memory is nearly full",
        ]
    release.set()
    await _wait_until(lambda: all(db.jobs[id_]["status"] == "DONE" for id_ in ids))
    box.stop()
    await asyncio.wait_for(run_task, 2)


@pytest.mark.asyncio
async def test_five_jobs_run_at_once_when_memory_is_not_tight(monkeypatch):
    monkeypatch.setattr("app.queue.reader.memory_tight", lambda: False)
    _redis, db, ids, started, release, box = await _five_held_chats()
    run_task = asyncio.create_task(box.run_forever())
    await _wait_until(lambda: len(started) == 5)
    assert len(started) == 5
    release.set()
    await _wait_until(lambda: all(db.jobs[id_]["status"] == "DONE" for id_ in ids))
    box.stop()
    await asyncio.wait_for(run_task, 2)
