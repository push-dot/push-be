from __future__ import annotations

from typing import TYPE_CHECKING, Any
from uuid import UUID, uuid4

from app.harness.personal.memories import MEMORY_OFF, _blocked_tombstone, _key, _uid, too_long
from app.harness.personal.memory_consent import is_on, switch_on

if TYPE_CHECKING:
    from app.db import DB

# Only titles are cheap enough for every turn; the body is read on demand (O-29).
TITLE_LIMIT = 20


def _scope(bot_id: UUID | None, params: list[Any], column: str = "bot_id") -> str:
    if bot_id is None:
        return f"{column} IS NULL"
    params.append(bot_id)
    return f"({column} IS NULL OR {column} = ${len(params)})"


async def topic_titles(db: DB | None, user_id: object, bot_id: object = None, limit: int = TITLE_LIMIT) -> list[dict[str, Any]]:
    """Titles for the prompt. The body is deliberately not selected."""
    uid = _uid(user_id)
    if db is None or uid is None:
        return []
    params: list[Any] = [uid]
    scope = _scope(_uid(bot_id), params)
    params.append(max(1, min(int(limit), 50)))
    rows = await db.q().fetch(
        f"SELECT slug, title FROM user_memory_topics WHERE user_id = $1 AND {scope} AND {switch_on()} "
        f"ORDER BY updated_at DESC, slug LIMIT ${len(params)}",
        *params,
    )
    return [{"slug": str(row["slug"]), "title": str(row["title"])} for row in rows or []]


async def read_topic(db: DB | None, user_id: object, slug: str, bot_id: object = None) -> dict[str, Any] | None:
    uid = _uid(user_id)
    if db is None or uid is None:
        return None
    params: list[Any] = [uid]
    scope = _scope(_uid(bot_id), params)
    params.append(slug)
    row = await db.q().fetchrow(
        f"SELECT slug, title, body FROM user_memory_topics "
        f"WHERE user_id = $1 AND {scope} AND {switch_on()} AND slug = ${len(params)}",
        *params,
    )
    if row is None:
        return None
    return {"slug": str(row["slug"]), "title": str(row["title"]), "body": str(row["body"])}


async def upsert_topic(
    db: DB | None,
    user_id: object,
    slug: str,
    title: str,
    body: str,
    *,
    bot_id: object = None,
    conversation_id: object = None,
    tool: object = None,
) -> dict[str, Any]:
    uid = _uid(user_id)
    bid = _uid(bot_id)
    if db is None or uid is None:
        return {"saved": False}
    refused = too_long("topic_title", title) or too_long("topic_body", body)
    if refused:
        return refused
    if not await is_on(db.q(), uid):
        return MEMORY_OFF
    key = _key(title)
    blocked = []
    for raw in body.splitlines():
        line = raw.strip()
        if line.startswith(("- ", "* ")):
            line = line[2:].strip()
        if line and await _blocked_tombstone(db.q(), uid, bid, line):
            blocked.append(line)
    if blocked:
        return {"saved": False, "reason": "TOMBSTONE", "lines": blocked}
    existing = await db.q().fetchrow(
        "SELECT slug FROM user_memory_topics WHERE user_id = $1 "
        "AND COALESCE(bot_id, '00000000-0000-0000-0000-000000000000'::uuid) "
        "= COALESCE($2::uuid, '00000000-0000-0000-0000-000000000000'::uuid) "
        "AND norm_key = $3 LIMIT 1",
        uid,
        bid,
        key,
    )
    if existing is not None:
        slug = str(existing["slug"])
    topic_id = uuid4()
    row = await db.q().fetchrow(
        "INSERT INTO user_memory_topics "
        "(id, user_id, bot_id, slug, title, body, norm_key, source_conversation_id, source_tool) "
        "VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) "
        "ON CONFLICT (user_id, COALESCE(bot_id, "
        "'00000000-0000-0000-0000-000000000000'::uuid), slug) "
        "DO UPDATE SET title = EXCLUDED.title, body = EXCLUDED.body, "
        "norm_key = EXCLUDED.norm_key, "
        "source_conversation_id = EXCLUDED.source_conversation_id, "
        "source_tool = EXCLUDED.source_tool, updated_at = now() "
        "RETURNING id, slug, title, updated_at",
        topic_id,
        uid,
        bid,
        slug,
        title,
        body,
        key,
        _uid(conversation_id),
        tool,
    )
    return {
        "saved": True,
        "topic_id": str(row["id"]),
        "slug": str(row["slug"]),
        "title": str(row["title"]),
    }


async def recent_outcomes(db: DB | None, user_id: object, limit: int = 10) -> list[dict[str, Any]]:
    """The applications timeline, read directly instead of copied into a journal (O-31)."""
    uid = _uid(user_id)
    if db is None or uid is None:
        return []
    rows = await db.q().fetch(
        "SELECT e.id, e.type, e.payload, e.created_at, a.company, a.title, a.stage "
        "FROM application_events e "
        "JOIN applications a ON a.id = e.application_id AND a.user_id = e.user_id "
        "WHERE e.user_id = $1 ORDER BY e.created_at DESC, e.id DESC LIMIT $2",
        uid,
        max(1, min(int(limit), 50)),
    )
    return [
        {
            "id": str(row["id"]),
            "type": str(row["type"]),
            "payload": row["payload"],
            "company": str(row["company"]),
            "title": str(row["title"]),
            "stage": str(row["stage"]),
            "created_at": str(row["created_at"]),
        }
        for row in rows or []
    ]
