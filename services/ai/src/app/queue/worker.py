import asyncio
import contextlib
import json
import logging
import os
import random
import time
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

import httpx
from redis.exceptions import ConnectionError as RedisConnectionError
from redis.exceptions import TimeoutError as RedisTimeoutError

from app.api.errors import error_text
from app.clock import utcnow
from app.db import is_pool_closed_error
from app.domain.errors import DomainError, missing_provider_key
from app.framework.provider_failure import (
    AUTH,
    CREDIT,
    provider_error_should_not_retry,
    provider_failure,
)
from app.framework.tasks import MEMORY_SAVE, running, spawn
from app.framework.trace import bind_trace_id, current_trace_id
from app.framework.turn_times import begin as begin_turn_times
from app.framework.turn_times import mark
from app.harness.core_client import CoreError, idempotency_key
from app.observability import get_datadog_trace_context, trace_span
from app.queue.backoff import backoff_seconds, retry_delay
from app.queue.circuit import HOLD_DELAY_S, ProviderCircuit
from app.queue.completion import BACKGROUND_TYPES, doc_done_payload
from app.queue.config import QUEUE_GROUPS, TURN_QUEUES, job_deadlines
from app.queue.fairness import refresh_slot, release_slot, try_slot
from app.queue.locks import LockBusy, job_lock
from app.queue.streams import Message, StreamQueue

logger = logging.getLogger(__name__)

LOG_FIELDS = ("docIds", "promptHash", "tokensIn", "tokensOut")
_TURN = frozenset({"chat", "employer_ai"})
LOCK_BUSY_MIN_S = 2.0
LOCK_BUSY_MAX_S = 5.0
REDIS_SOCKET_TIMEOUT_S = 10
LOAD_EVERY_S = 15
CGROUP = Path("/sys/fs/cgroup")


_warned_core_missing = False


def core_from_env() -> Any:
    global _warned_core_missing
    origin = os.environ.get("CORE_ORIGIN", "").strip()
    token = os.environ.get("INTERNAL_JOB_TOKEN", "").strip()
    secret = os.environ.get("INTERNAL_API_SECRET", "").strip()
    if not origin or not token or not secret:
        if not _warned_core_missing:
            _warned_core_missing = True
            logger.warning("CORE_ORIGIN, INTERNAL_JOB_TOKEN or INTERNAL_API_SECRET is not set; "
                           "ai-done notifications are skipped")
        return None
    from app.harness.core_client import CoreClient

    return CoreClient(origin, secret, job_token=token)


def _container_load() -> tuple[float, int, int | None] | None:
    """Processor seconds so far, memory and memory limit in bytes from cgroup v2, or None."""
    try:
        stat = dict(line.split() for line in (CGROUP / "cpu.stat").read_text().splitlines())
        memory = int((CGROUP / "memory.current").read_text())
        limit = (CGROUP / "memory.max").read_text().strip()
        return int(stat["usage_usec"]) / 1e6, memory, None if limit == "max" else int(limit)
    except (OSError, ValueError, KeyError):
        return None


def _outcome(result) -> str | None:
    if not isinstance(result, dict):
        return None
    if result.get("awaiting"):
        return "waiting"
    return "done" if "operationId" in result else None


_notify_retries: set[asyncio.Task[object]] = set()


def _notify_retryable(err: BaseException) -> bool:
    """O-215: 429 and 5xx are retried; other 4xx answers are the caller's fault."""
    if isinstance(err, CoreError):
        return err.status == 429 or err.status >= 500
    if isinstance(err, httpx.HTTPStatusError):
        status = err.response.status_code
        return status == 429 or status >= 500
    # A request that never got an answer is safe to repeat with the same key.
    return isinstance(err, httpx.TransportError)


async def _retry_ai_done(core: Any, job: dict[str, Any], user_id: str,
                         body: dict[str, Any], key: str) -> None:
    try:
        await core.call(
            "POST", "/api/v1/internal/notifications/ai-done",
            user_id=user_id, json=body, idempotency_key=key)
    except Exception:
        logger.warning("ai-done notify retry failed", extra={"job_id": str(job.get("id"))})


