from __future__ import annotations

from collections.abc import AsyncIterator
from functools import partial
from typing import TYPE_CHECKING, Annotated, Any, Final

from langgraph.graph import END, START, StateGraph
from langgraph.types import Command
from typing_extensions import TypedDict

from app.harness import agent_node, resume_nodes, tools_node
from app.harness.graph_deps import GraphDeps
from app.harness.message_merge import merge_messages
from app.harness.personal.tool_core import CARD_LABEL
from app.harness.policy import (
    Tier,
)
from app.harness.quick_start_resume import (
    _resume_dict,
)
from app.harness.state import ThreadMemory
from app.harness.tool_events import _open_calls
from app.harness.tools import to_structured_tool
from app.harness.turn import _CAP

if TYPE_CHECKING:
    from langchain_core.runnables import RunnableConfig

    from app.db import DB
    from app.harness.core_client import CoreClient
    from app.harness.tools import HarnessSpec

# Worst case is one agent and one tools step per counted call, plus the over-cap flush and final answer.
RECURSION_LIMIT: Final = 2 * _CAP + 4


class HarnessState(TypedDict, total=False):
    messages: Annotated[list[Any], merge_messages]
    user_id: str
    company_id: str | None
    conversation_id: str
    job_id: str
    access_mode: str
    # user_turn / check / briefing / routine: background runs never write on their own (F-40).
    origin: str
    tool_calls_used: int
    # Approval cards the user declined this turn; see harness/rejection.py.
    declines: int
    declined_tools: list[str]
    # Outside services the user has not connected (personal/connections.py).
    unconnected: list[str]
    # Terms 1.4 apply to the user (personal/terms.py). A missing key counts as not, unless no agreement is needed.
    terms_new: bool
    memory_on: bool | None
    bot: dict[str, Any] | None
    # The conversation's posting, only when the conversation's company owns it: {"id", "title"}.
    own_posting: dict[str, Any] | None
    # The system prompt of the last model call held other users' text (reference templates).
    others_in_prompt: bool
    # B-23: (tool, args hash) -> calls this turn, and the result the first call returned.
    tool_seen: dict[str, int]
    tool_cache: dict[str, str]
    # B-23: a third identical read forces a text-only answer.
    force_text: bool
    # The job's last retry: answer with what it has, no tools.
    final_attempt: bool
    # What the turn attached; start_document reads it, so the tools node needs it too.
    context: dict[str, Any] | None


class PersonalState(HarnessState, ThreadMemory, total=False):
    resume: dict[str, Any] | None
    intent: str | None
    quick_start: dict[str, Any] | None
    quick_start_done: bool
    # A website/app code build or an explicit Code-session request: the agent's open_code_session,
    # never the resume flow's steer or a document quick start.
    code_request: bool
    # A short website/app build request: the route writes a plan first when the thread is a bot's.
    # runtime sets it on every new text turn, so it never outlives the turn that asked.
    plan_ask: bool
    # This turn writes the plan: the agent gets read tools only, then the Code-or-close card follows.
    plan_write: bool
    # The approval id of the tapped "Code로 만들기" card, set every turn: the route opens the
    # session from the plan stored on it, with no model call.
    code_tap: str | None
    # Text the user sent while the flow ran with no gate open; resume_flow hands it over once.
    steer: str | None


def _route_resume(state: PersonalState) -> str:
    if state.get("code_tap"):
        return "end"
    if state.get("plan_write") or state.get("code_request"):
        return "agent"
    if state.get("quick_start_done"):
        return "end"
    if _resume_dict(state).get("status") == "active":
        return "resume_flow"
    return "agent"


def _after_resume(state: PersonalState) -> str:
    status = _resume_dict(state).get("status")
    if status == "active":
        return "resume_flow"
    return "end" if status == "done" else "agent"


def after_agent(state: HarnessState) -> str:
    return "tools" if _open_calls(state) else "end"


def after_personal_agent(state: PersonalState) -> str:
    ended = after_agent(state)
    return "plan_card" if ended == "end" and state.get("plan_write") else ended


def build_harness_graph(spec: HarnessSpec, checkpointer: Any, *, model: Any, db: DB | None, core: CoreClient | None) -> Any:
    tools_by_name = {tool.name: tool for tool in spec.tools}
    deps = GraphDeps(
        spec=spec,
        model=model,
        db=db,
        core=core,
        tools_by_name=tools_by_name,
        structured={tool.name: to_structured_tool(tool) for tool in spec.tools},
        write_names=frozenset(
            name for name, tool in tools_by_name.items()
            if tool.tier in (Tier.SAFE_WRITE, Tier.RISKY_WRITE)),
        labels=CARD_LABEL if spec.id == "personal" else {},
    )
    agent = partial(agent_node.agent, deps)

    # A function with the annotation, not a partial: LangGraph gives a node the keys of its state hint.
    async def tools(state: HarnessState) -> Command[Any]:
        return await tools_node.tools(deps, state)

    if spec.build_graph is not None:
        return spec.build_graph(
            agent, tools, after_agent, checkpointer, db=db, core=core, tools_by_name=tools_by_name)

    use_resume = spec.id == "personal"
    if use_resume:
        from app.harness.personal.resume.graph import build_resume_graph

        subgraph = build_resume_graph(None, model=None, db=db)

        # The flow is named in this function: LangGraph finds the subgraph of a node there.
        async def resume_flow(state: PersonalState, config: RunnableConfig) -> dict[str, Any] | Command[Any]:
            return await resume_nodes.resume_flow(deps, subgraph, state, config)

    graph = StateGraph(PersonalState if use_resume else HarnessState)
    graph.add_node("agent", agent)
    graph.add_node("tools", tools)
    if use_resume:
        graph.add_node("route", partial(resume_nodes.route, deps))
        graph.add_node("plan_card", partial(resume_nodes.plan_card, deps))
        graph.add_node("resume_flow", resume_flow)
        graph.add_edge(START, "route")
        graph.add_conditional_edges(
            "route", _route_resume,
            {"resume_flow": "resume_flow", "agent": "agent", "end": END})
        graph.add_conditional_edges(
            "resume_flow", _after_resume,
            {"resume_flow": "resume_flow", "agent": "agent", "end": END})
    else:
        graph.add_edge(START, "agent")
    if use_resume:
        graph.add_conditional_edges(
            "agent", after_personal_agent, {"tools": "tools", "plan_card": "plan_card", "end": END})
        graph.add_edge("plan_card", END)
    else:
        graph.add_conditional_edges("agent", after_agent, {"tools": "tools", "end": END})
    return graph.compile(checkpointer=checkpointer)


async def astream_harness(graph: Any, payload: Any, config: Any) -> AsyncIterator[Any]:
    async for namespace, mode, chunk in graph.astream(
            payload, config, stream_mode=["custom", "values"], subgraphs=True):
        if mode == "custom" and isinstance(chunk, dict):
            yield chunk
            continue
        if (not namespace and mode == "values" and isinstance(chunk, dict)
                and chunk.get("__interrupt__")):
            yield {"type": "done", "awaiting": "approval"}
