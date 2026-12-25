from __future__ import annotations

import json
import time
from collections.abc import (
    Mapping,
)
from functools import (
    partial,
)
from typing import (
    Any,
)

from langchain_core.messages import (
    HumanMessage,
    SystemMessage,
)
from langgraph.graph import (
    END,
    START,
    StateGraph,
)
from langgraph.types import (
    Send,
    interrupt,
)

from app.harness.evidence_loop.budget import (
    budget_for,
)
from app.harness.personal.resume.closing import (
    _PHASE_DONE,
    _PROFILE_STEPS,
    _done,
    _file_result,
    _file_steps,
    _left_out_lines,
    _profile_result,
    _reply,
    present_message,
)
from app.harness.personal.resume.drafts import (
    draft_text,
)
from app.harness.personal.resume.file_names import (
    edited_pdf_name,
    resume_source,
)
from app.harness.personal.resume.flow import (
    _cancelled,
    _scenario_letter,
)
from app.harness.personal.resume.gate_node import (
    gate_node,
)
from app.harness.personal.resume.gates import (
    _gate_options,
    _targets,
)
from app.harness.personal.resume.phase_instructions import (
    _VALIDATE_BP_NOTE,
)
from app.harness.personal.resume.phase_model import (
    _context,
    _draft_bodies,
    _output,
    _parsed,
    _store_output,
)
from app.harness.personal.resume.posting_input import (
    _PASTED_POSTING,
    _fit_posting,
    _remember_pasted_posting,
    merge_inputs,
    normalize_analysis,
    posting_unreadable,
)
from app.harness.personal.resume.profile_document import (
    profile_card_names,
    resolve_uploaded_source,
    save_edited_file,
    save_profile_document,
)
from app.harness.personal.resume.progress import (
    analyze_steps,
    apply_recommendations_line,
    blueprints_plan,
    blueprints_text,
    craft_text,
    feedback_line,
    feedback_plan,
    paper_kind,
    quality_diff,
    quality_line,
    quality_text,
    strategy_line,
    strategy_plan,
    think_event,
    titled_projects,
    todo_event,
    verify_text,
)
from app.harness.personal.resume.prompts import (
    phase_prompt_for_harness,
)
from app.harness.personal.resume.run import (
    ResumeRun,
    current_of,
)
from app.harness.personal.resume.run_helpers import (
    _emit_papers,
    explore,
    reviewed_strategy,
    save_named,
    user_plan,
    verified_craft,
)
from app.harness.personal.resume.scoring import (
    boost,
    boost_gate,
    report_analysis,
)
from app.harness.personal.resume.state import (
    ResumeGraphState,
)
from app.harness.personal.resume.tools import (
    save_artifact,
)
from app.harness.personal.resume.workspace import (
    load_notes,
)
from app.harness.status import (
    SAVE_DOCUMENT,
    notice,
    running_job,
    with_status,
    working,
)
from app.harness.tools import (
    emit,
)
from app.harness.turn import (
    turn_model,
)

_VALIDATE_CAP = 3


def _invalid(output: dict) -> bool:
    return output.get("valid") is False


def _fail_update(state: Mapping[str, Any], phase: str) -> dict[str, Any]:
    failed = int(state.get("validation_failures") or 0) + 1
    return {
        "validation_failures": failed,
        "phase": phase,
        "status": "active",
        "retry": failed < _VALIDATE_CAP,
    }


def _failed_check(state: Mapping[str, Any], phase: str, said: str) -> dict[str, Any]:
    update = _fail_update(state, phase)
    if not update["retry"]:
        notice(said)
    return update


def _capped(state: dict, phase: str) -> bool:
    failures = int(state.get("validation_failures") or 0)
    return state.get("phase") == phase and failures >= _VALIDATE_CAP


def _todo(steps: tuple[str, ...]) -> dict:
    return {
        "type": "todo",
        "items": [
            {"id": str(index + 1), "text": text, "state": "done"}
            for index, text in enumerate(steps)
        ],
    }


def _feedback_text(state: dict) -> str:
    analysis = state.get("analysis") if isinstance(state.get("analysis"), dict) else {}
    for key in ("message", "summary", "feedback"):
        value = analysis.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return "피드백을 정리했어요."


