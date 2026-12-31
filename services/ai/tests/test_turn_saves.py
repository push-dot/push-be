"""A turn stores the checkpoints a later read uses, and no others."""

from __future__ import annotations

import asyncio
import copy
import json
from uuid import uuid4

import pytest
from langchain_core.messages import AIMessage, HumanMessage
from langgraph.checkpoint.base import empty_checkpoint
from langgraph.checkpoint.memory import InMemorySaver
from pydantic import BaseModel

from app.domain.errors import DomainError
from app.harness.graph import build_harness_graph
from app.harness.policy import Tier
from app.harness.registry import REGISTRY
from app.harness.runtime import HarnessRuntime
from app.harness.runtime_state import _user_message_id
from app.harness.tools import HarnessSpec, ToolSpec
from app.harness.turn_saves import TurnSaves, saver_class, turn_saves
from tests.harness_fakes import USER, Rows, ScriptedLC, managed_ai, run, service


class Counting(InMemorySaver):
    def __init__(self) -> None:
        super().__init__()
        self.saves = 0
        self.n_writes = 0
        self.reads = 0
        self.ns: list[str] = []
        self.channels: list[str] = []

    async def aput(self, config, checkpoint, metadata, new_versions):
        self.saves += 1
        self.ns.append((config.get("configurable") or {}).get("checkpoint_ns") or "")
        return await super().aput(config, checkpoint, metadata, new_versions)

    async def aput_writes(self, config, writes, task_id, task_path=""):
        self.n_writes += 1
        self.channels.extend(channel for channel, _value in writes)
        return await super().aput_writes(config, writes, task_id, task_path)

    async def aget_tuple(self, config):
        self.reads += 1
        return await super().aget_tuple(config)


class Watch(saver_class(Counting)):
    def __init__(self) -> None:
        super().__init__()
        self.paths: list[str] = []

    async def aput_writes(self, config, writes, task_id, task_path=""):
        self.paths.append(task_path)
        return await super().aput_writes(config, writes, task_id, task_path)


Saver = saver_class(Counting)


class _Note(BaseModel):
    note: str


def _job() -> str:
    return str(uuid4())


def _thread() -> str:
    return str(uuid4())


def _payload(text: str, thread: str, job: str, **extra) -> dict:
    return {
        "text": text,
        "user_id": USER,
        "conversation_id": thread,
        "job_id": job,
        "access_mode": "AUTO",
        "ai": managed_ai(),
        "context": {},
        **extra,
    }


def _call(name: str, call_id: str, note: str = "하나") -> dict:
    return {"name": name, "args": {"note": note}, "id": call_id, "type": "tool_call"}


def _spec(body, *, name: str = "save_note", tier: Tier = Tier.SAFE_WRITE) -> HarnessSpec:
    return HarnessSpec(id="personal", prompt="help", tools=[
        ToolSpec(name, tier, _Note, body, lambda args: args.note),
    ])


def _graph(saver, model, spec: HarnessSpec):
    return build_harness_graph(spec, saver, model=model, db=Rows(), core=object())


def _turn(thread: str, text: str, job: str, mode: str = "AUTO") -> dict:
    return {
        "messages": [HumanMessage(content=text, id=_user_message_id(job))],
        "user_id": str(USER),
        "company_id": None,
        "conversation_id": thread,
        "job_id": job,
        "access_mode": mode,
        "origin": "user_turn",
        "tool_calls_used": 0,
    }


def _config(thread: str) -> dict:
    return {"configurable": {"thread_id": thread}}


def _view(snap) -> tuple:
    def one(message):
        calls = tuple(
            (call.get("name"), call.get("args"))
            for call in (getattr(message, "tool_calls", None) or [])
        )
        return (message.type, message.content, calls)

    values = {
        key: [one(message) for message in value] if key == "messages" else value
        for key, value in (snap.values or {}).items()
    }
    interrupts = tuple(getattr(item, "value", item) for item in snap.interrupts)
    return values, tuple(snap.next), interrupts


