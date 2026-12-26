"""The agent node: one call of the model."""
from __future__ import annotations

import json
from typing import Any, NamedTuple
from uuid import uuid4

from langchain_core.messages import AIMessage, SystemMessage, ToolMessage

from app.domain.errors import DomainError
from app.domain.ui_text import english_text
from app.framework.log_event import TURN_EMPTY_REPLY, log_event
from app.framework.models import _content
from app.framework.provider_failure import is_context_overflow
from app.framework.turn_times import mark, ran_tools
from app.harness import rejection
from app.harness.compaction_plan import drop_unanswered_calls
from app.harness.graph_deps import GraphDeps
from app.harness.memory import recovery_messages
from app.harness.model_call import _asks_in_text, _complete
from app.harness.policy import Origin
from app.harness.prompt_messages import Reads, _prompt_reads, build_messages
from app.harness.reply_lang import english_note, turn_lang
from app.harness.status import thinking
from app.harness.tool_results import shorten_tool_results
from app.harness.tools import emit
from app.harness.turn import _CAP, turn_model
from app.harness.turn_context import _turn_guide_tools, tool_bundle
from app.harness.turn_notes import (
    _CARD_NOTE,
    _CLOSING_NOTES,
    _CLOSING_RULE,
    _CLOSING_TEXTS,
    _EMPTY_NOTE,
    _OVER_NOTE,
    _REPEAT_NOTE,
    LENGTH_NOTICE,
    _blank,
    _short_of,
)
from app.harness.write_gate import _origin


class Call(NamedTuple):
    """The call the node is about to make."""
    messages: list[Any]
    shortened: list[Any]
    target: Any
    over: bool
    plan_only: bool


def _mark_start(messages: list[Any]) -> None:
    answered = 0
    while answered < len(messages) and isinstance(messages[-1 - answered], ToolMessage):
        answered += 1
    if answered:
        mark("tool_done")
        ran_tools(answered)
    else:
        mark("graph_started")


async def _read(deps: GraphDeps, state: dict[str, Any], background: bool) -> Reads:
    lines: list[str] = []
    quick_block: SystemMessage | None = None
    kept: list[str] = []
    titles: list[Any] = []
    recalled: list[str] = []
    work = digest = asked = None
    if deps.spec.id == "personal" and not background:
        lines, kept, titles, recalled, work, digest, asked = await _prompt_reads(deps.db, state)
        mark("prompt_reads")
        quick = state.get("quick_start")
        if isinstance(quick, dict) and quick.get("instruction"):
            sheet = json.dumps(quick.get("inputs") or {}, ensure_ascii=False)
            quick_block = SystemMessage(
                content=quick["instruction"] + "\n시트 입력: " + sheet)
    return Reads(lines, kept, titles, recalled, work, digest, asked, quick_block)


def _prepare(deps: GraphDeps, state: dict[str, Any], messages: list[Any], chat: Any) -> Call:
    """The closing note of a turn over a limit, the offered tools and the messages as sent."""
    stopped = int(state.get("declines") or 0) >= rejection.MAX_DECLINES
    repeated = bool(state.get("force_text"))
    over = (
        stopped or repeated or int(state.get("tool_calls_used") or 0) >= _CAP
        or bool(state.get("final_attempt"))
    )
    if over:
        note = (
            rejection.STOP_NOTE
            if stopped
            else _REPEAT_NOTE
            if repeated
            else _OVER_NOTE
        )
        messages = [*messages, SystemMessage(content=note)]
    from app.harness.personal.code_session import PLAN_NOTE

    plan_only = bool(state.get("plan_write"))
    guide_tools = _turn_guide_tools(state.get("messages") or [])
    offered_names = tool_bundle(
        {**state, "guide_tools": guide_tools}, deps.structured.keys(), writes=deps.write_names)
    offered = [tool for name, tool in deps.structured.items() if name in offered_names]
    if plan_only:
        messages = [*messages, SystemMessage(content=PLAN_NOTE)]
    shortened = shorten_tool_results(messages)
    if shortened:
        by_id = {m.id: m for m in shortened}
        messages = [by_id.get(getattr(m, "id", None), m) for m in messages]
    messages = drop_unanswered_calls(messages)
    target = chat if over else chat.bind_tools(offered)
    thinking()
    mark("context_ready")
    return Call(messages, shortened, target, over, plan_only)


async def _ask(state: dict[str, Any], turn: Call, run_messages: list[Any]) -> Any:
    return await _complete(
        turn.target,
        run_messages,
        text_only=turn.over,
        quiet=turn.plan_only,
        user_id=str(state.get("user_id") or ""),
        conversation_id=str(state.get("conversation_id") or ""),
    )


