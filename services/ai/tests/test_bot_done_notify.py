import asyncio
import logging
from datetime import UTC, datetime
from uuid import UUID

import httpx
import pytest

from app.harness.core_client import CoreClient, CoreError
from app.queue.done_notices import notify_doc_done
from app.queue.streams import StreamQueue
from app.queue.worker import JobCancelled, JobFailed
from app.workers.handlers.notify import make_notify
from tests.queue_redis import GroupCheckedRedis as FakeRedis
from tests.test_queue_worker import CONV, FIRST, USER, MemoryJobs, queued, worker

NOTE = UUID("55555555-5555-4555-8555-555555555555")
JOB = UUID("66666666-6666-4666-8666-666666666666")


class Core:
    def __init__(self, error=None):
        self.calls = []
        self.error = error

    async def call(self, method, path, *, user_id, json=None, **kwargs):
        self.calls.append((method, path, user_id, json))
        if self.error is not None:
            raise self.error
        return {"id": "n"}


def chat(result):
    async def handle(_ctx):
        return result
    return handle


async def run(handler, *, job_type="chat", core=None, conversation_id=CONV):
    redis = FakeRedis(decode_responses=True)
    db = MemoryJobs()
    job = queued(FIRST, conversation_id=conversation_id)
    job["type"] = job_type
    db.jobs[FIRST] = job
    box = worker(redis, db, {job_type: handler}, core=core)
    queue = StreamQueue(redis)
    await queue.add("q:chat", FIRST)
    msg = (await queue.read("ai", "worker-a", ["q:chat"], 1, 0))[0]
    outcome = await box.process(msg)
    return outcome, db, core


@pytest.mark.asyncio
async def test_finished_turn_posts_ai_done_with_the_job():
    core = Core()
    outcome, db, _ = await run(chat({"operationId": "op-1"}), core=core)
    assert outcome == "done"
    assert db.jobs[FIRST]["status"] == "DONE"
    assert core.calls == [(
        "POST",
        "/api/v1/internal/notifications/ai-done",
        str(USER),
        {"userId": str(USER), "conversationId": str(CONV), "jobId": str(FIRST)},
    )]


def ai_done(outcome=None):
    body = {"userId": str(USER), "conversationId": str(CONV), "jobId": str(FIRST)}
    if outcome:
        body["outcome"] = outcome
    return [("POST", "/api/v1/internal/notifications/ai-done", str(USER), body)]


@pytest.mark.asyncio
async def test_a_run_with_no_operation_and_a_cancel_send_nothing():
    core = Core()
    outcome, _, _ = await run(chat({}), core=core)
    assert outcome == "done"
    assert core.calls == []

    async def cancel(_ctx):
        raise JobCancelled()

    outcome, _, core = await run(cancel, core=Core())
    assert outcome == "cancelled"
    assert core.calls == []


@pytest.mark.asyncio
async def test_a_run_waiting_on_a_card_posts_waiting():
    core = Core()
    outcome, _, _ = await run(chat({"awaiting": "approval"}), core=core)
    assert outcome == "done"
    assert core.calls == ai_done("waiting")


@pytest.mark.asyncio
async def test_a_failed_run_posts_failed_for_bots_and_company_conversations():
    async def fail(_ctx):
        raise JobFailed({"message": "no"})

    outcome, db, core = await run(fail, core=Core())
    assert outcome == "failed"
    assert db.jobs[FIRST]["status"] in {"FAILED", "DEAD"}
    assert core.calls == ai_done("failed")

    outcome, _, core = await run(fail, job_type="employer_ai", core=Core())
    assert outcome == "failed"
    assert core.calls == ai_done("failed"), "core decides who hears it (push-dot/push-be#425)"


@pytest.mark.asyncio
async def test_notify_error_does_not_fail_the_job():
    core = Core(error=RuntimeError("core down"))
    outcome, db, _ = await run(chat({"operationId": "op-1"}), core=core)
    assert outcome == "done"
    assert db.jobs[FIRST]["status"] == "DONE"


@pytest.mark.asyncio
async def test_notify_job_is_not_a_turn():
    core = Core()
    outcome, _, _ = await run(chat({"operationId": "op-1"}), job_type="notify", core=core)
    assert outcome == "done"
    assert core.calls == []


