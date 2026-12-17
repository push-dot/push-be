from __future__ import annotations

import json

import pytest
from langchain_core.messages import AIMessage
from langgraph.checkpoint.memory import MemorySaver
from langgraph.types import Command

from app.graphs.resume_prompt import phase_prompt_for_harness
from app.harness.core_client import CoreClient
from app.harness.personal.resume.drafts import draft_text
from app.harness.personal.resume.graph import _choice, _must_stop, build_resume_graph
from app.harness.registry import REGISTRY
from app.harness.router import select_harness
from app.harness.tools import ToolContext
from tests.fakes import data_json
from tests.r2_fake import STORE

_ORDER = (
    "mode_select", "output_targets", "tone", "intake",
    "analyze", "strategy", "craft", "review", "publish", "present",
)


class _Approvals:
    def __init__(self):
        self.rows = {}
        self.files = {}
        self.sql = []
        self.calls = []

    def q(self):
        return self

    async def fetchrow(self, sql, *args):
        return self.rows.get(str(args[0]))

    async def execute(self, sql, *args):
        self.sql.append(sql)
        self.calls.append((sql, args))
        if "workspace_files" in sql:
            self.files[args[1]] = args[2]
            return "INSERT 1"
        self.rows[str(args[0])] = {"id": args[0]}
        return "INSERT 1"


class _PhaseModel:
    def __init__(self, outputs=None):
        self.outputs = outputs or {}
        self.calls = []

    async def ainvoke(self, messages, **kwargs):
        phase = data_json(messages[-1].content)["phase"]
        self.calls.append(phase)
        return AIMessage(content=json.dumps(self.outputs.get(phase) or {"summary": phase}))


def _graph(db, poster=None, model=None):
    return build_resume_graph(MemorySaver(), model=model or _PhaseModel(), db=db)


@pytest.fixture(autouse=True)
def _flat_fit(monkeypatch):
    async def fake(*_args, **_kwargs):
        return {"fitScore": 5.0, "parts": {}, "topGap": "도메인", "plan": "FREE"}

    monkeypatch.setattr("app.framework.fit_judge.judge_fit", fake)


def _config():
    return {"configurable": {"thread_id": "conv-1:resume"}}


def _base(**extra):
    state = {
        "status": "active",
        "phase": "mode_select",
        "access_mode": "ALWAYS_ASK",
        "conversation_id": "conv-1",
        "user_id": "user-1",
        "job_id": "job-1",
        "inputs": {},
    }
    state.update(extra)
    return state


async def _run(graph, payload, config):
    async for _mode, _chunk in graph.astream(payload, config, stream_mode=["custom", "values"]):
        pass
    snap = await graph.aget_state(config)
    events = []
    for task in snap.tasks:
        for item in getattr(task, "interrupts", ()) or ():
            pass
    # custom events are not on the snapshot; collect them from a second pass? no.
    return snap


async def _drive(graph, config, first):
    posted = []
    seen = []
    payload = first
    for _ in range(24):
        events = []
        async for mode, chunk in graph.astream(payload, config, stream_mode=["custom", "values"]):
            if mode == "custom" and isinstance(chunk, dict):
                events.append(chunk)
        snap = await graph.aget_state(config)
        seen.append((events, snap))
        if snap.next:
            choice = next((event for event in reversed(events) if event.get("type") == "choice" and not event.get("auto")), None)
            option = choice["recommended"] if choice is not None else "continue"
            payload = Command(resume={"option_id": option})
            continue
        if snap.values.get("status") in {"done", "cancelled"}:
            break
        payload = {}
    return seen


def test_harness_prompt_skips_file_rules():
    text = phase_prompt_for_harness("analyze")
    assert "파일시스템 도구가 있는" not in text
    assert "resume-parser" in text or "Phase 1" in text


_VOICE = "합니다체. 담백한 1인칭 설명형. 주어를 반복하지 않는다."


def test_craft_prompt_includes_writing_voice():
    assert _VOICE in phase_prompt_for_harness("craft")


def test_analyze_prompt_excludes_writing_voice():
    assert _VOICE not in phase_prompt_for_harness("analyze")


def test_blueprint_prompt_includes_experience_blueprints():
    text = phase_prompt_for_harness("blueprints")
    assert "최소 2개의 질문" in text
    assert "최소 2개의 질문" not in phase_prompt_for_harness("strategy")


def test_phase_nodes_cover_p0_through_p6():
    graph = _graph(_Approvals())
    names = set(graph.nodes)
    assert {
        "p0_mode", "g0", "p0i_intake", "g_output_targets", "g_tone", "g_intake",
        "p1_analyze", "g1", "p2_strategy", "g2", "p3_craft", "g3", "p3c_boost", "p3c_cycle",
        "p4a_review", "g4a", "p5_publish", "p6_present", "g6",
    } <= names


