"""Credits taken = the cost OpenRouter reports for each request x 2.5, on the real request path."""
from __future__ import annotations

import asyncio
import json
import math
from types import SimpleNamespace
from uuid import uuid4

import httpx
import pytest
from langchain_core.messages import HumanMessage

from app.domain import entities as ent
from app.domain.errors import DomainError
from app.domain.services import ai as ai_service
from app.domain.services.ai import AIGate
from app.harness.memory import _invoke
from app.harness.model import GateModel, settle_turn
from tests.harness_fakes import USER, Gate
from tests.permits import PERMIT

DEEPSEEK = "deepseek/deepseek-v4.1-flash-1017"
SONNET = "anthropic/claude-sonnet-5-5"


def _usage(prompt, out, cost, *, read=0, write=0, model_cost=None) -> dict:
    return {"prompt_tokens": prompt, "completion_tokens": out, "total_tokens": prompt + out, "cost": cost,
            "prompt_tokens_details": {"cached_tokens": read, "cache_write_tokens": write},
            "cost_details": {"upstream_inference_cost": cost if model_cost is None else model_cost}}


class _OpenRouter(httpx.AsyncBaseTransport):
    """Answers each request from the script: a usage, None for a stream cut before its usage, or a status."""

    def __init__(self, *script):
        self.script = list(script)
        self.asked: list[str] = []

    async def handle_async_request(self, request):
        body = json.loads(await request.aread())
        self.asked.append(body["model"])
        step = self.script.pop(0)
        if isinstance(step, int):
            return httpx.Response(step, json={"error": {"message": "busy"}}, request=request)
        name = f"gen-{len(self.asked)}"
        if not body.get("stream"):
            choice = {"index": 0, "message": {"role": "assistant", "content": "OTHER"}, "finish_reason": "stop"}
            return httpx.Response(200, json={"id": name, "object": "chat.completion", "created": 1, "model": "m",
                                             "choices": [choice], "usage": step}, request=request)
        chunk = {"id": name, "object": "chat.completion.chunk", "created": 1, "model": "m"}
        lines = [{**chunk, "choices": [{"index": 0, "delta": {"role": "assistant", "content": "안녕"}}]}]
        if step is not None:
            lines.append({**chunk, "choices": [{"index": 0, "delta": {"content": ""}, "finish_reason": "stop"}],
                          "usage": step})
        return httpx.Response(
            200, headers={"content-type": "text/event-stream"}, request=request, stream=_Lines(lines, step is None))


class _Lines(httpx.AsyncByteStream):
    def __init__(self, lines, cut):
        self.lines, self.cut = lines, cut

    async def __aiter__(self):
        for line in self.lines:
            yield b"data: " + json.dumps(line).encode() + b"\n\n"
        if self.cut:
            raise httpx.ReadError("cut")
        yield b"data: [DONE]\n\n"


class _Gate(Gate):
    """The gate of a turn with the real way to charge."""

    def __init__(self):
        super().__init__()
        self.charged: list[int] = []

    async def check(self, user_id, ai):
        """Keep the model the test asked for."""

    def _levers_config(self):
        from app.config import Config
        return Config(managed_ai_key="k", ai_base_url="http://llm.test")

    async def _settle(self, usage_id, model, input_tokens, output_tokens, generation=None, *, cost=None):
        self.charged.append(ent.credits_for(cost))


def _turn(name, *script):
    gate, router = _Gate(), _OpenRouter(*script)
    model = GateModel(gate, USER, ent.AiOptions(provider="OPENAI", model=name, effort="LOW"), "job", {},
                      http_async_client=httpx.AsyncClient(transport=router))
    model.permit = lambda: PERMIT
    return gate, router, model


async def _say(model):
    return [chunk async for chunk in model.astream([HumanMessage("hi")])]


@pytest.mark.parametrize(("name", "usages"), [
    (DEEPSEEK, [_usage(12_070, 46, 0.0018381)]),
    (DEEPSEEK, [_usage(12_068, 94, 0.0027999), _usage(12_400, 60, 0.00022799, read=12_032)]),
    # Claude: the first request writes the cache, the next ones read it.
    (SONNET, [_usage(17_800, 200, 0.0465, write=17_790), _usage(18_100, 150, 0.0040, read=17_790, write=300)]),
])
async def test_a_turn_is_charged_two_and_a_half_times_the_reported_cost(name, usages):
    gate, _router, model = _turn(name, *usages)
    for _ in usages:
        await _say(model)
    await settle_turn(gate, model.turn, True)
    dollars = sum(usage["cost"] for usage in usages)
    assert gate.charged[0] == pytest.approx(dollars * 2.5e6, abs=1)


async def test_both_ways_to_call_the_model_keep_the_cost():
    _gate, _router, model = _turn(DEEPSEEK, _usage(100, 10, 0.001), _usage(100, 10, 0.002))
    await model.ainvoke([HumanMessage("hi")])
    await _say(model)
    assert model.turn["spent"] == 3000


