"""Which messages of a long thread are folded into its summary, and which are dropped."""

from __future__ import annotations

from typing import Any

from langchain_core.messages import (
    AIMessage,
    BaseMessage,
    HumanMessage,
    ToolMessage,
)

from app.framework.tokens import estimate_tokens
from app.harness.tool_results import _tokens

COMPACT_ABOVE = 24_000
KEEP_RECENT = 12_000
SUMMARY_MAX = 1_500
# The summary runs off the turn (a detached task, applied on the next turn), so it gets a generous
# deadline. It folds only the oldest CHUNK_TOKENS each time, so one call stays small and fast.
CHUNK_TOKENS = 6_000
HARD_LIMIT = COMPACT_ABOVE * 2


class Compaction:
    def __init__(self, remove_ids: list[str], summary: str):
        self.remove_ids = remove_ids
        self.summary = summary


def _held(messages: list[Any], summary: str) -> int:
    return sum(map(_tokens, messages)) + estimate_tokens(summary or "")


def _call_ids(message: Any) -> list[str]:
    found = []
    for call in getattr(message, "tool_calls", None) or []:
        cid = call.get("id") if isinstance(call, dict) else getattr(call, "id", None)
        if cid:
            found.append(str(cid))
    return found


def _unmatched(messages: list[Any]) -> set[str]:
    pending: set[str] = set()
    for message in messages:
        if isinstance(message, AIMessage):
            pending.update(_call_ids(message))
        elif isinstance(message, ToolMessage) and str(message.tool_call_id) in pending:
            pending.discard(str(message.tool_call_id))
    return pending


def drop_unanswered_calls(messages: list[Any]) -> list[Any]:
    """Request-only copy: AI tool calls with no ToolMessage are removed; an AI message left
    with no text and no calls is dropped."""
    ids = _unmatched(messages)
    if not ids:
        return messages
    kept = []
    for message in messages:
        if isinstance(message, AIMessage) and ids.intersection(_call_ids(message)):
            calls = [c for c in message.tool_calls if c["id"] not in ids]
            update: dict[str, Any] = {"tool_calls": calls}
            extra = getattr(message, "additional_kwargs", None) or {}
            raw = extra.get("tool_calls")
            if raw:
                update["additional_kwargs"] = {
                    **extra,
                    "tool_calls": [
                        c for c in raw
                        if (c.get("id") if isinstance(c, dict)
                            else getattr(c, "id", None)) not in ids
                    ],
                }
            message = message.model_copy(update=update)
            if not calls and not message.content:
                continue
        kept.append(message)
    return kept


def plan_compaction(messages: list[Any], summary: str) -> list[Any] | None:
    if _held(messages, summary) <= COMPACT_ABOVE:
        return None
    for index, message in enumerate(messages):
        if index == 0 or not isinstance(message, HumanMessage):
            continue
        prefix, tail = messages[:index], messages[index:]
        if sum(map(_tokens, tail)) > KEEP_RECENT:
            continue
        if _unmatched(prefix):
            continue
        return prefix
    return None


def plan_chunk(messages: list[BaseMessage], summary: str) -> list[BaseMessage] | None:
    """The oldest part of an over-budget thread, at most CHUNK_TOKENS, cut before a user message."""
    if _held(messages, summary) <= COMPACT_ABOVE:
        return None
    best = None
    size = 0
    for index, message in enumerate(messages):
        if index > 0 and isinstance(message, HumanMessage) and not _unmatched(messages[:index]):
            if best is not None and size > CHUNK_TOKENS:
                break
            best = messages[:index]
            if size >= CHUNK_TOKENS:
                break
        size += _tokens(message)
    if not best or len(best) == len(messages):
        return None
    return best


def _cap(text: str) -> str:
    """Cut to SUMMARY_MAX tokens at the last line or sentence end that fits, never mid-word."""
    if estimate_tokens(text) <= SUMMARY_MAX:
        return text
    lo, hi = 0, len(text)
    while lo < hi:  # longest prefix that fits
        mid = (lo + hi + 1) // 2
        if estimate_tokens(text[:mid]) <= SUMMARY_MAX:
            lo = mid
        else:
            hi = mid - 1
    head = text[:lo]
    for marks in ("\n", ". ", "다. ", "요. ", "? ", "! ", " "):
        cut = head.rfind(marks)
        if cut > 0:
            return head[: cut + len(marks)].rstrip()
    return head


def _ids(prefix: list[BaseMessage]) -> list[str] | None:
    ids = []
    for message in prefix:
        mid = getattr(message, "id", None)
        if not mid:
            return None
        ids.append(mid)
    return ids


def _drop(messages: list[BaseMessage], summary: str) -> list[str] | None:
    """Last resort for a huge thread with no summary ready: drop the oldest raw turns."""
    if _held(messages, summary) <= HARD_LIMIT:
        return None
    prefix = plan_compaction(messages, summary)
    return _ids(prefix) if prefix else None
