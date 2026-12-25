from __future__ import annotations

import json
import logging
from typing import Any

from app.framework.trace import current_trace_id

TURN_DONE = "turn.done"
TOOL_HELD = "tool.held"
TOOL_RETRIED = "tool.retried"
APPROVAL_CONSUMED = "approval.consumed"
MEMORY_SAVED = "memory.saved"
STREAM_STALLED = "stream.stalled"
MODEL_REFUSED = "model.refused"
TURN_EMPTY_REPLY = "turn.empty_reply"
AUDIT_RECORDED = "audit.recorded"
TASK_FAILED = "task.failed"
AI_COST_MISSING = "ai.cost_missing"
PUSH_REFUSED = "push.refused"
PUSH_UNDELIVERED = "push.undelivered"
CARD_CUT = "card.cut"

EVENTS = frozenset(
    {
        TURN_DONE,
        TOOL_HELD,
        TOOL_RETRIED,
        APPROVAL_CONSUMED,
        MEMORY_SAVED,
        STREAM_STALLED,
        MODEL_REFUSED,
        TURN_EMPTY_REPLY,
        AUDIT_RECORDED,
        TASK_FAILED,
        AI_COST_MISSING,
        PUSH_REFUSED,
        PUSH_UNDELIVERED,
        CARD_CUT,
    }
)

LOGGER_NAME = "app.events"

FORBIDDEN_FIELDS = frozenset(
    {
        "text",
        "content",
        "body",
        "prompt",
        "message",
        "messages",
        "input",
        "output",
        "reply",
        "answer",
        "secret",
        "password",
        "token",
        "api_key",
        "authorization",
        "cookie",
        "raw",
        "document",
        "resume",
        "payload",
        "args",
        "arguments",
    }
)

_FORBIDDEN_PARTS = ("secret", "password", "token", "api_key")
_SCALARS = (str, int, float, bool)


def log_event(
    event: str,
    *,
    level: int = logging.INFO,
    logger: logging.Logger | None = None,
    **fields: Any,
) -> dict[str, Any]:
    """Emit one structured event. Only registered event names and scalar, non-sensitive fields."""
    if event not in EVENTS:
        raise ValueError(f"unregistered log event: {event}")
    payload: dict[str, Any] = {"event": event, "level": logging.getLevelName(level).lower()}
    for key, value in fields.items():
        lowered = key.lower()
        if lowered in FORBIDDEN_FIELDS or any(part in lowered for part in _FORBIDDEN_PARTS):
            raise ValueError(f"forbidden log field: {key}")
        if value is None:
            continue
        if not isinstance(value, _SCALARS):
            raise ValueError(f"log field must be a scalar: {key}")
        payload[key] = value
    if "trace_id" not in fields:
        trace_id = current_trace_id()
        if trace_id:
            payload["trace_id"] = trace_id
    (logger or logging.getLogger(LOGGER_NAME)).log(
        level, json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    )
    return payload
