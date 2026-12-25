from __future__ import annotations

import asyncio
import json
from typing import ClassVar

import pytest
from langchain_core.language_models import BaseChatModel
from langchain_core.messages import AIMessage, AIMessageChunk, HumanMessage
from langchain_core.outputs import ChatGeneration, ChatResult
from pydantic import BaseModel

from app.config import Config
from app.domain import entities as ent
from app.framework.provider_failure import ProviderHttpError
from app.harness.evidence_loop import stats
from app.harness.evidence_loop.stage import Task, run_stage
from app.harness.evidence_loop.subagent import LIGHT_MODEL, light_model, mid_model, single_call
from app.harness.model import GateModel, settle_turn
from tests.harness_fakes import USER, Gate, ScriptedLC, managed_ai


class _SlowGate(Gate):
    """Yields inside check and reserve, the way the real gate awaits the DB."""

    def __init__(self):
        super().__init__()
        self.checks = 0

    async def check(self, user_id, ai):
        self.checks += 1
        await asyncio.sleep(0.01)
        await super().check(user_id, ai)

    async def _reserve(self, *args, **kwargs):
        await asyncio.sleep(0.01)
        return await super()._reserve(*args, **kwargs)


def _main(gate, turn) -> GateModel:
    return GateModel(gate, USER, ent.AiOptions(**managed_ai()), "job", turn, cls=ScriptedLC)


async def test_three_parallel_first_calls_make_one_reservation():
    ScriptedLC.replies = []
    gate, turn = _SlowGate(), {}
    main = _main(gate, turn)
    light = light_model(main)
    await asyncio.gather(*(model.ainvoke([HumanMessage("hi")]) for model in (light, light, light)))
    assert len(gate.reserved) == 1 and gate.checks == 1
    assert turn["model"] == "anthropic/claude-sonnet-5-5" and main.ai.model == "anthropic/claude-sonnet-5-5"


async def test_usage_is_recorded_by_tier():
    ScriptedLC.replies = []
    turn: dict = {}
    main = _main(Gate(), turn)
    await main.ainvoke([HumanMessage("hi")])
    await light_model(main).ainvoke([HumanMessage("hi")])
    mid = mid_model(main)
    await mid.ainvoke([HumanMessage("hi")])
    await mid.bind_tools([]).ainvoke([HumanMessage("hi")])
    assert turn["tiers"] == {"main": {"calls": 1, "in": 10, "out": 5}, "light": {"calls": 1, "in": 10, "out": 5},
                             "mid": {"calls": 2, "in": 20, "out": 10}}
    assert (turn["input_tokens"], turn["output_tokens"]) == (40, 20)
    summary = stats.summary(turn)
    assert "lock" not in json.dumps(summary) and summary["tiers"]["mid"]["calls"] == 2


def test_derived_tiers_keep_the_turn_and_change_only_what_they_must():
    turn = {"checked": True}
    main = GateModel(Gate(), "u", ent.AiOptions(provider="OPENAI", model="anthropic/x", effort="HIGH",
                                                web_search=True), "job", turn)
    light, mid = light_model(main), mid_model(main)
    assert (light.tier, light.ai.model) == ("light", LIGHT_MODEL)
    assert (mid.tier, mid.ai.model, mid.ai.effort, mid.ai.web_search) == ("mid", "anthropic/x", "LOW", False)
    assert light.turn is turn and mid.turn is turn and main.tier == "main" and main.ai.effort == "HIGH"
    plain = object()
    assert light_model(plain) is None and mid_model(plain) is plain


def test_stage_marks():
    turn: dict = {}
    stats.mark(turn, "stage_one", 1.23456, ["company"])
    assert stats.summary(turn)["stages"] == [{"stage": "stage_one", "seconds": 1.235, "late": ["company"]}]


class _Rows:
    """ai_usage rows under the SQL status rules: settle RESERVED/SETTLED, release RESERVED."""

    def __init__(self):
        self.rows: dict = {}
        self.releases = 0

    async def settle(self, id_, input_tokens, output_tokens, cost, generation=None):
        row = self.rows[id_]
        if row["status"] in ("RESERVED", "SETTLED"):
            row.update(status="SETTLED", tokens=(input_tokens, output_tokens))

    async def release(self, id_, generation=None):
        self.releases += 1
        if self.rows[id_]["status"] == "RESERVED":
            self.rows[id_]["status"] = "RELEASED"


class _BilledGate(Gate):
    def __init__(self):
        super().__init__()
        self.usage = _Rows()
        self.reserved_models: list[str] = []

    async def _reserve(self, user_id, ai, *args, **kwargs):
        self.reserved_models.append(ai.model)
        usage_id = await super()._reserve(user_id, ai, *args, **kwargs)
        self.usage.rows[usage_id] = {"status": "RESERVED", "tokens": (0, 0)}
        return usage_id

    async def _settle(self, usage_id, model, input_tokens, output_tokens, generation=None, *, cost=None):
        await self.usage.settle(usage_id, input_tokens, output_tokens, 0, generation)

    async def _release(self, usage_id, generation=None):
        await self.usage.release(usage_id, generation)


