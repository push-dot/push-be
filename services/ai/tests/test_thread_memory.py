from __future__ import annotations

import asyncio
import json
import logging
from itertools import pairwise
from pathlib import Path
from typing import ClassVar

import pytest
from langchain_core.messages import AIMessage, HumanMessage, SystemMessage, ToolMessage

from app.framework.tokens import estimate_tokens
from app.framework.untrusted import as_data
from app.harness import memory, summary_handover, tool_results
from app.harness.compaction_plan import (
    CHUNK_TOKENS,
    COMPACT_ABOVE,
    HARD_LIMIT,
    KEEP_RECENT,
    SUMMARY_MAX,
    plan_chunk,
    plan_compaction,
)
from app.harness.memory import compact, memory_update
from app.harness.registry import REGISTRY
from app.harness.runtime import HarnessRuntime
from app.harness.state import ThreadMemory
from app.harness.tool_results import message_text
from tests.harness_fakes import CONV, USER, managed_ai, run, service
from tests.permits import PERMIT


def _bulk(chars: int) -> str:
    return "가" * chars


def _human(text: str, mid: str) -> HumanMessage:
    return HumanMessage(content=text, id=mid)


def _ai(text: str, mid: str, calls: list | None = None) -> AIMessage:
    return AIMessage(content=text, id=mid, tool_calls=calls or [])


def _over_budget() -> list:
    # 4000 tokens a message (4705 Korean characters at HANGUL_TOKENS 0.85).
    messages = []
    for index in range(8):
        messages.append(_human(_bulk(4705), f"h{index}"))
        messages.append(_ai(_bulk(4705), f"a{index}"))
    return messages


def _held(messages: list, summary: str = "") -> int:
    body = sum(estimate_tokens(message_text(message)) for message in messages)
    return body + estimate_tokens(summary)


class _SummaryModel:
    def __init__(self, content: str = "사용자가 결정한 내용만 남겼어요."):
        self.content = content
        self.seen: list = []
        self.calls = 0

    async def ainvoke(self, messages, **kwargs):
        self.calls += 1
        self.seen.append(list(messages))
        return AIMessage(
            content=self.content,
            usage_metadata={"input_tokens": 3, "output_tokens": 2, "total_tokens": 5},
        )


class _Boom:
    async def ainvoke(self, messages, **kwargs):
        raise RuntimeError("down")


def test_thread_memory_state_has_summary():
    assert "summary" in ThreadMemory.__annotations__


def test_plan_is_none_at_the_budget():
    # 28235 Korean characters are exactly COMPACT_ABOVE tokens at HANGUL_TOKENS 0.85.
    messages = [_human(_bulk(28235), "h0")]
    assert estimate_tokens(message_text(messages[0])) == COMPACT_ABOVE
    assert plan_compaction(messages, "") is None


def test_plan_counts_the_running_summary_toward_the_budget():
    body = _bulk(28229)
    messages = [_human(body, "h0"), _human("다음", "h1")]
    assert _held(messages) == COMPACT_ABOVE - 3
    assert plan_compaction(messages, _bulk(3)) is None
    cut = plan_compaction(messages, _bulk(4))
    assert cut is not None and [message.id for message in cut] == ["h0"]
    wide = [_human(_bulk(28235), "h0"), _human("다음", "h1")]
    assert [message.id for message in plan_compaction(wide, "")] == ["h0"]


def _big_turns(count: int = 6) -> list:
    messages = []
    for index in range(count):
        messages.append(_human(_bulk(6000), f"h{index}"))
        messages.append(_ai(_bulk(6000), f"a{index}"))
    return messages


def _call(name: str, call_id: str) -> list:
    return [{"id": call_id, "name": name, "args": {}, "type": "tool_call"}]


def test_plan_keeps_a_tool_call_with_its_result():
    messages = _big_turns()
    messages.extend(
        [
            _human("도구 써", "ht"),
            _ai("호출", "at", _call("list_bookmarks", "call-1")),
            ToolMessage(content="결과", tool_call_id="call-1", id="tm"),
            _ai("끝", "af"),
            _human("최근", "hr"),
            _ai("답", "ar"),
        ]
    )
    prefix = plan_compaction(messages, "")
    assert prefix is not None
    ids = [message.id for message in prefix]
    assert ("at" in ids) == ("tm" in ids)


