from __future__ import annotations

import json
from typing import ClassVar
from unittest.mock import AsyncMock

import pytest
from langchain_core.messages import AIMessage

from app.domain.employer_chat import known_intent
from app.domain.errors import DomainError
from app.harness.model import StubModel
from app.harness.runtime import HarnessRuntime
from tests.harness_fakes import CONV, Rows, ScriptedLC, run, service

_BOTTLENECK_LINE = (
    "이번에는 content-strategy Step 1–3만 수행한다"
    "(기술 스택 매칭, 적합도 산정, 프로젝트 경험 재평가). "
    "Step 4 이후 섹션 수정 전략과 자기소개서 전략은 쓰지 않는다."
)


def _payload(text: str, intent: str) -> dict:
    return {
        "text": text,
        "user_id": "88888888-8888-4888-8888-888888888888",
        "conversation_id": str(CONV),
        "job_id": "99999999-9999-4999-8999-999999999999",
        "access_mode": "ALWAYS_ASK",
        "ai": None,
        "context": {},
        "intent": intent,
    }


def _saved(rows: Rows) -> dict:
    saved = rows.conversation["resume_state"]
    if isinstance(saved, str):
        saved = json.loads(saved)
    return saved


def _choice(items: list) -> dict:
    return next(
        chunk for mode, chunk in items
        if mode == "custom" and isinstance(chunk, dict) and chunk.get("type") == "choice")


def _bag(*drop: str) -> dict:
    state = {
        "status": "done",
        "inputs": {
            "job": "backend",
            "fit_posting": {"required": ["Python"], "preferred": [], "keywords": []},
        },
        "analysis": {"role": "backend"},
        "drafts": {"resume": "기존 초안"},
        "artifacts": {"note": "kept"},
        "output_targets": ["resume"],
        "tone": "technical",
    }
    for key in drop:
        state.pop(key, None)
    return state


def _assert_kept(saved: dict, source: dict) -> None:
    if source.get("inputs"):
        assert saved["inputs"]["job"] == "backend"
    if source.get("analysis"):
        assert saved["analysis"]["role"] == "backend"
    if source.get("drafts"):
        assert saved["drafts"]["resume"] == "기존 초안"
    if source.get("artifacts"):
        assert saved["artifacts"]["note"] == "kept"
    if source.get("output_targets"):
        assert saved["output_targets"] == ["resume"]
    if source.get("tone"):
        assert saved["tone"] == "technical"


async def _open(intent: str, resume_state=None):
    rows = Rows({"company_id": None, "resume_state": resume_state})
    runtime = HarnessRuntime(service(rows))
    items = await run(runtime, _payload("시작해 주세요", intent))
    return runtime, rows, items


async def _accept(runtime, intent: str, choice: dict, option_id: str):
    payload = _payload("", intent)
    payload["resume"] = {"approvalId": choice["id"], "optionId": option_id}
    return await run(runtime, payload)


async def test_match_posting_enters_scenario_a():
    _runtime, rows, items = await _open("match_posting")
    choice = _choice(items)
    saved = _saved(rows)
    assert choice["gate"] == "output_targets"
    assert saved["status"] == "active"
    assert saved["phase"] == "intake"
    assert saved["scenario"] == "A"
    assert saved["work_mode"] == "resume_based"


async def test_fit_without_inputs_enters_intake():
    source = _bag("inputs")
    _runtime, rows, items = await _open("fit", source)
    saved = _saved(rows)
    assert _choice(items)["gate"] == "output_targets"
    assert saved["phase"] == "intake"
    assert saved["scenario"] == "E"
    assert saved["work_mode"] == "resume_based"
    _assert_kept(saved, source)


async def test_fit_with_inputs_enters_analyze(monkeypatch):
    _flat_fit(monkeypatch)
    source = _bag()
    _runtime, rows, items = await _open("fit", source)
    saved = _saved(rows)
    assert _choice(items)["gate"] == "boost"
    assert saved["phase"] == "craft"
    assert saved["scenario"] == "E"
    assert saved["work_mode"] == "resume_based"
    _assert_kept(saved, source)


async def test_fit_quick_start_skips_the_analyze_card(monkeypatch):
    _flat_fit(monkeypatch)
    _runtime, rows, items = await _open("fit", _bag())
    gates = [
        chunk.get("gate")
        for mode, chunk in items
        if mode == "custom" and isinstance(chunk, dict) and chunk.get("type") == "choice"
    ]
    assert "analyze" not in gates
    assert gates[0] == "boost"
    saved = _saved(rows)
    assert saved["scenario"] == "E"
    assert saved["phase"] == "craft"
    assert _choice(items)["title"] == "점수를 한 번 더 올릴까요?"


