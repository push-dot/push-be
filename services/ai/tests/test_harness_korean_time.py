"""Every tool result gives the model Korean time. PG tests need BILLING_PG_URL."""

from __future__ import annotations

from datetime import datetime
from uuid import UUID

import pytest
from langchain_core.messages import ToolMessage
from langgraph.types import Command

from app.harness.card_rows import local_times
from app.harness.personal import google_tools, memory_tools, tool_args
from app.harness.personal import tools as personal_tools
from app.harness.personal.tasks import list_tasks, upsert_task
from app.harness.policy import Tier
from app.harness.tool_results import split_card_line
from app.harness.tools import ToolContext, ToolSpec
from tests import test_bot_own_job_pg as own_job
from tests import test_bot_tasks_pg as tasks_pg
from tests.fakes import data_json
from tests.test_harness_graph import IdArgs, MemApprovals
from tests.test_harness_tool_result import _call, _graph, _input, _run

db = tasks_pg.db
UTC_TEXT = "2026-12-26T16:17:46.123456Z"
KOREAN = "2026-12-27T01:17:46.123456+09:00"
KEPT = [
    "2026-12-26",
    "2026-12-26T09:00:00+09:00",
    "at 2026-12-26T16:17:46Z it ends",
    "2026-13-40T00:00:00Z",
    "",
    None,
    3,
]


def _read(model, call_id):
    [message] = [
        m for m in model.seen[-1] if isinstance(m, ToolMessage) and m.tool_call_id == call_id
    ]
    return data_json(split_card_line(message.content)[0])


def _app_results(events):
    return [e["result"] for e in events if e.get("type") == "tool" and "result" in e]


@pytest.mark.parametrize(
    ("tier", "calls"),
    [(Tier.READ, 1), (Tier.READ, 2), (Tier.RISKY_WRITE, 1)],
    ids=["single", "parallel", "approved-card"],
)
async def test_utc_instants_reach_the_model_in_korean_time(tier, calls):
    returned = []

    async def read(ctx, args):
        result = {"status": UTC_TEXT, "rows": [{"due": [UTC_TEXT]}], "kept": KEPT}
        returned.append(result)
        return result

    tool = ToolSpec("read_rows", tier, IdArgs, read, lambda _args: "읽어요")
    asked = [_call("read_rows", f"c{i}", id=f"p{i}") for i in range(calls)]
    graph, model = _graph([tool], [{"tool_calls": asked}, {"content": "ok"}], MemApprovals())
    events = await _run(graph, _input(UUID(int=2), "conv-1", "job-1"))
    if tier is Tier.RISKY_WRITE:
        events = await _run(graph, Command(resume={"option_id": "approve"}))
    for call in asked:
        got = _read(model, call["id"])
        assert (got["status"], got["rows"], got["kept"]) == (KOREAN, [{"due": [KOREAN]}], KEPT)
    # The app and the tool keep the text the tool gave.
    assert _app_results(events) == [{"status": UTC_TEXT}] * calls
    assert [result["status"] for result in returned] == [UTC_TEXT] * calls


@pytest.mark.parametrize(
    ("utc", "korean"),
    [
        ("2026-12-26T16:17:46Z", "2026-12-27T01:17:46+09:00"),
        ("2026-12-26T16:17:46.5+00:00", "2026-12-27T01:17:46.5+09:00"),
    ],
)
def test_the_offset_and_the_fraction(utc, korean):
    assert local_times(utc) == korean


@tasks_pg.pytestmark
async def test_a_time_the_model_gives_back_is_the_same_moment(db):
    user = await own_job.agreed(db)
    conv = await tasks_pg.conversation(db, user)
    job_id = await own_job.job(db, user, conv)
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr("app.harness.personal.tasks.uuid4", lambda: UUID(int=3))
        await upsert_task(db, user, None, title="서류", due_at=datetime.fromisoformat(UTC_TEXT))
    update = _call(
        "upsert_task",
        "c2",
        task_id=str(UUID(int=3)),
        title="새 제목",
        due_at=KOREAN,
        expected_revision=1,
    )
    tools = [t for t in personal_tools.PERSONAL_TOOLS if t.name in ("list_tasks", "upsert_task")]
    graph, model = _graph(
        tools,
        [{"tool_calls": [_call("list_tasks", "c1")]}, {"tool_calls": [update]}, {"content": "ok"}],
        db,
    )
    await _run(graph, _input(user, conv, job_id))
    await _run(graph, Command(resume={"option_id": "approve"}))
    assert _read(model, "c1")["items"][0]["due_at"] == KOREAN
    assert _read(model, "c2")["task"]["due_at"] == KOREAN
    [task] = await list_tasks(db, user)
    assert datetime.fromisoformat(str(task["due_at"])) == datetime.fromisoformat(UTC_TEXT)


async def test_the_google_calendar_text_is_in_korean_time(monkeypatch):
    async def yes(*_args, **_kwargs):
        return True

    async def events(*_args, **_kwargs):
        return [{"id": "e1", "startsAt": UTC_TEXT, "endsAt": "2026-12-26", "title": "면접"}]

    monkeypatch.setenv("GOOGLE_CALENDAR_ENABLED", "true")
    for name, fake in (
        ("terms_apply", yes),
        ("_ensure_calendar_sync", yes),
        ("_calendar_events", events),
    ):
        monkeypatch.setattr(google_tools, name, fake)
    ctx = ToolContext("u", None, "c", "j", "t", None, None)
    result = await google_tools._search_calendar_events(ctx, tool_args.CalendarSearchArgs())
    assert f"- id=e1 {KOREAN} ~ 2026-12-26 면접" in result["text"]


async def test_memories_of_another_bot_are_in_korean_time(monkeypatch):
    async def recall(*_args, **_kwargs):
        return [{"text": "원격", "updated_at": "2026-12-26T16:17:46.123456+00:00"}]

    async def record(*_args, **_kwargs):
        return None

    monkeypatch.setattr("app.harness.personal.memories.recall", recall)
    monkeypatch.setattr("app.audit.record_audit_event", record)
    ctx = ToolContext("u", None, "c", "j", "t", None, None)
    args = tool_args.RecallMemoriesArgs(scope="all_bots")
    result = await memory_tools._recall_memories(ctx, args)
    assert KOREAN in result["text"]
