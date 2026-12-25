"""What the dispatcher does by the clock: the hourly pass, alerts, follow-ups and the timers."""

from __future__ import annotations

import asyncio
import contextlib
import logging
import os

from app.framework.tasks import spawn
from app.queue.alerts import (
    provider_conditions,
    redis_conditions,
)
from app.queue.config import (
    ALERT_S,
    BALANCE_S,
    FOLLOWUP_RETRIES,
    FOLLOWUP_RETRY_S,
    PROMOTE_S,
    RELEASE_S,
    SWEEP_S,
)
from app.queue.locks import LockBusy, job_lock

# The name the dispatcher's lines have always had.
logger = logging.getLogger("app.queue.dispatcher")

# The hourly pass is due when this key is gone. It lives in Redis, so a restart does not start the hour again,
# and only the process that sets it runs the pass.
SWEEP_KEY = "dispatcher:sweep"
SWEEP_CHECK_S = 60
# A deploy runs two dispatchers for a moment: one of them judges and sends the alerts at a time.
ALERT_LOCK_KEY = "dispatcher:alerts"
ALERT_LOCK_S = 120
# How long a stopping dispatcher lets a step finish: inside the 30 s stop grace of compose.
STOP_WAIT_S = 20


class PeriodicWork:
    """Mixed into the Dispatcher, which holds the state these read."""

    async def sweep_if_due(self, now) -> bool:
        if not await self.queue.redis.set(SWEEP_KEY, now.isoformat(), nx=True, px=int(SWEEP_S * 1000)):
            return False
        await self.run_once(now, maintain=True)
        return True

    async def check_alerts(self, now) -> None:
        if self.alerts is None:
            return
        try:
            async with job_lock(self.queue.redis, ALERT_LOCK_KEY, ALERT_LOCK_S):
                await self._send_alerts(self.alerts, now)
        except LockBusy:
            return

    async def _send_alerts(self, alerts, now) -> None:
        await alerts.evaluate(
            {**await redis_conditions(self.queue, now), **self.db_conditions, **self.provider_conditions},
            now, redis=self.queue.redis)

    async def check_provider(self, _now) -> None:
        key = os.environ.get("OPENROUTER_API_KEY", "").strip()
        if self.alerts is None or self.client is None or not key:
            return
        base = os.environ.get("AI_BASE_URL", "").strip() or "https://openrouter.ai/api/v1"
        self.provider_conditions |= await provider_conditions(self.client, key, base)

    async def run_followups(self, now) -> None:
        """Due follow-ups: one call to core, which starts all that are due. Postgres is not read here."""
        if self.core is None:
            if not self._warned_no_core and await self.queue.followup_due(now):
                self._warned_no_core = True
                logger.warning("a follow-up is due but core cannot be called; "
                               "set CORE_ORIGIN, INTERNAL_API_SECRET and INTERNAL_JOB_TOKEN")
            return
        due = await self.queue.take_followups(now)
        if not due:
            return
        try:
            await self.core.call("POST", "/api/v1/internal/notifications/followups-due", user_id="")
        except Exception as err:
            logger.warning("core did not run the due follow-ups: %s", type(err).__name__)
            for followup_id, attempts in due:
                if attempts < FOLLOWUP_RETRIES:
                    await self.queue.book_followup(followup_id, now.timestamp() + FOLLOWUP_RETRY_S, attempts + 1)

    async def stop_periodic(self, tasks) -> None:
        """Each step that is running finishes; one still running after STOP_WAIT_S is cancelled."""
        _, late = await asyncio.wait(tasks, timeout=STOP_WAIT_S)
        for task in late:
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):  # cancelled just above
                await task

    def start_periodic(self, stop: asyncio.Event) -> list[asyncio.Task]:
        async def every(seconds: float, fn, *, at_once: bool = False) -> None:
            wait = 0 if at_once else seconds
            while not stop.is_set():
                try:
                    await asyncio.wait_for(stop.wait(), wait)
                except TimeoutError:
                    wait = seconds
                    try:
                        await fn(self.now())
                    except Exception:
                        logger.exception("dispatcher periodic task failed")

        return [
            spawn(every(SWEEP_CHECK_S, self.sweep_if_due), name="dispatcher.sweep"),
            spawn(every(ALERT_S, self.check_alerts), name="dispatcher.alerts"),
            spawn(every(BALANCE_S, self.check_provider), name="dispatcher.provider"),
            # At once: a kick sent while no dispatcher listened waits in the outbox for this tick.
            spawn(every(PROMOTE_S, self.tick, at_once=True), name="dispatcher.promote"),
            spawn(every(RELEASE_S, self.release_due), name="dispatcher.release"),
            spawn(every(PROMOTE_S, self.run_followups), name="dispatcher.followups"),
        ]