class _Provider(BaseChatModel):
    """A provider behind the real callback path: a system prompt holding "BOOM" fails the call."""

    @property
    def _llm_type(self) -> str:
        return "fake-provider"

    def _generate(self, messages, stop=None, run_manager=None, **kwargs):
        if "BOOM" in str(messages[0].content):
            raise RuntimeError("provider down")
        usage = {"input_tokens": 100, "output_tokens": 50, "total_tokens": 150}
        reply = AIMessage(content='{"ok": true}', usage_metadata=usage)
        return ChatResult(generations=[ChatGeneration(message=reply)])


def _provider(**_kwargs):
    return _Provider()


async def test_one_failed_subagent_call_does_not_free_the_turn():
    gate, turn = _BilledGate(), {}
    main = GateModel(gate, USER, ent.AiOptions(**managed_ai()), "job", turn, cls=_provider)
    light = light_model(main)
    staged = await run_stage([Task("bad", lambda: single_call(light, "BOOM", {})),
                              Task("good", lambda: single_call(light, "fine", {}))])
    assert staged["failed"] == ["bad"]
    await main.ainvoke([HumanMessage("hi")])
    await settle_turn(gate, turn, ok=True)
    assert gate.usage.rows[turn["usage_id"]] == {"status": "SETTLED", "tokens": (200, 100)}
    assert gate.usage.releases == 0


async def test_a_light_first_call_reserves_under_the_main_model():
    gate, turn = _BilledGate(), {}
    main = GateModel(gate, USER, ent.AiOptions(**managed_ai()), "job", turn, cls=_provider)
    await light_model(main).ainvoke([HumanMessage("hi")])
    await main.ainvoke([HumanMessage("hi")])
    assert gate.reserved_models == ["anthropic/claude-sonnet-5-5"]


_RETRY_MODEL = "deepseek/deepseek-v4.1-flash-1017"
_RETRY_USAGE = {"input_tokens": 100_000, "output_tokens": 50_000, "total_tokens": 150_000}


class _Found(BaseModel):
    ok: bool


class _BusyFirst:
    """The first call of the test answers 429; every later one answers."""

    models: ClassVar[list[str]] = []

    def __init__(self, **kwargs):
        type(self).models.append(kwargs["model"])
        self.busy = len(type(self).models) == 1

    def bind_tools(self, tools, **kwargs):
        return self

    async def ainvoke(self, messages, **kwargs):
        if self.busy:
            raise ProviderHttpError(429)
        return AIMessage(content='{"ok": true}', usage_metadata=_RETRY_USAGE)

    async def astream(self, messages, **kwargs):
        if self.busy:
            raise ProviderHttpError(429)
        yield AIMessageChunk(content="ok", usage_metadata=_RETRY_USAGE)


class _DeepSeekPlan(Gate):
    """A plan whose own model is a DeepSeek one, so the fallback model stays with its providers."""

    async def check(self, user_id, ai):
        ai.model = LIGHT_MODEL

    def _levers_config(self):
        return Config(model_fallback=_RETRY_MODEL)


class _RetryGate(Gate):
    def _levers_config(self):
        return Config(model_fallback=_RETRY_MODEL)


async def _invoke(model):
    return (await model.ainvoke([HumanMessage("hi")])).content


async def _structured(model):
    return (await model.astructured(_Found, [HumanMessage("hi")])).ok


async def _stream(model):
    return "".join([chunk.content async for chunk in model.astream([HumanMessage("hi")])])


@pytest.mark.parametrize(("call", "answer"), [(_invoke, '{"ok": true}'), (_structured, True), (_stream, "ok")])
async def test_a_light_model_takes_the_fallback_model_on_its_retry(call, answer):
    _BusyFirst.models = []
    gate, turn = _RetryGate(), {}
    main = GateModel(gate, USER, ent.AiOptions(**managed_ai()), "job", turn, cls=_BusyFirst)
    assert await call(light_model(main)) == answer
    assert _BusyFirst.models == [LIGHT_MODEL, _RETRY_MODEL]
    assert len(gate.reserved) == 1
    cost = ent.model_cost_micro(_RETRY_MODEL, _RETRY_USAGE)
    assert cost != ent.model_cost_micro(LIGHT_MODEL, _RETRY_USAGE)
    assert turn["spent"] == cost
    assert (turn["input_tokens"], turn["output_tokens"]) == (100_000, 50_000)
    assert turn["tiers"] == {"light": {"calls": 1, "in": 100_000, "out": 50_000}}
    # A helper's fallback is not the turn's model: usage row and statistics keep the main one.
    assert turn["model"] == main.ai.model


@pytest.mark.parametrize(("call", "answer"), [(_invoke, '{"ok": true}'), (_structured, True), (_stream, "ok")])
async def test_the_main_model_names_the_turn_after_its_fallback(call, answer):
    _BusyFirst.models = []
    turn: dict = {}
    main = GateModel(_DeepSeekPlan(), USER, ent.AiOptions(**managed_ai()), "job", turn, cls=_BusyFirst)
    assert await call(main) == answer
    assert _BusyFirst.models == [LIGHT_MODEL, _RETRY_MODEL]
    assert turn["model"] == _RETRY_MODEL
    assert turn["spent"] == ent.model_cost_micro(_RETRY_MODEL, _RETRY_USAGE)
