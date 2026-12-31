from __future__ import annotations

import asyncio
import json
import logging
import random
import time
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from datetime import datetime, timedelta
from typing import TYPE_CHECKING, Any, cast
from uuid import UUID

from app.clock import utcnow
from app.domain.errors import DomainError, missing_provider_key
from app.framework.provider_failure import provider_error_should_not_retry
from app.framework.tasks import MEMORY_SAVE, running, spawn
from app.framework.trace import bind_trace_id, current_trace_id
from app.framework.turn_times import begin as begin_turn_times
from app.framework.turn_times import mark
from app.observability import get_datadog_trace_context, trace_span
from app.queue.backoff import backoff_seconds, retry_delay
from app.queue.circuit import ProviderCircuit
from app.queue.config import QUEUE_GROUPS, TURN_QUEUES, job_deadlines
from app.queue.done_notices import _TURN
from app.queue.fairness import refresh_slot, release_slot, try_slot
from app.queue.job_ends import JobEnds, provider_error
from app.queue.job_report import report_job
from app.queue.load_log import load_loop
from app.queue.locks import LockBusy, job_lock
from app.queue.provider_hold import ProviderHold
from app.queue.reader import Reader
from app.queue.streams import Message, StreamQueue

if TYPE_CHECKING:
    from app.harness.core_client import CoreClient
    from app.infrastructure.store_chat_jobs import QueueJobs

logger = logging.getLogger(__name__)

LOG_FIELDS = ("docIds", "promptHash", "tokensIn", "tokensOut")
LOCK_BUSY_MIN_S = 2.0
LOCK_BUSY_MAX_S = 5.0
REDIS_SOCKET_TIMEOUT_S = 10


type Renew = Callable[[], Awaitable[object]]


class JobCancelled(Exception):
    pass


class JobFailed(Exception):
    def __init__(self, error: dict[str, Any]) -> None:
        super().__init__(error.get("message", ""))
        self.error = error


class JobContext:
    def __init__(self, job: dict[str, Any], heartbeat: Callable[[], Awaitable[None]], emit: Callable[[str, dict[str, Any]], Awaitable[None]], log: dict[str, Any] | None = None) -> None:
        self.job = job
        self.heartbeat = heartbeat
        self.emit = emit
        self.log = {} if log is None else log


