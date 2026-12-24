"""The provider refuses a chat turn because its account has no money left (HTTP 402): one plain sentence, no hold left
and no credit taken for the refused request. Real worker and Postgres (BILLING_PG_URL), skips elsewhere."""
from __future__ import annotations

import json
import os
from uuid import uuid4

import httpx
import pytest
from fakeredis.aioredis import FakeRedis

asyncpg = pytest.importorskip("asyncpg")

from app.clock import utcnow
from app.db import DB, _init_conn
from app.harness import jobs
from app.harness.model import GateModel
from app.harness.runtime import HarnessRuntime
from app.infrastructure.store_chat_jobs import ChatJobStore, QueueJobs
from app.queue.circuit import FAIL_THRESHOLD, ProviderCircuit
from app.queue.credits import release_job, settle_job
from app.queue.streams import StreamQueue
from app.queue.worker import Worker
from tests.harness_fakes import Rows, service
from tests.permits import PERMIT
from tests.test_credits_settle_pg import available, grant, job, pg  # noqa: F401 (pg: fixture)
from tests.test_reported_cost import DEEPSEEK, _Gate, _Lines, _usage
from tests.test_turn_charge_pg import _open_holds

GRANT = 100_000
NO_FUNDS = {"error": {"message": "This request requires more credits, or fewer max_tokens. To increase, visit "
                                 "https://openrouter.ai/settings/credits", "code": 402}}
SAID = {
    "ko": "지금은 답을 만들 수 없어요. 잠시 뒤 다시 해 주세요.",
    "en": "I can't answer right now. Please try again later.",
}
FREE = {"ko": " 크레딧은 차감되지 않았어요.", "en": " No credits were used."}


class _Empty(httpx.AsyncBaseTransport):
    """402 for every request; with `paid`, the first one answers with a tool call that costs that much."""

    def __init__(self, paid=None):
        self.paid = paid

    async def handle_async_request(self, request):
        usage, self.paid = self.paid, None
        if usage is None:
            return httpx.Response(402, json=NO_FUNDS, request=request)
        chunk = {"id": "gen-1", "object": "chat.completion.chunk", "created": 1, "model": "m"}
        call = {"index": 0, "id": "c1", "type": "function", "function": {"name": "no_such_tool", "arguments": "{}"}}
        lines = [{**chunk, "choices": [{"index": 0, "delta": {"role": "assistant", "tool_calls": [call]}}]},
                 {**chunk, "choices": [{"index": 0, "delta": {}, "finish_reason": "tool_calls"}], "usage": usage}]
        return httpx.Response(200, headers={"content-type": "text/event-stream"}, request=request,
                              stream=_Lines(lines, False))


class _RealHolds(_Gate):
    """The scripted gate with the real reservation and charge."""

    def __init__(self, real):
        super().__init__()
        self.db = real.db
        for name in ("_reserve", "raise_hold", "_settle", "_release"):
            setattr(self, name, getattr(real, name))


@pytest.fixture(autouse=True)
def _redis_queue(monkeypatch):
    monkeypatch.setenv("QUEUE_BACKEND", "redis")
    monkeypatch.setattr(GateModel, "permit", lambda self: PERMIT)


