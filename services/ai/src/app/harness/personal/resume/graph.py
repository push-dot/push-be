from __future__ import annotations

from collections.abc import Hashable, Mapping
from functools import (
    partial,
)
from typing import TYPE_CHECKING, Any

from langgraph.graph import (
    END,
    START,
    StateGraph,
)
from langgraph.types import (
    Send,
)

from app.harness.personal.resume.analysis_nodes import (
    analyze_job,
    classify_scenario,
    explore_github,
    feedback_node,
    parse_resume,
    quality_gate,
    read_failed_gate,
    read_failed_notice,
)
from app.harness.personal.resume.flow import (
    _scenario_letter,
)
from app.harness.personal.resume.gate_node import (
    gate_node,
)
from app.harness.personal.resume.gates import (
    _gate_options,
)
from app.harness.personal.resume.path_nodes import (
    _VALIDATE_CAP,
    approach_node,
    design_node,
    validate_bp_node,
    validate_node,
)
from app.harness.personal.resume.posting_input import (
    posting_unreadable,
)
from app.harness.personal.resume.run import (
    ResumeRun,
)
from app.harness.personal.resume.scoring import (
    boost,
    boost_gate,
)
from app.harness.personal.resume.state import (
    ResumeGraphState,
)
from app.harness.personal.resume.work_node import (
    work_node,
)
from app.harness.status import (
    with_status,
)

if TYPE_CHECKING:
    from app.db import DB


def _capped(state: Mapping[str, Any], phase: str) -> bool:
    failures = int(state.get("validation_failures") or 0)
    return state.get("phase") == phase and failures >= _VALIDATE_CAP


_EXITS: dict[Hashable, str] = {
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


def _quality_pending(state: Mapping[str, Any]) -> bool:
    review: Any = state.get("review") if isinstance(state.get("review"), dict) else {}
    if "apply" in review:
        return False
    recs = review.get("recommendations")
    return isinstance(recs, list) and any(
        isinstance(item, dict) and str(item.get("label") or "").strip() for item in recs
    )


def build_resume_graph(checkpointer: Any, *, model: Any = None, db: DB | None = None) -> Any:
    run = ResumeRun(db=db, model=model)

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

    def fan_out(state: ResumeGraphState) -> list[Send]:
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

    add("p0_mode", partial(work_node, run, "mode_select"))
    add("g0", partial(gate_node, run, "mode_select"))
    add("p0i_intake", partial(work_node, run, "intake"))
    add("g_output_targets", partial(gate_node, run, "output_targets"))
    add("g_tone", partial(gate_node, run, "tone"))
    add("g_intake", partial(gate_node, run, "intake"))
    add("p1_analyze", partial(work_node, run, "analyze"))
    add("parse_resume", partial(parse_resume, run))
    add("explore_github", partial(explore_github, run))
    add("analyze_job", partial(analyze_job, run))
    add("classify_scenario", partial(classify_scenario, run))
    add("g1", partial(gate_node, run, "analyze"))
    add("p2b_feedback", partial(feedback_node, run))
    add("g_feedback", partial(gate_node, run, "feedback"))
    add("p4b_design", design_node)
    add("p2_strategy", partial(work_node, run, "strategy"))
    add("g2", partial(gate_node, run, "strategy"))
    add("p3_craft", partial(work_node, run, "craft"))
    add("g3", partial(gate_node, run, "craft"))
    add("p3c_boost", partial(boost, run))
    add("p3c_cycle", partial(boost_gate, run))
    add("p4a_review", partial(work_node, run, "review"))
    add("g_quality", partial(quality_gate, run))
    add("g4a", partial(gate_node, run, "review"))
    add("g_read_failed_notice", read_failed_notice)
    add("g_read_failed", partial(read_failed_gate, run))
    add("g_ask", partial(gate_node, run, "ask"))
    add("p5_publish", partial(work_node, run, "publish"))
    add("p6_present", partial(work_node, run, "present"))
    add("g6", partial(gate_node, run, "present"))
    add("p2x_approach", approach_node)
    add("g_approach", partial(gate_node, run, "approach"))
    add("g_level", partial(gate_node, run, "level"))
    add("g_prevention", partial(gate_node, run, "prevention"))
    add("p2x_validate", partial(validate_node, run))
    add("p2x_blueprints", partial(work_node, run, "blueprints"))
    add("p2x_validate_bp", partial(validate_bp_node, run))
    add("g_validate_cap", partial(gate_node, run, "validate_cap"))
    add("g2x", partial(gate_node, run, "projects"))
    add("g_path", partial(gate_node, run, "path"))
    graph.add_conditional_edges(
        START,
        route_phase,
        {
            name: name
            for name in (
                "p0_mode", "p0i_intake", "g_intake", "p1_analyze", "p2_strategy", "p2b_feedback",
                "p3_craft", "p4a_review", "g_quality", "p4b_design", "p5_publish", "p6_present",
                "p3c_boost", "p2x_approach", "p2x_validate", "p2x_blueprints",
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
