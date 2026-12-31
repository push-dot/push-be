"""Worker shutdown must drain in-flight bookkeeping before the database pool closes."""

from __future__ import annotations

import asyncio
import contextlib
import logging
import os
import runpy
import signal
from types import SimpleNamespace

import pytest

from app.db import is_pool_closed_error
from app.queue.worker import JobContext
from tests.queue_redis import GroupCheckedRedis as FakeRedis
from tests.test_queue_worker import FIRST, MemoryJobs, queued, worker


class InterfaceError(Exception):
    pass


def test_is_pool_closed_error_matches_asyncpg_message():
    assert is_pool_closed_error(InterfaceError("pool is closed"))
    assert not is_pool_closed_error(ValueError("pool is closed"))


@pytest.mark.asyncio
async def test_shutdown_cancel_path_releases_claim_before_handler_returns():
    redis = FakeRedis(decode_responses=True)
    db = MemoryJobs()
    db.jobs[FIRST] = queued(FIRST)
    started = asyncio.Event()
    released = asyncio.Event()

    original = db.release_claim

    async def release_claim(job_id, now):
        await original(job_id, now)
        released.set()

    db.release_claim = release_claim

    async def forever(_ctx: JobContext):
        started.set()
        await asyncio.sleep(3600)

    box = worker(redis, db, {"chat": forever}, drain_s=0.05, block_ms=10)
    await box.queue.add("q:chat", FIRST)
    run = asyncio.create_task(box.run_forever())
    await started.wait()
    assert db.jobs[FIRST]["status"] == "RUNNING"
    box.stop()
    await asyncio.wait_for(run, 2)
    await asyncio.wait_for(released.wait(), 2)
    assert db.jobs[FIRST]["status"] == "QUEUED"


@pytest.mark.asyncio
async def test_shutdown_completing_job_settles_before_run_forever_exits():
    redis = FakeRedis(decode_responses=True)
    db = MemoryJobs()
    db.jobs[FIRST] = queued(FIRST)
    settle_log: list = []

    async def quick(_ctx: JobContext):
        await asyncio.sleep(0.05)
        return {"ok": True}

    async def settle(_db, job_id):
        settle_log.append(job_id)

    box = worker(
        redis,
        db,
        {"chat": quick},
        drain_s=2,
        block_ms=10,
        settle=settle,
    )
    await box.queue.add("q:chat", FIRST)
    run = asyncio.create_task(box.run_forever())
    await asyncio.sleep(0.02)
    box.stop()
    await asyncio.wait_for(run, 3)
    assert settle_log == [FIRST]
    assert db.jobs[FIRST]["status"] == "DONE"


@pytest.mark.asyncio
async def test_ai_worker_closes_pool_after_worker_exits(monkeypatch):
    import app.workers.ai_worker_main as main
    import push_bot.main as bot_main

    order: list[str] = []

    class Pool:
        def __init__(self):
            self.closed = False

        def acquire(self):
            return contextlib.nullcontext(object())

        async def close(self):
            order.append("pool")
            self.closed = True

    class ExitStack:
        def __init__(self, pool: Pool):
            self._pool = pool

        async def aclose(self):
            await self._pool.close()

    pool = Pool()
    svc = type("Svc", (), {"jobs": object()})()
    state = type(
        "State",
        (),
        {
            "deps": type("Deps", (), {"conversations": svc})(),
            "db": type("DB", (), {"pool": pool, "q": lambda: None})(),
            "exit_stack": ExitStack(pool),
        },
    )()
    fake_app = type("App", (), {"state": state})()

    class TrackingWorker:
        def __init__(self, *args, **kwargs):
            self.kwargs = kwargs

        async def run_forever(self):
            order.append("worker")
            await asyncio.sleep(0)

        def stop(self):
            order.append("stop")

    async def ensure_ready(app):
        assert app is fake_app

    async def build_chat(_svc):
        order.append("build_chat")

    import app.main as app_main

    monkeypatch.setattr(bot_main, "app", fake_app)
    monkeypatch.setattr(app_main, "ensure_ready", ensure_ready)
    monkeypatch.setattr(main, "build_chat", build_chat)
    import app.queue.worker as worker_mod

    monkeypatch.setattr(worker_mod, "Worker", TrackingWorker)

    class FakeRedis:
        def __init__(self, *a, **k):
            pass

        @classmethod
        def from_url(cls, *a, **k):
            return cls()

        async def aclose(self):
            order.append("redis")

    import redis.asyncio as redis_mod

    monkeypatch.setattr(redis_mod, "Redis", FakeRedis)
    monkeypatch.setenv("REDIS_URL", "redis://fake/0")
    monkeypatch.delenv("SERVE_API", raising=False)

    await main.run(
        fake_app,
        queues=["q:chat"],
        handlers=lambda deps, q: {"chat": object()},
        group="ai",
        consumer="worker",
    )
    assert order.index("worker") < order.index("pool")
    assert order.index("stop") <= order.index("pool")
    assert pool.closed
    assert order[-1] == "redis"


