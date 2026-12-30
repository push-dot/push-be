"""Shortening tool results to fit a turn, and keeping the originals."""

from __future__ import annotations

import json
import re
from collections import OrderedDict
from typing import Any

from langchain_core.messages import (
    ToolMessage,
)

from app.framework.tokens import estimate_tokens
from app.framework.untrusted import page_text, truncate_text

# One model call's input; older tool results are shortened past this.
TURN_BUDGET = 24_000
TOOL_PREVIEW_TOKENS = 1_500
_TRUNCATED_MARK = "길이 제한으로 잘림"
_OLD_SHORTENED_MARK = "생략됨: 원래"
_DATA_BLOCK = re.compile(r"^(<data\b[^>]*>\n?)([\s\S]*?)(\n?</data>)$")
# The line graph.py puts behind the block of a result whose card the user approved. as_data defuses
# tags in a result, so only that line can follow the closing tag.
_CARD_LINE = re.compile(r"\n</data>(\n\[시스템\] [^\n]*)\Z")
_TRUNCATION_RE = re.compile(r"\n?…\(길이 제한으로 잘림, 원문 \d+자\)\s*$")
_OLD_SHORTENED_RE = re.compile(
    r"\n?…\(생략됨: 원래 \d+자\. 필요하면 읽기 도구를 같은 인자로 다시 호출하세요\)\s*$"
)


# tool_call_id -> the full result shorten_tool_results replaced. The same worker serves the turn,
# so recall_result can page it without another read.
# shortcut: process-local; move to a DB row if a turn can resume on another worker.
_ORIGINALS: OrderedDict[str, str] = OrderedDict()


_MAX_ORIGINALS = 1024


def _remember_original(call_id: object, text: str) -> None:
    key = str(call_id or "")
    if not key or not text:
        return
    _ORIGINALS[key] = text
    _ORIGINALS.move_to_end(key)
    while len(_ORIGINALS) > _MAX_ORIGINALS:
        _ORIGINALS.popitem(last=False)


def original_tool_result(call_id: object) -> str | None:
    return _ORIGINALS.get(str(call_id or ""))


def recall_tool_result(
    call_id: object, offset: int = 0, limit: int = 6_000
) -> dict[str, object] | None:
    """B-36: a page of the full tool result that shorten_tool_results replaced."""
    text = original_tool_result(call_id)
    if text is None:
        return None
    return {"call_id": str(call_id), **page_text(text, offset, limit)}


def message_text(message: Any) -> str:
    content = getattr(message, "content", "")
    if isinstance(content, list):
        parts = []
        for part in content:
            if isinstance(part, dict):
                parts.append(str(part.get("text") or ""))
            else:
                parts.append(str(part))
        text = "".join(parts)
    else:
        text = "" if content is None else str(content)
    calls = getattr(message, "tool_calls", None) or []
    if calls:
        text += json.dumps(calls, ensure_ascii=False, default=str)
    return text


def split_card_line(text: str) -> tuple[str, str]:
    """A tool message's text as (the result, the line behind it)."""
    found = _CARD_LINE.search(text)
    return (text, "") if found is None else (text[:found.start(1)], found.group(1))


def _is_shortened(text: str) -> bool:
    return _TRUNCATED_MARK in text or _OLD_SHORTENED_MARK in text


def _strip_truncation(text: str) -> str:
    return _OLD_SHORTENED_RE.sub("", _TRUNCATION_RE.sub("", text))


def _shorten_tool_message(message: Any, max_tokens: int) -> Any:
    original = (getattr(message, "additional_kwargs", None) or {}).get(
        "original_tool_result"
    )
    content, line = split_card_line(message_text(message))
    if not isinstance(original, str):
        original = content
    text = _strip_truncation(content)
    max_tokens = max(1, max_tokens - estimate_tokens(line))
    block = _DATA_BLOCK.match(text.rstrip())
    if block:
        head, body, tail = block.groups()
        body = _strip_truncation(body)
        budget = max(1, max_tokens - estimate_tokens(head + tail))
        short = head + truncate_text(body, budget) + tail
    else:
        short = truncate_text(text, max_tokens)
    kwargs = {
        **(getattr(message, "additional_kwargs", None) or {}),
        "original_tool_result": original,
    }
    return message.model_copy(update={"content": short + line, "additional_kwargs": kwargs})


def shorten_tool_results(messages: list[Any]) -> list[Any]:
    """Replacements (same ids) for tool results until the call fits TURN_BUDGET."""
    total = sum(_tokens(m) for m in messages)
    if total <= TURN_BUDGET:
        return []
    tools = [m for m in messages if isinstance(m, ToolMessage)]
    if not tools:
        return []
    replacements: dict[str, ToolMessage] = {}

    def current(message: Any) -> Any:
        return replacements.get(message.id, message)

    def replace(message: Any, max_tokens: int) -> None:
        nonlocal total
        before = current(message)
        short = _shorten_tool_message(before, max_tokens)
        replacements[message.id] = short
        original = (getattr(short, "additional_kwargs", None) or {}).get(
            "original_tool_result"
        )
        _remember_original(
            getattr(before, "tool_call_id", ""), original or message_text(before)
        )
        total += _tokens(short) - _tokens(before)

    for message in tools[:-1]:
        if total <= TURN_BUDGET:
            break
        if not message.id or _is_shortened(message_text(message)):
            continue
        replace(message, TOOL_PREVIEW_TOKENS)
    if total > TURN_BUDGET:
        non_tool = total - sum(_tokens(current(message)) for message in tools)
        share = max(64, (TURN_BUDGET - non_tool) // len(tools))
        for message in tools:
            if total <= TURN_BUDGET:
                break
            if not message.id or _tokens(current(message)) <= share:
                continue
            replace(message, share)
    return list(replacements.values())


def _tokens(message: Any) -> int:
    return estimate_tokens(message_text(message))
