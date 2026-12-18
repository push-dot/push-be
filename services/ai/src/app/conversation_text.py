"""The one way background work reads a conversation.

Only USER/ASSISTANT body text: no system, tool, attachment or card rows. A background job must
not see tool payloads or model-only notes, so every reader goes through these helpers.
"""

from __future__ import annotations

from typing import Any

_DIALOGUE = (
    "SELECT role, text FROM messages "
    "WHERE conversation_id = $1 AND role IN ('USER', 'ASSISTANT') "
    "ORDER BY created_at DESC, id DESC LIMIT $2"
)
_LATEST = (
    "SELECT DISTINCT ON (conversation_id) conversation_id, role, text FROM messages "
    "WHERE conversation_id = ANY($1::uuid[]) AND role IN ('USER', 'ASSISTANT') "
    "ORDER BY conversation_id, created_at DESC, id DESC"
)


def _row_text(row: Any) -> dict[str, str]:
    try:
        return {"role": str(row["role"]), "text": str(row["text"] or "")}
    except (KeyError, IndexError, TypeError):
        return {"role": "", "text": ""}


async def conversation_dialogue(
    db: Any, conversation_id: Any, limit: int = 40
) -> list[dict[str, str]]:
    """The latest `limit` USER/ASSISTANT bodies, oldest first."""
    if db is None or conversation_id is None:
        return []
    rows = await db.q().fetch(_DIALOGUE, conversation_id, max(1, int(limit)))
    return [_row_text(row) for row in reversed(list(rows or []))]


async def latest_dialogue(
    db: Any, conversation_ids: list[Any]
) -> dict[str, dict[str, str]]:
    """The last USER/ASSISTANT body of each conversation, keyed by conversation id."""
    ids = [item for item in conversation_ids if item is not None]
    if db is None or not ids:
        return {}
    rows = await db.q().fetch(_LATEST, ids)
    found: dict[str, dict[str, str]] = {}
    for row in rows or []:
        try:
            found[str(row["conversation_id"])] = _row_text(row)
        except (KeyError, IndexError, TypeError):
            continue
    return found
