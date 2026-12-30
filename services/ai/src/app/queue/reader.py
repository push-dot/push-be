"""The one loop that hands queued work to free places."""

from __future__ import annotations

import asyncio
import contextlib
import logging
from collections.abc import Awaitable, Callable
from datetime import datetime
from typing import Any

from redis.exceptions import ConnectionError as RedisConnectionError
from redis.exceptions import TimeoutError as RedisTimeoutError

from app.framework.tasks import spawn
from app.queue.circuit import ProviderCircuit
from app.queue.load_log import memory_tight
from app.queue.streams import Message, StreamQueue

# Same logger as the worker, so a loop failure stays on the worker's log.
logger = logging.getLogger("app.queue.worker")

CARE_EVERY_S = 1.0
READ_AT_ONCE = 8


class Reader:
    """Reads the streams once and starts a job for each free place."""

    queue: StreamQueue
    group: str
    consumer: str
    queues: list[str]
    concurrency: int
    block_ms: int
    min_idle_ms: int
    fair_queue: str | None
    fair_every: int
    probe: Callable[[str], Awaitable[bool]] | None
    circuit: ProviderCircuit
    now: Callable[[], datetime]
    _jobs: set[asyncio.Task[Any]]
    _job_done: asyncio.Event
    _stop: asyncio.Event
    _care_at: float
    _care: asyncio.Task[Any] | None
    _passed: int
    _memory_wait: bool

    def _free(self) -> int:
        return self.concurrency - len(self._jobs)

    def _full(self) -> bool:
        if self._free() <= 0:
            self._memory_wait = False
            return True
        # Few running jobs skip the memory read, so work always goes on.
        if len(self._jobs) >= max(1, self.concurrency // 10) and memory_tight():
            if not self._memory_wait:
                self._memory_wait = True
                logger.warning("worker waits: memory is nearly full")
            return True
        self._memory_wait = False
        return False

    def _start(self, msg: Message) -> None:
        task = spawn(self._work(msg), name="worker.job")
        self._jobs.add(task)
        task.add_done_callback(self._job_finished)

    def _job_finished(self, task: asyncio.Task[Any]) -> None:
        self._jobs.discard(task)
        self._job_done.set()

    async def _work(self, msg: Message) -> None:
        try:
            await self.process(msg)
        except asyncio.CancelledError:
            raise
        except (RedisTimeoutError, RedisConnectionError):
            logger.warning("redis unavailable in worker loop; backing off")
        except Exception:
            logger.exception("worker loop iteration failed")
        else:
            return
        await asyncio.sleep(1)

    async def process(self, msg: Message) -> str:
        raise NotImplementedError

    async def _probe_circuit(self) -> None:
        if self.probe is None:
            return
        try:
            await self.circuit.probe_open(self.probe, self.now())
        except Exception:
            logger.warning("provider circuit probe pass failed", exc_info=True)

    async def _care_pass(self) -> None:
        try:
            await self._probe_circuit()
            if not self._stop.is_set():
                await self.reclaim()
        except asyncio.CancelledError:
            raise
        except (RedisTimeoutError, RedisConnectionError):
            logger.warning("redis unavailable during worker care; backing off")
        except Exception:
            logger.exception("worker care pass failed")

    async def _loop(self) -> None:
        redis_failures = 0
        while not self._stop.is_set():
            try:
                # Housekeeping once a second. The assignment is before the first await.
                now = asyncio.get_running_loop().time()
                if now >= self._care_at and (self._care is None or self._care.done()):
                    self._care_at = now + CARE_EVERY_S
                    self._care = spawn(self._care_pass(), name="worker.care")
                if self._stop.is_set():
                    return
                if self._full():
                    self._job_done.clear()
                    if self._stop.is_set() or not self._full():
                        continue
                    # A care pass still running leaves _care_at in the past; 0 would spin this loop.
                    left = max(0.05, self._care_at - asyncio.get_running_loop().time())
                    with contextlib.suppress(TimeoutError):  # a job ending or the next care wakes the reader
                        await asyncio.wait_for(self._job_done.wait(), left)
                    continue
                found = await self.next_messages()
                for msg in found:
                    self._start(msg)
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
        floor = max(1, self.concurrency // 10)
        running = len(self._jobs)
        # Below the floor memory is not read, so one read must not pass it.
        room = min(self._free(), floor - running) if running < floor else self._free()
        count = max(1, min(READ_AT_ONCE, room))
        for queue in self._read_order(active):
            if self._stop.is_set():
                return []
            found = await self.queue.read(self.group, self.consumer, [queue], count, 0)
            if found:
                for msg in found:
                    self._note(msg.queue)
                return found
            if queue == self.fair_queue:
                self._passed = 0
        if self.block_ms <= 0:
            return []
        if not active:
            await asyncio.sleep(self.block_ms / 1000)
            return []
        # A multi-stream read can return one message per stream; all are ours now.
        # One read of at most READ_AT_ONCE plus one claim of at most 32 can overlap.
        if self._stop.is_set():
            return []
        found = await self.queue.read(self.group, self.consumer, active, 1, self.block_ms)
        for msg in found:
            self._note(msg.queue)
        return found

    def _read_order(self, active: list[str]) -> list[str]:
        # Strict priority starves the fair queue under steady chat load, so after fair_every passes it is read first.
        if self.fair_queue in active and self._passed >= self.fair_every:
            return [self.fair_queue] + [queue for queue in active if queue != self.fair_queue]
        return active

    def _note(self, queue: str) -> None:
        self._passed = 0 if queue == self.fair_queue else self._passed + 1

    async def reclaim(self, min_idle_ms: int | None = None) -> int:
        idle = self.min_idle_ms if min_idle_ms is None else min_idle_ms
        taken = 0
        for queue in self.queues:
            if self._stop.is_set():
                return taken
            if self._full():
                break
            room = min(32, self._free())
            if room <= 0:
                break
            messages = await self.queue.claim_stale(
                queue, self.group, self.consumer, idle, count=room)
            claimed_full = False
            for msg in messages:
                # Already claimed: start it even when the reader has filled every place.
                if self._free() <= 0:
                    claimed_full = True
                self._start(msg)
                taken += 1
            if claimed_full:
                break
        return taken
