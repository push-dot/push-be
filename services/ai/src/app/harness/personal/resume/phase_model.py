"""The call of the model for a phase, and its result."""
from __future__ import annotations

import json
import logging
from collections.abc import Mapping
from dataclasses import (
    replace,
)
from typing import TYPE_CHECKING, Any

from langchain_core.messages import (
    AIMessage,
    HumanMessage,
    SystemMessage,
    ToolMessage,
)
from pydantic import (
    ValidationError,
)

from app.domain.periods import right_lengths_in
from app.framework.models import (
    _content,
)
from app.framework.untrusted import (
    DATA_RULE,
    as_data,
)
from app.harness.binding import (
    bound_core,
)
from app.harness.personal.resume.drafts import (
    chosen_document_text,
    draft_text,
)
from app.harness.personal.resume.gates import (
    _targets,
)
from app.harness.personal.resume.phase_instructions import (
    phase_instructions,
)
from app.harness.personal.resume.posting_input import (
    _job_terms,
)
from app.harness.personal.resume.profile_document import (
    load_document_markdown,
    load_profile_resume,
)
from app.harness.personal.resume.tools import (
    RESUME_TOOLS,
    FitArgs,
    _fit_document,
    save_artifact,
)
from app.harness.personal.resume.workspace import (
    ledger_text,
    load_notes,
)
from app.harness.policy import (
    Tier,
)
from app.harness.reply_lang import (
    phase_note,
)
from app.harness.source_text import (
    read_source_text,
)
from app.harness.status import (
    job_of,
)
from app.harness.tools import (
    RETRY_WARNING,
    ToolContext,
    call_retrying,
    emit,
    to_structured_tool,
)
from app.harness.turn import (
    _CAP,
)
from app.harness.turn_zone import today, today_note

if TYPE_CHECKING:
    from app.db import DB

_ARTIFACTS = {
    "present": "06_present.json",
}


def _artifact_body(name: str, output: dict[str, Any]) -> str:
    if name.endswith(".md"):
        text = output.get("markdown") or output.get("text")
        if isinstance(text, str) and text.strip():
            return text
    return json.dumps(output, ensure_ascii=False, indent=2)


def _context(db: DB | None, state: Mapping[str, Any]) -> ToolContext:
    return ToolContext(
        user_id=str(state.get("user_id") or ""),
        company_id=None,
        conversation_id=str(state.get("conversation_id") or ""),
        job_id=job_of(state),
        tool_call_id="",
        db=db,
        core=bound_core.get(),
        inputs=dict(state.get("inputs") or {}),
    )


def target_body(state: dict[str, Any], output: dict[str, Any], target: str, body: str) -> str:
    """markdown holds the first target; documents holds every other one."""
    if target == _targets(state)[0]:
        return body
    documents = output.get("documents")
    text = documents.get(target) if isinstance(documents, dict) else None
    return text if isinstance(text, str) and text.strip() else body


def _draft_bodies(output: dict[str, Any]) -> list[str]:
    """Every document body an output carries: markdown and each of documents."""
    documents: Any = output.get("documents") if isinstance(output.get("documents"), dict) else {}
    bodies = (output.get("markdown"), *documents.values())
    return [body for body in bodies if isinstance(body, str) and body.strip()]


def _bodies(phase: str, state: dict[str, Any], output: dict[str, Any]) -> list[tuple[str, str]]:
    if phase == "craft":
        version = int(state.get("draft_version") or 1)
        body = _artifact_body(f"03_draft_resume_v{version}.md", output)
        return [
            (f"03_draft_{target}_v{version}.md", target_body(state, output, target, body))
            for target in _targets(state)
        ]
    if phase == "publish":
        body = _artifact_body("05_final_resume.md", output)
        drafts: Any = state.get("drafts") if isinstance(state.get("drafts"), dict) else {}
        return [
            (f"05_final_{target}.md",
             target_body(state, output, target, target_body(state, drafts, target, body)))
            for target in _targets(state)
        ]
    if phase == "blueprints":
        body = _artifact_body("06_experience_blueprints.json", output)
        return [("06_experience_blueprints.json", body)]
    if phase == "strategy":
        return [
            ("02_strategy.json", _artifact_body("02_strategy.json", output)),
            ("02_fit_score.json", json.dumps({"fit": output.get("fit")}, ensure_ascii=False)),
        ]
    if phase == "review":
        return [("04_review_report.json", _artifact_body("04_review_report.json", output))]
    name = _ARTIFACTS.get(phase)
    if not name:
        return []
    return [(name, _artifact_body(name, output))]


