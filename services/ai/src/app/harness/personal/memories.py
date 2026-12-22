from __future__ import annotations

import hashlib
import hmac
import os
import re
import unicodedata
from uuid import UUID, uuid4

from app.framework.log_event import MEMORY_SAVED, log_event
from app.harness.memory import SUMMARY_MAX, estimate_tokens
from app.harness.personal.memory_consent import is_on, switch_on

# What every personal turn reads, newest change first. The app shows up to 200
# (core GET /me/memories).
PROMPT_LIMIT = 30
# A user keeps at most this many active memories; the oldest is archived (not deleted) past it.
KEEP_LIMIT = 100
TEXT_MAX = 300
# 30 full lines are about 9,000 characters; the block gets no more room than the thread
# summary.
PROMPT_TOKENS = SUMMARY_MAX
# pg_trgm similarity from which a new fact rewrites an active memory instead of adding one.
SIMILAR = 0.8
# A Korean resident registration number (6 digits, dash optional, 7th digit 1-8).
_RRN = re.compile(r"(?<!\d)\d{6}\s*-?\s*[1-8]\d{6}(?!\d)")
# One-off schedule/status statements belong in calendar_events/applications, not long-term
# memory (O-41).
_SCHEDULE = re.compile(
    r"(?:\d{4}\s*[-./년]\s*\d{1,2}|\d{1,2}\s*월\s*\d{1,2}\s*일|\d{1,2}\s*일"
    r"|\d{1,2}\s*시(?!간)|\d{1,2}:\d{2}|오늘|내일|모레|글피|이번\s*주|다음\s*주"
    r"|[월화수목금토일]요일|면접|서류\s*전형|코딩\s*테스트|최종\s*전형|[123]\s*차"
    r"|합격|불합격|마감|발표)"
)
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

_LIST_PUBLIC = (
    "SELECT text FROM user_memories WHERE user_id = $1 AND archived_at IS NULL "
    "AND bot_id IS NULL AND {on} ORDER BY updated_at DESC, id LIMIT $2"
)
_LIST_SCOPED = (
    "SELECT text FROM user_memories WHERE user_id = $1 AND archived_at IS NULL "
    "AND (bot_id IS NULL OR bot_id = $2) AND {on} ORDER BY updated_at DESC, id LIMIT $3"
)
_SAME = (
    "SELECT id, archived_at FROM user_memories "
    "WHERE user_id = $1 AND bot_id IS NOT DISTINCT FROM $2 AND text = $3"
)
_ACTIVE = (
    "SELECT id, text, similarity(text, $3) AS sim FROM user_memories "
    "WHERE user_id = $1 AND archived_at IS NULL AND bot_id IS NOT DISTINCT FROM $2"
)
_TOUCH = "UPDATE user_memories SET archived_at = NULL, updated_at = now() WHERE id = $1"
_REWRITE = "UPDATE user_memories SET text = $2, updated_at = now() WHERE id = $1"
_INSERT = (
    "INSERT INTO user_memories (id, user_id, bot_id, text, kind, pinned, origin, "
    "source_job_id, source_conversation_id, source_exposure, model, source_message_id) "
    "VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, "
    "(SELECT id FROM messages WHERE id = $12))"
)
# Pinned facts and rules are never archived, and they stay inside the KEEP_LIMIT window.
_ARCHIVE = (
    "UPDATE user_memories SET archived_at = now() "
    "WHERE user_id = $1 AND archived_at IS NULL AND NOT pinned AND kind <> 'rule' "
    "AND id NOT IN ("
    "SELECT id FROM user_memories WHERE user_id = $1 AND archived_at IS NULL "
    "ORDER BY (pinned OR kind = 'rule') DESC, updated_at DESC, id LIMIT $2) "
    "RETURNING id, text"
)
MEMORY_OFF = {
    "saved": False,
    "status": "off",
    "reason": "MEMORY_OFF",
    "hint": "사용자가 메모리를 꺼 두었어요. 저장하지 않았다고 말하고, 마이에서 켤 수 있다고 알려 줘요.",
}
_EVENT = "INSERT INTO user_memory_events (user_id, memory_id, kind, text) VALUES ($1, $2, $3, $4)"
_TOMBSTONE = (
    "SELECT EXISTS (SELECT 1 FROM user_memory_tombstones "
    "WHERE user_id = $1 AND bot_id IS NOT DISTINCT FROM $2 AND norm_key = $3)"
)
_FORGET = (
    "DELETE FROM user_memories WHERE id = $1 AND user_id = $2 "
    "AND (bot_id IS NULL{bot}) RETURNING id, bot_id, text"
)
_FORGET_TOMBSTONE = (
    "INSERT INTO user_memory_tombstones (user_id, bot_id, norm_key) VALUES ($1, $2, $3)"
)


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


