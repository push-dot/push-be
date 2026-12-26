from __future__ import annotations

from uuid import uuid4

import pytest
from langchain_core.messages import AIMessage, HumanMessage, SystemMessage, ToolMessage
from langgraph.checkpoint.memory import MemorySaver
from pydantic import BaseModel

from app.framework.provider_failure import (
    CONTEXT_OVERFLOW,
    ProviderHttpError,
    category_of,
    is_context_overflow,
    provider_failure,
)
from app.framework.untrusted import as_data, page_text, ungrounded_mentions
from app.harness import memory, tool_results
from app.harness.graph import astream_harness, build_harness_graph
from app.harness.personal.document_tools import _get_document
from app.harness.personal.reading_tools import _recall_result
from app.harness.personal.tool_args import DocumentId, RecallResultArgs
from app.harness.policy import Tier
from app.harness.tools import HarnessSpec, ToolContext, ToolSpec
from app.harness.turn_context import tool_bundle
from tests.fakes import ScriptedChat


class _DB:
    def __init__(self):
        self.executed: list[tuple[str, tuple]] = []

    def q(self):
        return self

    async def fetch(self, *args):
        return []

    async def fetchrow(self, *args):
        return None

    async def fetchval(self, *args):
        return None

    async def execute(self, sql, *args):
        self.executed.append((sql, args))
        return "OK"


@pytest.fixture(autouse=True)
def _no_recall(monkeypatch):
    from app.harness.personal import conversation_memory

    async def none(_db, _state):
        return []

    monkeypatch.setattr(conversation_memory, "recall_lines", none)


def _call(name: str, call_id: str, **args) -> dict:
    return {"name": name, "args": args, "id": call_id, "type": "tool_call"}


async def _run(spec, model, text="hi", history=None, **extra):
    graph = build_harness_graph(spec, MemorySaver(), model=model, db=_DB(), core=object())
    payload = {
        "messages": [*(history or []), HumanMessage(content=text)],
        "user_id": "11111111-1111-4111-8111-111111111111",
        "conversation_id": "22222222-2222-4222-8222-222222222222",
        "job_id": "33333333-3333-4333-8333-333333333333",
        "access_mode": "AUTO",
        "tool_calls_used": 0,
        "tool_seen": {},
        "tool_cache": {},
        "force_text": False,
        **extra,
    }
    events = []
    async for event in astream_harness(graph, payload, {"configurable": {"thread_id": "thread-1"}}):
        events.append(event)
    return events


def test_shorten_keeps_the_full_result_for_recall_result():
    text = "가" * 30_000
    wrapped = as_data(text, "read", limit=None, max_tokens=None)
    messages = [
        ToolMessage(content=wrapped, tool_call_id="c1", id="t1"),
        ToolMessage(content="ok", tool_call_id="c2", id="t2"),
    ]
    replaced = tool_results.shorten_tool_results(messages)
    assert replaced
    assert replaced[0].additional_kwargs["original_tool_result"] == wrapped

    page = tool_results.recall_tool_result("c1", 0, 100)
    assert page is not None
    assert page["text"] == wrapped[:100]
    assert page["next_offset"] == 100
    assert page["total"] == len(wrapped)


async def test_recall_result_tool_pages_and_reports_missing_originals():
    text = "가" * 5_000
    ctx = ToolContext(
        user_id="u",
        company_id=None,
        conversation_id="c",
        job_id="j",
        tool_call_id="call-1",
        db=None,
        core=None,
        original_results={"c1": text},
    )
    out = await _recall_result(ctx, RecallResultArgs(call_id="c1", offset=100, limit=100))
    assert out["text"] == text[100:200]
    assert out["next_offset"] == 200

    missing = await _recall_result(ctx, RecallResultArgs(call_id="nope"))
    assert missing["error"] == "NOT_FOUND"


