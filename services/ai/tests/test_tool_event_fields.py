"""The tool stream event carries server-computed fields only: raw tool results never leave."""

from __future__ import annotations

import asyncio
import json
import re
from datetime import datetime, timedelta

from langchain_core.messages import HumanMessage
from langgraph.checkpoint.memory import MemorySaver
from pydantic import BaseModel

from app.harness.graph import astream_harness, build_harness_graph
from app.harness.policy import Tier
from app.harness.status import tool_status
from app.harness.tool_events import _tool_event, _utc_now
from app.harness.tools import RETRY_WARNING, HarnessSpec, ToolContext, ToolSpec
from tests.fakes import ScriptedChat

STAMP = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$")


def test_ok_event_filters_result_and_computes_fields():
    event = _tool_event(
        "read_page", "ok", "x" * 200, "READ",
        {"url": "https://x.test/a?token=SECRET", "text": "PAGE BODY",
         "changeId": "c1", "status": "ok", "items": [1, 2]},
    )
    dumped = json.dumps(event)
    assert "url" not in dumped
    assert "text" not in dumped
    assert "items" not in dumped
    assert "SECRET" not in dumped
    assert "PAGE BODY" not in dumped
    assert event["result"] == {"changeId": "c1", "status": "ok"}
    assert len(event["summary"]) == 80
    assert event["summary"].endswith("…")
    assert event["label"] == tool_status("read_page")
    assert event["label"] != "read_page"
    assert event["status"] == "done"
    assert STAMP.match(event["endedAt"])


def test_run_event_is_running_without_end_or_result():
    event = _tool_event("read_page", "run", "읽는 중", "READ")
    assert event["status"] == "running"
    assert STAMP.match(event["startedAt"])
    assert "endedAt" not in event
    assert "result" not in event


def test_err_event_drops_oversized_error():
    event = _tool_event("read_page", "err", "읽기 실패", "READ", {"error": "x" * 500})
    assert "result" not in event
    assert event["status"] == "failed"
    assert STAMP.match(event["endedAt"])


def test_started_at_is_echoed():
    event = _tool_event(
        "read_page", "ok", "읽는 중", "READ", started_at="2026-12-20T10:00:00Z")
    assert event["startedAt"] == "2026-12-20T10:00:00Z"
    assert STAMP.match(event["endedAt"])


def test_retried_keeps_warning():
    event = _tool_event("read_page", "ok", "읽는 중", "READ", retried=True)
    assert event["warning"] == RETRY_WARNING


def test_no_result_key_without_result():
    event = _tool_event("read_page", "ok", "읽는 중", "READ")
    assert "result" not in event


def test_wait_event_is_waiting_without_end_or_result():
    event = _tool_event("apply_to_posting", "wait", "지원하는 중", "RISKY_WRITE")
    assert event["status"] == "waiting"
    assert STAMP.match(event["startedAt"])
    assert "endedAt" not in event
    assert "result" not in event


def test_utc_now_has_milliseconds():
    assert STAMP.match(_utc_now())


def test_started_at_with_milliseconds_is_echoed():
    event = _tool_event(
        "read_page", "ok", "읽는 중", "READ", started_at="2026-12-21T01:02:03.100Z")
    assert event["startedAt"] == "2026-12-21T01:02:03.100Z"
    assert STAMP.match(event["endedAt"])


class _SlowArgs(BaseModel):
    id: str


class _Db:
    def q(self):
        return self

    async def execute(self, sql, *args):
        return "INSERT 1"

    async def fetchrow(self, sql, *args):
        return None

    async def fetchval(self, sql, *args):
        return args[0]


async def test_sequential_run_and_ok_share_real_start_time():
    async def slow(ctx: ToolContext, args: _SlowArgs) -> dict:
        await asyncio.sleep(0.05)
        return {"done": True}

    def summary(args: _SlowArgs) -> str:
        return args.id

    spec = HarnessSpec(
        id="personal",
        prompt="help",
        tools=[ToolSpec("slow_tool", Tier.SAFE_WRITE, _SlowArgs, slow, summary)],
    )
    model = ScriptedChat([
        {"tool_calls": [
            {"name": "slow_tool", "args": {"id": "x"}, "id": "c1", "type": "tool_call"},
        ]},
        {"content": "done"},
    ])
    graph = build_harness_graph(spec, MemorySaver(), model=model, db=_Db(), core=object())
    payload = {
        "messages": [HumanMessage(content="hi")],
        "user_id": "00000000-0000-4000-8000-000000000001",
        "company_id": None,
        "conversation_id": "conv-1",
        "job_id": "job-1",
        "access_mode": "AUTO",
        "tool_calls_used": 0,
    }
    config = {"configurable": {"thread_id": "conv-1"}}
    events = [event async for event in astream_harness(graph, payload, config)]
    tool_events = [
        event for event in events
        if event.get("type") == "tool" and event.get("name") == "slow_tool"
    ]
    assert [event["state"] for event in tool_events] == ["run", "ok"]
    run, ok = tool_events
    assert run["startedAt"]
    assert ok["startedAt"] == run["startedAt"]
    started = datetime.strptime(ok["startedAt"], "%Y-%m-%dT%H:%M:%S.%fZ")
    ended = datetime.strptime(ok["endedAt"], "%Y-%m-%dT%H:%M:%S.%fZ")
    assert ended - started > timedelta(0)
