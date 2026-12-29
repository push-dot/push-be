"""The fit score of a draft, and the boost that raises it."""
from __future__ import annotations

import logging
import time
from typing import Any, cast

from langgraph.types import (
    interrupt,
)

from app.harness.evidence_loop.budget import (
    budget_for,
)
from app.harness.personal.resume.booster import (
    boost_cycle,
)
from app.harness.personal.resume.drafts import (
    draft_text,
)
from app.harness.personal.resume.file_names import (
    _target_company,
)
from app.harness.personal.resume.flow import (
    _cancelled,
    _must_stop,
)
from app.harness.personal.resume.gates import (
    _ask,
    _choice,
    _emit_auto,
)
from app.harness.personal.resume.phase_model import (
    _context,
    _output,
    _store_output,
    resume_text_for,
)
from app.harness.personal.resume.posting_input import (
    _fit_posting,
    _has_posting,
    _job_terms,
    _posting,
    posting_unreadable,
)
from app.harness.personal.resume.progress import analyze_steps, think_event, todo_event
from app.harness.personal.resume.progress_fit import (
    added_keywords,
    boost_fit,
    boost_line,
    boost_rounds,
    fit_card,
    fit_failed_line,
    fit_line,
)
from app.harness.personal.resume.progress_posting import company_line, posting_line
from app.harness.personal.resume.progress_resume import github_line, resume_line
from app.harness.personal.resume.run import (
    ResumeRun,
)
from app.harness.personal.resume.run_helpers import (
    _emit_papers,
    _fit_user,
    resume_text,
    save_named,
    user_plan,
    verified_craft,
)
from app.harness.personal.resume.state import (
    ResumeGraphState,
)
from app.harness.status import (
    SCORE_FIT,
    job_of,
    notice,
    running_job,
    working,
)
from app.harness.tools import (
    emit,
)
from app.harness.turn import (
    turn_model,
)


def _boost_detail(step: dict[str, Any]) -> str:
    gain = step["gain"]
    signed = f"+{gain:.1f}" if gain >= 0 else f"{gain:.1f}"
    return f"적합도 {step['before']:.1f} → {step['after']:.1f} ({signed})"


_KEPT = "이전 버전이 더 좋아서 그대로 뒀어요."


_NO_POSTING_ASK = "공고 링크와 이력서를 보내 주시면 이 초안을 공고에 맞춰 더 다듬어 드릴게요."


async def score_text(run: ResumeRun, state: dict[str, Any], text: str) -> dict[str, Any]:
    from app.framework.fit_judge import judge_fit
    from app.framework.permit import AiPermit
    from app.harness.binding import current_ai_gate
    from app.infrastructure.posting_fit_cache import read_plan

    user_id = _fit_user(state)
    query = None if run.db is None else run.db.q()
    plan = await read_plan(query, user_id)
    posting = _fit_posting(state)
    # Preferred items weigh half a required one only when they are passed as preferred.
    requirements = list(posting["required"]) or list(posting["preferred"])
    preferred = list(posting["preferred"]) if posting["required"] else []
    description = _posting(state)[1]
    return await judge_fit(
        requirements,
        posting["keywords"] or [*requirements, *preferred],
        description,
        text,
        plan,
        permit=AiPermit(None if run.db is None else run.db.q, user_id),
        gate=current_ai_gate(),
        job_id=job_of(state) or None,
        user_id=user_id,
        preferred=preferred,
    )


async def score_draft(run: ResumeRun, state: dict[str, Any]) -> dict[str, Any]:
    return await score_text(run, state, draft_text(state.get("drafts")))


async def analyze_fit(run: ResumeRun, state: dict[str, Any]) -> float | None:
    from app.harness.binding import current_ai_gate

    if current_ai_gate() is None or not _has_posting(state):
        return None
    working(SCORE_FIT)
    text = await resume_text(run, state)
    if not text.strip():
        return None
    try:
        view = await score_text(run, state, text)
    except Exception:
        logging.getLogger(__name__).warning("analyze fit failed", exc_info=True)
        emit(fit_failed_line())
        notice("적합도를 계산하지 못했어요")
        return None
    score = float(view["fitScore"])
    analysis: Any = state.get("analysis") if isinstance(state.get("analysis"), dict) else {}
    emit(fit_line(score))
    emit(fit_card(view, _job_terms(analysis), text, analysis.get("improvements") or []))
    return score