async def _call_model(state: dict[str, Any], turn: Call, chat: Any, remembered: str) -> tuple[Any, str]:
    """(the reply, why the credits ran short or ""); a too long context or short credits are answered."""
    short = ""
    try:
        reply = await _ask(state, turn, turn.messages)
    except DomainError as err:
        short = _short_of(err) if hasattr(chat, "closing") else ""
        if not short and not is_context_overflow(err):
            raise
        reply = None
        if short:
            closing = [*turn.messages, SystemMessage(content=_CLOSING_NOTES[short] + _CLOSING_RULE)]
            if turn_lang.get() == "en":
                closing.append(SystemMessage(content=english_note()))
            reply = await _complete(
                chat.closing(), closing, text_only=True, quiet=turn.plan_only,
                user_id=str(state.get("user_id") or ""),
                conversation_id=str(state.get("conversation_id") or ""))
            text = _CLOSING_TEXTS[short]
            text = english_text(text) if turn_lang.get() == "en" else text
            said = (
                ""
                if _blank(reply) or _content(reply) == LENGTH_NOTICE
                else _content(reply).rstrip()
            )
            emit({"token": f"\n\n{text}" if said and not turn.plan_only else text})
            reply = AIMessage(content=f"{said}\n\n{text}" if said else text)
        else:
            async for retry_messages in recovery_messages(turn.messages, remembered, chat):
                try:
                    reply = await _ask(state, turn, retry_messages)
                    break
                except DomainError as again:
                    if not is_context_overflow(again):
                        raise
            if reply is None:
                raise
    return reply, short


def _log_empty(state: dict[str, Any], over: bool, reply: Any, attempt: int) -> None:
    meta = getattr(reply, "response_metadata", None) or {}
    log_event(
        TURN_EMPTY_REPLY,
        user_id=str(state.get("user_id") or ""),
        conversation_id=str(state.get("conversation_id") or ""),
        job_id=str(state.get("job_id") or ""),
        capped=bool(over),
        attempt=attempt,
        finish_reason=str(meta.get("finish_reason") or ""),
        dropped_tool_call=bool(meta.get("dropped_tool_call")),
    )


async def _settle(state: dict[str, Any], turn: Call, reply: Any, short: str) -> Any:
    """The reply the turn keeps: a blank one retried, a question in text turned into its call."""
    if not turn.plan_only and _blank(reply):
        _log_empty(state, turn.over, reply, 1)
        retry_messages = [*turn.messages, SystemMessage(content=_EMPTY_NOTE)]
        if turn_lang.get() == "en":
            retry_messages.append(SystemMessage(content=english_note()))
        retry = await _ask(state, turn, retry_messages)
        if _blank(retry):
            _log_empty(state, turn.over, retry, 2)
        if retry is not None:
            reply = retry
    if not turn.over and not short and _asks_in_text(state, reply):
        # Not streamed: the question is already on screen, and only a card may follow it.
        retry = await turn.target.ainvoke(
            [*turn.messages, reply, SystemMessage(content=_CARD_NOTE)]
        )
        if getattr(retry, "tool_calls", None):
            reply = AIMessage(content=_content(reply), tool_calls=retry.tool_calls)
    if turn.plan_only and reply is not None and not getattr(reply, "tool_calls", None):
        # plan_card replaces this reply with the cleaned plan through add_messages' id match.
        reply.id = reply.id or uuid4().hex
    return reply


def _update(
    deps: GraphDeps, state: dict[str, Any], reply: Any, shortened: list[Any], lines: list[str]
) -> dict[str, Any]:
    update = (
        {"others_in_prompt": bool(lines), "code_request": False}
        if deps.spec.id == "personal" else {}
    )
    if getattr(reply, "tool_calls", None):
        mark("tool_call_known")
    # Shortened copies go back under their ids, so later calls see the same text.
    stored = [*shortened, reply] if reply is not None else list(shortened)
    return {"messages": stored, **update} if stored else update


async def agent(deps: GraphDeps, state: dict[str, Any]) -> dict[str, Any]:
    messages = list(state.get("messages") or [])
    _mark_start(messages)
    # O-143: a routine/check/briefing run sees only its own SQL candidates and
    # recent decisions, not the user's memories, open questions or active work.
    background = _origin(state) is not Origin.USER_TURN
    reads = await _read(deps, state, background)
    chat = turn_model.get() or deps.model
    built, remembered = build_messages(deps, state, reads, messages, chat, background)
    turn = _prepare(deps, state, built, chat)
    reply, short = await _call_model(state, turn, chat, remembered)
    reply = await _settle(state, turn, reply, short)
    return _update(deps, state, reply, turn.shortened, reads.lines)
