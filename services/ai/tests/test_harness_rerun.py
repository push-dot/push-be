from __future__ import annotations

import json
from typing import ClassVar

import httpx
from langchain_core.messages import AIMessage, HumanMessage, ToolMessage

from app.harness.core_client import CoreClient
from app.harness.registry import REGISTRY
from app.harness.runtime import HarnessRuntime
from app.harness.runtime_cards import RESULT_UNKNOWN
from app.harness.runtime_state import _stable_ids
from app.harness.turn import _CAP
from app.harness.turn_context import _tool_result_json
from tests.harness_fakes import CONV, USER, Rows, ScriptedLC, managed_ai, run, service

JOB = "99999999-9999-4999-8999-999999999999"
POSTING = "11111111-1111-4111-8111-111111111111"


class SeenLC(ScriptedLC):
    seen: ClassVar[list] = []

    async def ainvoke(self, messages, **kwargs):
        type(self).seen.append(list(messages))
        return await super().ainvoke(messages, **kwargs)


def _payload(text: str = "북마크 보여줘", **extra) -> dict:
    return {
        "text": text,
        "user_id": USER,
        "conversation_id": CONV,
        "job_id": JOB,
        "access_mode": "AUTO",
        "ai": managed_ai(),
        "context": {},
        **extra,
    }


def _runtime(rows: Rows, calls: list):
    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request)
        return httpx.Response(200, json={"data": {"items": []}})

    runtime = HarnessRuntime(service(rows), model_cls=SeenLC)
    runtime._core = CoreClient("http://core.test", "secret", httpx.MockTransport(handler))
    return runtime


def _read_call(call_id: str = "read-1") -> dict:
    return {"name": "list_bookmarks", "args": {}, "id": call_id, "type": "tool_call"}


def _write_call(call_id: str = "write-1") -> dict:
    return {"name": "bookmark_posting", "args": {"posting_id": POSTING}, "id": call_id, "type": "tool_call"}


def _tool_messages(messages: list, call_id: str) -> list[ToolMessage]:
    return [m for m in messages if isinstance(m, ToolMessage) and m.tool_call_id == call_id]


async def test_a_rerun_shows_the_user_once_and_the_first_runs_tool_results():
    SeenLC.seen = []
    ScriptedLC.replies = [
        {"tool_calls": [_read_call()]},
        {"content": "첫 답"},
    ]
    calls: list = []
    runtime = _runtime(Rows(), calls)
    await run(runtime, _payload())

    SeenLC.seen = []
    ScriptedLC.replies = [{"content": "다시 답"}]
    await run(runtime, _payload())

    messages = SeenLC.seen[0]
    user_id = str(_stable_ids(JOB)[0])
    assert len([m for m in messages if isinstance(m, HumanMessage) and m.id == user_id]) == 1
    call = next(m for m in messages if isinstance(m, AIMessage) and m.tool_calls)
    assert call.tool_calls[0]["name"] == "list_bookmarks"
    stored = _tool_messages(messages, "read-1")
    assert len(stored) == 1
    assert _tool_result_json(stored[0].content) == {"items": []}
    assert not [m for m in messages if isinstance(m, AIMessage) and "첫 답" in str(m.content)]


async def test_a_rerun_answers_its_own_unfinished_write_with_result_unknown():
    SeenLC.seen = []
    ScriptedLC.replies = [{"content": "확인했어요"}]
    runtime = _runtime(Rows(), [])
    graph = runtime._graph(REGISTRY["personal"])
    config = {"configurable": {"thread_id": str(CONV)}}
    user = HumanMessage("저장해줘", id=str(_stable_ids(JOB)[0]))
    dangling = AIMessage(content="", tool_calls=[_write_call()])
    await graph.aupdate_state(config, {"messages": [user, dangling]}, as_node="agent")

    await run(runtime, _payload("저장해줘"))

    messages = (await graph.aget_state(config)).values["messages"]
    answered = _tool_messages(messages, "write-1")
    assert len(answered) == 1
    assert json.loads(answered[0].content) == RESULT_UNKNOWN