async def test_two_targets_produce_two_finals_and_two_pdfs():
    db = _Approvals()
    graph = _graph(db, model=_PhaseModel({"publish": {"markdown": "# 서류"}}))
    config = _config()
    await _run(graph, _base(phase="publish", output_targets=["resume", "portfolio"]), config)
    snap = await graph.aget_state(config)
    assert "05_final_resume.md" in snap.values["artifacts"]
    assert "05_final_portfolio.md" in snap.values["artifacts"]
    assert "05_final_resume.pdf" in db.files
    assert "05_final_portfolio.pdf" in db.files


async def test_output_targets_gate_keeps_option_ids():
    graph = _graph(_Approvals())
    config = _config()
    await _run(graph, _base(), config)
    await _run(graph, Command(resume={"option_id": "resume_based"}), config)
    await _run(graph, {}, config)
    await _run(graph, Command(resume={"option_ids": ["portfolio", "resume"]}), config)
    snap = await graph.aget_state(config)
    assert snap.values["output_targets"] == ["portfolio", "resume"]


async def test_stops_at_every_gate_with_a_choice_in_auto():
    posted = []

    async def poster(payload):
        posted.append(payload)

    graph = _graph(_Approvals(), poster)
    seen = await _drive(graph, _config(), _base(
        inputs={"posting": {"company": "모아페이", "title": "백엔드", "requirements": ["Python"]}},
    ))
    gates = [
        event["gate"]
        for events, snap in seen
        for event in events
        if event.get("type") == "choice" and snap.next
    ]
    assert gates == [
        "mode_select", "output_targets", "tone", "intake",
        "analyze", "strategy", "boost",
        "review",
    ]
    assert seen[-1][1].values["status"] == "done"


async def test_resuming_a_gate_does_not_rerun_the_phase_model():
    model = _PhaseModel()
    graph = _graph(_Approvals(), model=model)
    config = _config()
    await _run(graph, _base(), config)
    await _run(graph, Command(resume={"option_id": "resume_based"}), config)
    snap = await graph.aget_state(config)
    assert model.calls == ["mode_select"]
    assert snap.values["phase"] == "intake"


async def test_phase_output_is_saved_to_workspace_files():
    db = _Approvals()
    graph = _graph(db, model=_PhaseModel({"analyze": {"name": "김"}}))
    config = _config()
    await _run(graph, _base(phase="analyze"), config)
    snap = await graph.aget_state(config)
    file_id = snap.values["artifacts"]["01_parsed_resume.json"]
    assert db.files["01_parsed_resume.json"]
    assert len(file_id) == 36


async def test_template_choice_reaches_the_pdf_renderer():
    import io

    from pypdf import PdfReader

    db = _Approvals()
    model = _PhaseModel({"publish": {"markdown": "# 이력서\n백엔드"}})
    graph = _graph(db, model=model)
    config = _config()
    await _run(graph, _base(phase="review"), config)
    await _run(graph, Command(resume={"option_id": "ATS"}), config)
    chosen = await graph.aget_state(config)
    assert chosen.values["template"] == "ATS"
    assert chosen.values["phase"] == "publish"
    await _run(graph, {}, config)
    text = "\n".join(
        page.extract_text() or ""
        for page in PdfReader(io.BytesIO(STORE[db.files["05_final_resume.pdf"]])).pages)
    assert "ATS" in text
    assert "백엔드" in text


async def test_compact_choice_document_template_matches_the_pdf():
    import io
    from types import SimpleNamespace
    from uuid import UUID, uuid4

    from pypdf import PdfReader

    from app.db import NotFoundError
    from app.domain.services.document import DocumentService
    from app.harness.personal.tools import bound_services
    from tests.stubs import FakeDB

    class _Store:
        def __init__(self):
            self.docs = {}
            self.versions = []

        async def create(self, doc):
            self.docs[doc.id] = doc

        async def get(self, user_id, id_):
            doc = self.docs.get(id_)
            if doc is None or doc.user_id != user_id:
                raise NotFoundError()
            return doc

        async def update(self, doc, expected):
            current = self.docs[doc.id]
            if current.revision != expected:
                raise RuntimeError("revision")
            self.docs[doc.id] = doc

        async def next_version_number(self, document_id):
            return 1 + sum(1 for v in self.versions if v.document_id == document_id)

        async def create_version(self, version):
            self.versions.append(version)

    class _Workspace(_Approvals):
        async def fetchrow(self, sql, *args):
            if "workspace_files" in sql:
                body = self.files.get(args[1])
                if not isinstance(body, str):
                    return None
                return {"body": body}
            return self.rows.get(str(args[0]))

    user_id = str(uuid4())
    db = _Workspace()
    store = _Store()
    docs = DocumentService(FakeDB(), None, None)
    docs.documents = store
    token = bound_services.set(SimpleNamespace(document_svc=docs))
    try:
        graph = _graph(db, model=_PhaseModel({"publish": {"markdown": "# 이력서\n백엔드"}}))
        config = _config()
        await _run(graph, _base(phase="review", user_id=user_id), config)
        await _run(graph, Command(resume={"option_id": "COMPACT"}), config)
        await _run(graph, {}, config)
        text = "\n".join(
            page.extract_text() or ""
            for page in PdfReader(io.BytesIO(STORE[db.files["05_final_resume.pdf"]])).pages)
        stored = next(
            name for name in ("SIMPLE", "MODERN", "CREATIVE", "ATS") if name in text)
        doc = next(iter(store.docs.values()))
        assert doc.template == stored
        doc.template = "SIMPLE"
        from app.infrastructure.resume_workspace import _sync_documents_db

        await _sync_documents_db(
            SimpleNamespace(db=db, document_svc=docs),
            UUID(user_id),
            SimpleNamespace(id="conv-1", title=""),
            ["05_final_resume.md"],
            "COMPACT",
        )
        assert next(iter(store.docs.values())).template == stored
    finally:
        bound_services.reset(token)


