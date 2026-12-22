"""Bot-run Code session: plan gate, code-api call, and codeSession stream event."""

from __future__ import annotations

import json
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import UUID, uuid4

import pytest
from jsonschema import Draft202012Validator, FormatChecker, ValidationError

from app.domain.chat_turns import bot_turn_events
from app.domain.services.conversation import _live_event
from app.harness.personal.code_session import (
    OpenCodeSessionArgs,
    _event_status,
    _repo_payload,
    code_refusal,
    open_code_session,
)
from app.harness.tools import ToolContext

ROOT = Path(__file__).resolve().parents[3]
SPEC = json.loads((ROOT / "packages" / "contracts" / "openapi.json").read_text())
STREAM_EVENTS = SPEC["paths"]["/api/v1/conversations/{id}/messages/stream"]["post"]["responses"]["200"]["x-sse-events"]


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


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("idle", "ready"),
        ("completed", "ready"),
        ("running", "active"),
        ("waiting_input", "active"),
        ("failed", "failed"),
        ("creating", "creating"),
        ("ready", "ready"),
        ("active", "active"),
        ("archived", "archived"),
        ("unknown", "ready"),
    ],
)
def test_event_status_passes_app_statuses_through(raw, expected):
    assert _event_status(raw) == expected


def test_repo_payload_always_has_ref():
    assert _repo_payload("acme/api", None) == {"owner": "acme", "name": "api", "ref": ""}
    assert _repo_payload("acme/api", "main") == {"owner": "acme", "name": "api", "ref": "main"}
    assert _repo_payload(None, "main") is None
    assert _repo_payload("acme", "main") is None


async def _emit_one(monkeypatch, session: dict, args: OpenCodeSessionArgs) -> dict:
    ctx = _ctx({"plan": "PRO", "bot_id": uuid4()})
    emitted: list[dict] = []
    monkeypatch.setattr("app.harness.personal.code_session.emit", emitted.append)

    class FakeCode:
        async def create_bot_session(self, **kwargs):
            return {"id": "99999999-9999-4999-8999-999999999999", "title": "Fix", **session}

    await open_code_session(ctx, args, client=FakeCode())
    assert len(emitted) == 1
    return emitted[0]


@pytest.mark.asyncio
async def test_repo_without_ref_emits_empty_ref(monkeypatch):
    event = await _emit_one(
        monkeypatch,
        {"status": "idle", "createdAt": "2026-12-13T00:00:00Z"},
        OpenCodeSessionArgs(title="Fix", repoFullName="acme/api"),
    )
    assert event["repo"] == {"owner": "acme", "name": "api", "ref": ""}


@pytest.mark.asyncio
async def test_missing_created_at_falls_back_to_a_real_timestamp(monkeypatch):
    event = await _emit_one(monkeypatch, {"status": "idle"}, OpenCodeSessionArgs(title="Fix"))
    assert event["createdAt"]
    assert datetime.fromisoformat(event["createdAt"]).tzinfo is not None


def _code_session_schema() -> dict:
    return STREAM_EVENTS["codeSession"]


def _stream_frame(**overrides) -> dict:
    frame = {
        "type": "codeSession",
        "sessionId": "99999999-9999-4999-8999-999999999999",
        "title": "Fix",
        "status": "ready",
        "repo": {"owner": "acme", "name": "api", "ref": ""},
        "createdAt": "2026-12-13T00:00:00Z",
        "seq": 2,
        "at": "2026-12-13T00:00:00Z",
        "turn": "88888888-8888-4888-8888-888888888888",
    }
    frame.update(overrides)
    return frame


def _app_date_checker() -> FormatChecker:
    """The app parses createdAt with a strict ISO date parser (push-bot sse.rs date_ms)."""
    checker = FormatChecker()

    @checker.checks("date-time", raises=ValueError)
    def _is_iso_date_time(value: object) -> bool:
        if not isinstance(value, str) or not value:
            raise ValueError("empty date-time")
        datetime.fromisoformat(value.replace("Z", "+00:00"))
        return True

    return checker


def _validate(frame: dict) -> None:
    Draft202012Validator(_code_session_schema(), format_checker=_app_date_checker()).validate(frame)


def test_code_session_frame_matches_the_contract():
    _validate(_stream_frame())


@pytest.mark.parametrize("status", ["creating", "ready", "active", "failed", "archived"])
def test_code_session_contract_accepts_every_app_status(status):
    _validate(_stream_frame(status=status))


def test_code_session_contract_allows_a_missing_repo():
    frame = _stream_frame()
    del frame["repo"]
    _validate(frame)


def test_code_session_contract_requires_repo_ref():
    with pytest.raises(ValidationError):
        _validate(_stream_frame(repo={"owner": "acme", "name": "api"}))


def test_code_session_contract_rejects_an_empty_created_at():
    with pytest.raises(ValidationError):
        _validate(_stream_frame(createdAt=""))


def test_code_session_contract_covers_stream_transcript_and_bot_chat():
    bot_events = SPEC["paths"]["/api/v1/bots/{id}/messages/stream"]["post"]["responses"]["200"]["x-sse-events"]
    assert "codeSession" in STREAM_EVENTS
    assert "codeSession" in bot_events
    assert "codeSession" in json.dumps(SPEC["components"]["schemas"]["ConversationTurn"])
    assert "codeSession" in json.dumps(SPEC["components"]["schemas"]["BotTurn"])

@pytest.mark.asyncio
async def test_no_card_is_asked_for_a_session_that_cannot_open(monkeypatch):
    user, thread, job = (str(uuid4()) for _ in range(3))

    async def why(**rows):
        refused = await code_refusal(_FakeDb({"bot_id": uuid4(), **rows}), user, thread, job)
        return refused and refused["error"]

    assert await why() is None
    assert await why(plan="FREE") == "PLAN_REQUIRED"
    assert await why(bot_id=None) == "NOT_BOT_THREAD"
    assert await why(already_code={"?column?": 1}) == "ALREADY_OPENED"
    monkeypatch.setenv("APP_ENV", "production")
    monkeypatch.delenv("CODE_ENABLED", raising=False)
    assert await why() == "CODE_UNAVAILABLE"