async def test_a_small_step_is_charged_at_its_own_cost_inside_a_claude_turn():
    _gate, _router, model = _turn(SONNET, _usage(1_000, 10, 0.0021))
    await _say(model)
    small = _OpenRouter(_usage(500, 2, 0.00012))

    class Small:
        def __new__(cls, **kwargs):
            from app.framework.models import _asking_model
            chat = _asking_model()(**kwargs, http_async_client=httpx.AsyncClient(transport=small))
            chat._permit = PERMIT
            return chat

    model.cls = Small
    await _invoke(model, [HumanMessage("FLOW or OTHER")])
    assert small.asked[0].startswith("deepseek/")
    assert model.turn["spent"] == 2220


@pytest.mark.parametrize("cost", [0, None, "0.01", float("nan"), -1, True])
def test_a_cost_that_cannot_be_right_uses_the_table_with_cache_prices(cost, caplog):
    usage = {"input_tokens": 20_000, "output_tokens": 100, "cache_read": 15_000, "cache_write": 4_000, "cost_usd": cost}
    # 1,000 x 2 + 100 x 10 + 15,000 x 0.1 + 4,000 x 2.5 micro-dollars
    assert ent.model_cost_micro(SONNET, usage) == 14_500
    assert "ai.cost_missing" in caplog.text


def test_a_request_without_tokens_costs_nothing(caplog):
    assert ent.model_cost_micro(SONNET, {"cost_usd": 0}) == 0
    assert not caplog.text


async def test_a_web_search_is_charged_without_the_search_fee():
    _gate, _router, model = _turn(DEEPSEEK, _usage(1_393, 11, 0.0074311, model_cost=0.0004311))
    model.ai = model.ai.model_copy(update={"web_search": True})
    await _say(model)
    assert model.turn["spent"] == pytest.approx(431.1)


async def test_a_busy_provider_then_an_answer_charges_only_the_answer():
    gate, router, model = _turn(DEEPSEEK, 429, _usage(100, 10, 0.001))
    await _say(model)
    await settle_turn(gate, model.turn, True)
    assert len(router.asked) == 2 and gate.charged == [2500]


def _service(record, status=200):
    rows: list = []
    asked: list = []

    async def answer(request):
        asked.append(str(request.url))
        return httpx.Response(status, json={"data": record})

    class DB:
        def q(self):
            return None

        async def run(self, work):
            await work()

    gate = AIGate.__new__(AIGate)
    gate.db, gate.usage, gate.managed_key = DB(), None, "k"
    gate.config = SimpleNamespace(ai_base_url="http://llm.test/api/v1")
    return gate, rows, asked, httpx.MockTransport(answer)


async def test_a_cut_request_is_charged_from_the_record_openrouter_keeps(monkeypatch):
    _gate, _router, model = _turn(DEEPSEEK, _usage(100, 10, 0.001), None)
    await _say(model)
    with pytest.raises(DomainError):
        await _say(model)
    assert model.turn["unreported"] == {"gen-2": DEEPSEEK}
    assert model.turn["spent"] == 1000

    service, rows, asked, transport = _service(
        {"total_cost": 0.000186, "native_tokens_prompt": 8, "native_tokens_completion": 153, "native_tokens_cached": 0})

    async def keep(_conn, _store, row, job_id, **_tried):
        rows.append((row, job_id))

    monkeypatch.setattr(ai_service, "_RECORD_DELAYS_S", (0, 0))
    monkeypatch.setattr("app.queue.credits.charge_late", keep)
    model.turn["owner"] = (uuid4(), "job")
    await service.charge_unreported(model.turn, transport)
    assert asked == ["http://llm.test/api/v1/generation?id=gen-2"]
    [(row, job_id)] = rows
    assert (row.cost_micro_credits, row.input_tokens, row.output_tokens, job_id) == (math.ceil(186 * 2.5), 8, 153, "job")
    assert model.turn["unreported"] == {}


async def test_a_cut_request_without_a_record_stays_free(monkeypatch, caplog):
    service, rows, asked, transport = _service({}, status=404)
    monkeypatch.setattr(ai_service, "_RECORD_DELAYS_S", (0, 0))
    turn = {"owner": (uuid4(), "job"), "unreported": {"gen-9": DEEPSEEK}}
    await service.charge_unreported(turn, transport)
    assert len(asked) == 2 and rows == []
    assert "stay free" in caplog.text


async def test_the_end_of_a_turn_starts_the_late_charge(monkeypatch):
    started: list = []

    class Late(_Gate):
        async def charge_unreported(self, turn):
            started.append(dict(turn["unreported"]))

    await settle_turn(Late(), {"unreported": {"gen-1": DEEPSEEK}}, False)
    await asyncio.sleep(0)
    assert started == [{"gen-1": DEEPSEEK}]