async def notify_turn_done(core, job, result, outcome: str | None = None) -> None:
    outcome = outcome or _outcome(result)
    if core is None or outcome is None or job.get("type") not in _TURN:
        return
    conversation_id = job.get("conversation_id")
    if not conversation_id:
        return
    user_id = str(job["user_id"])
    body = {
        "userId": user_id,
        "conversationId": str(conversation_id),
        "jobId": str(job["id"]),
        **({} if outcome == "done" else {"outcome": outcome}),
    }
    key = idempotency_key(str(job["id"]), f"ai-done:{outcome}")
    try:
        await core.call(
            "POST", "/api/v1/internal/notifications/ai-done",
            user_id=user_id, json=body, idempotency_key=key)
    except Exception as err:
        if not _notify_retryable(err):
            logger.warning("ai-done notify failed", exc_info=False)
            return
        logger.warning("ai-done notify failed, retrying once",
                       extra={"job_id": str(job.get("id"))})
        task = spawn(_retry_ai_done(core, job, user_id, body, key),
                     name="worker.retry_ai_done")
        _notify_retries.add(task)
        task.add_done_callback(_notify_retries.discard)


async def _retry_doc_done(core: Any, job: dict[str, Any], body: dict[str, Any], key: str) -> None:
    try:
        await core.call(
            "POST", "/api/v1/internal/notifications/doc-done",
            user_id=str(job["user_id"]), json=body, idempotency_key=key)
    except Exception:
        logger.warning("doc-done notify retry failed", extra={"job_id": str(job.get("id"))})


async def notify_doc_done(
    core: Any, job: dict[str, Any], result: dict[str, Any], now: datetime
) -> None:
    """O-107: ask core to push the notification row the completion transaction wrote."""
    if core is None or job.get("type") not in BACKGROUND_TYPES:
        return
    _, payload = doc_done_payload(job, result, now)
    body = {
        "userId": payload["userId"],
        "jobId": str(job["id"]),
        "notificationId": payload["notificationId"],
        "title": payload["title"],
        "body": payload["body"],
        "target": payload["target"],
        "createdAt": payload["createdAt"],
    }
    key = idempotency_key(str(job["id"]), "doc-done")
    try:
        await core.call(
            "POST", "/api/v1/internal/notifications/doc-done",
            user_id=str(job["user_id"]), json=body, idempotency_key=key)
    except Exception as err:
        if not _notify_retryable(err):
            logger.warning("doc-done notify failed", exc_info=False)
            return
        task = spawn(_retry_doc_done(core, job, body, key),
                     name="worker.retry_doc_done")
        _notify_retries.add(task)
        task.add_done_callback(_notify_retries.discard)

type Renew = Callable[[], Awaitable[object]]


class JobCancelled(Exception):
    pass


class JobFailed(Exception):
    def __init__(self, error: dict):
        super().__init__(error.get("message", ""))
        self.error = error


class JobContext:
    def __init__(self, job, heartbeat, emit, log=None):
        self.job = job
        self.heartbeat = heartbeat
        self.emit = emit
        self.log = {} if log is None else log