class _SeeingLC(ScriptedLC):
    seen: ClassVar[list] = []

    async def ainvoke(self, messages, **kwargs):
        _SeeingLC.seen.append(list(messages))
        return await super().ainvoke(messages, **kwargs)


_GAPS_REPLY = (
    "부족한 점은 세 가지예요.\n"
    "1. Kafka 운영 경험: 요건의 대용량 메시징을 보여 줄 근거가 없어요.\n"
    "2. 결제 도메인: 승인 API 경험을 한 줄 더해 보세요.\n"
    "3. Kotlin: 사이드 프로젝트로 채울 수 있어요."
)


async def test_gaps_without_analysis_lists_the_gaps_in_the_chat():
    from tests.harness_fakes import managed_ai

    for source in (None, _bag("analysis")):
        rows = Rows({"company_id": None, "resume_state": source})
        _SeeingLC.seen = []
        ScriptedLC.replies = [{"content": _GAPS_REPLY}]
        payload = _payload("모아페이 백엔드 엔지니어 공고 요건에 비해 내 프로필에서 부족한 점을 알려 주세요", "gaps")
        payload["ai"] = managed_ai()
        items = await run(HarnessRuntime(service(rows), model_cls=_SeeingLC), payload)
        choices = [
            chunk for mode, chunk in items
            if mode == "custom" and isinstance(chunk, dict) and chunk.get("type") == "choice"
        ]
        assert choices == [], "no intake wizard on the first run"
        saved = rows.conversation["resume_state"]
        saved = json.loads(saved) if isinstance(saved, str) else saved
        assert (saved or {}).get("status") != "active"
        system = "\n".join(str(message.content) for message in _SeeingLC.seen[0])
        assert "빠른 시작은 부족한 점 찾기예요" in system
        assert "부족한 점을 급한 순서로 3~5개 목록으로" in system
        assert '"posting": "모아페이 백엔드 엔지니어"' in system
        said = "".join(
            str(chunk["token"]) for mode, chunk in items
            if mode == "custom" and isinstance(chunk, dict) and chunk.get("token"))
        assert said == _GAPS_REPLY
        assert [line for line in said.splitlines() if line[:2] in ("1.", "2.", "3.")], "the reply lists the gaps"


async def test_gaps_with_analysis_enters_strategy():
    source = _bag()
    _runtime, rows, items = await _open("gaps", source)
    saved = _saved(rows)
    assert _choice(items)["gate"] == "strategy"
    assert saved["phase"] == "strategy"
    assert saved["strategy"]["focus"] == "bottleneck"
    assert saved["strategy"]["steps"] == [1, 2, 3]
    _assert_kept(saved, source)


async def test_gaps_bottleneck_stops_after_strategy(monkeypatch):
    seen: list[str] = []
    calls = {"n": 0}

    async def ainvoke(self, messages, **kwargs):
        calls["n"] += 1
        for message in messages:
            content = getattr(message, "content", "")
            if isinstance(content, str):
                seen.append(content)
        if calls["n"] == 1:
            return AIMessage(content='{"valid": false}')
        return AIMessage(content='{"summary": "전략"}')

    monkeypatch.setattr(StubModel, "ainvoke", ainvoke)
    runtime, rows, items = await _open("gaps", _bag())
    saved = _saved(rows)
    assert _choice(items)["gate"] == "strategy"
    assert saved["strategy"]["focus"] == "bottleneck"
    assert saved["strategy"]["steps"] == [1, 2, 3]
    assert calls["n"] >= 2
    assert any(_BOTTLENECK_LINE in text for text in seen)
    await _accept(runtime, "gaps", _choice(items), "continue")
    assert _saved(rows)["status"] == "done"


async def test_experience_without_analysis_enters_intake():
    source = _bag("analysis")
    _runtime, rows, items = await _open("experience", source)
    saved = _saved(rows)
    assert _choice(items)["gate"] == "output_targets"
    assert saved["phase"] == "intake"
    assert saved["work_mode"] == "experience_blueprint"
    _assert_kept(saved, source)


async def test_experience_with_analysis_enters_approach():
    source = _bag()
    _runtime, rows, items = await _open("experience", source)
    saved = _saved(rows)
    assert _choice(items)["gate"] == "approach"
    assert saved["phase"] == "approach"
    assert saved["work_mode"] == "experience_blueprint"
    _assert_kept(saved, source)