def tombstone_hash(uid: UUID, text: str) -> str | None:
    """What stays of a deleted memory: a keyed hash, the same as core-api routes/memories.ts. None without
    the key (local runs), so nothing is kept."""
    secret = os.environ.get("AI_SHARED_SECRET", "").strip()
    if not secret:
        return None
    return hmac.new(secret.encode(), f"memory:{uid}:{_key(text)}".encode(), hashlib.sha256).hexdigest()


def memory_bot_id(bot) -> UUID | None:
    """The scope a turn writes/reads: a company Bot's own memories, else public.

    The Push Bot is the user-level assistant, so its memories are public (bot_id NULL).
    """
    if not isinstance(bot, dict) or bot.get("kind") != "company":
        return None
    return _uid(bot.get("id"))


def _uid(user_id) -> UUID | None:
    try:
        return UUID(str(user_id))
    except (TypeError, ValueError):
        return None


async def memory_lines(db, user_id, bot_id=None) -> list[str]:
    """Automatic prompt memory: public facts plus the current Bot's own facts.

    Another company Bot's rows never enter here (D-02). Pass the effective bot id from
    ``memory_bot_id``; None means the Push/public scope.
    """
    uid = _uid(user_id)
    bid = _uid(bot_id)
    if db is None or uid is None:
        return []
    if bid is None:
        rows = await db.q().fetch(_LIST_PUBLIC.format(on=switch_on()), uid, PROMPT_LIMIT)
    else:
        rows = await db.q().fetch(_LIST_SCOPED.format(on=switch_on()), uid, bid, PROMPT_LIMIT)
    kept, used = [], 0
    for row in rows or []:
        text = str(row["text"])
        used += estimate_tokens(text) + 1
        if used > PROMPT_TOKENS:
            break
        kept.append(text)
    return kept


async def _blocked_tombstone(q, uid: UUID, bot_id: UUID | None, fact: str) -> bool:
    kept = tombstone_hash(uid, fact)
    return kept is not None and bool(await q.fetchval(_TOMBSTONE, uid, bot_id, kept))


async def _save(
    db,
    uid: UUID,
    bot_id: UUID | None,
    fact: str,
    *,
    kind: str,
    pinned: bool,
    origin: str,
    source_job_id: UUID | None,
    source_conversation_id: UUID | None,
    source_message_id: UUID | None,
    source_exposure: str | None,
    model: str | None,
) -> tuple[str, UUID, str]:
    q = db.q()
    if not await is_on(q, uid, " FOR SHARE"):
        return "off", uuid4(), fact
    if await _blocked_tombstone(q, uid, bot_id, fact):
        return "blocked_tombstone", uuid4(), fact
    same = await q.fetchrow(_SAME, uid, bot_id, fact)
    if same is not None:
        await q.execute(_TOUCH, same["id"])
        if same["archived_at"] is not None:
            await q.execute(_EVENT, uid, same["id"], "restored", fact)
        return "refreshed", same["id"], fact
    key = _key(fact)
    rows = await q.fetch(_ACTIVE, uid, bot_id, fact)
    match = next((r for r in rows if _key(str(r["text"])) == key), None)
    if match is None:
        close = [r for r in rows if float(r["sim"] or 0) >= SIMILAR]
        match = max(close, key=lambda r: float(r["sim"]), default=None)
    if match is not None:
        await q.execute(_REWRITE, match["id"], fact)
        await q.execute(_EVENT, uid, match["id"], "updated", fact)
        return "refreshed", match["id"], fact
    new_id = uuid4()
    await q.execute(
        _INSERT,
        new_id,
        uid,
        bot_id,
        fact,
        kind,
        pinned,
        origin,
        source_job_id,
        source_conversation_id,
        source_exposure,
        model,
        source_message_id,
    )
    await q.execute(_EVENT, uid, new_id, "added", fact)
    for row in await q.fetch(_ARCHIVE, uid, KEEP_LIMIT):
        await q.execute(_EVENT, uid, row["id"], "archived", str(row["text"]))
    return "added", new_id, fact


