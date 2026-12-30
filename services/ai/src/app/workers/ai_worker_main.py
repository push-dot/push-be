"""The queue worker both services run: each passes the streams it reads and the job types it handles."""

from __future__ import annotations

import asyncio
import contextlib
import gc
import os
import socket
from collections.abc import Awaitable, Callable, Coroutine
from typing import TYPE_CHECKING, Any
from uuid import UUID

if TYPE_CHECKING:
    from fastapi import FastAPI

    from app.domain.services.conversation import ConversationService
    from app.queue.worker import JobContext, Worker


async def build_chat(svc: ConversationService) -> None:
    from app.harness.jobs import run_queue_turn
    from app.workers.handlers.chat import configure_harness

    async def cancelled(job_id: UUID | str) -> bool:
        return await svc.jobs.worker_status(job_id) == "CANCELLED"

    configure_harness(lambda ctx: run_queue_turn(svc, ctx, cancelled))


def quiet_gc() -> None:
    # What lives as long as the process is not looked at again.
    # The collector must run often, because the clean-up is short only while little garbage waits.
    gc.collect()
    gc.freeze()
    gc.set_threshold(10_000, 10, 5)


async def serve_api(app: FastAPI, worker: Worker) -> None:
    import uvicorn

    # Resources are opened in run() via ensure_ready and closed after the worker drains.
    server = uvicorn.Server(uvicorn.Config(
        app,
        host="0.0.0.0",
        port=int(os.environ.get("PORT", "8080")),
        log_level="info",
        lifespan="off",
        access_log=False,  # RequestIDMiddleware logs each request, with tokens in the path masked
        # Leave room for the worker's drain_s (8s) inside the compose 30s stop grace.
        timeout_graceful_shutdown=20,
    ))
    try:
        await server.serve()
    finally:
        worker.stop()


async def run(app: FastAPI, *, queues: list[str], handlers: Callable[..., dict[str, Callable[[JobContext], Awaitable[Any]]]], group: str, consumer: str, fair_queue: str | None = None, beside: Callable[[Any], Coroutine[Any, Any, Any]] | None = None) -> None:
    """`handlers(deps, query)` maps this service's job types to their handlers. `group` and `consumer`
    are the defaults QUEUE_GROUP and QUEUE_CONSUMER override. `beside(db)` runs for as long as the worker."""
    import logging

    logging.basicConfig(level=logging.INFO, format="%(message)s")
    from redis.asyncio import Redis

    from app.clock import utcnow
    from app.framework.tasks import spawn
    from app.infrastructure.store_chat_jobs import QueueJobs
    from app.main import _shutdown, ensure_ready
    from app.queue.circuit import ProviderCircuit, managed_probe
    from app.queue.credits import release_job, settle_job
    from app.queue.streams import StreamQueue
    from app.queue.worker import REDIS_SOCKET_TIMEOUT_S, Worker
    from app.workers.shutdown import stop_on_signals
    from app.workers.warm_start import warm_start

    await ensure_ready(app)
    svc = app.state.deps.conversations
    await build_chat(svc)
    await warm_start(svc)
    quiet_gc()
    concurrency = int(os.environ.get("QUEUE_CONCURRENCY", "4"))
    redis = Redis.from_url(
        os.environ["REDIS_URL"],
        decode_responses=True,
        socket_timeout=REDIS_SOCKET_TIMEOUT_S,
        socket_connect_timeout=5,
        max_connections=max(100, 3 * concurrency),
    )
    pool = app.state.db.pool

    async def settle(_db: object, job_id: UUID | str) -> None:
        async with pool.acquire() as conn:
            await settle_job(conn, job_id, utcnow())

    async def release(_db: object, job_id: UUID | str) -> None:
        async with pool.acquire() as conn:
            await release_job(conn, job_id, utcnow())

    stream = StreamQueue(redis)
    worker = Worker(
        stream,
        QueueJobs(svc.jobs),
        os.environ.get("QUEUE_GROUP", group),
        # A deploy runs two containers at once: the host name keeps their names apart.
        f"{os.environ.get('QUEUE_CONSUMER', consumer)}-{socket.gethostname()}",
        queues,
        handlers(app.state.deps, app.state.db.q),
        concurrency,
        fair_queue=fair_queue,
        beside_slots=max(2, concurrency // 4),
        settle=settle,
        release=release,
        circuit=ProviderCircuit(redis, db=app.state.db),
        probe=managed_probe(getattr(app.state.deps, "config", None)),
    )
    stop_on_signals(worker.stop)
    runs = [worker.run_forever()]
    side = None if beside is None else spawn(beside(app.state.db), name="worker.beside")
    if os.environ.get("SERVE_API") == "1":
        runs.append(serve_api(app, worker))
    try:
        await asyncio.gather(*runs)
    finally:
        worker.stop()
        if side is not None:
            side.cancel()
        with contextlib.suppress(Exception):  # claim_stale takes over
            await stream.leave(worker.group, worker.consumer, worker.queues)
        await _shutdown(app)
        await redis.aclose()