async def test_bypass_auto_picks_recommended():
    graph = _graph(_Approvals(), None)
    config = _config()
    events = []
    async for mode, chunk in graph.astream(
        _base(access_mode="BYPASS", inputs={"attachments": ["resume.pdf"]}),
        config,
        stream_mode=["custom", "values"],
    ):
        if mode == "custom":
            events.append(chunk)
    snap = await graph.aget_state(config)
    assert snap.next
    choices = [event for event in events if event.get("type") == "choice"]
    assert choices[0]["gate"] == "mode_select"
    assert "auto" not in choices[0]
    await _run(graph, Command(resume={"option_id": "resume_based"}), config)
    later = []
    for _ in range(8):
        step = []
        async for mode, chunk in graph.astream({}, config, stream_mode=["custom", "values"]):
            if mode == "custom" and isinstance(chunk, dict):
                step.append(chunk)
        snap = await graph.aget_state(config)
        later.extend(step)
        if snap.values.get("status") == "done" or snap.next:
            break
    assert any(event.get("auto") is True for event in later)
    assert not any(event.get("gate") == "intake" and event.get("auto") is not True for event in later)


async def test_bypass_empty_inputs_stops_at_intake():
    graph = _graph(_Approvals(), None)
    config = _config()
    await _run(graph, _base(access_mode="BYPASS", inputs={}), config)
    await _run(graph, Command(resume={"option_id": "resume_based"}), config)
    events = []
    async for mode, chunk in graph.astream({}, config, stream_mode=["custom", "values"]):
        if mode == "custom" and isinstance(chunk, dict):
            events.append(chunk)
    snap = await graph.aget_state(config)
    assert snap.next
    choices = [event for event in events if event.get("type") == "choice"]
    assert choices[0]["gate"] == "intake"
    assert "auto" not in choices[0]


async def test_scenario_c_skips_strategy():
    posted = []

    async def poster(payload):
        posted.append(payload)

    graph = _graph(_Approvals(), poster)
    config = _config()
    answers = {}
    payload = _base(scenario="C")
    gates = []
    for _ in range(16):
        events = []
        async for mode, chunk in graph.astream(payload, config, stream_mode=["custom", "values"]):
            if mode == "custom" and isinstance(chunk, dict):
                events.append(chunk)
        snap = await graph.aget_state(config)
        if snap.next:
            choice = next(event for event in reversed(events) if event.get("type") == "choice" and not event.get("auto"))
            gates.append(choice["gate"])
            option = answers.get(choice["gate"], choice["recommended"])
            payload = Command(resume={"option_id": option})
            continue
        if snap.values.get("status") == "done":
            break
        payload = {}
    assert "strategy" not in gates
    assert "craft" not in gates
    assert "review" in gates


async def test_cancel_text_ends_flow():
    graph = _graph(_Approvals(), None)
    config = _config()
    await _run(graph, _base(), config)
    await _run(graph, Command(resume={"text": "그만할래"}), config)
    snap = await graph.aget_state(config)
    assert snap.values["status"] == "cancelled"
    assert select_harness({"resume_state": {"status": snap.values["status"]}}).id == "personal"


async def test_free_text_answers_gate():
    graph = _graph(_Approvals(), None)
    config = _config()
    await _run(graph, _base(), config)
    await _run(graph, Command(resume={"option_id": "resume_based"}), config)
    await _run(graph, {}, config)
    snap = await graph.aget_state(config)
    assert snap.next
    await _run(graph, Command(resume={"text": "경력 두 개만"}), config)
    snap = await graph.aget_state(config)
    assert snap.values["inputs"]["gate_text"] == "경력 두 개만"
    assert snap.values["phase"] == "intake"


