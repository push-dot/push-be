"""K-06/K-07/O-191: Drive, Notion and GitHub tools are flagged and wrap external text."""

from __future__ import annotations

import json
from types import SimpleNamespace

import httpx
import pytest

from app.harness.core_client import CoreClient
from app.harness.personal.tools import PERSONAL_TOOLS, enabled_personal_tools
from app.harness.tools import ToolContext

USER = "99999999-9999-4999-8999-999999999999"


def _tool(name):
    return next(tool for tool in PERSONAL_TOOLS if tool.name == name)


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


async def test_drive_and_notion_imports_wrap_text(monkeypatch):
    monkeypatch.setenv("GOOGLE_DRIVE_ENABLED", "true")
    monkeypatch.setenv("NOTION_ENABLED", "true")
    seen: list[tuple[str, dict]] = []

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content.decode() or "{}")
        seen.append((request.url.path, body))
        if request.url.path == "/api/v1/integrations/drive/import":
            return httpx.Response(
                200,
                json={
                    "data": {
                        "sourceId": "s1",
                        "title": "이력서",
                        "text": "원격 근무 경험",
                    }
                },
            )
        if request.url.path == "/api/v1/integrations/notion/import":
            return httpx.Response(
                200,
                json={
                    "data": {
                        "sourceId": "s2",
                        "title": "포트폴리오",
                        "text": "결제 시스템",
                    }
                },
            )
        return httpx.Response(404, json={"error": {"code": "NOT_FOUND"}})

    drive = _tool("drive_import_file")
    drive_out = await drive.run(
        _ctx(handler), drive.args_model.model_validate({"file_id": "file123"})
    )
    assert seen[0] == ("/api/v1/integrations/drive/import", {"fileId": "file123"})
    assert drive_out["text"].startswith('<data source="google_drive">')
    assert "원격 근무 경험" in drive_out["text"]

    notion = _tool("notion_import_page")
    notion_out = await notion.run(
        _ctx(handler), notion.args_model.model_validate({"page_id": "page-1234"})
    )
    assert seen[1] == ("/api/v1/integrations/notion/import", {"pageId": "page-1234"})
    assert notion_out["text"].startswith('<data source="notion">')
    assert "결제 시스템" in notion_out["text"]


async def test_drive_list_files_gives_plain_names(monkeypatch):
    monkeypatch.setenv("GOOGLE_DRIVE_ENABLED", "true")

    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.path == "/api/v1/integrations/drive"
        return httpx.Response(
            200,
            json={
                "data": {
                    "enabled": True,
                    "connected": True,
                    "needsReauth": False,
                    "files": [
                        {
                            "id": "file123",
                            "name": "이력서",
                            "mimeType": "text/plain",
                            "status": "READY",
                            "sourceId": "s1",
                            "pickedAt": "2026-12-22T00:00:00Z",
                        }
                    ],
                }
            },
        )

    tool = _tool("drive_list_files")
    result = await tool.run(_ctx(handler), tool.args_model.model_validate({}))
    assert result["connected"] is True
    assert result["needsReauth"] is False
    assert result["files"][0]["id"] == "file123"
    assert result["files"][0]["name"] == "이력서"
    assert result["files"][0]["mimeType"] == "text/plain"
    assert result["files"][0]["status"] == "READY"


@pytest.mark.parametrize("code", ["NOT_FOUND", "INTEGRATION_REQUIRED", "NEEDS_REAUTH"])
async def test_drive_import_surfaces_connection_errors(monkeypatch, code):
    monkeypatch.setenv("GOOGLE_DRIVE_ENABLED", "true")

    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(409, json={"error": {"code": code, "message": "no"}})

    drive = _tool("drive_import_file")
    result = await drive.run(
        _ctx(handler), drive.args_model.model_validate({"file_id": "file123"})
    )
    assert result == {"error": code}


async def test_github_tools_wrap_repository_text(monkeypatch):
    monkeypatch.setenv("GITHUB_READ_ENABLED", "true")

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/api/v1/integrations/github/repo-files":
            assert request.url.params["repo"] == "acme/repo"
            return httpx.Response(
                200,
                json={
                    "data": [
                        {"path": "README.md", "kind": "file"},
                    ]
                },
            )
        if request.url.path == "/api/v1/integrations/github/contents":
            assert request.url.params["path"] == "README.md"
            return httpx.Response(
                200,
                json={
                    "data": {
                        "path": "README.md",
                        "kind": "file",
                        "text": "hello",
                    }
                },
            )
        return httpx.Response(404, json={"error": {"code": "NOT_FOUND"}})

    files = _tool("github_list_files")
    files_out = await files.run(
        _ctx(handler), files.args_model.model_validate({"repo": "acme/repo"})
    )
    assert "README.md" in files_out["text"]

    read = _tool("github_read_file")
    read_out = await read.run(
        _ctx(handler),
        read.args_model.model_validate({"repo": "acme/repo", "path": "README.md"}),
    )
    assert read_out["text"].startswith('<data source="github">')
    assert "hello" in read_out["text"]