async def _store_output(db: DB | None, state: dict[str, Any], phase: str, output: dict[str, Any]) -> dict[str, Any]:
    artifacts = dict(state.get("artifacts") or {})
    ctx = _context(db, state)
    template = state.get("template")
    for name, body in _bodies(phase, state, output):
        artifacts[name] = await save_artifact(ctx, name, body, template)
    bucket = {
        "analyze": "analysis",
        "strategy": "strategy",
        "craft": "drafts",
        "review": "review",
        "blueprints": "blueprints",
    }.get(phase)
    update = {"artifacts": artifacts}
    if bucket:
        prior = dict(state.get(bucket) or {})
        merged = {**prior, **output}
        if phase == "analyze":
            # run_explore writes posting_read only when the reader ran this run. A rerun reuses
            # the saved reader result, so a False from the earlier posting input is stale once the
            # fresh analysis has requirements. The ask and stage markers are per-run too:
            # run_explore leaves them out when they do not apply.
            if (
                "posting_read" not in output
                and merged.get("posting_read") is False
                and _job_terms(merged)
            ):
                merged.pop("posting_read", None)
            for key in ("ask", "stage_late", "stage_failed"):
                if key not in output:
                    merged.pop(key, None)
        if phase == "strategy":
            for key in ("focus", "steps"):
                if key in prior:
                    merged[key] = prior[key]
        update[bucket] = merged
    return update


def _looks_json(text: str) -> bool:
    return text.startswith("{") or text.startswith("[")


def _parsed(reply: Any) -> dict[str, Any] | None:
    """A phase answer is one JSON object. Anything else is rejected, never shown as text."""
    if isinstance(reply, dict):
        return reply
    if isinstance(reply, (list, tuple)):
        return None
    text = (reply if isinstance(reply, str) else _content(reply)).strip()
    if text.startswith("```"):
        text = text.strip("`").removeprefix("json").strip()
    try:
        parsed = json.loads(text)
    except json.JSONDecodeError:
        return None if _looks_json(text) else {"text": text}
    return parsed if isinstance(parsed, dict) else None


def _as_ai(reply: Any) -> AIMessage:
    if isinstance(reply, AIMessage):
        return reply
    if isinstance(reply, str):
        return AIMessage(content=reply)
    return AIMessage(content=json.dumps(reply, ensure_ascii=False))


_OBJECT_ONLY = "JSON 객체 하나로만 다시 답해 주세요. 배열이나 목록은 받지 않아요."


async def _attached_source_text(db: DB | None, state: dict[str, Any]) -> str:
    inputs: Any = state.get("inputs") if isinstance(state.get("inputs"), dict) else {}
    parts = []
    # The closing message says so; a later read that gets every file takes it back.
    state["attachment_left_out"] = False
    for item in inputs.get("attachments") or []:
        try:
            found = await read_source_text(db, state.get("user_id"), item)
        except Exception as exc:
            logging.getLogger(__name__).warning(
                "attached file left out of the resume: %s", type(exc).__name__)
            state["attachment_left_out"] = True
            continue
        if not found or found.get("error"):
            logging.getLogger(__name__).warning(
                "attached file left out of the resume: %s",
                found.get("error") if found else "not found")
            state["attachment_left_out"] = True
            continue
        text = str(found.get("text") or "").strip()
        if text:
            parts.append(text)
    return "\n\n".join(parts)


async def resume_source_for(
    db: DB | None, state: dict[str, Any], *, ctx: ToolContext | None = None
) -> tuple[str, str]:
    """(label, text) of the resume source, by priority. Job posting pages are never one."""
    inputs = state.get("inputs") if isinstance(state.get("inputs"), dict) else {}
    pasted = chosen_document_text(inputs)
    if pasted:
        return "conversation", pasted
    draft = draft_text(state.get("drafts"))
    if draft:
        return "draft", draft
    attached = await _attached_source_text(db, state)
    if attached:
        return "conversation", attached
    document = await load_document_markdown(db, state)
    if document:
        return "conversation", document
    _name, profile = await load_profile_resume(db, state.get("user_id"))
    if profile.strip():
        return "profile", profile
    state["evidence_left_out"] = False
    try:
        evidence = await _fit_document(ctx or _context(db, state), FitArgs())
    except Exception as exc:
        state["evidence_left_out"] = True
        logging.getLogger(__name__).warning(
            "evidence left out of the resume: %s", type(exc).__name__)
        evidence = ""
    if evidence.strip():
        return "library", evidence
    analysis: Any = state.get("analysis") if isinstance(state.get("analysis"), dict) else {}
    resume = analysis.get("resume")
    if resume:
        return "analysis", json.dumps(resume, ensure_ascii=False)
    return "", ""


async def resume_text_for(db: DB | None, state: dict[str, Any], *, ctx: ToolContext | None = None) -> str:
    return (await resume_source_for(db, state, ctx=ctx))[1]


_READ_TOOLS = {tool.name: tool for tool in RESUME_TOOLS if tool.tier is Tier.READ}
_LEDGER_PHASES = frozenset({"strategy", "craft", "review", "publish"})