async def test_new_document_while_active_asks():
    tool = next(tool for tool in REGISTRY["personal"].tools if tool.name == "start_document")

    class DB:
        def __init__(self):
            self.wrote = []

        def q(self):
            return self

        async def fetchrow(self, sql, *args):
            return {"resume_state": {"status": "active", "phase": "intake"}}

        async def execute(self, sql, *args):
            if "resume_state" in sql:
                raise AssertionError("active flow must ask before reset")
            self.wrote.append(sql)

    db = DB()
    result = await tool.run(ToolContext(
        user_id="user-1",
        company_id=None,
        conversation_id="conv-1",
        job_id="job-1",
        tool_call_id="call-1",
        db=db,
        core=CoreClient("http://core.test", "secret"),
    ), tool.args_model.model_validate({}))
    assert result["choice"]["options"][-1] == {"id": "cancel", "label": "새로 시작하기"}
    assert any("INSERT INTO approvals" in sql for sql in db.wrote)


_GATE_QUESTIONS = {
    "mode_select": "어떻게 진행할까요?",
    "output_targets": "무엇을 만들까요?",
    "tone": "어떤 말투로 쓸까요?",
    "intake": "이대로 분석을 시작할까요?",
    "analyze": "이 공고에 맞춰 이력서를 고칠까요?",
    "strategy": "이 전략대로 초안을 쓸까요?",
    "boost": "점수를 한 번 더 올릴까요?",
    "review": "어떤 디자인으로 만들까요?",
}


async def test_gate_title_is_the_question():
    graph = _graph(_Approvals())
    seen = await _drive(graph, _config(), _base(
        inputs={"posting": {"company": "모아페이", "title": "백엔드", "requirements": ["Python"]}},
    ))
    titles = {
        event["gate"]: event["title"]
        for events, snap in seen
        for event in events
        if event.get("type") == "choice" and snap.next
    }
    assert titles == _GATE_QUESTIONS


async def _until_done(graph, config, payload):
    gates = []
    titles = {}
    for _ in range(16):
        events = []
        async for mode, chunk in graph.astream(payload, config, stream_mode=["custom", "values"]):
            if mode == "custom" and isinstance(chunk, dict):
                events.append(chunk)
        snap = await graph.aget_state(config)
        if snap.next:
            choice = next((event for event in reversed(events) if event.get("type") == "choice" and not event.get("auto")), None)
            if choice is None:
                payload = Command(resume={"option_id": "continue"})
                continue
            gates.append(choice["gate"])
            titles[choice["gate"]] = choice["title"]
            payload = Command(resume={"option_id": choice["recommended"]})
            continue
        if snap.values.get("status") == "done":
            return gates, titles, snap
        payload = {}
    snap = await graph.aget_state(config)
    return gates, titles, snap


async def test_scenario_e_continues_into_boost_after_the_fit_report():
    db = _Approvals()
    graph = _graph(db, model=_PhaseModel({"analyze": {"scenario": "E", "fit": {"score": 3}}}))
    config = _config()
    gates, titles, snap = await _until_done(
        graph, config,
        _base(phase="analyze", inputs={
            "posting": {"company": "모아페이", "title": "백엔드", "requirements": ["Python"]},
        }),
    )
    assert "analyze" not in gates
    assert gates[0] == "boost"
    assert titles["boost"] == "점수를 한 번 더 올릴까요?"
    assert "publish" not in gates
    assert snap.values["status"] == "done"
    assert snap.values["scenario"] == "E"
    assert "02_fit_score.json" in snap.values["artifacts"]
    for name in ("01_parsed_resume.json", "01_github_findings.json", "01_job_analyses.json"):
        assert name in snap.values["artifacts"]
        assert name in db.files


async def test_scenario_c_goes_to_design():
    model = _PhaseModel()
    graph = _graph(_Approvals(), model=model)
    config = _config()
    gates, titles, snap = await _until_done(graph, config, _base(phase="analyze", scenario="C"))
    assert "strategy" not in gates
    assert "craft" not in gates
    assert titles["review"] == "어떤 디자인으로 만들까요?"
    assert "review" not in model.calls
    assert "p4b_design" in graph.nodes
    assert snap.values["status"] == "done"


async def test_scenario_b_asks_for_the_feedback_then_goes_to_craft():
    graph = _graph(_Approvals(), model=_PhaseModel({"analyze": {"scenario": "B"}}))
    gates, titles, _snap = await _until_done(graph, _config(), _base(phase="analyze"))
    assert "strategy" not in gates
    assert "feedback" in gates
    assert "craft" not in gates


async def test_scenarios_d_and_f_go_straight_to_craft():
    for scenario in ("D", "F"):
        graph = _graph(_Approvals(), model=_PhaseModel({"analyze": {"scenario": scenario}}))
        gates, _titles, _snap = await _until_done(graph, _config(), _base(phase="analyze"))
        assert "strategy" not in gates
        assert "feedback" not in gates
        assert "craft" not in gates


class _PromptModel(_PhaseModel):
    def __init__(self, outputs=None):
        super().__init__(outputs)
        self.systems = []

    async def ainvoke(self, messages, **kwargs):
        first = messages[0].content if messages else ""
        self.systems.append(first if isinstance(first, str) else str(first))
        return await super().ainvoke(messages, **kwargs)


