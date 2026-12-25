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

from redis.exceptions import ConnectionError as RedisConnectionError
from redis.exceptions import TimeoutError as RedisTimeoutError

from app.clock import utcnow
from app.domain.errors import DomainError, missing_provider_key
from app.framework.provider_failure import (
    AUTH,
    CREDIT,
    provider_error_should_not_retry,
)
from app.framework.tasks import MEMORY_SAVE, running, spawn
from app.framework.trace import bind_trace_id, current_trace_id
from app.framework.turn_times import begin as begin_turn_times
from app.framework.turn_times import mark
from app.observability import get_datadog_trace_context, trace_span
from app.queue.backoff import backoff_seconds, retry_delay
from app.queue.circuit import HOLD_DELAY_S, ProviderCircuit
from app.queue.config import QUEUE_GROUPS, TURN_QUEUES, job_deadlines
from app.queue.done_notices import _TURN
from app.queue.fairness import refresh_slot, release_slot, try_slot
from app.queue.job_ends import JobEnds, provider_error
from app.queue.load_log import load_loop
from app.queue.locks import LockBusy, job_lock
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


class Worker:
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
        self.ends = JobEnds(db, queue, group, self.release, self.settle, core, self.now)
        self._passed = 0
        self._running = 0
        self._stop = asyncio.Event()

    async def run_forever(self) -> None:
        tasks = [spawn(self._loop(), name="worker.loop") for _ in range(self.concurrency)]
        load = spawn(load_loop(lambda: self._running), name="worker.load")
        try:
            await self._stop.wait()
            clock = asyncio.get_running_loop().time
            until = clock() + self.drain_s
            # Loops finish the job in hand; whatever outlives the drain is cancelled
            # and released back to the queue by _run.
            await asyncio.wait(tasks, timeout=self.drain_s)
            # Turns that ended may still be saving: they get what is left of the same time.
            if saves := running(MEMORY_SAVE):
                await asyncio.wait(saves, timeout=max(0, until - clock()))
        finally:
            for task in [*tasks, load]:
                task.cancel()
            await asyncio.gather(*tasks, load, return_exceptions=True)

    def stop(self) -> None:
        self._stop.set()

    async def _probe_circuit(self) -> None:
        if self.probe is None:
            return
        try:
            await self.circuit.probe_open(self.probe, self.now())
        except Exception:
            logger.warning("provider circuit probe pass failed", exc_info=True)

    @staticmethod
    def _provider_of(job: dict[str, Any]) -> str | None:
        # Notify jobs must never be held behind an AI provider circuit.
        if job.get("type") not in {"chat", "employer_ai", "document", "fit", "ingest"}:
            return None
        ai = (job.get("payload") or {}).get("ai") or {}
        return str(ai.get("provider") or "OPENAI")

    async def _hold(self, job: dict[str, Any], msg: Message) -> None:
        """B-28: keep the job QUEUED and retry it after the probe interval."""
        now = self.now()
        when = now + timedelta(seconds=HOLD_DELAY_S)
        await self.circuit.mark_held(job["id"], now)
        hold = getattr(self.db, "hold", None)
        if hold is not None:
            await hold(job["id"], when, now)
        else:
            await self.db.release_claim(job["id"], now)
        await self.queue.delay(job["queue"], job["id"], when)
        await self.queue.ack(msg.queue, self.group, msg.id)

    async def _waited_too_long(self, job: dict[str, Any]) -> bool:
        """Only a message a person sent stops waiting; background work waits for the probe."""
        payload = job.get("payload") or {}
        origin = payload.get("origin") or "user_turn"
        asked = origin == "user_turn" or bool(payload.get("resume"))
        return (job.get("type") in _TURN and asked
                and await self.circuit.waited_too_long(job["id"], self.now()))

    async def _hold_for_provider_failure(
        self, job: dict[str, Any], msg: Message, error: dict[str, Any], told: bool = False
    ) -> bool:
        details = error.get("details") or {}
        if details.get("cause") not in {AUTH, CREDIT}:
            return False
        ai = (job.get("payload") or {}).get("ai") or {}
        provider = str(details.get("provider") or ai.get("provider") or "OPENAI")
        opened = await self.circuit.record_failure(
            provider, self.now(), cause=cast("str", details.get("cause"))
        )
        # A user who already got the failure text gets no second answer: that job ends and gives its hold back.
        if told or (not opened and not await self.circuit.is_open(provider)):
            return False
        if await self._waited_too_long(job):
            return False
        await self._hold(job, msg)
        logger.warning(
            "provider circuit open; job held as QUEUED",
            extra={"job_id": str(job.get("id")), "provider": provider},
        )
        return True

    async def _loop(self) -> None:
        redis_failures = 0
        while not self._stop.is_set():
            try:
                await self._probe_circuit()
                await self.reclaim()
                for msg in await self.next_messages():
                    await self.process(msg)
                redis_failures = 0
            except asyncio.CancelledError:
                raise
            except (RedisTimeoutError, RedisConnectionError) as err:
                if self._stop.is_set():
                    return
                redis_failures += 1
                if redis_failures < 5:
                    logger.warning(
                        "redis unavailable in worker loop; backing off",
                        extra={"failures": redis_failures, "error": type(err).__name__},
                    )
                else:
                    logger.error(
                        "redis still failing in worker loop",
                        exc_info=True,
                        extra={"failures": redis_failures},
                    )
                await asyncio.sleep(min(2 ** (redis_failures - 1), 10))
            except Exception:
                if self._stop.is_set():
                    return
                # A Redis or DB blip must not end the loop for the life of the process.
                logger.exception("worker loop iteration failed")
                await asyncio.sleep(1)

    async def next_messages(self) -> list[Message]:
        paused = await self.queue.paused_set(self.queues)
        active = [queue for queue in self.queues if queue not in paused]
        for queue in self._read_order(active):
            found = await self.queue.read(self.group, self.consumer, [queue], 1, 0)
            if found:
                self._note(found[0].queue)
                return found
            if queue == self.fair_queue:
                self._passed = 0
        if self.block_ms <= 0:
            return []
        if not active:
            await asyncio.sleep(self.block_ms / 1000)
            return []
        # A multi-stream read can return one message per stream; all are ours now.
        found = await self.queue.read(self.group, self.consumer, active, 1, self.block_ms)
        for msg in found:
            self._note(msg.queue)
        return found

    def _read_order(self, active: list[str]) -> list[str]:
        # Strict priority starves the fair queue under steady chat load (fit waited 20-170s
        # for a 0.4s job), so after fair_every passes it is read first.
        if self.fair_queue in active and self._passed >= self.fair_every:
            return [self.fair_queue] + [queue for queue in active if queue != self.fair_queue]
        return active

    def _note(self, queue: str) -> None:
        self._passed = 0 if queue == self.fair_queue else self._passed + 1

    async def reclaim(self, min_idle_ms: int | None = None) -> int:
        idle = self.min_idle_ms if min_idle_ms is None else min_idle_ms
        count = 0
        for queue in self.queues:
            messages = await self.queue.claim_stale(queue, self.group, self.consumer, idle)
            for msg in messages:
                await self.process(msg)
                count += 1
        return count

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
        try:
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
            for scope in slots:
                await release_slot(self.queue.redis, scope, member)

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
        """The handler's result, or the step the job ended with. The heartbeat beats until the end is written."""
        job = context.job
        deadlines = job_deadlines()
        runner = asyncio.current_task()
        assert runner is not None  # _run always runs inside a task
        beat = spawn(self._beat(job, renew_lock, slots, str(job["id"]), lost, runner),
                     name="worker.heartbeat")
        self._running += 1
        try:
            async with asyncio.timeout(deadlines.get(job["type"], deadlines["chat"])):
                result = await self.handlers[job["type"]](context)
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
            error = {"code": err.code, "message": err.message, "details": err.details}
            return await self.ends.fail_now(job, msg, error), None
        finally:
            self._running -= 1
            beat.cancel()
        return None, result

    async def _end_after_error(self, job: dict[str, Any], msg: Message, err: Exception, streamed: bool) -> str:
        """An error no end above names: the provider's refusal, a missing key, or one worth a retry."""
        if provider_error_should_not_retry(err):
            error = provider_error(job, err)
            if await self._hold_for_provider_failure(job, msg, error):
                return "delayed"
            return await self.ends.fail_now(job, msg, error)
        if missing_provider_key(err):
            return await self.ends.fail_now(job, msg, {
                "code": "NOT_CONFIGURED",
                "message": "managed AI is not configured",
                "details": None,
            })
        if streamed:
            # Reply text already reached the user; running the turn again would repeat it.
            return await self.ends.fail_now(job, msg, {
                "code": "TURN_INTERRUPTED",
                "message": "the reply stopped partway; send the message again",
                "details": None,
            })
        delay = retry_delay(
            err, int(job.get("attempts") or 0) + 1, str(job.get("type") or "chat"))
        if delay is None:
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

    async def _beat(
        self,
        job: dict[str, Any],
        renew_lock: Renew,
        slots: list[str],
        member: str,
        lost: asyncio.Event,
        runner: asyncio.Task[Any],
    ) -> None:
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
    task = spawn(coro, name="worker.shield_bookkeeping")
    try:
        await asyncio.shield(task)
    except asyncio.CancelledError:
        await task
        raise