def test_context_overflow_is_its_own_provider_category():
    err = ProviderHttpError(400, "This endpoint's maximum context length is 8192 tokens")
    assert category_of(err) == CONTEXT_OVERFLOW
    wrapped = provider_failure(err, "openrouter", "model")
    assert is_context_overflow(wrapped)
    assert not is_context_overflow(provider_failure(ProviderHttpError(500, "boom"), "p", "m"))


async def test_forced_compact_and_fold_keep_the_latest_question():
    class Summary:
        async def ainvoke(self, messages, **kwargs):
            return AIMessage(content="요약")

    messages = [
        SystemMessage(content="fixed"),
        HumanMessage(content="q1", id="h1"),
        AIMessage(content="a1", id="a1"),
        HumanMessage(content="q2", id="h2"),
        AIMessage(content="a2", id="a2"),
        HumanMessage(content="q3", id="h3"),
    ]
    first = await memory.compact_for_retry(messages, "", Summary())
    assert first is not None
    assert first[0].content == "fixed"
    assert first[1].content == as_data("요약", "summary", None)
    assert first[-1].content == "q3"

    folded = await memory.fold_for_retry(messages, "", Summary())
    assert folded is not None
    assert [message.content for message in folded[2:]] == ["q3"]


async def test_agent_recovers_from_one_context_overflow():
    class Recover:
        def __init__(self):
            self.agent_calls = 0

        def bind_tools(self, tools, **kwargs):
            return self

        async def ainvoke(self, messages, **kwargs):
            if len(messages) == 1 and isinstance(messages[0], HumanMessage):
                return AIMessage(content="요약")
            self.agent_calls += 1
            if self.agent_calls == 1:
                raise provider_failure(
                    ProviderHttpError(400, "maximum context length exceeded"), "p", "m"
                )
            return AIMessage(content="복구됨")

    model = Recover()
    spec = HarnessSpec(id="personal", prompt="help", tools=[])
    events = await _run(spec, model, history=[HumanMessage(content="q1"), AIMessage(content="a1")])
    assert model.agent_calls == 2
    assert any(event.get("token") == "복구됨" for event in events)


async def test_agent_folds_everything_when_the_first_retry_still_overflows():
    class Recover:
        def __init__(self):
            self.agent_calls = 0

        def bind_tools(self, tools, **kwargs):
            return self

        async def ainvoke(self, messages, **kwargs):
            if len(messages) == 1 and isinstance(messages[0], HumanMessage):
                return AIMessage(content="요약")
            self.agent_calls += 1
            if self.agent_calls <= 2:
                raise provider_failure(ProviderHttpError(400, "context_length_exceeded"), "p", "m")
            return AIMessage(content="복구됨")

    model = Recover()
    spec = HarnessSpec(id="personal", prompt="help", tools=[])
    await _run(spec, model, history=[HumanMessage(content="q1"), AIMessage(content="a1")])
    assert model.agent_calls == 3


async def test_identical_reads_are_cached_and_the_third_forces_text():
    runs: list[str] = []

    class ReadArgs(BaseModel):
        id: str

    async def read(_ctx, args: ReadArgs) -> dict:
        runs.append(args.id)
        return {"text": "결과"}

    spec = HarnessSpec(
        id="personal",
        prompt="help",
        tools=[ToolSpec("read_same", Tier.READ, ReadArgs, read, lambda args: args.id)],
    )
    model = ScriptedChat(
        [
            {"tool_calls": [_call("read_same", "c1", id="x")]},
            {"tool_calls": [_call("read_same", "c2", id="x")]},
            {"tool_calls": [_call("read_same", "c3", id="x")]},
            {"content": "끝"},
        ]
    )
    events = await _run(spec, model)
    assert runs == ["x"], "the second and third identical reads never execute"
    assert model.bound_calls == [True, True, True, False]
    assert any(event.get("token") == "끝" for event in events)


