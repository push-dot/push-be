"""The remember tool on a migrated Postgres (BILLING_PG_URL): archive, merge, log."""

from __future__ import annotations

import os
from uuid import uuid4

import pytest

from app.harness.personal import memories

asyncpg = pytest.importorskip("asyncpg")
URL = os.environ.get("BILLING_PG_URL", "")
pytestmark = pytest.mark.skipif(not URL, reason="BILLING_PG_URL is not set")


@pytest.fixture
async def db():
    from app.db import DB, _init_conn

    pool = await asyncpg.create_pool(URL, init=_init_conn, min_size=0, max_size=2)
    made: list = []
    try:
        yield DB(pool), made
    finally:
        await pool.execute("DELETE FROM users WHERE id = ANY($1::uuid[])", made)
        await pool.close()


async def person(db, made):
    user = uuid4()
    made.append(user)
    await db.q().execute(
        "INSERT INTO users (id, provider, provider_subject, display_name) "
        "VALUES ($1, 'test', $2, 'memory')",
        user,
        str(user),
    )
    await db.q().execute(
        "INSERT INTO user_consents (user_id, conversation_memory, ai_transfer_version, ai_transfer_at) "
        "VALUES ($1, true, '1.0', now())", user
    )
    return user


async def events(db, user):
    rows = await db.q().fetch(
        "SELECT kind FROM user_memory_events WHERE user_id = $1 ORDER BY id", user
    )
    return [row["kind"] for row in rows]


async def test_the_101st_memory_archives_the_oldest_instead_of_deleting(db):
    db, made = db
    user = await person(db, made)
    for i in range(memories.KEEP_LIMIT + 1):
        await memories.remember(db, user, f"사실 {i}번")
    total = await db.q().fetchval("SELECT count(*) FROM user_memories WHERE user_id = $1", user)
    active = await db.q().fetchval(
        "SELECT count(*) FROM user_memories WHERE user_id = $1 AND archived_at IS NULL", user
    )
    archived = await db.q().fetch(
        "SELECT text FROM user_memories WHERE user_id = $1 AND archived_at IS NOT NULL", user
    )
    assert total == 101 and active == 100
    assert [row["text"] for row in archived] == ["사실 0번"]
    assert "사실 0번" not in await memories.memory_lines(db, user)


async def test_two_ways_of_saying_the_same_thing_keep_one_row(db):
    db, made = db
    user = await person(db, made)
    await memories.remember(db, user, "토스에서 일하고 싶어요.")
    await memories.remember(db, user, "토스에서 일하고 싶어")
    rows = await db.q().fetch("SELECT text FROM user_memories WHERE user_id = $1", user)
    assert [row["text"] for row in rows] == ["토스에서 일하고 싶어"]


async def test_events_match_the_changes(db):
    db, made = db
    user = await person(db, made)
    await memories.remember(db, user, "원격 근무를 원해요")
    await memories.remember(db, user, "연봉은 6천 이상")
    await memories.remember(db, user, "원격 근무를 원해")
    await memories.remember(db, user, "원격 근무를 원해")
    assert await events(db, user) == ["added", "added", "updated"]


async def test_archived_memory_said_again_is_restored(db):
    db, made = db
    user = await person(db, made)
    await memories.remember(db, user, "연봉은 6천 이상")
    await db.q().execute("UPDATE user_memories SET archived_at = now() WHERE user_id = $1", user)
    await memories.remember(db, user, "연봉은 6천 이상")
    active = await db.q().fetchval(
        "SELECT count(*) FROM user_memories WHERE user_id = $1 AND archived_at IS NULL", user
    )
    assert active == 1
    assert (await events(db, user)).count("restored") == 1
