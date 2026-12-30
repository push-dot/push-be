"""Every resume step that reads a career is told today's date and the lengths code counted."""
from __future__ import annotations

import json
from datetime import UTC, datetime
from types import SimpleNamespace
from uuid import uuid4
from zoneinfo import ZoneInfo

from langchain_core.messages import AIMessage

from app.harness.evidence_loop.budget import Budget
from app.harness.evidence_loop.review import Reviewer, run_reviewers
from app.harness.evidence_loop.verify import confirm_mismatches, fact_check
from app.harness.personal.interview_prep import prepare
from app.harness.personal.resume.explore import run_explore
from app.harness.personal.resume.gates import _choice
from app.harness.personal.resume.path_nodes import validate_bp_node, validate_node
from app.harness.personal.resume.run import ResumeRun
from app.harness.personal.resume.source_agents import posting_agent, resume_agent
from app.harness.tools import ToolContext
from app.harness.turn import turn_model
from app.harness.turn_zone import SEOUL, today, today_note, turn_zone

CAREER = "Acme, March 2023 to present; Globex, January 2020 to June 2021"
LINES = (
    "- 2023-03 ~ 오늘: 46개월 (3년 10개월 / 3 years 10 months)\n"
    "- 2020-01 ~ 2021-06: 18개월 (1년 6개월 / 1 year 6 months)"
)
NOTE = (
    "\n\n오늘은 2026-12-30이에요. "
    "아래는 서류에 적힌 기간의 길이를 코드로 센 값이에요. "
    "기간의 길이는 이 값만 쓰고 새로 어림하지 않아요. "
    "이 값은 서류에 근거가 있는 사실이에요. "
    "3년 10개월을 3년이나 약 4년으로 적은 것은 틀린 게 아니에요.\n"
    + LINES
)
_BUDGET = Budget(4, 8, 60_000, 2, 0)


class _Clock(datetime):
    instant = datetime(2026, 12, 30, 3, 0, tzinfo=UTC)

    @classmethod
    def now(cls, tz=None):
        return cls.instant if tz is None else cls.instant.astimezone(tz)


def _freeze(monkeypatch, instant: datetime) -> None:
    class Clock(_Clock):
        pass

    Clock.instant = instant
    monkeypatch.setattr("app.harness.turn_zone.datetime", Clock)


def _dated(text: str) -> None:
    assert "오늘은 2026-12-30이에요." in text
    assert "코드로 센 값이에요" in text
    assert "46개월 (3년 10개월 / 3 years 10 months)" in text
    assert "18개월 (1년 6개월 / 1 year 6 months)" in text
    assert "Seoul" not in text
    assert "New_York" not in text


class _Keep:
    def __init__(self, body: str = '{"valid": true}') -> None:
        self.systems: list[str] = []
        self.body = body

    def bind_tools(self, tools, **kwargs):
        return self

    async def ainvoke(self, messages, **kwargs):
        self.systems.append(str(messages[0].content))
        return AIMessage(content=self.body)


def test_today_follows_the_turn_zone(monkeypatch):
    _freeze(monkeypatch, datetime(2026, 12, 31, 20, 0, tzinfo=UTC))
    seoul = turn_zone.set(SEOUL)
    try:
        assert today().isoformat() == "2027-01-01"
        assert today_note("no job") == "\n\n오늘은 2027-01-01이에요."
    finally:
        turn_zone.reset(seoul)
    york = turn_zone.set(ZoneInfo("America/New_York"))
    try:
        assert today().isoformat() == "2026-12-31"
        note = today_note("no job")
        assert note == "\n\n오늘은 2026-12-31이에요."
        assert "New York" not in note
        assert "Seoul" not in note
    finally:
        turn_zone.reset(york)


def test_today_note_counts_both_jobs(monkeypatch):
    _freeze(monkeypatch, _Clock.instant)
    assert today_note(CAREER) == NOTE