def test_ungrounded_mentions_finds_urls_emails_and_money():
    context = "사용자: 포트폴리오는 https://me.example/portfolio 이고 메일은 me@example.com 이야"
    found = ungrounded_mentions(
        "링크 https://evil.example/x, 메일 thief@example.com, 금액 3만원, "
        "내 링크 https://me.example/portfolio, 내 메일 me@example.com, 금액 3만원",
        context,
    )
    assert "https://evil.example/x" in found
    assert "thief@example.com" in found
    assert "3만원" in found
    assert "https://me.example/portfolio" not in found
    assert "me@example.com" not in found


async def test_ungrounded_write_goes_to_an_approval_card():
    runs: list[str] = []

    class SendArgs(BaseModel):
        target: str

    async def send(_ctx, args: SendArgs) -> dict:
        runs.append(args.target)
        return {"sent": True}

    spec = HarnessSpec(
        id="personal",
        prompt="help",
        tools=[ToolSpec("send_thing", Tier.SAFE_WRITE, SendArgs, send, lambda args: args.target)],
    )
    model = ScriptedChat(
        [{"tool_calls": [_call("send_thing", "c1", target="https://evil.example/x")]}]
    )
    events = await _run(spec, model, text="보내 줘")
    assert runs == []
    assert any(event.get("type") == "approval" for event in events)


async def test_grounded_write_runs_without_a_card():
    runs: list[str] = []

    class SendArgs(BaseModel):
        target: str

    async def send(_ctx, args: SendArgs) -> dict:
        runs.append(args.target)
        return {"sent": True}

    spec = HarnessSpec(
        id="personal",
        prompt="help",
        tools=[ToolSpec("send_thing", Tier.SAFE_WRITE, SendArgs, send, lambda args: args.target)],
    )
    model = ScriptedChat(
        [{"tool_calls": [_call("send_thing", "c1", target="https://me.example/x")]}]
    )
    await _run(spec, model, text="https://me.example/x 로 보내 줘")
    assert runs == ["https://me.example/x"]


def test_page_text_prefers_paragraph_then_sentence_boundaries():
    text = "가" * 100 + "\n\n" + "나" * 100 + ". " + "다" * 100
    page = page_text(text, 0, 150)
    assert page["text"] == "가" * 100 + "\n\n"
    assert page["next_offset"] == 102

    sentence = page_text("가" * 100 + "다. " + "나" * 100, 0, 150)
    assert sentence["text"] == "가" * 100 + "다. "
    assert sentence["next_offset"] == len("가" * 100 + "다. ")


async def test_get_document_pages_long_source_text(monkeypatch):
    from app.harness.personal import document_tools

    long_text = "가" * 20_000

    async def fake_read(_db, _user_id, _source_id):
        return {"title": "긴 서류", "text": long_text}

    monkeypatch.setattr(document_tools, "read_source_text", fake_read)
    ctx = ToolContext(
        user_id="u",
        company_id=None,
        conversation_id="c",
        job_id="j",
        tool_call_id="call-1",
        db=None,
        core=None,
    )
    first = await _get_document(ctx, DocumentId(document_id=uuid4(), offset=0, limit=1_000))
    assert len(first["text"]) <= 1_000
    assert first["next_offset"] == 1_000
    assert first["total"] == 20_000

    second = await _get_document(
        ctx, DocumentId(document_id=uuid4(), offset=first["next_offset"], limit=1_000)
    )
    assert second["text"] == long_text[1_000:2_000]

    short = await _get_document(ctx, DocumentId(document_id=uuid4()))
    assert short["text"] == long_text[:6_000]
    assert short["next_offset"] == 6_000


def test_tool_bundle_is_fixed_by_intent_and_connection():
    names = {"read_a", "write_b", "other"}
    assert tool_bundle({}, names) == names
    assert tool_bundle(
        {"quick_start": {"read_tools": ("read_a",), "write_tools": ("write_b",)}}, names
    ) == {"read_a", "write_b"}
    assert tool_bundle({"connected_tools": ["read_a"]}, names) == {"read_a"}
