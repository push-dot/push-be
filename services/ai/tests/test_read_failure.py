from __future__ import annotations

import json

from langchain_core.messages import AIMessage
from langgraph.checkpoint.memory import MemorySaver
from langgraph.types import Command

from app.harness.personal.resume.analysis_nodes import _READ_FAILED_ASK
from app.harness.personal.resume.graph import build_resume_graph
from app.harness.personal.resume.phase_model import resume_source_for
from app.harness.personal.resume.posting_input import _PASTED_POSTING, merge_inputs
from app.harness.runtime import HarnessRuntime
from tests.fakes import data_json
from tests.harness_fakes import CONV, Rows, ScriptedLC, managed_ai, run, service
from tests.test_harness_resume import _Approvals, _base, _config, _PhaseModel
from tests.test_resume_flow_decisions import _events

_VALID_POSTING = """주요 업무
- 결제 주문 API를 개발하고 운영해요
- 대용량 트래픽을 처리하는 서비스를 만들어요
자격 요건
- Kotlin, Spring 경험이 있어요
- RDBMS를 다뤄 봤어요
우대 사항
- Kafka 경험이 있으면 좋아요"""


class _Reread(_PhaseModel):
    def __init__(self):
        super().__init__()
        self.payloads = []

    async def ainvoke(self, messages, **kwargs):
        payload = data_json(messages[-1].content)
        self.payloads.append(payload)
        phase = payload.get("phase")
        analyze_calls = [item for item in self.payloads if item.get("phase") == "analyze"]
        if phase == "analyze" and len(analyze_calls) > 1:
            body = {
                "jobs": {"company": "모아페이", "title": "백엔드", "required": ["Kotlin"]},
                "message": "다시 읽었어요",
            }
        elif phase == "analyze":
            body = {
                "jobs": {
                    "company": "모아페이",
                    "title": "백엔드 엔지니어",
                    "read_error": "로그인이 필요한 영역이에요",
                },
                "message": "못 읽었어요",
            }
        else:
            body = {"summary": phase or "done"}
        return AIMessage(content=json.dumps(body, ensure_ascii=False))


def _open():
    model = _Reread()
    graph = build_resume_graph(MemorySaver(), model=model, db=_Approvals())
    state = _base(
        phase="analyze",
        inputs={"pages": {"https://moapay.kr/jobs/1": "공고 본문"}},
    )
    return graph, model, state


def _marks(events):
    found = []
    for event in events:
        if event.get("type") == "fit" or event.get("name") == "fit_score":
            found.append("fit")
        elif event.get("type") == "tool" and event.get("name") == "analyze_posting":
            found.append(("tool", event.get("state"), event.get("resultLine")))
        elif "token" in event:
            found.append(("token", event["token"]))
        elif event.get("type") == "choice":
            found.append(("choice", event.get("gate"), event.get("id")))
    return found


async def test_unreadable_posting_asks_in_plain_message_without_card():
    graph, _model, state = _open()
    config = _config()
    events = await _events(graph, state, config)
    marks = _marks(events)
    assert "fit" not in marks
    tool = next(item for item in marks if item[0] == "tool")
    assert tool[1] == "err"
    assert tool[2] == "“자격 요건”은 로그인이 필요한 영역이라 읽지 못했어요."
    assert ("token", _READ_FAILED_ASK) in marks
    assert not any(event.get("type") == "choice" for event in events)
    assert not any("proceed" in str(event) for event in events)
    assert not any(event.get("type") == "notice" for event in events)
    snap = await graph.aget_state(config)
    assert snap.values["reply"] == _READ_FAILED_ASK
    assert snap.next


async def test_pasted_posting_reruns_analyze_with_pasted_page():
    graph, model, state = _open()
    config = _config()
    await _events(graph, state, config)
    await _events(graph, Command(resume={"text": _VALID_POSTING}), config)
    saved = await graph.aget_state(config)
    assert saved.values["inputs"]["pages"][_PASTED_POSTING] == _VALID_POSTING
    assert "text" not in saved.values["inputs"]
    assert saved.next == ()
    followed = await _events(graph, {}, config)
    assert any(
        item.get("inputs", {}).get("pages", {}).get(_PASTED_POSTING) == _VALID_POSTING
        for item in model.payloads
    )
    assert any(
        event.get("type") == "choice" and event.get("gate") == "analyze" for event in followed
    )


async def test_short_reply_re_asks_the_same_message():
    graph, _model, state = _open()
    config = _config()
    await _events(graph, state, config)
    again = await _events(graph, Command(resume={"text": "네"}), config)
    assert ("token", _READ_FAILED_ASK) in _marks(again)
    snap = await graph.aget_state(config)
    assert _PASTED_POSTING not in (snap.values["inputs"].get("pages") or {})
    assert snap.next
    await _events(graph, Command(resume={"text": _VALID_POSTING}), config)
    saved = await graph.aget_state(config)
    assert saved.values["inputs"]["pages"][_PASTED_POSTING] == _VALID_POSTING