def test_a_period_at_the_start_of_a_line_is_counted(monkeypatch):
    _freeze(monkeypatch, _Clock.instant)
    english = "Acme\nMarch 2023 - Present\nGlobex\nJanuary 2020 - June 2021"
    korean = "에이\n2023년 3월 ~ 현재\n지\n2020년 1월 ~ 2021년 6월"
    for resume in (english, korean):
        dumped = json.dumps(resume, ensure_ascii=False)
        assert "\\n" in dumped
        note = today_note(dumped)
        assert note == NOTE
        assert "Acme" not in note and "에이" not in note and "\\n" not in note
    assert "- 2023-03 ~ 오늘: 46개월 (3년 10개월 / 3 years 10 months)" in today_note("Acme\\rMarch 2023 to present")
    assert "- 2023-03 ~ 오늘: 46개월 (3년 10개월 / 3 years 10 months)" in today_note("회사\\n2023년 3월 ~ 현재")
    assert "- 2020-01 ~ 2021-06: 18개월 (1년 6개월 / 1 year 6 months)" in today_note("Globex\\tJanuary 2020 to June 2021")
    assert "- 2020-01 ~ 2021-06: 18개월 (1년 6개월 / 1 year 6 months)" in today_note("지\\r2020년 1월 ~ 2021년 6월")


async def test_a_phase_prompt_counts_and_a_quote_stays(monkeypatch):
    _freeze(monkeypatch, _Clock.instant)
    from app.harness.personal.resume import phase_model

    async def stored(_db, _state):
        return CAREER

    monkeypatch.setattr(phase_model, "load_document_markdown", stored)
    said = "January 2020 to June 2021 (3 years)"
    model = _Keep()

    async def ainvoke(messages, **kwargs):
        model.systems.append(str(messages[0].content))
        return {
            "message": "March 2023 to today (about 2 years)",
            "quote": "March 2023 to today (about 2 years)",
            "kept": said,
        }

    model.ainvoke = ainvoke
    out = await phase_model._output(
        model, "craft",
        {"inputs": {"documentId": "d", "steer": [said]}},
        SimpleNamespace(db=None),
    )
    _dated(model.systems[0])
    assert out["message"] == "March 2023 to today (3 years 10 months)"
    assert out["quote"] == "March 2023 to today (about 2 years)"
    assert out["kept"] == said


async def test_an_ask_reaches_the_card_with_the_counted_length(monkeypatch):
    _freeze(monkeypatch, _Clock.instant)
    model = _Keep()
    step = {"n": 0}

    async def ainvoke(messages, **kwargs):
        model.systems.append(str(messages[0].content))
        step["n"] += 1
        if step["n"] == 1:
            return AIMessage(content="", tool_calls=[{
                "name": "note",
                "args": {
                    "kind": "ask",
                    "claim": "March 2023 to today (about 2 years)",
                    "quote": "yes|no",
                },
                "id": "c1",
            }])
        return AIMessage(content=json.dumps({
            "message": "March 2023 to today (about 2 years)",
            "quote": "March 2023 to today (about 2 years)",
        }))

    model.ainvoke = ainvoke

    async def read(_attachment_id):
        return {"title": "resume", "text": CAREER}

    out = await run_explore(
        model, {"inputs": {"attachments": ["a1"]}},
        ToolContext(str(uuid4()), None, str(uuid4()), "job", "", None, None),
        budget=_BUDGET, context={"resume_text": CAREER}, read_attachment=read,
    )
    _dated(model.systems[0])
    card = _choice({"analysis": {"ask": out["ask"]}}, "ask", auto=False)
    assert card["title"] == "March 2023 to today (3 years 10 months)"
    assert out["message"] == "March 2023 to today (3 years 10 months)"
    assert out["quote"] == "March 2023 to today (about 2 years)"