class _Script:
    """One model. `block_at` is the call that waits until the test cancels it."""

    def __init__(self, replies: list[dict], block_at: int | None = None) -> None:
        self.replies = list(replies)
        self.block_at = block_at
        self.n = 0
        self.started = asyncio.Event()

    def bind_tools(self, tools, **kwargs):
        return self

    async def ainvoke(self, messages, **kwargs):
        self.n += 1
        if self.n == self.block_at:
            self.started.set()
            await asyncio.Event().wait()
        reply = self.replies.pop(0) if self.replies else {"content": "끝"}
        return AIMessage(
            content=reply.get("content") or "",
            tool_calls=reply.get("tool_calls") or [],
        )


async def _cut(graph, config, first, second, started, thread, saver, wrapped: bool, on_cut=None):
    async def attempt():
        token = turn_saves.set(TurnSaves(thread)) if wrapped else None
        try:
            await graph.ainvoke(first, config)
        finally:
            if token is not None:
                turn_saves.reset(token)

    task = asyncio.create_task(attempt())
    await asyncio.wait_for(started.wait(), 3)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    if on_cut is not None:
        on_cut()
    token = turn_saves.set(TurnSaves(thread)) if wrapped else None
    try:
        await graph.ainvoke(second, config)
        if wrapped:
            await turn_saves.get().finish(saver)
    finally:
        if token is not None:
            turn_saves.reset(token)


def _use(monkeypatch, spec: HarnessSpec) -> None:
    monkeypatch.setattr("app.harness.runtime.select_harness", lambda _conversation: spec)


def _runtime(saver, rows: Rows | None = None):
    svc = service(rows)
    svc._checkpointer = saver
    return HarnessRuntime(svc, model_cls=ScriptedLC), svc


@pytest.fixture(autouse=True)
def _clear_script(monkeypatch):
    ScriptedLC.replies = []
    ScriptedLC.bound = []

    async def nothing(*_args, **_kwargs):
        return []

    monkeypatch.setattr("app.harness.personal.conversation_memory.recall_lines", nothing)
    monkeypatch.setattr("app.harness.chat_turn._remember_turn", nothing)
    yield
    ScriptedLC.replies = []
    ScriptedLC.bound = []


async def test_a_plain_answer_is_saved_once_and_read_once():
    thread = _thread()
    first, second = _job(), _job()
    saver = Watch()
    runtime, _svc = _runtime(saver)
    ScriptedLC.replies = [{"content": "답"}]
    await run(runtime, _payload("안녕", thread, first), thread)
    assert (saver.saves, saver.n_writes, saver.reads) == (1, 0, 1)
    assert "~__pregel_pull, route" in saver.paths
    assert "~__pregel_pull, agent" in saver.paths

    ScriptedLC.replies = [{"content": "다음"}]
    await run(runtime, _payload("이어", thread, second), thread)
    state = await runtime._graph(REGISTRY["personal"]).aget_state(_config(thread))
    assert [message.content for message in state.values["messages"]] == ["안녕", "답", "이어", "다음"]

    plain = InMemorySaver()
    other, _svc = _runtime(plain)
    ScriptedLC.replies = [{"content": "답"}]
    await run(other, _payload("안녕", thread, first), thread)
    ScriptedLC.replies = [{"content": "다음"}]
    await run(other, _payload("이어", thread, second), thread)
    plain_state = await other._graph(REGISTRY["personal"]).aget_state(_config(thread))
    assert _view(state) == _view(plain_state)