def test_plan_does_not_split_a_tool_call_across_the_cut():
    messages = _big_turns()
    messages.extend(
        [
            _human("도구", "ht"),
            _ai("호출", "at", _call("list_bookmarks", "call-1")),
            _human("끼임", "hm"),
            ToolMessage(content="결과", tool_call_id="call-1", id="tm"),
        ]
    )
    prefix = plan_compaction(messages, "")
    if prefix is None:
        return
    ids = [message.id for message in prefix]
    assert "at" not in ids or "tm" in ids


def test_plan_leaves_an_open_interrupt():
    messages = _big_turns()
    messages.extend(
        [
            _human("카드", "hp"),
            _ai("대기", "ap", _call("apply_to_posting", "call-park")),
        ]
    )
    prefix = plan_compaction(messages, "")
    assert prefix is not None
    ids = {message.id for message in prefix}
    assert "hp" not in ids and "ap" not in ids
    assert _held(messages[len(prefix) :]) <= KEEP_RECENT


async def test_compact_rewrites_the_summary_and_stops():
    model = _SummaryModel()
    messages = _over_budget()
    done = await compact(messages, "기존 요약", model)
    assert done is not None and done.remove_ids
    assert "결정" in done.summary
    assert "거절" in model.seen[0][0].content
    kept = [message for message in messages if message.id not in set(done.remove_ids)]
    nxt = await compact(kept, done.summary, model)
    assert nxt is not None and not set(nxt.remove_ids) & set(done.remove_ids)


async def test_compact_continues_when_the_model_fails(caplog):
    caplog.set_level("WARNING")
    assert await compact(_over_budget(), "", _Boom()) is None
    assert "thread summary failed" in caplog.text


async def test_blank_summary_is_not_stored():
    assert await compact(_over_budget(), "", _SummaryModel("  ")) is None


async def test_summary_is_capped():
    done = await compact(_over_budget(), "", _SummaryModel(_bulk(SUMMARY_MAX * 4)))
    assert done is not None
    assert estimate_tokens(done.summary) <= SUMMARY_MAX


async def test_korean_summary_is_capped():
    text = "사용자는 원격 근무를 원하고 연봉은 6천 이상을 바라요. "
    text *= SUMMARY_MAX * 4 // len(text) + 1
    done = await compact(_over_budget(), "", _SummaryModel(text))
    assert done is not None
    assert estimate_tokens(done.summary) <= SUMMARY_MAX
    assert done.summary.endswith("요.")


async def test_compact_skips_messages_without_ids():
    messages = _over_budget()
    messages[0].id = None
    assert await compact(messages, "", _SummaryModel()) is None


class _CountingBoom:
    def __init__(self):
        self.calls = 0

    async def ainvoke(self, messages, **kwargs):
        self.calls += 1
        raise RuntimeError("down")


class _CountingEmpty:
    def __init__(self):
        self.calls = 0

    async def ainvoke(self, messages, **kwargs):
        self.calls += 1
        return AIMessage(content="")


class _Slow:
    async def ainvoke(self, messages, **kwargs):
        await asyncio.sleep(1)
        return AIMessage(content="늦은 요약")


