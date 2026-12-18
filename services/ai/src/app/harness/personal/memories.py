from __future__ import annotations

import re
import unicodedata
from uuid import UUID, uuid4

from app.framework.log_event import MEMORY_SAVED, log_event
from app.harness.memory import SUMMARY_MAX, estimate_tokens

# What every personal turn reads, newest change first. The app shows up to 200 (core GET /me/memories).
PROMPT_LIMIT = 30
# A user keeps at most this many active memories; the oldest is archived (not deleted) past it.
KEEP_LIMIT = 100
TEXT_MAX = 300
# 30 full lines are about 9,000 characters; the block gets no more room than the thread summary.
PROMPT_TOKENS = SUMMARY_MAX
# pg_trgm similarity from which a new fact rewrites an active memory instead of adding one.
SIMILAR = 0.8
# A Korean resident registration number (6 digits, dash optional, 7th digit 1-8).
_RRN = re.compile(r"(?<!\d)\d{6}\s*-?\s*[1-8]\d{6}(?!\d)")
_PARTICLES = (
    "에서는",
    "에서",
    "으로",
    "에게",
    "한테",
    "은",
    "는",
    "이",
    "가",
    "을",
    "를",
    "에",
    "도",
    "로",
    "요",
)

_LIST = (
    "SELECT text FROM user_memories WHERE user_id = $1 AND archived_at IS NULL "
    "ORDER BY updated_at DESC, id LIMIT $2"
)
_SAME = "SELECT id, archived_at FROM user_memories WHERE user_id = $1 AND text = $2"
_ACTIVE = (
    "SELECT id, text, similarity(text, $2) AS sim FROM user_memories "
    "WHERE user_id = $1 AND archived_at IS NULL"
)
_TOUCH = "UPDATE user_memories SET archived_at = NULL, updated_at = now() WHERE id = $1"
_REWRITE = "UPDATE user_memories SET text = $2, updated_at = now() WHERE id = $1"
_INSERT = "INSERT INTO user_memories (id, user_id, text) VALUES ($1, $2, $3)"
_ARCHIVE = (
    "UPDATE user_memories SET archived_at = now() "
    "WHERE user_id = $1 AND archived_at IS NULL AND id NOT IN ("
    "SELECT id FROM user_memories WHERE user_id = $1 AND archived_at IS NULL "
    "ORDER BY updated_at DESC, id LIMIT $2) RETURNING id, text"
)
_EVENT = "INSERT INTO user_memory_events (user_id, memory_id, kind, text) VALUES ($1, $2, $3, $4)"


def _key(text: str) -> str:
    """Same meaning, same key.

    Width, case, spacing, punctuation and a trailing particle do not count."""
    words = re.sub(r"[\W_]+", " ", unicodedata.normalize("NFKC", text).lower()).split()
    out = []
    for word in words:
        for particle in _PARTICLES:
            if word.endswith(particle) and len(word) > len(particle) + 1:
                word = word[: -len(particle)]
                break
        out.append(word)
    return "".join(out)


def _uid(user_id) -> UUID | None:
    try:
        return UUID(str(user_id))
    except (TypeError, ValueError):
        return None


async def memory_lines(db, user_id) -> list[str]:
    uid = _uid(user_id)
    if db is None or uid is None:
        return []
    rows = await db.q().fetch(_LIST, uid, PROMPT_LIMIT)
    kept, used = [], 0
    for row in rows or []:
        text = str(row["text"])
        used += estimate_tokens(text) + 1
        if used > PROMPT_TOKENS:
            break
        kept.append(text)
    return kept


async def _save(db, uid: UUID, fact: str) -> None:
    q = db.q()
    same = await q.fetchrow(_SAME, uid, fact)
    if same is not None:
        await q.execute(_TOUCH, same["id"])
        if same["archived_at"] is not None:
            await q.execute(_EVENT, uid, same["id"], "restored", fact)
    else:
        key = _key(fact)
        rows = await q.fetch(_ACTIVE, uid, fact)
        match = next((r for r in rows if _key(str(r["text"])) == key), None)
        if match is None:
            close = [r for r in rows if float(r["sim"] or 0) >= SIMILAR]
            match = max(close, key=lambda r: float(r["sim"]), default=None)
        if match is not None:
            await q.execute(_REWRITE, match["id"], fact)
            await q.execute(_EVENT, uid, match["id"], "updated", fact)
        else:
            new_id = uuid4()
            await q.execute(_INSERT, new_id, uid, fact)
            await q.execute(_EVENT, uid, new_id, "added", fact)
    for row in await q.fetch(_ARCHIVE, uid, KEEP_LIMIT):
        await q.execute(_EVENT, uid, row["id"], "archived", str(row["text"]))


async def remember(db, user_id, text: str) -> dict:
    uid = _uid(user_id)
    fact = " ".join(text.split())[:TEXT_MAX]
    if db is None or uid is None or not fact:
        return {"saved": False}
    if _RRN.search(fact):
        return {"saved": False, "reason": "SENSITIVE"}
    await db.do(lambda: _save(db, uid, fact))
    log_event(MEMORY_SAVED, user_id=str(uid), count=1)
    return {"saved": True, "text": fact}
