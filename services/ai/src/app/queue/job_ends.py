"""How a claimed job ends. Each end writes in one order: the status, the credit, the notice, then the ack."""

from __future__ import annotations

import logging
from collections.abc import Awaitable, Callable
from datetime import datetime, timedelta
from typing import Any

from app.api.errors import error_text
from app.db import is_pool_closed_error
from app.framework.error_log import error_name
from app.framework.provider_failure import provider_failure
from app.queue.completion import BACKGROUND_TYPES
from app.queue.done_notices import core_from_env, notify_doc_done, notify_turn_done
from app.queue.job_report import attempt_of, report_job
from app.queue.streams import Message, StreamQueue

# The name the worker's lines have always had.
logger = logging.getLogger("app.queue.worker")


def provider_error(job: dict[str, Any], err: Exception) -> dict[str, Any]:
    """The job error of a provider's refusal that a retry would not change."""
    ai = (job.get("payload") or {}).get("ai") or {}
    dom = provider_failure(
        err, str(ai.get("provider") or "OPENAI"), str(ai.get("model") or "unknown"))
    return {"code": dom.code, "message": dom.message, "details": dom.details}


class JobEnds:
    def __init__(
        self, db: Any, queue: StreamQueue, group: str, release: Callable[..., Awaitable[object]],
        settle: Callable[..., Awaitable[object]], core: Any, now: Callable[[], datetime],
    ) -> None:
        self.db = db
        self.queue = queue
        self.group = group
        self.release = release
        self.settle = settle
        self.core = core
        self.now = now

    def _core(self) -> Any:
        if self.core is not None:
            return self.core
        return core_from_env()

    async def done(self, job: dict[str, Any], msg: Message, result: Any) -> str:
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

    async def lost(self, msg: Message) -> str:
        """The row or the lock went to someone else: only the message is ours to close."""
        await self.queue.ack(msg.queue, self.group, msg.id)
        return "lost"

    async def cancelled(self, job: dict[str, Any], msg: Message) -> str:
        await self.db.cancel(job["id"], self.now())
        await self.release(self.db, job["id"])
        await self.queue.ack(msg.queue, self.group, msg.id)
        return "cancelled"

    async def failed(self, job: dict[str, Any], msg: Message, error: dict[str, Any]) -> str:
        """The handler gave the failure, and has said what there is to say about it."""
        await self.db.fail_final(job["id"], error, self.now())
        await self.release(self.db, job["id"])
        await notify_turn_done(self._core(), job, None, "failed")
        await self.queue.ack(msg.queue, self.group, msg.id)
        return "failed"

    async def fail_now(self, job: dict[str, Any], msg: Message, error: dict[str, Any]) -> str:
        """Failed for good by the worker: the error event goes out first."""
        try:
            await self.db.emit(job["id"], "error", {"error": error})
        except Exception as exc:  # the job is failed all the same
            logger.warning("error event of a failed job not sent: %s", type(exc).__name__)
        return await self.failed(job, msg, error)

    async def retry(self, job: dict[str, Any], msg: Message, err: Exception, delay: float) -> str:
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
            return await self.lost(msg)
        if info["status"] == "DEAD":
            report_job(logger, job, err)
            await self.queue.dead(job["id"], error_text(err))
            await self.release(self.db, job["id"])
            await notify_turn_done(self._core(), job, None, "failed")
        else:
            logger.warning("job retries type=%s id=%s attempt=%s: %s",
                           job.get("type"), job["id"], attempt_of(job), error_name(err))
            when = self.now() + timedelta(seconds=delay)
            await self.queue.delay(job["queue"], job["id"], when)
        await self.queue.ack(msg.queue, self.group, msg.id)
        return "failed"
