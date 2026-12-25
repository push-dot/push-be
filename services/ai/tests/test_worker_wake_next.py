from __future__ import annotations

import asyncio
import time
from datetime import UTC, datetime
from uuid import UUID, uuid4

from app.queue.streams import Message, StreamQueue
from app.queue.worker import JobContext, Worker
from tests.queue_redis import GroupCheckedRedis as FakeRedis

NOW = datetime(2026, 10, 22, 12, 0, tzinfo=UTC)
FIRST = UUID("11111111-1111-4111-8111-111111111111")
SECOND = UUID("22222222-2222-4222-8222-222222222222")
USER = UUID("33333333-3333-4333-8333-333333333333")
CONV = UUID("44444444-4444-4444-8444-444444444444")


class WakeJobs:
    def __init__(self):
        self.jobs = {}
        self.events = {}
        self.next_calls = []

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
        return {
            "status": job["status"],
            "attempts": job["attempts"],
            "max_attempts": job["max_attempts"],
            "queue": job["queue"],
        }

    async def fail_final(self, job_id, error, now):
        self.jobs[job_id]["status"] = "FAILED"

    async def release_claim(self, job_id, now):
        job = self.jobs[job_id]
        if job["status"] == "RUNNING":
            job["status"] = "QUEUED"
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
        return "RUNNING"

    async def cancel(self, job_id, now):
        if self.jobs[job_id]["status"] in ("QUEUED", "RETRY", "RUNNING"):
            self.jobs[job_id]["status"] = "CANCELLED"

    async def next_conversation_job(self, conversation_id, exclude_id, now):
        self.next_calls.append((conversation_id, exclude_id))
        candidates = [
            job
            for job in self.jobs.values()
            if job.get("conversation_id") == conversation_id
            and job["id"] != exclude_id
            and job["status"] in ("QUEUED", "RETRY")
        ]
        if not candidates:
            return None
        job = sorted(candidates, key=lambda row: (row.get("created_at") or now, str(row["id"])))[0]
        if job.get("run_after") is not None and job["run_after"] > now:
            job["run_after"] = now
        return {"id": job["id"], "queue": job["queue"]}


def queued(id_, conversation_id=CONV, user_id=USER, created_at=NOW):
    return {
        "id": id_,
        "type": "chat",
        "queue": "q:chat",
        "status": "QUEUED",
        "user_id": user_id,
        "company_id": None,
        "conversation_id": conversation_id,
        "attempts": 0,
        "max_attempts": 4,
        "payload": {},
        "heartbeat_at": None,
        "created_at": created_at,
        "run_after": created_at,
    }


def make_worker(redis, db, handlers, **kwargs):
    return Worker(
        StreamQueue(redis),
        db,
        "ai",
        "worker-a",
        ["q:chat:priority", "q:chat", "q:document"],
        handlers,
        1,
        now=lambda: NOW,
        **kwargs,
    )


async def read_one(box, job_id):
    messages = await box.next_messages()
    assert len(messages) == 1
    assert messages[0].job_id == job_id
    return messages[0]


async def test_next_message_wakes_as_soon_as_the_conversation_lock_is_released():
    redis = FakeRedis(decode_responses=True)
    db = WakeJobs()
    db.jobs[FIRST] = queued(FIRST)
    db.jobs[SECOND] = queued(SECOND, created_at=NOW.replace(microsecond=1))
    started = asyncio.Event()
    release = asyncio.Event()
    calls = []

    async def slow(ctx: JobContext):
        calls.append(ctx.job["id"])
        started.set()
        await release.wait()
        return {"messageId": str(ctx.job["id"])}

    async def second(ctx: JobContext):
        calls.append(ctx.job["id"])
        return {"messageId": str(ctx.job["id"])}

    box = make_worker(redis, db, {"chat": slow})
    await box.queue.add("q:chat", FIRST)
    first_msg = await read_one(box, FIRST)
    first = asyncio.create_task(box.process(first_msg))
    await started.wait()

    box.handlers["chat"] = second
    delayed = await box.process(Message("q:chat", "0-2", SECOND))
    assert delayed == "delayed"
    score = await redis.zscore("q:delayed", f"q:chat|{SECOND}")
    assert score is not None and 2.0 <= score - NOW.timestamp() <= 5.0

    began = time.monotonic()
    release.set()
    assert await first == "done"
    second_msg = await asyncio.wait_for(read_one(box, SECOND), 1)
    assert await box.process(second_msg) == "done"
    assert time.monotonic() - began < 1.0
    assert calls == [FIRST, SECOND]
    assert db.jobs[FIRST]["status"] == "DONE"
    assert db.jobs[SECOND]["status"] == "DONE"


async def test_lock_busy_delay_stays_within_two_to_five_seconds():
    redis = FakeRedis(decode_responses=True)
    db = WakeJobs()
    box = make_worker(redis, db, {"chat": lambda ctx: None})
    await redis.set(f"lock:conversation:{CONV}", "someone-else")
    for _ in range(20):
        job_id = uuid4()
        db.jobs[job_id] = queued(job_id)
        result = await box.process(Message("q:chat", f"0-{job_id}", job_id))
        assert result == "delayed"
        score = await redis.zscore("q:delayed", f"q:chat|{job_id}")
        assert score is not None
        assert 2.0 <= score - NOW.timestamp() <= 5.0


async def test_lost_turn_does_not_wake_the_next_job():
    redis = FakeRedis(decode_responses=True)
    db = WakeJobs()
    db.jobs[FIRST] = queued(FIRST)
    db.jobs[SECOND] = queued(SECOND, created_at=NOW.replace(microsecond=1))

    async def slow(ctx: JobContext):
        await redis.set(f"lock:conversation:{CONV}", "someone-else")
        await asyncio.sleep(5)
        return {"messageId": "m"}

    box = make_worker(redis, db, {"chat": slow}, beat_s=0.01, lock_ttl=120)
    await box.queue.add("q:chat", FIRST)
    result = await asyncio.wait_for(box.process(await read_one(box, FIRST)), 1)
    assert result == "lost"
    assert db.next_calls == []
    assert str(SECOND) not in await box.queue.live_job_ids("q:chat", "ai")


async def test_a_notify_job_wakes_the_chat_turn_that_waited_for_it():
    redis = FakeRedis(decode_responses=True)
    db = WakeJobs()
    db.jobs[FIRST] = {**queued(FIRST), "type": "notify", "queue": "q:notify"}
    db.jobs[SECOND] = queued(SECOND, created_at=NOW.replace(microsecond=1))
    chat = make_worker(redis, db, {})

    async def push(ctx: JobContext):
        # The user's next message arrives while the push for the last reply goes out.
        await chat.queue.add("q:chat", SECOND)
        assert await chat.process(await read_one(chat, SECOND)) == "delayed"
        return {}

    notify = Worker(
        StreamQueue(redis), db, "notify", "worker-n", ["q:notify"], {"notify": push}, 1,
        now=lambda: NOW)
    await notify.queue.add("q:notify", FIRST)
    assert await notify.process(await read_one(notify, FIRST)) == "done"
    await read_one(chat, SECOND)


async def test_waking_a_job_whose_message_is_not_acked_yet_keeps_its_delay():
    redis = FakeRedis(decode_responses=True)
    box = make_worker(redis, WakeJobs(), {})
    await box.queue.add("q:chat", SECOND)
    await read_one(box, SECOND)
    await box.queue.delay("q:chat", SECOND, NOW)
    assert await box.queue.wake("q:chat", SECOND, "ai") is False
    assert await box.queue.promote_due(NOW) == 1
