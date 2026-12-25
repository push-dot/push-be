"""What the employer flow nodes take from the graph that runs them."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from app.harness.evidence_loop.subagent import light_model
from push_agent.harness.flow_values import agent_light_model


@dataclass(frozen=True)
class FlowRun:
    db: Any
    generate_for: Any
    research_text: Any
    plan_of: Any
    store: Any
    read_pdf: Any
    call_tool: Any
    model_for: Any
    claim_gate: Any


def _chat(run: FlowRun, state: Any) -> Any:
    return run.model_for(state) if run.model_for is not None else None


def _light(run: FlowRun, state: Any) -> Any:
    chat = _chat(run, state)
    # shortcut: without the managed gate there is no light tier, so the turn model reads; fine for
    # BYO keys and tests, revisit if a non-gate model ever runs in production.
    return None if chat is None else (light_model(chat, agent_light_model()) or chat)
