"""What the prompt of a turn is built from."""
from __future__ import annotations

import asyncio
import logging
from typing import Any

from app.framework.tasks import side_by_side


async def _or_nothing(read) -> list:
    """A read the prompt can do without."""
    try:
        return await read
    except Exception as exc:
        logging.getLogger(__name__).warning("prompt read failed: %s", type(exc).__name__)
        return []


async def _prompt_reads(db, state: dict) -> list:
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
