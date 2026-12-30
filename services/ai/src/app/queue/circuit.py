"""Redis circuit breaker for provider-wide AUTH/CREDIT outages (B-28).

Five such failures inside two minutes open the circuit. While it is open the
worker holds affected jobs as QUEUED instead of failing them, and a successful
health probe closes it again.
"""

from __future__ import annotations

import logging
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime
from typing import Any
from uuid import uuid4

from app.domain.entities.ai_usage import AI_PROVIDERS
from app.framework.provider_failure import AUTH, CREDIT

logger = logging.getLogger(__name__)

FAIL_WINDOW_S = 120
FAIL_THRESHOLD = 5
HOLD_DELAY_S = 30
# The longest a person's message waits for an open circuit. Then the turn runs once and may fail.
HOLD_LIMIT_S = 120
PROBE_INTERVAL_S = 30

_FAILURES = "circuit:provider:{provider}:failures"
_OPEN = "circuit:provider:{provider}:open"
_PROBE = "circuit:provider:{provider}:probe"
_HELD = "circuit:held:{job}"

_BLOCK_CAUSES = {AUTH: "provider_auth", CREDIT: "provider_credit"}

Probe = Callable[[str], Awaitable[bool]]


class ProviderCircuit:
    def __init__(self, redis: Any, *, now: Callable[[], datetime] | None = None, db: Any = None):
        self.redis = redis
        self.now = now or (lambda: datetime.now(UTC))
        self.db = db

    @staticmethod
    def _key(template: str, provider: str) -> str:
        return template.format(provider=provider)

    async def record_failure(
        self, provider: str, now: datetime | None = None, cause: str = AUTH
    ) -> bool:
        """Record one AUTH/CREDIT failure; True when the circuit is open."""
        moment = now or self.now()
        key = self._key(_FAILURES, provider)
        await self.redis.zadd(key, {f"{moment.timestamp()}:{uuid4().hex}": moment.timestamp()})
        await self.redis.zremrangebyscore(key, "-inf", moment.timestamp() - FAIL_WINDOW_S)
        await self.redis.expire(key, FAIL_WINDOW_S)
        if int(await self.redis.zcard(key)) >= FAIL_THRESHOLD:
            await self.redis.set(self._key(_OPEN, provider), str(moment.timestamp()))
            if self.db is not None:
                try:
                    await self.db.q().execute(
                        "INSERT INTO provider_blocks (provider, cause, opened_at) "
                        "VALUES ($1, $2, $3) "
                        "ON CONFLICT (provider) DO UPDATE SET cause = EXCLUDED.cause",
                        provider,
                        _BLOCK_CAUSES.get(cause, "provider_auth"),
                        moment,
                    )
                except Exception:
                    logger.warning("provider block write failed", exc_info=True)
            logger.error("provider circuit opened", extra={"provider": provider})
            return True
        return await self.is_open(provider)

    async def waited_too_long(self, job_id: object, now: datetime) -> bool:
        """Whether this job was first held for an open circuit HOLD_LIMIT_S ago or more."""
        since = await self.redis.get(_HELD.format(job=job_id))
        return since is not None and now.timestamp() - float(since) >= HOLD_LIMIT_S

    async def mark_held(self, job_id: object, now: datetime) -> None:
        await self.redis.set(_HELD.format(job=job_id), str(now.timestamp()), nx=True, ex=3600)

    async def is_open(self, provider: str) -> bool:
        return bool(await self.redis.exists(self._key(_OPEN, provider)))

    async def close(self, provider: str) -> None:
        await self.redis.delete(
            self._key(_OPEN, provider),
            self._key(_FAILURES, provider),
            self._key(_PROBE, provider),
        )
        if self.db is not None:
            try:
                await self.db.q().execute(
                    "DELETE FROM provider_blocks WHERE provider = $1", provider
                )
            except Exception:
                logger.warning("provider block clear failed", exc_info=True)

    async def open_providers(self) -> list[str]:
        names = sorted(AI_PROVIDERS)
        values = await self.redis.mget(*(self._key(_OPEN, name) for name in names))
        found = [name for name, value in zip(names, values, strict=True) if value is not None]
        # A block row whose Redis key was lost (restart, flush) must still be probed and cleared,
        # or core would refuse every new job forever.
        if self.db is not None:
            try:
                rows = await self.db.q().fetch("SELECT provider FROM provider_blocks")
            except Exception:
                logger.warning("provider block read failed", exc_info=True)
                rows = []
            for row in rows or []:
                if str(row["provider"]) not in found:
                    found.append(str(row["provider"]))
        return found

    async def probe_open(self, probe: Probe, now: datetime | None = None) -> bool:
        """Probe each open provider at most once per interval; close on success."""
        closed = False
        for provider in await self.open_providers():
            # One probe per provider across all workers; the key expires so a dead
            # prober cannot block the next attempt.
            if not await self.redis.set(
                self._key(_PROBE, provider), "1", nx=True, ex=PROBE_INTERVAL_S
            ):
                continue
            try:
                ok = await probe(provider)
            except Exception:
                logger.warning("provider circuit probe failed", exc_info=True)
                ok = False
            if ok:
                await self.close(provider)
                logger.info("provider circuit closed", extra={"provider": provider})
                closed = True
        return closed


def managed_probe(config: Any, transport: Any = None) -> Probe | None:
    """A one-token completion against the managed provider.

    AUTH and CREDIT failures are the ones the circuit holds, so a /models call
    (which can answer 200 with no credit) is not enough. max_tokens=1 keeps the
    cost at the provider's minimum.
    """
    if not getattr(config, "managed_ai_key", ""):
        return None

    async def probe(_provider: str) -> bool:
        from app.infrastructure.openai_client import probe_managed_completion

        return await probe_managed_completion(config, transport)

    return probe
