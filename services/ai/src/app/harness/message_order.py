"""The order a provider requires: an assistant's tool calls, then one result per call.

Stored threads can hold a result that landed late (after the assistant's next answer) or never
landed at all. `provider_order` rebuilds the list a provider accepts without changing it: results
move up to their call, missing ones are filled, and results no call owns are left out.
"""

from __future__ import annotations

from typing import Any

from langchain_core.messages import AIMessage, ToolMessage

_NOT_RUN = '{"error": "NOT_RUN"}'


def _call_id(call: Any) -> str:
    return call["id"] if isinstance(call, dict) else call.id


def provider_order(messages: list[Any]) -> list[Any]:
    """A copy of `messages` where every tool call is directly followed by its own result."""
    messages = list(messages)
    moved: set[int] = set()
    ordered: list[Any] = []
    for index, message in enumerate(messages):
        if index in moved:
            continue
        if isinstance(message, ToolMessage):
            # A result belongs directly after its call; one that is not there is an orphan.
            continue
        ordered.append(message)
        calls = getattr(message, "tool_calls", None) if isinstance(message, AIMessage) else None
        for call in calls or []:
            call_id = _call_id(call)
            found = next(
                (
                    later
                    for later in range(index + 1, len(messages))
                    if later not in moved
                    and isinstance(messages[later], ToolMessage)
                    and messages[later].tool_call_id == call_id
                ),
                None,
            )
            if found is None:
                ordered.append(ToolMessage(content=_NOT_RUN, tool_call_id=call_id))
            else:
                moved.add(found)
                ordered.append(messages[found])
    return ordered