async def test_boost_without_a_draft_enters_intake(monkeypatch):
    calls: list = []

    def boost_cycle(state):
        calls.append(state)
        return {}

    monkeypatch.setattr("app.harness.personal.resume.scoring.boost_cycle", boost_cycle)
    source = _bag("drafts")
    _runtime, rows, items = await _open("boost", source)
    saved = _saved(rows)
    assert calls == []
    assert _choice(items)["gate"] == "output_targets"
    assert saved["phase"] == "intake"
    assert saved["work_mode"] == "resume_based"
    assert saved.get("goto") != "p3c_boost"
    _assert_kept(saved, source)


def _flat_fit(monkeypatch):
    seen = []

    async def fake(*_args, **_kwargs):
        seen.append(1)
        return {"fitScore": 5.0, "parts": {}, "topGap": "도메인", "plan": "FREE"}

    monkeypatch.setattr("app.framework.fit_judge.judge_fit", fake)
    return seen


async def test_boost_with_a_draft_enters_p3c_boost(monkeypatch):
    _flat_fit(monkeypatch)
    source = _bag()
    _runtime, rows, items = await _open("boost", source)
    saved = _saved(rows)
    assert _choice(items)["gate"] == "boost"
    assert saved["drafts"]["resume"] == "기존 초안"
    _assert_kept(saved, source)


async def test_boost_quick_start_with_markdown_enters_p3c_boost(monkeypatch):
    _flat_fit(monkeypatch)
    source = _bag()
    source["drafts"] = {"markdown": "마크다운 초안"}
    _runtime, rows, items = await _open("boost", source)
    saved = _saved(rows)
    assert _choice(items)["gate"] == "boost"
    assert saved["drafts"]["markdown"] == "마크다운 초안"
    assert saved["phase"] != "intake"


async def test_boost_with_a_draft_does_not_reenter(monkeypatch):
    monkeypatch.setattr("app.harness.chat_turn.about_flow", AsyncMock(return_value=True))
    seen = _flat_fit(monkeypatch)
    runtime, _rows, items = await _open("boost", _bag())
    assert _choice(items)["gate"] == "boost"
    assert len(seen) == 2
    payload = _payload("다음", "boost")
    payload["job_id"] = "99999999-9999-4999-8999-999999999998"
    again = await run(runtime, payload)
    assert _choice(again)["gate"] == "review"
    assert len(seen) == 3


def test_worker_accepts_personal_quick_start_intents():
    for intent in ("match_posting", "fit", "gaps", "experience", "boost"):
        assert known_intent(intent) == intent
    with pytest.raises(DomainError):
        known_intent("nope")


async def test_find_postings_returns_the_ranked_list(monkeypatch):
    async def fake(_db, _user_id, _inputs, job_id=None, access=None):
        return {
            "items": [{
                "postingId": "p1",
                "company": "모아페이",
                "title": "백엔드 엔지니어",
                "location": "서울",
                "fitScore": 8.2,
                "similarity": 0.91,
            }],
            "text": "조건에 맞는 공고예요.\n1. 모아페이 · 백엔드 엔지니어 · 서울 · 적합도 8.2점",
            "scored": 1,
        }

    monkeypatch.setattr("app.domain.services.posting_match.run_quick_match", fake)
    _runtime, rows, items = await _open(
        "find_postings",
    )
    assert rows.conversation.get("resume_state") in (None, "null")
    tokens = [
        chunk.get("token") for mode, chunk in items
        if mode == "custom" and isinstance(chunk, dict) and chunk.get("token")
    ]
    assert any("모아페이" in token for token in tokens)
    assert not any(
        mode == "custom" and isinstance(chunk, dict) and chunk.get("type") == "choice"
        for mode, chunk in items)


async def test_employer_conversation_does_not_enter_the_resume_flow():
    ScriptedLC.replies = [{"content": "공고 초안"}]
    ScriptedLC.bound = []
    rows = Rows({
        "company_id": "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        "resume_state": None,
    })
    items = await run(
        HarnessRuntime(service(rows), model_cls=ScriptedLC),
        {**_payload("공고", "fit"), "ai": {
            "provider": "OPENAI", "model": "managed", "effort": "LOW",
        }},
    )
    assert rows.conversation["resume_state"] is None
    assert not any(
        mode == "custom" and isinstance(chunk, dict) and chunk.get("type") == "choice"
        for mode, chunk in items)
