from __future__ import annotations

import json
from datetime import UTC, datetime
from pathlib import Path

import httpx
import pytest
from langgraph.checkpoint.memory import MemorySaver
from langgraph.types import Command

from app.domain.services.conversation import ConversationService
from app.harness.approval import approval_id_for
from app.harness.core_client import CoreClient
from app.harness.graph import astream_harness, build_harness_graph
from app.harness.personal.google_tools import calendar_window, now_note
from app.harness.personal.tools import FLAG_TOOL_ENV, PERSONAL_TOOLS
from app.harness.policy import ALWAYS_ASK_TOOLS, Tier
from app.harness.registry import REGISTRY
from app.harness.router import select_harness
from app.harness.tools import HarnessSpec, ToolContext, to_structured_tool
from tests.fakes import ScriptedChat
from tests.stubs import FakeDB

_TIERS = {
    "search_postings": Tier.READ,
    "find_matching_postings": Tier.READ,
    "get_posting": Tier.READ,
    "list_bookmarks": Tier.READ,
    "list_applications": Tier.READ,
    "list_documents": Tier.READ,
    "get_document": Tier.READ,
    "list_offers": Tier.READ,
    "get_offer": Tier.READ,
    "list_calendar_events": Tier.READ,
    "get_my_profile": Tier.READ,
    "search_profiles": Tier.READ,
    "list_posts": Tier.READ,
    "get_fit_score": Tier.READ,
    "search_career_context": Tier.READ,
    "open_code_session": Tier.SAFE_WRITE,
    "read_page": Tier.EXTERNAL_READ,
    "read_sources": Tier.READ,
    "read_guide": Tier.READ,
    "recall_result": Tier.READ,
    "gmail_search": Tier.READ,
    "gmail_read": Tier.READ,
    "search_calendar_events": Tier.READ,
    "find_free_slots": Tier.READ,
    "watch_calendar": Tier.RISKY_WRITE,
    "propose_followup": Tier.RISKY_WRITE,
    "drive_list_files": Tier.READ,
    "drive_import_file": Tier.READ,
    "notion_list_pages": Tier.READ,
    "notion_import_page": Tier.READ,
    "github_list_files": Tier.READ,
    "github_read_file": Tier.READ,
    "request_secure_input": Tier.READ,
    "request_secret_use": Tier.READ,
    "site_open": Tier.SAFE_WRITE,
    "site_click": Tier.SAFE_WRITE,
    "site_type": Tier.SAFE_WRITE,
    "site_select": Tier.SAFE_WRITE,
    "site_upload": Tier.SAFE_WRITE,
    "site_submit": Tier.RISKY_WRITE,
    "site_fill_secret": Tier.SAFE_WRITE,
    "site_close": Tier.SAFE_WRITE,
    "bookmark_posting": Tier.SAFE_WRITE,
    "unbookmark_posting": Tier.SAFE_WRITE,
    "create_calendar_event": Tier.SAFE_WRITE,
    "create_google_event": Tier.RISKY_WRITE,
    "update_calendar_event": Tier.SAFE_WRITE,
    "update_application_stage": Tier.SAFE_WRITE,
    "edit_document": Tier.SAFE_WRITE,
    "start_document": Tier.SAFE_WRITE,
    "prepare_interview": Tier.SAFE_WRITE,
    "remember": Tier.SAFE_WRITE,
    "recall_memories": Tier.READ,
    "forget_memory": Tier.RISKY_WRITE,
    "read_memory_topic": Tier.READ,
    "write_memory_topic": Tier.SAFE_WRITE,
    "list_recent_outcomes": Tier.READ,
    "list_worker_notes": Tier.READ,
    "list_tasks": Tier.READ,
    "get_agenda": Tier.READ,
    "upsert_task": Tier.SAFE_WRITE,
    "suggest": Tier.READ,
    "offer_check": Tier.READ,
    "apply_to_posting": Tier.RISKY_WRITE,
    "accept_offer": Tier.RISKY_WRITE,
    "decline_offer": Tier.RISKY_WRITE,
    "send_offer_message": Tier.RISKY_WRITE,
    "send_offer": Tier.RISKY_WRITE,
    "create_post": Tier.RISKY_WRITE,
    "create_comment": Tier.RISKY_WRITE,
    "follow_user": Tier.RISKY_WRITE,
    "update_my_profile": Tier.RISKY_WRITE,
    "delete_calendar_event": Tier.RISKY_WRITE,
    "fill_form": Tier.SAFE_WRITE,
    "submit_form": Tier.RISKY_WRITE,
    "view_page": Tier.READ,
    "request_live_view": Tier.READ,
}

