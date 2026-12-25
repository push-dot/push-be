"""Website/app code builds must reach open_code_session, not the resume flow's quick start.

The resume flow captures a conversation after a draft, so a request like "포트폴리오 웹사이트를
코드로 만들어 줘" used to be read as a document request and answered with the output-targets card.
"""

from __future__ import annotations

import json
from typing import ClassVar
from uuid import uuid4

import pytest
from langchain_core.messages import AIMessage

from app.harness.personal.code_session import (
    PLAN_READ_TOOLS,
    blueprint_brief,
    code_build_card_request,
    code_session_request,
    plan_fallback_title,
    plan_reply,
    plan_title,
    tap_summary,
    titled_brief,
)
from app.harness.personal.resume.subject import resume_request
from app.harness.runtime import HarnessRuntime
from tests.harness_fakes import CONV, Rows, ScriptedLC, managed_ai, run, service
from tests.test_harness_runtime import _payload

_BOT = uuid4()
_SESSION_ID = "99999999-9999-4999-8999-999999999999"
_FIRST_JOB = "2804a3f6-3a84-47ec-b8c5-147fc75b5754"
_SECOND_JOB = "836e3f37-d601-40a2-b8c8-e52ba02fb96d"
# Longer than the 2,000 characters an ordinary card row shows.
_LONG_TASK = "Create a file notes.txt\n" + "one more line of the task\n" * 200 + "the end"


class _CodeRows(Rows):
    """A PRO bot thread, so open_code_session can emit its frame."""

    async def fetchrow(self, sql, *args):
        if "chat_events" in sql and "codeSession" in sql:
            return None
        if "plan" in sql and "users" in sql:
            return {"plan": "PRO"}
        if "SELECT bot_id FROM conversations" in sql:
            return {"bot_id": _BOT}
        return await super().fetchrow(sql, *args)

    async def fetchval(self, sql, *args):
        return None


class _FakeCode:
    opened: ClassVar[list] = []

    async def create_bot_session(self, **kwargs):
        _FakeCode.opened.append(kwargs)
        return {
            "id": _SESSION_ID,
            "title": kwargs.get("title") or "Code",
            "status": "idle",
            "createdAt": "2026-12-14T00:00:00Z",
        }


def _saved(rows) -> dict:
    raw = rows.conversation.get("resume_state")
    if isinstance(raw, str):
        return json.loads(raw)
    return raw if isinstance(raw, dict) else {}


def _drafted(status: str = "done", phase: str = "present") -> dict:
    return {
        "status": status,
        "phase": phase,
        "work_mode": "resume_based",
        "scenario": "A",
        "inputs": {
            "attachments": ["src-1"],
            "pages": {"https://www.rallit.com/positions/4474": "공고"},
        },
        "drafts": {"markdown": "# 포트폴리오"},
        "output_targets": ["resume", "portfolio"],
        "template": "CLASSIC",
    }


def _script_code_session() -> None:
    ScriptedLC.replies = [
        {"tool_calls": [{
            "name": "open_code_session",
            "id": "c1",
            "type": "tool_call",
            "args": {"title": "포트폴리오 웹사이트", "prompt": "build it"},
        }]},
        {"content": "코드 세션을 열었어요."},
    ]
    ScriptedLC.bound = []


def _events(items) -> list[dict]:
    return [chunk for mode, chunk in items if mode == "custom" and isinstance(chunk, dict)]


def _choices(items) -> list[dict]:
    return [event for event in _events(items) if event.get("type") == "choice"]


def _code_sessions(items) -> list[dict]:
    return [event for event in _events(items) if event.get("type") == "codeSession"]


async def _approved(runtime, items, *, job_id: str = _FIRST_JOB):
    """The card shows the whole text and nothing has left yet; the tap sends it."""
    (card,) = [event for event in _events(items) if event.get("type") == "approval"]
    assert card["toolName"] == "open_code_session"
    assert [option["id"] for option in card["options"]] == ["approve", "reject"]
    assert card["rows"][-1]["value"] == card["args"]["prompt"]
    assert _FakeCode.opened == []
    assert _code_sessions(items) == []
    return items + await run(runtime, _payload(
        "", ai=managed_ai(), resume={"approvalId": card["id"], "optionId": "approve"}, job_id=job_id))


