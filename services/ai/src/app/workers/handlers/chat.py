from __future__ import annotations

from collections.abc import Awaitable, Callable
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    from app.queue.worker import JobContext


_harness = None


def configure_harness(run: Callable[[JobContext], Awaitable[dict[str, Any] | None]]) -> None:
    global _harness
    _harness = run


async def chat(ctx: JobContext) -> dict[str, Any]:
    if _harness is None:
        raise RuntimeError("chat handler is not configured")
    handled = await _harness(ctx)
    if handled is None:
        raise RuntimeError("chat harness did not handle the job")
    return handled