async def remember(
    db,
    user_id,
    text: str,
    *,
    bot_id=None,
    kind: str = "fact",
    pinned: bool = False,
    origin: str = "bot",
    source_job_id=None,
    source_conversation_id=None,
    source_message_id=None,
    source_exposure: str | None = None,
    model: str | None = None,
) -> dict:
    """Store one user-stated fact in the caller's Bot scope.

    Returns a status the tool can show: added, refreshed, off, blocked_tombstone,
    rejected_schedule, or truncated. Invalid/secret input keeps the historical shape.
    """
    uid = _uid(user_id)
    bid = _uid(bot_id)
    raw = " ".join(text.split())
    fact = raw[:TEXT_MAX]
    if db is None or uid is None or not fact:
        return {"saved": False}
    if _RRN.search(fact):
        return {"saved": False, "reason": "SENSITIVE"}
    if _SCHEDULE.search(fact):
        return {
            "saved": False,
            "status": "rejected_schedule",
            "reason": "SCHEDULE",
            "hint": "일정이나 전형 상태는 캘린더·지원 도구에 저장해요.",
        }
    if kind not in {"fact", "preference", "rule"}:
        kind = "fact"
    if origin not in {"user", "bot", "tidy"}:
        origin = "bot"
    status, memory_id, _ = await db.do(
        lambda: _save(
            db,
            uid,
            bid,
            fact,
            kind=kind,
            pinned=bool(pinned),
            origin=origin,
            source_job_id=_uid(source_job_id),
            source_conversation_id=_uid(source_conversation_id),
            source_message_id=_uid(source_message_id),
            source_exposure=(
                source_exposure if source_exposure in {"NONE", "THREAD", "RUN"} else None
            ),
            model=(str(model)[:200] if model else None),
        )
    )
    if status == "off":
        return MEMORY_OFF
    if status == "blocked_tombstone":
        return {"saved": False, "status": "blocked_tombstone", "reason": "TOMBSTONE"}
    log_event(MEMORY_SAVED, user_id=str(uid), count=1)
    saved = {"saved": True, "status": status, "memory_id": str(memory_id), "text": fact}
    if len(raw) > TEXT_MAX:
        saved["status"] = "truncated"
    return saved


def _row(row) -> dict:
    return {
        "id": str(row["id"]),
        "text": str(row["text"]),
        "bot_id": None if row["bot_id"] is None else str(row["bot_id"]),
        "kind": str(row["kind"]),
        "pinned": bool(row["pinned"]),
        "updated_at": str(row["updated_at"]),
    }


async def recall(
    db,
    user_id,
    *,
    bot_id=None,
    scope: str = "current",
    target_bot_id=None,
    query: str = "",
    memory_id=None,
    limit: int = 20,
) -> list[dict]:
    """Read memories for the recall tool. ``scope=current`` never sees another Bot.

    ``all_bots`` and ``bot`` are the explicit cross-Bot paths; the caller audits them.
    """
    uid = _uid(user_id)
    if db is None or uid is None:
        return []
    bid = _uid(bot_id)
    target = _uid(target_bot_id)
    params: list = [uid]
    where = ["user_id = $1", "archived_at IS NULL", switch_on()]
    if scope == "current":
        if bid is None:
            where.append("bot_id IS NULL")
        else:
            params.append(bid)
            where.append(f"(bot_id IS NULL OR bot_id = ${len(params)})")
    elif scope == "bot":
        if target is None:
            return []
        params.append(target)
        where.append(f"bot_id = ${len(params)}")
    elif scope != "all_bots":
        return []
    mid = _uid(memory_id)
    if mid is not None:
        params.append(mid)
        where.append(f"id = ${len(params)}")
    if query.strip():
        params.append(f"%{query.strip()}%")
        where.append(f"text ILIKE ${len(params)}")
    params.append(max(1, min(int(limit), 50)))
    sql = (
        "SELECT id, text, bot_id, kind, pinned, updated_at FROM user_memories WHERE "
        + " AND ".join(where)
        + f" ORDER BY updated_at DESC, id LIMIT ${len(params)}"
    )
    return [_row(row) for row in await db.q().fetch(sql, *params) or []]


async def forget(db, user_id, memory_id, *, bot_id=None) -> dict:
    """Delete one memory by id inside the current Bot scope and leave its keyed hash."""
    uid = _uid(user_id)
    mid = _uid(memory_id)
    bid = _uid(bot_id)
    if db is None or uid is None or mid is None:
        return {"forgotten": False}
    bot_clause = "" if bid is None else " OR bot_id = $3"
    params: list = [mid, uid] if bid is None else [mid, uid, bid]

    async def work():
        row = await db.q().fetchrow(_FORGET.format(bot=bot_clause), *params)
        if row is not None:
            kept = tombstone_hash(uid, str(row["text"]))
            if kept is not None:
                await db.q().execute(_FORGET_TOMBSTONE, uid, row["bot_id"], kept)
        return row

    row = await db.do(work)
    if row is None:
        return {"forgotten": False}
    return {"forgotten": True, "memory_id": str(row["id"])}