_PYTHON = {
    "request_secure_input",
    "request_secret_use",
    "read_sources",
    "read_page",
    "read_guide",
    "recall_result",
    "list_documents",
    "get_document",
    "edit_document",
    "list_applications",
    "update_application_stage",
    "get_fit_score",
    "prepare_interview",
    "remember",
    "recall_memories",
    "forget_memory",
    "read_memory_topic",
    "write_memory_topic",
    "list_recent_outcomes",
    "list_worker_notes",
    "list_tasks",
    "upsert_task",
    "suggest",
    "offer_check",
    "search_career_context",
    "start_document",
    "find_matching_postings",
    "search_postings",
    "open_code_session",
    "site_open",
    "site_click",
    "site_type",
    "site_select",
    "site_upload",
    "site_submit",
    "site_fill_secret",
    "site_close",
    "fill_form",
    "submit_form",
    "view_page",
    "request_live_view",
}

P = "11111111-1111-4111-8111-111111111111"
O = "44444444-4444-4444-8444-444444444444"
E = "55555555-5555-4555-8555-555555555555"
T = "66666666-6666-4666-8666-666666666666"
U = "33333333-3333-4333-8333-333333333333"

_CORE = {
    "get_posting": ({"posting_id": P}, ("GET", f"/api/v1/postings/{P}")),
    "list_bookmarks": ({}, ("GET", "/api/v1/me/bookmarks")),
    "bookmark_posting": ({"posting_id": P}, ("POST", f"/api/v1/postings/{P}/bookmark")),
    "unbookmark_posting": ({"posting_id": P}, ("DELETE", f"/api/v1/postings/{P}/bookmark")),
    "apply_to_posting": ({"posting_id": P}, ("POST", f"/api/v1/postings/{P}/apply")),
    "list_offers": ({}, ("GET", "/api/v1/me/offers")),
    "get_offer": ({"offer_id": O}, ("GET", f"/api/v1/me/offers/{O}")),
    "accept_offer": ({"offer_id": O}, ("POST", f"/api/v1/me/offers/{O}/accept")),
    "decline_offer": ({"offer_id": O}, ("POST", f"/api/v1/me/offers/{O}/decline")),
    "send_offer_message": ({"offer_id": O, "body": "hi"}, ("POST", f"/api/v1/me/offers/{O}/messages")),
    "send_offer": ({"profile_id": U, "message": "커피챗 하실래요?"}, ("POST", f"/api/v1/profiles/{U}/offer")),
    "list_calendar_events": ({}, ("GET", "/api/v1/calendar/events?from=")),
    "create_calendar_event": ({"type": "INTERVIEW", "title": "면접", "starts_at": "2026-10-23T01:00:00Z", "ends_at": "2026-10-23T02:00:00Z"}, ("POST", "/api/v1/calendar/events")),
    "create_google_event": (
        {"title": "면접", "starts_at": "2026-10-23T01:00:00Z", "ends_at": "2026-10-23T02:00:00Z"},
        ("POST", "/api/v1/integrations/google/events"),
    ),
    "update_calendar_event": ({"event_id": E, "title": "면접"}, ("PATCH", f"/api/v1/calendar/events/{E}")),
    "delete_calendar_event": ({"event_id": E}, ("DELETE", f"/api/v1/calendar/events/{E}")),
    "list_posts": ({}, ("GET", "/api/v1/posts")),
    "create_post": ({"category": "dev", "title": "t", "body": "hello"}, ("POST", "/api/v1/posts")),
    "create_comment": ({"post_id": T, "body": "hi"}, ("POST", f"/api/v1/posts/{T}/comments")),
    "follow_user": ({"user_id": U}, ("POST", f"/api/v1/users/{U}/follow")),
    "get_agenda": ({}, ("GET", "/api/v1/me/agenda")),
    "get_my_profile": ({}, ("GET", "/api/v1/me/profile")),
    "search_profiles": ({"q": "이하은"}, ("GET", "/api/v1/profiles")),
    "update_my_profile": ({"display_name": "김"}, ("PATCH", "/api/v1/me/profile")),
    "propose_followup": (
        {"at": "2026-10-23T01:00:00Z", "note": "다음 단계를 확인해요"},
        ("POST", "/api/v1/internal/bots/push/followups")),
}

_WRITES = {"POST", "PATCH", "DELETE"}


class _RevisionDb:
    def q(self):
        return self

    async def fetchrow(self, *_args):
        return {"revision": 1}


def test_personal_tool_tiers():
    tools = {tool.name: tool.tier for tool in PERSONAL_TOOLS}
    assert tools == _TIERS


def test_apply_tool_description_names_the_attachment_args():
    tool = next(tool for tool in REGISTRY["personal"].tools if tool.name == "apply_to_posting")
    description = to_structured_tool(tool).description
    assert "document_ids" in description
    assert "source_ids" in description