def _interrupt_gate(snap) -> str:
    for task in snap.tasks or ():
        for item in getattr(task, "interrupts", ()) or ():
            value = getattr(item, "value", None) or {}
            if isinstance(value, dict) and value.get("gate"):
                return str(value["gate"])
    return ""


async def _blueprint(graph, config, payload, stop, answers=None, notices=None, seen_events=None):
    answers = answers or {}
    gates = []
    titles = {}
    choices = {}
    for _ in range(12):
        events = []
        async for mode, chunk in graph.astream(
            payload, config, stream_mode=["custom", "values"]):
            if mode == "custom" and isinstance(chunk, dict):
                events.append(chunk)
                if notices is not None and chunk.get("type") == "notice":
                    notices.append(chunk["text"])
        if seen_events is not None:
            seen_events.extend(events)
        snap = await graph.aget_state(config)
        if snap.values.get("status") in {"done", "cancelled"}:
            return gates, titles, choices, snap
        if snap.next:
            choice = next((event for event in reversed(events) if event.get("type") == "choice" and not event.get("auto")), None)
            if choice is None:
                choice = {"gate": _interrupt_gate(snap)}
            gates.append(choice["gate"])
            if choice.get("title"):
                titles[choice["gate"]] = choice["title"]
            if choice.get("options"):
                choices[choice["gate"]] = choice
            if stop(snap):
                return gates, titles, choices, snap
            resume = answers.get(choice["gate"])
            if resume is None and choice["gate"] == "prevention":
                resume = {"option_ids": ["performance", "security"]}
            if resume is None:
                resume = {"option_id": choice["recommended"]}
            payload = Command(resume=resume)
            continue
        if stop(snap):
            return gates, titles, choices, snap
        payload = {}
    snap = await graph.aget_state(config)
    return gates, titles, choices, snap


async def test_blueprint_mode_never_enters_craft():
    model = _PromptModel({
        "validate": {"valid": True},
        "blueprints": {"projects": [{"id": "01"}]},
    })
    graph = _graph(_Approvals(), model=model)
    config = _config()
    gates, titles, choices, snap = await _blueprint(
        graph, config, _base(phase="analyze", work_mode="experience_blueprint"),
        lambda _snap: False,
    )
    assert "craft" not in gates
    assert "strategy" not in gates
    assert "craft" not in model.calls
    assert "projects" not in gates
    assert choices["prevention"]["multiple"] is True
    assert snap.values["approach"] == "prevention"
    assert snap.values["prevention_categories"] == ["performance", "security"]
    assert "06_experience_blueprints.json" in snap.values["artifacts"]
    assert any("최소 2개의 질문" in text for text in model.systems)
    assert snap.values["status"] == "done"
    for name in ("p2x_approach", "p2x_validate", "p2x_blueprints"):
        assert name in graph.nodes


async def test_the_chosen_blueprint_is_saved_before_the_path_card():
    db = _Approvals()
    model = _PromptModel({
        "validate": {"valid": True},
        "blueprints": {"projects": [{"id": "01", "title": "결제 재시도 큐"}]},
    })
    graph = _graph(db, model=model)
    gates, titles, choices, snap = await _blueprint(
        graph, _config(), _base(phase="analyze", work_mode="experience_blueprint"),
        lambda _snap: False,
        answers={"path": {"option_id": "byok"}},
    )
    assert "path" in gates
    assert titles["path"] == "부족한 경험, 프로젝트로 채워 볼까요?"
    assert [option["id"] for option in choices["path"]["options"]] == ["credit", "byok", "cancel"]
    assert choices["path"]["options"][2]["label"] == "나중에 할게요"
    assert choices["path"]["options"][1]["desc"].startswith("Anthropic")
    assert choices["path"]["blueprintId"] == snap.values["blueprint_id"]
    assert snap.values["access_path"] == "BYOK"
    assert snap.values["status"] == "done"
    assert any(
        "INSERT INTO project_blueprints" in sql and "'GRAPH'" in sql for sql in db.sql
    )


def _open_code_cards(events):
    return [
        event for event in events
        if event.get("type") == "choice" and event.get("gate") == "open_code"
    ]


def _open_code_approvals(db):
    return [
        (sql, args) for sql, args in db.calls
        if sql.lstrip().startswith("INSERT INTO approvals")
        and len(args) > 8 and isinstance(args[8], dict) and args[8].get("gate") == "open_code"
    ]


