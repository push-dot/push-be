"""A chat turn grows its hold before each model call and ends with one short answer when it cannot."""
from __future__ import annotations

import asyncio
from typing import ClassVar

import pytest
from langchain_core.messages import HumanMessage, ToolMessage
from langgraph.checkpoint.memory import MemorySaver
from pydantic import BaseModel

from app.domain import entities as ent
from app.harness.evidence_loop.subagent import light_model
from app.harness.graph import build_harness_graph
from app.harness.model import CLOSING_MAX_TOKENS, GateModel
from app.harness.policy import Tier
from app.harness.reply_lang import turn_lang
from app.harness.tools import HarnessSpec, ToolSpec
from tests.harness_fakes import USER, Gate, ScriptedLC, managed_ai


class _HoldGate(Gate):
    """Answers each raise from the script; the last answer repeats."""

    def __init__(self, *answers):
        super().__init__()
        self.answers = list(answers)
        self.totals: list[int] = []

    async def raise_hold(self, job_id, usage_id, total, least=None):
        self.totals.append(total)
        self.least = least
        return self.answers.pop(0) if len(self.answers) > 1 else self.answers[0]


class _LC(ScriptedLC):
    limits: ClassVar[list] = []
    efforts: ClassVar[list] = []

    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        _LC.limits.append(kwargs.get("max_tokens") or kwargs.get("max_completion_tokens"))
        _LC.efforts.append((kwargs.get("extra_body") or {}).get("reasoning", {}).get("effort"))


def _model(gate) -> GateModel:
    _LC.limits, _LC.efforts, ScriptedLC.bound = [], [], []
    return GateModel(gate, USER, ent.AiOptions(**managed_ai()), "job", {}, cls=_LC)


async def test_each_call_covers_the_use_so_far_and_its_own_most():
    ScriptedLC.replies = []
    gate = _HoldGate(None)
    model = _model(gate)
    await model.ainvoke([HumanMessage("hi")])
    await model.ainvoke([HumanMessage("hi")])
    first, second = gate.totals
    # ScriptedLC reports 10 tokens in and 5 out for each call.
    assert second - first == ent.ai_cost_micro_credits("OPENAI", "anthropic/claude-sonnet-5-5", 10, 5)


async def test_calls_open_at_the_same_time_are_covered_together_on_every_tier():
    gate = _HoldGate(None)
    light = light_model(_model(gate))

    class _Slow(_LC):
        async def ainvoke(self, messages, **kwargs):
            await asyncio.sleep(0.01)
            return await super().ainvoke(messages, **kwargs)

    light.cls = _Slow
    ScriptedLC.replies = []
    await asyncio.gather(*(light.ainvoke([HumanMessage("hi")]) for _ in range(3)))
    one = min(gate.totals)
    assert sorted(gate.totals) == [one, 2 * one, 3 * one]


class _Args(BaseModel):
    id: str = ""


async def _turn(gate, replies, lang="ko"):
    async def read(ctx, args):
        return {"read": args.id}

    ScriptedLC.replies = replies
    spec = HarnessSpec(id="personal", prompt="help", tools=[
        ToolSpec("get_posting", Tier.READ, _Args, read, lambda _a: "공고")])
    graph = build_harness_graph(spec, MemorySaver(), model=_model(gate), db=None, core=object())
    token = turn_lang.set(lang)
    try:
        return (await graph.ainvoke(
            {"messages": [HumanMessage("공고 봐 줘")], "user_id": str(USER)},
            {"configurable": {"thread_id": "t"}}))["messages"]
    finally:
        turn_lang.reset(token)


_READ = {"tool_calls": [{"name": "get_posting", "args": {"id": "a"}, "id": "r1", "type": "tool_call"}]}


async def test_a_turn_that_runs_out_ends_with_one_short_call_without_tools():
    gate = _HoldGate(None, "BALANCE")
    messages = await _turn(gate, [_READ, {"content": "여기까지 봤어요."}, {"content": "never"}])
    assert messages[-1].content == (
        "여기까지 봤어요.\n\n이번 달 사용량을 모두 썼어요. 사용량은 다음 지급일에 다시 채워져요.")
    assert any(isinstance(m, ToolMessage) for m in messages)
    assert _LC.limits[-1] == CLOSING_MAX_TOKENS
    assert len(ScriptedLC.bound) == 1 and len(ScriptedLC.replies) == 1


@pytest.mark.parametrize(("reason", "lang", "said"), [
    ("RUNNING_TURNS", "ko", "다른 답변이 끝나면 다시 보내 주세요."),
    ("BALANCE", "ko", "다음 지급일에 다시 채워져요."),
    ("BALANCE", "en", "You've used up this month's usage. It refills on your next credit date."),
    ("RUNNING_TURNS", "en", "Please send it again when your other answers are done."),
])
async def test_a_blank_closing_call_is_not_repeated(reason, lang, said):
    messages = await _turn(_HoldGate(reason), [{"content": " "}, {"content": "never"}], lang)
    assert messages[-1].content.endswith(said)
    assert len(ScriptedLC.replies) == 1


@pytest.mark.parametrize(("model", "effort"), [
    ("anthropic/claude-opus-5-5", "minimal"),
    ("deepseek/deepseek-v4.1-flash-1017", "none"),
])
async def test_the_closing_call_thinks_as_little_as_its_model_allows(model, effort):
    chat = _model(_HoldGate(None))
    chat.ai = chat.ai.model_copy(update={"model": model})
    ScriptedLC.replies = []
    await chat.closing().ainvoke([HumanMessage("hi")])
    assert _LC.efforts[-1] == effort


@pytest.mark.parametrize(("model", "effort"), [
    ("anthropic/claude-opus-5-5", "minimal"),
    ("deepseek/deepseek-v4.1-flash-1017", "none"),
])
async def test_a_continuing_call_keeps_the_tools_and_the_limit_and_thinks_least(model, effort):
    chat = _model(_HoldGate(None)).bind_tools([])
    chat.tools = ["tool"]
    chat.ai = chat.ai.model_copy(update={"model": model})
    going_on = chat.continuing()
    assert (going_on.tools, going_on.max_tokens) == (["tool"], None)
    assert chat.closing().continuing().max_tokens == CLOSING_MAX_TOKENS
    going_on.tools = []
    ScriptedLC.replies = []
    await going_on.ainvoke([HumanMessage("hi")])
    assert _LC.efforts[-1] == effort


async def test_a_closing_call_cut_before_its_first_word_ends_with_the_fixed_sentence():
    cut = {"content": "", "response_metadata": {"finish_reason": "length"}}
    messages = await _turn(_HoldGate("BALANCE"), [cut, cut, {"content": "never"}])
    assert messages[-1].content.endswith("다음 지급일에 다시 채워져요.")
    assert len(ScriptedLC.replies) == 1


async def test_a_closing_answer_cut_in_the_middle_still_ends_with_the_reason():
    cut = {"content": "공고를 보니", "response_metadata": {"finish_reason": "length"}}
    messages = await _turn(_HoldGate("BALANCE"), [cut, cut, {"content": "never"}])
    assert messages[-1].content.endswith("\n\n이번 달 사용량을 모두 썼어요. 사용량은 다음 지급일에 다시 채워져요.")