@pytest.mark.parametrize("name", sorted(_CORE))
async def test_core_tool_paths(name):
    args, expected = _CORE[name]
    seen = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json={"data": {}})

    core = CoreClient("http://core.test", "secret", httpx.MockTransport(handler))
    tool = next(tool for tool in PERSONAL_TOOLS if tool.name == name)
    ctx = ToolContext(
        user_id="user-1",
        company_id=None,
        conversation_id="conv-1",
        job_id="job-1",
        tool_call_id="call-1",
        db=_RevisionDb(),
        core=core,
    )
    await tool.run(ctx, tool.args_model.model_validate(args))
    if name == "list_calendar_events":
        assert seen[0].method == expected[0]
        assert str(seen[0].url).startswith(f"http://core.test{expected[1]}")
    else:
        assert (seen[0].method, seen[0].url.path) == expected
    if name == "list_offers":
        assert seen[0].url.params["box"] == "received"
    assert seen[0].headers.get("x-push-approval") == (
        approval_id_for("job-1", "call-1") if name in ALWAYS_ASK_TOOLS else None)
    if expected[0] in _WRITES:
        assert seen[0].headers["idempotency-key"]
    if seen[0].content:
        assert set(json.loads(seen[0].content)) <= _CORE_FIELDS


async def test_get_agenda_keeps_only_what_the_answer_needs():
    page = {"counts": {"needsMe": 1, "inProgress": 0, "doneToday": 2}, "sections": [
        {"section": "needs_me", "nextCursor": None, "items": [
            {"source": "task", "id": "t-1", "title": "자소서 고치기", "section": "needs_me",
             "task": {"id": "t-1", "dueAt": "2099-12-23T00:00:00Z"}},
            {"source": "suggestion", "id": "s-1", "title": "마감 임박", "suggestion": {}}]},
        {"section": "in_progress", "items": []}]}
    core = CoreClient("http://core.test", "secret", httpx.MockTransport(
        lambda _request: httpx.Response(200, json={"data": page})))
    tool = next(tool for tool in PERSONAL_TOOLS if tool.name == "get_agenda")
    ctx = ToolContext(user_id="user-1", company_id=None, conversation_id="conv-1",
                      job_id="job-1", tool_call_id="call-1", db=None, core=core)
    assert await tool.run(ctx, tool.args_model()) == {
        "counts": page["counts"],
        "needs_me": [
            {"title": "자소서 고치기", "kind": "task", "due_at": "2099-12-23T00:00:00Z",
             "due_text": "2099년 12월 23일 오전 9시까지"},
            {"title": "마감 임박", "kind": "suggestion"}],
        "in_progress": []}


def test_now_note_gives_kst_date_weekday_and_time():
    now = datetime(2026, 12, 17, 6, 15, tzinfo=UTC)
    assert now_note(now) == (
        "지금은 2026년 12월 17일 목요일 15:15, 한국 시간(Asia/Seoul)이에요. "
        "오늘·이번 주·내일 같은 말은 이 날짜로 계산해요. 이번 주는 2026-12-14(월)부터예요. "
        '답에 날짜를 쓸 때는 "내일까지", "12월 26일까지"처럼 말하듯 쓰고, '
        "사용자가 말하지 않은 시각과 KST 같은 표기는 쓰지 않아요. "
        "도구 결과에 due_text가 있으면 그 말을 써요.")


def test_now_note_rolls_the_date_over_at_kst_midnight():
    now = datetime(2026, 12, 17, 15, 30, tzinfo=UTC)
    assert "12월 18일 금요일" in now_note(now)


def test_calendar_window_starts_on_the_same_monday_as_the_note():
    now = datetime(2026, 12, 17, 6, 15, tzinfo=UTC)
    assert calendar_window(None, None, now)[0] == "2026-12-14T00:00:00+09:00"


def test_calendar_window_defaults_to_this_week_monday_kst():
    now = datetime(2026, 12, 17, 4, 0, tzinfo=UTC)
    assert calendar_window(None, None, now) == (
        "2026-12-14T00:00:00+09:00", "2026-12-28T00:00:00+09:00")


def test_calendar_window_uses_given_start_and_end():
    now = datetime(2026, 12, 17, 4, 0, tzinfo=UTC)
    assert calendar_window("2026-12-20T09:00:00+09:00", "2026-12-21T09:00:00+09:00", now) == (
        "2026-12-20T09:00:00+09:00", "2026-12-21T09:00:00+09:00")


def test_calendar_window_end_before_start_moves_to_next_day():
    now = datetime(2026, 12, 17, 4, 0, tzinfo=UTC)
    assert calendar_window("2026-12-20T09:00:00+09:00", "2026-12-19T09:00:00+09:00", now) == (
        "2026-12-20T09:00:00+09:00", "2026-12-21T09:00:00+09:00")


def test_calendar_window_bad_start_falls_back_to_default():
    now = datetime(2026, 12, 17, 4, 0, tzinfo=UTC)
    assert calendar_window("abc", None, now) == (
        "2026-12-14T00:00:00+09:00", "2026-12-28T00:00:00+09:00")


def test_calendar_window_naive_start_reads_as_kst():
    now = datetime(2026, 12, 17, 4, 0, tzinfo=UTC)
    assert calendar_window("2026-12-14", None, now) == (
        "2026-12-14T00:00:00+09:00", "2026-12-28T00:00:00+09:00")