async def test_a_read_tool_is_saved_before_it_after_it_and_at_the_end(monkeypatch):
    ran: list[str] = []

    async def read(_ctx, args):
        ran.append(args.note)
        return {"note": args.note}

    spec = _spec(read, name="get_posting", tier=Tier.READ)
    _use(monkeypatch, spec)
    thread, job = _thread(), _job()
    saver = Saver()
    runtime, _svc = _runtime(saver)
    ScriptedLC.replies = [
        {"tool_calls": [_call("get_posting", "r1")]},
        {"content": "찾았어요"},
    ]
    await run(runtime, _payload("공고", thread, job), thread)
    assert saver.saves == 3
    assert saver.n_writes == 1
    assert ran == ["하나"]
    state = await runtime._graph(spec).aget_state(_config(thread))

    plain_ran: list[str] = []

    async def plain_read(_ctx, args):
        plain_ran.append(args.note)
        return {"note": args.note}

    plain = InMemorySaver()
    other_spec = _spec(plain_read, name="get_posting", tier=Tier.READ)
    _use(monkeypatch, other_spec)
    other, _svc = _runtime(plain)
    ScriptedLC.replies = [
        {"tool_calls": [_call("get_posting", "r1")]},
        {"content": "찾았어요"},
    ]
    await run(other, _payload("공고", thread, job), thread)
    plain_state = await other._graph(other_spec).aget_state(_config(thread))
    assert plain_ran == ["하나"]
    assert _view(state) == _view(plain_state)


async def _write_pair(block_in_tool: bool, ask_again: bool):
    """Cancel mid-tool or mid-second-model, then run the job again. Both savers, same counts."""
    job = _job()
    thread = _thread()
    results = []
    for wrapped in (False, True):
        ran: list[str] = []
        started = asyncio.Event()

        async def write(_ctx, args, ran=ran, started=started):
            ran.append(args.note)
            if block_in_tool and not started.is_set():
                started.set()
                await asyncio.Event().wait()
            return {"saved": True}

        retry = {"tool_calls": [_call("save_note", "c1")]} if ask_again else {"content": "끝"}
        model = _Script(
            [{"tool_calls": [_call("save_note", "c1")]}],
            block_at=None if block_in_tool else 2,
        )
        model.replies.append(retry)
        saver = Saver() if wrapped else InMemorySaver()
        graph = _graph(saver, model, _spec(write))
        config = _config(thread)
        first = _turn(thread, "저장", job)
        await _cut(
            graph, config, first, first,
            started if block_in_tool else model.started,
            thread, saver, wrapped)
        state = await graph.aget_state(config)
        results.append((list(ran), _view(state)))
    assert results[0][0] == results[1][0] == ["하나"]
    assert results[0][1] == results[1][1]


async def test_a_hard_stop_during_a_write_does_not_run_it_again():
    await _write_pair(block_in_tool=True, ask_again=False)


async def test_a_hard_stop_after_a_write_does_not_run_it_again():
    await _write_pair(block_in_tool=False, ask_again=True)


async def test_a_hard_stop_in_a_plain_answer_keeps_the_message_once():
    job = _job()
    thread = _thread()
    views = []
    for wrapped in (False, True):
        model = _Script([{"content": "끝"}], block_at=1)
        saver = Saver() if wrapped else InMemorySaver()
        spec = _spec(lambda _ctx, _args: {"saved": True})
        graph = _graph(saver, model, spec)
        config = _config(thread)
        first = _turn(thread, "안녕", job)
        await _cut(
            graph, config, first, first, model.started, thread, saver, wrapped,
            on_cut=lambda model=model: setattr(model, "block_at", None))
        state = await graph.aget_state(config)
        messages = state.values["messages"]
        assert [message.content for message in messages if message.type == "human"] == ["안녕"]
        assert [message.content for message in messages if message.type == "ai"] == ["끝"]
        views.append(_view(state))
    assert views[0] == views[1]