@pytest.mark.asyncio
async def test_notify_timeout_warns_and_retries_once_in_background(monkeypatch, caplog):
    core = Core(error=httpx.ReadTimeout("slow"))
    exception_calls = []
    monkeypatch.setattr("app.queue.worker.logger.exception",
                        lambda *args, **kwargs: exception_calls.append(args))
    with caplog.at_level(logging.WARNING, logger="app.queue.worker"):
        outcome, db, _ = await run(chat({"operationId": "op-1"}), core=core)
        for _ in range(10):
            await asyncio.sleep(0)
            if len(core.calls) >= 2:
                break
    assert outcome == "done"
    assert db.jobs[FIRST]["status"] == "DONE"
    assert len(core.calls) == 2
    messages = [r.message for r in caplog.records if r.name == "app.queue.worker"]
    assert messages == [
        "ai-done notify failed, retrying once: ReadTimeout",
        "ai-done notify retry failed: ReadTimeout",
    ]
    assert exception_calls == []


@pytest.mark.asyncio
async def test_notify_non_transport_error_warns_without_retry(monkeypatch, caplog):
    core = Core(error=RuntimeError("core down"))
    exception_calls = []
    monkeypatch.setattr("app.queue.worker.logger.exception",
                        lambda *args, **kwargs: exception_calls.append(args))
    with caplog.at_level(logging.WARNING, logger="app.queue.worker"):
        outcome, db, _ = await run(chat({"operationId": "op-1"}), core=core)
        await asyncio.sleep(0)
    assert outcome == "done"
    assert db.jobs[FIRST]["status"] == "DONE"
    assert len(core.calls) == 1
    messages = [r.message for r in caplog.records if r.name == "app.queue.worker"]
    assert messages == ["ai-done notify failed: RuntimeError"]
    assert exception_calls == []


class KeyCore(Core):
    def __init__(self, error=None):
        super().__init__(error)
        self.keys = []

    async def call(self, method, path, *, user_id, json=None, **kwargs):
        self.keys.append(kwargs.get("idempotency_key"))
        return await super().call(method, path, user_id=user_id, json=json, **kwargs)


async def drain_retries():
    for _ in range(10):
        await asyncio.sleep(0)


@pytest.mark.asyncio
async def test_notify_429_retries_once_with_the_same_idempotency_key():
    core = KeyCore(error=CoreError(429, "BUSY", "slow down"))
    outcome, _, _ = await run(chat({"operationId": "op-1"}), core=core)
    await drain_retries()
    assert outcome == "done"
    assert len(core.calls) == 2
    assert core.keys[0] is not None
    assert core.keys[0] == core.keys[1]


@pytest.mark.asyncio
async def test_notify_5xx_retries_once():
    request = httpx.Request(
        "POST", "https://core.example/api/v1/internal/notifications/ai-done")
    error = httpx.HTTPStatusError(
        "down", request=request, response=httpx.Response(503, request=request))
    core = KeyCore(error=error)
    outcome, _, _ = await run(chat({"operationId": "op-1"}), core=core)
    await drain_retries()
    assert outcome == "done"
    assert len(core.calls) == 2
    assert core.keys[0] == core.keys[1]


@pytest.mark.asyncio
async def test_notify_400_is_not_retried():
    core = KeyCore(error=CoreError(400, "VALIDATION_ERROR", "bad"))
    outcome, _, _ = await run(chat({"operationId": "op-1"}), core=core)
    await drain_retries()
    assert outcome == "done"
    assert len(core.calls) == 1
    assert core.keys[0] is not None


@pytest.mark.asyncio
async def test_doc_done_posts_the_notification_row_with_an_idempotency_key():
    core = KeyCore(error=CoreError(503, "UNAVAILABLE", "down"))
    job = {"id": JOB, "user_id": USER, "type": "document", "payload": {}}
    now = datetime(2026, 10, 22, tzinfo=UTC)
    await notify_doc_done(core, job, {"documentId": "doc-1"}, now)
    await drain_retries()
    assert len(core.calls) == 2
    assert core.keys[0] is not None and core.keys[0] == core.keys[1]
    method, path, user_id, body = core.calls[0]
    assert (method, path, user_id) == (
        "POST", "/api/v1/internal/notifications/doc-done", str(USER))
    assert body["jobId"] == str(JOB)
    assert body["notificationId"]
    assert body["target"] == {"kind": "document", "id": "doc-1"}


