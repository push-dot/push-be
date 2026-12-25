"""The agent node: one call of the model."""
from __future__ import annotations

import json
from datetime import UTC, datetime
from typing import Any
from uuid import uuid4

from langchain_core.messages import AIMessage, HumanMessage, SystemMessage, ToolMessage

from app.domain.errors import DomainError
from app.domain.ui_text import english_text
from app.framework.log_event import TURN_EMPTY_REPLY, log_event
from app.framework.models import _content
from app.framework.provider_failure import is_context_overflow
from app.framework.turn_times import mark, ran_tools
from app.framework.untrusted import as_data
from app.harness import rejection
from app.harness.graph_deps import GraphDeps
from app.harness.memory import drop_unanswered_calls, recovery_messages, shorten_tool_results
from app.harness.message_order import provider_order
from app.harness.model_call import _asks_in_text, _complete
from app.harness.personal.google_tools import now_note
from app.harness.personal.prompt import fixed_system_message
from app.harness.policy import Origin
from app.harness.prompt_messages import _prompt_reads
from app.harness.quick_start_resume import _resume_dict
from app.harness.reply_lang import english_note, turn_lang
from app.harness.status import thinking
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
    ATTACHED_NOTE,
    LENGTH_NOTICE,
    _blank,
    _short_of,
)
from app.harness.write_gate import _origin