class Worker(Reader, ProviderHold):
    def __init__(
        self,
        queue: StreamQueue,
        db: QueueJobs,
        group: str,
        consumer: str,
        queues: list[str],
        handlers: dict[str, Callable[[JobContext], Awaitable[Any]]],
        concurrency: int,
        *,
        now: Callable[[], datetime] | None = None,
        user_slots: int = 4,
        company_slots: int = 8,
        lock_ttl: int = 120,
        beat_s: float = 30,
        drain_s: float = 8,
        block_ms: int = 1000,
        min_idle_ms: int = 120_000,
        settle: Callable[..., Awaitable[object]] | None = None,
        release: Callable[..., Awaitable[object]] | None = None,
        core: CoreClient | None = None,
        fair_queue: str | None = None,
        fair_every: int = 3,
        circuit: ProviderCircuit | None = None,
        probe: Callable[[str], Awaitable[bool]] | None = None,
        beside_slots: int | None = None,
    ):
        self.queue = queue
        self.db = db
        self.group = group
        self.consumer = consumer
        self.queues = list(queues)
        self.handlers = handlers
        self.concurrency = concurrency
        self.now = now or utcnow
        self.user_slots = user_slots
        self.company_slots = company_slots
        self.lock_ttl = lock_ttl
        self.beat_s = beat_s
        self.drain_s = drain_s
        self.block_ms = block_ms
        self.min_idle_ms = min_idle_ms
        self.settle = settle or _noop
        self.release = release or _noop
        self.fair_queue = fair_queue
        self.fair_every = fair_every
        self.circuit = circuit if circuit is not None else ProviderCircuit(queue.redis)
        self.probe = probe
        self.beside_slots = beside_slots
        self.ends = JobEnds(db, queue, group, self.release, self.settle, core, self.now)
        self._passed = 0
        self._running = 0
        self._beside = 0
        self._jobs: set[asyncio.Task[Any]] = set()
        self._stop = asyncio.Event()
        self._job_done = asyncio.Event()
        self._care_at = 0.0
        self._care = None

    async def run_forever(self) -> None:
        reader = spawn(self._loop(), name="worker.loop")
        load = spawn(load_loop(lambda: self._running), name="worker.load")
        try:
            await self._stop.wait()
            clock = asyncio.get_running_loop().time
            until = clock() + self.drain_s
            # The reader and its care pass end within block_ms. Jobs already started get the rest of the same drain.
            await asyncio.wait({task for task in (reader, self._care) if task is not None}, timeout=self.drain_s)
            if self._jobs:
                await asyncio.wait(set(self._jobs), timeout=max(0.0, until - clock()))
            if saves := running(MEMORY_SAVE):
                await asyncio.wait(saves, timeout=max(0.0, until - clock()))
        finally:
            reader.cancel()
            load.cancel()
            if self._care is not None:
                self._care.cancel()
            await asyncio.gather(*(task for task in (reader, self._care) if task is not None), return_exceptions=True)
            for task in list(self._jobs):
                task.cancel()
            await asyncio.gather(*list(self._jobs), load, return_exceptions=True)

    def stop(self) -> None:
        self._stop.set()
        self._job_done.set()

    async def process(self, msg: Message) -> str:
        now = self.now()
        begin_turn_times()
        job = await self.db.claim(msg.job_id, now)
        mark("claimed")
        if job is None:
            await self._release_cancelled(msg.job_id)
            await self.queue.ack(msg.queue, self.group, msg.id)
            return "skip"
        home = self._home(job, msg)
        if home is not None:
            # The row first: if the add is lost, the dispatcher rehydrates the job from its new queue.
            await self.db.forward(job["id"], home, now)
            await self.queue.add(home, job["id"])
            await self.queue.ack(msg.queue, self.group, msg.id)
            logger.info(json.dumps({"jobId": str(job["id"]), "type": job["type"], "step": "forwarded", "queue": home}))
            return "forwarded"
        started = time.perf_counter()
        log: dict[str, Any] = {}
        lost = asyncio.Event()
        with bind_trace_id(str(job["id"])), trace_span(
            f"queue.job/{job['type']}",
            {"queue.job.id": str(job["id"]), "queue.job.type": job["type"]},
        ):
            try:
                async with self._lock(job) as renew_lock:
                    outcome = await self._run(job, msg, log, renew_lock, lost)
            except LockBusy:
                await self._delay(
                    job, msg, self.now(),
                    delay_s=random.uniform(LOCK_BUSY_MIN_S, LOCK_BUSY_MAX_S))
                outcome = "delayed"
            else:
                if outcome == "lost":
                    await self._release_cancelled(job["id"])
                if outcome != "delayed" and not lost.is_set():
                    await self._wake_next(job)
            logger.info(json.dumps({
                "jobId": str(job["id"]),
                "type": job["type"],
                "step": outcome,
                "trace_id": current_trace_id(),
                **{key: log.get(key) for key in LOG_FIELDS},
                "latencyMs": int((time.perf_counter() - started) * 1000),
                **get_datadog_trace_context(),
            }, ensure_ascii=False))
        return outcome

    async def _release_cancelled(self, job_id: UUID) -> None:
        """The hold of a turn stopped before it ran, or while its first call was being booked, goes back at once
        instead of at the dispatcher's next reconcile."""
        if await self.db.status(job_id) == "CANCELLED":
            await self.release(self.db, job_id)

    def _home(self, job: dict[str, Any], msg: Message) -> str | None:
        """The other service's stream for a turn this worker has no handler for.

        Core routes employer turns to q:agent*; a core deployed before the split, or rolled back, still
        sends them to q:chat*, where push-bot's worker reads them.
        """
        if job["type"] in self.handlers:
            return None
        base = TURN_QUEUES.get(job["type"])
        if base is None:
            return None
        home = base + ":priority" if msg.queue.endswith(":priority") else base
        return None if home in self.queues else home

    async def _run(self, job: dict[str, Any], msg: Message, log: dict[str, Any], renew_lock: Renew,
                   lost: asyncio.Event) -> str:
        slots: list[str] = []
        member = str(job["id"])
        streamed = asyncio.Event()  # set before the generic except reads it, even if no emit ran
        held_beside = False
        try:
            if self.beside_slots is not None and self._counts_as_beside(job):
                if self._beside >= self.beside_slots:
                    await self._delay(
                        job, msg, self.now(),
                        delay_s=random.uniform(LOCK_BUSY_MIN_S, LOCK_BUSY_MAX_S))
                    return "delayed"
                self._beside += 1
                held_beside = True
            if not await self._open(job, msg, member, slots):
                return "delayed"

            async def heartbeat() -> None:
                await self.db.touch(job["id"], self.now())

            async def emit(kind: str, payload: dict[str, Any]) -> None:
                if kind == "token":
                    streamed.set()
                await self.db.emit(job["id"], kind, payload)

            context = JobContext(job, heartbeat, emit, log)
            step, result = await self._run_with_heartbeat(
                context, msg, renew_lock, lost, slots, streamed)
            return step or await self.ends.done(job, msg, result)
        except asyncio.CancelledError:
            # Shutdown: hand the job back; the un-acked message is reclaimed later.
            await _shield_bookkeeping(self.db.release_claim(job["id"], self.now()))
            raise
        except Exception as err:
            return await self._end_after_error(job, msg, err, streamed.is_set())
        finally:
            if held_beside:
                self._beside -= 1
            for scope in slots:
                await release_slot(self.queue.redis, scope, member)

    def _counts_as_beside(self, job: dict[str, Any]) -> bool:
        """True when this is not a person waiting for a chat answer."""
        payload = job.get("payload") or {}
        origin = payload.get("origin", "user_turn")
        return job.get("type") not in _TURN or origin != "user_turn" or "resume" in payload

    async def _open(self, job: dict[str, Any], msg: Message, member: str, slots: list[str]) -> bool:
        """Take the job's fairness slots, noting each in `slots`. False: it was put back to wait."""
        provider = self._provider_of(job)
        if (provider is not None and await self.circuit.is_open(provider)
                and not await self._waited_too_long(job)):
            await self._hold(job, msg)
            return False
        for scope, limit in self._slot_scopes(job):
            if not await try_slot(self.queue.redis, scope, limit, member, self.now().timestamp()):
                await self._delay(
                    job, msg, self.now(),
                    delay_s=random.uniform(LOCK_BUSY_MIN_S, LOCK_BUSY_MAX_S))
                return False
            slots.append(scope)
        mark("locked")
        return True

    async def _run_with_heartbeat(
        self, context: JobContext, msg: Message, renew_lock: Renew, lost: asyncio.Event,
        slots: list[str], streamed: asyncio.Event,
    ) -> tuple[str | None, Any]:
        """The handler's result, or the step the job ended with. The heartbeat beats while the handler runs."""
        job = context.job
        deadlines = job_deadlines()
        runner = asyncio.current_task()
        assert runner is not None  # _run always runs inside a task
        beat = spawn(self._beat(job, renew_lock, slots, str(job["id"]), lost, runner),
                     name="worker.heartbeat")
        self._running += 1
        try:
            try:
                async with asyncio.timeout(deadlines.get(job["type"], deadlines["chat"])):
                    result = await self.handlers[job["type"]](context)
            finally:
                # Before the end is written: the row then stops being RUNNING, and a beat would take that for a lost job.
                beat.cancel()
        except asyncio.CancelledError:
            if not lost.is_set():
                raise
            runner.uncancel()
            return await self.ends.lost(msg), None
        except JobCancelled:
            return await self.ends.cancelled(job, msg), None
        except JobFailed as err:
            if await self._hold_for_provider_failure(job, msg, err.error, told=streamed.is_set()):
                return "delayed", None
            return await self.ends.failed(job, msg, err.error), None
        except DomainError as err:
            report_job(logger, job, err)
            error = {"code": err.code, "message": err.message, "details": err.details}
            return await self.ends.fail_now(job, msg, error), None
        finally:
            self._running -= 1
        return None, result

    async def _end_after_error(self, job: dict[str, Any], msg: Message, err: Exception, streamed: bool) -> str:
        """An error no end above names: the provider's refusal, a missing key, or one worth a retry."""
        if provider_error_should_not_retry(err):
            error = provider_error(job, err)
            if await self._hold_for_provider_failure(job, msg, error):
                return "delayed"
            return await self.ends.fail_now(job, msg, error)
        if missing_provider_key(err):
            report_job(logger, job, err)
            return await self.ends.fail_now(job, msg, {
                "code": "NOT_CONFIGURED",
                "message": "managed AI is not configured",
                "details": None,
            })
        if streamed:
            # Reply text already reached the user; running the turn again would repeat it.
            report_job(logger, job, err)
            return await self.ends.fail_now(job, msg, {
                "code": "TURN_INTERRUPTED",
                "message": "the reply stopped partway; send the message again",
                "details": None,
            })
        delay = retry_delay(
            err, int(job.get("attempts") or 0) + 1, str(job.get("type") or "chat"))
        if delay is None:
            report_job(logger, job, err)
            return await self.ends.fail_now(job, msg, {
                "code": "RATE_LIMITED",
                "message": "the AI provider is busy; try again in a few minutes",
                "details": None,
            })
        return await self.ends.retry(job, msg, err, delay)

    def _slot_scopes(self, job: dict[str, Any]) -> list[tuple[str, int]]:
        scopes = [(f"slots:user:{job['user_id']}", self.user_slots)]
        if job.get("company_id"):
            scopes.append((f"slots:company:{job['company_id']}", self.company_slots))
        return scopes

    async def _beat(self, job: dict[str, Any], renew_lock: Renew, slots: list[str], member: str, lost: asyncio.Event,
            runner: asyncio.Task[Any]) -> None:
        """Keep the job, its conversation lock and its fairness slots alive while it runs.

        Stops the turn when the job row or the lock is gone, or after two failed beats in a row.
        """
        errors = 0
        while True:
            await asyncio.sleep(self.beat_s)
            try:
                now = self.now()
                owned = await self.db.touch(job["id"], now) is not False
                owned = owned and await renew_lock() is not False
                for scope in slots:
                    await refresh_slot(self.queue.redis, scope, member, now.timestamp())
                errors = 0
            except Exception:
                errors += 1
                logger.warning("heartbeat failed for job %s", job["id"], exc_info=True)
                owned = errors < 2
            if not owned:
                logger.warning("job %s lost its lease; stopping the turn", job["id"])
                lost.set()
                runner.cancel()
                return

    async def _delay(self, job: dict[str, Any], msg: Message, now: datetime, delay_s: float | None = None) -> None:
        await self.db.release_claim(job["id"], now)
        when = now + timedelta(seconds=backoff_seconds(1) if delay_s is None else delay_s)
        await self.queue.delay(job["queue"], job["id"], when)
        await self.queue.ack(msg.queue, self.group, msg.id)

    async def _wake_next(self, job: dict[str, Any]) -> None:
        """After a normal unlock, put this conversation's oldest waiting job on the stream now."""
        conversation_id = job.get("conversation_id")
        if not conversation_id:
            return
        find_next = getattr(self.db, "next_conversation_job", None)
        if find_next is None:
            return
        try:
            nxt = await find_next(conversation_id, job["id"], self.now())
            if nxt is None:
                return
            wake = getattr(self.queue, "wake", None)
            if wake is not None:
                await wake(nxt["queue"], nxt["id"], QUEUE_GROUPS.get(nxt["queue"], self.group))
            else:
                await self.queue.add(nxt["queue"], nxt["id"])
        except Exception:
            logger.warning("next job wake failed for job %s", job.get("id"), exc_info=True)

    @asynccontextmanager
    async def _lock(self, job: dict[str, Any]) -> AsyncIterator[Renew]:
        conversation_id = job.get("conversation_id")
        if not conversation_id:
            yield _noop
            return
        async with job_lock(self.queue.redis, f"lock:conversation:{conversation_id}", self.lock_ttl) as renew:
            yield renew


async def _noop(*_args: object, **_kwargs: object) -> None:
    return None


async def _shield_bookkeeping(coro: Awaitable[object]) -> None:
    """Let claim release / settle finish even when the job task is cancelled."""
    task = spawn(cast("Any", coro), name="worker.shield_bookkeeping")
    try:
        await asyncio.shield(task)
    except asyncio.CancelledError:
        await task
        raise
