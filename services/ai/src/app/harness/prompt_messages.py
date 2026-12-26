"""What the prompt of a turn is built from."""
from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable
from datetime import UTC, datetime
from typing import TYPE_CHECKING, Any, NamedTuple

from langchain_core.messages import HumanMessage, SystemMessage

from app.framework.tasks import side_by_side
from app.framework.untrusted import as_data
from app.harness.graph_deps import GraphDeps
from app.harness.message_order import provider_order
from app.harness.personal.google_tools import now_note
from app.harness.personal.prompt import fixed_system_message
from app.harness.quick_start_resume import _resume_dict
from app.harness.reply_lang import english_note, turn_lang
from app.harness.turn_notes import ATTACHED_NOTE

if TYPE_CHECKING:
    from app.db import DB


async def _or_nothing(read: Awaitable[list[Any]]) -> list[Any]:
    """A read the prompt can do without."""
    try:
        return await read
    except Exception as exc:
        logging.getLogger(__name__).warning("prompt read failed: %s", type(exc).__name__)
        return []


async def _prompt_reads(db: DB, state: dict[str, Any]) -> list[Any]:
    """What a personal Bot's prompt is built from, in the order the agent node names it."""
    from app.harness.personal.conversation_memory import recall_lines
    from app.harness.personal.memories import memory_bot_id, memory_lines
    from app.harness.personal.memory_topics import topic_titles
    from app.harness.personal.open_questions import open_questions
    from app.harness.personal.reference import reference_lines
    from app.harness.personal.upcoming import active_work_lines, company_bot_lines

    user = state.get("user_id")
    bot: Any = state.get("bot")
    mine = memory_bot_id(bot)
    push = isinstance(bot, dict) and bot.get("kind") == "push"
    return await side_by_side(
        _or_nothing(reference_lines(db, user, state.get("conversation_id"))),
        _or_nothing(memory_lines(db, user, mine)),
        _or_nothing(topic_titles(db, user, mine)),
        recall_lines(db, state),
        active_work_lines(db, user, job_id=state.get("job_id")),
        company_bot_lines(db, user) if push else asyncio.sleep(0),
        open_questions(db, state.get("conversation_id")),
    )


class Reads(NamedTuple):
    """What the reads of a personal Bot's turn gave; empty for every other turn."""
    lines: list[str]
    kept: list[str]
    titles: list[Any]
    recalled: list[str]
    work: str | None
    digest: str | None
    asked: str | None
    quick_block: SystemMessage | None


def _data_blocks(
    deps: GraphDeps, state: dict[str, Any], reads: Reads, background: bool
) -> tuple[Any, ...]:
    """(facts, topics, past conversations, attached file), each a message or None."""
    facts_block = topics_block = past_block = attached_block = None
    if deps.spec.id == "personal" and not background:
        if reads.kept:
            facts_block = SystemMessage(
                content=as_data("\n".join(reads.kept), "user_memories", None))
        if reads.titles:
            # Titles only: the body is read on demand, so it never grows the fixed prompt.
            listed = "\n".join(f"{t['slug']}: {t['title']}" for t in reads.titles)
            topics_block = SystemMessage(content=as_data(listed, "memory_topics", None))
        from app.harness.personal.conversation_memory import PAST_NOTE

        if reads.recalled:
            # Only on a hit, so a user without the consent pays no prompt tokens for it.
            past_block = SystemMessage(
                content=PAST_NOTE + as_data("\n\n".join(reads.recalled), "past_conversations", None)
            )
        attached = (state.get("context") or {}).get("evidenceText")
        if attached:
            attached_block = SystemMessage(
                content=ATTACHED_NOTE + as_data(attached, "attached_sources", None))
    return facts_block, topics_block, past_block, attached_block


def _about_the_turn(deps: GraphDeps, state: dict[str, Any], background: bool) -> tuple[list[SystemMessage], str]:
    """(the first variable messages: summary, time, context, made-for note; the summary)."""
    about = (
        None
        if background
        else (deps.spec.context(state) if deps.spec.context is not None else None)
    )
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
    return extras, remembered


def _switch_notes(deps: GraphDeps, state: dict[str, Any], rest: list[Any]) -> list[SystemMessage]:
    """What is not connected, withheld or switched off, where the model has to know."""
    extras: list[SystemMessage] = []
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
    return extras


def build_messages(
    deps: GraphDeps,
    state: dict[str, Any],
    reads: Reads,
    messages: list[Any],
    chat: Any,
    background: bool,
) -> tuple[list[Any], str]:
    """(the fixed prompt, the variable blocks and the thread; the summary)."""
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
    facts_block, topics_block, past_block, attached_block = _data_blocks(
        deps, state, reads, background
    )
    extras, remembered = _about_the_turn(deps, state, background)
    extras += _switch_notes(deps, state, rest)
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
        if reads.quick_block is not None:
            extras.append(reads.quick_block)
        if reads.lines:
            extras.append(
                SystemMessage(
                    content=as_data("\n".join(reads.lines), "reference_samples")
                )
            )
        if reads.work:
            extras.append(SystemMessage(content=reads.work))
        if reads.digest:
            extras.append(SystemMessage(content=reads.digest))
        if reads.asked:
            extras.append(SystemMessage(content=reads.asked))
    if turn_lang.get() == "en":
        extras.append(SystemMessage(content=english_note()))
    return [fixed, *extras, *rest], remembered
