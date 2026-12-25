"""What the employer flow nodes take from the graph that runs them."""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from app.harness.evidence_loop.subagent import light_model
from push_agent.harness.flow_values import agent_light_model


@dataclass(frozen=True)
class FlowRun:
    db: Any
    generate_for: Callable | None
    research_text: Callable | None
    plan_of: Callable
    store: Any
    read_pdf: Callable
    call_tool: Callable | None
    model_for: Callable | None
    claim_gate: Callable | None


def _chat(run: FlowRun, state):
    return run.model_for(state) if run.model_for is not None else None


def _light(run: FlowRun, state):
    chat = _chat(run, state)
    # shortcut: without the managed gate there is no light tier, so the turn model reads; fine for
    # BYO keys and tests, revisit if a non-gate model ever runs in production.
    return None if chat is None else (light_model(chat, agent_light_model()) or chat)