def test_calendar_window_naive_start_mixes_with_aware_end():
    now = datetime(2026, 12, 17, 4, 0, tzinfo=UTC)
    assert calendar_window("2026-12-14T00:00:00", "2026-12-20T00:00:00+09:00", now) == (
        "2026-12-14T00:00:00+09:00", "2026-12-20T00:00:00+09:00")


def _search_postings_tool(handler):
    tool = next(tool for tool in REGISTRY["personal"].tools if tool.name == "search_postings")
    core = CoreClient("http://core.test", "secret", httpx.MockTransport(handler))
    ctx = ToolContext(user_id="user-1", company_id=None, conversation_id="conv-1",
                      job_id="job-1", tool_call_id="call-1", db=None, core=core)
    return tool, ctx


async def test_search_postings_retries_word_by_word_when_the_phrase_finds_nothing():
    a = {"id": "a", "title": "백엔드 엔지니어 (Kotlin)"}
    b = {"id": "b", "title": "프론트엔드 개발자"}
    seen = []

    def handler(request: httpx.Request) -> httpx.Response:
        q = request.url.params.get("q")
        seen.append(q)
        found = {"백엔드 개발자": [], "백엔드": [a], "개발자": [b, a]}[q]
        return httpx.Response(200, json={"data": found})

    tool, ctx = _search_postings_tool(handler)
    result = await tool.run(ctx, tool.args_model.model_validate({"q": "백엔드 개발자"}))
    assert result["data"] == [a, b]
    assert result["note"] == "'백엔드 개발자' 전체로는 없어서 단어마다 찾았어요."
    assert seen == ["백엔드 개발자", "백엔드", "개발자"]


async def test_search_postings_single_word_returns_the_first_result_unchanged():
    a = {"id": "a", "title": "백엔드 엔지니어 (Kotlin)"}
    seen = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request.url.params.get("q"))
        return httpx.Response(200, json={"data": [a]})

    tool, ctx = _search_postings_tool(handler)
    result = await tool.run(ctx, tool.args_model.model_validate({"q": "백엔드"}))
    assert result == {"data": [a]}
    assert seen == ["백엔드"]


async def test_search_postings_phrase_hit_uses_one_call():
    a = {"id": "a", "title": "백엔드 개발자"}
    seen = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request.url.params.get("q"))
        return httpx.Response(200, json={"data": [a]})

    tool, ctx = _search_postings_tool(handler)
    result = await tool.run(ctx, tool.args_model.model_validate({"q": "백엔드 개발자"}))
    assert result == {"data": [a]}
    assert seen == ["백엔드 개발자"]


_CORE_FIELDS = {
    "type", "title", "startsAt", "endsAt", "expectedRevision", "body", "category", "displayName", "headline",
    "message", "documentIds", "sourceIds", "at", "note"}


async def test_calendar_and_profile_bodies_use_core_names():
    seen = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(json.loads(request.content))
        return httpx.Response(200, json={"data": {}})

    core = CoreClient("http://core.test", "secret", httpx.MockTransport(handler))
    ctx = ToolContext(user_id="user-1", company_id=None, conversation_id="conv-1",
                      job_id="job-1", tool_call_id="call-1", db=_RevisionDb(), core=core)
    tools = {tool.name: tool for tool in REGISTRY["personal"].tools}
    await tools["update_calendar_event"].run(ctx, tools["update_calendar_event"].args_model.model_validate(
        {"event_id": E, "starts_at": "2026-10-23T01:00:00Z"}))
    await tools["update_my_profile"].run(ctx, tools["update_my_profile"].args_model.model_validate(
        {"display_name": "김"}))
    assert seen == [{"startsAt": "2026-10-23T01:00:00Z", "expectedRevision": 1}, {"displayName": "김"}]


async def test_core_ids_cannot_rewrite_the_path():
    seen = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json={"data": {}})

    tool = next(tool for tool in REGISTRY["personal"].tools if tool.name == "bookmark_posting")
    graph = build_harness_graph(
        HarnessSpec(id="personal", prompt="p", tools=[tool]),
        MemorySaver(),
        model=ScriptedChat([{"tool_calls": [{
            "name": "bookmark_posting",
            "id": "c1",
            "type": "tool_call",
            "args": {"posting_id": f"../../me/offers/{O}/accept?x="},
        }]}, {"content": "done"}]),
        db=None,
        core=CoreClient("http://core.test", "secret", httpx.MockTransport(handler)),
    )
    async for _event in astream_harness(graph, {
        "messages": [{"role": "user", "content": "저장"}],
        "user_id": "user-1",
        "conversation_id": "conv-1",
        "job_id": "job-1",
        "access_mode": "AUTO",
    }, {"configurable": {"thread_id": "conv-1"}}):
        pass
    assert seen == []
    state = await graph.aget_state({"configurable": {"thread_id": "conv-1"}})
    assert '"INVALID_ARGS"' in state.values["messages"][-2].content


def test_core_paths_cover_non_python_tools():
    names = {tool.name for tool in REGISTRY["personal"].tools}
    assert set(_CORE) - set(FLAG_TOOL_ENV) == names - _PYTHON


