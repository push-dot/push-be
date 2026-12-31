"""push-bot's queue worker: personal chat turns, document jobs and fit scores."""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from typing import TYPE_CHECKING, Any

from app.observability import init_observability, shutdown_observability

if TYPE_CHECKING:
    from app.main import Deps
    from app.queue.worker import JobContext

init_observability("push-bot", fastapi=True)

QUEUES = ["q:chat:priority", "q:chat", "q:document"]


def handlers(deps: Deps, query: Callable[[], Any]) -> dict[str, Callable[[JobContext], Awaitable[Any]]]:
    from app.workers.handlers.chat import chat
    from app.workers.handlers.document import make_document
    from app.workers.handlers.fit import make_fit

    gate = getattr(getattr(deps, "ai", None), "gate", None)
    return {
        "chat": chat,
        "document": make_document(deps.documents),
        "fit": make_fit(query, gate),
    }


async def main() -> None:
    from app.harness.personal.conversation_memory import save_missed_forever
    from app.workers.ai_worker_main import run
    from push_bot.main import app

    try:
        await run(app, queues=QUEUES, handlers=handlers, group="ai", consumer="ai-worker",
                  fair_queue="q:document", beside=save_missed_forever)
    finally:
        shutdown_observability()


if __name__ == "__main__":
    import uvloop  # only the `local` extra has it; the tests import this module without it

    uvloop.run(main())
