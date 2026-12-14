"""Website/app code builds must reach open_code_session, not the resume flow's quick start.

The resume flow captures a conversation after a draft, so a request like "포트폴리오 웹사이트를
코드로 만들어 줘" used to be read as a document request and answered with the output-targets card.
"""

from __future__ import annotations

import json
from uuid import uuid4

import pytest

from app.harness.graph import PLAN_TOOLS
from app.harness.personal.code_session import code_build_ambiguous, code_session_request
from app.harness.personal.resume.subject import resume_request
from app.harness.runtime import HarnessRuntime
from tests.harness_fakes import Rows, ScriptedLC, managed_ai, run, service
from tests.test_harness_runtime import _payload

_BOT = uuid4()
_SESSION_ID = "99999999-9999-4999-8999-999999999999"
_FIRST_JOB = "2804a3f6-3a84-47ec-b8c5-147fc75b5754"
_SECOND_JOB = "836e3f37-d601-40a2-b8c8-e52ba02fb96d"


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
    async def create_bot_session(self, **kwargs):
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


async def _code_turn(monkeypatch, resume: dict | None, text: str, *, job_id: str = _FIRST_JOB):
    monkeypatch.setattr(
        "app.harness.personal.code_session.code_from_env", lambda: _FakeCode()
    )
    _script_code_session()
    rows = _CodeRows({"company_id": None, "resume_state": resume})
    runtime = HarnessRuntime(service(rows), model_cls=ScriptedLC)
    items = await run(
        runtime,
        _payload(text, ai=managed_ai(), context={"evidenceIds": ["src-1"]}, job_id=job_id),
    )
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
    assert _choices(items) == []
    assert (saved["status"], saved["phase"]) == ("done", "present")


async def test_code_request_mid_flow_opens_code_session_without_steering(monkeypatch):
    items, saved = await _code_turn(
        monkeypatch, _drafted("active", "publish"), "포트폴리오 웹사이트를 코드로 만들어 줘"
    )
    assert [event["sessionId"] for event in _code_sessions(items)] == [_SESSION_ID]
    assert _choices(items) == []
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
    first = await run(
        runtime,
        _payload(
            "이 공고에 맞춘 포트폴리오 웹사이트를 코드로 만들어 줘",
            ai=managed_ai(),
            context={"evidenceIds": ["src-1"]},
            job_id=_FIRST_JOB,
        ),
    )
    assert _code_sessions(first)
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
    assert _choices(items) == []
    assert saved.get("status") != "active"


async def test_plain_chat_document_request_without_material_stays_with_the_agent():
    rows = _CodeRows({"company_id": None, "resume_state": None})
    items = await run(
        HarnessRuntime(service(rows)),
        _payload("포트폴리오 초안 만들어줘", ai=None),
    )
    assert _choices(items) == []
    assert _saved(rows).get("status") != "active"

# ---- ambiguous website/app requests ask Code or plan -------------------------------------------
_AMBIGUOUS = "이 공고에 맞춘 포트폴리오 웹사이트 만들어 줘"


@pytest.mark.parametrize(
    "text",
    [_AMBIGUOUS, "포트폴리오 사이트 만들어줘", "앱으로 만들어줘", "build a portfolio website"],
)
def test_ambiguous_web_builds_are_asked(text):
    assert code_build_ambiguous(text)


@pytest.mark.parametrize(
    "text",
    [
        "이 공고에 맞춘 포트폴리오 웹사이트를 코드로 만들어 줘",
        "포트폴리오 웹사이트 레포 만들어줘",
        "포트폴리오 사이트 배포해줘",
        "코드 세션 열어줘",
        "Code에서 진행해줘",
        "build a portfolio website and deploy it",
        "포트폴리오 초안 만들어줘",
    ],
)
def test_explicit_or_document_requests_are_not_asked(text):
    assert not code_build_ambiguous(text)


def test_a_pasted_resume_that_mentions_a_web_app_is_not_asked():
    pasted = "이력서입니다. 그린리프에서 React로 커머스 웹앱을 개발했고 번들 크기를 30% 줄였어요. " * 3
    assert code_session_request(pasted)
    assert not code_build_ambiguous(pasted)


async def test_ambiguous_request_asks_with_a_choice_card_and_opens_nothing(monkeypatch):
    items, _ = await _code_turn(monkeypatch, None, _AMBIGUOUS)
    (card,) = _choices(items)
    assert (card["gate"], card["title"], card["kind"]) == ("build_kind", "어떻게 만들까요?", "RESUME_GATE")
    assert [(o["id"], o["label"]) for o in card["options"]] == [
        ("code", "Code로 만들기"), ("plan", "기획서만 만들기")]
    assert _code_sessions(items) == []


