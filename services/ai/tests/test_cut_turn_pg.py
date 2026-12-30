"""A turn cut while its answer was being saved can be tried again, and the chat goes on.

The checkpointer is the real one (BILLING_PG_URL, as the other database tests). The graph and a
scripted model are the ones a turn uses.
"""

from __future__ import annotations

import os
from uuid import uuid4

import pytest
from langchain_core.messages import AIMessage, HumanMessage, RemoveMessage
from langgraph.graph.message import REMOVE_ALL_MESSAGES

from app.harness.graph import build_harness_graph
from app.harness.message_merge import merge_messages
from app.harness.registry import REGISTRY
from app.harness.runtime import HarnessRuntime
from app.harness.runtime_state import _stable_ids
from tests.harness_fakes import USER, Rows, ScriptedLC, managed_ai, run, service

URL = os.environ.get("BILLING_PG_URL", "")


def test_an_unknown_removal_is_left_out_and_a_real_one_stays():
    left = [HumanMessage("안녕", id="u"), AIMessage("첫 답", id="a")]
    assert [m.id for m in merge_messages(left, [RemoveMessage(id="missing")])] == ["u", "a"]
    assert [m.id for m in merge_messages(left, RemoveMessage(id="a"))] == ["u"]
    assert merge_messages(
        [], [HumanMessage("안녕", id="u"), RemoveMessage(id="u")]) == []
    cleared = merge_messages(
        left, [RemoveMessage(id=REMOVE_ALL_MESSAGES), HumanMessage("다음", id="n")])
    assert [m.id for m in cleared] == ["n"]


def test_the_indexed_merge_leaves_an_unknown_removal_out_before_it_runs():
    reducer = merge_messages._langgraph_indexed_reducer
    left = [HumanMessage("안녕", id="u")]
    cached = (list(left), {"u": 0}, {id(left[0])})
    merged, index, _ids = reducer(
        left, [RemoveMessage(id="missing"), AIMessage("답", id="a")], cached)
    assert [m.id for m in merged] == ["u", "a"]
    assert index is not None and "missing" not in index


@pytest.fixture
def quiet_memory(monkeypatch):
    async def nothing(*_args, **_kwargs):
        return []

    monkeypatch.setattr("app.harness.personal.conversation_memory.recall_lines", nothing)
    monkeypatch.setattr("app.harness.chat_turn._remember_turn", nothing)


@pytest.fixture
async def saved():
    if not URL:
        pytest.skip("BILLING_PG_URL is not set")
    pytest.importorskip("langgraph.checkpoint.postgres")
    from app.db import open_chat_checkpointer

    saver, pool = await open_chat_checkpointer(URL)
    threads: list[str] = []
    try:
        yield saver, pool, threads
    finally:
        for thread in threads:
            await saver.adelete_thread(thread)
        await pool.close()


def _thread(threads: list[str]) -> str:
    thread = str(uuid4())
    threads.append(thread)
    return thread


def _payload(thread: str, job: str, text: str) -> dict:
    return {
        "text": text,
        "user_id": USER,
        "conversation_id": thread,
        "job_id": job,
        "access_mode": "AUTO",
        "ai": managed_ai(),
        "context": {},
    }


def _runtime(saver):
    svc = service(Rows())
    svc._checkpointer = saver
    return HarnessRuntime(svc, model_cls=ScriptedLC)


async def _drop_latest_checkpoint(pool, thread: str) -> None:
    """The checkpoint saved after the agent step. Its writes stay."""
    async with pool.connection() as conn:
        row = await (await conn.execute(
            "SELECT checkpoint_id FROM checkpoints WHERE thread_id = %s "
            "ORDER BY checkpoint_id DESC LIMIT 1",
            (thread,),
        )).fetchone()
        await conn.execute(
            "DELETE FROM checkpoints WHERE thread_id = %s AND checkpoint_id = %s",
            (thread, row["checkpoint_id"]),
        )


def _ids(messages, kind, mid: str) -> list:
    return [m for m in messages if isinstance(m, kind) and m.id == mid]


