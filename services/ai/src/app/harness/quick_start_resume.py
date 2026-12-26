"""The way into the resume flow and back."""
from __future__ import annotations

import json
from collections.abc import Callable, Mapping
from typing import TYPE_CHECKING, Any
from uuid import UUID

from langchain_core.messages import SystemMessage
from langgraph.config import get_stream_writer
from langgraph.types import Command

from app.harness.reply_lang import named_document_language
from app.harness.turn_context import _human_text
from app.harness.turn_notes import _CARRY, _RESUME_FIX

if TYPE_CHECKING:
    from app.db import DB

_FLOW_DONE = {
    "cancelled": "서류 작성을 그만뒀어요.",
    "done": "서류 작업을 마쳤어요.",
}


def _present(value: object) -> bool:
    return value not in (None, "", {}, [])


def _carried(current: dict[str, Any]) -> dict[str, Any]:
    return {key: current[key] for key in _CARRY if _present(current.get(key))}


def quick_start_resume(intent: object, current: dict[str, Any] | None = None) -> dict[str, Any] | None:
    if not isinstance(intent, str):
        return None
    current = current if isinstance(current, dict) else {}
    seed: dict[str, Any]
    drafts: Any
    if intent == "match_posting":
        seed = {
            "status": "active", "phase": "intake",
            "work_mode": "resume_based", "scenario": "A",
        }
    elif intent == "fit":
        from app.harness.personal.resume.drafts import draft_text, drafts_from_chosen

        drafts = drafts_from_chosen(current.get("drafts"), current.get("inputs"))
        seed = {
            "status": "active",
            "phase": "analyze" if _present(current.get("inputs")) else "intake",
            "work_mode": "resume_based", "scenario": "E",
        }
        if draft_text(drafts):
            seed["drafts"] = drafts
    elif intent == "gaps":
        # A first run lists the gaps in the chat; the resume flow takes over once an analysis exists.
        if not _present(current.get("analysis")):
            return None
        seed = {
            "status": "active",
            "phase": "strategy",
            "work_mode": "resume_based", "scenario": "A",
            "strategy": {"focus": "bottleneck", "steps": [1, 2, 3]},
        }
    elif intent == "experience":
        seed = {
            "status": "active",
            "phase": "approach" if _present(current.get("analysis")) else "intake",
            "work_mode": "experience_blueprint",
        }
    elif intent == "boost":
        from app.harness.personal.resume.drafts import draft_text

        drafts = current.get("drafts") if isinstance(current.get("drafts"), dict) else {}
        if draft_text(drafts):
            seed = {
                "status": "active", "phase": "craft", "work_mode": "resume_based",
                "goto": "p3c_boost",
            }
        else:
            seed = {"status": "active", "phase": "intake", "work_mode": "resume_based"}
    else:
        return None
    return {**_carried(current), **seed}


def leave_flow(summary: str, **update: Any) -> Command[Any]:
    return Command(
        update={"messages": [SystemMessage(content=summary)], **update},
        goto="agent",
    )


def _resume_dict(state: Mapping[str, Any]) -> dict[str, Any]:
    raw = state.get("resume") or {}
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except json.JSONDecodeError:
            return {}
    return raw if isinstance(raw, dict) else {}


def _wants_resume_fix(text: str) -> bool:
    folded = text.casefold()
    return any(mark in folded for mark in _RESUME_FIX)


def _attachment_inputs(state: Mapping[str, Any]) -> dict[str, Any]:
    context: Any = state.get("context") if isinstance(state.get("context"), dict) else {}
    attachments = []
    for item in context.get("evidenceIds") or []:
        text = str(item).strip()
        if text and text not in attachments:
            attachments.append(text)
    inputs: dict[str, Any] = {"attachments": attachments}
    document_id = context.get("documentId")
    if document_id:
        inputs["documentId"] = str(document_id)
    return inputs


async def _resume_from_attachment(db: DB, state: Mapping[str, Any]) -> dict[str, Any] | None:
    if state.get("intent"):
        return None
    if not _wants_resume_fix(_human_text(state)):
        return None
    inputs = _attachment_inputs(state)
    if not inputs.get("attachments") and not inputs.get("documentId"):
        return None
    from app.harness.personal.resume.profile_document import resolve_uploaded_source

    stamped = await resolve_uploaded_source(db, {"user_id": state.get("user_id"), "inputs": inputs})
    found = stamped.get("inputs") if isinstance(stamped, dict) else None
    if not isinstance(found, dict) or found.get("source") != "external":
        return None
    return quick_start_resume("match_posting", {"inputs": found})


async def _stored_plan(db: DB, approval_id: UUID | str | None) -> dict[str, Any]:
    """The title and brief the plan step stored on the Code-or-close card."""
    try:
        row = await db.q().fetchrow(
            "SELECT tool_args FROM approvals WHERE id = $1", UUID(str(approval_id)))
    except (ValueError, TypeError):
        return {}
    raw = row["tool_args"] if row else None
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except ValueError:
            return {}
    return raw if isinstance(raw, dict) else {}


def _public_resume(result: dict[str, Any]) -> dict[str, Any]:
    from app.harness.personal.resume.state import ResumeState

    return {key: result[key] for key in ResumeState.model_fields if key in result}


def _child_resume(state: Mapping[str, Any]) -> dict[str, Any]:
    child = dict(_resume_dict(state))
    for key in ("conversation_id", "user_id", "access_mode"):
        if not child.get(key):
            child[key] = state.get(key) or ""
    # Every turn is a new job; the stored id would point usage and gate ids at a finished one.
    child["job_id"] = state.get("job_id") or child.get("job_id") or ""
    child.setdefault("status", "active")
    child.setdefault("phase", "mode_select")
    steer = str(state.get("steer") or "").strip()
    if steer:
        inputs = dict(child.get("inputs") or {})
        said = [str(item) for item in inputs.get("steer") or []]
        if steer not in said:
            inputs["steer"] = [*said, steer]
        named = named_document_language(steer)
        if named is not None:
            inputs["document_language"] = named
        child["inputs"] = inputs
    return child


def _stream_writer() -> Callable[[Any], object]:
    try:
        return get_stream_writer()
    except Exception:
        return lambda _chunk: None


async def _mirror_resume(db: DB, conversation_id: str | None, resume: dict[str, Any]) -> None:
    if db is None or not conversation_id:
        return
    await db.q().execute(
        "UPDATE conversations SET resume_state = $2::jsonb WHERE id = $1",
        conversation_id,
        json.dumps(resume, ensure_ascii=False),
    )
