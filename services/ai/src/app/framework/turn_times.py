"""Where the time to a turn's first word goes: named times of one turn, logged once.

The line is `turn.first_word`. Outside a turn every call does nothing, and none of them raises.
Imports nothing of the app.
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
from contextvars import ContextVar
from typing import Any

logger = logging.getLogger(__name__)

_now = time.monotonic
# One dict per job taken from the queue. A turn's tasks copy the context, so they share it.
_turn: ContextVar[dict[str, Any] | None] = ContextVar("turn_times", default=None)


def begin() -> None:
    try:
        _turn.set(
            {
                "marks": [("taken", _now())],
                "wall": time.time(),
                "queries": 0,
                "before_model": None,
                "tools": 0,
                "bot": "",
                "logged": False,
            }
        )
    except Exception:
        _turn.set(None)


def mark(name: str) -> None:
    """A step ended. A second time it is `<name>_2`; later times are not kept."""
    try:
        turn = _turn.get()
        if turn is None or turn["logged"]:
            return
        names = {kept for kept, _ in turn["marks"]}
        if name in names:
            name += "_2"
        if name in names:
            return
        turn["marks"].append((name, _now()))
        if name == "model_request":
            # asyncpg runs its query logger one loop pass later: read the count after those waiting.
            asyncio.get_running_loop().call_soon(lambda: turn.update(before_model=turn["queries"]))
    except Exception:
        logger.debug("turn mark failed", exc_info=True)


def note(**values: object) -> None:
    try:
        turn = _turn.get()
        if turn is not None:
            turn.update(values)
    except Exception:
        logger.debug("turn note failed", exc_info=True)


def model_connection(is_open: bool) -> None:
    """Whether the first model request of the turn found a connection."""
    turn = _turn.get()
    if turn is not None:
        turn.setdefault("connection", "open" if is_open else "new")


def ran_tools(count: int) -> None:
    turn = _turn.get()
    if turn is not None:
        turn["tools"] += count


def count_query(_record: object = None) -> None:
    """asyncpg's query logger: one database round trip of this turn."""
    turn = _turn.get()
    if turn is not None:
        turn["queries"] += 1


def log_first_word(job: dict[str, Any]) -> None:
    """Once per turn: at its first text, or at its end without one. Numbers and names only."""
    try:
        turn = _turn.get()
        if turn is None or turn["logged"]:
            return
        turn["logged"] = True
        marks = turn["marks"]
        created = job.get("created_at")
        # The log format prints the message only, so the numbers go in it.
        logger.info(
            json.dumps(
                {
                    "event": "turn.first_word",
                    "jobId": str(job.get("id") or ""),
                    "botKind": turn["bot"],
                    "queuedMs": None
                    if created is None
                    else round((turn["wall"] - created.timestamp()) * 1000),
                    "stepsMs": {
                        name: round((at - marks[i][1]) * 1000)
                        for i, (name, at) in enumerate(marks[1:])
                    },
                    "totalMs": round((marks[-1][1] - marks[0][1]) * 1000),
                    # asyncpg only: checkpoint reads and writes go over psycopg and are not counted.
                    "dbQueriesBeforeModel": turn["before_model"],
                    "toolCalls": turn["tools"],
                    "modelConnection": turn.get("connection"),
                }
            )
        )
    except Exception:
        logger.debug("turn.first_word failed", exc_info=True)
