"""The nodes of the design, approach and validation steps."""
from __future__ import annotations

import json
from collections.abc import (
    Mapping,
)
from typing import Any

from langchain_core.messages import (
    HumanMessage,
    SystemMessage,
)

from app.harness.personal.resume.phase_instructions import (
    _VALIDATE_BP_NOTE,
)
from app.harness.personal.resume.phase_model import (
    _context,
    _parsed,
)
from app.harness.personal.resume.progress_closing import (
    blueprints_plan,
    evidence_kinds,
    titled_projects,
)
from app.harness.personal.resume.prompts import (
    phase_prompt_for_harness,
)
from app.harness.personal.resume.run import (
    ResumeRun,
    current_of,
)
from app.harness.personal.resume.run_helpers import (
    save_named,
)
from app.harness.personal.resume.state import (
    ResumeGraphState,
)
from app.harness.personal.resume.workspace import (
    load_notes,
)
from app.harness.status import (
    notice,
    running_job,
)
from app.harness.tools import (
    emit,
)
from app.harness.turn import (
    turn_model,
)

_VALIDATE_CAP = 3


def _invalid(output: dict[str, Any]) -> bool:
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


async def design_node(state: ResumeGraphState) -> dict[str, Any]:
    reply = "검토를 마쳤어요. 디자인을 골라 주세요."
    emit({"token": reply})
    return {"reply": reply, "reply_job": running_job(), "phase": "review"}


async def approach_node(state: ResumeGraphState) -> dict[str, Any]:
    reply = "방향을 골라 주세요."
    emit({"token": reply})
    return {
        "reply": reply,
        "reply_job": running_job(),
        "phase": "approach",
        "retry": False,
    }


async def validate_node(run: ResumeRun, state: ResumeGraphState) -> dict[str, Any]:
    current = current_of(state)
    chat = turn_model.get() or run.model
    if chat is None:
        output: Any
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


async def validate_bp_node(run: ResumeRun, state: ResumeGraphState) -> dict[str, Any]:
    current = current_of(state)
    chat = turn_model.get() or run.model
    if chat is None:
        output: Any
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
    kinds = evidence_kinds(await load_notes(_context(run.db, current)))
    kept, plan = blueprints_plan(blueprints.get("projects"), output, kinds)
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
