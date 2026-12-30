from __future__ import annotations

import asyncio
import json
import re
from types import SimpleNamespace
from typing import ClassVar
from uuid import UUID

import httpx
import pytest
from langchain_core.messages import (
    AIMessage,
    AIMessageChunk,
    HumanMessage,
    SystemMessage,
    ToolMessage,
)
from langgraph.checkpoint.memory import MemorySaver
from pydantic import BaseModel

from app.config import Config
from app.domain import entities as ent
from app.domain.errors import FAILED_REPLY, DomainError
from app.domain.ui_text import english_text
from app.framework.provider_failure import ProviderHttpError
from app.harness import chat_turn, jobs, runtime_cards, runtime_state
from app.harness import model as model_module
from app.harness.core_client import CoreClient
from app.harness.graph import build_harness_graph
from app.harness.model import GateModel, settle_turn
from app.harness.policy import Tier
from app.harness.registry import REGISTRY
from app.harness.runtime import HarnessRuntime
from app.harness.tools import HarnessSpec, ToolSpec
from app.infrastructure.store_chat_jobs import assistant_message_id
from app.queue.worker import JobCancelled, JobFailed
from tests.fakes import ScriptedChat
from tests.harness_fakes import CONV, USER, Gate, Rows, ScriptedLC, managed_ai, run, service
from tests.permits import PERMIT
from tests.r2_fake import object_key


def _payload(text: str = "안녕", **extra) -> dict:
    return {
        "text": text,
        "user_id": USER,
        "conversation_id": CONV,
        "job_id": "99999999-9999-4999-8999-999999999999",
        "access_mode": "AUTO",
        "ai": managed_ai(),
        "context": {},
        **extra,
    }


async def test_turn_uses_gate_model_and_persists_reply():
    ScriptedLC.replies = [{"content": "안녕하세요"}]
    ScriptedLC.bound = []
    svc = service()
    items = await run(HarnessRuntime(svc, model_cls=ScriptedLC), _payload())
    assert ("custom", {"token": "안녕하세요"}) in items
    operation = items[-1][1]["operation"]
    user, assistant = svc.messages
    assert (user.role, assistant.role, assistant.text) == ("USER", "ASSISTANT", "안녕하세요")
    assert operation.result.value == {
        "assistantMessageId": str(assistant.id), "userMessageId": str(user.id), "approvalIds": []}
    assert svc.ai.settled == [("anthropic/claude-sonnet-5-5", 10, 5)]
    tools = {tool.name: tool for tool in ScriptedLC.bound[0]}
    assert "posting_id" in tools["bookmark_posting"].args_schema.model_fields


async def test_no_ai_options_gives_the_stub_reply():
    svc = service()
    items = await run(HarnessRuntime(svc), _payload(ai=None))
    assert svc.messages[-1].text.startswith("(로컬 스텁)")
    assert items[-1][0] == "values"


async def test_resume_flow_saves_state_and_text_answers_the_gate():
    from app.harness.router import select_harness
    from tests.harness_fakes import Rows
    rows = Rows({"company_id": None, "resume_state": {"status": "active", "phase": "mode_select"}})
    svc = service(rows)
    runtime = HarnessRuntime(svc)
    items = await run(runtime, _payload("서류 만들어줘", ai=None))
    assert any(mode == "custom" and chunk.get("type") == "done" and chunk["awaiting"] == "choice"
               for mode, chunk in items)
    choice = next(chunk for mode, chunk in items if mode == "custom" and chunk.get("type") == "choice")
    assert choice["gate"] == "mode_select"
    assert select_harness(rows.conversation).id == "personal"
    await run(runtime, _payload("그만할래", ai=None, job_id="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"))
    assert select_harness(rows.conversation).id == "personal"
    assert any("UPDATE approvals SET status = 'APPROVED'" in sql for sql, _ in rows.executed)
    chat = await runtime._graph(REGISTRY["personal"]).aget_state({"configurable": {"thread_id": str(CONV)}})
    assert chat.values["resume"]["status"] == "cancelled"
    assert f"{CONV}:resume" not in svc._checkpointer.storage


async def test_resume_turn_prefetches_pages_and_keeps_attachments(monkeypatch):
    from tests.harness_fakes import Rows

    async def fake_fetch(url):
        return "백엔드 공고 본문"

    monkeypatch.setattr(runtime_state, "fetch_page_text", fake_fetch)
    rows = Rows({"company_id": None, "resume_state": {"status": "active", "phase": "intake"}})
    evidence = "13131313-1313-4313-8313-131313131313"
    await run(HarnessRuntime(service(rows)), _payload(
        "이 공고 https://jobs.example/1 로 써줘", ai=None, context={"evidenceIds": [evidence]}))
    saved = json.loads(rows.conversation["resume_state"])
    assert saved["inputs"]["pages"] == {"https://jobs.example/1": "백엔드 공고 본문"}
    assert saved["inputs"]["attachments"] == [evidence]


def test_gate_answer_forwards_option_ids():
    from app.harness.runtime_cards import _gate_answer

    assert _gate_answer({"optionId": "resume"}) == {"option_id": "resume"}
    assert _gate_answer({"optionId": "resume", "optionIds": ["portfolio", "resume"]}) == {
        "option_id": "resume",
        "option_ids": ["portfolio", "resume"],
    }


async def test_bypass_intake_with_a_page_does_not_stop():
    from app.harness.personal.resume.flow import _must_stop
    assert not _must_stop({"access_mode": "BYPASS", "inputs": {"pages": {"u": "t"}}}, "intake")
    assert _must_stop({"access_mode": "BYPASS", "inputs": {}}, "intake")


def _says_flow(monkeypatch):
    """The small check works and says the text is about the document work."""
    async def about(*_args):
        return True

    monkeypatch.setattr(chat_turn, "about_flow", about)