@pytest.mark.asyncio
async def test_job_token_is_the_bearer_on_the_ai_done_call():
    seen = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["authorization"] = request.headers.get("authorization")
        seen["path"] = request.url.path
        seen["body"] = request.read()
        return httpx.Response(201, json={"data": {"id": "n"}})

    client = CoreClient(
        "https://core.example", "sek", job_token="job-secret", transport=httpx.MockTransport(handler))
    out = await client.call(
        "POST",
        "/api/v1/internal/notifications/ai-done",
        user_id=str(USER),
        json={"userId": str(USER), "conversationId": str(CONV), "jobId": str(JOB)},
    )
    assert out == {"id": "n"}
    assert seen["authorization"] == "Bearer job-secret"
    assert seen["path"] == "/api/v1/internal/notifications/ai-done"
    assert b"job-secret" not in seen["body"]


class NotifyQuery:
    def __init__(self, error=None):
        self.args = None
        self.error = error

    async def fetchval(self, sql, *args):
        self.args = (sql, args)
        if self.error is not None:
            raise self.error
        return args[0]

    async def fetch(self, sql, *args):
        self.fetched = (sql, args)
        return [{"token": "ExponentPushToken[abc]", "app": "push"}]

    async def execute(self, sql, *args):
        return None


@pytest.mark.asyncio
async def test_notify_stores_the_preview_and_pushes_the_first_line():
    pushed = []

    async def push(messages, refused):
        pushed.extend(messages)
        return len(messages)

    query = NotifyQuery()
    preview = "급여 명세는 비밀"
    payload = {
        "notificationId": str(NOTE), "userId": str(USER), "kind": "AI_DONE",
        "title": "Push Bot이 답했어요", "body": preview,
        "pushBody": preview,
        "target": {"kind": "bot", "id": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"},
        "createdAt": "2026-10-22T00:00:00.000Z",
        "conversationId": str(CONV),
    }
    ctx = type("Ctx", (), {"job": {"payload": payload}})()
    result = await make_notify(lambda: query, push)(ctx)
    sql, args = query.args
    assert "conversation_id" in sql
    assert args[0] == NOTE
    assert preview in args
    assert CONV in args
    assert pushed == [{
        "app": "push",
        "to": "ExponentPushToken[abc]",
        "title": "Push Bot이 답했어요",
        "body": preview,
        "data": payload["target"],
    }]
    assert result["pushed"] == 1
    assert query.fetched[1] == (USER, "bot", None)


@pytest.mark.asyncio
async def test_notify_with_an_app_asks_only_for_that_apps_devices():
    async def push(messages, refused):
        return len(messages)

    query = NotifyQuery()
    payload = {
        "notificationId": str(NOTE), "userId": str(USER), "kind": "AI_DONE", "title": "t", "body": "b",
        "target": {"kind": "code_session", "id": "s"}, "createdAt": "2026-10-22T00:00:00.000Z", "app": "push-bot",
    }
    await make_notify(lambda: query, push)(type("Ctx", (), {"job": {"payload": payload}})())
    assert "d.app = $3" in query.fetched[0]
    assert query.fetched[1] == (USER, "bot", "push-bot")


class Gone(Exception):
    sqlstate = "23503"


@pytest.mark.asyncio
async def test_notify_drops_the_push_when_the_thread_is_gone():
    pushed = []

    async def push(messages, refused):
        pushed.extend(messages)
        return len(messages)

    query = NotifyQuery(error=Gone("fk"))
    payload = {
        "notificationId": str(NOTE), "userId": str(USER), "kind": "AI_DONE",
        "title": "Bot이 답했어요", "body": "x", "pushBody": "x",
        "target": {"kind": "bot", "id": "b"}, "createdAt": "2026-10-22T00:00:00.000Z",
        "conversationId": str(CONV),
    }
    ctx = type("Ctx", (), {"job": {"payload": payload}})()
    result = await make_notify(lambda: query, push)(ctx)
    assert result == {"notificationId": str(NOTE), "pushed": 0}
    assert pushed == []
