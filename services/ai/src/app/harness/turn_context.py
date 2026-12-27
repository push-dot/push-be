"""What a turn has read so far: guides, original results, job results, offered tools, pages."""
from __future__ import annotations

import json
import re
from collections.abc import Mapping
from typing import Any
from uuid import UUID

from langchain_core.messages import AIMessage, HumanMessage, ToolMessage

from app.domain.access_mode import AccessMode
from app.framework.models import _content
from app.harness.graph_deps import GraphDeps
from app.harness.policy import Exposure
from app.harness.status import acting_user
from app.harness.tool_results import message_text, split_card_line
from app.harness.tools import ToolContext, call_key
from app.harness.turn_notes import UPLOAD_READ_ONLY
from app.harness.write_gate import _origin, _seen_text
from app.infrastructure.store_chat_jobs import user_message_id

_DATA_RESULT = re.compile(r"\A<data\b[^>]*>\n(.*)\n</data>\Z", re.DOTALL)


def _tool_result_json(text: str) -> Any:
    """Tool results are stored as as_data blocks; read the JSON inside."""
    text = split_card_line(text.strip())[0]
    match = _DATA_RESULT.match(text)
    return json.loads(match.group(1) if match else text)


def _guides_read(messages: list[Any], current_call_id: str) -> frozenset[tuple[str, str]]:
    """A-29: (name, hash) of guide results earlier in this thread, excluding the call now."""
    call_ids = {
        str(call.get("id"))
        for message in messages
        if isinstance(message, AIMessage)
        for call in message.tool_calls or []
        if call.get("name") == "read_guide" and call.get("id") != current_call_id
    }
    originals = _original_results(messages)
    found: set[tuple[str, str]] = set()
    for message in messages:
        if not isinstance(message, ToolMessage):
            continue
        call_id = str(message.tool_call_id)
        if call_id not in call_ids:
            continue
        raw = originals.get(call_id)
        if raw is None:
            raw = _content(message)
        try:
            result = _tool_result_json(raw)
        except (TypeError, ValueError):
            continue
        if not isinstance(result, dict):
            continue
        name = result.get("name")
        digest = result.get("hash")
        if isinstance(name, str) and isinstance(digest, str):
            found.add((name, digest))
    return frozenset(found)


def _turn_guide_tools(messages: list[Any]) -> frozenset[str]:
    """Write tools declared by guides read since the last user message."""
    last_human = max(
        (index for index, message in enumerate(messages) if isinstance(message, HumanMessage)),
        default=-1)
    recent = messages[last_human + 1:]
    call_ids = {
        str(call.get("id"))
        for message in recent
        if isinstance(message, AIMessage)
        for call in message.tool_calls or []
        if call.get("name") == "read_guide"
    }
    found: set[str] = set()
    for message in recent:
        if not isinstance(message, ToolMessage):
            continue
        if str(message.tool_call_id) not in call_ids:
            continue
        try:
            result = _tool_result_json(_content(message))
        except (TypeError, ValueError):
            continue
        if not isinstance(result, dict):
            continue
        tools = result.get("tools")
        if isinstance(tools, (list, tuple, set, frozenset)):
            found.update(tool for tool in tools if isinstance(tool, str))
    return frozenset(found)


def _original_results(messages: list[Any]) -> dict[str, str]:
    """B-36: full tool results that shorten_tool_results replaced, kept on the stored message."""
    found: dict[str, str] = {}
    for message in messages:
        if not isinstance(message, ToolMessage):
            continue
        original = (getattr(message, "additional_kwargs", None) or {}).get("original_tool_result")
        if isinstance(original, str):
            found[str(message.tool_call_id)] = original
    return found


def _call_key(name: str, args: Any) -> str:
    return call_key(name, args)


def _job_tool_results(messages: list[Any], job_id: object) -> dict[str, dict[str, Any]]:
    """Successful results of this job's earlier calls, keyed by name and arguments.

    A rerun sees the first run's messages after its own USER row. Calls with no ToolMessage
    crashed before a result, so they are absent here and the runtime answers them separately.
    """
    try:
        wanted = str(user_message_id(UUID(str(job_id)))) if job_id else ""
    except ValueError:
        return {}
    if not wanted:
        return {}
    start = None
    for index, message in enumerate(messages):
        if isinstance(message, HumanMessage) and str(getattr(message, "id", "")) == wanted:
            start = index
            break
    if start is None:
        return {}
    calls: dict[str, Any] = {}
    results: dict[str, Any] = {}
    for message in messages[start + 1:]:
        if isinstance(message, HumanMessage):
            break
        if isinstance(message, AIMessage):
            for call in message.tool_calls or []:
                calls[str(call.get("id"))] = call
        elif isinstance(message, ToolMessage):
            results[str(message.tool_call_id)] = message
    found: dict[str, dict[str, Any]] = {}
    for call_id, call in calls.items():
        message = results.get(call_id)
        if message is None:
            continue
        raw = (getattr(message, "additional_kwargs", None) or {}).get("original_tool_result")
        if not isinstance(raw, str):
            raw = _content(message)
        try:
            result = _tool_result_json(raw)
        except (TypeError, ValueError):
            continue
        if not isinstance(result, dict) or "error" in result:
            continue
        found[_call_key(str(call.get("name")), call.get("args") or {})] = result
    return found