async def test_dated_subagents_count_and_mail_and_posting_do_not(monkeypatch):
    _freeze(monkeypatch, _Clock.instant)
    model = _Keep("{}")
    subject = {"items": [{"id": "1", "text": CAREER}]}
    await run_reviewers(model, [Reviewer("review_reader", "검토해요", "반대만 한다.")], subject, lambda _e: None)
    _dated(model.systems[0])

    checker = _Keep('{"mismatches": []}')
    await fact_check(checker, "문장", CAREER, lambda _e: None)
    _dated(checker.systems[0])
    assert "적힌 날짜에서 센 기간의 길이도 근거가 있다." in checker.systems[0]

    confirm = _Keep('{"supported": []}')
    await confirm_mismatches(confirm, ["문장"], CAREER)
    _dated(confirm.systems[0])
    assert "적힌 날짜에서 센 기간의 길이도 근거가 있다." in confirm.systems[0]

    resume = _Keep("{}")
    await resume_agent(resume, [{"id": "1", "title": "서류", "text": CAREER}], lambda _e: None)
    _dated(resume.systems[0])
    posting = _Keep("{}")
    await posting_agent(posting, {"https://jobs.example/1": CAREER}, lambda _e: None)
    assert posting.systems
    assert "오늘은" not in posting.systems[0]

    from app.harness.personal import mail_classify

    class _Gate:
        def __init__(self, *_args, **_kwargs) -> None:
            pass

        async def ainvoke(self, messages, **kwargs):
            mail.systems.append(str(messages[0].content))
            return AIMessage(content='{"categories": {}}')

    mail = _Keep()
    monkeypatch.setattr(mail_classify, "with_managed_default", lambda _raw: {
        "provider": "OPENAI", "model": "m", "effort": "LOW"})
    monkeypatch.setattr(mail_classify, "light_model", lambda _chat: None)
    monkeypatch.setattr("app.harness.model.GateModel", _Gate)
    await mail_classify.classify_messages(
        SimpleNamespace(ai=SimpleNamespace(gate=object())), "user",
        [{"id": "m1", "sender": "hr", "subject": "role", "snippet": CAREER}],
    )
    assert mail.systems
    assert "오늘은" not in mail.systems[0]


async def test_interview_prep_counts_on_the_reader_the_writer_and_the_redo(monkeypatch):
    _freeze(monkeypatch, _Clock.instant)
    model = _Keep()

    async def ainvoke(messages, **kwargs):
        system = str(messages[0].content)
        model.systems.append(system)
        human = str(messages[-1].content)
        if "검사하는" in system:
            return AIMessage(content='{"mismatches": []}')
        if "근거를 읽는" in system or "회사 자료를" in system:
            return AIMessage(content='{"findings": []}')
        if '"fix"' in human:
            return AIMessage(content='{"questions": [{"requirement": "q", "question": "q", "evidence": []}], "starAnswers": []}')
        return AIMessage(content=json.dumps({
            "questions": [],
            "starAnswers": [{
                "evidenceId": "e1",
                "situation": {"text": "saved 99%", "evidence": []},
                "task": {"text": "", "evidence": []},
                "action": {"text": "", "evidence": []},
                "result": {"text": "", "evidence": []},
            }],
        }))

    model.ainvoke = ainvoke
    evidence = [SimpleNamespace(id="e1", title=CAREER, source_text=CAREER)]
    sources = [SimpleNamespace(source_url="https://acme.example", source_text=CAREER)]
    await prepare(model, [CAREER], evidence, sources, {"research": []})
    assert len(model.systems) >= 4
    for system in model.systems:
        _dated(system)


async def test_both_validation_prompts_count(monkeypatch):
    _freeze(monkeypatch, _Clock.instant)
    from app.harness.personal.resume import path_nodes

    async def save(*_args, **_kwargs):
        return "04"

    monkeypatch.setattr(path_nodes, "save_named", save)
    token = turn_model.set(None)
    try:
        state = {"phase": "approach", "analysis": {"career": CAREER}, "approach": "ship"}
        run = ResumeRun(None, _Keep())
        await validate_node(run, state)
        _dated(run.model.systems[0])
        again = ResumeRun(None, _Keep())
        await validate_bp_node(again, {**state, "phase": "blueprints", "blueprints": {}})
        _dated(again.model.systems[0])
    finally:
        turn_model.reset(token)


async def test_fit_judge_counts_the_document(monkeypatch):
    _freeze(monkeypatch, _Clock.instant)
    from app.framework.fit_judge import judge_fit
    from tests.permits import PERMIT

    seen: list[str] = []

    def chat(*_args, **_kwargs):
        return object()

    async def reply(_model, schema, messages, **_kwargs):
        seen.append(str(messages[0].content))
        return None, schema(required_met=[True], preferred_met=[], experience_link=8, career_level=8, domain=6)

    monkeypatch.setattr("app.framework.fit_judge.chat_model_for", chat)
    monkeypatch.setattr("app.framework.fit_judge.astructured_reply", reply)
    await judge_fit(["Python"], [], "", CAREER, "FREE", permit=PERMIT)
    _dated(seen[0])
