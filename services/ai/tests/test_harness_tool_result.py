"""A tool may return dates and ids; the turn still ends. The PG tests need BILLING_PG_URL."""

from __future__ import annotations

from datetime import UTC, date, datetime
from uuid import UUID

import pytest
from langchain_core.messages import HumanMessage, ToolMessage
from langgraph.checkpoint.memory import MemorySaver
from langgraph.types import Command

from app.harness.graph import astream_harness, build_harness_graph
from app.harness.personal.tasks import list_tasks, upsert_task
from app.harness.personal.tools import PERSONAL_TOOLS
from app.harness.policy import Tier
from app.harness.tool_results import split_card_line
from app.harness.tools import HarnessSpec, ToolContext, ToolSpec
from tests import test_bot_own_job_pg as own_job
from tests import test_bot_tasks_pg as tasks_pg
from tests.fakes import ScriptedChat, data_json
from tests.test_harness_graph import IdArgs, MemApprovals

db = tasks_pg.db
CONFIG = {"configurable": {"thread_id": "tool-result"}}


def _call(name, call_id, **args):
    return {"name": name, "args": args, "id": call_id, "type": "tool_call"}


def _graph(tools, replies, store, core=None):
    model = ScriptedChat(replies)
    graph = build_harness_graph(
        HarnessSpec(id="personal", prompt="help", tools=tools),
        MemorySaver(),
        model=model,
        db=store,
        core=core or object(),
    )
    return graph, model


async def _run(graph, payload):
    return [event async for event in astream_harness(graph, payload, CONFIG)]


def _input(user, conv, job_id):
    return {
        "messages": [HumanMessage(content="hi")],
        "user_id": str(user),
        "company_id": None,
        "conversation_id": str(conv),
        "job_id": str(job_id),
        "access_mode": "AUTO",
        "tool_calls_used": 0,
    }


def _results(model):
    return {
        message.tool_call_id: data_json(split_card_line(message.content)[0])
        for message in model.seen[-1]
        if isinstance(message, ToolMessage)
    }


@pytest.mark.parametrize("calls", [1, 2], ids=["single", "parallel"])
async def test_a_read_with_dates_and_ids_ends_the_turn(calls):
    async def read(ctx: ToolContext, args: IdArgs) -> dict:
        row = [datetime(2027, 1, 2, 3, 4, tzinfo=UTC), date(2027, 1, 2), UUID(int=1)]
        return {"rows": [[{"values": row}]]}

    tool = ToolSpec("read_rows", Tier.READ, IdArgs, read, lambda args: args.id)
    asked = [_call("read_rows", f"c{i}", id=f"p{i}") for i in range(calls)]
    graph, model = _graph([tool], [{"tool_calls": asked}, {"content": "ok"}], MemApprovals())
    await _run(graph, _input(UUID(int=2), "conv-1", "job-1"))
    expected = [
        "2027-01-02T12:04:00+09:00", "2027-01-02", "00000000-0000-0000-0000-000000000001"]
    assert _results(model) == {call["id"]: {"rows": [[{"values": expected}]]} for call in asked}
    assert (await graph.aget_state(CONFIG)).next == ()


async def _account_with_a_task(db):
    user = await own_job.agreed(db)
    conv = await tasks_pg.conversation(db, user)
    job_id = await own_job.job(db, user, conv)
    made = await upsert_task(
        db, user, None, title="서류 보내기", due_at=datetime(2027, 2, 1, tzinfo=UTC)
    )
    return user, conv, job_id, made["task"]["id"]


def _task_tools():
    return [tool for tool in PERSONAL_TOOLS if tool.name in ("list_tasks", "upsert_task")]


@tasks_pg.pytestmark
async def test_listing_a_task_with_a_due_date_ends_the_turn(db):
    user, conv, job_id, _task_id = await _account_with_a_task(db)
    replies = [{"tool_calls": [_call("list_tasks", "c1")]}, {"content": "ok"}]
    graph, model = _graph(_task_tools(), replies, db)
    await _run(graph, _input(user, conv, job_id))
    assert _results(model)["c1"]["items"][0]["due_at"] == "2027-02-01T09:00:00+09:00"
    assert (await graph.aget_state(CONFIG)).next == ()


@tasks_pg.pytestmark
async def test_closing_a_listed_task_waits_for_a_card_then_closes_it(db, monkeypatch):
    # Some random ids read as a bank account to outbound_guard, so this one is fixed.
    monkeypatch.setattr("app.harness.personal.tasks.uuid4", lambda: UUID(int=3))
    user, conv, job_id, task_id = await _account_with_a_task(db)
    close = _call("upsert_task", "c2", task_id=str(task_id), status="done", expected_revision=1)
    replies = [
        {"tool_calls": [_call("list_tasks", "c1")]},
        {"tool_calls": [close]},
        {"content": "ok"},
    ]
    graph, model = _graph(_task_tools(), replies, db)
    events = await _run(graph, _input(user, conv, job_id))
    assert {"type": "done", "awaiting": "approval"} in events
    # core marks the card before it queues the resume.
    await db.q().execute(
        "UPDATE approvals SET status = 'APPROVED', option_id = 'approve', decided_at = now() "
        "WHERE conversation_id = $1",
        conv,
    )
    await _run(graph, Command(resume={"option_id": "approve"}))
    assert _results(model)["c2"]["task"]["status"] == "done"
    [task] = await list_tasks(db, user, include_done=True)
    assert (task["status"], task["revision"]) == ("done", 2)
