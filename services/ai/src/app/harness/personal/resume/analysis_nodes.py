"""The nodes around the analysis, the feedback and the quality check."""
from __future__ import annotations

import json
from typing import Any

from langgraph.types import (
    interrupt,
)

from app.harness.personal.resume.flow import (
    _cancelled,
)
from app.harness.personal.resume.phase_model import (
    _context,
)
from app.harness.personal.resume.posting_input import (
    _PASTED_POSTING,
    _fit_posting,
    _remember_pasted_posting,
    merge_inputs,
)
from app.harness.personal.resume.progress_closing import (
    apply_recommendations_line,
    evidence_kinds,
    feedback_line,
    feedback_plan,
    quality_diff,
    quality_line,
    quality_text,
)
from app.harness.personal.resume.run import (
    ResumeRun,
    current_of,
)
from app.harness.personal.resume.run_helpers import (
    save_named,
)
from app.harness.personal.resume.scoring import (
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
    running_job,
)
from app.harness.tools import (
    emit,
)


def _feedback_text(state: dict[str, Any]) -> str:
    analysis: Any = state.get("analysis") if isinstance(state.get("analysis"), dict) else {}
    for key in ("message", "summary", "feedback"):
        value = analysis.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return "피드백을 정리했어요."


_READ_FAILED_ASK = (
    "공고 내용을 읽지 못했어요. 주요 업무와 자격 요건을 복사해 "
    "여기에 붙여 넣어 주세요."
)
# A reply shorter than this is not a posting; the same request goes out again.
_POSTING_MIN_CHARS = 20


async def parse_resume(run: ResumeRun, state: ResumeGraphState) -> dict[str, Any]:
    analysis = state.get("analysis") or {}
    return {"parsed_file": await save_named(run, state, "01_parsed_resume.json", analysis)}


async def explore_github(run: ResumeRun, state: ResumeGraphState) -> dict[str, Any]:
    analysis = state.get("analysis") or {}
    findings: Any = analysis.get("github") if isinstance(analysis.get("github"), dict) else {}
    return {"github_file": await save_named(run, state, "01_github_findings.json", findings)}


async def analyze_job(run: ResumeRun, state: ResumeGraphState) -> dict[str, Any]:
    analysis = state.get("analysis") or {}
    jobs: Any = analysis.get("jobs") if isinstance(analysis.get("jobs"), (dict, list)) else {}
    return {"job_file": await save_named(run, state, "01_job_analyses.json", jobs)}


async def classify_scenario(run: ResumeRun, state: ResumeGraphState) -> dict[str, Any]:
    analysis = state.get("analysis") or {}
    scenario = state.get("scenario") or analysis.get("scenario") or "A"
    artifacts = dict(state.get("artifacts") or {})
    artifacts["01_parsed_resume.json"] = state.get("parsed_file") or ""
    artifacts["01_github_findings.json"] = state.get("github_file") or ""
    artifacts["01_job_analyses.json"] = state.get("job_file") or ""
    fit_body = json.dumps({"fit": analysis.get("fit")}, ensure_ascii=False)
    artifacts["02_fit_score.json"] = await save_artifact(
        _context(run.db, state), "02_fit_score.json", fit_body
    )
    update: dict[str, Any] = {"scenario": str(scenario), "artifacts": artifacts}
    inputs = dict(state.get("inputs") or {})
    frozen = _fit_posting({**state, "inputs": inputs})
    if not isinstance(inputs.get("fit_posting"), dict) and any(frozen.values()):
        inputs["fit_posting"] = frozen
        update["inputs"] = inputs
    fit_from = await report_analysis(run, {**state, "inputs": inputs})
    if fit_from is not None:
        update["fit_from"] = fit_from
    return update


async def feedback_node(run: ResumeRun, state: ResumeGraphState) -> dict[str, Any]:
    current = current_of(state)
    notes = await load_notes(_context(run.db, current))
    plan = feedback_plan(current.get("analysis") or {}, evidence_kinds(notes))
    if plan is not None:
        emit(feedback_line(len(plan["rows"])))
        emit(plan)
        reply = "이 공고에 맞춰 고칠 점이에요."
    else:
        reply = _feedback_text(current)
    emit({"token": reply})
    return {"reply": reply, "reply_job": running_job(), "phase": "feedback"}


async def quality_gate(run: ResumeRun, state: ResumeGraphState) -> dict[str, Any]:
    current = current_of(state)
    review: Any = current.get("review") if isinstance(current.get("review"), dict) else {}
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


async def read_failed_notice(state: ResumeGraphState) -> dict[str, Any]:
    emit({"token": _READ_FAILED_ASK})
    return {"reply": _READ_FAILED_ASK, "reply_job": running_job(), "phase": "analyze"}


async def read_failed_gate(run: ResumeRun, state: ResumeGraphState) -> dict[str, Any]:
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
        run.db, current.get("user_id"), {**current, "inputs": inputs}, text
    )
    return {
        "inputs": inputs,
        "gate_epoch": int(current.get("gate_epoch") or 0) + 1,
        "status": "active",
        "phase": "analyze",
        "goto": "end",
    }