@pytest.mark.parametrize(("option_id", "access_path"), [("credit", "CREDIT"), ("byok", "BYOK")])
async def test_path_answer_offers_the_code_card_with_the_blueprint_brief(option_id, access_path):
    db = _Approvals()
    model = _PromptModel({
        "validate": {"valid": True},
        "blueprints": {"projects": [
            {"id": "01", "title": "결제 재시도 큐", "category": "안정성",
             "stack": ["Python", "Redis"]},
        ]},
    })
    graph = _graph(db, model=model)
    seen_events = []
    _gates, _titles, _choices, snap = await _blueprint(
        graph, _config(), _base(phase="analyze", work_mode="experience_blueprint"),
        lambda _snap: False,
        answers={"path": {"option_id": option_id}},
        seen_events=seen_events,
    )
    assert snap.values["status"] == "done"
    assert snap.values["access_path"] == access_path
    (card,) = _open_code_cards(seen_events)
    assert card["title"] == "이 기획서로 Code에서 만들까요?"
    assert [(option["id"], option["label"]) for option in card["options"]] == [
        ("code", "Code로 만들기"), ("close", "닫기"),
    ]
    (sql, args), = _open_code_approvals(db)
    assert "'PENDING'" in sql
    assert args[8]["title"] == "결제 재시도 큐"
    assert args[8]["brief"].startswith("# 결제 재시도 큐\n## category\n안정성")
    assert "## stack\n- Python\n- Redis" in args[8]["brief"]


async def test_path_cancel_shows_no_code_card():
    db = _Approvals()
    model = _PromptModel({
        "validate": {"valid": True},
        "blueprints": {"projects": [{"id": "01", "title": "결제 재시도 큐"}]},
    })
    graph = _graph(db, model=model)
    seen_events = []
    _gates, _titles, _choices, snap = await _blueprint(
        graph, _config(), _base(phase="analyze", work_mode="experience_blueprint"),
        lambda _snap: False,
        answers={"path": {"option_id": "cancel"}},
        seen_events=seen_events,
    )
    assert snap.values["status"] == "cancelled"
    assert snap.values.get("access_path") is None
    assert _open_code_cards(seen_events) == []
    assert _open_code_approvals(db) == []


async def test_failed_validation_returns_to_approach():
    model = _PhaseModel({"validate": {"valid": False}})
    graph = _graph(_Approvals(), model=model)
    _gates, _titles, _choices, snap = await _blueprint(
        graph, _config(), _base(phase="analyze", work_mode="experience_blueprint"),
        lambda _snap: "validate" in model.calls and not _snap.next,
        {"approach": {"option_id": "bottleneck"}, "level": {"option_id": "L2"}},
    )
    assert snap.values["phase"] == "approach"
    assert snap.values["status"] == "active"
    assert snap.values["approach"] == "bottleneck"
    assert snap.values["bottleneck_level"] == "L2"
    assert model.calls.count("validate") == 1
    assert "blueprints" not in model.calls
    assert "craft" not in model.calls


def _on_cap(snap) -> bool:
    return "g_validate_cap" in (snap.next or ())


async def test_third_failed_approach_validation_stops_without_a_fourth_call():
    model = _PhaseModel({"validate": {"valid": False}})
    graph = _graph(_Approvals(), model=model)
    config = _config()
    notices: list = []
    gates, titles, choices, snap = await _blueprint(
        graph, config, _base(phase="analyze", work_mode="experience_blueprint"),
        _on_cap,
        {"approach": {"option_id": "bottleneck"}, "level": {"option_id": "L2"}},
        notices,
    )
    assert notices == ["방향이 맞는지 확인하지 못했어요."], "only the failure that stops the flow"
    assert "validate_cap" in gates
    assert titles["validate_cap"] == "어떻게 할까요?"
    assert [item["label"] for item in choices["validate_cap"]["options"]] == [
        "다시 시도", "방향 바꾸기", "닫기",
    ]
    assert model.calls.count("validate") == 3
    assert "blueprints" not in model.calls
    assert snap.values["validation_failures"] == 3
    async for _mode, _chunk in graph.astream(
        Command(resume={"option_id": "retry"}), config, stream_mode=["values"]):
        pass
    retried = await graph.aget_state(config)
    assert retried.values["validation_failures"] == 1
    assert retried.values["phase"] == "approach"
    assert model.calls.count("validate") == 4
    assert retried.next == ()


async def test_change_direction_after_a_retry_reopens_the_approach_gate():
    model = _PhaseModel({"validate": {"valid": False}})
    graph = _graph(_Approvals(), model=model)
    config = _config()
    answers = {"approach": {"option_id": "bottleneck"}, "level": {"option_id": "L2"}}
    await _blueprint(
        graph, config, _base(phase="analyze", work_mode="experience_blueprint"), _on_cap, answers,
    )
    await _blueprint(graph, config, Command(resume={"option_id": "retry"}), _on_cap, answers)
    assert _on_cap(await graph.aget_state(config))
    calls = model.calls.count("validate")
    async for _mode, _chunk in graph.astream(
        Command(resume={"option_id": "change"}), config, stream_mode=["values"]):
        pass
    changed = await graph.aget_state(config)
    assert changed.values["phase"] == "approach"
    assert model.calls.count("validate") == calls
    async for _mode, _chunk in graph.astream({}, config, stream_mode=["values"]):
        pass
    assert model.calls.count("validate") == calls
    assert "g_approach" in ((await graph.aget_state(config)).next or ())