async def _read_tool(call: dict[str, Any], ctx: ToolContext) -> dict[str, Any]:
    tool = _READ_TOOLS.get(call["name"])
    if tool is None:
        return {"error": "UNKNOWN_TOOL"}
    try:
        args = tool.args_model.model_validate(call.get("args") or {})
    except ValidationError:
        return {"error": "INVALID_ARGS"}
    result, _ok, retried = await call_retrying(tool, args, replace(ctx, tool_call_id=call["id"]))
    line = {
        "type": "tool",
        "name": tool.name,
        "state": "err" if "error" in result else "ok",
        "summary": tool.summarize(args),
        "tier": tool.tier.value,
    }
    if retried:
        line["warning"] = RETRY_WARNING
    emit(line)
    return result


# A stored 서류 has no tool that reads it, so its text rides in the state the phase prompt gets.
_RESUME_TEXT_LIMIT = 20_000


async def _phase_context(phase: str, state: dict[str, Any], ctx: ToolContext) -> dict[str, Any]:
    context = {
        key: state.get(key)
        for key in (
            "phase",
            "work_mode",
            "scenario",
            "inputs",
            "analysis",
            "strategy",
            "drafts",
            "review",
            "template",
            "output_targets",
            "fit_from",
            "approach",
            "bottleneck_level",
            "prevention_categories",
            "verify_feedback",
            "review_objections",
        )
    }
    inputs: Any = state.get("inputs") if isinstance(state.get("inputs"), dict) else {}
    if phase == "analyze":
        # The analyze phase reads the posting page only to extract job requirements.
        context["inputs"] = dict(inputs)
    else:
        # Every other phase gets the requirements from analysis.jobs, never the raw page.
        context["inputs"] = {key: value for key, value in inputs.items() if key != "pages"}
    source, resume_text = await resume_source_for(ctx.db, state, ctx=ctx)
    if resume_text:
        cut = len(resume_text) > _RESUME_TEXT_LIMIT
        context["resume_source"] = source
        context["resume_text"] = resume_text[:_RESUME_TEXT_LIMIT] + ("\n…(이하 생략)" if cut else "")
    if phase in _LEDGER_PHASES:
        context["evidence_ledger"] = ledger_text(await load_notes(ctx))
    return context


def _with_lengths(value: dict[str, Any], state: dict[str, Any], context: dict[str, Any]) -> dict[str, Any]:
    raw = state.get("inputs")
    inputs: dict[str, Any] = raw if isinstance(raw, dict) else {}
    steer = inputs.get("steer")
    if isinstance(steer, list):
        words = "\n".join(str(item) for item in steer)
    elif steer:
        words = str(steer)
    else:
        words = ""
    resume_text = context.get("resume_text")
    said = f"{resume_text if isinstance(resume_text, str) else ''}\n{words}"
    fixed = right_lengths_in(value, today(), said)
    return fixed if isinstance(fixed, dict) else value


async def _output(model: Any, phase: str, state: dict[str, Any], ctx: ToolContext) -> dict[str, Any]:
    if model is None:
        return _with_lengths({"summary": phase}, state, {})
    context = await _phase_context(phase, state, ctx)
    prompt = phase_instructions(phase, state)
    raw = json.dumps(context, ensure_ascii=False)
    messages = [
        SystemMessage(
            content=prompt
            + "\n\n결과는 JSON 객체 하나로만 답하고, 사용자에게 보여줄 한두 문장은 message 키에 넣는다."
            + "\n\n" + DATA_RULE
            + phase_note(state.get("inputs"))
            + today_note(raw)
        ),
        HumanMessage(content=as_data(raw, "resume_state", None)),
    ]
    used = 0
    retried = False
    while True:
        if used >= _CAP or not hasattr(model, "bind_tools"):
            reply = await model.ainvoke(messages)
            parsed = _parsed(reply)
            if parsed is None and not retried:
                retried = True
                messages = [*messages, _as_ai(reply), HumanMessage(content=_OBJECT_ONLY)]
                continue
            return _with_lengths(parsed if parsed is not None else {"summary": phase}, state, context)
        reply = await model.bind_tools(
            [to_structured_tool(tool) for tool in _READ_TOOLS.values()],
        ).ainvoke(messages)
        calls = getattr(reply, "tool_calls", None) or []
        if not calls:
            parsed = _parsed(reply)
            if parsed is None and not retried:
                retried = True
                messages = [*messages, _as_ai(reply), HumanMessage(content=_OBJECT_ONLY)]
                continue
            return _with_lengths(parsed if parsed is not None else {"summary": phase}, state, context)
        messages.append(reply)
        for call in calls:
            result = await _read_tool(call, ctx) if used < _CAP else {"error": "도구 호출 한도"}
            used += 1
            messages.append(
                ToolMessage(
                    content=as_data(json.dumps(result, ensure_ascii=False), str(call.get("name"))),
                    tool_call_id=call["id"])
            )