async def test_pasted_posting_is_not_resume_evidence():
    graph, _model, state = _open()
    config = _config()
    await _events(graph, state, config)
    await _events(graph, Command(resume={"text": _VALID_POSTING}), config)
    saved = await graph.aget_state(config)
    assert await resume_source_for(None, {"inputs": saved.values["inputs"]}) == ("", "")
    pasted_resume = "김서준\n경력: 결제 API 개발"
    merged = merge_inputs({}, {"text": pasted_resume})
    assert await resume_source_for(None, {"inputs": merged}) == ("conversation", pasted_resume)


class _RereadLC(ScriptedLC):
    analyze_calls = 0

    async def ainvoke(self, messages, **kwargs):
        try:
            payload = data_json(messages[-1].content)
        except Exception:
            payload = {}
        if payload.get("phase") == "analyze":
            type(self).analyze_calls += 1
            if type(self).analyze_calls > 1:
                body = {
                    "jobs": {
                        "company": "모아페이",
                        "title": "백엔드",
                        "required": ["Kotlin"],
                        "preferred": [],
                        "keywords": [],
                    },
                    "message": "다시 읽었어요",
                }
            else:
                body = {
                    "jobs": {"read_error": "로그인이 필요한 영역"},
                    "message": "못 읽었어요",
                }
        elif isinstance(payload.get("pages"), dict):
            text = "\n".join(str(value) for value in payload["pages"].values())
            if "자격 요건" in text:
                body = {"company": "모아페이", "title": "백엔드",
                        "required": [{"text": "Kotlin", "quote": "Kotlin"}],
                        "preferred": [], "keywords": [], "summary": ""}
            else:
                body = {"company": "", "title": "", "required": [], "preferred": [],
                        "keywords": [], "summary": "요건 없음"}
        elif "phase" in payload:
            body = {"summary": payload["phase"]}
        else:
            body = {}
        return AIMessage(
            content=json.dumps(body, ensure_ascii=False),
            usage_metadata={"input_tokens": 10, "output_tokens": 5, "total_tokens": 15},
        )


class _WorkspaceDB(_Approvals):
    """The shared fake keeps workspace files out of fetchrow, so notes never survive a run."""

    async def fetchrow(self, sql, *args):
        if "workspace_files" in sql:
            body = self.files.get(args[1])
            return {"body": body} if body is not None else None
        return await super().fetchrow(sql, *args)


class _StaleReader(_Reread):
    """The reader names the company but finds no requirements, so run 1 stores posting_read False.

    Run 2 reuses that saved reader result and answers from the pasted page, exactly like the
    staging flow that kept the stale flag.
    """

    async def ainvoke(self, messages, **kwargs):
        payload = data_json(messages[-1].content)
        self.payloads.append(payload)
        phase = payload.get("phase")
        analyze_calls = [item for item in self.payloads if item.get("phase") == "analyze"]
        if phase == "analyze" and len(analyze_calls) > 1:
            pasted = (payload.get("inputs", {}).get("pages") or {}).get(_PASTED_POSTING, "")
            body = {
                "jobs": {
                    "company": "모아페이",
                    "title": "백엔드",
                    "required": ["Kotlin", "Spring"] if "Kotlin" in pasted else [],
                    "preferred": ["Kafka"] if "Kafka" in pasted else [],
                    "keywords": [],
                },
                "message": "다시 읽었어요",
            }
        elif phase == "analyze":
            body = {
                "jobs": {
                    "company": "모아페이",
                    "title": "백엔드",
                    "read_error": "로그인이 필요한 영역이에요",
                },
                "message": "못 읽었어요",
            }
        elif isinstance(payload.get("pages"), dict):
            body = {
                "company": "모아페이",
                "title": "백엔드",
                "required": [],
                "preferred": [],
                "keywords": [],
                "summary": "요건 없음",
            }
        else:
            body = {"summary": phase or "done"}
        return AIMessage(content=json.dumps(body, ensure_ascii=False))


class _ReadableFlow(_StaleReader):
    async def ainvoke(self, messages, **kwargs):
        payload = data_json(messages[-1].content)
        if isinstance(payload.get("pages"), dict):
            self.payloads.append(payload)
            body = {
                "company": "모아페이",
                "title": "백엔드",
                "required": [{"text": "Kotlin", "quote": "Kotlin"}],
                "preferred": [],
                "keywords": [],
                "summary": "",
            }
            return AIMessage(content=json.dumps(body, ensure_ascii=False))
        if payload.get("phase") == "analyze":
            self.payloads.append(payload)
            body = {
                "jobs": {
                    "company": "모아페이",
                    "title": "백엔드",
                    "required": ["Kotlin"],
                    "preferred": [],
                    "keywords": [],
                },
                "message": "읽었어요",
            }
            return AIMessage(content=json.dumps(body, ensure_ascii=False))
        return await super().ainvoke(messages, **kwargs)