async def _code_turn(monkeypatch, resume: dict | None, text: str, *, job_id: str = _FIRST_JOB):
    monkeypatch.setattr(
        "app.harness.personal.code_session.code_from_env", lambda: _FakeCode()
    )
    _script_code_session()
    _FakeCode.opened = []
    rows = _CodeRows({"company_id": None, "resume_state": resume})
    runtime = HarnessRuntime(service(rows), model_cls=ScriptedLC)
    items = await run(
        runtime,
        _payload(text, ai=managed_ai(), context={"evidenceIds": ["src-1"]}, job_id=job_id),
    )
    items = await _approved(runtime, items, job_id=job_id)
    return items, _saved(rows)


@pytest.mark.parametrize(
    "text",
    [
        "이 공고에 맞춘 포트폴리오 웹사이트를 코드로 만들어 줘",
        "포트폴리오 웹사이트 만들어줘",
        "포트폴리오 웹페이지로 만들어줘",
        "포트폴리오 사이트 만들어줘",
        "포트폴리오를 코드로 만들어 줘",
        "이력서 웹사이트로 만들어줘",
        "앱으로 만들어줘",
        "웹사이트 수정해줘",
        "코드 세션 열어줘",
        "Code에서 진행해줘",
        "open a code session",
        "build a portfolio website",
        "make me an app",
    ],
)
def test_code_session_request_detects_web_app_code_builds(text):
    assert code_session_request(text)


@pytest.mark.parametrize(
    "text",
    [
        "포트폴리오 초안 만들어줘",
        "포트폴리오 문서 만들어줘",
        "포트폴리오 만들어줘",
        "이력서 만들어줘",
        "자기소개서 써줘",
        "이력서 보여줘",
        "코드 리뷰해줘",
        "할인 코드 알려줘",
        "앱 켜줘",
        "",
    ],
)
def test_code_session_request_leaves_document_requests_alone(text):
    assert not code_session_request(text)


@pytest.mark.parametrize(
    "text",
    [
        "이 공고에 맞춘 포트폴리오 웹사이트를 코드로 만들어 줘",
        "포트폴리오 사이트 만들어줘",
        "포트폴리오를 코드로 만들어 줘",
        "이력서 웹사이트로 만들어줘",
    ],
)
def test_code_builds_are_not_resume_requests(text):
    assert not resume_request(text, {"evidenceIds": ["e1"]})


@pytest.mark.parametrize(
    "text",
    [
        "포트폴리오 초안 만들어줘",
        "포트폴리오 문서 만들어줘",
        "포트폴리오 만들어줘",
        "이력서 만들어줘",
        "자기소개서 써줘",
    ],
)
def test_document_requests_are_still_resume_requests(text):
    assert resume_request(text, {"evidenceIds": ["e1"]})


async def test_code_request_after_draft_opens_code_session(monkeypatch):
    items, saved = await _code_turn(
        monkeypatch, _drafted(), "이 공고에 맞춘 포트폴리오 웹사이트를 코드로 만들어 줘"
    )
    assert [event["sessionId"] for event in _code_sessions(items)] == [_SESSION_ID]
    assert [choice["gate"] for choice in _choices(items)] == ["open_code"]
    assert (saved["status"], saved["phase"]) == ("done", "present")


async def test_code_request_mid_flow_opens_code_session_without_steering(monkeypatch):
    items, saved = await _code_turn(
        monkeypatch, _drafted("active", "publish"), "포트폴리오 웹사이트를 코드로 만들어 줘"
    )
    assert [event["sessionId"] for event in _code_sessions(items)] == [_SESSION_ID]
    assert [choice["gate"] for choice in _choices(items)] == ["open_code"]
    # The document flow is left where it was, not advanced by the code request.
    assert (saved["status"], saved["phase"]) == ("active", "publish")