async def _run(pool, user, text, *, paid=None, bot=False, redis=None):
    """One queued chat turn through the real worker. Returns what the app and the books got."""
    from app.domain.services.ai import AIGate

    jid = await job(pool, user, 10_000, 0, status="QUEUED")
    payload = {"text": text, "ai": {"provider": "OPENAI", "model": DEEPSEEK, "effort": "LOW"},
               "access_mode": "AUTO", "context": {}}
    cid = uuid4()
    await pool.execute("INSERT INTO conversations (id, user_id) VALUES ($1, $2)", cid, user)
    await pool.execute("UPDATE ai_jobs SET payload = $2, conversation_id = $3 WHERE id = $1",
                       jid, json.dumps(payload), cid)
    rows = Rows({"company_id": None, "resume_state": None,
                 **({"bot_id": uuid4(), "bot_name": "Push Bot"} if bot else {})})
    svc = service(rows)
    # The worker reads JSON columns as the app does; the shared helpers write them as text.
    app_pool = await asyncpg.create_pool(os.environ["BILLING_PG_URL"], min_size=1, max_size=4, init=_init_conn)
    db = DB(app_pool)
    svc.ai = _RealHolds(AIGate(db, "k", None))
    svc.graph = HarnessRuntime(svc, http_async_client=httpx.AsyncClient(transport=_Empty(paid)))

    async def turn(ctx):
        return await jobs.run_queue_turn(svc, ctx, lambda _id: _no())

    async def settle(_db, job_id):
        async with pool.acquire() as conn:
            await settle_job(conn, job_id, utcnow())

    async def release(_db, job_id):
        async with pool.acquire() as conn:
            await release_job(conn, job_id, utcnow())

    redis = redis or FakeRedis(decode_responses=True)
    queue = StreamQueue(redis)
    worker = Worker(queue, QueueJobs(ChatJobStore(db)), "ai", "w", ["q:chat"], {"chat": turn}, 1,
                    settle=settle, release=release, circuit=ProviderCircuit(redis, db=db))
    await queue.add("q:chat", str(jid))
    [message] = await worker.next_messages()
    outcome = await worker.process(message)
    await app_pool.close()
    events = await pool.fetch("SELECT type, payload FROM chat_events WHERE job_id = $1 ORDER BY id", jid)
    hold = await pool.fetchrow(
        "SELECT status, settled_micro FROM credit_reservations WHERE job_id = $1", jid)
    return {
        "outcome": outcome,
        "events": [(e["type"], json.loads(e["payload"])) for e in events],
        "stored": [m.text for m in svc.messages if m.role == "ASSISTANT"],
        "hold": (hold["status"], hold["settled_micro"]),
    }


async def _no():
    return False


@pytest.mark.parametrize("bot", [False, True], ids=["chat", "push-bot"])
@pytest.mark.parametrize(("text", "lang"), [("안녕하세요", "ko"), ("Can you help me with this?", "en")])
async def test_a_refused_turn_says_one_plain_sentence_and_takes_nothing(pg, bot, text, lang):  # noqa: F811
    pool, new_user, _ = pg
    user = await new_user()
    await grant(pool, GRANT, user=user)
    got = await _run(pool, user, text, bot=bot)
    said = SAID[lang] + FREE[lang]
    assert got["outcome"] == "failed"
    tokens = "".join(body["text"] for kind, body in got["events"] if kind == "token")
    [error] = [body["error"] for kind, body in got["events"] if kind == "error"]
    assert (tokens, error["code"], error["message"]) == (said, "PROVIDER_ERROR", said)
    assert got["stored"] == [said]
    assert got["hold"] == ("RELEASED", 0)
    assert await available(pool, user) == GRANT
    assert await _open_holds(pool, user) == 0


async def test_a_paid_request_before_the_refusal_is_the_only_charge(pg):  # noqa: F811
    pool, new_user, _ = pg
    user = await new_user()
    await grant(pool, GRANT, user=user)
    got = await _run(pool, user, "안녕하세요", paid=_usage(100, 10, 0.001))
    assert got["hold"] == ("RELEASED", 2_500)
    assert await available(pool, user) == GRANT - 2_500
    assert await _open_holds(pool, user) == 0
    [error] = [body["error"] for kind, body in got["events"] if kind == "error"]
    assert error["message"] == SAID["ko"]


async def test_the_turn_that_opens_the_circuit_leaves_no_hold(pg):  # noqa: F811
    pool, new_user, _ = pg
    redis = FakeRedis(decode_responses=True)
    results = []
    for _ in range(FAIL_THRESHOLD):
        user = await new_user()
        await grant(pool, GRANT, user=user)
        results.append((user, await _run(pool, user, "안녕하세요", redis=redis)))
    await pool.execute("DELETE FROM provider_blocks")
    user, got = results[-1]
    assert [body["error"]["message"] for kind, body in got["events"] if kind == "error"] == [SAID["ko"] + FREE["ko"]]
    assert (got["outcome"], got["hold"]) == ("failed", ("RELEASED", 0))
    # The circuit is open, and this job is not waiting to answer a second time.
    assert await ProviderCircuit(redis).is_open("OPENAI")
    assert await StreamQueue(redis).delayed_job_ids() == set()
    assert await pool.fetchval("SELECT status FROM ai_jobs WHERE user_id = $1", user) == "FAILED"
    assert await _open_holds(pool, user) == 0
