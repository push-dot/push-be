"""The same saves, on the checkpointer a turn uses (BILLING_PG_URL)."""

from __future__ import annotations

import os
from uuid import uuid4

import pytest

from app.db import open_chat_checkpointer
from app.harness.policy import Tier
from app.harness.registry import REGISTRY
from tests.harness_fakes import ScriptedLC
from tests.test_cut_turn_pg import _payload, _runtime, _thread, quiet_memory  # noqa: F401 - pytest finds the fixture by name
from tests.test_turn_saves import (
    _call,
    _config,
    _graph,
    _spec,
    _turn,
    _view,
)

URL = os.environ.get("BILLING_PG_URL", "")

pytestmark = pytest.mark.skipif(not URL, reason="BILLING_PG_URL is not set")


@pytest.fixture
async def saved():
    pytest.importorskip("langgraph.checkpoint.postgres")
    saver, pool = await open_chat_checkpointer(URL)
    threads: list[str] = []
    try:
        yield saver, pool, threads
    finally:
        for thread in threads:
            await saver.adelete_thread(thread)
        await pool.close()


async def _count(pool, thread: str, table: str) -> int:
    async with pool.connection() as conn:
        row = await (await conn.execute(
            f"SELECT count(*) AS n FROM {table} WHERE thread_id = %s AND checkpoint_ns = ''",
            (thread,),
        )).fetchone()
    return row["n"]


@pytest.mark.usefixtures("quiet_memory")
async def test_a_plain_answer_is_one_checkpoint_and_a_new_pool_reads_it(saved):
    saver, pool, threads = saved
    thread = _thread(threads)
    job = str(uuid4())
    runtime = _runtime(saver)
    graph = runtime._graph(REGISTRY["personal"])
    ScriptedLC.replies = [{"content": "답"}]
    from tests.harness_fakes import run
    await run(runtime, _payload(thread, job, "안녕"), thread)
    assert await _count(pool, thread, "checkpoints") == 1
    assert await _count(pool, thread, "checkpoint_writes") == 0

    again, pool2 = await open_chat_checkpointer(URL)
    try:
        other = _runtime(again)._graph(REGISTRY["personal"])
        messages = (await other.aget_state(_config(thread))).values["messages"]
    finally:
        await pool2.close()
    assert [message.content for message in messages] == ["안녕", "답"]
    assert [message.content for message in (await graph.aget_state(_config(thread))).values["messages"]] == [
        "안녕", "답"]


@pytest.mark.usefixtures("quiet_memory")
async def test_a_tool_answer_matches_the_library_saver(saved):
    from langgraph.checkpoint.postgres.aio import AsyncPostgresSaver
    saver, pool, threads = saved
    from tests.test_turn_saves import _Script

    async def read(_ctx, args):
        return {"note": args.note}

    spec = _spec(read, name="get_posting", tier=Tier.READ)

    async def answer(checkpointer, thread: str):
        model = _Script([
            {"tool_calls": [_call("get_posting", "r1")]},
            {"content": "찾았어요"},
        ])
        graph = _graph(checkpointer, model, spec)
        await graph.ainvoke(_turn(thread, "공고", str(uuid4())), _config(thread))
        return _view(await graph.aget_state(_config(thread)))

    wrapped_thread = _thread(threads)
    raw_thread = _thread(threads)
    raw = AsyncPostgresSaver(conn=pool)
    left = await answer(saver, wrapped_thread)
    right = await answer(raw, raw_thread)
    assert left[0]["messages"] == right[0]["messages"]
    assert left[1] == right[1]
    assert left[2] == right[2]