_THINK_PHASES = {"analyze", "strategy", "craft", "review", "blueprints"}
_READ_FAILED_ASK = (
    "공고 내용을 읽지 못했어요. 주요 업무와 자격 요건을 복사해 "
    "여기에 붙여 넣어 주세요."
)
# A reply shorter than this is not a posting; the same request goes out again.
_POSTING_MIN_CHARS = 20


_EXITS = {
    "end": END,
    "g_tone": "g_tone",
    "g_intake": "g_intake",
    "p3c_boost": "p3c_boost",
    "g_level": "g_level",
    "g_prevention": "g_prevention",
    "p2x_validate": "p2x_validate",
    "g4a": "g4a",
    "g1": "g1",
    "g_read_failed": "g_read_failed",
    "g_read_failed_notice": "g_read_failed_notice",
    "g_path": "g_path",
}


def _quality_pending(state: dict) -> bool:
    review = state.get("review") if isinstance(state.get("review"), dict) else {}
    if "apply" in review:
        return False
    recs = review.get("recommendations")
    return isinstance(recs, list) and any(
        isinstance(item, dict) and str(item.get("label") or "").strip() for item in recs
    )


def build_resume_graph(checkpointer, *, model=None, db=None):
    run = ResumeRun(db=db, model=model)

    def work_node(phase: str):
        async def node(state: ResumeGraphState) -> dict:
            current = {**current_of(state), "phase": phase}
            stamped: dict = {}
            if phase in {"publish", "present"}:
                stamped = await resolve_uploaded_source(db, current)
                if stamped:
                    current = {**current, **stamped}
            if phase == "analyze":
                emit(todo_event("analyze", analyze_steps(current.get("inputs") or {})[0], 0))
            chat = turn_model.get() or model
            started = time.monotonic()
            if phase == "analyze" and chat is not None:
                output = await explore(run, chat, current)
            elif phase == "present":
                # The closing message is built by code (present_message); no model call for it.
                output = {"message": _PHASE_DONE["present"]}
            else:
                output = await _output(chat, phase, current, _context(db, current))
            findings: list[dict] = []
            if phase in {"craft", "publish"} and chat is not None:
                output, findings = await verified_craft(run, chat, current, output, phase)
            if phase == "strategy" and chat is not None:
                output = await reviewed_strategy(run, chat, current, output)
            if chat is not None and phase in _THINK_PHASES:
                emit(think_event(phase, time.monotonic() - started))
            if phase == "analyze":
                output = normalize_analysis(current.get("inputs") or {}, output)
            stored = await _store_output(db, current, phase, output)
            # Set on `current` by resume_source_for while this phase read its sources.
            for key in ("attachment_left_out", "evidence_left_out"):
                if key in current:
                    stored[key] = current[key]
            if phase == "publish" and _draft_bodies(output):
                # The final body replaces the draft's findings: the closing message lists its own.
                stored["drafts"] = {**(current.get("drafts") or {}), "verify_left": findings}
            if phase == "strategy" and output.get("valid") is not False:
                plan = strategy_plan(output)
                if plan is not None:
                    emit(strategy_line(plan))
                    emit(plan)
            if phase == "craft":
                await _emit_papers(db, current, stored)
                view = {**current, **stored}
                doc_id = await save_profile_document(view)
                stored["profile_unsaved"] = bool(view.get("profile_unsaved"))
                if doc_id:
                    stored["profile_document_id"] = doc_id
            saved_to = ""
            if phase == "present":
                view = {**current, **stored}
                drafted = bool(draft_text(view.get("drafts")))
                known = str(view.get("profile_document_id") or "")
                if resume_source(view) == "external" and drafted:
                    working(SAVE_DOCUMENT)
                    display_name, _headline = await profile_card_names(db, view)
                    saved = await save_edited_file(db, view, edited_pdf_name(view, display_name))
                    if saved.get("documentId"):
                        stored["profile_document_id"] = saved["documentId"]
                    stored["source_saved"] = bool(saved.get("stored"))
                    saved_to = str(saved.get("fileName") or "") if saved.get("stored") else ""
                    emit(_todo(_file_steps(view)))
                    emit({**_file_result(saved, view), **_done(view, "external")})
                elif resume_source(view) != "external" and (drafted or known):
                    doc_id = known
                    if drafted:
                        working(SAVE_DOCUMENT)
                        emit({"token": "Push 프로필에 저장하는 중…"})
                        doc_id = await save_profile_document(view) or known
                        stored["profile_unsaved"] = bool(view.get("profile_unsaved"))
                    if doc_id:
                        stored["profile_document_id"] = doc_id
                    if view.get("profile_unsaved"):
                        doc_id = ""
                    if doc_id:
                        saved_to = "Push 프로필에 저장"
                    name, headline = await profile_card_names(db, view)
                    emit(_todo(_PROFILE_STEPS))
                    card = _profile_result(doc_id, name, headline, view)
                    emit({**card, **_done(view, "profile")})
            reply = _reply(phase, output)
            if phase == "craft":
                changes = (stored.get("drafts") or {}).get("changes")
                reply = craft_text(
                    int(current.get("draft_version") or 1),
                    [str(item) for item in changes] if isinstance(changes, list) else [],
                    "" if stored.get("profile_unsaved")
                    else str(stored.get("profile_document_id")
                             or current.get("profile_document_id") or ""),
                    kind=paper_kind(_targets(current)[0]),
                ) or reply
                left = verify_text(findings, _left_out_lines(current))
                if left:
                    reply = f"{reply}\n\n{left}"
            if phase == "blueprints":
                reply = blueprints_text(output) or reply
            if phase == "present":
                view = {**current, **stored}
                notes = await load_notes(_context(db, view))
                extras = budget_for(await user_plan(run, view)).extras
                reply = present_message(view, notes, extras=extras, saved=saved_to) or reply
            # An unreadable posting gets one answer, from the read_failed notice that follows.
            if phase == "analyze" and posting_unreadable(current.get("inputs") or {}, output):
                stored = {**stored, "retry": False}
            else:
                emit({"token": reply})
                stored = {**stored, "reply": reply, "reply_job": running_job(), "retry": False}
            if stamped.get("inputs"):
                stored["inputs"] = stamped["inputs"]
            retries = int((current.get("strategy") or {}).get("retries") or 0)
            if phase == "strategy" and output.get("valid") is False and retries < 2:
                stored["strategy"] = {**stored["strategy"], "retries": retries + 1}
                return {**stored, "phase": "strategy", "status": "active", "retry": True}
            return stored

        return node

    async def parse_resume(state: ResumeGraphState) -> dict:
        analysis = state.get("analysis") or {}
        return {"parsed_file": await save_named(run, state, "01_parsed_resume.json", analysis)}

    async def explore_github(state: ResumeGraphState) -> dict:
        analysis = state.get("analysis") or {}
        findings = analysis.get("github") if isinstance(analysis.get("github"), dict) else {}
        return {"github_file": await save_named(run, state, "01_github_findings.json", findings)}

    async def analyze_job(state: ResumeGraphState) -> dict:
        analysis = state.get("analysis") or {}
        jobs = analysis.get("jobs") if isinstance(analysis.get("jobs"), (dict, list)) else {}
        return {"job_file": await save_named(run, state, "01_job_analyses.json", jobs)}

    async def classify_scenario(state: ResumeGraphState) -> dict:
        analysis = state.get("analysis") or {}
        scenario = state.get("scenario") or analysis.get("scenario") or "A"
        artifacts = dict(state.get("artifacts") or {})
        artifacts["01_parsed_resume.json"] = state.get("parsed_file") or ""
        artifacts["01_github_findings.json"] = state.get("github_file") or ""
        artifacts["01_job_analyses.json"] = state.get("job_file") or ""
        fit_body = json.dumps({"fit": analysis.get("fit")}, ensure_ascii=False)
        artifacts["02_fit_score.json"] = await save_artifact(
            _context(db, state), "02_fit_score.json", fit_body
        )
        update = {"scenario": str(scenario), "artifacts": artifacts}
        inputs = dict(state.get("inputs") or {})
        frozen = _fit_posting({**state, "inputs": inputs})
        if not isinstance(inputs.get("fit_posting"), dict) and any(frozen.values()):
            inputs["fit_posting"] = frozen
            update["inputs"] = inputs
        fit_from = await report_analysis(run, {**state, "inputs": inputs})
        if fit_from is not None:
            update["fit_from"] = fit_from
        return update

    async def feedback_node(state: ResumeGraphState) -> dict:
        current = current_of(state)
        plan = feedback_plan(current.get("analysis") or {})
        if plan is not None:
            emit(feedback_line(len(plan["rows"])))
            emit(plan)
            reply = "이 공고에 맞춰 고칠 점이에요."
        else:
            reply = _feedback_text(current)
        emit({"token": reply})
        return {"reply": reply, "reply_job": running_job(), "phase": "feedback"}

    async def quality_gate(state: ResumeGraphState) -> dict:
        current = current_of(state)
        review = current.get("review") if isinstance(current.get("review"), dict) else {}
        fixes = [item for item in (review.get("auto_fixes") or []) if isinstance(item, dict)]
        recs = [item for item in (review.get("recommendations") or []) if isinstance(item, dict)][
            :6
        ]
        emit(quality_line(fixes, recs))
        diff = quality_diff(fixes)
        if diff is not None:
            emit(diff)
        if not recs:
            return {"status": "active", "phase": "review", "goto": "g4a"}
        labels = [str(item.get("label") or "").strip() for item in recs]
        labels = [label for label in labels if label]
        line = apply_recommendations_line(labels)
        if line is not None:
            emit(line)
            emit({"token": quality_text(labels)})
        return {
            "review": {**review, "apply": labels},
            "status": "active",
            "phase": "review",
            "goto": "g4a",
        }

    async def read_failed_notice(state: ResumeGraphState) -> dict:
        emit({"token": _READ_FAILED_ASK})
        return {"reply": _READ_FAILED_ASK, "reply_job": running_job(), "phase": "analyze"}

    async def read_failed_gate(state: ResumeGraphState) -> dict:
        current = current_of(state)
        answer = (
            interrupt(
                {
                    "awaiting": "choice",
                    "kind": "RESUME_GATE",
                    "gate": "read_failed",
                }
            )
            or {}
        )
        if _cancelled(answer):
            return {"status": "cancelled", "phase": "analyze", "goto": "end"}
        text = str(answer.get("text") or "").strip()
        if len(text) < _POSTING_MIN_CHARS:
            return {"goto": "g_read_failed_notice"}
        # This gate's text is the job posting, never resume material.
        material = {key: value for key, value in answer.items() if key != "text"}
        inputs = merge_inputs(current.get("inputs") or {}, material)
        pages = dict(inputs.get("pages") or {})
        pages[_PASTED_POSTING] = text
        inputs["pages"] = pages
        inputs.pop("read_intent", None)
        await _remember_pasted_posting(
            db, current.get("user_id"), {**current, "inputs": inputs}, text
        )
        return {
            "inputs": inputs,
            "gate_epoch": int(current.get("gate_epoch") or 0) + 1,
            "status": "active",
            "phase": "analyze",
            "goto": "end",
        }

    async def design_node(state: ResumeGraphState) -> dict:
        reply = "검토를 마쳤어요. 디자인을 골라 주세요."
        emit({"token": reply})
        return {"reply": reply, "reply_job": running_job(), "phase": "review"}

    async def approach_node(state: ResumeGraphState) -> dict:
        reply = "방향을 골라 주세요."
        emit({"token": reply})
        return {
            "reply": reply,
            "reply_job": running_job(),
            "phase": "approach",
            "retry": False,
        }

    async def validate_node(state: ResumeGraphState) -> dict:
        current = current_of(state)
        chat = turn_model.get() or model
        if chat is None:
            output = {"valid": True}
        else:
            messages = [
                SystemMessage(
                    content=(
                        "선택한 접근 방식이 공고와 맞는지 JSON으로 판단한다. "
                        "맞지 않으면 valid를 false로 둔다."
                    )
                ),
                HumanMessage(
                    content=json.dumps(
                        {
                            "phase": "validate",
                            "approach": current.get("approach"),
                            "bottleneck_level": current.get("bottleneck_level"),
                            "prevention_categories": current.get("prevention_categories") or [],
                            "analysis": current.get("analysis") or {},
                        },
                        ensure_ascii=False,
                    )
                ),
            ]
            output = _parsed(await chat.ainvoke(messages))
            if output is None:
                output = {"valid": False}
        if _invalid(output):
            return _failed_check(state, "approach", "방향이 맞는지 확인하지 못했어요.")
        return {
            "phase": "blueprints",
            "status": "active",
            "retry": False,
            "validation_failures": 0,
        }

    async def validate_bp_node(state: ResumeGraphState) -> dict:
        current = current_of(state)
        chat = turn_model.get() or model
        if chat is None:
            output = {"valid": True}
        else:
            messages = [
                SystemMessage(
                    content=phase_prompt_for_harness("validate_bp")
                    + ("\n\n탈락이면 valid를 false로 둔다. 결과는 JSON 객체 하나로만 답한다.")
                    + f"\n{_VALIDATE_BP_NOTE}"
                ),
                HumanMessage(
                    content=json.dumps(
                        {
                            "phase": "validate_bp",
                            "approach": current.get("approach"),
                            "bottleneck_level": current.get("bottleneck_level"),
                            "prevention_categories": current.get("prevention_categories") or [],
                            "blueprints": current.get("blueprints") or {},
                            "analysis": current.get("analysis") or {},
                        },
                        ensure_ascii=False,
                    )
                ),
            ]
            output = _parsed(await chat.ainvoke(messages))
            if output is None:
                output = {"valid": False}
        artifacts = dict(state.get("artifacts") or {})
        artifacts["04_validation_report.json"] = await save_named(run,
            state, "04_validation_report.json", output
        )
        blueprints = dict(current.get("blueprints") or {})
        kept, plan = blueprints_plan(blueprints.get("projects"), output)
        # Every plan the check dropped counts as a failed check.
        if _invalid(output) or (titled_projects(blueprints.get("projects")) and not kept):
            failed = _failed_check(state, "blueprints", "기획서가 맞는지 확인하지 못했어요.")
            return {**failed, "artifacts": artifacts}
        if plan is not None:
            emit(plan)
            blueprints["projects"] = kept
        return {
            "artifacts": artifacts,
            "blueprints": blueprints,
            "phase": "blueprints",
            "status": "active",
            "retry": False,
        }

    def after_validate(state: ResumeGraphState) -> str:
        if state.get("retry"):
            return "end"
        if _capped(state, "approach"):
            return "g_validate_cap"
        return "p2x_blueprints"

    def after_validate_bp(state: ResumeGraphState) -> str:
        if state.get("retry"):
            return "end"
        if _capped(state, "blueprints"):
            return "g_validate_cap"
        return "g2x"

    def fan_out(state: ResumeGraphState):
        payload = dict(state)
        return [
            Send("parse_resume", payload),
            Send("explore_github", payload),
            Send("analyze_job", payload),
        ]

    def route_phase(state: ResumeGraphState) -> str:
        phase = state.get("phase") or "mode_select"
        if state.get("goto") == "p3c_boost":
            return "p3c_boost"
        if phase == "craft" and _scenario_letter(state) == "E":
            return "p3c_boost"
        if phase == "intake" and int(state.get("intake_asks") or 0) > 0:
            return "g_intake"
        if phase == "review" and _scenario_letter(state) == "C":
            return "p4b_design"
        if phase == "review" and _quality_pending(state):
            return "g_quality"
        return {
            "mode_select": "p0_mode",
            "intake": "p0i_intake",
            "analyze": "p1_analyze",
            "strategy": "p2_strategy",
            "craft": "p3_craft",
            "feedback": "p2b_feedback",
            "review": "p4a_review",
            "publish": "p5_publish",
            "present": "p6_present",
            "approach": "p2x_approach",
            "blueprints": "p2x_blueprints",
        }.get(phase, "p0_mode")

    def route_goto(state: ResumeGraphState) -> str:
        return state.get("goto") or "end"

    def after_classify(state: ResumeGraphState) -> str:
        analysis = state.get("analysis") if isinstance(state.get("analysis"), dict) else {}
        inputs = state.get("inputs") if isinstance(state.get("inputs"), dict) else {}
        if posting_unreadable(inputs, analysis):
            return "g_read_failed"
        if len(_gate_options(dict(state), "ask")) >= 2:
            return "g_ask"
        return "g1"

    def after_strategy(state: ResumeGraphState) -> str:
        return "end" if state.get("retry") else "g2"

    graph = StateGraph(ResumeGraphState)

    def add(name: str, node: Any) -> None:
        graph.add_node(name, with_status(name, node))

    add("p0_mode", work_node("mode_select"))
    add("g0", partial(gate_node, run, "mode_select"))
    add("p0i_intake", work_node("intake"))
    add("g_output_targets", partial(gate_node, run, "output_targets"))
    add("g_tone", partial(gate_node, run, "tone"))
    add("g_intake", partial(gate_node, run, "intake"))
    add("p1_analyze", work_node("analyze"))
    add("parse_resume", parse_resume)
    add("explore_github", explore_github)
    add("analyze_job", analyze_job)
    add("classify_scenario", classify_scenario)
    add("g1", partial(gate_node, run, "analyze"))
    add("p2b_feedback", feedback_node)
    add("g_feedback", partial(gate_node, run, "feedback"))
    add("p4b_design", design_node)
    add("p2_strategy", work_node("strategy"))
    add("g2", partial(gate_node, run, "strategy"))
    add("p3_craft", work_node("craft"))
    add("g3", partial(gate_node, run, "craft"))
    add("p3c_boost", partial(boost, run))
    add("p3c_cycle", partial(boost_gate, run))
    add("p4a_review", work_node("review"))
    add("g_quality", quality_gate)
    add("g4a", partial(gate_node, run, "review"))
    add("g_read_failed_notice", read_failed_notice)
    add("g_read_failed", read_failed_gate)
    add("g_ask", partial(gate_node, run, "ask"))
    add("p5_publish", work_node("publish"))
    add("p6_present", work_node("present"))
    add("g6", partial(gate_node, run, "present"))
    add("p2x_approach", approach_node)
    add("g_approach", partial(gate_node, run, "approach"))
    add("g_level", partial(gate_node, run, "level"))
    add("g_prevention", partial(gate_node, run, "prevention"))
    add("p2x_validate", validate_node)
    add("p2x_blueprints", work_node("blueprints"))
    add("p2x_validate_bp", validate_bp_node)
    add("g_validate_cap", partial(gate_node, run, "validate_cap"))
    add("g2x", partial(gate_node, run, "projects"))
    add("g_path", partial(gate_node, run, "path"))
    graph.add_conditional_edges(
        START,
        route_phase,
        {
            name: name
            for name in (
                "p0_mode",
                "p0i_intake",
                "g_intake",
                "p1_analyze",
                "p2_strategy",
                "p2b_feedback",
                "p3_craft",
                "p4a_review",
                "g_quality",
                "p4b_design",
                "p5_publish",
                "p6_present",
                "p3c_boost",
                "p2x_approach",
                "p2x_validate",
                "p2x_blueprints",
            )
        },
    )
    graph.add_edge("p0_mode", "g0")
    graph.add_edge("p0i_intake", "g_output_targets")
    graph.add_conditional_edges(
        "p1_analyze", fan_out, ["parse_resume", "explore_github", "analyze_job"]
    )
    graph.add_edge("parse_resume", "classify_scenario")
    graph.add_edge("explore_github", "classify_scenario")
    graph.add_edge("analyze_job", "classify_scenario")
    graph.add_conditional_edges(
        "classify_scenario",
        after_classify,
        {"g1": "g1", "g_read_failed": "g_read_failed_notice", "g_ask": "g_ask"},
    )
    graph.add_edge("g_read_failed_notice", "g_read_failed")
    graph.add_edge("p2b_feedback", "g_feedback")
    graph.add_edge("p4b_design", "g4a")
    graph.add_edge("p2x_approach", "g_approach")
    graph.add_edge("p2x_blueprints", "p2x_validate_bp")
    graph.add_conditional_edges(
        "p2x_validate",
        after_validate,
        {
            "end": END,
            "p2x_blueprints": "p2x_blueprints",
            "g_validate_cap": "g_validate_cap",
        },
    )
    graph.add_conditional_edges(
        "p2x_validate_bp",
        after_validate_bp,
        {
            "end": END,
            "g2x": "g2x",
            "g_validate_cap": "g_validate_cap",
        },
    )
    graph.add_conditional_edges("p2_strategy", after_strategy, {"g2": "g2", "end": END})
    graph.add_edge("p3_craft", "g3")
    graph.add_edge("p4a_review", "g_quality")
    graph.add_edge("p5_publish", "p6_present")
    graph.add_edge("p6_present", "g6")
    graph.add_edge("p3c_boost", "p3c_cycle")
    graph.add_conditional_edges("p3c_cycle", route_goto, {"end": END, "p3c_boost": "p3c_boost"})
    for name in (
        "g0",
        "g_output_targets",
        "g_tone",
        "g_intake",
        "g1",
        "g_feedback",
        "g2",
        "g3",
        "g_quality",
        "g4a",
        "g6",
        "g_read_failed",
        "g_ask",
        "g_approach",
        "g_level",
        "g_prevention",
        "g_validate_cap",
        "g2x",
        "g_path",
    ):
        graph.add_conditional_edges(name, route_goto, _EXITS)
    return graph.compile(checkpointer=checkpointer)
