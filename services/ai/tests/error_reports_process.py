"""Run by test_error_reports.py in its own process: one unexpected error in each kind of place, with Sentry on.

Prints, for each case, the events that left and what the client got."""

import asyncio
import json
import logging
import os
from datetime import UTC, datetime
from types import SimpleNamespace
from typing import Any
from unittest.mock import patch
from uuid import uuid4

from fastapi.testclient import TestClient
from sentry_sdk.transport import Transport

from app.observability import init_observability

TEXT = os.environ["TEXT"]
EVENTS: list[dict[str, Any]] = []


class Recorder(Transport):
    def capture_envelope(self, envelope) -> None:
        EVENTS.extend(item.payload.json for item in envelope.items if item.type == "event")


logging.basicConfig(level=logging.INFO, format="%(message)s")
with patch("sentry_sdk.client.make_transport", lambda options: Recorder(options)):
    init_observability("svc", fastapi=True)

from app.api.errors import RequestIDMiddleware, domain_error_handler, unhandled_error_handler  # noqa: E402
from app.api.middleware import ApiMiddleware  # noqa: E402
from app.domain.errors import DomainError, internal  # noqa: E402
from app.domain.services.conversation import ConversationService  # noqa: E402
from app.queue.dispatcher import Dispatcher, kick_app  # noqa: E402
from app.queue.streams import Message, StreamQueue  # noqa: E402
from app.queue.worker import Worker  # noqa: E402
from app.workers.handlers.notify import make_notify  # noqa: E402
from tests.queue_redis import GroupCheckedRedis  # noqa: E402
from tests.test_queue_worker import MemoryJobs  # noqa: E402


def fail(*_args: object, **_kwargs: object) -> Any:
    raise RuntimeError(TEXT)


async def afail(*_args: object, **_kwargs: object) -> Any:
    raise RuntimeError(TEXT)


class Idem:
    async def insert_pending(self, _record: object) -> bool:
        return True

    async def delete_pending(self, _id: object) -> None:
        return None


def app_under_test() -> Any:
    from fastapi import FastAPI
    from fastapi.responses import StreamingResponse

    async def resolve(_token: str) -> Any:
        return SimpleNamespace(id=uuid4())

    app = FastAPI()
    app.state.deps = SimpleNamespace(auth=SimpleNamespace(resolve_access_token=resolve), idem=Idem())
    app.add_exception_handler(DomainError, domain_error_handler)
    app.add_exception_handler(Exception, unhandled_error_handler)
    app.add_middleware(ApiMiddleware)
    app.add_middleware(RequestIDMiddleware)
    async def boom() -> None:
        fail()

    for method in ("GET", "POST", "PUT", "PATCH", "DELETE"):
        app.add_api_route("/api/v1/things/{id}", boom, methods=[method])
    app.add_api_route("/api/v1/internal/things", boom, methods=["POST"])

    @app.get("/api/v1/wrapped/{id}")
    async def wrapped(id: str) -> None:
        try:
            fail()
        except RuntimeError as err:
            raise internal() from err

    @app.get("/api/v1/stream/{when}")
    async def stream(when: str) -> StreamingResponse:
        if when == "before":
            fail()

        async def frames():
            yield "data: one\n\n"
            fail()

        return StreamingResponse(frames(), media_type="text/event-stream")

    return app


def call(method: str, path: str) -> Any:
    def run() -> None:
        with TestClient(app_under_test(), raise_server_exceptions=False) as client:
            client.request(method, path, headers={
                "authorization": "Bearer t", "idempotency-key": str(uuid4()), "x-request-id": "rid-1"})
    return run


def job_case(kind: str, queue: str, handler: Any) -> Any:
    async def run() -> None:
        redis = GroupCheckedRedis()
        db = MemoryJobs()
        job_id = uuid4()
        db.jobs[job_id] = {
            "id": job_id, "type": kind, "queue": queue, "status": "QUEUED", "attempts": 2, "max_attempts": 3,
            "user_id": uuid4(), "company_id": None, "conversation_id": None, "payload": {}, "checkpoint": None,
        }
        worker = Worker(StreamQueue(redis), db, "g", "c", [queue], {kind: handler}, 1)
        await redis.xgroup_create(queue, "g", id="0", mkstream=True)
        await worker.process(Message(queue, "1-0", job_id))
        assert db.jobs[job_id]["status"] == "DEAD", db.jobs[job_id]["status"]
    return lambda: asyncio.run(run())


async def chat_handler(_context: object) -> None:
    fail()


def notify_handler() -> Any:
    handle = make_notify(fail, afail)

    async def run(context: Any) -> Any:
        context.job["payload"] = {"notificationId": str(uuid4()), "userId": str(uuid4()), "kind": "AI_DONE",
                                  "title": TEXT, "body": TEXT, "target": {}, "createdAt": "2026-10-22T12:00:00Z"}
        context.job["user_id"] = context.job["payload"]["userId"]
        return await handle(context)
    return run


def chat_job() -> None:
    """The in-process chat job of a turn that fails for the last time."""
    ConversationService.graph = SimpleNamespace(astream=fail)  # type: ignore[assignment,misc]
    service = ConversationService.__new__(ConversationService)
    nothing = lambda *_args, **_kwargs: asyncio.sleep(0)  # noqa: E731
    service.jobs = SimpleNamespace(emit=nothing, finish=nothing, status=nothing)
    service._store_failed_reply = service._notify_ai_done = nothing
    asyncio.run(service._run_job({
        "id": uuid4(), "attempt": 3, "user_id": uuid4(), "conversation_id": uuid4(), "payload": {"text": TEXT}}))


def dispatcher_loop() -> None:
    async def run() -> None:
        stop = asyncio.Event()
        dispatcher = Dispatcher(StreamQueue(GroupCheckedRedis()), afail, "s", now=lambda: datetime.now(UTC))

        async def once(_now: datetime) -> None:
            stop.set()
            fail()

        dispatcher.tick = once
        for name in ("sweep_if_due", "check_alerts", "check_provider", "release_due", "run_followups"):
            setattr(dispatcher, name, lambda _now: asyncio.sleep(0))
        await asyncio.gather(*dispatcher.start_periodic(stop))
    asyncio.run(run())


def dispatcher_request() -> None:
    dispatcher = Dispatcher(StreamQueue(GroupCheckedRedis()), afail, "s")
    dispatcher.kick = afail
    with TestClient(kick_app(dispatcher), raise_server_exceptions=False) as client:
        client.post("/internal/kick", headers={"x-push-dispatch-secret": "s"})


CASES = {
    **{method: call(method, "/api/v1/things/7") for method in ("GET", "POST", "PUT", "PATCH", "DELETE")},
    "internal": call("POST", "/api/v1/internal/things"),
    "wrapped": call("GET", "/api/v1/wrapped/7"),
    "before-first-frame": call("GET", "/api/v1/stream/before"),
    "after-first-frame": call("GET", "/api/v1/stream/after"),
    "job": job_case("chat", "q:chat", chat_handler),
    "notify": job_case("notify", "q:notify", notify_handler()),
    "chat-job": chat_job,
    "dispatcher-loop": dispatcher_loop,
    "dispatcher-request": dispatcher_request,
}

results = {}
for name, case in CASES.items():
    EVENTS.clear()
    case()
    results[name] = list(EVENTS)
print("RESULTS " + json.dumps(results, ensure_ascii=False))
