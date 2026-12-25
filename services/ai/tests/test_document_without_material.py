from __future__ import annotations

import json

import pytest
from langgraph.types import Command

from app.domain import a2ui
from app.harness.personal import tools
from app.harness.personal.resume import gates, phase_model
from app.harness.personal.resume import graph as resume_graph
from app.harness.personal.resume.progress import analyze_steps
from app.harness.runtime import HarnessRuntime
from app.harness.tools import ToolContext
from tests.harness_fakes import CONV, USER, Rows, ScriptedLC, run, service
from tests.test_harness_resume import _Approvals, _base, _config, _graph, _PhaseModel
from tests.test_harness_runtime import _payload
from tests.test_resume_boost import _pull

_ASK = (
    "Create a short cover letter document for a backend job, three sentences, in Korean."
)
_SHELLS = {
    "jobs": {"read_error": "no posting supplied"},
    "github": {"username": None, "repos_scanned": 0, "matched_repos": []},
    "resume": {},
}
_TOOL = next(item for item in tools.PERSONAL_TOOLS if item.name == "start_document")


def test_empty_shells_add_no_step():
    for analysis in (_SHELLS, {"jobs": {"required": [], "company": ""}, "github": {}}):
        assert [key for key, _ in analyze_steps({}, analysis)[0]] == ["resume"]


@pytest.mark.parametrize("analysis, step", [
    ({"jobs": {"required": ["Kotlin"]}}, "posting"),
    ({"jobs": [{"title": "백엔드"}]}, "posting"),
    ({"github": {"username": "kim"}}, "github"),
    ({"github": {"repos_scanned": 3}}, "github"),
])
def test_found_material_adds_its_step(analysis, step):
    assert step in [key for key, _ in analyze_steps({}, analysis)[0]]


def _todos(events):
    return [[(i["id"], i["state"]) for i in e["items"]] for e in events if e.get("type") == "todo"]


async def _analyze(analysis, inputs):
    graph = _graph(_Approvals(), model=_PhaseModel({"analyze": analysis}))
    state = _base(phase="analyze", work_mode="resume_based", inputs=inputs)
    return (await _pull(graph, state, _config()))[1]


async def test_nothing_given_ticks_no_step_and_says_no_read_failure():
    events = await _analyze(_SHELLS, {})
    assert _todos(events)[-1] == []
    assert not [e for e in events if e.get("type") == "tool"]
    assert resume_graph._READ_FAILED_ASK not in [e.get("token") for e in events]


async def test_an_unreadable_posting_gets_one_answer():
    events = await _analyze(
        {"jobs": {"read_error": "로그인이 필요한 영역"}},
        {"pages": {"https://moapay.kr/jobs/1": "공고"}, "markdown": "Kotlin 개발"},
    )
    assert [e["token"] for e in events if "token" in e] == [resume_graph._READ_FAILED_ASK]
    assert [(e["name"], e["state"]) for e in events if e.get("type") == "tool"] == [
        ("read_resume", "ok"), ("analyze_posting", "err")]
    assert _todos(events)[-1] == [("resume", "done")]
    assert not [e for e in events if e.get("type") == "notice"]


class _Materials(Rows):
    def __init__(self, found: bool = False, fail: bool = False):
        super().__init__()
        self.found, self.fail = found, fail

    async def fetchrow(self, sql, *args):
        if "AS found" in sql:
            if self.fail:
                raise RuntimeError("db down")
            return {"found": self.found}
        if "google_integrations" in sql:
            return dict.fromkeys(("gmail", "calendar", "drive", "notion", "github"), False)
        return await super().fetchrow(sql, *args)


async def _start(db, args=None, text=_ASK):
    ctx = ToolContext(
        user_id=str(USER), company_id=None, conversation_id=str(CONV),
        job_id="job-1", tool_call_id="call-1", db=db, core=None, user_text=text,
    )
    return await _TOOL.run(ctx, _TOOL.args_model.model_validate(args or {}))


async def test_start_document_with_nothing_starts_no_flow():
    db = _Materials()
    result = await _start(db, {"targets": ["cover_letter"]})
    assert result["error"] == "NOTHING_TO_START_FROM"
    assert result["note"].startswith("[시스템] 아직 서류를 쓸 자료가 없어요.")
    assert db.executed == [] and db.approvals == {}


