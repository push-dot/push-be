"""The node that asks at a gate and takes the answer."""
from __future__ import annotations

import json
from typing import Any, cast
from uuid import (
    UUID,
    uuid4,
)

from langgraph.types import (
    interrupt,
)

from app.domain.a2ui import (
    auto_pick_line,
)
from app.harness.evidence_loop.ledger import (
    assume,
)
from app.harness.personal.resume.answers import (
    _apply_answer,
    _option_ids,
)
from app.harness.personal.resume.flow import (
    _INTAKE_NEXT,
    _NEVER_ASKED,
    DECISION_GATES,
    _advance,
    _cancelled,
    _must_stop,
    _scenario_letter,
)
from app.harness.personal.resume.gates import (
    _answered_ask,
    _ask,
    _auto_answer,
    _choice,
    _emit_auto,
    _gate_options,
    _strategy_ask,
    _targets,
)
from app.harness.personal.resume.phase_model import (
    _context,
)
from app.harness.personal.resume.run import (
    ResumeRun,
    current_of,
)
from app.harness.personal.resume.state import (
    ResumeGraphState,
)
from app.harness.personal.resume.tools import (
    save_artifact,
)
from app.harness.personal.resume.workspace import (
    load_notes,
    save_notes,
)
from app.harness.status import (
    job_of,
)
from app.harness.tools import (
    emit,
)


def _chosen_project(state: dict[str, Any]) -> dict[str, Any]:
    projects = (state.get("blueprints") or {}).get("projects")
    chosen = str(state.get("chosen_project") or "")
    for index, project in enumerate(projects if isinstance(projects, list) else [], 1):
        if isinstance(project, dict) and str(project.get("id") or index) == chosen:
            return project
    return {}


def _restored(current: dict[str, Any]) -> dict[str, Any]:
    """'다시 넣기' steers strategy to keep what it dropped, and strategy runs again without a second ask."""
    inputs = dict(current.get("inputs") or {})
    said = [f"다시 넣기: {item['what']}" for item in _strategy_ask(current)]
    inputs["steer"] = list(dict.fromkeys([*(inputs.get("steer") or []), *said]))
    strategy = {**(current.get("strategy") or {}), "ask_items": []}
    return {"inputs": inputs, "strategy": strategy, "status": "active", "phase": "strategy", "goto": "end",
            "gate_epoch": int(current.get("gate_epoch") or 0) + 1}


async def decided(run: ResumeRun, current: dict[str, Any], event: dict[str, Any]) -> None:
    """A decision the server made for the user goes to the assumption log the closing message reads."""
    line = auto_pick_line(event)
    if not line:
        return
    ctx = _context(run.db, current)
    notes = await load_notes(ctx)
    cut = _strategy_ask(current) if event.get("gate") == "strategy" else []
    if cut:
        # Kept the plan: the named items it cut or lightened are the decision made for them.
        what = ", ".join(item["what"] for item in cut)
        assume(notes, f"말씀하신 항목을 줄이거나 뺐어요: {what}")
    else:
        assume(notes, f"{event['title']} → {line.split(': ', 1)[-1]}")
    await save_notes(ctx, notes)


async def accepted(run: ResumeRun, current: dict[str, Any], gate_id: str, answer: dict[str, Any]) -> dict[str, Any]:
    update = _apply_answer(current, gate_id, answer)
    merged = {**current, **update}
    if gate_id == "intake":
        artifacts = dict(merged.get("artifacts") or {})
        body = json.dumps(
            {
                "work_mode": merged.get("work_mode"),
                "output_targets": _targets(merged),
                "tone": merged.get("tone"),
            },
            ensure_ascii=False,
            indent=2,
        )
        artifacts["01_scenario.json"] = await save_artifact(
            _context(run.db, merged), "01_scenario.json", body
        )
        update["artifacts"] = artifacts
        merged = {**merged, "artifacts": artifacts}
    if gate_id == "review":
        artifacts = dict(merged.get("artifacts") or {})
        scenario = {
            "work_mode": merged.get("work_mode"),
            "output_targets": _targets(merged),
            "tone": merged.get("tone"),
            "approach": merged.get("approach"),
            "bottleneck_level": merged.get("bottleneck_level"),
            "prevention_categories": list(merged.get("prevention_categories") or []),
            "template": merged.get("template"),
            "profile_photo": bool(merged.get("profile_photo", True)),
        }
        artifacts["01_scenario.json"] = await save_artifact(
            _context(run.db, merged),
            "01_scenario.json",
            json.dumps(scenario, ensure_ascii=False, indent=2),
        )
        update["artifacts"] = artifacts
        merged = {**merged, "artifacts": artifacts}
    if gate_id in {"level", "prevention"}:
        artifacts = dict(merged.get("artifacts") or {})
        scenario = {
            "work_mode": merged.get("work_mode"),
            "output_targets": _targets(merged),
            "tone": merged.get("tone"),
            "approach": merged.get("approach"),
            "bottleneck_level": merged.get("bottleneck_level"),
            "prevention_categories": list(merged.get("prevention_categories") or []),
        }
        artifacts["01_scenario.json"] = await save_artifact(
            _context(run.db, merged),
            "01_scenario.json",
            json.dumps(scenario, ensure_ascii=False, indent=2),
        )
        update["artifacts"] = artifacts
        merged = {**merged, "artifacts": artifacts}
    if gate_id == "projects" and run.db is not None:
        from app.infrastructure.store_projects import ProjectStore

        project = _chosen_project(merged)
        blueprint_id = uuid4()
        title = str(project.get("title") or project.get("name") or "").strip() or "프로젝트 기획서"
        await ProjectStore(run.db).create_graph_blueprint(
            blueprint_id, cast("UUID", merged.get("user_id")), merged.get("conversation_id"), title, project
        )
        update["blueprint_id"] = str(blueprint_id)
        merged = {**merged, "blueprint_id": str(blueprint_id)}
    if gate_id == "path" and run.db is not None and update.get("access_path"):
        from app.harness.personal.code_session import ask_open_code, blueprint_brief

        project = _chosen_project(merged)
        if project:
            brief = blueprint_brief(project)
            # The card asks about this text, so the user sees all of it first.
            emit({"token": brief})
            await ask_open_code(run.db, {**merged, "job_id": job_of(merged)}, brief)
    return _advance(merged, gate_id, update)


