"""4-6: propose_followup only schedules after the user's approval card."""

from __future__ import annotations

import json

import httpx

from app.harness.approval import approval_id_for
from app.harness.core_client import CoreClient, idempotency_key
from app.harness.personal.tools import PERSONAL_TOOLS
from app.harness.tools import ToolContext

USER = "99999999-9999-4999-8999-999999999999"
AT = "2026-12-22T09:00:00+09:00"
NOTE = "지원한 공고의 다음 단계를 확인해요"


def _tool(name):
    return next(tool for tool in PERSONAL_TOOLS if tool.name == name)


def _ctx(handler, *, bot_id: str | None = None) -> ToolContext:
    return ToolContext(
        user_id=USER,
        company_id=None,
        conversation_id="77777777-7777-4777-8777-777777777777",
        job_id="job-1",
        tool_call_id="call-1",
        db=None,
        core=CoreClient("http://core.test", "secret", transport=httpx.MockTransport(handler)),
        access_mode="AUTO",
        bot_id=bot_id,
    )


async def test_propose_followup_posts_the_approved_time_and_note():
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(201, json={"data": {
            "id": "88888888-8888-4888-8888-888888888888",
            "scheduledFor": AT,
            "note": NOTE,
            "status": "QUEUED",
        }})

    tool = _tool("propose_followup")
    result = await tool.run(
        _ctx(handler, bot_id="bot-123"),
        tool.args_model.model_validate({"at": AT, "note": NOTE}),
    )

    request = seen[0]
    assert request.method == "POST"
    assert request.url.path == "/api/v1/internal/bots/bot-123/followups"
    assert json.loads(request.content) == {"at": AT, "note": NOTE}
    assert request.headers["x-push-approval"] == approval_id_for("job-1", "call-1")
    assert request.headers["idempotency-key"] == idempotency_key("job-1", "call-1")
    assert result["status"] == "QUEUED"
    assert result["what_happens"] == "그 시각이 되면 Bot이 먼저 확인하고 이 대화에 글을 남겨요."


async def test_propose_followup_defaults_to_the_push_bot():
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(201, json={"data": {"id": "f1", "status": "QUEUED"}})

    tool = _tool("propose_followup")
    await tool.run(
        _ctx(handler),
        tool.args_model.model_validate({"at": AT, "note": NOTE}),
    )

    assert seen[0].url.path == "/api/v1/internal/bots/push/followups"


async def test_propose_followup_limit_returns_the_korean_notice():
    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(409, json={"error": {
            "code": "FOLLOWUP_LIMIT",
            "message": "too many scheduled checks",
            "details": {"reason": "PENDING", "limit": 5},
        }})

    tool = _tool("propose_followup")
    result = await tool.run(
        _ctx(handler),
        tool.args_model.model_validate({"at": AT, "note": NOTE}),
    )

    assert result == {
        "error": "FOLLOWUP_LIMIT",
        "text": "예약은 한 번에 5개, 하루에 10개까지 만들 수 있어요.",
    }