def test_router():
    assert set(REGISTRY) == {"personal", "employer"}
    assert select_harness({}).id == "personal"
    assert select_harness({"company_id": "co-1"}).id == "employer"
    assert select_harness({"resume_state": {"status": "active"}}).id == "personal"
    assert select_harness({
        "company_id": "co-1",
        "resume_state": {"status": "active"},
    }).id == "employer"
    assert select_harness({"resume_state": {"status": "done"}}).id == "personal"


def test_message_without_a_flag_routes_through_the_harness(monkeypatch):
    monkeypatch.delenv("AI_HARNESS", raising=False)
    svc = ConversationService(FakeDB(), None, MemorySaver())
    names = set(svc.graph.get_graph().nodes)
    assert {"agent", "tools"} <= names
    assert "resolve_context" not in names


class _Approvals:
    def __init__(self):
        self.rows = {}
        self.calls = []

    def q(self):
        return self

    async def fetchrow(self, sql, *args):
        self.calls.append((sql, args))
        return self.rows.get(str(args[0]))

    async def fetchval(self, sql, *args):
        return args[0]

    async def execute(self, sql, *args):
        self.calls.append((sql, args))
        self.rows[str(args[0])] = {"id": args[0]}
        return "INSERT 1"


def _edit_graph(mode: str, db, core=None, args=None):
    tool = next(tool for tool in REGISTRY["personal"].tools if tool.name == "edit_document")
    model = ScriptedChat([{
        "tool_calls": [{
            "name": "edit_document",
            "id": "c1",
            "type": "tool_call",
            "args": args or {"document_id": DOC_ID, "before": "이전", "after": "이후"},
        }],
    }, {"content": "done"}])
    return build_harness_graph(
        type(REGISTRY["personal"])(
            id="personal",
            prompt="p",
            tools=[tool],
        ),
        MemorySaver(),
        model=model,
        db=db,
        core=core or CoreClient("http://core.test", "secret"),
    )


async def _events(graph, mode: str):
    out = []
    async for event in astream_harness(
        graph,
        {
            "messages": [{"role": "user", "content": "고쳐줘"}],
            "user_id": EDIT_USER,
            "conversation_id": "conv-1",
            "job_id": "job-1",
            "access_mode": mode,
        },
        {"configurable": {"thread_id": "conv-1"}},
    ):
        out.append(event)
    return out


async def test_edit_document_always_ask_is_document_edit():
    db = _Approvals()
    events = await _events(_edit_graph("ALWAYS_ASK", db), "ALWAYS_ASK")
    approvals = [event for event in events if event.get("type") == "approval"]
    assert approvals[0]["kind"] == "DOCUMENT_EDIT"
    assert approvals[0]["options"] == [
        {"id": "apply", "label": "적용"},
        {"id": "skip", "label": "그대로 두기"},
    ]
    assert not any(event.get("kind") == "TOOL_ACTION" for event in events)
    assert events[-1] == {"type": "done", "awaiting": "approval"}


async def test_edit_document_without_a_change_shows_no_card():
    db = _Approvals()
    events = await _events(_edit_graph("ALWAYS_ASK", db, args={"document_id": DOC_ID}), "ALWAYS_ASK")
    assert not any(event.get("type") == "approval" for event in events)
    assert not any(event.get("awaiting") for event in events)


EDIT_USER = "99999999-9999-4999-8999-999999999999"
DOC_ID = "12121212-1212-4212-8212-121212121212"
COPY_ID = "78787878-7878-4787-8787-787878787878"
POSTING_ID = "34343434-3434-4343-8343-343434343434"
JOB_ID = "56565656-5656-4565-8565-565656565656"


class _CoreEdits:
    """Stands in for core's POST /documents/{id}/edits."""

    def __init__(self, error: str | None = None, document_id: str = DOC_ID):
        self.requests = []
        self.error = error
        self.document_id = document_id

    def handler(self, request):
        self.requests.append(request)
        if self.error:
            return httpx.Response(409, json={"error": {"code": self.error, "message": "resource was modified"}})
        return httpx.Response(
            200, json={"data": {"document": {"id": self.document_id}, "version": {"id": "v2"}}})

    def client(self):
        return CoreClient("http://core.test", "secret", httpx.MockTransport(self.handler))


async def test_edit_document_auto_applies_the_edit_through_core():
    core = _CoreEdits()
    events = await _events(_edit_graph("AUTO", _Approvals(), core.client()), "AUTO")
    diffs = [event for event in events if event.get("type") == "diff"]
    assert diffs[0]["documentId"] == DOC_ID
    request = core.requests[0]
    assert request.method == "POST"
    assert request.url.path == f"/api/v1/documents/{DOC_ID}/edits"
    assert request.headers["x-push-act-as"] == EDIT_USER
    assert request.headers["Idempotency-Key"]
    assert json.loads(request.content)["hunks"] == [
        {"line": None, "sign": "-", "text": "이전"}, {"line": None, "sign": "+", "text": "이후"}]
    assert not any(event.get("type") == "approval" for event in events)