async def test_ambiguous_request_in_a_non_bot_thread_shows_no_card(monkeypatch):
    class _NoBot(_CodeRows):
        async def fetchrow(self, sql, *args):
            if "SELECT bot_id FROM conversations" in sql:
                return {"bot_id": None}
            return await super().fetchrow(sql, *args)

    monkeypatch.setattr("app.harness.personal.code_session.code_from_env", lambda: _FakeCode())
    _script_code_session()
    rows = _NoBot({"company_id": None, "resume_state": None})
    items = await run(
        HarnessRuntime(service(rows), model_cls=ScriptedLC),
        _payload(_AMBIGUOUS, ai=managed_ai(), context={"evidenceIds": ["src-1"]}),
    )
    assert _choices(items) == []


async def test_ambiguous_request_asks_even_in_auto_mode_mid_flow(monkeypatch):
    items, saved = await _code_turn(monkeypatch, _drafted("active", "publish"), _AMBIGUOUS)
    assert [c["gate"] for c in _choices(items)] == ["build_kind"]
    assert (saved["status"], saved["phase"]) == ("active", "publish")


async def test_explicit_code_request_still_opens_code_session_without_a_card(monkeypatch):
    items, _ = await _code_turn(monkeypatch, None, "포트폴리오 웹사이트를 코드로 만들어 줘")
    assert [e["sessionId"] for e in _code_sessions(items)] == [_SESSION_ID]
    assert _choices(items) == []


async def _tap(monkeypatch, option_id: str):
    monkeypatch.setattr(
        "app.harness.personal.code_session.code_from_env", lambda: _FakeCode()
    )
    _script_code_session()
    rows = _CodeRows({"company_id": None, "resume_state": None})
    card_id = str(uuid4())
    rows.approvals[card_id] = {"id": card_id, "kind": "RESUME_GATE", "tool_args": {"gate": "build_kind"}}
    runtime = HarnessRuntime(service(rows), model_cls=ScriptedLC)
    return await run(
        runtime,
        _payload("", ai=managed_ai(), resume={"approvalId": card_id, "optionId": option_id}),
    )


async def test_tapping_code_opens_a_code_session(monkeypatch):
    items = await _tap(monkeypatch, "code")
    assert [e["sessionId"] for e in _code_sessions(items)] == [_SESSION_ID]
    assert _choices(items) == []


async def test_tapping_plan_does_not_open_code_or_ask_again(monkeypatch):
    ScriptedLC.replies = [{"content": "기획서로 정리할게요."}]
    ScriptedLC.bound = []
    rows = _CodeRows({"company_id": None, "resume_state": None})
    card_id = str(uuid4())
    rows.approvals[card_id] = {"id": card_id, "kind": "RESUME_GATE", "tool_args": {"gate": "build_kind"}}
    items = await run(
        HarnessRuntime(service(rows), model_cls=ScriptedLC),
        _payload("", ai=managed_ai(), resume={"approvalId": card_id, "optionId": "plan"}),
    )
    assert _code_sessions(items) == [] and _choices(items) == []
    assert ("custom", {"token": "기획서로 정리할게요."}) in items


_PROFILE_EDIT = {"tool_calls": [{
    "name": "update_my_profile", "id": "p1", "type": "tool_call", "args": {"headline": "프론트엔드"}}]}


async def test_tapping_code_runs_no_model_and_no_other_tool(monkeypatch):
    """D27: the tap opens the session itself, so a model that would edit the profile never runs."""
    ScriptedLC.replies = [_PROFILE_EDIT, {"content": "프로필을 고칠게요."}]
    ScriptedLC.bound = []
    items = await _tap(monkeypatch, "code")
    assert [e["sessionId"] for e in _code_sessions(items)] == [_SESSION_ID]
    assert ScriptedLC.bound == [] and len(ScriptedLC.replies) == 2
    names = [e["name"] for e in _events(items) if e.get("type") == "tool"]
    assert set(names) == {"open_code_session"}


async def test_tapping_plan_offers_only_document_tools(monkeypatch):
    ScriptedLC.replies = [{"content": "기획서로 정리할게요."}]
    ScriptedLC.bound = []
    rows = _CodeRows({"company_id": None, "resume_state": None})
    card_id = str(uuid4())
    rows.approvals[card_id] = {"id": card_id, "kind": "RESUME_GATE", "tool_args": {"gate": "build_kind"}}
    items = await run(
        HarnessRuntime(service(rows), model_cls=ScriptedLC),
        _payload("", ai=managed_ai(), resume={"approvalId": card_id, "optionId": "plan"}),
    )
    assert _code_sessions(items) == []
    offered = {tool.name for bound in ScriptedLC.bound for tool in bound}
    assert offered and offered <= PLAN_TOOLS
    assert not offered & {"update_my_profile", "open_code_session"}