async def gate_node(run: ResumeRun, gate_id: str, state: ResumeGraphState) -> dict[str, Any]:
    current = current_of(state)
    if gate_id == "analyze" and _scenario_letter(current) == "E":
        return await accepted(run, current, gate_id, {"option_id": "continue"})
    if not _must_stop(current, gate_id):
        if gate_id not in _INTAKE_NEXT and (gate_id in _NEVER_ASKED or len(_gate_options(current, gate_id)) > 1):
            event = _choice(current, gate_id, auto=True)
            _emit_auto(event)
            if gate_id in DECISION_GATES:
                await decided(run, current, event)
        answer = _auto_answer(gate_id, current)
        if gate_id == "feedback" and answer.get("option_id") == "keep":
            return {"status": "done", "phase": "feedback", "goto": "end"}
        return await accepted(run, current, gate_id, answer)
    asks = int(current.get("intake_asks") or 0)
    event = _choice(
        current,
        gate_id,
        auto=False,
        cycle=asks if gate_id == "intake" and asks else None,
    )
    await _ask(run.db, current, event)
    answer = (
        interrupt(
            {
                "approval_id": event["id"],
                "awaiting": "choice",
                "kind": "RESUME_GATE",
                "gate": gate_id,
            }
        )
        or {}
    )
    if _cancelled(answer):
        return {"status": "cancelled", "phase": current["phase"], "goto": "end"}
    if gate_id == "ask":
        return _answered_ask(current, answer)
    if gate_id == "strategy" and answer.get("option_id") == "restore" and _strategy_ask(current):
        return _restored(current)
    if gate_id == "validate_cap" and answer.get("option_id") == "change":
        return {
            "validation_failures": 0,
            "status": "active",
            "phase": "approach",
            "goto": "end",
        }
    if gate_id == "feedback" and answer.get("option_id") == "keep":
        return {"status": "done", "phase": "feedback", "goto": "end"}
    if gate_id == "analyze" and answer.get("option_id") == "score":
        return {"status": "done", "phase": "analyze", "goto": "end"}
    if gate_id == "analyze" and answer.get("option_id") == "feedback":
        return {"status": "active", "phase": "feedback", "goto": "end"}
    if gate_id == "intake" and answer.get("option_id") == "change":
        stayed = _apply_answer(current, gate_id, answer)
        return {
            **stayed,
            "phase": "intake",
            "status": "active",
            "goto": "end",
            "intake_asks": int(current.get("intake_asks") or 0) + 1,
        }
    if answer.get("text") and not answer.get("option_id") and not _option_ids(answer):
        stayed = _apply_answer(current, gate_id, answer)
        text = str(answer["text"])
        stayed["phase"] = "strategy" if text.startswith("피드백만") else current["phase"]
        stayed["status"] = "active"
        stayed["goto"] = "end"
        if stayed["phase"] == current["phase"]:
            stayed["gate_epoch"] = int(current.get("gate_epoch") or 0) + 1
        return stayed
    if not answer.get("option_id") and not _option_ids(answer):
        answer = {**answer, **_auto_answer(gate_id, current)}
    return await accepted(run, current, gate_id, answer)