async def test_edit_document_for_a_posting_edits_the_copy():
    core = _CoreEdits(document_id=COPY_ID)
    events = await _events(_edit_graph("AUTO", _Approvals(), core.client(), args={
        "document_id": DOC_ID, "before": "이전", "after": "이후", "posting_id": POSTING_ID,
    }), "AUTO")
    body = json.loads(core.requests[0].content)
    assert body["postingId"] == POSTING_ID
    assert "jobId" not in body
    assert body["hunks"] == [
        {"line": None, "sign": "-", "text": "이전"}, {"line": None, "sign": "+", "text": "이후"}]
    tool = next(
        event for event in events
        if event.get("type") == "tool" and event.get("name") == "edit_document"
        and event.get("state") == "ok"
    )
    assert "result" not in tool


async def test_edit_document_without_a_posting_keeps_the_core_body_unchanged():
    core = _CoreEdits()
    events = await _events(_edit_graph("AUTO", _Approvals(), core.client()), "AUTO")
    body = json.loads(core.requests[0].content)
    assert "postingId" not in body
    assert "jobId" not in body
    tool = next(
        event for event in events
        if event.get("type") == "tool" and event.get("name") == "edit_document"
        and event.get("state") == "ok"
    )
    assert "result" not in tool


async def test_edit_document_with_both_posting_and_job_is_rejected():
    core = _CoreEdits()
    events = await _events(_edit_graph("AUTO", _Approvals(), core.client(), args={
        "document_id": DOC_ID, "before": "이전", "after": "이후",
        "posting_id": POSTING_ID, "job_id": JOB_ID,
    }), "AUTO")
    tool = next(event for event in events if event.get("type") == "tool" and event.get("result"))
    assert tool["result"] == {"error": "ONE_POSTING_ONLY"}
    assert core.requests == []


def test_prompt_sends_posting_edits_to_the_copy():
    prompt = (
        Path(__file__).resolve().parents[1] / "src/app/harness/personal/prompt.md"
    ).read_text()
    assert "공고용 사본을 document_ids로 넣어요" in prompt


def test_prompt_says_card_failed_only_when_the_tool_failed():
    prompt = (
        Path(__file__).resolve().parents[1] / "src/app/harness/personal/prompt.md"
    ).read_text()
    assert "도구를 부르지 않았으면 카드가 열리지 않았다고 말하지 않아요" in prompt


def test_prompt_forbids_repeats_and_self_apology():
    prompt = (
        Path(__file__).resolve().parents[1] / "src/app/harness/personal/prompt.md"
    ).read_text()
    assert "같은 뜻을 두 문장으로 되풀이하지 않아요" in prompt
    assert "바로잡을 때 사과하거나" in prompt


async def test_edit_document_conflict_is_a_tool_error():
    core = _CoreEdits(error="REVISION_CONFLICT")
    events = await _events(_edit_graph("BYPASS", _Approvals(), core.client()), "BYPASS")
    tool = next(event for event in events if event.get("type") == "tool" and event.get("result"))
    assert tool["result"] == {"error": "REVISION_CONFLICT"}
    assert not any(event.get("type") == "diff" for event in events)


async def test_edit_document_always_ask_applies_after_approve():
    core = _CoreEdits()
    graph = _edit_graph("ALWAYS_ASK", _Approvals(), core.client())
    await _events(graph, "ALWAYS_ASK")
    assert core.requests == []
    async for _event in astream_harness(
            graph, Command(resume={"option_id": "apply"}), {"configurable": {"thread_id": "conv-1"}}):
        pass
    assert len(core.requests) == 1


class _ResumeDB:
    def __init__(self):
        self.calls = []

    def q(self):
        return self

    async def fetchrow(self, sql, *args):
        return None

    async def fetchval(self, sql, *args):
        return args[0]

    async def execute(self, sql, *args):
        self.calls.append((sql, args))
        return "UPDATE 1"


async def test_start_document_marks_resume_active():
    tool = next(tool for tool in REGISTRY["personal"].tools if tool.name == "start_document")
    db = _ResumeDB()
    ctx = ToolContext(
        user_id="user-1",
        company_id=None,
        conversation_id="conv-1",
        job_id="job-1",
        tool_call_id="call-1",
        db=db,
        core=CoreClient("http://core.test", "secret"),
    )
    result = await tool.run(ctx, tool.args_model.model_validate({}))
    assert isinstance(result, Command)
    assert result.goto == "resume_flow"
    assert result.update["resume"]["status"] == "active"
    assert result.update["resume"]["phase"] == "mode_select"
    [update] = [call for call in db.calls if "resume_state" in call[0]]
    assert update[1][0] == "conv-1"


_PHASES = (
    "mode_select", "intake", "analyze", "strategy", "review",
)
_JOB = "job-1"


def _flow_config(conversation_id: str) -> dict:
    return {"configurable": {"thread_id": conversation_id}}