async def test_intake_text_followup_sends_the_choice_with_done(monkeypatch):
    from tests.harness_fakes import Rows

    _says_flow(monkeypatch)

    rows = Rows({"company_id": None, "resume_state": None})
    runtime = HarnessRuntime(service(rows))
    first = await run(runtime, _payload(
        "내 프로필로 점수 올려 줘", ai=None, intent="boost", access_mode="BYPASS"))
    assert any(
        mode == "custom" and chunk.get("type") == "choice" and chunk.get("gate") == "intake"
        for mode, chunk in first)
    assert any(
        mode == "custom" and chunk.get("type") == "done" and chunk.get("awaiting") == "choice"
        for mode, chunk in first)
    second = await run(runtime, _payload(
        "이력서 만들기만 할게요. 자료는 지금 없어요.",
        ai=None,
        access_mode="BYPASS",
        job_id="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    ))
    assert any(
        mode == "custom" and chunk.get("type") == "choice" and chunk.get("gate") == "intake"
        for mode, chunk in second)
    assert any(
        mode == "custom" and chunk.get("type") == "done" and chunk.get("awaiting") == "choice"
        for mode, chunk in second)


async def test_resume_turn_saves_the_assistant_message():
    from tests.harness_fakes import Rows
    ScriptedLC.replies = [{"content": json.dumps({"message": "어떤 방식으로 쓸지 골라 주세요"})}]
    rows = Rows({"company_id": None, "resume_state": {"status": "active", "phase": "mode_select"}})
    svc = service(rows)
    items = await run(HarnessRuntime(svc, model_cls=ScriptedLC), _payload("서류 만들어줘"))
    assert [(m.role, m.text) for m in svc.messages] == [
        ("USER", "서류 만들어줘"), ("ASSISTANT", "어떤 방식으로 쓸지 골라 주세요")]
    done = [chunk for mode, chunk in items if mode == "custom" and chunk.get("type") == "done"]
    assert len(done) == 1
    assert done[0]["awaiting"] == "choice"
    assert done[0]["operation"]["result"]["value"]["assistantMessageId"] == str(svc.messages[-1].id)
    assert ("custom", {"token": "어떤 방식으로 쓸지 골라 주세요"}) in items


async def test_evidence_add_resume_runs_the_graph_with_a_system_note():
    from tests.harness_fakes import Rows

    evidence_id = "22222222-2222-4222-8222-222222222222"
    approval_id = "11111111-1111-4111-8111-111111111111"
    summary = "Added the test."
    rows = Rows({"company_id": None, "resume_state": None})
    rows.approvals[approval_id] = {
        "id": approval_id, "kind": "EVIDENCE_DRAFT",
        "tool_args": {"evidenceId": evidence_id, "summary": summary},
    }
    ScriptedLC.replies = [{"content": "이력서에 넣을까요?"}]
    svc = service(rows)
    runtime = HarnessRuntime(svc, model_cls=ScriptedLC)
    await run(runtime, _payload(
        "", job_id="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        resume={"approvalId": approval_id, "optionId": "add"}))

    state = await runtime._graph(REGISTRY["personal"]).aget_state(
        {"configurable": {"thread_id": str(CONV)}})
    notes = [m.content for m in state.values["messages"]
             if isinstance(m, HumanMessage) and m.content.startswith("[시스템]")]
    assert len(notes) == 1
    assert evidence_id in notes[0]
    assert summary in notes[0]


async def test_evidence_add_resume_stores_no_user_system_note():
    from tests.harness_fakes import Rows

    approval_id = "11111111-1111-4111-8111-111111111111"
    rows = Rows({"company_id": None, "resume_state": None})
    rows.approvals[approval_id] = {
        "id": approval_id, "kind": "EVIDENCE_DRAFT",
        "tool_args": {
            "evidenceId": "22222222-2222-4222-8222-222222222222", "summary": "Added the test."},
    }
    ScriptedLC.replies = [{"content": "이력서에 넣을까요?"}]
    svc = service(rows)
    runtime = HarnessRuntime(svc, model_cls=ScriptedLC)
    await run(runtime, _payload(
        "", job_id="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        resume={"approvalId": approval_id, "optionId": "add"}))

    assert not [m for m in svc.messages
                if m.role == "USER" and m.text.startswith("[시스템]")]


async def test_evidence_skip_resume_runs_no_turn(monkeypatch):
    from tests.harness_fakes import Rows

    approval_id = "11111111-1111-4111-8111-111111111111"
    rows = Rows({"company_id": None, "resume_state": None})
    rows.approvals[approval_id] = {
        "id": approval_id, "kind": "EVIDENCE_DRAFT",
        "tool_args": {
            "evidenceId": "22222222-2222-4222-8222-222222222222", "summary": "Added the test."},
    }
    svc = service(rows)
    runtime = HarnessRuntime(svc)

    async def fail(*args, **kwargs):
        raise AssertionError("the graph ran")
        yield

    monkeypatch.setattr(HarnessRuntime, "_stream_graph", fail)
    await run(runtime, _payload(
        "", ai=None, job_id="bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        resume={"approvalId": approval_id, "optionId": "skip"}))
    assert svc.messages == []


async def test_loop_guard_retry_other_runs_a_system_note_turn():
    from app.harness.runtime_cards import LOOP_RETRY_NOTE
    from tests.harness_fakes import Rows

    approval_id = "11111111-1111-4111-8111-111111111111"
    rows = Rows({"company_id": None, "resume_state": None})
    rows.approvals[approval_id] = {
        "id": approval_id, "kind": "LOOP_GUARD", "tool_args": None,
    }
    ScriptedLC.replies = [{"content": "다른 방법으로 해 볼게요"}]
    svc = service(rows)
    runtime = HarnessRuntime(svc, model_cls=ScriptedLC)
    await run(runtime, _payload(
        "", job_id="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        resume={"approvalId": approval_id, "optionId": "retry_other"}))

    state = await runtime._graph(REGISTRY["personal"]).aget_state(
        {"configurable": {"thread_id": str(CONV)}})
    notes = [m.content for m in state.values["messages"] if isinstance(m, HumanMessage)]
    assert LOOP_RETRY_NOTE in notes
    assert [(m.role, m.text) for m in svc.messages] == [
        ("ASSISTANT", "다른 방법으로 해 볼게요")]


async def test_loop_guard_stop_runs_no_turn(monkeypatch):
    from tests.harness_fakes import Rows

    approval_id = "11111111-1111-4111-8111-111111111111"
    rows = Rows({"company_id": None, "resume_state": None})
    rows.approvals[approval_id] = {
        "id": approval_id, "kind": "LOOP_GUARD", "tool_args": None,
    }
    svc = service(rows)
    runtime = HarnessRuntime(svc)

    async def fail(*args, **kwargs):
        raise AssertionError("the graph ran")
        yield

    monkeypatch.setattr(HarnessRuntime, "_stream_graph", fail)
    await run(runtime, _payload(
        "", ai=None, job_id="bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        resume={"approvalId": approval_id, "optionId": "stop"}))
    assert svc.messages == []


async def test_start_document_cancel_choice_resets_flow():
    from app.harness.personal import tools
    from app.harness.router import select_harness
    from app.harness.tools import ToolContext
    from tests.harness_fakes import Rows

    rows = Rows({"company_id": None, "resume_state": {"status": "active", "phase": "craft"}})
    svc = service(rows)
    tool = next(item for item in tools.PERSONAL_TOOLS if item.name == "start_document")
    result = await tool.run(ToolContext(
        user_id=str(USER), company_id=None, conversation_id=str(CONV),
        job_id="job-1", tool_call_id="call-1", db=rows, core=None,
    ), tool.args_model.model_validate({}))
    choice = result["choice"]
    assert choice["kind"] == "RESUME_GATE"
    assert choice["gate"] == "start_document"
    assert [item["id"] for item in choice["options"]] == ["continue", "cancel"]
    assert rows.approvals[choice["id"]]["kind"] == "RESUME_GATE"
    assert not any("resume_state" in sql for sql, _args in rows.executed)
    await run(HarnessRuntime(svc), _payload(
        "", ai=None, resume={"approvalId": choice["id"], "optionId": "cancel"}))
    saved = rows.conversation["resume_state"]
    if isinstance(saved, str):
        saved = json.loads(saved)
    assert saved["status"] == "cancelled"
    assert select_harness(rows.conversation).id == "personal"


def _saved_resume(rows):
    saved = rows.conversation["resume_state"]
    if isinstance(saved, str):
        saved = json.loads(saved)
    return saved


async def _ask_start(tool, rows, job_id):
    from app.harness.tools import ToolContext

    return await tool.run(ToolContext(
        user_id=str(USER), company_id=None, conversation_id=str(CONV),
        job_id=job_id, tool_call_id="call-" + job_id, db=rows, core=None,
    ), tool.args_model.model_validate({}))


async def test_start_document_second_ask_can_be_answered():
    from app.harness.personal import tools
    from tests.harness_fakes import Rows

    rows = Rows({"company_id": None, "resume_state": {"status": "active", "phase": "craft"}})
    runtime = HarnessRuntime(service(rows))
    tool = next(item for item in tools.PERSONAL_TOOLS if item.name == "start_document")
    first = await _ask_start(tool, rows, "job-1")
    await run(runtime, _payload(
        "", ai=None, resume={"approvalId": first["choice"]["id"], "optionId": "cancel"}))
    assert _saved_resume(rows)["status"] == "cancelled"

    restarted = await _ask_start(tool, rows, "job-2")
    from langgraph.types import Command
    assert isinstance(restarted, Command)
    assert restarted.goto == "resume_flow"
    assert restarted.update["resume"] == {"status": "active", "phase": "mode_select"}
    assert _saved_resume(rows)["status"] == "active"

    second = await _ask_start(tool, rows, "job-3")
    assert second["choice"]["id"] != first["choice"]["id"]
    await run(runtime, _payload(
        "", ai=None, job_id="bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        resume={"approvalId": second["choice"]["id"], "optionId": "cancel"}))
    assert _saved_resume(rows)["status"] == "cancelled"


async def test_boost_choice_answer_resumes_the_cycle(monkeypatch):
    scores = iter([1.0, 2.0, 3.0, 4.0])

    async def fake(*_args, **_kwargs):
        return {"fitScore": next(scores), "parts": {}, "topGap": "도메인", "plan": "FREE"}

    monkeypatch.setattr("app.framework.fit_judge.judge_fit", fake)
    from tests.harness_fakes import Rows

    rows = Rows({"company_id": None, "resume_state": {
        "status": "done",
        "drafts": {"markdown": "백엔드 경력"},
        "analysis": {"jobs": {"requirements": ["Python"], "keywords": ["Kafka"]}},
        "inputs": {"pages": {"https://jobs.example/1": "백엔드 공고"}},
    }})
    runtime = HarnessRuntime(service(rows))
    first = await run(runtime, _payload("점수 올려줘", ai=None, intent="boost", access_mode="ALWAYS_ASK"))
    boost = next(
        chunk for mode, chunk in first
        if mode == "custom" and chunk.get("gate") == "boost"
    )
    assert boost["kind"] == "RESUME_GATE"
    assert any(
        mode == "custom" and chunk.get("type") == "done" and chunk.get("awaiting") == "choice"
        for mode, chunk in first
    )
    assert boost["title"] == "점수를 한 번 더 올릴까요?"
    assert boost["detail"] == "적합도 1.0 → 2.0 (+1.0)"
    assert [item["id"] for item in boost["options"]] == ["continue", "stop", "cancel"]
    second = await run(runtime, _payload(
        "", ai=None, job_id="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        resume={"approvalId": boost["id"], "optionId": "continue"}))
    again = next(
        chunk for mode, chunk in second
        if mode == "custom" and chunk.get("gate") == "boost"
    )
    assert again["id"] != boost["id"]
    assert again["detail"] == "적합도 2.0 → 3.0 (+1.0)"


async def test_start_document_continue_choice_keeps_the_flow():
    from app.harness.personal import tools
    from app.harness.router import select_harness
    from app.harness.tools import ToolContext
    from tests.harness_fakes import Rows

    rows = Rows({"company_id": None, "resume_state": {"status": "active", "phase": "mode_select"}})
    svc = service(rows)
    runtime = HarnessRuntime(svc)
    await run(runtime, _payload("서류", ai=None))
    tool = next(item for item in tools.PERSONAL_TOOLS if item.name == "start_document")
    result = await tool.run(ToolContext(
        user_id=str(USER), company_id=None, conversation_id=str(CONV),
        job_id="job-1", tool_call_id="call-1", db=rows, core=None,
    ), tool.args_model.model_validate({}))
    phase_before = json.loads(rows.conversation["resume_state"])["phase"]
    await run(runtime, _payload(
        "", ai=None, job_id="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        resume={"approvalId": result["choice"]["id"], "optionId": "continue"}))
    saved = json.loads(rows.conversation["resume_state"])
    assert saved["status"] == "active"
    assert saved["phase"] == phase_before == "mode_select"
    assert select_harness(rows.conversation).id == "personal"


async def test_a_flow_reply_made_in_a_job_that_resumed_from_a_card_is_stored():
    from tests.harness_fakes import Rows
    ScriptedLC.replies = [
        {"content": json.dumps({"message": "어떤 방식으로 쓸지 골라 주세요"})},
        {"content": json.dumps({"message": "자료를 받았어요. 이력서 1개와 공고 1개예요."})},
    ]
    rows = Rows({"company_id": None, "resume_state": {"status": "active", "phase": "mode_select"}})
    svc = service(rows)
    runtime = HarnessRuntime(svc, model_cls=ScriptedLC)
    first = await run(runtime, _payload("서류 만들어줘"))
    gate_id = next(chunk["id"] for mode, chunk in first if mode == "custom" and chunk.get("type") == "choice")
    before = len(svc.messages)

    resumed = await run(runtime, _payload(
        "", job_id="dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        resume={"approvalId": gate_id, "optionId": "resume_based"}))

    streamed = [chunk["token"] for mode, chunk in resumed if mode == "custom" and "token" in chunk]
    assert streamed == ["자료를 받았어요. 이력서 1개와 공고 1개예요."]
    assert [(m.role, m.text) for m in svc.messages[before:]] == [("ASSISTANT", streamed[0])]
    done = next(c for mode, c in resumed if mode == "custom" and c.get("type") == "done")
    assert done["operation"]["result"]["value"]["assistantMessageId"] == str(svc.messages[-1].id)

    targets = next(c for mode, c in resumed if mode == "custom" and c.get("type") == "choice")
    quiet = await run(runtime, _payload("", job_id="eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
                                        resume={"approvalId": targets["id"], "optionId": "submit",
                                                "optionIds": ["submit", "resume"]}))
    assert not [chunk for mode, chunk in quiet if mode == "custom" and "token" in chunk]
    assert len(svc.messages) == before + 1, "a job going from card to card stores no old reply"


def _fit_call(call_id: str) -> dict:
    return {"name": "get_fit_score", "args": {}, "id": call_id, "type": "tool_call"}


async def test_new_turn_heals_tool_calls_a_crashed_turn_left_open():
    svc = service()
    runtime = HarnessRuntime(svc, model_cls=ScriptedLC)
    config = {"configurable": {"thread_id": str(CONV)}}
    graph = runtime._graph(REGISTRY["personal"])
    dangling = AIMessage(content="", tool_calls=[_fit_call("dead-1")])
    await graph.aupdate_state(config, {"messages": [HumanMessage("점수 봐줘"), dangling]}, as_node="agent")
    ScriptedLC.replies = [{"content": "다시 왔어요"}]
    await run(runtime, _payload("다시"))
    messages = (await graph.aget_state(config)).values["messages"]
    healed = [i for i, m in enumerate(messages) if isinstance(m, ToolMessage) and m.tool_call_id == "dead-1"]
    assert len(healed) == 1
    assert json.loads(messages[healed[0]].content) == {"error": "TOOL_FAILED"}
    assert isinstance(messages[healed[0] + 1], HumanMessage)


async def test_runaway_tool_loop_becomes_a_clean_domain_error(monkeypatch):
    monkeypatch.setattr(chat_turn, "RECURSION_LIMIT", 2)
    ScriptedLC.replies = [{"tool_calls": [_fit_call(f"f{i}")]} for i in range(5)]
    with pytest.raises(DomainError) as err:
        await run(HarnessRuntime(service(), model_cls=ScriptedLC), _payload("점수"))
    assert err.value.code == "INTERNAL"
    ScriptedLC.replies = []


def test_user_turn_message_id_is_stable_across_retries():
    from app.harness.runtime_state import _stable_ids
    payload = _payload("안녕")
    first = runtime_state._state(payload, {})["messages"][0]
    again = runtime_state._state(payload, {})["messages"][0]
    assert first.id == again.id == str(_stable_ids(payload["job_id"])[0])
    assert runtime_state._state({**payload, "job_id": "job-2"}, {})["messages"][0].id is None


async def test_turn_inputs_fetches_pages_concurrently_and_logs_failures(monkeypatch, caplog):
    started = asyncio.Event()

    async def fetch(url):
        if url.endswith("/1"):
            await started.wait()  # only finishes if the second fetch runs at the same time
            return "첫 공고"
        started.set()
        raise RuntimeError("down")

    monkeypatch.setattr(runtime_state, "fetch_page_text", fetch)
    async with asyncio.timeout(1):
        inputs = await runtime_state._turn_inputs({"text": "https://a.example/1 https://b.example/2"})
    assert inputs["pages"] == {"https://a.example/1": "첫 공고", "https://b.example/2": ""}
    assert "page prefetch failed" in caplog.text


async def test_failed_turn_settles_tokens_already_spent():
    gate = Gate()
    await settle_turn(gate, {"usage_id": "u1", "model": "m", "input_tokens": 10, "output_tokens": 0}, False)
    assert gate.settled == [("m", 10, 0)] and gate.released == []
    await settle_turn(gate, {"usage_id": "u2", "model": "m"}, False)
    assert gate.released == ["u2"]


def _gate_model(gate, cls) -> GateModel:
    return GateModel(gate, USER, ent.AiOptions(**managed_ai()), "job", {}, cls=cls)


async def test_gate_model_times_out_a_hung_llm_call(monkeypatch):
    monkeypatch.setattr(model_module, "_CALL_TIMEOUT_SECONDS", 0.01)

    class Hung(ScriptedLC):
        async def ainvoke(self, messages, **kwargs):
            await asyncio.sleep(1)
            return AIMessage(content="late")

    with pytest.raises(DomainError) as err:
        await _gate_model(Gate(), Hung).ainvoke([HumanMessage("hi")])
    assert err.value.code == "PROVIDER_ERROR"


def _first_chunk_timeout(model: str, chunks_received: int = 0):
    try:
        from langchain_openai import StreamChunkTimeoutError
    except ImportError:
        class StreamChunkTimeoutError(TimeoutError):
            def __init__(self, timeout_s, *, model_name=None, chunks_received=0):
                self.timeout_s = timeout_s
                self.model_name = model_name
                self.chunks_received = chunks_received
                super().__init__(f"no chunks in {timeout_s}s")
    return StreamChunkTimeoutError(
        120.0, model_name=model, chunks_received=chunks_received)


class _FallbackGate(Gate):
    def __init__(self, fallback: str = ""):
        super().__init__()
        self.fallback = fallback

    def _levers_config(self):
        from app.config import Config
        return Config(model_fallback=self.fallback)


class _TimeoutThenAnswer:
    """First model call gets langchain-openai's first-chunk timeout; the next streams."""

    models: ClassVar[list[str]] = []
    failures: ClassVar[int] = 1

    def __init__(self, **kwargs):
        self.model = kwargs["model"]
        type(self).models.append(self.model)
        self.attempt = len(type(self).models)

    def bind_tools(self, tools, **kwargs):
        return self

    async def astream(self, messages, **kwargs):
        if self.attempt <= type(self).failures:
            raise _first_chunk_timeout(self.model)
        yield AIMessageChunk(
            content="답",
            usage_metadata={"input_tokens": 3, "output_tokens": 2, "total_tokens": 5},
        )


async def test_gate_model_retries_first_chunk_timeout_on_fallback_model():
    _TimeoutThenAnswer.models = []
    _TimeoutThenAnswer.failures = 1
    gate = _FallbackGate("anthropic/claude-haiku-5-5")
    turn: dict = {}
    model = GateModel(gate, USER, ent.AiOptions(**managed_ai()), "job", turn,
                      cls=_TimeoutThenAnswer)
    parts = [chunk.content async for chunk in model.astream([HumanMessage("hi")])]
    assert parts == ["답"]
    assert _TimeoutThenAnswer.models == [
        "anthropic/claude-sonnet-5-5", "anthropic/claude-haiku-5-5"]
    assert turn["model"] == "anthropic/claude-haiku-5-5"
    await settle_turn(gate, turn, True)
    assert gate.settled == [("anthropic/claude-haiku-5-5", 3, 2)]


@pytest.mark.parametrize("model_name", [
    "deepseek/deepseek-v4.1-flash-1017",  # FREE
    "deepseek/deepseek-v4.1-flash-1214",  # the light model
])
async def test_a_retry_never_moves_to_a_provider_outside_the_models_own(model_name):
    """Privacy policy: a FREE request is not passed to Anthropic, which serves the paid plans."""
    _TimeoutThenAnswer.models = []
    _TimeoutThenAnswer.failures = 1
    gate = _FallbackGate("anthropic/claude-haiku-5-5")

    async def plan_model(_user_id, ai):
        ai.model = model_name

    gate.check = plan_model
    turn: dict = {}
    model = GateModel(gate, USER, ent.AiOptions(**managed_ai()), "job", turn,
                      cls=_TimeoutThenAnswer)
    parts = [chunk.content async for chunk in model.astream([HumanMessage("hi")])]
    assert parts == ["답"]
    assert _TimeoutThenAnswer.models == [model_name] * 2
    assert turn["model"] == model_name


async def test_gate_model_retries_on_the_same_model_when_fallback_is_empty():
    _TimeoutThenAnswer.models = []
    _TimeoutThenAnswer.failures = 1
    gate = _FallbackGate()
    turn: dict = {}
    model = GateModel(gate, USER, ent.AiOptions(**managed_ai()), "job", turn,
                      cls=_TimeoutThenAnswer)
    parts = [chunk.content async for chunk in model.astream([HumanMessage("hi")])]
    assert parts == ["답"]
    assert _TimeoutThenAnswer.models == ["anthropic/claude-sonnet-5-5"] * 2
    assert turn["model"] == "anthropic/claude-sonnet-5-5"


async def test_gate_model_retry_failure_raises_the_provider_error():
    _TimeoutThenAnswer.models = []
    _TimeoutThenAnswer.failures = 2
    gate = _FallbackGate("anthropic/claude-haiku-5-5")
    model = GateModel(gate, USER, ent.AiOptions(**managed_ai()), "job", {},
                      cls=_TimeoutThenAnswer)
    with pytest.raises(DomainError) as err:
        async for _ in model.astream([HumanMessage("hi")]):
            pass
    assert (err.value.status, err.value.code, err.value.message) == (
        502, "PROVIDER_ERROR", "AI provider request failed")
    assert _TimeoutThenAnswer.models == [
        "anthropic/claude-sonnet-5-5", "anthropic/claude-haiku-5-5"]


async def test_gate_model_does_not_retry_a_timeout_after_a_chunk_streamed():
    calls = []

    class StreamThenTimeout:
        def __init__(self, **kwargs):
            calls.append(kwargs["model"])

        def bind_tools(self, tools, **kwargs):
            return self

        async def astream(self, messages, **kwargs):
            yield AIMessageChunk(content="반")
            raise _first_chunk_timeout("anthropic/claude-sonnet-5-5", chunks_received=1)

    model = GateModel(_FallbackGate("anthropic/claude-haiku-5-5"), USER,
                      ent.AiOptions(**managed_ai()), "job", {}, cls=StreamThenTimeout)
    parts = []
    with pytest.raises(DomainError) as err:
        async for chunk in model.astream([HumanMessage("hi")]):
            parts.append(chunk.content)
    assert parts == ["반"]
    assert calls == ["anthropic/claude-sonnet-5-5"]
    assert err.value.code == "PROVIDER_ERROR"


class _InvokeTimeoutThenAnswer:
    """First ainvoke gets the first-chunk timeout; the next one answers."""

    models: ClassVar[list[str]] = []

    def __init__(self, **kwargs):
        self.model = kwargs["model"]
        type(self).models.append(self.model)
        self.attempt = len(type(self).models)

    def bind_tools(self, tools, **kwargs):
        return self

    async def ainvoke(self, messages, **kwargs):
        if self.attempt == 1:
            raise _first_chunk_timeout(self.model)
        return AIMessage(content="답")


async def test_gate_model_ainvoke_retries_a_silent_first_chunk_on_the_fallback():
    _InvokeTimeoutThenAnswer.models = []
    gate = _FallbackGate("anthropic/claude-haiku-5-5")
    turn: dict = {}
    model = GateModel(gate, USER, ent.AiOptions(**managed_ai()), "job", turn,
                      cls=_InvokeTimeoutThenAnswer)
    assert (await model.ainvoke([HumanMessage("hi")])).content == "답"
    assert _InvokeTimeoutThenAnswer.models == [
        "anthropic/claude-sonnet-5-5", "anthropic/claude-haiku-5-5"]
    assert turn["model"] == "anthropic/claude-haiku-5-5"


async def test_gate_model_ainvoke_falls_back_on_a_503():
    class Busy:
        models: ClassVar[list[str]] = []

        def __init__(self, **kwargs):
            self.model = kwargs["model"]
            type(self).models.append(self.model)

        def bind_tools(self, tools, **kwargs):
            return self

        async def ainvoke(self, messages, **kwargs):
            if len(type(self).models) == 1:
                err = RuntimeError("busy")
                err.status_code = 503
                raise err
            return AIMessage(content="답")

    model = GateModel(_FallbackGate("anthropic/claude-haiku-5-5"), USER,
                      ent.AiOptions(**managed_ai()), "job", {}, cls=Busy)
    assert (await model.ainvoke([HumanMessage("hi")])).content == "답"
    assert Busy.models == ["anthropic/claude-sonnet-5-5", "anthropic/claude-haiku-5-5"]


async def test_gate_model_ainvoke_reports_when_the_fallback_also_fails(caplog):
    class AlwaysBusy:
        models: ClassVar[list[str]] = []

        def __init__(self, **kwargs):
            type(self).models.append(kwargs["model"])

        def bind_tools(self, tools, **kwargs):
            return self

        async def ainvoke(self, messages, **kwargs):
            err = RuntimeError("busy")
            err.status_code = 503
            raise err

    AlwaysBusy.models = []
    model = GateModel(_FallbackGate("anthropic/claude-haiku-5-5"), USER,
                      ent.AiOptions(**managed_ai()), "job", {}, cls=AlwaysBusy)
    with caplog.at_level("ERROR"), pytest.raises(DomainError) as err:
        await model.ainvoke([HumanMessage("hi")])
    assert err.value.code == "PROVIDER_ERROR"
    assert AlwaysBusy.models == ["anthropic/claude-sonnet-5-5", "anthropic/claude-haiku-5-5"]
    records = [r for r in caplog.records if r.getMessage() == "provider call failed"]
    assert records and all(r.levelname == "ERROR" and r.exc_info is None for r in records)


async def test_gate_model_ainvoke_does_not_retry_other_errors():
    calls = []

    class Boom:
        def __init__(self, **kwargs):
            calls.append(kwargs["model"])

        def bind_tools(self, tools, **kwargs):
            return self

        async def ainvoke(self, messages, **kwargs):
            raise RuntimeError("boom")

    model = GateModel(_FallbackGate("anthropic/claude-haiku-5-5"), USER,
                      ent.AiOptions(**managed_ai()), "job", {}, cls=Boom)
    with pytest.raises(DomainError) as err:
        await model.ainvoke([HumanMessage("hi")])
    assert err.value.code == "PROVIDER_ERROR"
    assert calls == ["anthropic/claude-sonnet-5-5"]


async def test_gate_model_sends_openrouter_provider_routing_for_the_free_model():
    built = []

    class Recording(ScriptedLC):
        def __init__(self, **kwargs):
            super().__init__(**kwargs)
            built.append(kwargs)

    class FreeGate(Gate):
        async def check(self, user_id, ai):
            ai.model = "deepseek/deepseek-v4.1-flash-1017"

        async def _route(self, user_id, ai):
            chat = SimpleNamespace(base_url="http://llm.test", config=SimpleNamespace())
            return chat, "key", ai.model, None

    await _gate_model(FreeGate(), Recording).ainvoke([HumanMessage("hi")])
    assert built[0]["extra_body"]["provider"] == {
        "order": ["together", "fireworks"], "only": ["together", "fireworks"], "allow_fallbacks": False,
        "data_collection": "deny"}


class _JobCtx:
    def __init__(self):
        self.job = {"id": UUID("99999999-9999-4999-8999-999999999999"), "user_id": USER,
                    "conversation_id": CONV, "payload": {"text": "hi"}}
        self.events: list = []

    async def emit(self, kind, data):
        self.events.append((kind, data))


async def test_queue_turn_closes_the_graph_stream_when_cancelled(monkeypatch):
    # Closing later, from GC in another Context, broke the stream's contextvar resets.
    # The claim is fresh, so the first event is not a cancel check. Zero makes that
    # check wait no time, and the cancel still closes the stream before any row.
    monkeypatch.setattr(jobs, "_CANCEL_CHECK_SECONDS", 0.0)
    closed = []

    class Graph:
        async def astream(self, *args, **kwargs):
            try:
                yield "custom", {"token": "a"}
                yield "custom", {"token": "b"}
            finally:
                closed.append(True)

    async def cancelled(job_id):
        return True

    ctx = _JobCtx()
    with pytest.raises(JobCancelled):
        await jobs.run_queue_turn(SimpleNamespace(graph=Graph()), ctx, cancelled)
    assert closed == [True]
    assert ctx.events == [], "the cancel's own status change writes the one cancelled event (0055)"


async def test_queue_turn_checks_cancellation_once_per_second_and_before_done(monkeypatch):
    clock = {"now": 100.0}
    monkeypatch.setattr(jobs, "monotonic", lambda: clock["now"])

    class Graph:
        async def astream(self, *args, **kwargs):
            for i in range(49):
                yield "custom", {"token": str(i)}
            clock["now"] += 1.0
            yield "custom", {"token": "49"}
            yield "values", {"operation": {"id": "op-1"}}

    checks = []

    async def cancelled(job_id):
        checks.append(job_id)
        return False

    ctx = _JobCtx()
    assert await jobs.run_queue_turn(SimpleNamespace(graph=Graph()), ctx, cancelled) == {"operationId": "op-1"}
    assert len(checks) == 2
    tokens = [payload["text"] for kind, payload in ctx.events if kind == "token"]
    assert "".join(tokens) == "".join(str(i) for i in range(50))
    assert tokens[0] == "0" and len(tokens) == 2, (
        "the first piece alone, then tokens inside 100ms and under 200 characters as one row")
    assert ctx.events[-1][0] == "done"


async def test_queue_turn_writes_a_quiet_batch_before_a_cancel(monkeypatch):
    import asyncio

    from app.queue.worker import JobCancelled

    class Graph:
        async def astream(self, *args, **kwargs):
            yield "custom", {"token": "지금까지"}
            await asyncio.sleep(0.25)
            yield "custom", {"token": " 쓴 글"}

    monkeypatch.setattr(jobs, "_CANCEL_CHECK_SECONDS", 0.0)
    calls = []

    async def cancelled(_job_id):
        calls.append(_job_id)
        return len(calls) > 1

    ctx = _JobCtx()
    with pytest.raises(JobCancelled):
        await jobs.run_queue_turn(SimpleNamespace(graph=Graph()), ctx, cancelled)
    assert ctx.events == [("token", {"text": "지금까지"})], "the timer wrote the batch during the pause"


async def test_queue_turn_keeps_a_batch_the_timer_is_writing_when_the_stream_ends():
    import asyncio

    class SlowCtx(_JobCtx):
        async def emit(self, kind, payload):
            await asyncio.sleep(0.3)
            await super().emit(kind, payload)

    class Graph:
        async def astream(self, *args, **kwargs):
            yield "custom", {"token": "마지막"}
            await asyncio.sleep(0.15)

    async def cancelled(_job_id):
        return False

    ctx = SlowCtx()
    await jobs.run_queue_turn(SimpleNamespace(graph=Graph()), ctx, cancelled)
    assert ctx.events == [("token", {"text": "마지막"})]


def _runtime_ctx() -> _JobCtx:
    ctx = _JobCtx()
    ctx.job["payload"] = {
        "text": "hi", "ai": managed_ai(), "access_mode": "AUTO", "context": {}}
    return ctx


async def _not_cancelled(_job_id):
    return False


async def test_queue_turn_retries_first_chunk_timeout_and_emits_done():
    _TimeoutThenAnswer.models = []
    _TimeoutThenAnswer.failures = 1
    svc = service()
    svc.ai._levers_config = lambda: Config(model_fallback="anthropic/claude-haiku-5-5")
    runtime = HarnessRuntime(svc, model_cls=_TimeoutThenAnswer)
    ctx = _runtime_ctx()
    result = await jobs.run_queue_turn(SimpleNamespace(graph=runtime), ctx, _not_cancelled)
    assert result["operationId"]
    assert ctx.events[-1][0] == "done"
    assert [payload["text"] for kind, payload in ctx.events if kind == "token"] == ["답"]
    assert _TimeoutThenAnswer.models == [
        "anthropic/claude-sonnet-5-5", "anthropic/claude-haiku-5-5"]


async def test_queue_turn_provider_timeout_after_retry_emits_normal_error():
    _TimeoutThenAnswer.models = []
    _TimeoutThenAnswer.failures = 2
    svc = service()
    svc.ai._levers_config = lambda: Config(model_fallback="anthropic/claude-haiku-5-5")
    runtime = HarnessRuntime(svc, model_cls=_TimeoutThenAnswer)
    ctx = _runtime_ctx()
    with pytest.raises(JobFailed) as err:
        await jobs.run_queue_turn(SimpleNamespace(graph=runtime), ctx, _not_cancelled)
    assert err.value.error["code"] == "PROVIDER_ERROR"
    assert err.value.error["message"] == "AI provider request failed"
    assert [payload for kind, payload in ctx.events if kind == "error"] == [
        {"error": err.value.error}]
    assert _TimeoutThenAnswer.models == [
        "anthropic/claude-sonnet-5-5", "anthropic/claude-haiku-5-5"]


async def test_queue_turn_writes_the_pending_batch_when_the_graph_fails():
    class Graph:
        async def astream(self, *args, **kwargs):
            yield "custom", {"token": "반쯤"}
            raise RuntimeError("provider dropped")

    async def cancelled(_job_id):
        return False

    ctx = _JobCtx()
    with pytest.raises(RuntimeError):
        await jobs.run_queue_turn(SimpleNamespace(graph=Graph()), ctx, cancelled)
    assert ctx.events == [("token", {"text": "반쯤"})]


async def test_queue_turn_flushes_tokens_before_a_card_and_at_the_size_cap(monkeypatch):
    monkeypatch.setattr(jobs, "monotonic", lambda: 100.0)

    class Graph:
        async def astream(self, *args, **kwargs):
            yield "custom", {"token": "시"}
            yield "custom", {"token": "가" * 150}
            yield "custom", {"token": "나" * 60}
            yield "custom", {"token": "다"}
            yield "custom", {"type": "status", "text": "공고를 읽는 중", "phase": "working"}
            yield "custom", {"token": "라"}

    async def cancelled(_job_id):
        return False

    ctx = _JobCtx()
    await jobs.run_queue_turn(SimpleNamespace(graph=Graph()), ctx, cancelled)
    assert [(kind, payload.get("text")) for kind, payload in ctx.events] == [
        ("token", "시"),
        ("token", "가" * 150 + "나" * 60),
        ("token", "다"),
        ("status", "공고를 읽는 중"),
        ("token", "라"),
    ]


async def test_queue_turn_reports_a_run_that_stops_on_a_card():
    class Graph:
        async def astream(self, *args, **kwargs):
            yield "custom", {"type": "done", "awaiting": "approval"}
            yield "values", {}

    async def cancelled(_job_id):
        return False

    ctx = _JobCtx()
    assert await jobs.run_queue_turn(SimpleNamespace(graph=Graph()), ctx, cancelled) == {"awaiting": "approval"}


async def test_queue_turn_stores_a_graph_result_for_the_stream_and_replay():
    card = {
        "type": "result",
        "source": "external",
        "taskLine": "이력서 수정",
        "documentId": "doc-1",
        "fileName": "이력서.pdf",
    }

    class Graph:
        async def astream(self, *args, **kwargs):
            yield "custom", card
            yield "values", {}

    async def cancelled(_job_id):
        return False

    ctx = _JobCtx()
    await jobs.run_queue_turn(SimpleNamespace(graph=Graph()), ctx, cancelled)
    ((kind, stored),) = ctx.events
    legacy = {key: value for key, value in card.items() if key != "type"}
    assert kind == "result"
    assert {key: stored[key] for key in legacy} == legacy
    assert stored["a2ui"]["1.0"]["surfaceId"] == stored["a2ui"]["v0.9.1"]["surfaceId"] == stored["sid"]


async def test_queue_turn_stores_status_and_notice_frames_whole():
    since = "2026-11-13T00:00:00.000000Z"
    status = {"type": "status", "text": "공고 요건을 읽는 중", "phase": "working", "since": since}
    notice = {"type": "notice", "text": "“자격 요건”은 로그인이 필요한 영역이라 읽지 못했어요."}

    class Graph:
        async def astream(self, *args, **kwargs):
            yield "custom", status
            yield "custom", notice
            yield "values", {}

    async def cancelled(_job_id):
        return False

    ctx = _JobCtx()
    await jobs.run_queue_turn(SimpleNamespace(graph=Graph()), ctx, cancelled)
    assert ctx.events == [
        ("status", {key: value for key, value in status.items() if key != "type"}),
        ("notice", {"text": notice["text"]}),
    ]


async def test_turn_inputs_keep_github_links_out_of_the_page_reads(monkeypatch):
    fetched = []

    async def fetch(url):
        fetched.append(url)
        return "공고 본문"

    monkeypatch.setattr(runtime_state, "fetch_page_text", fetch)
    inputs = await runtime_state._turn_inputs({
        "text": "https://github.com/me https://a.example/1 https://b.example/2",
        "context": {"urls": ["https://github.com/me/repo"]},
    })
    assert inputs["github"] == ["https://github.com/me", "https://github.com/me/repo"]
    assert list(inputs["pages"]) == fetched == ["https://a.example/1", "https://b.example/2"]


async def test_turn_inputs_keep_links_past_the_prefetch_for_open_page(monkeypatch):
    async def fetch(url):
        return "본문"

    monkeypatch.setattr(runtime_state, "fetch_page_text", fetch)
    inputs = await runtime_state._turn_inputs(
        {"text": "https://a.example/1 https://b.example/2 https://c.example/3"})
    assert list(inputs["pages"]) == ["https://a.example/1", "https://b.example/2"]
    assert inputs["links"] == ["https://c.example/3"]


def test_merge_inputs_unions_links():
    from app.harness.personal.resume.posting_input import merge_inputs

    merged = merge_inputs({"links": ["https://a.example"]}, {"links": ["https://b.example", "https://a.example"]})
    assert merged["links"] == ["https://a.example", "https://b.example"]


def _saved_flow(rows) -> dict:
    saved = rows.conversation["resume_state"]
    return json.loads(saved) if isinstance(saved, str) else saved


async def _plain_request(monkeypatch, intent):
    from tests.harness_fakes import Rows

    async def fetch(url):
        return "공고 본문"

    monkeypatch.setattr(runtime_state, "fetch_page_text", fetch)
    rows = Rows({"company_id": None, "resume_state": None})
    context = {"evidenceIds": ["e1", "e2", "e3"]}
    text = "공고 맞춤 이력서 만들어줘 https://jobs.example/1 https://github.com/me"
    payload = _payload(text, ai=None, intent=intent, context=context)
    await run(HarnessRuntime(service(rows)), payload)
    return _saved_flow(rows)


async def test_plain_resume_request_with_attachments_starts_the_posting_flow(monkeypatch):
    saved = await _plain_request(monkeypatch, None)
    assert (saved["status"], saved["scenario"], saved["phase"]) == ("active", "A", "intake")
    assert saved["inputs"]["attachments"] == ["e1", "e2", "e3"]
    assert list(saved["inputs"]["pages"]) == ["https://jobs.example/1"]


async def test_a_set_intent_wins_over_the_plain_request(monkeypatch):
    saved = await _plain_request(monkeypatch, "fit")
    assert saved["scenario"] == "E"


async def _steer_state(monkeypatch, *, resume, tasks=(), text="회사 기술 위주로 봐줘"):
    from tests.harness_fakes import Rows

    snapshot = SimpleNamespace(
        values={"resume": resume, "messages": [AIMessage(content="답")]}, tasks=tasks, next=())

    class FakeGraph:
        async def aget_state(self, config, subgraphs=False):
            return snapshot

    sent = []

    async def stream(self, graph, state, config, stream_mode):
        sent.append(state)
        return
        yield

    async def persist(self, *args, **kwargs):
        return None

    monkeypatch.setattr(HarnessRuntime, "_stream_graph", stream)
    monkeypatch.setattr(HarnessRuntime, "_persist", persist)
    runtime = HarnessRuntime(service(Rows({"company_id": None, "resume_state": resume})))
    _ = [item async for item in chat_turn.chat_turn(
        runtime, FakeGraph(), _payload(text, ai=None), {"resume_state": resume}, {}, None, None, {},
        REGISTRY["personal"])]
    return sent[0]


async def test_text_mid_flow_with_no_gate_open_steers_the_flow(monkeypatch):
    _says_flow(monkeypatch)
    state = await _steer_state(monkeypatch, resume={"status": "active", "phase": "analyze"})
    assert state["steer"] == "회사 기술 위주로 봐줘"


async def test_no_steer_outside_a_flow_or_for_blank_text(monkeypatch):
    assert "steer" not in await _steer_state(monkeypatch, resume={"status": "done"})
    assert "steer" not in await _steer_state(
        monkeypatch, resume={"status": "active"}, text="  ")


async def test_text_at_a_resume_gate_still_answers_it_not_steers(monkeypatch):
    from langgraph.types import Command

    _says_flow(monkeypatch)

    gate = SimpleNamespace(interrupts=[SimpleNamespace(value={
        "kind": "RESUME_GATE", "approval_id": "11111111-1111-4111-8111-111111111111"})])
    state = await _steer_state(monkeypatch, resume={"status": "active"}, tasks=(gate,))
    assert isinstance(state, Command)
    assert state.resume["text"] == "회사 기술 위주로 봐줘"


class _IntentLLM:
    def __init__(self, answer=None, error=None):
        self.answer = answer
        self.error = error
        self.calls: list = []

    async def ainvoke(self, messages, **kwargs):
        self.calls.append(messages)
        if self.error is not None:
            raise self.error
        return AIMessage(content=self.answer or "")


async def _gate_turn(monkeypatch, *, waiting, resume, text, answer=None, error=None, done=False,
                     retried=False):
    from app.harness.runtime_state import _stable_ids
    from app.harness.turn import turn_model
    from tests.harness_fakes import Rows

    payload = _payload(text, ai=None)
    messages = []
    if retried:
        messages = [HumanMessage(content=text, id=str(_stable_ids(payload["job_id"])[0]))]
    task = SimpleNamespace(
        interrupts=[SimpleNamespace(value=waiting)] if waiting else (),
        state=SimpleNamespace(values={}),
    )
    snapshot = SimpleNamespace(
        values={"resume": resume, "messages": [AIMessage(content="답"), *messages]},
        tasks=(task,) if waiting else (),
        next=(),
    )
    sent = []

    class FakeGraph:
        async def aget_state(self, config, subgraphs=False):
            return snapshot

    async def stream(self, graph, state, config, stream_mode):
        sent.append(state)
        if isinstance(state, dict) and "resume" in state:
            snapshot.values = {**snapshot.values, "resume": state["resume"]}
        if done:
            yield "custom", {"type": "done", "awaiting": "choice"}
        return
        yield

    async def persist(self, *args, **kwargs):
        return None

    monkeypatch.setattr(HarnessRuntime, "_stream_graph", stream)
    monkeypatch.setattr(HarnessRuntime, "_persist", persist)
    rows = Rows({"company_id": None, "resume_state": resume})
    if waiting and waiting.get("approval_id"):
        rows.approvals[str(waiting["approval_id"])] = {
            "id": waiting["approval_id"],
            "kind": waiting.get("kind"),
            "title": "어떤 말투로 쓸까요?",
            "options": json.dumps([
                {"id": "preserve", "label": "원래 말투로"},
                {"id": "concise", "label": "짧게"},
                {"id": "technical", "label": "기술 중심으로"},
                {"id": "collaborative", "label": "협업 중심으로"},
            ]),
        }
    svc = service(rows)
    llm = _IntentLLM(answer, error)
    token = turn_model.set(llm)
    try:
        _ = [item async for item in chat_turn.chat_turn(
            HarnessRuntime(svc), FakeGraph(), payload, {"resume_state": resume}, {}, None, None, {},
            REGISTRY["personal"])]
    finally:
        turn_model.reset(token)
    return (sent[0] if sent else None), rows, svc, llm


_TONE_GATE = {
    "kind": "RESUME_GATE",
    "gate": "tone",
    "approval_id": "11111111-1111-4111-8111-111111111111",
}


async def test_unrelated_text_closes_the_resume_card_and_reaches_the_agent(monkeypatch):
    from app.harness.graph import _route_resume

    state, rows, _svc, llm = await _gate_turn(
        monkeypatch,
        waiting=_TONE_GATE,
        resume={"status": "active", "phase": "tone"},
        text="사람인 로그인 정보를 저장해 줘",
        answer="OTHER",
    )
    assert isinstance(state, dict)
    assert _route_resume(state) == "agent"
    assert state["resume"] == {"status": "cancelled"}
    assert "steer" not in state
    assert llm.calls
    assert json.loads(rows.conversation["resume_state"]) == {"status": "cancelled"}
    assert any("UPDATE approvals SET status = 'REJECTED'" in sql for sql, _ in rows.executed)


@pytest.mark.parametrize("text", [
    "열린 공고를 직무별로 검색해 줘", "내가 앞에서 무슨 할 일을 추가해 달라고 했지?", "공고 다섯 개를 비교해 줘"])
@pytest.mark.parametrize("answer", [None, "모르겠어요"])
async def test_a_failed_check_never_leaves_the_message_at_the_card(monkeypatch, text, answer):
    from langgraph.types import Command

    from app.harness.graph import _route_resume

    state, _rows, _svc, _llm = await _gate_turn(
        monkeypatch,
        waiting=_TONE_GATE,
        resume={"status": "active", "phase": "tone"},
        text=text,
        answer=answer,
        error=None if answer else RuntimeError("small model down"),
    )
    assert not isinstance(state, Command)
    assert _route_resume(state) == "agent"
    assert "steer" not in state
    said = [message.content for message in state["messages"]]
    assert said[0] == text
    assert "open_card" in said[-1] and "짧게" in said[-1]


@pytest.mark.parametrize("text", [
    "사람인 로그인 정보를 저장해 줘",
    "Please save my Sara in.co.kr login info.",
])
async def test_later_turn_does_not_restart_the_quick_start(monkeypatch, text):
    from app.harness.graph import _route_resume

    state, _rows, _svc, _llm = await _gate_turn(
        monkeypatch,
        waiting=_TONE_GATE,
        resume={"status": "active", "phase": "tone"},
        text=text,
        answer="OTHER",
    )
    assert isinstance(state, dict)
    assert _route_resume(state) == "agent"
    assert state["resume"] == {"status": "cancelled"}
    assert "intent" in state and state["intent"] is None


async def test_plain_turn_clears_the_checkpointed_quick_start_intent(monkeypatch):
    state, _rows, _svc, _llm = await _gate_turn(
        monkeypatch,
        waiting=None,
        resume={"status": "cancelled"},
        text="사람인 로그인 정보를 저장해 줘",
    )
    assert state["intent"] is None


async def test_retried_job_keeps_the_card_and_skips_the_model(monkeypatch):
    state, rows, _svc, llm = await _gate_turn(
        monkeypatch,
        waiting=_TONE_GATE,
        resume={"status": "active", "phase": "tone"},
        text="사람인 로그인 정보를 저장해 줘",
        answer="OTHER",
        retried=True,
    )
    assert state is None
    assert llm.calls == []
    assert rows.executed == []
    assert rows.conversation["resume_state"] == {"status": "active", "phase": "tone"}


async def test_label_text_answers_the_card_without_the_model(monkeypatch):
    from langgraph.types import Command

    async def fail(*args):
        raise AssertionError("about_flow called")

    monkeypatch.setattr(chat_turn, "about_flow", fail)
    state, _rows, _svc, _llm = await _gate_turn(
        monkeypatch,
        waiting=_TONE_GATE,
        resume={"status": "active", "phase": "tone"},
        text="짧게",
    )
    assert isinstance(state, Command)
    assert state.resume["text"] == "짧게"


async def test_flow_adjustment_text_answers_the_card(monkeypatch):
    from langgraph.types import Command

    state, _rows, _svc, llm = await _gate_turn(
        monkeypatch,
        waiting=_TONE_GATE,
        resume={"status": "active", "phase": "tone"},
        text="좀 더 담백하게 써 줘",
        answer="FLOW",
    )
    assert isinstance(state, Command)
    assert state.resume["text"] == "좀 더 담백하게 써 줘"
    assert llm.calls


async def test_unrelated_text_mid_flow_does_not_steer_and_reaches_the_agent(monkeypatch):
    from app.harness.graph import _route_resume

    state, rows, _svc, _llm = await _gate_turn(
        monkeypatch,
        waiting=None,
        resume={"status": "active", "phase": "analyze"},
        text="사람인 로그인 정보를 저장해 줘",
        answer="OTHER",
    )
    assert isinstance(state, dict)
    assert _route_resume(state) == "agent"
    assert "steer" not in state
    assert state["resume"] == {"status": "cancelled"}
    assert json.loads(rows.conversation["resume_state"]) == {"status": "cancelled"}


async def test_typed_gate_answer_is_stored_once_when_the_turn_ends_at_a_card(monkeypatch):
    _state, _rows, svc, _llm = await _gate_turn(
        monkeypatch,
        waiting=_TONE_GATE,
        resume={"status": "active", "phase": "tone"},
        text="짧게",
        done=True,
    )
    assert [m.text for m in svc.messages if m.role == "USER"] == ["짧게"]


async def test_steer_turn_stores_one_user_message(monkeypatch):
    state, _rows, svc, _llm = await _gate_turn(
        monkeypatch,
        waiting=None,
        resume={"status": "active", "phase": "analyze"},
        text="회사 기술 위주로 봐줘",
        answer="FLOW",
        done=True,
    )
    assert state["steer"] == "회사 기술 위주로 봐줘"
    assert [m.text for m in svc.messages if m.role == "USER"] == ["회사 기술 위주로 봐줘"]


async def test_normal_turn_stores_one_user_message():
    ScriptedLC.replies = [{"content": "안녕하세요"}]
    ScriptedLC.bound = []
    svc = service()
    await run(HarnessRuntime(svc, model_cls=ScriptedLC), _payload())
    assert [m.text for m in svc.messages if m.role == "USER"] == ["안녕"]


@pytest.mark.parametrize(("model", "cached"), [
    ("anthropic/claude-sonnet-5-5", True),
    ("anthropic/claude-sonnet-5-5:online", True),
    ("deepseek/deepseek-v4.1-flash-1017", False),
])
def test_prompt_caching_is_asked_only_for_anthropic_models(model, cached):
    pytest.importorskip("langchain_openai")
    from app.framework.llm import chat_model_for

    config = SimpleNamespace(
        managed_ai_key="k", ai_base_url="https://openrouter.ai/api/v1", chat_max_output_tokens=8192)
    chat = chat_model_for(SimpleNamespace(model=model, effort=""), permit=PERMIT, config=config)
    assert ("cache_control" in chat.extra_body) is cached
    if cached:
        assert chat.extra_body["cache_control"] == {"type": "ephemeral"}
    assert chat.model_name == model


# ---- employer flow events through the runtime stream ---------------------------------------------
_COMPANY = "3c000000-0000-4000-8000-000000000003"
_POSTING_SCRIPT = {
    "CompanyProfile": {"name": "회사 C", "summary": "창고 재고 웹 서비스"},
    "RoleOptions": {"options": [{"id": "fe", "label": "재고 화면 개발자"}]},
    "RoleSpec": {"need": "재고 화면 개발", "career_min": 1, "career_max": 3},
    "PostingDraft": {"title": "프론트엔드 개발자", "description": ["재고 화면을 만들어요"],
                     "requirements": ["웹 화면 개발 경험"], "preferred": []},
    "PostingReview": {"draft": {"title": "프론트엔드 개발자", "description": ["재고 화면"],
                                "requirements": ["웹 화면 개발 경험"], "preferred": []}},
}


def _employer(script: dict):
    from tests.loop.scripted import model_cls
    from tests.loop.scripted import service as loop_service

    svc = loop_service({"conversation": {"company_id": _COMPANY, "resume_state": None}})
    return svc, HarnessRuntime(svc, model_cls=model_cls(script))


def _custom(items, kind: str) -> list[dict]:
    return [chunk for mode, chunk in items if mode == "custom" and chunk.get("type") == kind]


def _answer(card: dict, option: str, job: str) -> dict:
    return _payload("", job_id=job, resume={"approvalId": card["id"], "optionId": option})


async def test_an_employer_gate_streams_its_card_once_and_the_answer_turn_does_not_resend_it():
    _svc, runtime = _employer(dict(_POSTING_SCRIPT))
    first = await run(runtime, _payload("공고 초안 만들어 줘", intent="posting"))
    cards = _custom(first, "choice")
    assert [card["gate"] for card in cards] == ["pf_role"]
    assert [chunk["awaiting"] for chunk in _custom(first, "done")] == ["choice"]
    second = await run(runtime, _answer(cards[0], "fe", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"))
    assert [card["gate"] for card in _custom(second, "choice")] == ["pf_confirm_1"]
    assert len(_custom(second, "done")) == 1


class _ReviewStore:
    async def application(self, app_id, company_id):
        return {"user_id": "u9", "job_category": "", "title": "주문 백엔드",
                "description": "주문 API", "requirements": [], "preferred": []}

    async def snapshots(self, app_id, company_id):
        return [{"title": "이력서", "content": "주문 API를 3년 운영했어요."}]

    async def applicant_context(self, user_id):
        return None

    async def save_review(self, *args, **kwargs):
        return "rev-1"


async def test_a_review_reply_said_before_its_gate_is_stored_once_on_that_turn(monkeypatch):
    from push_agent.harness import flows as flows_module

    monkeypatch.setattr(flows_module, "EmployerStore", lambda _db: _ReviewStore())
    svc, runtime = _employer({
        "Matches": {"matches": [
            {"requirement": "API 운영", "status": "MET", "evidence": "주문 API를 3년 운영했어요"}]},
        "ReviewReport": {"summary": "", "flags": [
            {"title": "역할", "level": "CHECK", "reason": "직접 한 일이 짧아요."}]},
        "서류 주장 읽기": {"claims": []},
    })
    first = await run(runtime, _payload(
        "서류 봐 줘", intent="review", application_id="a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1"))
    said = "".join(chunk["token"] for mode, chunk in first if mode == "custom" and "token" in chunk)
    [card] = _custom(first, "choice")
    [done] = _custom(first, "done")
    assert card["gate"] == "rv_report" and done.get("operation") is not None
    assert said.startswith("만든 것\n• 요건 1개") and svc.messages[-1].text == said
    second = await run(runtime, _answer(card, "later", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"))
    assert _custom(second, "choice") == []
    assert svc.messages[-1].text == "서류 검토를 마쳤어요." != said


async def test_a_personal_resume_turn_still_streams_each_event_once():
    rows = Rows({"company_id": None, "resume_state": {"status": "active", "phase": "mode_select"}})
    items = await run(HarnessRuntime(service(rows)), _payload("서류 만들어줘", ai=None))
    custom = [json.dumps(chunk, sort_keys=True, default=str)
              for mode, chunk in items if mode == "custom"]
    assert len(custom) == len(set(custom))
    assert len(_custom(items, "choice")) == len(_custom(items, "done")) == 1


# ---- the notes ledger lives as long as the flow's posting ----------------------------------------
_POSTING_A = "a0000000-0000-4000-8000-00000000000a"
_POSTING_B = "b0000000-0000-4000-8000-00000000000b"


class _FileRows(Rows):
    """Rows that keep workspace_files, seeded with what a finished flow for posting A left."""

    def __init__(self):
        super().__init__({"company_id": None, "resume_state": json.dumps({
            "status": "done", "phase": "done", "inputs": {"postingId": _POSTING_A}})})
        self.files = {"00_notes.json": "posting-a ledger",
                      "01_agent_company.json": "posting-a company", "resume.md": "draft"}

    async def execute(self, sql, *args):
        if sql.lstrip().startswith("DELETE FROM workspace_files"):
            self.files = {name: body for name, body in self.files.items()
                          if name != args[1] and not name.startswith("01_agent_")}
        return await super().execute(sql, *args)


@pytest.mark.parametrize(("posting", "kept"), [(_POSTING_B, False), (_POSTING_A, True)])
async def test_a_quick_start_on_another_posting_starts_with_an_empty_ledger(posting, kept):
    rows = _FileRows()
    await run(HarnessRuntime(service(rows)), _payload(
        "이 공고로 이력서 만들어줘", ai=None, intent="match_posting",
        context={"postingId": posting}))
    left = {name for name, body in rows.files.items() if body.startswith("posting-a")}
    assert left == ({"00_notes.json", "01_agent_company.json"} if kept else set())
    assert "resume.md" in rows.files


class _SourceRows(Rows):
    def __init__(self, conversation, text):
        super().__init__(conversation)
        self.source_text = text

    async def fetchrow(self, sql, *args):
        if "FROM sources" in sql:
            return {
                "file_name": "resume.txt",
                "mime_type": "text/plain",
                "unread": None,
                "object_key": object_key(self.source_text.encode()),
            }
        return await super().fetchrow(sql, *args)


async def test_plain_chat_injects_attached_source_text(monkeypatch):
    from tests.harness_fakes import ScriptedLC

    source_id = "13131313-1313-4313-8313-131313131313"
    text = "결제 플랫폼 백엔드 개발자입니다. 주문 API를 만들었습니다."
    rows = _SourceRows({"company_id": None, "resume_state": None}, text)
    seen = []

    class Capture(ScriptedLC):
        async def ainvoke(self, messages, **kwargs):
            seen.extend(messages)
            return await super().ainvoke(messages, **kwargs)

    ScriptedLC.replies = [{"content": "네"}]
    await run(
        HarnessRuntime(service(rows), model_cls=Capture),
        _payload("이력서 봐줘", context={"evidenceIds": [source_id]}),
    )
    said = [str(getattr(message, "content", "")) for message in seen]
    block = next(index for index, content in enumerate(said) if text in content)
    # The file has its name and id, the note says it is the one meant, and it stands right before its message.
    assert f"resume.txt (document_id: {source_id})" in said[block]
    assert said[block].startswith("사용자가 바로 다음 메시지에 붙인 파일이에요.")
    assert said[block + 1] == "이력서 봐줘"


async def test_an_attached_file_that_cannot_be_opened_now_is_still_named(monkeypatch):
    async def broken(*_args):
        raise RuntimeError("storage")

    monkeypatch.setattr(runtime_state, "read_source_text", broken)
    source_id = "13131313-1313-4313-8313-131313131313"
    out = await runtime_state._evidence_text(object(), USER, [source_id])
    assert source_id in out and "could not be read right now" in out


async def test_tools_of_a_service_that_is_not_connected_are_not_offered(monkeypatch):
    from dataclasses import replace

    from app.harness.personal.tools import enabled_personal_tools
    from app.harness.registry import REGISTRY
    from tests.harness_fakes import ScriptedLC

    for flag in ("GOOGLE_CALENDAR_ENABLED", "GOOGLE_DRIVE_ENABLED", "NOTION_ENABLED", "GITHUB_READ_ENABLED"):
        monkeypatch.setenv(flag, "true")
    monkeypatch.setitem(REGISTRY, "personal", replace(REGISTRY["personal"], tools=enabled_personal_tools()))
    offered, seen = [], []

    class Capture(ScriptedLC):
        def bind_tools(self, tools, **kwargs):
            offered.append({tool.name if hasattr(tool, "name") else tool["function"]["name"] for tool in tools})
            return super().bind_tools(tools, **kwargs)

        async def ainvoke(self, messages, **kwargs):
            seen.extend(str(message.content) for message in messages)
            return await super().ainvoke(messages, **kwargs)

    class Connections(Rows):
        async def fetchrow(self, sql, *args):
            if "FROM google_drive_connections" in sql:
                return {"gmail": False, "calendar": True, "drive": False, "notion": False, "github": True}
            return await super().fetchrow(sql, *args)

    ScriptedLC.replies = [{"content": "네"}]
    await run(HarnessRuntime(service(Connections()), model_cls=Capture), _payload("내 드라이브 봐줘"))
    assert {"search_calendar_events", "github_read_file", "list_calendar_events"} <= offered[-1]
    assert not {"drive_list_files", "drive_import_file", "notion_list_pages", "notion_import_page"} & offered[-1]
    assert any("아직 연결하지 않은 서비스: Google Drive, Notion." in content for content in seen)
    assert not any("메모리 스위치" in content for content in seen)


@pytest.mark.asyncio
async def test_the_model_reads_the_memory_switch_when_memory_came_up():
    seen = []

    class Capture(ScriptedLC):
        async def ainvoke(self, messages, **kwargs):
            seen.extend(str(message.content) for message in messages)
            return await super().ainvoke(messages, **kwargs)

    class SwitchOn(Rows):
        async def fetchval(self, sql, *args):
            return 1 if "c.conversation_memory" in sql else await super().fetchval(sql, *args)

    ScriptedLC.replies = [{"content": "네"}]
    await run(HarnessRuntime(service(SwitchOn()), model_cls=Capture), _payload("메모리 켰어. 이거 기억해 줘"))
    assert any("메모리 스위치: 지금 켜져 있어요." in content for content in seen)


async def test_evidence_text_caps_each_document_and_marks_truncation():
    from app.harness.source_text import SOURCE_TEXT_PER_DOCUMENT_CAP, SOURCE_TEXT_TRUNCATED

    long_text = "가" * (SOURCE_TEXT_PER_DOCUMENT_CAP + 50)
    rows = _SourceRows({"company_id": None, "resume_state": None}, long_text)
    out = await runtime_state._evidence_text(rows, USER, ["13131313-1313-4313-8313-131313131313"])
    assert SOURCE_TEXT_TRUNCATED in out
    assert "가" * (SOURCE_TEXT_PER_DOCUMENT_CAP + 1) not in out


async def test_evidence_text_caps_the_total_and_marks_truncation():
    from app.harness.source_text import SOURCE_TEXT_TOTAL_CAP, SOURCE_TEXT_TRUNCATED

    text = "가" * 6_000
    rows = _SourceRows({"company_id": None, "resume_state": None}, text)
    ids = [f"13131313-1313-4313-8313-{index:012d}" for index in range(4)]
    out = await runtime_state._evidence_text(rows, USER, ids)
    assert SOURCE_TEXT_TRUNCATED in out
    headings = sum(len(f"### resume.txt (document_id: {source_id})\n\n\n") for source_id in ids)
    assert len(out) <= SOURCE_TEXT_TOTAL_CAP + len(SOURCE_TEXT_TRUNCATED) * len(ids) + headings


async def test_evidence_text_reports_an_unreadable_source_instead_of_text():
    rows = _SourceRows({"company_id": None, "resume_state": None}, "짧음")
    out = await runtime_state._evidence_text(
        rows, USER, ["13131313-1313-4313-8313-131313131313"]
    )
    assert "could not be read" in out and "one plain sentence" in out
    assert "UNREADABLE_SOURCE" not in out and "짧음" not in out


# ---- a new message while a decision card waits closes the card ------------------------------------
_CARD_ID = "11111111-1111-4111-8111-111111111111"


def _waiting_card(gate: str):
    return SimpleNamespace(interrupts=[SimpleNamespace(value={
        "kind": "RESUME_GATE", "gate": gate, "approval_id": _CARD_ID})])


async def _new_message_at_card(monkeypatch, text, gate="strategy"):
    from tests.harness_fakes import Rows

    resume = {"status": "active", "phase": gate}
    rows = Rows({"company_id": None, "resume_state": resume})
    snapshot = SimpleNamespace(
        values={"resume": resume, "messages": [AIMessage(content="답")]},
        tasks=(_waiting_card(gate),), next=("resume_flow",))

    class FakeGraph:
        async def aget_state(self, config, subgraphs=False):
            return snapshot

    sent = []

    async def stream(self, graph, state, config, stream_mode):
        sent.append(state)
        return
        yield

    async def persist(self, *args, **kwargs):
        return None

    monkeypatch.setattr(HarnessRuntime, "_stream_graph", stream)
    monkeypatch.setattr(HarnessRuntime, "_persist", persist)
    runtime = HarnessRuntime(service(rows))
    _ = [item async for item in chat_turn.chat_turn(
        runtime, FakeGraph(), _payload(text, ai=None), rows.conversation, {}, None, None, {},
        REGISTRY["personal"])]
    return sent[0], rows


async def test_new_request_at_the_strategy_card_closes_it_and_runs_as_a_new_turn(monkeypatch):
    from langgraph.types import Command

    state, rows = await _new_message_at_card(monkeypatch, "이 공고에 맞춘 포트폴리오 웹사이트 만들어 줘")
    assert not isinstance(state, Command)
    assert state["messages"][0].content == "이 공고에 맞춘 포트폴리오 웹사이트 만들어 줘"
    assert state["resume"] == {"status": "cancelled"}
    assert "steer" not in state
    # The fake graph's state never changes, so its own save at the end of the turn is not checked.
    cancels = [args[1] for sql, args in rows.executed if "UPDATE conversations SET resume_state" in sql]
    assert json.loads(cancels[0]) == {"status": "cancelled"}
    superseded = [
        args
        for sql, args in rows.executed
        if "SUPERSEDED" in sql and "WHERE id = $1" in sql
    ]
    assert [str(args[0]) for args in superseded] == [_CARD_ID]


@pytest.mark.parametrize("text", ["피드백만 볼게요", "그만할래요", "취소"])
async def test_words_that_answer_the_card_still_go_to_the_gate(monkeypatch, text):
    from langgraph.types import Command

    state, rows = await _new_message_at_card(monkeypatch, text)
    assert isinstance(state, Command)
    assert state.resume["text"] == text
    assert _saved_flow(rows)["status"] == "active"


async def test_option_tap_still_answers_the_strategy_card(monkeypatch):
    from langgraph.types import Command

    from tests.harness_fakes import Rows

    resume = {"status": "active", "phase": "strategy"}
    snapshot = SimpleNamespace(
        values={"resume": resume, "messages": [AIMessage(content="답")]},
        tasks=(_waiting_card("strategy"),), next=("resume_flow",))

    class FakeGraph:
        async def aget_state(self, config, subgraphs=False):
            return snapshot

    sent = []

    async def stream(self, graph, state, config, stream_mode):
        sent.append(state)
        return
        yield

    monkeypatch.setattr(HarnessRuntime, "_stream_graph", stream)
    async def persist(self, *args, **kwargs):
        return None

    monkeypatch.setattr(HarnessRuntime, "_persist", persist)
    rows = Rows({"company_id": None, "resume_state": resume})
    runtime = HarnessRuntime(service(rows))
    _ = [item async for item in chat_turn.chat_turn(
        runtime, FakeGraph(),
        _payload("", ai=None, resume={"approvalId": _CARD_ID, "optionId": "write"}),
        rows.conversation, {}, None, None, {}, REGISTRY["personal"])]
    assert isinstance(sent[0], Command) and sent[0].resume == {"option_id": "write"}


class _FailedTurnSvc:
    def __init__(self, graph):
        self.graph = graph
        self.messages = []
        self.conversations = SimpleNamespace(
            create_message=self._create_message, message_exists=self._message_exists)

    async def _create_message(self, message):
        self.messages.append(message)

    async def _message_exists(self, message_id):
        return any(m.id == message_id for m in self.messages)


async def test_queue_turn_provider_rate_limit_streams_and_stores_the_fallback_reply():
    class Graph:
        async def astream(self, *args, **kwargs):
            raise ProviderHttpError(429)
            yield

    svc = _FailedTurnSvc(Graph())
    ctx = _JobCtx()
    with pytest.raises(JobFailed) as err:
        await jobs.run_queue_turn(svc, ctx, _not_cancelled)
    assert err.value.error["code"] == "PROVIDER_ERROR"
    assert err.value.error["details"]["cause"] == "rate_limit"
    assert ctx.events == [
        ("token", {"text": english_text(jobs.FAILED_REPLY)}),
        ("error", {"error": err.value.error}),
    ]
    assert [(m.role, m.text) for m in svc.messages] == [
        ("ASSISTANT", english_text(jobs.FAILED_REPLY))]
    assert svc.messages[0].id == assistant_message_id(ctx.job["id"])


async def test_queue_turn_failure_after_a_token_says_the_reply_was_cut():
    class Graph:
        async def astream(self, *args, **kwargs):
            yield "custom", {"token": "반쯤"}
            raise ProviderHttpError(429)

    svc = _FailedTurnSvc(Graph())
    ctx = _JobCtx()
    with pytest.raises(JobFailed) as err:
        await jobs.run_queue_turn(svc, ctx, _not_cancelled)
    cut = "The reply was cut off. Please send it again."
    assert ctx.events == [
        ("token", {"text": "반쯤"}),
        ("token", {"text": "\n\n" + cut}),
        ("error", {"error": err.value.error}),
    ]
    assert (err.value.error["code"], err.value.error["message"]) == ("TURN_INTERRUPTED", cut)
    assert [message.text for message in svc.messages] == ["반쯤\n\n" + cut]


async def test_queue_turn_cancel_stores_no_fallback_reply(monkeypatch):
    # Cancelled before the first event. The check waits one second unless this is zero.
    monkeypatch.setattr(jobs, "_CANCEL_CHECK_SECONDS", 0.0)

    class Graph:
        async def astream(self, *args, **kwargs):
            yield "custom", {"token": "a"}

    async def cancelled(_job_id):
        return True

    svc = _FailedTurnSvc(Graph())
    ctx = _JobCtx()
    with pytest.raises(JobCancelled):
        await jobs.run_queue_turn(svc, ctx, cancelled)
    assert ctx.events == []
    assert svc.messages == []


def test_decline_counters_reset_each_turn():
    state = runtime_state._state(_payload(), {})
    assert state["declines"] == 0
    assert state["declined_tools"] == []


class _ReadArgs(BaseModel):
    id: str


def _scripted_read_graph(model):
    async def read(_ctx, args):
        return {"id": args.id}

    spec = HarnessSpec(id="personal", prompt="help", tools=[
        ToolSpec("get_posting", Tier.READ, _ReadArgs, read, lambda _args: "공고"),
    ])
    return build_harness_graph(
        spec, MemorySaver(), model=model,
        db=Rows({"company_id": None, "resume_state": None}), core=object())


class _BlankGraph:
    """A turn whose last assistant message is blank, with optional streamed tokens/cards."""

    def __init__(self, *, tokens=(), cards=(), resume=None, content=""):
        self.tokens = tokens
        self.cards = cards
        self.values = {"messages": [AIMessage(content=content)], "resume": resume or {}}

    async def aget_state(self, config, subgraphs=False):
        return SimpleNamespace(values=self.values, tasks=(), next=())

    async def astream(self, state, config, stream_mode=None, subgraphs=False):
        for token in self.tokens:
            yield (), "custom", {"token": token}
        for card in self.cards:
            yield (), "custom", card
        yield (), "values", self.values


def _blank_ctx(text: str):
    ctx = _runtime_ctx()
    ctx.job["payload"]["text"] = text
    ctx.job["payload"]["ai"] = None
    return ctx


def _blank_runtime(monkeypatch, graph, model=None):
    svc = service(Rows({"company_id": None, "resume_state": None}))
    runtime = HarnessRuntime(svc)
    monkeypatch.setattr(runtime, "_graph", lambda _spec: graph)
    if model is not None:
        monkeypatch.setattr(runtime, "_model", lambda _payload, _ai, _turn: model)
    return svc, runtime


def _read_call(index: int) -> dict:
    return {
        "name": "get_posting", "args": {"id": f"p{index}"},
        "id": f"r{index}", "type": "tool_call",
    }


async def test_blank_capped_answer_fails_the_turn_with_the_fallback(monkeypatch):
    model = ScriptedChat([
        {"tool_calls": [_read_call(i) for i in range(8)]},
        {"content": ""},
        {"content": ""},
    ])
    graph = _scripted_read_graph(model)
    svc, runtime = _blank_runtime(monkeypatch, graph, model)
    ctx = _blank_ctx("안녕")

    with pytest.raises(JobFailed) as err:
        await jobs.run_queue_turn(SimpleNamespace(graph=runtime), ctx, _not_cancelled)

    assert err.value.error["code"] == "PROVIDER_ERROR"
    assert err.value.error["details"] == {"cause": "EMPTY_REPLY", "retryable": True}
    assert [payload["text"] for kind, payload in ctx.events if kind == "token"] == [FAILED_REPLY]
    assert [kind for kind, _ in ctx.events][-1] == "error"
    assert not [kind for kind, _ in ctx.events if kind == "done"]
    assert [(m.role, m.text) for m in svc.messages] == [
        ("USER", "안녕"), ("ASSISTANT", FAILED_REPLY)]
    operation = svc.ops_created[-1]
    assert operation.status == ent.OP_FAILED
    assert operation.result is None
    assert operation.error == ent.OperationError(
        code="PROVIDER_ERROR", message=FAILED_REPLY, retryable=True)


async def test_blank_after_a_lead_in_token_streams_and_stores_the_fallback(monkeypatch):
    graph = _BlankGraph(tokens=["확인 중"])
    svc, runtime = _blank_runtime(monkeypatch, graph)
    ctx = _blank_ctx("안녕")

    with pytest.raises(JobFailed):
        await jobs.run_queue_turn(SimpleNamespace(graph=runtime), ctx, _not_cancelled)

    assert [payload["text"] for kind, payload in ctx.events if kind == "token"] == [
        "확인 중", "\n\n" + FAILED_REPLY]
    assert [(m.role, m.text) for m in svc.messages] == [
        ("USER", "안녕"), ("ASSISTANT", FAILED_REPLY)]


@pytest.mark.parametrize("text,expected", [
    ("hello", english_text(FAILED_REPLY)),
    ("안녕", FAILED_REPLY),
])
async def test_blank_answer_fallback_follows_the_user_language(monkeypatch, text, expected):
    svc, runtime = _blank_runtime(monkeypatch, _BlankGraph())
    ctx = _blank_ctx(text)

    with pytest.raises(JobFailed):
        await jobs.run_queue_turn(SimpleNamespace(graph=runtime), ctx, _not_cancelled)

    assert [m.text for m in svc.messages if m.role == "ASSISTANT"] == [expected]
    assert [payload["text"] for kind, payload in ctx.events if kind == "token"] == [expected]


class _DoneCore:
    def __init__(self):
        self.calls = []

    async def call(self, method, path, *, user_id, json=None, **kwargs):
        self.calls.append((method, path, json))


async def _assert_silent_notice(job, result):
    from app.queue.done_notices import notify_turn_done

    core = _DoneCore()
    await notify_turn_done(core, {**job, "type": "chat"}, result)
    assert len(core.calls) == 1
    method, path, body = core.calls[0]
    assert (method, path) == ("POST", "/api/v1/internal/notifications/ai-done")
    assert "outcome" not in body


@pytest.mark.parametrize("origin", ["check", "briefing", "routine"])
async def test_a_blank_background_run_is_silent_logged_and_waived(monkeypatch, caplog, origin):
    from app.queue.done_notices import _outcome

    model = ScriptedChat([{"content": ""}, {"content": ""}])
    svc, runtime = _blank_runtime(monkeypatch, _scripted_read_graph(model), model)
    ctx = _blank_ctx("오늘 할 일을 확인해요")
    ctx.job["payload"].update(origin=origin, system_note=True)

    with caplog.at_level("INFO"):
        result = await jobs.run_queue_turn(SimpleNamespace(graph=runtime), ctx, _not_cancelled)

    if origin == "routine":
        assert result == {"cause": "EMPTY_REPLY", "silent": True}
        assert _outcome(result) == "done"
        await _assert_silent_notice(ctx.job, result)
    else:
        assert result == {"cause": "EMPTY_REPLY"}
        assert "silent" not in result
        assert _outcome(result) is None
    assert [kind for kind, _ in ctx.events if kind in ("token", "error")] == []
    assert [kind for kind, _ in ctx.events][-1] == "done"
    assert svc.messages == []
    assert svc.ops_created == []
    assert "turn.empty_reply" in caplog.text


async def test_a_routine_with_text_and_no_card_saves_nothing(monkeypatch):
    graph = _BlankGraph(content="Nothing new to flag there.")
    svc, runtime = _blank_runtime(monkeypatch, graph)
    ctx = _blank_ctx("오늘 할 일을 확인해요")
    ctx.job["payload"].update(origin="routine", system_note=True)

    result = await jobs.run_queue_turn(SimpleNamespace(graph=runtime), ctx, _not_cancelled)

    assert result == {"silent": True}
    assert svc.messages == []
    assert svc.ops_created == []
    assert [kind for kind, _ in ctx.events][-1] == "done"
    assert "cause" not in [payload for kind, payload in ctx.events if kind == "done"][-1]
    await _assert_silent_notice(ctx.job, result)


async def test_a_routine_with_a_card_still_saves_the_reply(monkeypatch):
    graph = _BlankGraph(content="Nothing new to flag there.", cards=[{"type": "plan", "id": "plan-1"}])
    svc, runtime = _blank_runtime(monkeypatch, graph)
    ctx = _blank_ctx("오늘 할 일을 확인해요")
    ctx.job["payload"].update(origin="routine", system_note=True)

    result = await jobs.run_queue_turn(SimpleNamespace(graph=runtime), ctx, _not_cancelled)

    assert result.get("operationId")
    assert [m.text for m in svc.messages if m.role == "ASSISTANT"] == ["Nothing new to flag there."]


async def test_a_check_with_text_and_no_card_still_saves(monkeypatch):
    graph = _BlankGraph(content="Nothing new to flag there.")
    svc, runtime = _blank_runtime(monkeypatch, graph)
    ctx = _blank_ctx("오늘 할 일을 확인해요")
    ctx.job["payload"].update(origin="check", system_note=True)

    result = await jobs.run_queue_turn(SimpleNamespace(graph=runtime), ctx, _not_cancelled)

    assert result.get("operationId")
    assert "silent" not in result
    assert [m.text for m in svc.messages if m.role == "ASSISTANT"] == ["Nothing new to flag there."]


@pytest.mark.parametrize(("error", "attempts", "retried"), [
    (DomainError(502, "PROVIDER_ERROR", "down", {"cause": "upstream"}), 0, True),
    (DomainError(502, "PROVIDER_ERROR", "down", {"cause": "upstream"}), 1, False),
    (DomainError(502, "PROVIDER_ERROR", "no credit", {"cause": "credit"}), 0, False),
    (DomainError(503, "NOT_CONFIGURED", "off"), 0, False),
    (DomainError(402, "INSUFFICIENT_CREDITS", "low"), 0, False),
])
async def test_a_failed_background_run_tells_the_user_nothing_and_retries_once(
        caplog, error, attempts, retried):
    class Failing:
        async def astream(self, state, **_kwargs):
            raise error
            yield

    svc = service(Rows({"company_id": None, "resume_state": None}))
    svc.graph = Failing()
    ctx = _blank_ctx("오늘 할 일을 확인해요")
    ctx.job["attempts"] = attempts
    ctx.job["payload"].update(origin="routine", system_note=True)

    with pytest.raises(jobs.BackgroundRetry if retried else JobFailed):
        await jobs.run_queue_turn(svc, ctx, _not_cancelled)

    assert ctx.events == []
    assert svc.messages == []
    assert "turn.background_failed" in caplog.text


async def test_a_card_tap_after_a_routine_still_gets_the_fallback(monkeypatch):
    svc, runtime = _blank_runtime(monkeypatch, _BlankGraph())
    ctx = _blank_ctx("")
    ctx.job["payload"].update(
        origin="routine", resume={"approvalId": str(UUID(int=7)), "optionId": "approve"})

    async def stored_card(_db, _approval_id):
        return "EVIDENCE_DRAFT", {}

    monkeypatch.setattr(runtime_cards, "_stored_card", stored_card)
    ctx.job["payload"]["resume"]["optionId"] = "add"

    with pytest.raises(JobFailed):
        await jobs.run_queue_turn(SimpleNamespace(graph=runtime), ctx, _not_cancelled)

    assert [m.text for m in svc.messages if m.role == "ASSISTANT"] == [FAILED_REPLY]


async def test_a_stopped_turn_gets_no_fallback(monkeypatch):
    class Stopped(_BlankGraph):
        stopped = False

        async def astream(self, state, config, stream_mode=None, subgraphs=False):
            async for item in super().astream(state, config, stream_mode, subgraphs):
                yield item
            self.stopped = True

    graph = Stopped()
    svc, runtime = _blank_runtime(monkeypatch, graph)
    ctx = _blank_ctx("안녕")

    async def cancelled(_job_id):
        return graph.stopped

    with pytest.raises(JobCancelled):
        await jobs.run_queue_turn(SimpleNamespace(graph=runtime), ctx, cancelled)

    assert [kind for kind, _ in ctx.events if kind in ("token", "error")] == []
    assert svc.messages == []
    assert svc.ops_created == []


async def test_a_resume_flow_that_ends_blank_fails_the_same_way(monkeypatch):
    svc, runtime = _blank_runtime(monkeypatch, _BlankGraph(resume={"status": "done"}))
    ctx = _blank_ctx("안녕")

    with pytest.raises(JobFailed) as err:
        await jobs.run_queue_turn(SimpleNamespace(graph=runtime), ctx, _not_cancelled)

    assert err.value.error["details"]["cause"] == "EMPTY_REPLY"
    assert [m.text for m in svc.messages if m.role == "ASSISTANT"] == [FAILED_REPLY]


async def test_a_turn_that_ends_at_a_card_without_text_is_not_a_failure(monkeypatch):
    graph = _BlankGraph(cards=[{"type": "plan", "id": "plan-1"}])
    svc, runtime = _blank_runtime(monkeypatch, graph)
    ctx = _blank_ctx("안녕")

    result = await jobs.run_queue_turn(SimpleNamespace(graph=runtime), ctx, _not_cancelled)

    assert result.get("operationId")
    assert "silent" not in result
    assert [m.text for m in svc.messages if m.role == "ASSISTANT"] == [""]
    operation = svc.ops_created[-1]
    assert operation.status == ent.OP_SUCCEEDED
    assert operation.result is not None
    assert not [payload for kind, payload in ctx.events if kind == "token"]
class _RecordingLC(ScriptedLC):
    seen: ClassVar[list[list]] = []

    async def ainvoke(self, messages, **kwargs):
        type(self).seen.append(list(messages))
        return await super().ainvoke(messages, **kwargs)


def _experience_rows() -> Rows:
    return Rows({
        "company_id": None, "resume_state": None, "bot_kind": "push", "bot_id": None,
        "bot_name": "Push", "bot_company": None, "bot_posting_id": None, "bot_posting_title": None,
    })


async def test_english_personal_turn_is_english_in_tokens_status_cards_and_model_prompts():
    from app.domain.a2ui import CARD_KINDS
    from app.domain.services.conversation import _live_event
    from app.harness.reply_lang import english_note
    from app.harness.turn_zone import today_note

    _RecordingLC.seen = []
    ScriptedLC.replies = [{"content": json.dumps({"message": "hello"})} for _ in range(10)]
    svc = service(_experience_rows())
    items = await run(HarnessRuntime(svc, model_cls=_RecordingLC), _payload(
        "Plan a small project that shows Customer support chatbot side project",
        intent="experience") | {"lang": "en"})

    custom = [chunk for mode, chunk in items if mode == "custom"]
    assert any(chunk.get("type") == "status" for chunk in custom)
    for chunk in custom:
        if "token" in chunk:
            assert not re.search("[가-힣]", chunk["token"])
        if chunk.get("type") == "status":
            assert not re.search("[가-힣]", chunk["text"])
        if chunk.get("type") in CARD_KINDS:
            live = _live_event(chunk, "job")
            assert live is not None
            for projection in live[1]["a2ui"].values():
                assert not re.search("[가-힣]", json.dumps(projection, ensure_ascii=False))

    assert _RecordingLC.seen
    for messages in _RecordingLC.seen:
        system = [message.content for message in messages if isinstance(message, SystemMessage)]
        assert system and (
            system[-1].endswith(english_note() + today_note())
            or system[-1].endswith(english_note())
        )


async def test_korean_personal_turn_keeps_its_card_and_prompt_korean():
    _RecordingLC.seen = []
    ScriptedLC.replies = [{"content": json.dumps({"message": "안녕하세요"})} for _ in range(10)]
    svc = service(_experience_rows())
    items = await run(HarnessRuntime(svc, model_cls=_RecordingLC), _payload(
        "작은 프로젝트를 설계해줘", intent="experience"))

    card = next(chunk for mode, chunk in items
               if mode == "custom" and chunk.get("type") == "choice")
    assert card["title"] == "무엇을 만들까요?"
    assert all("Reply language: English" not in message.content
               for messages in _RecordingLC.seen for message in messages)


async def test_a_turn_that_asks_for_korean_gets_the_korean_note_not_the_english_one():
    from app.harness.personal.prompt import reply_language_note
    from app.harness.reply_lang import english_note

    _RecordingLC.seen = []
    ScriptedLC.replies = [{"content": json.dumps({"message": "네"})} for _ in range(10)]
    await run(HarnessRuntime(service(_experience_rows()), model_cls=_RecordingLC), _payload(
        "Add a task: fix my resume, due tomorrow. Reply in Korean."))

    assert _RecordingLC.seen
    for messages in _RecordingLC.seen:
        system = [message.content for message in messages if isinstance(message, SystemMessage)]
        assert reply_language_note("ko") in system
        assert english_note() not in system


async def test_named_document_language_is_stored_and_reaches_output_prompts():
    from app.harness.personal.resume.phase_model import _context, _output
    from app.harness.turn_zone import today_note

    for text, named in (("Write my resume in Korean", "Korean"), ("영어로 이력서 써줘", "English")):
        ScriptedLC.replies = [{"content": json.dumps({"message": "hello"})} for _ in range(20)]
        rows = Rows({"company_id": None, "resume_state": None})
        svc = service(rows)
        await run(HarnessRuntime(svc, model_cls=ScriptedLC), _payload(text, intent="match_posting"))
        saved = json.loads(rows.conversation["resume_state"])
        assert saved["inputs"]["document_language"] == named

        _RecordingLC.seen = []
        ScriptedLC.replies = [{"content": json.dumps({"message": "hello"})} for _ in range(5)]
        state = {"user_id": str(USER), "conversation_id": str(CONV), "job_id": "job",
                 "inputs": saved["inputs"]}
        await _output(_RecordingLC(), "craft", state, _context(rows, state))
        system = [message.content for message in _RecordingLC.seen[0]
                  if isinstance(message, SystemMessage)]
        assert f"Document language: {named}" in system[-1]
        assert system[-1].endswith("this wins over every other language rule." + today_note())


async def test_lang_of_turn_reads_the_last_user_message_for_a_tap():
    from app.harness.reply_lang import lang_of_turn

    class TapRows(Rows):
        def __init__(self, texts):
            super().__init__()
            self.texts = texts

        async def fetch(self, sql, *args):
            return [{"text": text} for text in self.texts]

    payload = {"text": "", "conversation_id": str(CONV), "lang": "en",
               "resume": {"approvalId": "a", "optionId": "continue"}}
    assert await lang_of_turn(TapRows(["Plan a small project"]), payload) == "en"
    assert await lang_of_turn(TapRows(["작은 프로젝트 설계해줘"]), payload) == "ko"
    assert await lang_of_turn(TapRows([]), payload) == "en"


def _assert_provider_order(messages):
    """Every tool call is answered directly after its assistant message; no orphan results."""
    covered = set()
    for index, message in enumerate(messages):
        if isinstance(message, AIMessage) and message.tool_calls:
            for offset, call in enumerate(message.tool_calls, start=1):
                assert index + offset < len(messages), (index, call)
                result = messages[index + offset]
                assert isinstance(result, ToolMessage), (index, call, result)
                assert result.tool_call_id == call["id"]
                covered.add(index + offset)
    for index, message in enumerate(messages):
        if isinstance(message, ToolMessage):
            assert index in covered, f"orphan tool result at {index}: {message.tool_call_id}"


def _core_recorder():
    requests = []

    def handler(request):
        requests.append((request.method, request.url.path))
        return httpx.Response(200, json={"data": {}})

    return requests, CoreClient(
        "http://core.test", "secret", transport=httpx.MockTransport(handler))


def _start_document_calls():
    return {"tool_calls": [
        {"name": "start_document", "args": {}, "id": "sd1", "type": "tool_call"},
        {"name": "get_my_profile", "args": {}, "id": "gp1", "type": "tool_call"},
        {"name": "list_documents", "args": {}, "id": "ld1", "type": "tool_call"},
    ]}


def _choice(items):
    return next(
        chunk for mode, chunk in items
        if mode == "custom" and chunk.get("type") == "choice"
    )


def _approval(items):
    return next(
        chunk for mode, chunk in items
        if mode == "custom" and chunk.get("type") == "approval"
    )


async def _start_document_card(runtime, text="서류 만들어줘"):
    first = await run(runtime, _payload(text))
    return first, _choice(first)


async def test_close_card_answers_once_and_does_not_run_the_other_calls():
    ScriptedLC.replies = [
        _start_document_calls(),
        {"content": json.dumps({"message": "어떤 방식으로 쓸지 골라 주세요"})},
        {"content": "닫은 뒤 답"},
    ]
    _RecordingLC.seen = []
    rows = Rows({"company_id": None, "resume_state": None})
    svc = service(rows)
    requests, core = _core_recorder()
    runtime = HarnessRuntime(svc, model_cls=_RecordingLC)
    runtime._core = core
    _first, gate = await _start_document_card(runtime)
    _RecordingLC.seen = []
    requests.clear()

    await run(runtime, _payload(
        "", job_id="bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        resume={"approvalId": gate["id"], "optionId": "cancel"}))

    assert len(_RecordingLC.seen) == 1
    _assert_provider_order(_RecordingLC.seen[0])
    assert requests == []
    assert [m.text for m in svc.messages if m.role == "ASSISTANT"][-1] == "닫은 뒤 답"


async def test_resume_based_submit_reaches_the_next_card_without_running_the_other_calls():
    ScriptedLC.replies = [
        _start_document_calls(),
        {"content": json.dumps({"message": "어떤 방식으로 쓸지 골라 주세요"})},
        {"content": json.dumps({"message": "자료를 올려 주세요"})},
    ]
    _RecordingLC.seen = []
    rows = Rows({"company_id": None, "resume_state": None})
    svc = service(rows)
    requests, core = _core_recorder()
    runtime = HarnessRuntime(svc, model_cls=_RecordingLC)
    runtime._core = core
    _first, gate = await _start_document_card(runtime)
    _RecordingLC.seen = []
    requests.clear()

    second = await run(runtime, _payload(
        "", job_id="bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        resume={"approvalId": gate["id"], "optionId": "resume_based"}))

    assert len(_RecordingLC.seen) == 1
    _assert_provider_order(_RecordingLC.seen[0])
    assert requests == []
    assert _choice(second)["type"] == "choice"
    assert [m.text for m in svc.messages if m.role == "ASSISTANT"][-1] == "자료를 올려 주세요"


async def test_a_typed_message_instead_of_a_tap_closes_the_card_and_answers_once():
    ScriptedLC.replies = [
        _start_document_calls(),
        {"content": json.dumps({"message": "어떤 방식으로 쓸지 골라 주세요"})},
        {"content": "FLOW"},
        {"content": "typed 답"},
        {"content": "닫힘 답"},
        {"content": "extra 답"},
    ]
    _RecordingLC.seen = []
    rows = Rows({"company_id": None, "resume_state": None})
    svc = service(rows)
    requests, core = _core_recorder()
    runtime = HarnessRuntime(svc, model_cls=_RecordingLC)
    runtime._core = core
    await _start_document_card(runtime)

    second = await run(runtime, _payload(
        "이력서부터 쓰기", job_id="bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"))
    for messages in _RecordingLC.seen:
        _assert_provider_order(messages)
    gate = _choice(second)
    _RecordingLC.seen = []
    requests.clear()

    await run(runtime, _payload(
        "", job_id="cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        resume={"approvalId": gate["id"], "optionId": "cancel"}))

    assert len(_RecordingLC.seen) == 1
    assert requests == []
    for messages in _RecordingLC.seen:
        _assert_provider_order(messages)
    assert [m.text for m in svc.messages if m.role == "ASSISTANT"][-1] == "닫힘 답"


@pytest.mark.parametrize("option_id", ["approve", "reject"])
async def test_an_approval_card_with_other_calls_keeps_provider_order(option_id):
    ScriptedLC.replies = [
        {"tool_calls": [
            {"name": "get_my_profile", "args": {}, "id": "gp1", "type": "tool_call"},
            {"name": "list_documents", "args": {}, "id": "ld1", "type": "tool_call"},
            {"name": "create_calendar_event", "args": {
                "type": "INTERVIEW",
                "title": "면접",
                "starts_at": "2026-10-23T01:00:00Z",
                "ends_at": "2026-10-23T02:00:00Z",
            }, "id": "cc1", "type": "tool_call"},
        ]},
        {"content": "일정 답"},
    ]
    _RecordingLC.seen = []
    rows = Rows({"company_id": None, "resume_state": None})
    svc = service(rows)
    requests, core = _core_recorder()
    runtime = HarnessRuntime(svc, model_cls=_RecordingLC)
    runtime._core = core
    first = await run(runtime, _payload("면접 일정 잡아줘", access_mode="ALWAYS_ASK"))
    card = _approval(first)
    _RecordingLC.seen = []
    requests.clear()

    await run(runtime, _payload(
        "", job_id="bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
        resume={"approvalId": card["id"], "optionId": option_id}))

    assert len(_RecordingLC.seen) == 1
    _assert_provider_order(_RecordingLC.seen[0])
    assert not [path for method, path in requests if method == "GET"]
    assert [m.text for m in svc.messages if m.role == "ASSISTANT"][-1] == "일정 답"


@pytest.mark.parametrize("mode", ["AUTO", "BYPASS"])
async def test_a_task_turned_into_a_calendar_entry_is_offered_first(mode):
    entry = {"type": "CUSTOM", "title": "포트폴리오 정리", "starts_at": "2026-12-28T00:00:00Z", "ends_at": "2026-12-28T01:00:00Z"}
    ScriptedLC.replies = [
        {"tool_calls": [{"name": "create_calendar_event", "args": entry, "id": "cc1", "type": "tool_call"}]},
        {"content": "넣었어요"},
    ]
    requests, core = _core_recorder()
    runtime = HarnessRuntime(service(Rows({"company_id": None, "resume_state": None})), model_cls=ScriptedLC)
    runtime._core = core
    first = await run(runtime, _payload("다음 주 월요일까지 포트폴리오 정리를 할 일로 저장해 줘", access_mode=mode))
    card = _approval(first)
    assert ("POST", "/api/v1/calendar/events") not in requests
    await run(runtime, _payload("", job_id="bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", access_mode=mode,
                                resume={"approvalId": card["id"], "optionId": "approve"}))
    assert ("POST", "/api/v1/calendar/events") in requests


async def test_a_stored_bad_order_is_fixed_for_the_provider_not_rewritten():
    history = [
        HumanMessage(content="이전", id="h1"),
        AIMessage(content="", id="a1", tool_calls=[
            {"name": "get_my_profile", "args": {}, "id": "r1", "type": "tool_call"},
            {"name": "list_documents", "args": {}, "id": "r2", "type": "tool_call"},
            {"name": "list_bookmarks", "args": {}, "id": "r3", "type": "tool_call"},
        ]),
        ToolMessage(content='{"r": 1}', tool_call_id="r1", id="t1"),
        AIMessage(content="중간 답", id="a2"),
        ToolMessage(content='{"r": 2}', tool_call_id="r2", id="t2"),
        ToolMessage(content='{"r": 3}', tool_call_id="r3", id="t3"),
    ]
    ScriptedLC.replies = [{"content": "새 답"}]
    _RecordingLC.seen = []
    rows = Rows({"company_id": None, "resume_state": None})
    svc = service(rows)
    requests, core = _core_recorder()
    runtime = HarnessRuntime(svc, model_cls=_RecordingLC)
    runtime._core = core
    graph = runtime._graph(REGISTRY["personal"])
    config = {"configurable": {"thread_id": str(CONV)}}
    await graph.aupdate_state(config, {"messages": history})

    await run(runtime, _payload("새 질문"))

    assert len(_RecordingLC.seen) == 1
    _assert_provider_order(_RecordingLC.seen[0])
    assert requests == []
    assert [m.text for m in svc.messages if m.role == "ASSISTANT"][-1] == "새 답"
    stored = await graph.aget_state(config)
    kept = [m.id for m in stored.values["messages"] if getattr(m, "id", "") in {
        "h1", "a1", "t1", "a2", "t2", "t3"}]
    assert kept == ["h1", "a1", "t1", "a2", "t2", "t3"], "stored history is not rewritten"