# A source row and a GitHub link row both reach the tool as the query's one `found`.
@pytest.mark.parametrize("db, args, text", [
    (_Materials(found=True), None, _ASK),
    (_Materials(), None, _ASK + " https://moapay.kr/jobs/1"),
    (_Materials(), {"experience_in_message": True}, _ASK),
    (_Materials(fail=True), None, _ASK),
])
async def test_start_document_starts_when_there_is_something_or_any_doubt(db, args, text):
    result = await _start(db, args, text)
    assert isinstance(result, Command) and result.goto == "resume_flow"


def test_the_material_query_counts_only_live_rows():
    for part in ("FROM sources", "status <> 'ARCHIVED'", "NOT archived", "ai_read",
                 "deleted_at IS NULL"):
        assert part in tools._HAS_MATERIAL


async def test_experience_in_the_message_becomes_the_resume_source():
    text = "Kotlin으로 결제 API를 3년 운영했어요. 자기소개서를 써줘."
    result = await _start(_Materials(), {"experience_in_message": True}, text)
    inputs = result.update["resume"]["inputs"]
    assert await phase_model.resume_source_for(None, {"inputs": inputs}) == ("conversation", text)


def test_model_mistakes_in_the_args_do_not_break_the_call():
    args = _TOOL.args_model.model_validate(
        {"targets": ["cv", "cover_letter"], "experience_in_message": None})
    assert (args.targets, args.experience_in_message) == (["cover_letter"], False)
    assert _TOOL.args_model.model_validate({"targets": "resume"}).targets == ["resume"]
    assert _TOOL.args_model.model_validate({"targets": None}).targets == []


async def test_said_targets_are_chosen_on_the_card():
    result = await _start(
        _Materials(found=True), {"targets": ["cover_letter", "resume", "cover_letter"]})
    state = result.update["resume"]
    assert state["output_targets"] == ["resume", "cover_letter"]

    state = {**_base(), "output_targets": ["cover_letter"]}
    event = gates._choice(state, "output_targets", auto=False)
    assert event["selected"] == ["cover_letter"]
    assert event["recommended"] == "cover_letter"
    surface = json.dumps(a2ui.surfaces("choice", event), ensure_ascii=False)
    assert '"selected": {"q": ["cover_letter"]}' in surface
    assert gates._auto_answer("output_targets", state)["option_ids"] == [
        "submit", "cover_letter", "preserve"]

    plain = gates._choice(_base(), "output_targets", auto=False)
    assert plain == {
        "type": "choice",
        "id": plain["id"],
        "kind": "RESUME_GATE",
        "title": "무엇을 만들까요?",
        "gate": "output_targets",
        "recommended": "resume",
        "options": [
            {"id": "resume", "label": "이력서"},
            {"id": "portfolio", "label": "포트폴리오"},
            {"id": "cover_letter", "label": "자기소개서"},
            {"id": "cancel", "label": "닫기"},
        ],
        "multiple": True,
        "submit": {"label": "다음"},
    }


async def test_the_whole_turn_answers_once_and_ends_done():
    said = "이력서 파일을 올리거나 경력을 메시지에 적어 주세요."
    ScriptedLC.replies = [
        {"tool_calls": [{"name": "start_document", "id": "c1", "type": "tool_call",
                         "args": {"targets": ["cover_letter"]}}]},
        {"content": said},
    ]
    ScriptedLC.bound = []
    db = _Materials()
    svc = service(db)
    items = await run(HarnessRuntime(svc, model_cls=ScriptedLC), _payload(_ASK))
    events = [chunk for mode, chunk in items if mode == "custom"]
    assert [e["token"] for e in events if "token" in e] == [said]
    assert not [e for e in events if e.get("type") in ("choice", "approval", "done")]
    assert svc.messages[-1].text == said
    assert items[-1][1]["operation"].status == "SUCCEEDED"
    assert db.approvals == {}
    assert not any("resume_state" in sql for sql, _ in db.executed)
    assert ScriptedLC.replies == []
