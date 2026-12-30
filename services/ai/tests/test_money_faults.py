"""Money paths when a write or a lookup beside them fails: the person keeps the answer and the hold goes back."""
from __future__ import annotations

from types import SimpleNamespace
from uuid import uuid4

import httpx
import pytest

from app.domain import entities as ent
from app.domain.errors import DomainError, provider_error
from app.domain.services import ai as ai_service
from app.domain.services.ai import AIGate
from app.queue.completion import BACKGROUND_TYPES
from tests.queue_redis import GroupCheckedRedis as FakeRedis
from tests.stubs import FakeDB, StubAiUsageStore, StubChatCompleter, StubUserStore
from tests.test_ai import _user
from tests.test_queue_worker import FIRST, MemoryJobs, StreamQueue, queued, worker


def _gate(chat=None, usage=None):
    gate = AIGate(FakeDB(), "sk-managed", chat or StubChatCompleter(text="ok"))
    gate.users = StubUserStore(_user("PRO"))
    gate.usage = usage or StubAiUsageStore()
    return gate


class _Look:
    async def fetchrow(self, *_args, **_kwargs):
        return {"user_id": uuid4(), "company_id": None, "amount_micro": 0, "others": 0}


class _DB:
    def q(self):
        return _Look()

    async def run(self, work):
        await work()


def _ai():
    return ent.AiOptions(provider="OPENAI", model="m", effort="LOW")


async def test_an_answer_is_returned_when_its_cost_cannot_be_written():
    class CannotSettle(StubAiUsageStore):
        async def settle(self, *args, **kwargs):
            raise RuntimeError("database is away")

    done = await _gate(usage=CannotSettle()).complete(uuid4(), _ai(), "s", "u")
    assert done.text == "ok"


async def test_a_refused_call_gives_its_hold_back_when_the_failure_cannot_be_noted():
    class Refusing(StubChatCompleter):
        async def chat(self, *args, **kwargs):
            raise provider_error("refused")

    class CannotNote(StubAiUsageStore):
        async def fail(self, *args, **kwargs):
            raise RuntimeError("database is away")

    usage = CannotNote()
    with pytest.raises(DomainError) as refused:
        await _gate(chat=Refusing(text=""), usage=usage).complete(uuid4(), _ai(), "s", "u")
    assert refused.value.code == "PROVIDER_ERROR"
    assert [(row.status, row.cost_micro_credits) for row in usage.items] == [(ent.USAGE_RELEASED, 0)]


class _Locked(Exception):
    sqlstate = "55P03"


@pytest.mark.parametrize(("error", "passes"), [(_Locked(), True), (RuntimeError("database is away"), False)])
async def test_only_a_busy_owner_row_lets_a_call_go_without_a_higher_hold(monkeypatch, error, passes):
    async def refuse(*args, **kwargs):
        raise error

    monkeypatch.setattr(ai_service, "queue_backend", lambda: "redis")
    monkeypatch.setattr("app.queue.credits.raise_hold", refuse)
    gate = _gate()
    gate.db = _DB()
    call = gate.raise_hold(uuid4(), uuid4(), 100)
    if passes:
        assert await call is None
    else:
        with pytest.raises(RuntimeError):
            await call


async def test_a_hold_look_that_cannot_be_read_is_an_internal_error(monkeypatch):
    class Down:
        def q(self):
            return self

        async def fetchrow(self, *_args, **_kwargs):
            raise RuntimeError("database is away")

        async def run(self, work):
            raise AssertionError("a failed look must not open a transaction")

    monkeypatch.setattr(ai_service, "queue_backend", lambda: "redis")
    gate = _gate()
    gate.db = Down()
    with pytest.raises(DomainError) as err:
        await gate.raise_hold(uuid4(), uuid4(), 100)
    assert err.value.code == "INTERNAL"
    assert isinstance(err.value.__cause__, RuntimeError)


async def test_one_lookup_that_cannot_connect_does_not_leave_the_others_uncharged(monkeypatch):
    charged = []

    async def keep(q, store, row, job_id, **tried):
        charged.append(row.input_tokens)

    async def answer(request):
        if request.url.params["id"] == "gen-1":
            raise httpx.ConnectError("no route")
        return httpx.Response(200, json={"data": {"total_cost": 0.001, "native_tokens_prompt": 8, "native_tokens_completion": 1}})

    gate = _gate()
    gate.db = _DB()
    gate.config = SimpleNamespace(ai_base_url="http://llm.test/api/v1")
    monkeypatch.setattr(ai_service, "_RECORD_DELAYS_S", (0,))
    monkeypatch.setattr("app.queue.credits.charge_late", keep)
    turn = {"owner": (uuid4(), uuid4()), "unreported": {"gen-1": "m", "gen-2": "m"}}
    await gate.charge_unreported(turn, httpx.MockTransport(answer))
    assert charged == [8]
    assert list(turn["unreported"]) == ["gen-1"]


async def test_a_job_fails_and_gives_its_hold_back_when_its_error_event_cannot_be_sent():
    class CannotEmit(MemoryJobs):
        async def emit(self, job_id, kind, payload):
            raise RuntimeError("database is away")

    async def broken(ctx):
        raise DomainError(422, "VALIDATION_ERROR", "no")

    released = []

    async def release(db, job_id):
        released.append(job_id)

    redis, db = FakeRedis(decode_responses=True), CannotEmit()
    db.jobs[FIRST] = queued(FIRST)
    await StreamQueue(redis).add("q:chat", FIRST)
    box = worker(redis, db, {"chat": broken}, release=release)
    [message] = await box.queue.read("ai", "worker-a", ["q:chat"], 1, 0)
    await box.process(message)
    assert db.jobs[FIRST]["status"] == "FAILED"
    assert released == [FIRST]


async def test_a_finished_background_job_saves_what_was_made():
    saved = []

    class Background(MemoryJobs):
        async def finish_background(self, job, result, now):
            saved.append(result)
            await self.finish(job["id"], result, now)

    async def made(ctx):
        return {"text": "made"}

    redis, db = FakeRedis(decode_responses=True), Background()
    kind = sorted(BACKGROUND_TYPES)[0]
    db.jobs[FIRST] = {**queued(FIRST, "q:document"), "type": kind}
    await StreamQueue(redis).add("q:document", FIRST)
    box = worker(redis, db, {kind: made})
    [message] = await box.queue.read("ai", "worker-a", ["q:document"], 1, 0)
    await box.process(message)
    assert saved == [{"text": "made"}]