@pytest.mark.parametrize(
    "text",
    ["포트폴리오 초안 만들어줘", "포트폴리오 문서 만들어줘", "이력서 초안 만들어줘"],
)
async def test_document_request_after_draft_still_starts_document_flow(monkeypatch, text):
    rows = _CodeRows({"company_id": None, "resume_state": _drafted()})
    items = await run(
        HarnessRuntime(service(rows)),
        _payload(text, ai=None, context={"evidenceIds": ["src-1"]}),
    )
    assert [choice["gate"] for choice in _choices(items)] == ["output_targets"]
    assert _saved(rows)["phase"] == "intake"


async def test_document_request_mid_flow_still_steers_the_flow(monkeypatch):
    rows = _CodeRows({"company_id": None, "resume_state": _drafted("active", "publish")})
    items = await run(
        HarnessRuntime(service(rows)),
        _payload("포트폴리오 초안 다듬어줘", ai=None, context={"evidenceIds": ["src-1"]}),
    )
    assert [choice["gate"] for choice in _choices(items)] == ["present"]


async def test_code_turn_does_not_capture_the_next_turn(monkeypatch):
    monkeypatch.setattr(
        "app.harness.personal.code_session.code_from_env", lambda: _FakeCode()
    )
    rows = _CodeRows({"company_id": None, "resume_state": _drafted()})
    runtime = HarnessRuntime(service(rows), model_cls=ScriptedLC)
    _script_code_session()
    _FakeCode.opened = []
    first = await run(
        runtime,
        _payload(
            "이 공고에 맞춘 포트폴리오 웹사이트를 코드로 만들어 줘",
            ai=managed_ai(),
            context={"evidenceIds": ["src-1"]},
            job_id=_FIRST_JOB,
        ),
    )
    assert _code_sessions(await _approved(runtime, first))
    second = await run(
        runtime,
        _payload(
            "포트폴리오 초안 만들어줘",
            ai=None,
            context={"evidenceIds": ["src-1"]},
            job_id=_SECOND_JOB,
        ),
    )
    assert [choice["gate"] for choice in _choices(second)] == ["output_targets"]


async def test_plain_chat_code_request_opens_code_session(monkeypatch):
    items, saved = await _code_turn(
        monkeypatch, None, "포트폴리오 웹사이트를 코드로 만들어 줘"
    )
    assert [event["sessionId"] for event in _code_sessions(items)] == [_SESSION_ID]
    assert [choice["gate"] for choice in _choices(items)] == ["open_code"]
    assert saved.get("status") != "active"


async def test_model_open_code_session_prompt_is_not_given_a_heading(monkeypatch):
    monkeypatch.setattr("app.harness.personal.code_session.code_from_env", lambda: _FakeCode())
    _FakeCode.opened = []
    ScriptedLC.replies = [
        {"tool_calls": [{
            "name": "open_code_session",
            "id": "c1",
            "type": "tool_call",
            "args": {"title": "Code", "prompt": _LONG_TASK},
        }]},
        {"content": "코드 세션을 열었어요."},
    ]
    ScriptedLC.bound = []
    rows = _CodeRows({"company_id": None, "resume_state": None})
    runtime = HarnessRuntime(service(rows), model_cls=ScriptedLC)
    items = await run(
        runtime,
        _payload("포트폴리오 웹사이트를 코드로 만들어 줘", ai=managed_ai(),
                 context={"evidenceIds": ["src-1"]}, job_id=_FIRST_JOB),
    )
    await _approved(runtime, items)
    (opened,) = _FakeCode.opened
    assert opened["prompt"] == _LONG_TASK
    assert not opened["prompt"].startswith("#")


async def test_plain_chat_document_request_without_material_stays_with_the_agent():
    rows = _CodeRows({"company_id": None, "resume_state": None})
    items = await run(
        HarnessRuntime(service(rows)),
        _payload("포트폴리오 초안 만들어줘", ai=None),
    )
    assert _choices(items) == []
    assert _saved(rows).get("status") != "active"

# ---- a short build request writes the plan first, then asks Code or close ----------------------
_AMBIGUOUS = "이 공고에 맞춘 포트폴리오 웹사이트 만들어 줘"
_PLAN = (
    "# 미리캔버스 프론트엔드 지원 포트폴리오 사이트\n\n"
    "## 공고 요건\n- React와 TypeScript 경력 3년\n\n"
    "## 내 근거\n- 그린리프 커머스 웹앱 개발\n\n"
    "## 페이지 구성\n- 소개\n- 프로젝트\n\n"
    "## 기술 스택\n- Next.js\n- TypeScript\n\n"
    "## 확인이 필요한 점\n- 공개해도 되는 프로젝트가 어느 것인지\n")
