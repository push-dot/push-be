"""Which saves are being embedded now, in all processes. A question then does not queue up behind them."""

from __future__ import annotations

import contextlib
import time
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Any
from uuid import uuid4

KEY = "memory:embedding"


@asynccontextmanager
async def marked(redis: Any, seconds: int) -> AsyncIterator[None]:
    """Mark a save for the block. The mark of a process that died ends after `seconds`."""
    if redis is None:
        yield
        return
    member, now = str(uuid4()), time.time()
    async with redis.pipeline(transaction=True) as pipe:
        pipe.zremrangebyscore(KEY, "-inf", now)
        pipe.zadd(KEY, {member: now + seconds})
        pipe.expire(KEY, seconds)
        await pipe.execute()
    try:
        yield
    finally:
        with contextlib.suppress(Exception):  # the mark ends by itself
            await redis.zrem(KEY, member)


async def any_marked(redis: Any) -> bool:
    return redis is not None and await redis.zcount(KEY, time.time(), "+inf") > 0
