"""When a write needs a card, what is refused, the records of it and the guard card."""
from __future__ import annotations

import json
import logging
from collections.abc import Mapping
from typing import TYPE_CHECKING, Any, cast
from uuid import NAMESPACE_URL, uuid5

from langchain_core.messages import AIMessage, HumanMessage, ToolMessage
from langgraph.types import Command

from app.framework.models import _content
from app.framework.untrusted import as_data, ungrounded_mentions
from app.harness.approvals import insert_chat_approval
from app.harness.card_rows import local_times
from app.harness.policy import TRUSTED_READS, Decision, Exposure, Origin, Tier, decide
from app.harness.status import waiting
from app.harness.tool_events import _parts, _tool_command, _tool_event
from app.harness.tool_results import message_text
from app.harness.tools import emit
from app.harness.turn_notes import _CARD_NOTES, _PLACEHOLDER

if TYPE_CHECKING:
    from app.domain.access_mode import AccessMode
    from app.harness.graph import HarnessState
    from app.harness.tools import ToolSpec


def write_needs_approval(mode: AccessMode, tier: Any, quick_start: object, tool: str | None = None, *,
                         supplied: bool = False, granted: bool = False,
                         exposure: Exposure = Exposure.NONE, dictated: bool = False,
                         origin: Origin = Origin.USER_TURN) -> bool:
    resolved = tier if isinstance(tier, Tier) or hasattr(tier, "metadata") else Tier(str(tier))
    return decide(mode, resolved, tool, quick_start=isinstance(quick_start, dict),
                  supplied=supplied, granted=granted, exposure=exposure,
                  dictated=dictated, origin=origin) is Decision.ASK


def _origin(state: Mapping[str, Any]) -> Origin:
    raw = state.get("origin") or Origin.USER_TURN
    try:
        return raw if isinstance(raw, Origin) else Origin(str(raw))
    except ValueError:
        return Origin.USER_TURN


def _result_text(result: Any) -> str:
    """A tool result as the text of its ToolMessage."""
    return json.dumps(local_times(result), ensure_ascii=False)


def _after_card(result: dict[str, Any], name: str, done: bool | None) -> str:
    """What the model reads after an approved card: the result as data, then our own line."""
    block = as_data(_result_text(result), name)
    return f"{block}\n[시스템] {_CARD_NOTES[done]}"


def _blocked_write(state: HarnessState, tool_name: str, summary: str, tier: str,
                   call_id: str, used: int, result: dict[str, Any],
                   approved: bool = False) -> Command[Any]:
    emit(_tool_event(tool_name, "err", summary, tier, result))
    content = (_after_card(result, tool_name, False) if approved
               else json.dumps(result, ensure_ascii=False))
    return _tool_command(
        state,
        [ToolMessage(content=content, tool_call_id=call_id)],
        {call_id},
        tool_calls_used=used + 1,
    )


async def _audit_refusal(db: Any, state: HarnessState, tool_name: str, args: Any,
                         reason: str) -> None:
    """Best effort: a refusal is still enforced when the audit row cannot be written."""
    try:
        from app.audit import AuditActor, record_audit_event
        origin = _origin(state)
        background = origin is not Origin.USER_TURN
        payload: dict[str, Any] = (
            args if isinstance(args, dict) else args.model_dump(mode="json"))
        await record_audit_event(
            db,
            event_code="tool.refused",
            trigger="check" if background else "bot_turn",
            step=("policy.outbound_guard" if reason == "SENSITIVE_VALUE_BLOCKED"
                  else "policy.loop_guard" if reason == "REPEATED_CALL"
                  else "policy.read_only"),
            actor=AuditActor(
                kind="check" if background else "bot_turn",
                user_id=state.get("user_id"),
            ),
            target_id=tool_name,
            args=payload,
            refusal_reason=reason,
        )
    except Exception as exc:
        logging.getLogger(__name__).warning("refusal audit not written: %s", type(exc).__name__)
        return


def loop_guard_card_id(conversation_id: str, job_id: str) -> str:
    return str(uuid5(NAMESPACE_URL, "push:loop-guard:" + conversation_id + ":" + job_id))


async def _loop_guard_card(db: Any, state: HarnessState) -> None:
    if db is None or not state.get("conversation_id") or not state.get("job_id"):
        return
    card = {
        "type": "choice",
        "id": loop_guard_card_id(state["conversation_id"], state["job_id"]),
        "kind": "LOOP_GUARD",
        "title": "같은 작업을 반복하고 있어서 멈췄어요",
        "options": [
            {"id": "retry_other", "label": "다른 방법으로 다시 해 줘"},
            {"id": "stop", "label": "여기서 멈춰"},
        ],
    }
    try:
        await insert_chat_approval(
            db, state["user_id"], state["conversation_id"], card, None)
    except Exception as exc:
        logging.getLogger(__name__).warning("loop guard card not saved: %s", type(exc).__name__)
        return
    waiting(card["id"], "answer")
    emit(card)