@pytest.fixture(autouse=True)
def own_summary_folder(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(summary_handover, "ROOT", tmp_path / "summaries")
    summary_handover._tokens.clear()
    summary_handover._swept_at = float("-inf")
    memory._inflight.clear()


def _clear_state() -> None:
    memory._inflight.clear()
    summary_handover._tokens.clear()
    folder = summary_handover.ROOT
    if folder.is_dir():
        for child in folder.iterdir():
            child.unlink()


def _mid() -> list:
    # Over COMPACT_ABOVE but under HARD_LIMIT: a summary is started, not dropped.
    return _over_budget()[:8]


async def test_failed_summary_is_not_retried_for_a_while():
    _clear_state()
    llm = _CountingBoom()
    assert await memory_update(_mid(), "", llm, thread="t1") is None
    await memory.settle()
    assert await memory_update(_mid(), "", llm, thread="t1") is None
    assert llm.calls == 1


async def test_empty_summary_counts_as_failed():
    _clear_state()
    llm = _CountingEmpty()
    assert await memory_update(_mid(), "", llm, thread="t2") is None
    await memory.settle()
    assert await memory_update(_mid(), "", llm, thread="t2") is None
    assert llm.calls == 1


async def test_without_thread_there_is_no_backoff():
    llm = _CountingBoom()
    assert await memory_update(_over_budget(), "", llm) is None
    assert await memory_update(_over_budget(), "", llm) is None
    assert llm.calls == 2


async def test_two_hundred_turns_stay_within_one_turn_of_the_budget():
    model = _SummaryModel()
    messages: list = []
    summary = ""
    sizes: list[int] = []
    for index in range(200):
        messages.append(_human(f"질문 {index} " + _bulk(500), f"h{index}"))
        messages.append(_ai(f"답변 {index} " + _bulk(500), f"a{index}"))
        sizes.append(_held(messages, summary))
        done = await compact(messages, summary, model)
        if done is None:
            continue
        drop = set(done.remove_ids)
        messages = [message for message in messages if message.id not in drop]
        summary = done.summary
        assert _held(messages) <= COMPACT_ABOVE + CHUNK_TOKENS
        assert estimate_tokens(summary) <= SUMMARY_MAX
    assert model.calls >= 1
    steps = [sizes[0], *[cur - prev for prev, cur in pairwise(sizes)]]
    assert max(sizes) <= COMPACT_ABOVE + max(step for step in steps if step > 0)


async def test_summary_call_uses_the_cheapest_pinned_model():
    seen: list = []

    class Recorder:
        def __init__(self, **kwargs):
            seen.append(kwargs.get("model"))

        async def ainvoke(self, messages, **kwargs):
            return AIMessage(
                content="결정만 남겼어요.",
                usage_metadata={"input_tokens": 4, "output_tokens": 2, "total_tokens": 6},
            )

    class GateLLM:
        def __init__(self):
            self.gate = object()
            self.cls = Recorder
            self.added: list = []

        def permit(self):
            return PERMIT

        def _add_usage(self, reply, model):
            self.added.append((reply.usage_metadata["input_tokens"], model))

    llm = GateLLM()
    done = await compact(_over_budget(), "기존 요약", llm)
    assert done is not None
    assert seen == ["deepseek/deepseek-v4.1-flash-1214"]
    assert llm.added == [(4, "deepseek/deepseek-v4.1-flash-1214")]


class UsageLC:
    calls: ClassVar[list] = []
    models: ClassVar[list] = []
    seen: ClassVar[list] = []

    def __init__(self, **kwargs):
        UsageLC.models.append(kwargs.get("model"))

    def bind_tools(self, tools, **kwargs):
        return self

    async def ainvoke(self, messages, **kwargs):
        sent = sum(estimate_tokens(message_text(message)) for message in messages)
        UsageLC.calls.append(sent)
        UsageLC.seen.append(list(messages))
        return AIMessage(
            content="기억한 사실만 답해요.",
            usage_metadata={"input_tokens": sent, "output_tokens": 4, "total_tokens": sent + 4},
        )


async def _series(off: bool, monkeypatch):
    UsageLC.calls = []
    UsageLC.models = []
    UsageLC.seen = []
    if off:

        async def _off(messages, summary, llm, thread=None):
            return None

        async def _off_update(*args, **kwargs):
            return None

        monkeypatch.setattr("app.harness.memory.compact", _off)
        monkeypatch.setattr("app.harness.resume_nodes.memory_update", _off_update)
    svc = service()
    runtime = HarnessRuntime(svc, model_cls=UsageLC)
    agents: list[int] = []
    rows: list[int] = []
    for index in range(60):
        before = len(UsageLC.calls)
        settled = len(svc.ai.settled)
        await run(
            runtime,
            {
                "text": f"질문 {index} " + ("가" * 2400),
                "user_id": USER,
                "conversation_id": CONV,
                "job_id": f"{index:08d}-0000-4000-8000-000000000000",
                "access_mode": "AUTO",
                "ai": managed_ai(),
                "context": {},
            },
        )
        await memory.settle()
        fresh = UsageLC.calls[before:]
        assert fresh, index
        assert len(svc.ai.settled) == settled + 1
        row = svc.ai.settled[-1][1]
        assert row == sum(fresh)
        agents.append(fresh[-1])
        rows.append(row)
    return runtime, agents, rows


async def test_sixty_turn_thread_stays_under_the_budget(monkeypatch):
    on_runtime, on_agent, on_row = await _series(False, monkeypatch)
    graph = on_runtime._graph(REGISTRY["personal"])
    values = (await graph.aget_state({"configurable": {"thread_id": str(CONV)}})).values
    summary = (values.get("summary") or "").strip()
    assert summary
    sent = UsageLC.seen[-1]
    assert isinstance(sent[0], SystemMessage)
    assert not str(sent[0].content).startswith(summary)
    assert isinstance(sent[1], SystemMessage)
    assert sent[1].content == as_data(summary, "summary", None)
    assert "deepseek/deepseek-v4.1-flash-1214" in UsageLC.models
    stored = _held(values["messages"], summary)
    assert stored <= COMPACT_ABOVE + CHUNK_TOKENS + 20
    fixed = estimate_tokens(message_text(sent[0]))
    _, off_agent, off_row = await _series(True, monkeypatch)
    limit = COMPACT_ABOVE + CHUNK_TOKENS + COMPACT_ABOVE // 10 + fixed
    assert all(tokens <= limit for tokens in on_agent)
    assert all(tokens <= limit for tokens in on_row)
    assert on_agent[59] * 5 <= off_agent[59] * 2
    # The rolling summary trails by up to one chunk, so billed tokens run a little higher.
    assert on_row[59] * 20 <= off_row[59] * 9
    print(
        json.dumps(
            {
                "limit": limit,
                "on_agent_max": max(on_agent),
                "on_turn_60": on_agent[59],
                "off_turn_60": off_agent[59],
                "on_row_60": on_row[59],
                "off_row_60": off_row[59],
                "on_row_max": max(on_row),
            }
        )
    )


async def test_detached_summary_applies_on_the_next_turn():
    _clear_state()
    model = _SummaryModel("다음 턴에 쓸 요약.")
    messages = _mid()
    assert await memory_update(messages, "", model, thread="d1") is None
    await memory.settle()
    result = await memory_update(messages, "", model, thread="d1")
    assert result is not None
    assert result["summary"] == "다음 턴에 쓸 요약."
    ids = [message.id for message in messages]
    removed = [removal.id for removal in result["messages"]]
    assert removed and ids[: len(removed)] == removed


async def test_one_summary_in_flight_per_thread():
    _clear_state()

    class _Gate:
        def __init__(self):
            self.calls = 0
            self.event = asyncio.Event()

        async def ainvoke(self, messages, **kwargs):
            self.calls += 1
            await self.event.wait()
            return AIMessage(content="요약")

    gate = _Gate()
    assert await memory_update(_mid(), "", gate, thread="d2") is None
    assert await memory_update(_mid(), "", gate, thread="d2") is None
    await asyncio.sleep(0)
    assert gate.calls == 1
    gate.event.set()
    await memory.settle()


async def test_chunk_folds_only_the_oldest_part():
    messages = []
    for index in range(40):
        messages.append(_human(_bulk(2000), f"h{index}"))
        messages.append(_ai(_bulk(2000), f"a{index}"))
    prefix = plan_chunk(messages, "")
    assert prefix is not None
    tokens = sum(estimate_tokens(message_text(message)) for message in prefix)
    assert tokens <= CHUNK_TOKENS + 1_000
    assert len(prefix) < len(messages) / 2


async def test_deadline_is_control_flow(monkeypatch, caplog):
    _clear_state()
    caplog.set_level(logging.INFO, logger="app.harness.memory")
    monkeypatch.setattr(memory, "SUMMARY_DEADLINE_SECONDS", 0.05)
    assert await memory_update(_mid(), "", _Slow(), thread="d3") is None
    await memory.settle()
    records = [r for r in caplog.records if r.name == "app.harness.memory"]
    assert not [r for r in records if r.levelno >= logging.WARNING]
    assert any(r.getMessage() == "thread summary deadline" for r in records)
    assert memory._backed_off("d3")


async def test_stale_summary_is_not_applied():
    _clear_state()
    summary_handover.put_ready("d4", ["x"], "old", "new")
    result = await memory_update(_mid(), "other", _SummaryModel(), thread="d4")
    assert result is None or result.get("summary") != "new"
    await memory.settle()


async def test_huge_thread_without_summary_drops_oldest_turns():
    _clear_state()
    messages = _over_budget()
    assert _held(messages, "기존 요약") > HARD_LIMIT
    result = await memory_update(messages, "기존 요약", _Boom(), thread="d5")
    assert result is not None
    removed = [removal.id for removal in result["messages"]]
    assert removed[0] == "h0"
    assert removed == [message.id for message in messages[: len(removed)]]
    assert result["summary"] == "기존 요약"


def test_shortened_tool_result_keeps_its_data_boundary():
    wrapped = as_data("가" * 60_000, "search", limit=None)
    messages = [
        ToolMessage(content=wrapped, tool_call_id="c1", id="t1"),
        ToolMessage(content="ok", tool_call_id="c2", id="t2"),
    ]
    replaced = tool_results.shorten_tool_results(messages)
    assert [m.id for m in replaced] == ["t1"]
    text = replaced[0].content
    assert text.startswith('<data source="search">')
    assert text.count("</data>") == 1
    assert text.endswith("</data>")
    assert "길이 제한으로 잘림" in text
    assert "원문 60000자" in text