async def report_analysis(run: ResumeRun, state: dict[str, Any]) -> float | None:
    analysis: Any = state.get("analysis") if isinstance(state.get("analysis"), dict) else {}
    inputs: Any = state.get("inputs") if isinstance(state.get("inputs"), dict) else {}
    company: Any = analysis.get("company") if isinstance(analysis.get("company"), dict) else {}
    steps, added = analyze_steps(inputs, analysis, company=bool(company))
    lines = {
        "resume": lambda: resume_line(inputs, analysis),
        "github": lambda: github_line(analysis),
        "company": lambda: company_line([str(url) for url in company.get("sources") or []]),
        "posting": lambda: posting_line(analysis),
    }
    failed = posting_unreadable(inputs, analysis)
    fit_from = None
    index = 0
    # A step is ticked only when its work happened; the others leave the list.
    if not (await resume_text(run, state)).strip():
        steps = [step for step in steps if step[0] != "resume"]
        emit(todo_event("analyze", steps, index, added))
    while index < len(steps):
        key = steps[index][0]
        dropped: tuple[str, ...] = ()
        if key == "fit":
            if not failed and _has_posting(state):
                fit_from = await analyze_fit(run, state)
            if fit_from is None:
                dropped = ("fit",)
        elif key == "posting" and failed:
            emit(posting_line(analysis, failed=True))
            dropped = ("posting", "fit")
        else:
            emit(lines[key]())
        if dropped:
            steps = [step for step in steps if step[0] not in dropped]
        else:
            index += 1
        emit(todo_event("analyze", steps, index, added))
    return fit_from


async def boost(run: ResumeRun, state: ResumeGraphState) -> dict[str, Any]:
    if not _has_posting(state):
        emit({"token": _NO_POSTING_ASK})
        return {
            "reply": _NO_POSTING_ASK,
            "reply_job": running_job(),
            "status": "done",
            "phase": "present",
            "goto": "end",
        }
    drafts = dict(state.get("drafts") or {})
    from_resume = False
    if not draft_text(drafts):
        body = await resume_text_for(run.db, cast("dict[str, Any]", state))
        if body:
            drafts = {"markdown": body}
            from_resume = True
    view_state: dict[str, Any] = {**state, "drafts": drafts}
    scores = [float(item) for item in (view_state.get("scores") or [])]
    parts = view_state.get("boost_parts") or {}
    if not scores:
        base = await score_draft(run, view_state)
        scores.append(float(base["fitScore"]))
        parts = base.get("parts") or {}
    version = int(view_state.get("draft_version") or 1) + 1
    current = {**view_state, "phase": "craft", "draft_version": version}
    ctx = _context(run.db, view_state)
    chat = turn_model.get() or run.model
    started = time.monotonic()
    output = await _output(chat, "craft", current, ctx)
    if chat is not None:
        output, _left = await verified_craft(run, chat, current, output)
        emit(think_event("craft", time.monotonic() - started))
    tried = {**drafts, **output}
    view = await score_draft(run, {**view_state, "drafts": tried})
    new_score = float(view["fitScore"])
    if new_score < scores[-1]:
        # The new draft scored lower. Keep the text we had, and count the round with no gain.
        kept: dict[str, Any] = {}
        if from_resume:
            kept = await _store_output(run.db, view_state, "craft", drafts)
        scores.append(scores[-1])
        return {**kept, "scores": scores, "boost_kept": True}
    stored = await _store_output(run.db, current, "craft", output)
    await _emit_papers(run.db, current, stored)
    scores.append(new_score)
    terms, _description = _posting(view_state)
    line = boost_line(
        len(scores) - 1,
        scores[-2],
        scores[-1],
        parts,
        view.get("parts"),
        added=added_keywords(terms, draft_text(drafts), draft_text(stored.get("drafts"))),
        company=_target_company(view_state),
    )
    emit(line)
    rounds = boost_rounds(view_state.get("boost_rounds"), job_of(view_state), line)
    emit(boost_fit(scores[0], scores[-1], rounds["items"]))
    return {
        **stored,
        "scores": scores,
        "boost_parts": view.get("parts") or {},
        "boost_rounds": rounds,
        "draft_version": version,
        "boost_kept": False,
    }