async def test_a_card_is_saved_and_answered_once(monkeypatch):
    ran: list[str] = []

    async def write(_ctx, args):
        ran.append(args.note)
        return {"saved": True}

    spec = _spec(write)
    _use(monkeypatch, spec)
    thread, job = _thread(), _job()
    saver = Saver()
    runtime, _svc = _runtime(saver)
    ScriptedLC.replies = [
        {"tool_calls": [_call("save_note", "c1", "남겨")]},
        {"content": "남겼어요"},
    ]
    first = await run(
        runtime, _payload("남겨", thread, job, access_mode="ALWAYS_ASK"), thread)
    approval = next(
        chunk["id"] for mode, chunk in first if mode == "custom" and chunk.get("type") == "approval")
    assert "__interrupt__" in saver.channels
    paused = await runtime._graph(spec).aget_state(_config(thread))
    assert paused.interrupts
    assert ran == []

    again, _svc = _runtime(saver)
    await run(again, _payload(
        "", thread, _job(), access_mode="ALWAYS_ASK",
        resume={"approvalId": approval, "optionId": "approve"}), thread)
    assert ran == ["남겨"]

    plain_ran: list[str] = []

    async def plain_write(_ctx, args):
        plain_ran.append(args.note)
        return {"saved": True}

    plain_spec = _spec(plain_write)
    _use(monkeypatch, plain_spec)
    plain = InMemorySaver()
    other, _svc = _runtime(plain)
    ScriptedLC.replies = [
        {"tool_calls": [_call("save_note", "c1", "남겨")]},
        {"content": "남겼어요"},
    ]
    opened = await run(
        other, _payload("남겨", thread, job, access_mode="ALWAYS_ASK"), thread)
    plain_approval = next(
        chunk["id"] for mode, chunk in opened
        if mode == "custom" and chunk.get("type") == "approval")
    await run(other, _payload(
        "", thread, _job(), access_mode="ALWAYS_ASK",
        resume={"approvalId": plain_approval, "optionId": "approve"}), thread)
    assert plain_ran == ["남겨"]
    left = await again._graph(spec).aget_state(_config(thread))
    right = await other._graph(plain_spec).aget_state(_config(thread))
    assert _view(left) == _view(right)


async def test_a_failed_model_leaves_the_message_and_the_next_turn_works(monkeypatch):
    class Boom:
        fail = True

        def __init__(self, **kwargs):
            pass

        def bind_tools(self, tools, **kwargs):
            return self

        async def ainvoke(self, messages, **kwargs):
            if Boom.fail:
                raise RuntimeError("model down")
            return AIMessage(
                content="다시",
                usage_metadata={"input_tokens": 1, "output_tokens": 1, "total_tokens": 2},
            )

    seen: list[TurnSaves] = []

    class Remember(TurnSaves):
        def __init__(self, thread_id: str) -> None:
            super().__init__(thread_id)
            seen.append(self)

    monkeypatch.setattr("app.harness.runtime.TurnSaves", Remember)
    thread, job = _thread(), _job()
    saver = Saver()
    svc = service()
    svc._checkpointer = saver
    runtime = HarnessRuntime(svc, model_cls=Boom)
    with pytest.raises(DomainError):
        await run(runtime, _payload("안녕", thread, job), thread)
    state = await runtime._graph(REGISTRY["personal"]).aget_state(_config(thread))
    assert [message.content for message in state.values["messages"] if message.type == "human"] == ["안녕"]
    written = saver.saves
    await seen[-1].finish(saver)
    assert saver.saves == written

    Boom.fail = False
    await run(runtime, _payload("다음", thread, _job()), thread)
    state = await runtime._graph(REGISTRY["personal"]).aget_state(_config(thread))
    assert [message.content for message in state.values["messages"] if message.type == "ai"] == ["다시"]


async def test_a_user_stop_leaves_the_message_and_the_next_turn_works():
    class Hold:
        block = True
        started = asyncio.Event()

        def __init__(self, **kwargs):
            pass

        def bind_tools(self, tools, **kwargs):
            return self

        async def ainvoke(self, messages, **kwargs):
            if Hold.block:
                Hold.started.set()
                await asyncio.Event().wait()
            return AIMessage(
                content="이어서",
                usage_metadata={"input_tokens": 1, "output_tokens": 1, "total_tokens": 2},
            )

    thread, job = _thread(), _job()
    saver = Saver()
    svc = service()
    svc._checkpointer = saver
    runtime = HarnessRuntime(svc, model_cls=Hold)

    async def go():
        await run(runtime, _payload("안녕", thread, job), thread)

    task = asyncio.create_task(go())
    await asyncio.wait_for(Hold.started.wait(), 3)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    state = await runtime._graph(REGISTRY["personal"]).aget_state(_config(thread))
    assert [message.content for message in state.values["messages"] if message.type == "human"] == ["안녕"]

    Hold.block = False
    Hold.started = asyncio.Event()
    await run(runtime, _payload("다음", thread, _job()), thread)
    state = await runtime._graph(REGISTRY["personal"]).aget_state(_config(thread))
    assert any(message.type == "ai" and message.content == "이어서" for message in state.values["messages"])


