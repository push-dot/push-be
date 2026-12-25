"""Text with a character Postgres refuses, into both database clients of this service (CI job test-db)."""

from __future__ import annotations

import os
from typing import TypedDict
from uuid import uuid4

import pytest

from app.domain.storable import storable, storable_text
from app.ingest.web_text import _html_to_text

asyncpg = pytest.importorskip("asyncpg")
URL = os.environ.get("BILLING_PG_URL", "")
needs_pg = pytest.mark.skipif(not URL, reason="BILLING_PG_URL is not set")

ODD = "a\0b \ud83d \ud83d\ude00\n" + r"\u0000"
STORED = "ab \ufffd \U0001f600\n" + r"\u0000"


def test_only_the_two_refused_characters_change():
    assert storable_text(ODD) == STORED
    assert storable({"k\0": [ODD, 1, None]}) == {"k": [STORED, 1, None]}
    same = "그대로 \U0001f600\r\n"
    assert storable_text(same) is same


@needs_pg
async def test_text_and_json_are_stored_without_them():
    from app.db import _init_conn

    conn = await asyncpg.connect(URL)
    await _init_conn(conn)
    tx = conn.transaction()
    await tx.start()
    try:
        await conn.execute("CREATE TEMP TABLE odd (t text, v varchar, j jsonb) ON COMMIT DROP")
        page = _html_to_text("<title>x</title><p>a\x00b</p>")
        assert "\0" in page
        await conn.execute("INSERT INTO odd VALUES ($1, $2, $3)", ODD, page, {"k\0": ODD})
        row = await conn.fetchrow("SELECT * FROM odd")
        assert row["t"] == STORED and "\0" not in row["v"]
        assert row["j"] == {"k": STORED}
    finally:
        await tx.rollback()
        await conn.close()


@needs_pg
async def test_a_checkpoint_of_the_chat_graph_is_stored():
    pytest.importorskip("langgraph.checkpoint.postgres")
    from langgraph.graph import END, START, StateGraph

    from app.db import open_chat_checkpointer

    class State(TypedDict):
        text: str
        items: list

    saver, pool = await open_chat_checkpointer(URL)
    graph = StateGraph(State)
    graph.add_node("n", lambda state: {})
    graph.add_edge(START, "n")
    graph.add_edge("n", END)
    built = graph.compile(checkpointer=saver)
    thread = {"configurable": {"thread_id": str(uuid4())}}
    try:
        await built.ainvoke({"text": ODD, "items": [{"said": ODD}]}, thread)
        assert (await built.aget_state(thread)).values["text"] == STORED
    finally:
        await saver.adelete_thread(thread["configurable"]["thread_id"])
        await pool.close()
