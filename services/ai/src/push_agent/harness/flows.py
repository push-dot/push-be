"""Employer harness flows (super-recruit) as LangGraph subgraphs.

posting_flow   research ∥ reference → role gate → draft → reviewers → review → confirm gate → save
review_flow    read + baseline → match ∥ claims → verify + fact check → report gate
interview_flow plan check → inherit review → design → kit tied to flags
sourcing_flow  search → shortlist (reasons checked) → pick gate → offers ∥ → send gate

The evidence-loop way: code works first, independent model work runs together under a time limit,
what a model says is checked by code, and each flow ends with the fixed four-part message
(``evidence_loop.final``).

Each flow shares ``EmployerState`` with the parent graph, so interrupts and
checkpoints live on the conversation thread. Gates are ``EMPLOYER_GATE``
approval cards whose answers resume the same thread.
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from functools import partial
from typing import TYPE_CHECKING, Any, cast

from langgraph.graph import END, START, StateGraph

from push_agent.harness.flow_run import FlowRun
from push_agent.harness.flow_values import _POSTING_STEPS, _SOURCING_STEPS, flow_of
from push_agent.harness.interview_flow import iv_start
from push_agent.harness.posting_flow import (
    pf_confirm,
    pf_draft,
    pf_research,
    pf_review,
    pf_role,
    pf_role_detail,
    pf_role_options,
    pf_save,
)
from push_agent.harness.review_flow import rv_match, rv_next, rv_read, rv_verify
from push_agent.harness.sourcing_flow import sc_draft_offers, sc_pick, sc_search, sc_send
from push_agent.infrastructure.store_employer import EmployerStore

if TYPE_CHECKING:
    from app.db import DB

FLOWS = ("posting", "review", "interview", "sourcing")


def build_flows(
    *, db: DB | None, generate_for: Callable[..., Any], research_text: Callable[..., Awaitable[str]], plan_of: Callable[..., str], store: Any = None, read_pdf: Callable[..., Awaitable[Any]] | None = None, call_tool: Callable[..., Awaitable[Any]] | None = None,
    model_for: Callable[..., Any] | None = None, claim_gate: Callable[..., Awaitable[bool]] | None = None,
) -> tuple[Any, dict[str, Any]]:
    """``call_tool(state, name, args)`` runs an employer tool through core (sourcing flow).
    ``model_for(state)`` returns the turn's chat model for subagents and reviewers, or None.
    ``generate_for(state)`` returns a node ``generate``; ``research_text(state, name)`` runs
        the web search; ``plan_of(state)`` returns the company plan (BASIC/PRO/ULTRA or '')."""
    store = store or (EmployerStore(db) if db is not None else None)
    if read_pdf is None:
        from app.ingest.pdf_text import read_pdf_text as read_pdf
    from app.harness.graph import HarnessState
    from app.harness.state import ThreadMemory

    run = FlowRun(
        db=db, generate_for=generate_for, research_text=research_text, plan_of=plan_of,
        store=store, read_pdf=read_pdf, call_tool=call_tool, model_for=model_for,
        claim_gate=claim_gate)

    class EmployerState(HarnessState, ThreadMemory, total=False):
        flow: dict[str, Any] | None
        start_flow: dict[str, Any] | None

    # ---- posting -----------------------------------------------------------------
    def after_posting(state: dict[str, Any]) -> str:
        flow = flow_of(state)
        if flow.get("status") in ("done", "cancelled"):
            return END
        return _POSTING_STEPS.get(cast("str", flow.get("step")), END)

    posting = StateGraph(EmployerState)
    for name, fn in (
        ("pf_research", partial(pf_research, run)),
        ("pf_role_options", partial(pf_role_options, run)),
        ("pf_role", partial(pf_role, run)),
        ("pf_role_detail", partial(pf_role_detail, run)),
        ("pf_draft", partial(pf_draft, run)),
        ("pf_review", partial(pf_review, run)),
        ("pf_confirm", partial(pf_confirm, run)),
        ("pf_save", pf_save),
    ):
        posting.add_node(name, fn)
        posting.add_conditional_edges(name, after_posting)
    posting.add_conditional_edges(
        START, lambda s: _POSTING_STEPS.get(cast("str", flow_of(s).get("step")), "pf_research")
    )

    # ---- review ------------------------------------------------------------------
    def after_review(state: dict[str, Any]) -> str:
        flow = flow_of(state)
        if flow.get("status") in ("done", "cancelled") or flow.get("name") != "review":
            return END
        return {"match": "rv_match", "verify": "rv_verify", "next": "rv_next"}.get(
            cast("str", flow.get("step")), END
        )

    review = StateGraph(EmployerState)
    for name, fn in (
        ("rv_read", partial(rv_read, run)),
        ("rv_match", partial(rv_match, run)),
        ("rv_verify", partial(rv_verify, run)),
        ("rv_next", partial(rv_next, run)),
    ):
        review.add_node(name, fn)
        review.add_conditional_edges(name, after_review)
    review.add_conditional_edges(
        START,
        lambda s: {"match": "rv_match", "verify": "rv_verify", "next": "rv_next"}.get(
            cast("str", flow_of(s).get("step")), "rv_read"
        ),
    )

    # ---- interview ---------------------------------------------------------------
    interview = StateGraph(EmployerState)
    interview.add_node("iv_start", partial(iv_start, run))
    interview.add_edge(START, "iv_start")
    interview.add_edge("iv_start", END)

    # ---- sourcing ----------------------------------------------------------------
    def after_sourcing(state: dict[str, Any]) -> str:
        flow = flow_of(state)
        if flow.get("status") in ("done", "cancelled"):
            return END
        return _SOURCING_STEPS.get(cast("str", flow.get("step")), END)

    sourcing = StateGraph(EmployerState)
    for name, fn in (
        ("sc_search", partial(sc_search, run)),
        ("sc_pick", partial(sc_pick, run)),
        ("sc_draft_offers", partial(sc_draft_offers, run)),
        ("sc_send", partial(sc_send, run)),
    ):
        sourcing.add_node(name, fn)
        sourcing.add_conditional_edges(name, after_sourcing)
    sourcing.add_conditional_edges(
        START, lambda s: _SOURCING_STEPS.get(cast("str", flow_of(s).get("step")), "sc_search")
    )

    return EmployerState, {
        "posting": posting.compile(),
        "review": review.compile(),
        "interview": interview.compile(),
        "sourcing": sourcing.compile(),
    }
