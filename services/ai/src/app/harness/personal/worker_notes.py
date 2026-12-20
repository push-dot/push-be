from __future__ import annotations

from uuid import uuid4

from app.harness.personal.memories import _uid


async def append_worker_note(
    db,
    user_id,
    text: str,
    *,
    bot_id=None,
    job_id=None,
    conversation_id=None,
) -> str | None:
    """Append one worker/subagent note. There is no update path (M-16)."""
    uid = _uid(user_id)
    note = " ".join(str(text).split())[:4000]
    if db is None or uid is None or not note:
        return None
    note_id = uuid4()
    await db.q().execute(
        "INSERT INTO bot_worker_notes (id, user_id, bot_id, job_id, conversation_id, note) "
        "VALUES ($1, $2, $3, $4, $5, $6)",
        note_id,
        uid,
        _uid(bot_id),
        _uid(job_id),
        _uid(conversation_id),
        note,
    )
    return str(note_id)


async def list_worker_notes(db, user_id, *, bot_id=None, limit: int = 50) -> list[dict]:
    uid = _uid(user_id)
    if db is None or uid is None:
        return []
    bid = _uid(bot_id)
    params: list = [uid]
    if bid is None:
        scope = "bot_id IS NULL"
    else:
        params.append(bid)
        scope = f"(bot_id IS NULL OR bot_id = ${len(params)})"
    params.append(max(1, min(int(limit), 200)))
    rows = await db.q().fetch(
        f"SELECT id, bot_id, job_id, note, created_at FROM bot_worker_notes "
        f"WHERE user_id = $1 AND {scope} ORDER BY created_at DESC, id LIMIT ${len(params)}",
        *params,
    )
    return [
        {
            "id": str(row["id"]),
            "bot_id": None if row["bot_id"] is None else str(row["bot_id"]),
            "job_id": None if row["job_id"] is None else str(row["job_id"]),
            "note": str(row["note"]),
            "created_at": str(row["created_at"]),
        }
        for row in rows or []
    ]