async def test_pasted_posting_after_an_unreadable_link_continues(monkeypatch):
    model = _StaleReader()
    monkeypatch.setattr("app.harness.personal.resume.run_helpers.light_model", lambda _chat: model)
    graph = build_resume_graph(MemorySaver(), model=model, db=_WorkspaceDB())
    config = _config()
    state = _base(
        phase="analyze",
        inputs={"pages": {"https://groupby.kr/positions/10761": "blocked"}},
    )
    first = await _events(graph, state, config)
    assert ("token", _READ_FAILED_ASK) in _marks(first)
    assert (await graph.aget_state(config)).values["analysis"]["posting_read"] is False

    await _events(graph, Command(resume={"text": _VALID_POSTING}), config)
    followed = await _events(graph, {}, config)

    assert not any(event.get("token") == _READ_FAILED_ASK for event in followed)
    assert any(
        event.get("type") == "choice" and event.get("gate") == "analyze" for event in followed
    )
    saved = await graph.aget_state(config)
    assert "posting_read" not in saved.values["analysis"]
    assert saved.values["analysis"]["jobs"]["required"] == ["Kotlin", "Spring"]
    assert saved.values["analysis"]["jobs"]["preferred"] == ["Kafka"]


async def test_a_readable_link_keeps_working_after_another_message(monkeypatch):
    model = _ReadableFlow()
    monkeypatch.setattr("app.harness.personal.resume.run_helpers.light_model", lambda _chat: model)
    graph = build_resume_graph(MemorySaver(), model=model, db=_WorkspaceDB())
    config = _config()
    state = _base(
        phase="analyze",
        inputs={"pages": {"https://groupby.kr/positions/10761": _VALID_POSTING}},
    )
    first = await _events(graph, state, config)
    assert not any(event.get("token") == _READ_FAILED_ASK for event in first)
    snap = await graph.aget_state(config)
    assert snap.values["analysis"]["posting_read"] is True

    followed = await _events(graph, Command(resume={"option_id": "continue"}), config)
    assert not any(event.get("token") == _READ_FAILED_ASK for event in followed)
    assert (await graph.aget_state(config)).values["phase"] == "strategy"


async def test_short_pasted_text_re_asks_once_before_the_real_posting(monkeypatch):
    model = _StaleReader()
    monkeypatch.setattr("app.harness.personal.resume.run_helpers.light_model", lambda _chat: model)
    graph = build_resume_graph(MemorySaver(), model=model, db=_WorkspaceDB())
    config = _config()
    state = _base(
        phase="analyze",
        inputs={"pages": {"https://groupby.kr/positions/10761": "blocked"}},
    )
    await _events(graph, state, config)

    again = await _events(graph, Command(resume={"text": "네"}), config)

    assert [event.get("token") for event in again].count(_READ_FAILED_ASK) == 1
    snap = await graph.aget_state(config)
    assert snap.next
    assert _PASTED_POSTING not in (snap.values["inputs"].get("pages") or {})


async def test_runtime_saves_the_plain_ask_and_continues_from_the_next_message():
    _RereadLC.analyze_calls = 0
    rows = Rows({"company_id": None, "resume_state": {
        "status": "active",
        "phase": "analyze",
        "inputs": {"pages": {"https://groupby.kr/positions/10761": "blocked"}},
    }})
    svc = service(rows)
    runtime = HarnessRuntime(svc, model_cls=_RereadLC)
    base = {
        "user_id": "88888888-8888-4888-8888-888888888888",
        "conversation_id": str(CONV),
        "access_mode": "ALWAYS_ASK",
        "ai": managed_ai(),
        "context": {},
    }
    first = await run(runtime, {
        **base,
        "text": "이 공고로 이력서 써줘 https://groupby.kr/positions/10761",
        "job_id": "99999999-9999-4999-8999-999999999999",
    })
    first_events = [chunk for mode, chunk in first if mode == "custom"]
    assert not any(event.get("type") == "choice" for event in first_events)
    assert any(event.get("token") == _READ_FAILED_ASK for event in first_events)
    assert [m.text for m in svc.messages if m.role == "ASSISTANT"] == [_READ_FAILED_ASK]

    second = await run(runtime, {
        **base,
        "text": _VALID_POSTING,
        "job_id": "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
    })
    second_events = [chunk for mode, chunk in second if mode == "custom"]
    assert any(
        event.get("type") == "choice" and event.get("gate") == "analyze"
        for event in second_events
    )
    saved = json.loads(rows.conversation["resume_state"])
    assert saved["inputs"]["pages"][_PASTED_POSTING] == _VALID_POSTING
    assert "text" not in saved["inputs"]
