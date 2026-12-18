from __future__ import annotations

from pathlib import Path

import httpx
import pytest
from pydantic import BaseModel

from app.config import Config
from app.harness.policy import Tier
from app.harness.registry import REGISTRY
from app.harness.runtime import HarnessRuntime
from app.harness.tools import HarnessSpec, ToolSpec
from tests.harness_fakes import CONV, USER, managed_ai, run, service
from tests.openrouter_transport import (
    OpenRouterReplayTransport,
    canonical_request,
)

FIXTURE = Path(__file__).parent / "fixtures" / "openrouter" / "tool_call_turn.jsonl"


class EchoArgs(BaseModel):
    text: str = ""


async def _echo(_ctx, args: EchoArgs) -> dict:
    return {"echo": args.text}


@pytest.fixture
def echo_spec(monkeypatch):
    spec = HarnessSpec(
        id="personal",
        prompt="test prompt",
        tools=[ToolSpec("echo", Tier.READ, EchoArgs, _echo, lambda _args: "echo")],
    )
    monkeypatch.setitem(REGISTRY, "personal", spec)
    return spec


def _payload(text: str = "echo please", **extra) -> dict:
    return {
        "text": text,
        "user_id": USER,
        "conversation_id": CONV,
        "job_id": "99999999-9999-4999-8999-999999999999",
        "access_mode": "AUTO",
        "ai": managed_ai(),
        "context": {},
        **extra,
    }


def _runtime(transport):
    svc = service()
    svc.ai._levers_config = lambda: Config(
        managed_ai_key="test-key",
        ai_base_url="https://openrouter.ai/api/v1",
    )
    return svc, HarnessRuntime(svc, http_async_client=httpx.AsyncClient(transport=transport))


async def test_recorded_tool_turn_replays_without_network(echo_spec):
    transport = OpenRouterReplayTransport(FIXTURE, record=False)
    svc, runtime = _runtime(transport)
    items = await run(runtime, _payload())
    transport.assert_complete()

    assert len(transport.requests) == 2
    for body in transport.requests:
        assert body["provider"]["only"] == ["anthropic"]
        assert body["provider"]["allow_fallbacks"] is False
        assert body["tools"][0]["function"]["name"] == "echo"
        assert body["cache_control"] == {"type": "ephemeral"}

    tool_events = [
        chunk for mode, chunk in items if mode == "custom" and chunk.get("type") == "tool"
    ]
    assert [event["name"] for event in tool_events] == ["echo", "echo"]
    assert [event["state"] for event in tool_events] == ["run", "ok"]
    tokens = [chunk["token"] for mode, chunk in items if mode == "custom" and "token" in chunk]
    assert tokens == ["done"]
    assert svc.messages[-1].text == "done"


@pytest.mark.parametrize(
    "body",
    [
        {"model": "m", "messages": []},
        {"model": "m", "messages": [], "provider": {"allow_fallbacks": False}},
        {"model": "m", "messages": [], "provider": {"only": []}},
        {"model": "m", "messages": [], "provider": {"only": ["anthropic"]}},
        {
            "model": "m",
            "messages": [],
            "provider": {"only": ["anthropic"], "allow_fallbacks": True},
        },
    ],
)
async def test_missing_policy_fields_fail_immediately(body):
    transport = OpenRouterReplayTransport(FIXTURE, record=False)
    request = httpx.Request("POST", "https://openrouter.ai/api/v1/chat/completions", json=body)
    with pytest.raises(AssertionError):
        await transport.handle_async_request(request)


async def test_unrecorded_request_fails_in_replay_mode():
    transport = OpenRouterReplayTransport(FIXTURE, record=False)
    request = httpx.Request(
        "POST",
        "https://openrouter.ai/api/v1/chat/completions",
        json={
            "model": "anthropic/claude-sonnet-5-5",
            "messages": [{"role": "user", "content": "not recorded"}],
            "provider": {"only": ["anthropic"], "allow_fallbacks": False},
            "stream": True,
        },
    )
    with pytest.raises(AssertionError):
        await transport.handle_async_request(request)


def test_canonical_request_normalizes_dynamic_values():
    left = {
        "messages": [
            {
                "content": "id 123e4567-e89b-12d3-a456-426614174000 at 2026-12-19T10:00:00Z",
            }
        ],
    }
    right = {
        "messages": [
            {
                "content": "id 00000000-0000-0000-0000-000000000000 at 2025-01-01T00:00:00Z",
            }
        ],
    }
    assert canonical_request(left) == canonical_request(right)