async def test_failed_blueprint_validation_returns_to_blueprints_until_the_cap():
    model = _PromptModel({
        "validate": {"valid": True},
        "blueprints": {"projects": [{"id": "01"}]},
        "validate_bp": {"valid": False},
    })
    graph = _graph(_Approvals(), model=model)
    config = _config()
    notices: list = []
    gates, titles, _choices, snap = await _blueprint(
        graph, config, _base(phase="analyze", work_mode="experience_blueprint"),
        _on_cap,
        notices=notices,
    )
    assert notices == ["기획서가 맞는지 확인하지 못했어요."]
    assert "validate_cap" in gates
    assert "projects" not in gates
    assert titles["validate_cap"] == "어떻게 할까요?"
    assert model.calls.count("validate_bp") == 3
    assert model.calls.count("blueprints") == 3
    assert "craft" not in model.calls
    assert snap.values["phase"] == "blueprints"
    assert snap.values["validation_failures"] == 3
    assert "04_validation_report.json" in snap.values["artifacts"]
    assert any("Relevance" in text for text in model.systems)
    async for _mode, _chunk in graph.astream(
        Command(resume={"option_id": "retry"}), config, stream_mode=["values"]):
        pass
    retried = await graph.aget_state(config)
    assert retried.values["validation_failures"] == 0
    assert retried.values["phase"] == "blueprints"
    assert model.calls.count("validate_bp") == 3


def test_a_gate_with_one_option_is_never_asked():
    state = {"access_mode": "AUTO"}
    for gate in ("craft", "present"):
        assert not _must_stop(state, gate)
    assert not _must_stop({**state, "blueprints": {"projects": [{"id": "01"}]}}, "projects")
    assert _must_stop({**state, "blueprints": {"projects": [{"id": "01"}, {"id": "02"}]}}, "projects")
    assert _must_stop(state, "validate_cap")


def test_projects_gate_offers_every_blueprint():
    state = {"blueprints": {"projects": [{"id": "01", "title": "결제 재시도 큐"}, {"id": "02"}]}}
    event = _choice(state, "projects", auto=False)
    assert [(item["id"], item["label"]) for item in event["options"]] == [
        ("01", "결제 재시도 큐"),
        ("02", "프로젝트 2"),
        ("cancel", "닫기"),
    ]
    assert event["recommended"] == "01"
    assert event["submit"] == {"label": "만들기"}


def test_unchecked_materials_are_dropped_from_the_inputs():
    from app.harness.personal.resume.progress import intake_panel, without_materials

    inputs = {"fileName": "a.pdf", "postingId": "p1", "posting": {"title": "백엔드"}, "github": "github.com/x"}
    materials = next(s for s in intake_panel(inputs) if s["id"] == "materials")
    assert materials["kind"] == "toggle"
    assert materials["selected"] == ["m_file", "m_posting", "m_github"]
    kept = without_materials(inputs, ["m_github", "m_file"])
    assert set(kept) == {"postingId", "posting"}


async def test_output_targets_answer_keeps_every_material():
    graph = _graph(_Approvals())
    config = _config()
    inputs = {"fileName": "a.pdf", "posting": {"description": "본문"}, "postingId": "p1"}
    async for _mode, _chunk in graph.astream(
        _base(phase="intake", inputs=inputs), config, stream_mode=["values"]):
        pass
    assert "g_output_targets" in ((await graph.aget_state(config)).next or ())
    resume = {"option_id": "submit", "option_ids": ["submit", "resume", "m_file", "preserve"]}
    async for _mode, _chunk in graph.astream(Command(resume=resume), config, stream_mode=["values"]):
        pass
    snap = await graph.aget_state(config)
    assert snap.values["inputs"] == inputs
    assert snap.values["output_targets"] == ["resume"]


async def _craft_run(monkeypatch, changes):
    async def saved(state, title=None):
        return "doc-1"

    monkeypatch.setattr("app.harness.personal.resume.graph.save_profile_document", saved)
    outputs = {"analyze": {"scenario": "D"}, "craft": {"markdown": "# 김서준\n- 결제 API", "changes": changes}}
    graph = _graph(_Approvals(), model=_PhaseModel(outputs))
    seen = await _drive(graph, _config(), _base(phase="analyze"))
    tokens = [e["token"] for events, _snap in seen for e in events if "token" in e]
    return tokens, seen[-1][1]


async def test_craft_saves_the_draft_and_links_it(monkeypatch):
    tokens, snap = await _craft_run(monkeypatch, ["승인 API 성과를 강조했어요"])
    assert snap.values["profile_document_id"] == "doc-1"
    assert any("[이력서 초안 v1](/docs/push/doc-1) · 미리보기" in t for t in tokens)


