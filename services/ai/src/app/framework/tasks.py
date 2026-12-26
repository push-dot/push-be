from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Coroutine
from typing import TYPE_CHECKING, Any

from app.framework.log_event import TASK_FAILED, log_event

if TYPE_CHECKING:
    from contextvars import Context

_BACKGROUND: set[asyncio.Task[Any]] = set()
# A finished turn being saved to past conversations: a stopping worker waits for these.
MEMORY_SAVE = "runtime.remember_turn"


# The most database connections one turn takes at once for its reads.
READS_AT_ONCE = 4


async def side_by_side(*reads: Awaitable[Any]) -> list[Any]:
    """Reads that do not depend on each other, answered in the order they were given."""
    places = asyncio.Semaphore(READS_AT_ONCE)

    async def take(read: Awaitable[Any]) -> Any:
        async with places:
            return await read

    return await asyncio.gather(*(take(read) for read in reads))


def running(name: str) -> list[asyncio.Task[Any]]:
    return [task for task in _BACKGROUND if task.get_name() == name]


def spawn(coro: Coroutine[Any, Any, Any], *, name: str, context: Context | None = None) -> asyncio.Task[Any]:
    task = asyncio.get_running_loop().create_task(coro, name=name, context=context)
    _BACKGROUND.add(task)
    task.add_done_callback(_done)
    return task


def _done(task: asyncio.Task[Any]) -> None:
    _BACKGROUND.discard(task)
    if task.cancelled():
        return
    exc = task.exception()
    if exc is not None:
        log_event(
            TASK_FAILED,
            level=logging.ERROR,
            task=task.get_name(),
            error_type=type(exc).__name__,
        )