async def _finish_boost(run: ResumeRun, state: ResumeGraphState, outcome: dict[str, Any], stopped: str) -> dict[str, Any]:
    artifacts = dict(state.get("artifacts") or {})
    artifacts["05_boost_history.json"] = await save_named(run,
        state,
        "05_boost_history.json",
        {"history": outcome["history"]},
    )
    fit = {}
    if outcome["history"]:
        fit["fit_to"] = outcome["score"]
        if state.get("fit_from") is None:
            fit["fit_from"] = outcome["history"][0]["before"]
    return {
        **fit,
        "phase": "review",
        "scores": [],
        "boost_parts": {},
        "boost_acked": 0,
        "boost_stopped": stopped,
        "boost_kept": False,
        "artifacts": artifacts,
        "status": "active",
        "goto": "end",
    }


async def boost_gate(run: ResumeRun, state: ResumeGraphState) -> dict[str, Any]:
    if not _has_posting(state):
        return {
            "reply": _NO_POSTING_ASK,
            "reply_job": running_job(),
            "status": "done",
            "phase": "present",
            "goto": "end",
        }
    outcome = boost_cycle(
        {
            "scores": state.get("scores") or [],
            "acked": int(state.get("boost_acked") or 0),
            "defer": True,
        }
    )
    pending = outcome.get("pending")
    phase = state.get("phase") or "review"
    if pending is None:
        stopped = outcome["stopped"]
        if stopped == "continue":
            stopped = "max"
        return await _finish_boost(run, state, outcome, stopped)
    kept = bool(state.get("boost_kept"))
    detail = _KEPT if kept else _boost_detail(pending)
    stopped = outcome["stopped"]
    if stopped in {"stall", "max"}:
        if stopped == "stall":
            note = "더 올리기 어려워서 여기서 멈출게요."
        elif pending["gain"] < 0:
            note = "여기서 멈출게요."
        else:
            note = "최대 5번까지 올렸어요."
        emit({"token": _KEPT if kept else f"{detail}. {note}"})
        return await _finish_boost(run, state, outcome, stopped)
    auto = not _must_stop(state, "boost")
    capped = auto and (state.get("access_mode") or "AUTO") == "AUTO"
    budget = budget_for(await user_plan(run, state))
    if capped and pending["cycle"] >= max(1, budget.boost_cycles):
        note = "여기서 멈출게요." if pending["gain"] < 0 else "이번에는 여기까지 올렸어요."
        emit({"token": _KEPT if kept else f"{detail}. {note}"})
        return await _finish_boost(run, state, outcome, "budget")
    if auto:
        if kept:
            emit({"token": _KEPT})
        _emit_auto(_choice(state, "boost", auto=True, cycle=pending["cycle"], detail=detail))
        answer: dict[str, Any] = {"option_id": "continue"}
    else:
        event = _choice(state, "boost", auto=False, cycle=pending["cycle"], detail=detail)
        await _ask(run.db, state, event)
        answer = (
            interrupt(
                {
                    "approval_id": event["id"],
                    "awaiting": "choice",
                    "kind": "RESUME_GATE",
                    "gate": "boost",
                    "cycle": pending["cycle"],
                    "before": pending["before"],
                    "after": pending["after"],
                    "gain": pending["gain"],
                }
            )
            or {}
        )
    if _cancelled(answer):
        return {"status": "cancelled", "phase": phase, "goto": "end"}
    option = answer.get("option_id") or "continue"
    stopped = "stop" if option == "stop" else outcome["stopped"]
    if stopped == "continue":
        return {
            "boost_acked": int(outcome["cycles"]),
            "boost_stopped": stopped,
            "status": "active",
            "phase": phase,
            "goto": "p3c_boost",
        }
    return await _finish_boost(run, state, outcome, stopped)