async def test_craft_without_changes_has_no_link(monkeypatch):
    tokens, _snap = await _craft_run(monkeypatch, [])
    assert not any("/docs/push/" in t for t in tokens)


async def test_craft_body_is_what_gets_saved_and_linked(monkeypatch):
    kept = {}

    async def saved(state, title=None):
        kept["body"] = draft_text(state.get("drafts"))
        return "doc-1"

    monkeypatch.setattr("app.harness.personal.resume.graph.save_profile_document", saved)
    body = "# 김서준\n- 결제 API"
    outputs = {"analyze": {"scenario": "D"}, "craft": {"markdown": body, "message": "초안을 썼어요.", "changes": ["성과를 앞에 뒀어요"]}}
    seen = await _drive(_graph(_Approvals(), model=_PhaseModel(outputs)), _config(), _base(phase="analyze"))
    tokens = [e["token"] for events, _snap in seen for e in events if "token" in e]
    assert kept["body"] == body
    assert any("/docs/push/doc-1" in t for t in tokens)


def test_merge_inputs_keeps_pasted_resume_text():
    from app.harness.personal.resume.graph import merge_inputs

    merged = merge_inputs({"pages": {"https://a.kr/1": "공고"}}, {"text": "이력서 본문"})
    assert merged["text"] == "이력서 본문"
    assert merged["pages"] == {"https://a.kr/1": "공고"}


def test_merge_inputs_keeps_github_and_drops_stale_fit_terms():
    from app.harness.personal.resume.graph import merge_inputs

    held = {"github": ["https://github.com/a"], "fit_posting": {"required": ["x"]}}
    kept = merge_inputs(held, {"attachments": []})
    assert kept["github"] == ["https://github.com/a"]
    assert kept["fit_posting"] == {"required": ["x"]}
    merged = merge_inputs(held, {"github": ["https://github.com/b", "https://github.com/a"],
                                 "pages": {"https://a.kr/1": "본문"}})
    assert merged["github"] == ["https://github.com/a", "https://github.com/b"]
    assert "fit_posting" not in merged


async def test_fit_posting_is_frozen_once_and_feeds_every_score(monkeypatch):
    calls = []

    async def fake(requirements, keywords, *_args, **_kwargs):
        calls.append((requirements, keywords))
        return {"fitScore": 5.0, "parts": {}, "topGap": "도메인", "plan": "FREE"}

    monkeypatch.setattr("app.framework.fit_judge.judge_fit", fake)
    job = {"company": "잡보드", "required": ["React"], "preferred": ["Next.js"], "keywords": ["FE"]}
    graph = _graph(_Approvals(), model=_PhaseModel({"analyze": {"scenario": "E", "jobs": job}}))
    config = _config()
    await _run(graph, _base(phase="analyze", scenario="E", inputs={"document": "본문"}), config)
    snap = await graph.aget_state(config)
    frozen = {"required": ["React"], "preferred": ["Next.js"], "keywords": ["FE"]}
    assert snap.values["inputs"]["fit_posting"] == frozen
    await _run(graph, {}, config)
    assert calls
    assert all(call == (["React"], ["FE"]) for call in calls)


async def test_fit_scoring_receives_every_required_and_preferred_item(monkeypatch):
    calls = []

    async def fake(requirements, keywords, *_args, **kwargs):
        calls.append((list(requirements), list(kwargs.get("preferred") or [])))
        return {"fitScore": 5.0, "parts": {}, "topGap": "도메인", "plan": "FREE"}

    monkeypatch.setattr("app.framework.fit_judge.judge_fit", fake)
    required = [f"필수 요건 {n}" for n in range(1, 7)]
    preferred = [f"우대 사항 {n}" for n in range(1, 8)]
    job = {"company": "랠릿", "required": required, "preferred": preferred, "keywords": ["백엔드"]}
    graph = _graph(_Approvals(), model=_PhaseModel({"analyze": {"scenario": "E", "jobs": job}}))
    config = _config()
    await _run(graph, _base(phase="analyze", scenario="E", inputs={"document": "본문"}), config)
    await _run(graph, {}, config)
    assert calls
    assert all(call == (required, preferred) for call in calls)


def test_analysis_keeps_every_requirement_for_fit_and_strategy():
    from app.harness.personal.resume.graph import _fit_posting, normalize_analysis

    required = [f"필수 요건 {n}" for n in range(1, 7)]
    preferred = [f"우대 사항 {n}" for n in range(1, 8)]
    analysis = normalize_analysis(
        {}, {"jobs": {"company": "랠릿", "required": required, "preferred": preferred}}
    )
    assert analysis["jobs"]["required"] == required
    assert analysis["jobs"]["preferred"] == preferred
    assert _fit_posting({"analysis": analysis, "inputs": {}}) == {
        "required": required,
        "preferred": preferred,
        "keywords": [],
    }
