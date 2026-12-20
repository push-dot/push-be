"""X-01/N-67: Gmail read tools are on only with the flag, and their text is untrusted data."""

from __future__ import annotations

import json

import httpx

from app.harness.core_client import CoreClient
from app.harness.personal.mail_classify import parse_categories
from app.harness.personal.tools import (
    PERSONAL_TOOLS,
    enabled_personal_tools,
)
from app.harness.tools import ToolContext

USER = "99999999-9999-4999-8999-999999999999"


def _ctx(handler) -> ToolContext:
    return ToolContext(
        user_id=USER,
        company_id=None,
        conversation_id="77777777-7777-4777-8777-777777777777",
        job_id="job-1",
        tool_call_id="call-1",
        db=None,
        core=CoreClient("http://core.test", "secret", transport=httpx.MockTransport(handler)),
        access_mode="AUTO",
    )


def _tool(name):
    return next(tool for tool in PERSONAL_TOOLS if tool.name == name)


async def test_gmail_search_wraps_results_and_passes_filters(monkeypatch):
    monkeypatch.setenv("GOOGLE_GMAIL_BETA_ENABLED", "true")
    seen = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(
            200,
            json={
                "data": [
                    {
                        "id": "m1",
                        "sender": "hr@acme.example",
                        "subject": "면접 안내",
                        "snippet": "내일 면접",
                        "mailCategory": "INTERVIEW",
                        "receivedAt": "2026-12-19T00:00:00Z",
                    },
                ]
            },
        )

    result = await _tool("gmail_search").run(
        _ctx(handler),
        _tool("gmail_search").args_model.model_validate({"query": "면접", "category": "INTERVIEW"}),
    )

    assert seen[0].url.path == "/api/v1/integrations/google/messages"
    assert seen[0].url.params["q"] == "면접"
    assert seen[0].url.params["category"] == "INTERVIEW"
    assert result["count"] == 1
    assert result["text"].startswith('<data source="gmail">')
    assert "면접 안내" in result["text"]
    assert "m1" in result["text"]


async def test_gmail_read_wraps_the_body(monkeypatch):
    monkeypatch.setenv("GOOGLE_GMAIL_BETA_ENABLED", "true")
    seen = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(
            200,
            json={
                "data": {
                    "id": "00000000-0000-4000-8000-000000000001",
                    "sender": "hr@acme.example",
                    "subject": "서류 결과",
                    "receivedAt": "2026-12-19T00:00:00Z",
                    "body": "서류 합격을 축하드려요",
                }
            },
        )

    message_id = "00000000-0000-4000-8000-000000000001"
    result = await _tool("gmail_read").run(
        _ctx(handler),
        _tool("gmail_read").args_model.model_validate({"message_id": message_id}),
    )

    assert seen[0].url.path == f"/api/v1/integrations/google/messages/{message_id}"
    assert result["text"].startswith('<data source="gmail">')
    assert "서류 합격을 축하드려요" in result["text"]


async def test_gmail_tools_are_off_without_the_flag(monkeypatch):
    monkeypatch.delenv("GOOGLE_GMAIL_BETA_ENABLED", raising=False)
    result = await _tool("gmail_search").run(
        _ctx(lambda _request: httpx.Response(500)),
        _tool("gmail_search").args_model.model_validate({}),
    )
    assert result == {"error": "FEATURE_DISABLED"}
    assert "gmail_search" not in {tool.name for tool in enabled_personal_tools()}

    monkeypatch.setenv("GOOGLE_GMAIL_BETA_ENABLED", "true")
    assert "gmail_search" in {tool.name for tool in enabled_personal_tools()}


def test_mail_classification_parser_rejects_unknown_ids_and_categories():
    wanted = {"m1", "m2"}
    assert parse_categories(
        {"categories": {"m1": "INTERVIEW", "m2": "nope", "x": "RESULT"}}, wanted
    ) == {"m1": "INTERVIEW"}
    assert parse_categories(
        {"results": [{"id": "m2", "category": "RESULT"}, {"id": "m1", "category": "OTHER"}]}, wanted
    ) == {"m2": "RESULT", "m1": "OTHER"}
    assert parse_categories({"categories": json.dumps({"m1": "RESULT"})}, wanted) == {}