class Worker:
    def __init__(
        self,
        queue: StreamQueue,
        db,
        group: str,
        consumer: str,
        queues: list[str],
        handlers: dict,
        concurrency: int,
        *,
        now=None,
        user_slots: int = 4,
        company_slots: int = 8,
        lock_ttl: int = 120,
        beat_s: float = 30,
        drain_s: float = 8,
        block_ms: int = 1000,
        min_idle_ms: int = 120_000,
        settle=None,
        release=None,
        core=None,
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
        self.core = core
        self.fair_queue = fair_queue
        self.fair_every = fair_every
        self.circuit = circuit if circuit is not None else ProviderCircuit(queue.redis)
        self.probe = probe
        self._passed = 0
        self._running = 0
        self._stop = asyncio.Event()

    async def run_forever(self) -> None:
        tasks = [spawn(self._loop(), name="worker.loop") for _ in range(self.concurrency)]
        load = spawn(self._load_loop(), name="worker.load")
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

    async def _load_loop(self) -> None:
        last = self._log_load(None)
        while True:
            await asyncio.sleep(LOAD_EVERY_S)
            last = self._log_load(last)

    def _log_load(self, last: tuple[float, float] | None) -> tuple[float, float] | None:
        """Log what the container used since `last` while a job runs; return this reading."""
        load = _container_load()
        if load is None:
            return None
        cpu, memory, limit = load
        now = time.monotonic()
        if last is not None and self._running:
            # The log format prints the message only, so the numbers go in it.
            logger.info(json.dumps({
                "event": "worker.load",
                "jobs": self._running,
                "cpuSeconds": round(cpu - last[0], 2),
                "seconds": round(now - last[1], 1),
                "memoryMb": memory // 2**20,
                "memoryLimitMb": None if limit is None else limit // 2**20,
            }))
        return cpu, now

    def stop(self) -> None:
        self._stop.set()

    def _core(self) -> Any:
        if self.core is not None:
            return self.core
        return core_from_env()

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
            provider, self.now(), cause=details.get("cause")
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
        log: dict = {}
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

    async def _release_cancelled(self, job_id) -> None:
        """The hold of a turn stopped before it ran, or while its first call was being booked, goes back at once
        instead of at the dispatcher's next reconcile."""
        if await self.db.status(job_id) == "CANCELLED":
            await self.release(self.db, job_id)

    def _home(self, job, msg: Message) -> str | None:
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

    async def _run(self, job, msg: Message, log: dict, renew_lock: Renew,
               lost: asyncio.Event) -> str:
        slots: list[str] = []
        member = str(job["id"])
        streamed = False  # set before the generic except reads it, even if no emit ran
        try:
            provider = self._provider_of(job)
            if (provider is not None and await self.circuit.is_open(provider)
                    and not await self._waited_too_long(job)):
                await self._hold(job, msg)
                return "delayed"
            for scope, limit in self._slot_scopes(job):
                if not await try_slot(self.queue.redis, scope, limit, member, self.now().timestamp()):
                    await self._delay(
                        job, msg, self.now(),
                        delay_s=random.uniform(LOCK_BUSY_MIN_S, LOCK_BUSY_MAX_S))
                    return "delayed"
                slots.append(scope)
            mark("locked")

            async def heartbeat():
                await self.db.touch(job["id"], self.now())

            async def emit(kind, payload):
                nonlocal streamed
                if kind == "token":
                    streamed = True
                await self.db.emit(job["id"], kind, payload)

            deadlines = job_deadlines()
            runner = asyncio.current_task()
            assert runner is not None  # _run always runs inside a task
            beat = spawn(self._beat(job, renew_lock, slots, member, lost, runner),
                  name="worker.heartbeat")
            self._running += 1
            try:
                async with asyncio.timeout(deadlines.get(job["type"], deadlines["chat"])):
                    result = await self.handlers[job["type"]](JobContext(job, heartbeat, emit, log))
            except asyncio.CancelledError:
                if not lost.is_set():
                    raise
                runner.uncancel()
                await self.queue.ack(msg.queue, self.group, msg.id)
                return "lost"
            except JobCancelled:
                await self.db.cancel(job["id"], self.now())
                await self.release(self.db, job["id"])
                await self.queue.ack(msg.queue, self.group, msg.id)
                return "cancelled"
            except JobFailed as err:
                if await self._hold_for_provider_failure(job, msg, err.error, told=streamed):
                    return "delayed"
                await self.db.fail_final(job["id"], err.error, self.now())
                await self.release(self.db, job["id"])
                await notify_turn_done(self._core(), job, None, "failed")
                await self.queue.ack(msg.queue, self.group, msg.id)
                return "failed"
            except DomainError as err:
                error = {"code": err.code, "message": err.message, "details": err.details}
                with contextlib.suppress(Exception):
                    await self.db.emit(job["id"], "error", {"error": error})
                await self.db.fail_final(job["id"], error, self.now())
                await self.release(self.db, job["id"])
                await notify_turn_done(self._core(), job, None, "failed")
                await self.queue.ack(msg.queue, self.group, msg.id)
                return "failed"
            finally:
                self._running -= 1
                beat.cancel()
            finished_at = self.now()
            if job.get("type") in BACKGROUND_TYPES and hasattr(self.db, "finish_background"):
                await self.db.finish_background(job, result, finished_at)
                await notify_doc_done(self._core(), job, result, finished_at)
            else:
                await self.db.finish(job["id"], result, finished_at)
            try:
                await self.settle(self.db, job["id"])
            except Exception as settle_err:
                if not is_pool_closed_error(settle_err):
                    raise
                # Shutdown closed the pool first; the open reservation is reconciled later.
                logger.warning(
                    "job %s finished but the database pool closed before settlement",
                    job["id"],
                )
            await notify_turn_done(self._core(), job, result)
            await self.queue.ack(msg.queue, self.group, msg.id)
            return "done"
        except asyncio.CancelledError:
            # Shutdown: hand the job back; the un-acked message is reclaimed later.
            await _shield_bookkeeping(self.db.release_claim(job["id"], self.now()))
            raise
        except Exception as err:
            if provider_error_should_not_retry(err):
                ai = (job.get("payload") or {}).get("ai") or {}
                dom = provider_failure(
                    err, str(ai.get("provider") or "OPENAI"), str(ai.get("model") or "unknown"))
                error = {"code": dom.code, "message": dom.message, "details": dom.details}
                if await self._hold_for_provider_failure(job, msg, error):
                    return "delayed"
                return await self._fail_now(job, msg, error)
            if missing_provider_key(err):
                error = {
                    "code": "NOT_CONFIGURED",
                    "message": "managed AI is not configured",
                    "details": None,
                }
                return await self._fail_now(job, msg, error)
            if streamed:
                # Reply text already reached the user; running the turn again would repeat it.
                return await self._fail_now(job, msg, {
                    "code": "TURN_INTERRUPTED",
                    "message": "the reply stopped partway; send the message again",
                    "details": None,
                })
            delay = retry_delay(
                err, int(job.get("attempts") or 0) + 1, str(job.get("type") or "chat"))
            if delay is None:
                return await self._fail_now(job, msg, {
                    "code": "RATE_LIMITED",
                    "message": "the AI provider is busy; try again in a few minutes",
                    "details": None,
                })
            try:
                info = await self.db.fail(job["id"], {"message": error_text(err)}, self.now())
            except Exception as fail_err:
                if not is_pool_closed_error(fail_err):
                    raise
                # Shutdown closed the pool first; keep the job's original failure.
                logger.error(
                    "job %s failed but the database pool is closed; original error: %s",
                    job["id"], err,
                )
                return "failed"
            if info is None:
                # Not RUNNING any more (cancelled, finished or requeued elsewhere).
                await self.queue.ack(msg.queue, self.group, msg.id)
                return "lost"
            if info["status"] == "DEAD":
                await self.queue.dead(job["id"], error_text(err))
                await self.release(self.db, job["id"])
                await notify_turn_done(self._core(), job, None, "failed")
            else:
                when = self.now() + timedelta(seconds=delay)
                await self.queue.delay(job["queue"], job["id"], when)
            await self.queue.ack(msg.queue, self.group, msg.id)
            return "failed"
        finally:
            for scope in slots:
                await release_slot(self.queue.redis, scope, member)

    def _slot_scopes(self, job) -> list[tuple[str, int]]:
        scopes = [(f"slots:user:{job['user_id']}", self.user_slots)]
        if job.get("company_id"):
            scopes.append((f"slots:company:{job['company_id']}", self.company_slots))
        return scopes

    async def _beat(
        self,
        job,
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

    async def _delay(self, job, msg: Message, now, delay_s: float | None = None) -> None:
        await self.db.release_claim(job["id"], now)
        when = now + timedelta(seconds=backoff_seconds(1) if delay_s is None else delay_s)
        await self.queue.delay(job["queue"], job["id"], when)
        await self.queue.ack(msg.queue, self.group, msg.id)

    async def _wake_next(self, job) -> None:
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

    async def _fail_now(self, job, msg: Message, error: dict) -> str:
        with contextlib.suppress(Exception):
            await self.db.emit(job["id"], "error", {"error": error})
        await self.db.fail_final(job["id"], error, self.now())
        await self.release(self.db, job["id"])
        await notify_turn_done(self._core(), job, None, "failed")
        await self.queue.ack(msg.queue, self.group, msg.id)
        return "failed"

    @asynccontextmanager
    async def _lock(self, job) -> AsyncIterator[Renew]:
        conversation_id = job.get("conversation_id")
        if not conversation_id:
            yield _noop
            return
        async with job_lock(self.queue.redis, f"lock:conversation:{conversation_id}", self.lock_ttl) as renew:
            yield renew


async def _noop(*_args, **_kwargs):
    return None


async def _shield_bookkeeping(coro: Awaitable[object]) -> None:
    """Let claim release / settle finish even when the job task is cancelled."""
    task = spawn(coro, name="worker.shield_bookkeeping")
    try:
        await asyncio.shield(task)
    except asyncio.CancelledError:
        await task
        raise