_TITLE = "미리캔버스 프론트엔드 지원 포트폴리오 사이트"


@pytest.mark.parametrize(
    "text",
    [_AMBIGUOUS, "포트폴리오 웹사이트를 코드로 만들어 줘", "코드 세션 열어줘", "앱으로 만들어줘"],
)
def test_short_build_requests_get_a_plan_first(text):
    assert code_build_card_request(text)


@pytest.mark.parametrize("text", ["포트폴리오 초안 만들어줘", "이력서 만들어줘", "코드 리뷰해줘", ""])
def test_document_requests_get_no_plan_card(text):
    assert not code_build_card_request(text)


def test_a_pasted_resume_that_mentions_a_web_app_gets_no_plan_card():
    pasted = "이력서입니다. 그린리프에서 React로 커머스 웹앱을 개발했고 번들 크기를 30% 줄였어요. " * 3
    assert code_session_request(pasted)
    assert not code_build_card_request(pasted)


def test_plan_title_is_the_first_heading():
    assert plan_title(_PLAN) == _TITLE
    assert plan_title("무엇을 만들까요?") == ""


def test_plan_reply_adds_the_fallback_title_and_drops_the_preface_and_code_question():
    title, plan = plan_reply(
        "기획서 초안을 정리했어요.\n\n첫 화면: 이름\n\n경력: A사\n\n"
        "이 기획대로 Code 세션을 열까요?",
        "웹사이트 기획서",
    )
    assert title == "웹사이트 기획서"
    assert plan.startswith("# 웹사이트 기획서\n\n첫 화면")
    assert "열까요?" not in plan


def test_plan_reply_drops_the_preface_before_the_models_own_heading():
    assert plan_reply("앞말\n# 소개 사이트\n## 구성\n- 헤더", "x") == (
        "소개 사이트", "# 소개 사이트\n\n## 구성\n- 헤더")


def test_plan_fallback_title_uses_web_words_from_the_request():
    assert plan_fallback_title("Build me a one-page website") == "웹사이트 기획서"
    assert plan_fallback_title("앱으로 만들어줘") == "앱 기획서"


def test_titled_brief_starts_with_the_session_title_heading():
    brief = titled_brief("간단한 소개 페이지", "소개 페이지를 만들어요.\n\n## 구성\n- 헤더")
    assert brief.startswith("# 간단한 소개 페이지\n\n소개 페이지를 만들어요.")
    assert "## 구성" in brief


def test_titled_brief_drops_the_plans_own_title_line():
    assert titled_brief("A", "# A\n\n## x") == "# A\n\n## x"


def test_blueprint_brief_is_a_plan_titled_by_the_project():
    project = {
        "id": "p1",
        "title": "결제 재시도 큐",
        "category": "안정성",
        "stack": ["Python", "Redis"],
        "links": {"repo": "acme/pay", "demo": "https://demo.test"},
        "milestones": [{"step": "재시도", "done": "yes"}],
    }
    brief = blueprint_brief(project)
    assert plan_title(brief) == "결제 재시도 큐"
    assert "## category\n안정성" in brief
    assert "## stack\n- Python\n- Redis" in brief
    assert "## links\n- repo: acme/pay\n- demo: https://demo.test" in brief
    assert "- step: 재시도, done: yes" in brief
    assert "## id" not in brief and "## title" not in brief


def test_blueprint_brief_falls_back_to_name_then_the_default_title():
    assert plan_title(blueprint_brief({"name": "카트메이트"})) == "카트메이트"
    assert plan_title(blueprint_brief({"id": "p1", "category": "안정성"})) == "프로젝트 기획서"


def test_blueprint_brief_is_cut_to_6000_characters():
    brief = blueprint_brief({"title": "긴 기획서", "body": "가" * 7000})
    assert len(brief) == 6000
    assert brief.startswith("# 긴 기획서\n## body\n")


