"""Bot-run Code session: plan gate, code-api call, and codeSession stream event."""

from __future__ import annotations

from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import UUID, uuid4

import pytest

from app.domain.chat_turns import bot_turn_events
from app.domain.services.conversation import _live_event
from app.harness.personal.code_session import OpenCodeSessionArgs, open_code_session
from app.harness.tools import ToolContext


class _FakeQuery:
    def __init__(self, rows: dict):
        self._rows = rows

    async def fetchrow(self, sql, *params):
        if "chat_events" in sql and "codeSession" in sql:
            return self._rows.get("already_code")
        if "users" in sql and "plan" in sql:
            return {"plan": self._rows.get("plan", "PRO")}
        if "bot_id" in sql:
            return {"bot_id": self._rows.get("bot_id")}
        return None


class _FakeDb:
    def __init__(self, rows: dict):
        self._rows = rows

    def q(self):
        return _FakeQuery(self._rows)


def _ctx(db_rows: dict) -> ToolContext:
    return ToolContext(
        user_id=str(uuid4()),
        company_id=None,
        conversation_id=str(uuid4()),
        job_id=str(uuid4()),
        tool_call_id=str(uuid4()),
        db=_FakeDb(db_rows),
        core=SimpleNamespace(),
    )


@pytest.mark.asyncio
async def test_free_plan_does_not_emit_code_session():
    ctx = _ctx({"plan": "FREE", "bot_id": uuid4()})
    out = await open_code_session(ctx, OpenCodeSessionArgs(title="Fix", prompt="hi"))
    assert out["error"] == "PLAN_REQUIRED"
    assert "sessionId" not in out


@pytest.mark.asyncio
async def test_pro_opens_session_and_emits_code_session_event(monkeypatch):
    bot_id = uuid4()
    ctx = _ctx({"plan": "PRO", "bot_id": bot_id})
    emitted: list[dict] = []

    def capture(event: dict):
        emitted.append(event)

    monkeypatch.setattr("app.harness.personal.code_session.emit", capture)

    class FakeCode:
        async def create_bot_session(self, **kwargs):
            assert kwargs["bot_id"] == str(bot_id)
            return {
                "id": "99999999-9999-4999-8999-999999999999",
                "title": "Fix",
                "status": "idle",
                "createdAt": "2026-12-13T00:00:00Z",
            }

    out = await open_code_session(ctx, OpenCodeSessionArgs(title="Fix", prompt="hello"), client=FakeCode())
    assert out["sessionId"] == "99999999-9999-4999-8999-999999999999"
    assert len(emitted) == 1
    assert emitted[0]["type"] == "codeSession"
    assert emitted[0]["status"] == "ready"
    assert emitted[0]["sessionId"] == out["sessionId"]


def test_live_event_and_transcript_include_code_session():
    at = datetime(2026, 12, 13, tzinfo=UTC)
    rows = [
        {"id": 1, "type": "token", "payload": {"text": "열게요"}, "created_at": at},
        {
            "id": 2,
            "type": "codeSession",
            "payload": {
                "sessionId": "99999999-9999-4999-8999-999999999999",
                "title": "Fix",
                "status": "ready",
                "createdAt": "2026-12-13T00:00:00Z",
            },
            "created_at": at,
        },
        {"id": 3, "type": "done", "payload": {}, "created_at": at},
    ]
    chunk = {
        "type": "codeSession",
        "sessionId": "99999999-9999-4999-8999-999999999999",
        "title": "Fix",
        "status": "ready",
        "createdAt": "2026-12-13T00:00:00Z",
    }
    live = _live_event(chunk, str(uuid4()))
    assert live is not None
    assert live[0] == "codeSession"
    events = bot_turn_events(rows, {}, active=False)
    code = next(e for e in events if e["type"] == "codeSession")
    assert code["sessionId"] == chunk["sessionId"]
    assert code["seq"] == 2