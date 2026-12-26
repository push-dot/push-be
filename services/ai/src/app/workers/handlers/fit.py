from __future__ import annotations

from collections.abc import Awaitable, Callable
from typing import TYPE_CHECKING, Any
from uuid import UUID

from app.infrastructure.posting_fit_cache import load_fit
from app.queue.worker import JobFailed

if TYPE_CHECKING:
    from app.domain.services.ai import AIGate
    from app.queue.worker import JobContext


def make_fit(query: Callable[[], Any], gate: AIGate | None = None) -> Callable[[JobContext], Awaitable[dict[str, Any]]]:
    async def fit(ctx: JobContext) -> dict[str, Any]:
        payload = ctx.job["payload"]
        view = await load_fit(
            query(), UUID(str(ctx.job["user_id"])),
            UUID(payload["postingId"]), UUID(payload["documentId"]),
            gate=gate, job_id=ctx.job.get("id"))
        if view is None:
            raise JobFailed({"code": "NOT_FOUND", "message": "resource not found"})
        return view
    return fit
