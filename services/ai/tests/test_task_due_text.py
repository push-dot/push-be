"""Due dates of tasks as people say them."""

from __future__ import annotations

from datetime import UTC, datetime
from uuid import UUID

import pytest
from langchain_core.utils.function_calling import convert_to_openai_tool

from app.harness.card_rows import KST, due_text
from app.harness.personal import memory_tools
from app.harness.personal import tools as personal_tools
from app.harness.reply_lang import turn_lang
from app.harness.tools import to_structured_tool
from tests.test_harness_graph import MemApprovals
from tests.test_harness_tool_result import _call, _graph, _input, _results, _run

NOW = datetime(2026, 12, 25, 10, 0, tzinfo=KST)


@pytest.mark.parametrize(
    ("at", "ko", "en"),
    [
        ("2026-12-25T23:59:00+09:00", "오늘까지", "by today"),
        ("2026-12-26T23:59:00+09:00", "내일까지", "by tomorrow"),
        ("2026-12-26T23:59:59+09:00", "내일까지", "by tomorrow"),
        ("2026-12-29T23:59:00+09:00", "12월 29일까지", "by December 29"),
        ("2027-01-03T23:59:00+09:00", "2027년 1월 3일까지", "by January 3, 2027"),
        ("2026-12-26T15:00:00+09:00", "내일 오후 3시까지", "by 3 PM tomorrow"),
        ("2026-12-29T10:30:00+09:00", "12월 29일 오전 10시 30분까지", "by 10:30 AM on December 29"),
        # Still the 25th in UTC, already the 26th in Korea.
        ("2026-12-25T16:00:00Z", "내일 오전 1시까지", "by 1 AM tomorrow"),
    ],
)
def test_due_text(at, ko, en):
    for lang, said in (("ko", ko), ("en", en)):
        token = turn_lang.set(lang)
        try:
            assert due_text(at, NOW) == said
            assert due_text(datetime.fromisoformat(at), NOW) == said
        finally:
            turn_lang.reset(token)


def test_the_model_is_told_how_to_write_a_day_without_a_time():
    [spec] = [t for t in personal_tools.PERSONAL_TOOLS if t.name == "upsert_task"]
    schema = convert_to_openai_tool(to_structured_tool(spec))["function"]["parameters"]
    assert "23:59" in schema["properties"]["due_at"]["description"]


# Far ahead, so the text does not depend on the day the test runs.
DUE = datetime(2099, 3, 2, 23, 59, tzinfo=KST)
SAID = "2099년 3월 2일까지"


def _task(due):
    at = None if due is None else due.astimezone(UTC).isoformat().replace("+00:00", "Z")
    return {"id": str(UUID(int=3)), "title": "resume", "due_at": at}


async def _read(monkeypatch, name, result, **args):
    """What the model reads of one task tool call, through the graph."""

    async def yes(*_args, **_kwargs):
        return True

    async def stored(*_args, **_kwargs):
        return result

    monkeypatch.setattr(memory_tools, "terms_apply", yes)
    monkeypatch.setattr(f"app.harness.personal.tasks.{name}", stored)
    [spec] = [
        t
        for t in personal_tools.PERSONAL_TOOLS
        if t.name == ("list_tasks" if name == "list_tasks" else "upsert_task")
    ]
    graph, model = _graph(
        [spec],
        [{"tool_calls": [_call(spec.name, "c1", **args)]}, {"content": "ok"}],
        MemApprovals(),
    )
    await _run(graph, _input(UUID(int=2), "conv-1", "job-1"))
    return _results(model)["c1"]


NEW = {"title": "resume"}
CHANGED = {"taskId": str(UUID(int=3)), "title": "resume", "expectedRevision": 1}


async def test_a_listed_task_has_its_due_text(monkeypatch):
    got = await _read(monkeypatch, "list_tasks", [_task(DUE), _task(None)])
    dated, undated = got["items"]
    assert dated["due_text"] == SAID
    assert dated["due_at"] == DUE.isoformat()
    assert "due_text" not in undated


@pytest.mark.parametrize(
    ("args", "key", "error"),
    [
        (NEW, "task", {}),
        (CHANGED, "task", {}),
        (CHANGED, "current", {"error": "REVISION_CONFLICT", "status": 409}),
    ],
    ids=["new", "changed", "conflict"],
)
async def test_an_upserted_task_has_its_due_text(monkeypatch, args, key, error):
    got = await _read(monkeypatch, "upsert_task", {**error, key: _task(DUE)}, **args)
    assert got[key]["due_text"] == SAID
    got = await _read(monkeypatch, "upsert_task", {**error, key: _task(None)}, **args)
    assert "due_text" not in got[key]


async def test_an_agenda_task_has_its_due_text():
    class Core:
        async def call(self, *_args, **_kwargs):
            items = [
                {"title": "resume", "source": "task", "task": {"dueAt": "2099-03-02T14:59:00Z"}},
                {"title": "portfolio", "source": "task", "task": {"dueAt": None}},
            ]
            return {"sections": [{"section": "needs_me", "items": items}]}

    [spec] = [t for t in personal_tools.PERSONAL_TOOLS if t.name == "get_agenda"]
    graph, model = _graph(
        [spec],
        [{"tool_calls": [_call("get_agenda", "c1")]}, {"content": "ok"}],
        MemApprovals(),
        core=Core(),
    )
    await _run(graph, _input(UUID(int=2), "conv-1", "job-1"))
    dated, undated = _results(model)["c1"]["needs_me"]
    assert dated["due_at"] == DUE.isoformat()
    assert dated["due_text"] == SAID
    assert "due_at" not in undated and "due_text" not in undated
