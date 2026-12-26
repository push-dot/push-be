from __future__ import annotations

import logging
from collections.abc import Callable
from datetime import datetime, timedelta
from typing import TYPE_CHECKING, Any, cast

from app.framework.provider_failure import AUTH, CREDIT
from app.queue.circuit import HOLD_DELAY_S, ProviderCircuit
from app.queue.done_notices import _TURN
from app.queue.streams import Message, StreamQueue

if TYPE_CHECKING:
    from app.infrastructure.store_chat_jobs import QueueJobs

logger = logging.getLogger("app.queue.worker")


class ProviderHold:
    """What a worker does with a job while its AI provider is down."""

    queue: StreamQueue
    db: QueueJobs
    group: str
    now: Callable[[], datetime]
    circuit: ProviderCircuit

    @staticmethod
    def _provider_of(job: dict[str, Any]) -> str | None:
        # Notify jobs must never be held behind an AI provider circuit.
        if job.get("type") not in {"chat", "employer_ai", "document", "fit", "ingest"}:
            return None
        payload = job.get("payload") or {}
        # Ingest embeds on our own server. Only a source (a scan, a profile draft) and a reindex can call the provider.
        if job.get("type") == "ingest" and not (payload.get("sourceId") or payload.get("reindex")):
            return None
        ai = payload.get("ai") or {}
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
