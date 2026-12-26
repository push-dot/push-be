"""Open tool calls, safe results, the events of tools and their chunks."""
from __future__ import annotations

from collections.abc import Mapping
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any

from langchain_core.messages import AIMessage, ToolMessage
from langgraph.types import Command

from app.harness.status import tool_status
from app.harness.tense import finished_summary
from app.harness.tools import RETRY_WARNING

if TYPE_CHECKING:
    from app.harness.graph import HarnessState


def _parts(call: Any) -> tuple[str, dict[str, Any], str]:
    if isinstance(call, dict):
        return call["name"], call.get("args") or {}, call["id"]
    return call.name, call.args or {}, call.id


def _goto_after_tools(state: HarnessState, answered: set[str]) -> str:
    left = [call for call in _open_calls(state) if _parts(call)[2] not in answered]
    return "tools" if left else "agent"


def _tool_command(state: HarnessState, messages: list[Any], answered: set[str], **update: Any) -> Command[Any]:
    payload = {"messages": messages, **update}
    return Command(update=payload, goto=_goto_after_tools(state, answered))


def _open_calls(state: Mapping[str, Any]) -> list[Any]:
    messages = state.get("messages") or []
    last_ai = None
    last_with_calls = None
    for message in messages:
        if isinstance(message, AIMessage):
            last_ai = message
            if message.tool_calls:
                last_with_calls = message
    if last_with_calls is None or last_ai is not last_with_calls:
        # The agent has answered since: a closed card's other calls must not run after that answer.
        return []
    answered = {
        message.tool_call_id
        for message in messages
        if isinstance(message, ToolMessage)
    }
    return [call for call in last_with_calls.tool_calls if call["id"] not in answered]


def _utc_now() -> str:
    now = datetime.now(UTC)
    return now.strftime("%Y-%m-%dT%H:%M:%S.") + f"{now.microsecond // 1000:03d}Z"


def _safe_result(result: object) -> dict[str, Any] | None:
    if not isinstance(result, dict):
        return None
    safe = {
        key: value
        for key, value in result.items()
        if key in {"changeId", "error", "entered", "status", "id"}
        and (
            isinstance(value, (bool, int))
            or (isinstance(value, str) and len(value) <= 120)
        )
    }
    return safe or None


def _tool_event(name: str, state: str, summary: str, tier: str, result: dict[str, Any] | None = None,
                retried: bool = False, started_at: str | None = None,
                label: str | None = None, declined: bool = False) -> dict[str, Any]:
    now = _utc_now()
    text = finished_summary(summary) if state == "ok" else summary
    event: dict[str, Any] = {
        "type": "tool",
        "name": name,
        "state": state,
        "summary": text if len(text) <= 80 else text[:79] + "…",
        "tier": tier,
        "label": label or tool_status(name),
        # A client drops a frame whose state it does not know, so a declined card stays "err" there.
        "status": ("cancelled" if declined
                   else {"run": "running", "wait": "waiting", "ok": "done", "err": "failed"}[state]),
        "startedAt": started_at or now,
    }
    if state in ("ok", "err"):
        event["endedAt"] = now
    safe = _safe_result(result)
    if safe is not None:
        event["result"] = safe
    if retried:
        event["warning"] = RETRY_WARNING
    return event


def _tool_chunk(chunk: Any) -> bool:
    return bool(getattr(chunk, "tool_call_chunks", None) or getattr(chunk, "tool_calls", None))
