"""Notice of changes in Google Calendar has its own switch (GOOGLE_CALENDAR_WATCH_ENABLED)."""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from app.harness.personal.google_tools import _watch_calendar
from app.harness.personal.prompt import capability_block
from app.harness.personal.tool_args import EmptyArgs
from app.harness.personal.tools import enabled_personal_tools

LINE = "Google 캘린더가 바뀌면 알려 주는 것은 아직 할 수 없어요."


class _Core:
    def __init__(self):
        self.calls = []

    async def call(self, method, path, **_kwargs):
        self.calls.append((method, path))
        return {"channelId": "c"}


@pytest.mark.parametrize("switch", ["true", "false", None])
async def test_the_switch_decides_the_tool_the_call_and_the_line(monkeypatch, switch):
    on = switch == "true"
    monkeypatch.setenv("GOOGLE_CALENDAR_ENABLED", "true")
    if switch is None:
        monkeypatch.delenv("GOOGLE_CALENDAR_WATCH_ENABLED", raising=False)
    else:
        monkeypatch.setenv("GOOGLE_CALENDAR_WATCH_ENABLED", switch)
    assert ("watch_calendar" in {tool.name for tool in enabled_personal_tools()}) is on
    core = _Core()
    ctx = SimpleNamespace(core=core, user_id="u", company_id=None, job_id="j", tool_call_id="t")
    answered = await _watch_calendar(ctx, EmptyArgs())
    assert answered == ({"channelId": "c"} if on else {"error": "FEATURE_DISABLED"})
    assert bool(core.calls) is on
    assert (LINE in capability_block()) is not on
