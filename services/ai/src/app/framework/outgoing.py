"""The last gate of the model calls: what is sent to a provider and what comes back holds no sensitive number.

Every call to a model host goes through this file (tests/test_model_gate.py walks the source for that). The rule of
app.domain.sensitive_numbers has masked what came in; this holds whatever came before.
"""
from __future__ import annotations

import json
import re
from collections import OrderedDict
from typing import Any, Final

from app.domain.sensitive_numbers import mask_sensitive_numbers

# Identifiers, and parts that are not text: a picture, a sound, a file, the signature of a thinking block.
_AS_SENT: Final = frozenset({
    "id", "tool_call_id", "call_id", "name", "model", "type", "role", "image_url", "input_audio", "file", "signature", "data"})
_ANY_DIGIT = re.compile(r"\d")

# A long chat sends its history again with every call. In memory only, bounded by the characters it holds.
_CACHE_CHARS: Final = 4_000_000
_cache: OrderedDict[str, str] = OrderedDict()
_cached = 0


def masked(text: str) -> str:
    global _cached
    if not _ANY_DIGIT.search(text):
        return text
    found = _cache.get(text)
    if found is not None:
        _cache.move_to_end(text)
        return found
    found = mask_sensitive_numbers(text)
    if len(text) <= _CACHE_CHARS:
        _cache[text] = found
        _cached += len(text)
        while _cached > _CACHE_CHARS:
            old, _ = _cache.popitem(last=False)
            _cached -= len(old)
    return found


def _values(value: Any) -> Any:
    """Every string inside what a tool was called with: there a `name` or a `data` is what a person wrote."""
    if isinstance(value, str):
        return masked(value)
    if isinstance(value, dict):
        return {key: _values(item) for key, item in value.items()}
    if isinstance(value, list):
        return [_values(item) for item in value]
    return value


def masked_arguments(raw: str) -> str:
    """The arguments of a tool call, a JSON text. Unchanged ones keep their bytes, so a cached prefix still matches."""
    if not _ANY_DIGIT.search(raw):
        return raw
    try:
        value = json.loads(raw)
    except ValueError:
        return masked(raw)
    found = _values(value)
    return raw if found == value else json.dumps(found, ensure_ascii=False)


def masked_body(value: Any) -> Any:
    """A request body, or any part of one, as a new value: what the caller holds stays as it is."""
    if isinstance(value, str):
        return masked(value)
    if isinstance(value, dict):
        return {
            key: item if key in _AS_SENT
            else masked_arguments(item) if key == "arguments" and isinstance(item, str)
            else masked_body(item)
            for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [masked_body(item) for item in value]
    return value


# ---- what the model writes -------------------------------------------------------------------------------------------

_HOLD: Final = 32
# How much of what was sent is kept to read a word before a number.
_BEFORE: Final = 100


class StreamText:
    """Text that arrives in parts, where a number can be cut between two: the last characters are held back while
    they hold a digit. Masking keeps the length, so the masked whole is cut at the same place."""

    def __init__(self) -> None:
        self._sent = ""
        self._held = ""

    def feed(self, delta: str) -> str:
        pending = self._held + delta
        tail = pending[-_HOLD:]
        digit = _ANY_DIGIT.search(tail)
        cut = len(pending) if digit is None else len(pending) - len(tail) + digit.start()
        return self._send(pending, cut)

    def end(self) -> str:
        return self._send(self._held, len(self._held))

    def _send(self, pending: str, cut: int) -> str:
        whole = self._sent + pending
        start = len(self._sent)
        out = mask_sensitive_numbers(whole)[start:start + cut] if cut else ""
        self._sent = (self._sent + pending[:cut])[-_BEFORE:]
        self._held = pending[cut:]
        return out


class StreamChunks:
    """One streamed answer as the provider's chunks. Text is held back as StreamText does; the arguments of a tool
    call are a JSON text that means nothing in parts, so they are sent whole with the last chunk."""

    def __init__(self) -> None:
        self._text = StreamText()
        self._arguments: dict[int, list[str]] = {}

    def take(self, choice: dict[str, Any]) -> dict[str, Any]:
        delta = dict(choice.get("delta") or {})
        content = delta.get("content")
        out = self._text.feed(content) if isinstance(content, str) else ""
        calls = []
        for call in delta.get("tool_calls") or []:
            function = dict(call.get("function") or {})
            if function.get("arguments"):
                self._arguments.setdefault(call.get("index", 0), []).append(function["arguments"])
                function["arguments"] = ""
            calls.append({**call, "function": function})
        if choice.get("finish_reason"):
            out += self._text.end()
            calls += [{"index": index, "function": {"arguments": masked_arguments("".join(parts))}}
                      for index, parts in self._arguments.items()]
            self._arguments = {}
        if isinstance(content, str) or out:
            delta["content"] = out
        if calls:
            delta["tool_calls"] = calls
        return {**choice, "delta": delta}


def masked_message(message: Any) -> Any:
    """A whole answer of a model (a LangChain message), for a call that did not stream."""
    content = message.content
    update: dict[str, Any] = {"content": masked(content) if isinstance(content, str) else masked_body(content)}
    for field in ("tool_calls", "invalid_tool_calls"):
        calls = getattr(message, field, None)
        if calls:
            update[field] = [
                {**call, "args": masked_arguments(call["args"]) if isinstance(call["args"], str) else _values(call["args"])}
                for call in calls]
    return message.model_copy(update=update)