def _flow_graph(saver, model, db):
    tool = next(tool for tool in REGISTRY["personal"].tools if tool.name == "start_document")
    return build_harness_graph(
        HarnessSpec(id="personal", prompt="p", tools=[tool]),
        saver,
        model=model,
        db=db,
        core=CoreClient("http://core.test", "secret"),
    )


def _flow_input(conversation_id: str, phase: str | None = None) -> dict:
    payload = {
        "messages": [{"role": "user", "content": "서류 써줘"}],
        "user_id": "88888888-8888-4888-8888-888888888888",
        "conversation_id": conversation_id,
        "job_id": _JOB,
        "access_mode": "AUTO",
    }
    if phase is not None:
        payload["resume"] = {
            "status": "active",
            "phase": phase,
            "conversation_id": conversation_id,
            "user_id": "88888888-8888-4888-8888-888888888888",
            "job_id": _JOB,
            "access_mode": "ALWAYS_ASK",
        }
    return payload


async def _drain(graph, payload, config) -> list:
    events = []
    async for event in astream_harness(graph, payload, config):
        events.append(event)
    return events


def _gate(snapshot) -> dict:
    for task in snapshot.tasks:
        for item in task.interrupts:
            if isinstance(item.value, dict):
                return item.value
    return {}


async def test_start_document_enters_resume_subgraph_and_interrupts_at_mode_gate():
    saver = MemorySaver()
    db = _ResumeDB()
    graph = _flow_graph(saver, ScriptedChat([{
        "tool_calls": [{
            "name": "start_document",
            "id": "c1",
            "type": "tool_call",
            "args": {},
        }],
    }]), db)
    config = _flow_config("conv-1")
    events = await _drain(graph, _flow_input("conv-1"), config)
    state = await graph.aget_state(config)
    assert state.next == ("resume_flow",)
    assert state.config["configurable"]["thread_id"] == "conv-1"
    assert "conv-1:resume" not in saver.storage
    assert state.values["job_id"] == _JOB
    assert state.values["resume"]["status"] == "active"
    assert state.values["resume"]["phase"] == "mode_select"
    assert _gate(state)["gate"] == "mode_select"
    assert any(event.get("gate") == "mode_select" for event in events)
    assert any("resume_state" in sql for sql, _args in db.calls)


async def test_paused_gate_survives_worker_restart_and_resumes_on_conversation_thread():
    saver = MemorySaver()
    db = _ResumeDB()
    graph = _flow_graph(saver, ScriptedChat([{
        "tool_calls": [{
            "name": "start_document",
            "id": "c1",
            "type": "tool_call",
            "args": {},
        }],
    }]), db)
    config = _flow_config("conv-1")
    await _drain(graph, _flow_input("conv-1"), config)
    paused = await graph.aget_state(config)
    assert paused.next == ("resume_flow",)
    assert _gate(paused)["gate"] == "mode_select"

    restarted = _flow_graph(saver, ScriptedChat([]), db)
    again = await restarted.aget_state(config)
    assert again.next == ("resume_flow",)
    assert again.config["configurable"]["thread_id"] == "conv-1"
    assert _gate(again)["gate"] == "mode_select"

    await _drain(restarted, Command(resume={"option_id": "resume_based"}), config)
    moved = await restarted.aget_state(config)
    assert moved.config["configurable"]["thread_id"] == "conv-1"
    assert "conv-1:resume" not in saver.storage
    assert moved.next == ("resume_flow",)
    assert moved.values["resume"]["phase"] == "intake"
    assert moved.values["resume"]["status"] == "active"
    assert _gate(moved)["gate"] == "output_targets"
    assert moved.values["job_id"] == _JOB


@pytest.mark.parametrize("phase", _PHASES)
async def test_cancel_returns_to_agent_same_thread(phase):
    conversation_id = f"conv-{phase}"
    saver = MemorySaver()
    graph = _flow_graph(saver, ScriptedChat([{"content": "다른 걸 도와드릴까요?"}]), None)
    config = _flow_config(conversation_id)
    await _drain(graph, _flow_input(conversation_id, phase), config)
    paused = await graph.aget_state(config)
    assert paused.next == ("resume_flow",)
    assert _gate(paused)["gate"] == ("output_targets" if phase == "intake" else phase)

    events = await _drain(graph, Command(resume={"option_id": "cancel"}), config)
    done = await graph.aget_state(config)
    assert done.next == ()
    assert done.config["configurable"]["thread_id"] == conversation_id
    assert "conv-1:resume" not in saver.storage
    assert done.values["resume"]["status"] == "cancelled"
    assert done.values["resume"]["phase"] == phase
    assert done.values["job_id"] == _JOB
    assert any(event.get("token") == "다른 걸 도와드릴까요?" for event in events)
    assert any(
        getattr(message, "content", "") == "서류 작성을 그만뒀어요."
        for message in done.values["messages"]
    )