async def _audit_intent(db: Any, state: HarnessState, tool_name: str, args: Any) -> None:
    """Write the audit row a write tool needs before it runs. The caller refuses the write
    when this raises, so no exception is swallowed here. Arg values never leave this function."""
    from app.audit import AuditActor, record_audit_event
    origin = _origin(state)
    background = origin is not Origin.USER_TURN
    payload: dict[str, Any] = (
        args if isinstance(args, dict) else args.model_dump(mode="json"))
    await record_audit_event(
        db,
        event_code="tool.executing",
        trigger="check" if background else "bot_turn",
        step="tool.execute",
        actor=AuditActor(
            kind="check" if background else "bot_turn",
            user_id=state.get("user_id"),
        ),
        target_id=tool_name,
        args={"argKeys": sorted(payload.keys())},
        refusal_reason=None,
    )


def _exposure(state: Mapping[str, Any], tools_by_name: dict[str, ToolSpec]) -> Exposure:
    """Where untrusted text sits in what the model sees: a result of a read that is not in
    TRUSTED_READS, the thread summary, which folds such results, or other users' templates in the
    system prompt."""
    messages = state.get("messages") or []
    names = {
        _parts(call)[2]: _parts(call)[0]
        for message in messages if isinstance(message, AIMessage)
        for call in message.tool_calls or []
    }
    last_human = max(
        (index for index, message in enumerate(messages) if isinstance(message, HumanMessage)),
        default=-1)
    folded = (state.get("summary") or "").strip() or state.get("others_in_prompt")
    found = Exposure.THREAD if folded else Exposure.NONE
    for index, message in enumerate(messages):
        if not isinstance(message, ToolMessage):
            continue
        tool = tools_by_name.get(cast("str", names.get(message.tool_call_id)))
        if tool is None or tool.name in TRUSTED_READS:
            continue
        if tool.tier not in (Tier.READ, Tier.EXTERNAL_READ):
            continue
        if index > last_human:
            return Exposure.RUN
        found = Exposure.THREAD
    return found


def _seen_text(state: Mapping[str, Any]) -> str:
    """What the user typed. Tool results and model output are untrusted: a URL on an external page
    must not count as one the user dictated."""
    return "\n".join(
        _content(message) for message in state.get("messages") or []
        if isinstance(message, HumanMessage))


def _given_text(state: Mapping[str, Any]) -> str:
    """What the user typed and the tools returned. An earlier PLACEHOLDER_ARGS refusal lists the
    placeholders itself, so it is left out, or the second try would pass."""
    parts: list[str] = []
    for message in state.get("messages") or []:
        if isinstance(message, ToolMessage):
            try:
                result = json.loads(message_text(message))
            except ValueError:
                result = None
            if isinstance(result, dict) and result.get("error") == "PLACEHOLDER_ARGS":
                continue
        elif not isinstance(message, HumanMessage):
            continue
        parts.append(message_text(message))
    return "\n".join(parts)


def _placeholders(args: Any, given: str) -> list[str]:
    """H-11: a write argument still holding a template placeholder never runs. A bracket or word
    that the model was given word for word is not its own placeholder."""
    found = (
        match
        for text in _arg_strings(args.model_dump(mode="json"), skip_ids=False)
        for match in _PLACEHOLDER.findall(text)
        if match not in given
    )
    return list(dict.fromkeys(found))


def _grounding_text(state: dict[str, Any]) -> str:
    """What the user and the evidence actually said; model output is not grounding."""
    parts = [_seen_text(state)]
    for message in state.get("messages") or []:
        if isinstance(message, ToolMessage):
            parts.append(message_text(message))
    context = state.get("context")
    if isinstance(context, dict):
        parts.append(str(context.get("evidenceText") or ""))
    return "\n".join(part for part in parts if part)


def _arg_strings(value: Any, key: str = "", *, skip_ids: bool = True) -> list[str]:
    if skip_ids and isinstance(key, str) and (
        key == "id" or key.endswith("_id") or key.endswith("_ids") or key.endswith("Ids")
    ):
        return []
    if isinstance(value, str):
        return [value]
    if isinstance(value, dict):
        found: list[str] = []
        for child_key, child in value.items():
            found.extend(_arg_strings(child, str(child_key), skip_ids=skip_ids))
        return found
    if isinstance(value, (list, tuple)):
        found = []
        for child in value:
            found.extend(_arg_strings(child, key, skip_ids=skip_ids))
        return found
    return []


def _ungrounded_write(state: Any, tool: Any, args: Any) -> list[str]:
    """B-24: a URL, email or amount in a write that the conversation/evidence never held."""
    if tool.tier in (Tier.READ, Tier.EXTERNAL_READ):
        return []
    context = _grounding_text(state)
    found: list[str] = []
    for text in _arg_strings(args.model_dump(mode="json")):
        found.extend(ungrounded_mentions(text, context))
    return list(dict.fromkeys(found))