def test_tap_summary_comes_from_the_plan():
    said = tap_summary(_TITLE, _PLAN)
    assert said.index("만든 것") < said.index("대신 정한 것") < said.index("확인이 필요한 점")
    assert "- Next.js" in said and "공개해도 되는 프로젝트" in said and _TITLE in said


async def _plan_turn(monkeypatch, text=_AMBIGUOUS, replies=None, rows=None, mode="AUTO"):
    monkeypatch.setattr("app.harness.personal.code_session.code_from_env", lambda: _FakeCode())
    ScriptedLC.replies = replies if replies is not None else [{"content": _PLAN}]
    ScriptedLC.bound = []
    rows = rows or _CodeRows({"company_id": None, "resume_state": None})
    svc = service(rows)
    items = await run(
        HarnessRuntime(svc, model_cls=ScriptedLC),
        _payload(text, ai=managed_ai(), access_mode=mode, context={"evidenceIds": ["src-1"]}))
    return items, rows, svc


@pytest.mark.parametrize("mode", ["AUTO", "BYPASS"])
async def test_build_request_shows_the_plan_then_the_code_or_close_card(monkeypatch, mode):
    items, rows, svc = await _plan_turn(monkeypatch, mode=mode)
    assert ("custom", {"token": _PLAN.strip()}) in items
    (card,) = _choices(items)
    assert (card["gate"], card["title"], card["kind"]) == (
        "open_code", "이 기획서로 Code에서 만들까요?", "RESUME_GATE")
    assert [(o["id"], o["label"]) for o in card["options"]] == [("code", "Code로 만들기"), ("close", "닫기")]
    assert _code_sessions(items) == []
    insert = next(a for sql, a in rows.executed if sql.lstrip().startswith("INSERT INTO approvals"))
    assert insert[-1] == {"gate": "open_code", "title": _TITLE, "brief": _PLAN.strip()}
    assert svc.messages[-1].text == _PLAN.strip()


async def test_plan_turn_binds_read_tools_only(monkeypatch):
    await _plan_turn(monkeypatch)
    offered = {tool.name for bound in ScriptedLC.bound for tool in bound}
    assert offered and offered <= PLAN_READ_TOOLS
    assert not offered & {"update_my_profile", "open_code_session", "start_document", "edit_document"}


async def test_plan_turn_refuses_a_write_tool_the_model_names_anyway(monkeypatch):
    edit = {"tool_calls": [{
        "name": "update_my_profile", "id": "p1", "type": "tool_call", "args": {"headline": "프론트엔드"}}]}
    items, rows, _ = await _plan_turn(monkeypatch, replies=[edit, {"content": _PLAN}])
    tools = [e for e in _events(items) if e.get("type") == "tool"]
    assert not [e for e in tools if e.get("status") == "ok"]
    assert [c["gate"] for c in _choices(items)] == ["open_code"]
    assert not [sql for sql, _ in rows.executed if "profile" in sql.lower()]


async def test_a_reply_without_a_plan_heading_still_gets_the_plan_and_code_card(monkeypatch):
    raw = (
        "기획서 초안을 정리했어요.\n\n첫 화면: 이름\n\n경력: A사\n\n"
        "이 기획대로 Code 세션을 열까요?"
    )
    items, _, svc = await _plan_turn(monkeypatch, replies=[{"content": raw}])
    plan = "# 웹사이트 기획서\n\n첫 화면: 이름\n\n경력: A사"
    tokens = [
        chunk for mode, chunk in items
        if mode == "custom" and isinstance(chunk, dict) and "token" in chunk
    ]
    assert tokens == [{"token": plan}]
    assert not [chunk for chunk in tokens if "열까요?" in chunk["token"]]
    (choice,) = _choices(items)
    assert choice["gate"] == "open_code"
    assert [option["label"] for option in choice["options"]] == ["Code로 만들기", "닫기"]
    saved = svc._checkpointer.get_tuple({"configurable": {"thread_id": str(CONV)}})
    messages = saved.checkpoint["channel_values"]["messages"]
    replies = [message for message in messages if isinstance(message, AIMessage)]
    assert len(replies) == 1
    assert replies[0].content == plan