@pytest.mark.parametrize("text", ["그만둘게요", "취소할게요", "중단할게요"])
async def test_cancel_text_returns_to_agent_same_thread(text):
    saver = MemorySaver()
    graph = _flow_graph(saver, ScriptedChat([{"content": "다른 걸 도와드릴까요?"}]), None)
    config = _flow_config("conv-text")
    await _drain(graph, _flow_input("conv-text", "strategy"), config)
    events = await _drain(graph, Command(resume={"text": text}), config)
    done = await graph.aget_state(config)
    assert done.next == ()
    assert done.values["resume"]["status"] == "cancelled"
    assert any(event.get("token") == "다른 걸 도와드릴까요?" for event in events)


async def test_a_finished_flow_ends_the_turn_without_another_agent_call():
    # An agent turn after the flow saw only the old request and redid it or denied the result.
    model = ScriptedChat([{"content": "아직 아무것도 만들지 않았어요.", "tool_calls": [
        {"name": "start_document", "args": {}, "id": "again"}]}])
    graph = _flow_graph(MemorySaver(), model, None)
    config = _flow_config("conv-done")
    events = await _drain(graph, _flow_input("conv-done", "present"), config)
    done = await graph.aget_state(config)
    assert done.next == ()
    assert done.values["resume"]["status"] == "done"
    assert not any(event.get("type") == "choice" and not event.get("auto") for event in events)
    assert model.seen == []
    assert not any(event.get("token") == "아직 아무것도 만들지 않았어요." for event in events)
    last = done.values["messages"][-1]
    # The flow's own closing line is what the user saw, so it is what the transcript keeps.
    assert last.type == "ai" and last.content == "결과를 정리했어요."


async def test_ainvoke_into_active_resume_reaches_the_gate_without_a_stream(monkeypatch):
    def missing_writer():
        raise RuntimeError("Called get_stream_writer outside of a runnable context")

    monkeypatch.setattr("app.harness.graph.get_stream_writer", missing_writer)
    graph = _flow_graph(MemorySaver(), ScriptedChat([{"content": "ok"}]), None)
    config = _flow_config("conv-invoke")
    result = await graph.ainvoke(_flow_input("conv-invoke", "mode_select"), config)
    assert result["__interrupt__"][0].value["gate"] == "mode_select"
    state = await graph.aget_state(config)
    assert state.next == ("resume_flow",)
    assert state.config["configurable"]["thread_id"] == "conv-invoke"


async def test_edit_document_id_cannot_rewrite_the_path():
    # Prompt injection: a SAFE_WRITE edit must not be steered onto a RISKY_WRITE route.
    seen = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json={"data": {}})

    tool = next(tool for tool in REGISTRY["personal"].tools if tool.name == "edit_document")
    graph = build_harness_graph(
        HarnessSpec(id="personal", prompt="p", tools=[tool]),
        MemorySaver(),
        model=ScriptedChat([{"tool_calls": [{
            "name": "edit_document",
            "id": "c1",
            "type": "tool_call",
            "args": {"document_id": f"x/../../postings/{O}/apply?", "after": "hi"},
        }]}, {"content": "done"}]),
        db=None,
        core=CoreClient("http://core.test", "secret", httpx.MockTransport(handler)),
    )
    async for _event in astream_harness(graph, {
        "messages": [{"role": "user", "content": "고쳐"}],
        "user_id": "user-1",
        "conversation_id": "conv-1",
        "job_id": "job-1",
        "access_mode": "AUTO",
    }, {"configurable": {"thread_id": "conv-1"}}):
        pass
    assert seen == []
    state = await graph.aget_state({"configurable": {"thread_id": "conv-1"}})
    assert '"INVALID_ARGS"' in state.values["messages"][-2].content


async def test_edit_document_approval_previews_the_diff():
    events = await _events(_edit_graph("ALWAYS_ASK", _Approvals()), "ALWAYS_ASK")
    approval = next(event for event in events if event.get("type") == "approval")
    assert approval["hunks"] == [
        {"line": None, "sign": "-", "text": "이전"},
        {"line": None, "sign": "+", "text": "이후"},
    ]
    assert not any(event.get("type") == "diff" for event in events)


async def test_profile_change_id_is_the_run_key_and_reaches_the_tool_line():
    """core keeps the replaced values under the Idempotency-Key and answers changeId; the tool line carries it, so a reopened chat can offer 되돌리기."""
    from app.harness.core_client import idempotency_key

    seen = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request.headers["idempotency-key"])
        return httpx.Response(200, json={"data": {"headline": "시니어", "changeId": seen[0]}})

    core = CoreClient("http://core.test", "secret", httpx.MockTransport(handler))
    ctx = ToolContext(user_id="user-1", company_id=None, conversation_id="conv-1",
                      job_id="job-1", tool_call_id="call-1", db=None, core=core)
    tool = next(tool for tool in REGISTRY["personal"].tools if tool.name == "update_my_profile")
    result = await tool.run(ctx, tool.args_model.model_validate({"headline": "시니어"}))
    assert seen == [idempotency_key("job-1", "call-1")]
    assert result["changeId"] == idempotency_key("job-1", "call-1")
