"""The notify worker sends a Push-source notification only to Push devices and a Bot one to every device.

Runs on a migrated Postgres (BILLING_PG_URL) and skips elsewhere.
"""

import json
import os
from uuid import UUID, uuid4

import pytest

from app.workers.handlers.notify import make_notify

PUSH = "ExponentPushToken[push-app]"
BOT = "ExponentPushToken[bot-app]"


@pytest.fixture
async def pg():
    url = os.environ.get("BILLING_PG_URL")
    if not url:
        pytest.skip("BILLING_PG_URL not set")
    asyncpg = pytest.importorskip("asyncpg")

    async def init(conn):
        for kind in ("json", "jsonb"):
            await conn.set_type_codec(kind, encoder=json.dumps, decoder=json.loads, schema="pg_catalog")

    pool = await asyncpg.create_pool(url, min_size=1, max_size=2, init=init)
    uid = uuid4()
    await pool.execute(
        "INSERT INTO users (id, provider, provider_subject, display_name) VALUES ($1, 'email', $2, 'a')", uid, str(uid))
    for token, app in ((PUSH, "push"), (BOT, "push-bot")):
        await pool.execute(
            "INSERT INTO user_devices (user_id, token, platform, app) VALUES ($1, $2, 'ios', $3)", uid, token, app)
    try:
        yield pool, uid
    finally:
        await pool.execute("DELETE FROM notifications WHERE user_id = $1", uid)
        await pool.execute("DELETE FROM user_devices WHERE user_id = $1", uid)
        await pool.execute("DELETE FROM users WHERE id = $1", uid)
        await pool.close()


async def run(pool, uid: UUID, kind: str, **extra) -> tuple[list[str], str]:
    sent: list[str] = []

    async def push(messages, refused):
        sent.extend(m["to"] for m in messages)
        return len(messages)

    note = uuid4()
    payload = {"notificationId": str(note), "userId": str(uid), "kind": kind, "title": "t", "body": "",
               "target": {}, "createdAt": "2026-11-13T00:00:00.000Z", **extra}
    await make_notify(lambda: pool, push)(type("C", (), {"job": {"payload": payload}})())
    return sorted(sent), await pool.fetchval("SELECT source FROM notifications WHERE id = $1", note)


@pytest.mark.asyncio
async def test_push_notification_skips_push_bot_devices(pg):
    pool, uid = pg
    assert await run(pool, uid, "OFFER", source="push") == ([PUSH], "push")


@pytest.mark.asyncio
async def test_bot_notification_reaches_both_apps(pg):
    pool, uid = pg
    assert await run(pool, uid, "AI_DONE", source="bot") == ([BOT, PUSH], "bot")


@pytest.mark.asyncio
async def test_job_queued_before_the_source_field_falls_back_to_the_type(pg):
    pool, uid = pg
    assert await run(pool, uid, "AI_DONE") == ([BOT, PUSH], "bot")
    assert await run(pool, uid, "OFFER") == ([PUSH], "push")


@pytest.mark.asyncio
async def test_a_job_of_a_deleted_comment_makes_no_notification_and_no_push(pg):
    pool, uid = pg
    post, live, place = uuid4(), uuid4(), uuid4()
    await pool.execute(
        "INSERT INTO posts (id, user_id, category, title, body, image_keys, view_count, "
        "search_text, search_choseong, search_jamo) "
        "VALUES ($1, $2, 'dev', 't', 'b', '[]', 0, '', '', '')", post, uid)
    for comment, deleted in ((live, False), (place, True)):
        await pool.execute(
            "INSERT INTO post_comments (id, post_id, user_id, body, deleted_at) "
            "VALUES ($1, $2, $3, '', CASE WHEN $4 THEN now() END)", comment, post, uid, deleted)

    async def job(comment: UUID) -> tuple[list[str], str]:
        target = {"kind": "post", "id": str(post), "commentId": str(comment)}
        return await run(pool, uid, "COMMENT", target=target)

    assert await job(place) == ([], None)
    assert await job(uuid4()) == ([], None)
    assert await job(live) == ([PUSH], "push")
    older = {"kind": "post", "id": str(post)}
    assert await run(pool, uid, "COMMENT", target=older) == ([PUSH], "push")
    await pool.execute("DELETE FROM posts WHERE id = $1", post)