async def test_a_route_that_writes_a_summary_is_a_real_save(monkeypatch):
    async def summary(*_args, **_kwargs):
        return {"summary": "긴 대화의 요약"}

    monkeypatch.setattr("app.harness.resume_nodes.memory_update", summary)
    thread, job = _thread(), _job()
    saver = Saver()
    runtime, _svc = _runtime(saver)
    ScriptedLC.replies = [{"content": "답"}]
    await run(runtime, _payload("긴 이야기", thread, job), thread)
    assert saver.saves >= 2
    assert len(saver.storage[thread][""]) >= 2

    plain = InMemorySaver()
    other, _svc = _runtime(plain)
    ScriptedLC.replies = [{"content": "답"}]
    await run(other, _payload("긴 이야기", thread, job), thread)
    left = await runtime._graph(REGISTRY["personal"]).aget_state(_config(thread))
    right = await other._graph(REGISTRY["personal"]).aget_state(_config(thread))
    assert _view(left) == _view(right)
    assert left.values.get("summary") == "긴 대화의 요약"


async def test_a_resume_flow_stores_its_subgraph_and_continues(monkeypatch):
    async def once(saver):
        ScriptedLC.replies = [
            {"content": json.dumps({"message": "어떤 방식으로 쓸지 골라 주세요"})},
            {"content": json.dumps({"message": "자료를 받았어요."})},
        ]
        rows = Rows({"company_id": None, "resume_state": {"status": "active", "phase": "mode_select"}})
        runtime, _svc = _runtime(saver, rows)
        thread = _thread()
        first = await run(runtime, _payload("서류 만들어줘", thread, _job()), thread)
        gate = next(
            chunk["id"] for mode, chunk in first if mode == "custom" and chunk.get("type") == "choice")
        second = await run(runtime, _payload(
            "", thread, _job(), resume={"approvalId": gate, "optionId": "resume_based"}), thread)
        assert any(
            mode == "custom" and isinstance(chunk, dict) and chunk.get("type") == "choice"
            for mode, chunk in second)
        state = await runtime._graph(REGISTRY["personal"]).aget_state(_config(thread))
        return state

    saver = Saver()
    left = await once(saver)
    assert any(ns for ns in saver.ns)
    right = await once(InMemorySaver())
    left_values, left_next, left_interrupts = _view(left)
    right_values, right_next, right_interrupts = _view(right)
    assert left_values["messages"] == right_values["messages"]
    assert left_next == right_next
    assert len(left_interrupts) == len(right_interrupts)
    assert (left_values.get("resume") or {}).get("phase") == (right_values.get("resume") or {}).get("phase")
    assert (left_values.get("resume") or {}).get("status") == (right_values.get("resume") or {}).get("status")


async def test_two_threads_at_once_do_not_see_each_other():
    class Echo:
        def __init__(self, **kwargs):
            pass

        def bind_tools(self, tools, **kwargs):
            return self

        async def ainvoke(self, messages, **kwargs):
            text = next(
                message.content for message in reversed(messages) if message.type == "human")
            return AIMessage(
                content="echo:" + text,
                usage_metadata={"input_tokens": 1, "output_tokens": 1, "total_tokens": 2},
            )

    saver = Saver()

    async def one(text: str) -> str:
        thread = _thread()
        svc = service()
        svc._checkpointer = saver
        runtime = HarnessRuntime(svc, model_cls=Echo)
        await run(runtime, _payload(text, thread, _job()), thread)
        state = await runtime._graph(REGISTRY["personal"]).aget_state(_config(thread))
        return " ".join(message.content for message in state.values["messages"])

    first, second = await asyncio.gather(one("하나"), one("둘"))
    assert "하나" in first and "둘" not in first
    assert "둘" in second and "하나" not in second