@pytest.mark.asyncio
async def test_serve_api_uses_lifespan_off(monkeypatch):
    import app.workers.ai_worker_main as main

    configs = []

    class Server:
        def __init__(self, config):
            configs.append(config)

        async def serve(self):
            return None

    uvicorn = pytest.importorskip("uvicorn")
    monkeypatch.setattr(uvicorn, "Server", Server)
    worker = type("W", (), {"stop": lambda self: None})()
    await main.serve_api(object(), worker)
    assert configs[0].lifespan == "off"
    assert configs[0].timeout_graceful_shutdown == 20


@pytest.mark.asyncio
async def test_fail_path_logs_original_error_when_pool_closed(caplog):
    redis = FakeRedis(decode_responses=True)
    db = MemoryJobs()
    db.jobs[FIRST] = queued(FIRST)

    async def boom(_ctx: JobContext):
        raise ValueError("original boom")

    async def fail(_job_id, _error, _now):
        raise InterfaceError("pool is closed")

    db.fail = fail
    box = worker(redis, db, {"chat": boom})
    await box.queue.add("q:chat", FIRST)
    (msg,) = await box.next_messages()
    with caplog.at_level(logging.ERROR, logger="app.queue.worker"):
        outcome = await box.process(msg)
    assert outcome == "failed"
    assert "original error: ValueError" in caplog.text
    assert "pool is closed" in caplog.text


@pytest.mark.asyncio
async def test_fail_path_still_raises_unexpected_db_errors():
    redis = FakeRedis(decode_responses=True)
    db = MemoryJobs()
    db.jobs[FIRST] = queued(FIRST)

    async def boom(_ctx: JobContext):
        raise ValueError("original boom")

    async def fail(_job_id, _error, _now):
        raise RuntimeError("db down")

    db.fail = fail
    box = worker(redis, db, {"chat": boom})
    await box.queue.add("q:chat", FIRST)
    (msg,) = await box.next_messages()
    with pytest.raises(RuntimeError, match="db down"):
        await box.process(msg)


@pytest.mark.asyncio
async def test_settle_pool_closed_still_finishes_and_acks(caplog):
    redis = FakeRedis(decode_responses=True)
    db = MemoryJobs()
    db.jobs[FIRST] = queued(FIRST)

    async def quick(_ctx: JobContext):
        return {"ok": True}

    async def settle(_db, _job_id):
        raise InterfaceError("pool is closed")

    box = worker(redis, db, {"chat": quick}, settle=settle)
    await box.queue.add("q:chat", FIRST)
    (msg,) = await box.next_messages()
    with caplog.at_level(logging.WARNING, logger="app.queue.worker"):
        outcome = await box.process(msg)
    assert outcome == "done"
    assert db.jobs[FIRST]["status"] == "DONE"
    assert "pool closed" in caplog.text
    pending = await redis.xpending("q:chat", "ai")
    assert pending["pending"] == 0


@pytest.mark.asyncio
async def test_settle_unexpected_error_still_fails_the_job():
    redis = FakeRedis(decode_responses=True)
    db = MemoryJobs()
    db.jobs[FIRST] = queued(FIRST)

    async def quick(_ctx: JobContext):
        return {"ok": True}

    async def settle(_db, _job_id):
        raise RuntimeError("db down")

    box = worker(redis, db, {"chat": quick}, settle=settle)
    await box.queue.add("q:chat", FIRST)
    (msg,) = await box.next_messages()
    outcome = await box.process(msg)
    # Existing behavior: the job already finished, so the failed settle is treated as lost.
    assert outcome == "lost"
    assert db.jobs[FIRST]["status"] == "DONE"


def test_push_bot_runs_under_uvloop_and_stops_on_sigterm(monkeypatch):
    uvloop = pytest.importorskip("uvloop")
    import app.main as app_main
    import app.queue.worker as worker_mod
    import app.workers.ai_worker_main as main
    import push_bot.main as bot_main

    seen: list = []

    class SignalledWorker:
        def __init__(self, *args, **kwargs):
            self.stopped = asyncio.Event()
            self.group, self.consumer, self.queues = "ai", "w", []

        async def run_forever(self):
            seen.append(type(asyncio.get_running_loop()))
            os.kill(os.getpid(), signal.SIGTERM)
            await asyncio.wait_for(self.stopped.wait(), 2)
            seen.append("stopped")

        def stop(self):
            self.stopped.set()

    async def nothing(*_args):
        return None

    state = SimpleNamespace(
        deps=SimpleNamespace(conversations=SimpleNamespace(jobs=object()), documents=object()),
        db=SimpleNamespace(pool=object(), q=lambda: None),
    )
    monkeypatch.setattr(bot_main, "app", SimpleNamespace(state=state))
    monkeypatch.setattr(app_main, "ensure_ready", nothing)
    monkeypatch.setattr(app_main, "_shutdown", nothing)
    monkeypatch.setattr(main, "build_chat", nothing)
    monkeypatch.setattr(main, "quiet_gc", lambda: None)
    monkeypatch.setattr(worker_mod, "Worker", SignalledWorker)
    monkeypatch.setenv("REDIS_URL", "redis://127.0.0.1:1/0")  # never connected to
    monkeypatch.delenv("SERVE_API", raising=False)
    monkeypatch.setattr("app.harness.personal.conversation_memory.save_missed_forever", nothing)

    runpy.run_module("push_bot.worker", run_name="__main__")

    assert seen == [uvloop.Loop, "stopped"]