async def test_a_cut_turn_is_answered_again_and_the_next_one_too(saved, quiet_memory):
    saver, pool, threads = saved
    thread = _thread(threads)
    job = str(uuid4())
    runtime = _runtime(saver)
    graph = runtime._graph(REGISTRY["personal"])
    config = {"configurable": {"thread_id": thread}}

    ScriptedLC.replies = [{"content": "첫 답"}]
    await run(runtime, _payload(thread, job, "안녕"), thread)
    await _drop_latest_checkpoint(pool, thread)

    ScriptedLC.replies = [{"content": "다시 답"}]
    await run(runtime, _payload(thread, job, "안녕"), thread)
    messages = (await graph.aget_state(config)).values["messages"]
    user_id = str(_stable_ids(job)[0])
    assert len(_ids(messages, HumanMessage, user_id)) == 1
    assert [m.content for m in messages if isinstance(m, AIMessage)] == ["다시 답"]

    job2 = str(uuid4())
    ScriptedLC.replies = [{"content": "둘째 답"}]
    await run(runtime, _payload(thread, job2, "다음 질문"), thread)
    messages = (await graph.aget_state(config)).values["messages"]
    assert len(_ids(messages, HumanMessage, user_id)) == 1
    assert len(_ids(messages, HumanMessage, str(_stable_ids(job2)[0]))) == 1
    assert [m.content for m in messages if isinstance(m, AIMessage)] == ["다시 답", "둘째 답"]


async def test_a_stored_removal_of_an_unknown_message_lets_the_next_one_through(saved, quiet_memory):
    from langgraph._internal._constants import NULL_TASK_ID

    saver, _pool, threads = saved
    thread = _thread(threads)
    runtime = _runtime(saver)
    graph = runtime._graph(REGISTRY["personal"])
    config = {"configurable": {"thread_id": thread}}

    first = str(uuid4())
    ScriptedLC.replies = [{"content": "첫 답"}]
    await run(runtime, _payload(thread, first, "안녕"), thread)
    snap = await graph.aget_state(config)
    await saver.aput_writes(
        snap.config, [("messages", [RemoveMessage(id="missing")])], NULL_TASK_ID)

    job = str(uuid4())
    ScriptedLC.replies = [{"content": "다음 답"}]
    await run(runtime, _payload(thread, job, "다음 질문"), thread)
    messages = (await graph.aget_state(config)).values["messages"]
    assert len(_ids(messages, HumanMessage, str(_stable_ids(job)[0]))) == 1
    assert any(isinstance(m, AIMessage) and m.content == "다음 답" for m in messages)


async def _graph(saved):
    saver, _pool, threads = saved
    thread = _thread(threads)
    built = build_harness_graph(
        REGISTRY["personal"], saver, model=None, db=None, core=None)
    config = {"configurable": {"thread_id": thread}}
    await built.aupdate_state(config, {"messages": [
        HumanMessage("안녕", id="u"),
        AIMessage("첫 답", id="a"),
        AIMessage("둘째", id="b"),
    ]}, as_node="agent")
    return built, config


async def test_a_known_message_can_still_be_removed(saved):
    graph, config = await _graph(saved)
    await graph.aupdate_state(config, {"messages": [RemoveMessage(id="a")]}, as_node="agent")
    messages = (await graph.aget_state(config)).values["messages"]
    assert [m.id for m in messages] == ["u", "b"]


async def test_two_known_messages_can_be_removed_together(saved):
    graph, config = await _graph(saved)
    await graph.aupdate_state(
        config, {"messages": [RemoveMessage(id="a"), RemoveMessage(id="b")]}, as_node="agent")
    messages = (await graph.aget_state(config)).values["messages"]
    assert [m.id for m in messages] == ["u"]


async def test_a_removal_and_a_new_message_both_apply(saved):
    graph, config = await _graph(saved)
    await graph.aupdate_state(config, {"messages": [
        RemoveMessage(id="a"), HumanMessage("다음", id="n"),
    ]}, as_node="agent")
    messages = (await graph.aget_state(config)).values["messages"]
    assert [m.id for m in messages] == ["u", "b", "n"]


async def test_an_edit_replaces_the_message_with_the_same_id(saved):
    graph, config = await _graph(saved)
    await graph.aupdate_state(
        config, {"messages": [AIMessage("고친 답", id="a")]}, as_node="agent")
    messages = (await graph.aget_state(config)).values["messages"]
    assert [(m.id, m.content) for m in messages] == [("u", "안녕"), ("a", "고친 답"), ("b", "둘째")]