async def test_non_bot_thread_shows_no_plan_card(monkeypatch):
    class _NoBot(_CodeRows):
        async def fetchrow(self, sql, *args):
            if "SELECT bot_id FROM conversations" in sql:
                return {"bot_id": None}
            return await super().fetchrow(sql, *args)

    items, _, _ = await _plan_turn(monkeypatch, rows=_NoBot({"company_id": None, "resume_state": None}))
    assert _choices(items) == []


async def test_a_new_message_closes_a_waiting_code_card(monkeypatch):
    _, rows, _ = await _plan_turn(monkeypatch, text="안녕", replies=[{"content": "안녕하세요"}])
    closes = [a for sql, a in rows.executed if "tool_args->>'gate'" in sql]
    assert closes and closes[0][1] == "open_code"


async def _tap(monkeypatch, option_id: str, *, title: str = _TITLE, brief: str = _PLAN):
    monkeypatch.setattr("app.harness.personal.code_session.code_from_env", lambda: _FakeCode())
    _FakeCode.opened = []
    ScriptedLC.replies = [_PROFILE_EDIT, {"content": "프로필을 고칠게요."}]
    ScriptedLC.bound = []
    rows = _CodeRows({"company_id": None, "resume_state": None})
    card_id = str(uuid4())
    rows.approvals[card_id] = {
        "id": card_id, "kind": "RESUME_GATE",
        "tool_args": {"gate": "open_code", "title": title, "brief": brief}}
    svc = service(rows)
    items = await run(
        HarnessRuntime(svc, model_cls=ScriptedLC),
        _payload("", ai=managed_ai(), resume={"approvalId": card_id, "optionId": option_id}))
    return items, svc


_PROFILE_EDIT = {"tool_calls": [{
    "name": "update_my_profile", "id": "p1", "type": "tool_call", "args": {"headline": "프론트엔드"}}]}


async def test_tapping_code_opens_the_plan_as_the_brief_with_no_model_call(monkeypatch):
    items, svc = await _tap(monkeypatch, "code")
    (session,) = _code_sessions(items)
    assert (session["sessionId"], session["title"]) == (_SESSION_ID, _TITLE)
    (opened,) = _FakeCode.opened
    assert (opened["title"], opened["prompt"]) == (_TITLE, titled_brief(_TITLE, _PLAN))
    assert opened["prompt"].startswith(f"# {_TITLE}\n\n")
    assert "## 공고 요건" in opened["prompt"]
    assert ScriptedLC.bound == [] and len(ScriptedLC.replies) == 2
    assert {e["name"] for e in _events(items) if e.get("type") == "tool"} == {"open_code_session"}
    said = svc.messages[-1].text
    assert said.index("만든 것") < said.index("대신 정한 것") < said.index("확인이 필요한 점")
    assert ("custom", {"token": said}) in items
    assert _choices(items) == []


async def test_tapping_code_on_a_blueprint_card_opens_that_blueprint(monkeypatch):
    project = {
        "id": "p1",
        "title": "결제 재시도 큐",
        "category": "안정성",
        "stack": ["Python", "Redis"],
    }
    brief = blueprint_brief(project)
    items, _ = await _tap(monkeypatch, "code", title=project["title"], brief=brief)
    (session,) = _code_sessions(items)
    assert (session["sessionId"], session["title"]) == (_SESSION_ID, "결제 재시도 큐")
    (opened,) = _FakeCode.opened
    assert (opened["title"], opened["prompt"]) == (
        "결제 재시도 큐", titled_brief("결제 재시도 큐", brief))
    assert opened["prompt"].startswith("# 결제 재시도 큐\n\n## category\n안정성")


async def test_tapping_code_makes_no_user_message(monkeypatch):
    _, svc = await _tap(monkeypatch, "code")
    assert [m.role for m in svc.messages] == ["ASSISTANT"]


async def test_tapping_close_opens_nothing_and_says_nothing(monkeypatch):
    items, svc = await _tap(monkeypatch, "close")
    assert _code_sessions(items) == [] and _choices(items) == []
    assert svc.messages == [] and _FakeCode.opened == []
    assert ScriptedLC.bound == [] and len(ScriptedLC.replies) == 2