async def agent(deps: GraphDeps, state: dict) -> dict:
    messages = list(state.get("messages") or [])
    answered = 0
    while answered < len(messages) and isinstance(messages[-1 - answered], ToolMessage):
        answered += 1
    if answered:
        mark("tool_done")
        ran_tools(answered)
    else:
        mark("graph_started")
    # O-143: a routine/check/briefing run sees only its own SQL candidates and
    # recent decisions, not the user's memories, open questions or active work.
    background = _origin(state) is not Origin.USER_TURN
    lines: list[str] = []
    quick_block: SystemMessage | None = None
    kept: list[str] = []
    titles: list = []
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
    chat = turn_model.get() or deps.model
    model_name = str(getattr(getattr(chat, "ai", None), "model", "") or "")
    fixed = fixed_system_message(
        deps.spec.prompt, cache=model_name.startswith("anthropic/")
    )
    rest = (
        messages[1:]
        if messages and isinstance(messages[0], SystemMessage)
        else messages
    )
    rest = provider_order(rest)
    facts_block = topics_block = past_block = attached_block = None
    if deps.spec.id == "personal" and not background:
        if kept:
            facts_block = SystemMessage(
                content=as_data("\n".join(kept), "user_memories", None))
        if titles:
            # Titles only: the body is read on demand, so it never grows the fixed prompt.
            listed = "\n".join(f"{t['slug']}: {t['title']}" for t in titles)
            topics_block = SystemMessage(content=as_data(listed, "memory_topics", None))
        from app.harness.personal.conversation_memory import PAST_NOTE

        if recalled:
            # Only on a hit, so a user without the consent pays no prompt tokens for it.
            past_block = SystemMessage(
                content=PAST_NOTE + as_data("\n\n".join(recalled), "past_conversations", None))
        attached = (state.get("context") or {}).get("evidenceText")
        if attached:
            attached_block = SystemMessage(
                content=ATTACHED_NOTE + as_data(attached, "attached_sources", None))
    about = None if background else (deps.spec.context(state) if deps.spec.context is not None else None)
    remembered = "" if background else (state.get("summary") or "").strip()
    extras: list[SystemMessage] = []
    if remembered:
        extras.append(SystemMessage(content=as_data(remembered, "summary", None)))
    # 시각은 분마다 바뀌니 고정 프롬프트 캐시를 깨지 않게 별도 메시지로 둬요.
    extras.append(SystemMessage(content=now_note(datetime.now(UTC))))
    if about:
        extras.append(SystemMessage(content=about))
    if deps.spec.id == "personal" and not background:
        from app.harness.personal.prompt import made_for_note

        if made_for := made_for_note(_resume_dict(state)):
            extras.append(SystemMessage(content=made_for))
    from app.harness.personal.code_session import code_off
    from app.harness.personal.connections import unconnected_note
    from app.harness.personal.terms import withheld_note, withheld_tools

    # A service the terms withhold is named once, by withheld_note, not also as unconnected.
    withheld = withheld_tools(state)
    missing = unconnected_note(state.get("unconnected"), set(deps.structured) - withheld)
    if missing:
        extras.append(SystemMessage(content=missing))
    # Only the personal Bot reads the agreement. open_code_session stays registered while Code is off.
    if deps.spec.id == "personal":
        switched_on = set(deps.structured) - ({"open_code_session"} if code_off() else set())
        closed = withheld_note(state, switched_on)
        if closed:
            extras.append(SystemMessage(content=closed))
    from app.harness.personal.memory_consent import switch_note

    # Only where memory came up: the other prompts stay as they are.
    about_memory = any(word in str(m.content).lower() for m in rest
                       for word in ("메모리", "기억", "memory", "remember"))
    memory = switch_note(state.get("memory_on")) if about_memory else None
    if memory:
        extras.append(SystemMessage(content=memory))
    if attached_block is not None:
        # Next to the message it came with, after the earlier turns.
        asked_at = max((i for i, m in enumerate(rest) if isinstance(m, HumanMessage)), default=0)
        rest = [*rest[:asked_at], attached_block, *rest[asked_at:]]
    if past_block is not None:
        extras.append(past_block)
    if topics_block is not None:
        extras.append(topics_block)
    if facts_block is not None:
        extras.append(facts_block)
    if deps.spec.id == "personal" and not background:
        # A-28: identity, quick start, reference samples and live context are variable blocks
        # after the fixed prompt, never part of messages[0].
        identity = deps.spec.identity(state.get("bot")) if deps.spec.identity is not None else None
        if identity:
            extras.append(SystemMessage(content=identity))
        from app.harness.personal.prompt import reply_language_note

        if turn_lang.get() != "en":
            extras.append(SystemMessage(content=reply_language_note("ko")))
        if quick_block is not None:
            extras.append(quick_block)
        if lines:
            extras.append(
                SystemMessage(
                    content=as_data("\n".join(lines), "reference_samples")
                )
            )
        if work:
            extras.append(SystemMessage(content=work))
        if digest:
            extras.append(SystemMessage(content=digest))
        if asked:
            extras.append(SystemMessage(content=asked))
    if turn_lang.get() == "en":
        extras.append(SystemMessage(content=english_note()))
    messages = [fixed, *extras, *rest]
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

    async def call(run_messages: list[Any]) -> Any:
        return await _complete(
            target,
            run_messages,
            text_only=over,
            quiet=plan_only,
            user_id=str(state.get("user_id") or ""),
            conversation_id=str(state.get("conversation_id") or ""),
        )

    short = ""
    try:
        reply = await call(messages)
    except DomainError as err:
        short = _short_of(err) if hasattr(chat, "closing") else ""
        if not short and not is_context_overflow(err):
            raise
        reply = None
        if short:
            closing = [*messages, SystemMessage(content=_CLOSING_NOTES[short] + _CLOSING_RULE)]
            if turn_lang.get() == "en":
                closing.append(SystemMessage(content=english_note()))
            reply = await _complete(
                chat.closing(), closing, text_only=True, quiet=plan_only,
                user_id=str(state.get("user_id") or ""),
                conversation_id=str(state.get("conversation_id") or ""))
            text = _CLOSING_TEXTS[short]
            text = english_text(text) if turn_lang.get() == "en" else text
            said = "" if _blank(reply) or _content(reply) == LENGTH_NOTICE else _content(reply).rstrip()
            emit({"token": f"\n\n{text}" if said and not plan_only else text})
            reply = AIMessage(content=f"{said}\n\n{text}" if said else text)
        else:
            async for retry_messages in recovery_messages(messages, remembered, chat):
                try:
                    reply = await call(retry_messages)
                    break
                except DomainError as again:
                    if not is_context_overflow(again):
                        raise
            if reply is None:
                raise

    def log_empty(reply, attempt: int) -> None:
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

    if not plan_only and _blank(reply):
        log_empty(reply, 1)
        retry_messages = [*messages, SystemMessage(content=_EMPTY_NOTE)]
        if turn_lang.get() == "en":
            retry_messages.append(SystemMessage(content=english_note()))
        retry = await call(retry_messages)
        if _blank(retry):
            log_empty(retry, 2)
        if retry is not None:
            reply = retry
    if not over and not short and _asks_in_text(state, reply):
        # Not streamed: the question is already on screen, and only a card may follow it.
        retry = await target.ainvoke([*messages, reply, SystemMessage(content=_CARD_NOTE)])
        if getattr(retry, "tool_calls", None):
            reply = AIMessage(content=_content(reply), tool_calls=retry.tool_calls)
    if plan_only and reply is not None and not getattr(reply, "tool_calls", None):
        # plan_card replaces this reply with the cleaned plan through add_messages' id match.
        reply.id = reply.id or uuid4().hex
    update = (
        {"others_in_prompt": bool(lines), "code_request": False}
        if deps.spec.id == "personal" else {}
    )
    if getattr(reply, "tool_calls", None):
        mark("tool_call_known")
    # Shortened copies go back under their ids, so later calls see the same text.
    stored = [*shortened, reply] if reply is not None else list(shortened)
    return {"messages": stored, **update} if stored else update