@pytest.mark.parametrize("code", ["NOTION_RECONNECT_REQUIRED", "NOT_CONNECTED"])
async def test_notion_import_surfaces_reconnect_errors(monkeypatch, code):
    monkeypatch.setenv("NOTION_ENABLED", "true")

    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(409, json={"error": {"code": code, "message": "no"}})

    notion = _tool("notion_import_page")
    result = await notion.run(
        _ctx(handler), notion.args_model.model_validate({"page_id": "page-1234"})
    )
    assert result == {"error": code}


async def test_external_service_tools_are_off_without_flags(monkeypatch):
    for flag in ("GOOGLE_DRIVE_ENABLED", "NOTION_ENABLED", "GITHUB_READ_ENABLED"):
        monkeypatch.delenv(flag, raising=False)
    drive = _tool("drive_import_file")
    assert await drive.run(
        _ctx(lambda _request: httpx.Response(500)),
        drive.args_model.model_validate({"file_id": "file123"}),
    ) == {"error": "FEATURE_DISABLED"}
    drive_list = _tool("drive_list_files")
    assert await drive_list.run(
        _ctx(lambda _request: httpx.Response(500)),
        drive_list.args_model.model_validate({}),
    ) == {"error": "FEATURE_DISABLED"}
    names = {tool.name for tool in enabled_personal_tools()}
    assert not {"drive_list_files", "drive_import_file", "notion_import_page", "github_read_file"} & names

    monkeypatch.setenv("GOOGLE_DRIVE_ENABLED", "true")
    monkeypatch.setenv("NOTION_ENABLED", "true")
    monkeypatch.setenv("GITHUB_READ_ENABLED", "true")
    names = {tool.name for tool in enabled_personal_tools()}
    assert {"drive_list_files", "drive_import_file", "notion_import_page", "github_read_file"} <= names


async def test_outside_sites_are_read_but_never_filled_in_or_submitted(monkeypatch):
    from app.harness.personal.prompt import fixed_prompt
    from app.harness.personal.site_tools import SITE_TOOLS

    site = {tool.name for tool in SITE_TOOLS}
    monkeypatch.delenv("BOT_SITE_ACTIONS_ENABLED", raising=False)
    assert site & {tool.name for tool in enabled_personal_tools()} == {
        "site_open", "site_close", "view_page"}
    assert "외부 사이트에 로그인하거나 입력하거나 제출할 수 없어요" in fixed_prompt()
    assert "fill_form" not in fixed_prompt()
    secrets = {"request_secure_input", "request_secret_use"}
    assert not secrets & {tool.name for tool in enabled_personal_tools()}
    assert "로그인 정보를 저장하는 기능은 아직 없어요" in fixed_prompt()
    assert "request_secure_input" not in fixed_prompt() and "보안 입력" not in fixed_prompt()
    assert "같은 민감한 값을 채팅으로 물어보지 않아요" in fixed_prompt()
    monkeypatch.setenv("BOT_SITE_ACTIONS_ENABLED", "true")
    assert site | secrets <= {tool.name for tool in enabled_personal_tools()}
    assert "request_secure_input" in fixed_prompt()
    assert "fill_form" in fixed_prompt()


async def test_tasks_and_suggestions_are_off_on_production(monkeypatch):
    from app.harness.personal.prompt import fixed_prompt

    tasks = {"list_tasks", "upsert_task", "suggest", "offer_check"}
    monkeypatch.delenv("APP_ENV", raising=False)
    monkeypatch.delenv("BOT_TASKS_ENABLED", raising=False)
    assert not tasks & {tool.name for tool in enabled_personal_tools()}
    assert "할 일 목록을 저장하거나" in fixed_prompt()
    monkeypatch.setenv("BOT_TASKS_ENABLED", "true")
    assert tasks <= {tool.name for tool in enabled_personal_tools()}
    assert "할 일 목록을 저장하거나" not in fixed_prompt()
    monkeypatch.delenv("BOT_TASKS_ENABLED")
    monkeypatch.setenv("APP_ENV", "development")
    assert tasks <= {tool.name for tool in enabled_personal_tools()}


