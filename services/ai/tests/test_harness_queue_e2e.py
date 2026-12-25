from __future__ import annotations

import json
from uuid import UUID

import httpx
import pytest

from app.harness.core_client import CoreClient
from app.harness.jobs import run_queue_turn
from app.harness.runtime import HarnessRuntime
from app.workers.handlers.chat import chat, configure_harness
from push_bot.worker import QUEUES as AI_WORKER_QUEUES
from tests.harness_fakes import CONV, USER, Rows, ScriptedLC, managed_ai, service
from tests.queue_redis import GroupCheckedRedis as FakeRedis
from tests.test_queue_worker import MemoryJobs, queued, worker

POSTING = "11111111-1111-4111-8111-111111111111"
MESSAGE_JOB = UUID("a1000000-0000-4000-8000-000000000001")
RESUME_JOB = UUID("b2000000-0000-4000-8000-000000000002")


def _job(job_id: UUID, payload: dict) -> dict:
    job = queued(job_id, conversation_id=CONV, user_id=USER)
    job["payload"] = {"ai": managed_ai(), "access_mode": "AUTO", "context": {}, **payload}
    return job


async def _deliver(box, db, job: dict) -> str:
    db.jobs[job["id"]] = job
    await box.queue.add("q:chat", job["id"])
    msg = (await box.queue.read("ai", "worker-a", ["q:chat"], 1, 0))[0]
    return await box.process(msg)


@pytest.mark.asyncio
async def test_harness_turn_on_the_redis_worker_runs_an_approved_tool_once(monkeypatch):
    monkeypatch.setenv("QUEUE_BACKEND", "redis")
    ScriptedLC.replies = [
        {"tool_calls": [{"name": "apply_to_posting", "id": "call-1", "type": "tool_call",
                         "args": {"posting_id": POSTING}}]},
        {"content": "지원했어요"},
    ]
    applies = []

    def core(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/apply"):
            applies.append(request.headers["idempotency-key"])
        return httpx.Response(200, json={"data": {"ok": True}})

    svc = service(Rows())
    runtime = HarnessRuntime(svc, model_cls=ScriptedLC)
    runtime._core = CoreClient("http://core.test", "secret", httpx.MockTransport(core))
    svc.graph = runtime
    db = MemoryJobs()

    async def cancelled(job_id):
        return False

    configure_harness(lambda ctx: run_queue_turn(svc, ctx, cancelled))
    try:
        await _flow(svc, db, applies)
    finally:
        configure_harness(None)


async def _flow(svc, db, applies):
    box = worker(FakeRedis(decode_responses=True), db, {"chat": chat}, queues=list(AI_WORKER_QUEUES))

    assert await _deliver(box, db, _job(MESSAGE_JOB, {"text": "이 공고에 지원해줘"})) == "done"
    kinds = [kind for kind, _ in db.events[MESSAGE_JOB]]
    assert "approval" in kinds
    assert db.events[MESSAGE_JOB][-1] == ("done", {"awaiting": "approval"})
    approval_id = next(payload["id"] for kind, payload in db.events[MESSAGE_JOB] if kind == "approval")
    assert applies == []

    resume = _job(RESUME_JOB, {"text": "", "resume": {"approvalId": approval_id, "optionId": "approve"}})
    assert await _deliver(box, db, resume) == "done"
    done = db.events[RESUME_JOB][-1]
    assert done[0] == "done"
    reply = svc.messages[-1]
    assert (reply.role, reply.text) == ("ASSISTANT", "지원했어요")
    assert done[1]["operation"]["result"]["value"] == {"assistantMessageId": str(reply.id), "approvalIds": []}
    frame = json.dumps(done[1], ensure_ascii=False)
    assert reply.text not in frame and str(CONV) not in frame

    resume["status"] = "QUEUED"
    assert await _deliver(box, db, resume) == "done"
    assert len(applies) == 1
    assert svc.ai.reserved == [str(MESSAGE_JOB), str(RESUME_JOB)]
    assert len(svc.ai.settled) == 2


class _Graph:
    def __init__(self, chunks):
        self.chunks = chunks

    async def astream(self, state, config=None, stream_mode=None):
        for chunk in self.chunks:
            yield chunk


class _Ctx:
    def __init__(self):
        self.job = {"id": MESSAGE_JOB, "user_id": USER, "conversation_id": CONV, "payload": {}}
        self.events = []

    async def emit(self, kind, body):
        self.events.append((kind, body))


@pytest.mark.asyncio
async def test_queue_worker_done_row_carries_the_sources_the_turn_read():
    found = [{"kind": "posting", "id": POSTING, "title": "백엔드"}]
    ctx = _Ctx()

    async def cancelled(job_id):
        return False

    svc = type("Svc", (), {"graph": _Graph([("values", {"operation": {"id": "op-1"}, "sources": found})])})()
    result = await run_queue_turn(svc, ctx, cancelled)
    assert ctx.events == [("done", {"operation": {"id": "op-1"}, "sources": found})]
    assert result == {"operationId": "op-1"}

    quiet = _Ctx()
    svc.graph = _Graph([("values", {"operation": {"id": "op-2"}})])
    await run_queue_turn(svc, quiet, cancelled)
    assert quiet.events == [("done", {"operation": {"id": "op-2"}})]