async def test_a_rerun_answers_its_own_unfinished_read_with_tool_failed():
    SeenLC.seen = []
    ScriptedLC.replies = [{"content": "확인했어요"}]
    runtime = _runtime(Rows(), [])
    graph = runtime._graph(REGISTRY["personal"])
    config = {"configurable": {"thread_id": str(CONV)}}
    user = HumanMessage("점수 봐줘", id=str(_stable_ids(JOB)[0]))
    dangling = AIMessage(content="", tool_calls=[_read_call()])
    await graph.aupdate_state(config, {"messages": [user, dangling]}, as_node="agent")

    await run(runtime, _payload("점수 봐줘"))

    messages = (await graph.aget_state(config)).values["messages"]
    answered = _tool_messages(messages, "read-1")
    assert len(answered) == 1
    assert json.loads(answered[0].content) == {"error": "TOOL_FAILED"}


async def test_a_new_turn_still_answers_an_unfinished_write_with_tool_failed():
    SeenLC.seen = []
    ScriptedLC.replies = [{"content": "확인했어요"}]
    runtime = _runtime(Rows(), [])
    graph = runtime._graph(REGISTRY["personal"])
    config = {"configurable": {"thread_id": str(CONV)}}
    user = HumanMessage("저장해줘", id=str(_stable_ids(JOB)[0]))
    dangling = AIMessage(content="", tool_calls=[_write_call()])
    await graph.aupdate_state(config, {"messages": [user, dangling]}, as_node="agent")

    await run(runtime, _payload("다른 질문", job_id="88888888-8888-4888-8888-888888888888"))

    messages = (await graph.aget_state(config)).values["messages"]
    answered = _tool_messages(messages, "write-1")
    assert len(answered) == 1
    assert json.loads(answered[0].content) == {"error": "TOOL_FAILED"}


async def test_a_rerun_does_not_repeat_a_write_that_already_has_a_result():
    SeenLC.seen = []
    ScriptedLC.replies = [
        {"tool_calls": [_write_call()]},
        {"content": "저장했어요"},
    ]
    calls: list = []
    runtime = _runtime(Rows(), calls)
    await run(runtime, _payload("이 공고 저장해줘", access_mode="BYPASS"))
    assert len(calls) == 1

    SeenLC.seen = []
    ScriptedLC.replies = [
        {"tool_calls": [_write_call("write-2")]},
        {"content": "다시 답"},
    ]
    await run(runtime, _payload("이 공고 저장해줘", access_mode="BYPASS"))

    assert len(calls) == 1, "the write reached Core again"
    graph = runtime._graph(REGISTRY["personal"])
    messages = (await graph.aget_state({"configurable": {"thread_id": str(CONV)}})).values["messages"]
    repeated = _tool_messages(messages, "write-2")
    assert len(repeated) == 1
    assert _tool_result_json(repeated[0].content) == {"items": []}


async def test_a_rerun_counts_tool_calls_from_zero():
    SeenLC.seen = []
    ScriptedLC.replies = [
        {"tool_calls": [_read_call()]},
        {"content": "첫 답"},
    ]
    runtime = _runtime(Rows(), [])
    await run(runtime, _payload())
    graph = runtime._graph(REGISTRY["personal"])
    config = {"configurable": {"thread_id": str(CONV)}}
    assert (await graph.aget_state(config)).values["tool_calls_used"] == 1
    await graph.aupdate_state(config, {"tool_calls_used": _CAP}, as_node="agent")

    SeenLC.seen = []
    ScriptedLC.replies = [
        {"tool_calls": [_read_call("read-2")]},
        {"content": "다시 답"},
    ]
    await run(runtime, _payload())

    state = await graph.aget_state(config)
    assert state.values["tool_calls_used"] == 1
    assert _tool_messages(state.values["messages"], "read-2")