def tool_bundle(state: Mapping[str, Any], names: Any,
                writes: frozenset[str] = frozenset()) -> set[str]:
    """K-19: a fixed tool set per intent/connection, so the provider's tool schema cache holds.

    No tool search: the server picks the bundle. Plan turns and quick starts have their own fixed
    sets; a caller may narrow further with `connected_tools`. Once a guide is read this turn, write
    tools it does not declare are left out; read tools always stay.
    """
    from app.harness.personal.code_session import PLAN_READ_TOOLS
    from app.harness.personal.connections import hidden_tools
    from app.harness.personal.terms import withheld_tools

    def finish(available: set[str]) -> set[str]:
        guide_tools = state.get("guide_tools")
        if isinstance(guide_tools, (set, frozenset)) and guide_tools:
            return {name for name in available if name not in writes or name in guide_tools}
        return available

    available = {str(name) for name in names}
    connected = state.get("connected_tools")
    if isinstance(connected, (list, tuple, set, frozenset)):
        available &= {str(name) for name in connected}
    available -= hidden_tools(state.get("unconnected"))
    available -= withheld_tools(state)
    if state.get("plan_write"):
        return finish(available & set(PLAN_READ_TOOLS))
    quick = state.get("quick_start")
    if isinstance(quick, dict):
        picked = {str(name) for name in (quick.get("read_tools") or ())}
        picked |= {str(name) for name in (quick.get("write_tools") or ())}
        if picked:
            return finish(available & picked)
    return finish(available)


def _human_text(state: Mapping[str, Any]) -> str:
    for message in reversed(state.get("messages") or []):
        if isinstance(message, HumanMessage):
            return _content(message)
    return ""


def upload_refused(messages: list[Any]) -> bool:
    """Whether an uploaded file was refused as read-only since the user's last message."""
    for message in reversed(messages):
        if isinstance(message, HumanMessage):
            return False
        if isinstance(message, ToolMessage) and f'"{UPLOAD_READ_ONLY}"' in message_text(message):
            return True
    return False


def _pages_read(messages: list[Any]) -> dict[str, str]:
    """The pages read_page returned since the user's last message, by the link asked for."""
    asked: dict[str, str] = {}
    pages: dict[str, str] = {}
    for message in messages:
        if isinstance(message, HumanMessage):
            asked, pages = {}, {}
        elif isinstance(message, AIMessage):
            asked |= {
                str(call["id"]): str(call["args"].get("url") or "")
                for call in message.tool_calls if call["name"] == "read_page"
            }
        elif isinstance(message, ToolMessage) and message.tool_call_id in asked:
            # The result sits between the two lines of its <data> wrapper.
            body = message_text(message)
            if body.startswith("<data "):
                body = body.partition("\n")[2].rpartition("\n")[0]
            try:
                result = json.loads(body)
            except ValueError:
                continue
            if isinstance(result, dict) and isinstance(result.get("text"), str):
                pages[asked[message.tool_call_id]] = result["text"]
    return pages


def _context(deps: GraphDeps, state: Mapping[str, Any], call_id: str, mode: AccessMode, exposure: Exposure,
             supplied: bool | None = None) -> ToolContext:
    bot_raw: Any = state.get("bot")
    bot: dict[str, Any] = bot_raw if isinstance(bot_raw, dict) else {}
    bot_id = bot.get("id")
    return ToolContext(
        user_id=acting_user(state),
        company_id=state.get("company_id"),
        conversation_id=str(state.get("conversation_id") or ""),
        job_id=str(state.get("job_id") or ""),
        tool_call_id=call_id,
        db=deps.db,
        core=deps.core,
        access_mode=mode.value,
        origin=_origin(state).value,
        supplied=supplied,
        exposure=exposure,
        user_text=_seen_text(state),
        bot_id=str(bot_id) if bot_id else None,
        bot_kind=str(bot.get("kind")) if bot.get("kind") else None,
        read_guides=_guides_read(state.get("messages") or [], call_id),
        original_results=_original_results(state.get("messages") or []),
        stored_results=_job_tool_results(
            state.get("messages") or [], state.get("job_id")),
        turn={
            "text": _human_text(state),
            "context": state.get("context") or {},
            "posting_id": bot.get("postingId"),
            "read": _pages_read(state.get("messages") or []),
        },
    )
