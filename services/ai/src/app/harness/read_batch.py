"""The reads of an answer that run together."""
from __future__ import annotations

import asyncio
import json
from collections.abc import Mapping
from typing import TYPE_CHECKING, Any

from langchain_core.messages import ToolMessage
from langgraph.types import Command
from pydantic import ValidationError

from app.domain.access_mode import AccessMode
from app.framework.untrusted import as_data
from app.harness.graph_deps import GraphDeps
from app.harness.policy import (
    FLOW_STARTS,
    WAITING_TOOLS,
    Tier,
)
from app.harness.sources import note_tool
from app.harness.status import tool_status, working
from app.harness.tool_events import _parts, _tool_command, _tool_event, _utc_now
from app.harness.tools import call_retrying, emit
from app.harness.turn_context import _call_key, _context, tool_bundle
from app.harness.write_gate import (
    _exposure,
    _origin,
    _result_text,
    write_needs_approval,
)

if TYPE_CHECKING:
    from app.harness.graph import HarnessState


def _callable(deps: GraphDeps, state: Mapping[str, Any], name: str) -> Any:
    """The tool a call may run: the bundle the server bound for this intent, nothing else."""
    if name not in tool_bundle(state, deps.tools_by_name):
        return None
    return deps.tools_by_name.get(name)


def _read_batch(
    deps: GraphDeps, state: Mapping[str, Any], pending: list[Any], room: int, mode: AccessMode
) -> list[Any]:
    """The leading run of pending calls that only read inside Push and never ask: they can run
    together. An outside read, a write, an unknown tool or bad args ends the run."""
    exposure = _exposure(state, deps.tools_by_name)
    batch = []
    seen_keys: set[str] = set()
    already = state.get("tool_seen") or {}
    for call in pending[:room]:
        name, raw_args, call_id = _parts(call)
        tool = _callable(deps, state, name)
        if (tool is None or tool.tier is not Tier.READ or name in FLOW_STARTS or name in WAITING_TOOLS
                or write_needs_approval(mode, tool.tier, state.get("quick_start"), name,
                                        exposure=exposure, origin=_origin(state))):
            break
        try:
            args = tool.args_model.model_validate(raw_args)
        except ValidationError:
            break
        key = _call_key(name, args)
        if key in already or key in seen_keys:
            break
        seen_keys.add(key)
        batch.append((tool, args, call_id))
    return batch


async def _run_reads(
    deps: GraphDeps, state: HarnessState, batch: list[Any], used: int, mode: AccessMode
) -> Command[Any]:
    # None of the batch's results existed when the model made these calls, so one exposure holds.
    exposure = _exposure(state, deps.tools_by_name)
    lines = []
    for tool, args, _call_id in batch:
        meta = deps.structured[tool.name].metadata
        lines.append((meta["summary"](args), meta["tier"].value))
    working(tool_status(batch[0][0].name))
    started: dict[str, str] = {}
    for (tool, _args, call_id), (summary, tier) in zip(batch, lines, strict=True):
        started[call_id] = _utc_now()
        emit(_tool_event(tool.name, "run", summary, tier, started_at=started[call_id]))

    async def one(item: Any, line: Any) -> Any:
        tool, args, call_id = item
        summary, tier = line
        result, ok, retried = await call_retrying(
            tool, args, _context(deps, state, call_id, mode, exposure))
        if isinstance(result, Command):
            return result
        emit(_tool_event(tool.name, "ok" if ok else "err", summary, tier, result, retried,
                         started_at=started[call_id]))
        if ok:
            await note_tool(
                tool.name, args, result, user_id=str(state.get("user_id") or ""), db=deps.db)
        return ToolMessage(
            content=as_data(_result_text(result), tool.name),
            tool_call_id=call_id)

    results = await asyncio.gather(*(one(item, line) for item, line in zip(batch, lines, strict=True)))
    messages, flow = [], None
    for (tool, _args, call_id), (summary, tier), result in zip(batch, lines, results, strict=True):
        if not isinstance(result, Command):
            messages.append(result)
            continue
        # A read that opens a flow: the first one goes, as on the single path; a second waits.
        answer = {"entered": result.goto} if flow is None else {"error": "ONE_FLOW_AT_A_TIME"}
        emit(_tool_event(tool.name, "ok" if flow is None else "err", summary, tier, answer,
                         started_at=started[call_id]))
        flow = flow or result
        messages.append(ToolMessage(content=json.dumps(answer), tool_call_id=call_id))
    answered = {call_id for _tool, _args, call_id in batch}
    seen = dict(state.get("tool_seen") or {})
    cache: dict[str, Any] = dict(state.get("tool_cache") or {})
    for (tool, args, _call_id), result in zip(batch, results, strict=True):
        if tool.tier is not Tier.READ:
            continue
        key = _call_key(tool.name, args)
        seen[key] = int(seen.get(key, 0)) + 1
        if isinstance(result, ToolMessage):
            cache[key] = result.content
    if flow is None:
        return _tool_command(
            state,
            messages,
            answered,
            tool_calls_used=used + len(batch),
            tool_seen=seen,
            tool_cache=cache,
        )
    update = dict(flow.update or {})
    update["messages"] = [*(update.get("messages") or []), *messages]
    update["tool_calls_used"] = used + len(batch)
    update["tool_seen"] = seen
    update["tool_cache"] = cache
    return Command(update=update, goto=flow.goto)