async def test_changing_the_snapshot_resume_does_not_change_the_graph(monkeypatch):
    from app.harness import resume_nodes

    seen: dict = {}
    real = resume_nodes.route

    async def spy(deps, state):
        seen["resume"] = copy.deepcopy(state.get("resume"))
        return await real(deps, state)

    monkeypatch.setattr(resume_nodes, "route", spy)
    thread, job = _thread(), _job()
    saver = Saver()
    model = _Script([{"content": "답"}])
    graph = _graph(saver, model, _spec(lambda _ctx, _args: {"saved": True}, tier=Tier.READ))
    config = _config(thread)
    planted = {"status": "idle", "marker": "planted"}
    await graph.aupdate_state(config, {
        "messages": [HumanMessage(content="이전", id="old")],
        "resume": planted,
        "user_id": str(USER),
        "conversation_id": thread,
        "job_id": job,
        "access_mode": "AUTO",
    }, as_node="agent")
    token = turn_saves.set(TurnSaves(thread))
    try:
        snap = await graph.aget_state(config)
        reads = saver.reads
        snap.values["resume"]["marker"] = "changed"
        await graph.ainvoke(_turn(thread, "안녕", job), config)
        assert saver.reads == reads
        await turn_saves.get().finish(saver)
    finally:
        turn_saves.reset(token)
    assert seen["resume"]["marker"] == "planted"


class _Hold(Counting):
    """The base write inside finish waits until the test releases it."""

    def __init__(self) -> None:
        super().__init__()
        self.waiting = asyncio.Event()
        self.release = asyncio.Event()

    async def aput(self, config, checkpoint, metadata, new_versions):
        saves = turn_saves.get()
        if saves is not None and saves.busy:
            self.waiting.set()
            await self.release.wait()
        return await super().aput(config, checkpoint, metadata, new_versions)


def _mark(mark: str):
    checkpoint = empty_checkpoint()
    checkpoint["channel_values"] = {"mark": mark}
    checkpoint["channel_versions"] = {"mark": mark}
    return checkpoint


async def test_a_stop_during_the_last_save_stays_a_stop(monkeypatch):
    async def parked(_runtime, _graph, _payload, _conversation, config, _stream_mode, _ai, turn, _spec):
        checkpoint = _mark("kept")
        turn_saves.get().put_off(config, checkpoint, {}, {"mark": "kept"})
        turn["usage_id"] = uuid4()
        turn["model"] = "m"
        turn["input_tokens"] = 1
        if False:
            yield None

    monkeypatch.setattr("app.harness.runtime.chat_turn", parked)
    thread = _thread()
    saver = saver_class(_Hold)()
    runtime, svc = _runtime(saver)

    async def go():
        async for _item in runtime.astream(_payload("안녕", thread, _job()), _config(thread)):
            pass

    task = asyncio.create_task(go())
    await asyncio.wait_for(saver.waiting.wait(), 3)
    task.cancel()
    landed = False
    for _ in range(20):
        await asyncio.sleep(0)
        waiter = task._fut_waiter
        if getattr(waiter, "get_name", lambda: "")() == "runtime.settle_turn":
            landed = True
            break
    assert landed
    assert saver.saves == 0
    saver.release.set()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert saver.saves == 1
    assert len(svc.ai.settled) + len(svc.ai.released) == 1


async def test_a_read_returns_the_newest_save_still_held_back():
    thread = _thread()
    saver = Saver()
    token = turn_saves.set(TurnSaves(thread))
    try:
        config = _config(thread)
        saves = turn_saves.get()
        saves.put_off(config, _mark("first"), {}, {"mark": "first"})
        saves.put_off(config, _mark("second"), {}, {"mark": "second"})
        found = await saver.aget_tuple(config)
        assert found is not None
        assert found.checkpoint["channel_values"]["mark"] == "second"
        assert saver.saves == 1
        saves.put_off(config, _mark("third"), {}, {"mark": "third"})
        await saves.finish(saver)
        assert saver.saves == 2
        again = await saver.aget_tuple(config)
        assert again is not None
        assert again.checkpoint["channel_values"]["mark"] == "third"
    finally:
        turn_saves.reset(token)