async def test_the_bot_links_to_the_posting_when_applying_is_web_only(monkeypatch):
    from app.harness.personal.prompt import fixed_prompt
    from app.harness.personal.tools import APPLY_LINK

    posting = "21212121-2121-4121-8121-212121212121"
    monkeypatch.delenv("APPLY_ON_WEB_ONLY", raising=False)
    names = {tool.name for tool in enabled_personal_tools()}
    assert "apply_to_posting" in names and "apply_link" not in names
    monkeypatch.setenv("APPLY_ON_WEB_ONLY", "true")
    names = {tool.name for tool in enabled_personal_tools()}
    assert "apply_link" in names and "apply_to_posting" not in names
    assert "apply_link로 공고 링크를 받아" in fixed_prompt()
    result = await APPLY_LINK.run(None, APPLY_LINK.args_model.model_validate({"posting_id": posting}))
    assert result["link"] == f"https://push.devcyjoon.tech/postings/{posting}"
    monkeypatch.setenv("PERSONAL_WEB_ORIGIN", "https://personal.push.devcyjoon.tech/")
    result = await APPLY_LINK.run(None, APPLY_LINK.args_model.model_validate({"posting_id": posting}))
    link = f"https://personal.push.devcyjoon.tech/postings/{posting}"
    assert result == {"link": link, "message": f"웹에서 지원해 주세요. {link}"}


async def test_code_is_off_on_production_for_every_plan(monkeypatch):
    from app.harness.personal.code_session import OpenCodeSessionArgs, open_code_session

    monkeypatch.delenv("APP_ENV", raising=False)
    monkeypatch.delenv("CODE_ENABLED", raising=False)
    nothing = SimpleNamespace(db=None, user_id="", conversation_id="", job_id="")
    result = await open_code_session(nothing, OpenCodeSessionArgs())
    assert result["error"] == "CODE_UNAVAILABLE"


async def test_drive_list_files_names_nothing_without_the_agreement(monkeypatch):
    monkeypatch.setenv("GOOGLE_DRIVE_ENABLED", "true")

    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json={"data": {
            "connected": True, "needsReauth": False, "consentRequired": True,
            "files": [{"id": "file123", "name": "이력서", "mimeType": "text/plain", "status": "READY"}]}})

    tool = _tool("drive_list_files")
    result = await tool.run(_ctx(handler), tool.args_model.model_validate({}))
    assert result == {"error": "CONNECTION_CONSENT_REQUIRED"}


@pytest.mark.parametrize("name", ["drive_import_file", "notion_import_page"])
def test_a_file_the_user_picked_is_read_without_a_card_and_stays_outside_text(name):
    from langchain_core.messages import AIMessage, HumanMessage, ToolMessage

    from app.domain.access_mode import AccessMode
    from app.harness.policy import Decision, Exposure, Tier, decide
    from app.harness.write_gate import _exposure

    tool = _tool(name)
    assert {decide(mode, tool.tier, name) for mode in AccessMode} == {Decision.EXECUTE}
    state = {"messages": [
        HumanMessage("읽어 줘"),
        AIMessage("", tool_calls=[{"id": "c1", "name": name, "args": {}}]),
        ToolMessage("바깥 글", tool_call_id="c1")]}
    seen = _exposure(state, {name: tool})
    assert seen is Exposure.RUN
    # A write after it still asks.
    assert decide(AccessMode.AUTO, Tier.SAFE_WRITE, "remember", exposure=seen) is Decision.ASK


async def test_a_notion_page_the_user_did_not_pick_says_so(monkeypatch):
    monkeypatch.setenv("NOTION_ENABLED", "true")
    notion = _tool("notion_import_page")
    result = await notion.run(
        _ctx(lambda _request: httpx.Response(403, json={"error": {"code": "PAGE_NOT_SELECTED", "message": "no"}})),
        notion.args_model.model_validate({"page_id": "page-1234"}))
    assert result == {"error": "PAGE_NOT_SELECTED"}


async def test_the_picked_notion_pages_are_listed_with_the_id_the_import_takes(monkeypatch):
    monkeypatch.setenv("NOTION_ENABLED", "true")
    page = "01234567-89ab-cdef-0123-456789abcdef"
    seen = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append((request.method, request.url.path))
        return httpx.Response(200, json={"data": {"pageIds": [page], "pages": [{"id": page, "title": "등산 계획"}]}})

    tool = _tool("notion_list_pages")
    result = await tool.run(_ctx(handler), tool.args_model.model_validate({}))
    assert seen == [("GET", "/api/v1/integrations/notion/pages")]
    assert result["pages"][0]["id"] == page
    assert result["pages"][0]["title"] == "등산 계획"


@pytest.mark.parametrize("code", ["NOTION_RECONNECT_REQUIRED", "NOT_CONNECTED", "CONNECTION_CONSENT_REQUIRED"])
async def test_the_notion_list_says_why_it_cannot_answer(monkeypatch, code):
    monkeypatch.setenv("NOTION_ENABLED", "true")
    tool = _tool("notion_list_pages")
    result = await tool.run(
        _ctx(lambda _request: httpx.Response(409, json={"error": {"code": code, "message": "no"}})),
        tool.args_model.model_validate({}))
    assert result == {"error": code}
