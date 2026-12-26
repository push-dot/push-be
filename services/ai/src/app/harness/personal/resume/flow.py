"""Which phase comes next, and whether the flow stops to ask."""
from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from app.harness.personal.resume.drafts import (
    drafts_from_chosen,
)
from app.harness.personal.resume.gates import (
    _gate_options,
)

_ORDER = (
    "mode_select",
    "intake",
    "analyze",
    "strategy",
    "craft",
    "review",
    "publish",
    "present",
)
_SKIP_C = {"strategy", "craft"}


def _scenario_letter(state: Mapping[str, Any]) -> str:
    raw = state.get("scenario") or (state.get("inputs") or {}).get("scenario") or "A"
    letter = str(raw).strip().upper()[:1]
    return letter if letter in "ABCDEF" else "A"


def _after_analyze(state: dict[str, Any]) -> str:
    if state.get("work_mode") == "experience_blueprint":
        return "approach"
    return {
        "B": "feedback",
        "C": "review",
        "D": "craft",
        "E": "craft",
        "F": "craft",
    }.get(_scenario_letter(state), "strategy")


def _next_phase(state: dict[str, Any], phase: str) -> str | None:
    if phase == "present":
        return None
    if phase == "feedback":
        return "craft"
    if phase == "analyze":
        return _after_analyze(state)
    index = _ORDER.index(phase) + 1
    nxt = _ORDER[index]
    if _scenario_letter(state) == "C" and nxt in _SKIP_C:
        return "review"
    return nxt


# The profile is saved before this card, and its one answer only repeats what the user asked for (rule 39):
# the server goes on and sends the card with auto set, so the app has nothing to confirm.
_NEVER_ASKED = frozenset({"present"})
# AUTO stops only where the user really decides something; the rest is answered with the
# recommended pick and said in the chat, as a Claude Code run would just go on.
DECISION_GATES = frozenset({"output_targets", "strategy", "review", "projects", "path", "approach", "level", "prevention"})
_BLOCKED_GATES = frozenset({"mode_select", "validate_cap", "ask"})


def _must_stop(state: Mapping[str, Any], phase: str) -> bool:
    if len(_gate_options(state, phase)) < 2:
        return False
    if phase in _BLOCKED_GATES:
        return True
    if phase in _NEVER_ASKED:
        return False
    mode = state.get("access_mode") or "AUTO"
    if mode == "ALWAYS_ASK":
        return True
    inputs = state.get("inputs") or {}
    if phase == "intake" and not (inputs.get("attachments") or inputs.get("pages") or inputs.get("documentId")):
        return True
    if mode == "BYPASS":
        return False
    return phase in DECISION_GATES


def _cancelled(answer: dict[str, Any]) -> bool:
    if answer.get("option_id") == "cancel":
        return True
    text = str(answer.get("text") or "").strip()
    return text.startswith(("그만", "취소", "중단", "닫기")) or text.lower().startswith(
        ("cancel", "stop", "close", "never mind"))


_GATE_PHASE = {
    "output_targets": "intake",
    "tone": "intake",
}
_INTAKE_NEXT = {
    "output_targets": "g_tone",
    "tone": "g_intake",
}


def _advance(merged: dict[str, Any], gate_id: str, update: dict[str, Any]) -> dict[str, Any]:
    if gate_id == "output_targets":
        goto = "g_intake" if merged.get("tone") else "g_tone"
        return {**update, "status": "active", "phase": "intake", "goto": goto}
    if gate_id in _INTAKE_NEXT:
        return {**update, "status": "active", "phase": "intake", "goto": _INTAKE_NEXT[gate_id]}
    if gate_id == "approach":
        nxt: str | None
        nxt = "g_level" if merged.get("approach") == "bottleneck" else "g_prevention"
        return {**update, "status": "active", "phase": "approach", "goto": nxt}
    if gate_id in {"level", "prevention"}:
        return {**update, "status": "active", "phase": "approach", "goto": "p2x_validate"}
    if gate_id == "validate_cap":
        capped_at_approach = merged.get("phase") == "approach"
        return {
            **update,
            "validation_failures": 0,
            "status": "active",
            "phase": "approach" if capped_at_approach else "blueprints",
            "goto": "p2x_validate" if capped_at_approach else "end",
        }
    if gate_id == "projects":
        return {**update, "status": "active", "phase": "path", "goto": "g_path"}
    if gate_id == "path":
        return {**update, "status": "done", "phase": "path", "goto": "end"}
    if gate_id == "analyze" and _scenario_letter(merged) == "E":
        return {
            **update,
            "drafts": drafts_from_chosen(merged.get("drafts"), merged.get("inputs")),
            "status": "active",
            "phase": "craft",
            "goto": "end",
        }
    if gate_id == "strategy" and (merged.get("strategy") or {}).get("focus") == "bottleneck":
        return {**update, "status": "done", "phase": "strategy", "goto": "end"}
    phase = _GATE_PHASE.get(gate_id, gate_id)
    nxt = _next_phase(merged, phase)
    if nxt is None:
        return {**update, "status": "done", "phase": "present", "goto": "end"}
    landed = {**update, "status": "active", "phase": nxt, "goto": "end"}
    if gate_id == "craft" and nxt == "review":
        landed["goto"] = "p3c_boost"
    return landed
