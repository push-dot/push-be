"""Whose memory a read, a save or a delete touches: two people and two Bot scopes hold the same kind of rows, and the
others' rows stay as they were. Real Postgres (BILLING_PG_URL)."""

from __future__ import annotations

import os
from uuid import UUID, uuid4

import pytest

from app.harness.personal import memories

asyncpg = pytest.importorskip("asyncpg")
URL = os.environ.get("BILLING_PG_URL", "")
pytestmark = pytest.mark.skipif(not URL, reason="BILLING_PG_URL is not set")

FACT = "커피는 아침에 한 잔만 마셔요"
CLOSE = "커피는 아침에 한 잔만 마셔"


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
        "INSERT INTO users (id, provider, provider_subject, display_name) VALUES ($1, 'test', $2, 'memory')",
        user, str(user))
    await db.q().execute(
        "INSERT INTO user_consents (user_id, conversation_memory, ai_transfer_version, ai_transfer_at) "
        "VALUES ($1, true, '1.0', now())", user)
    return user


async def bot_of(db, user):
    bot = uuid4()
    await db.q().execute("INSERT INTO bots (id, user_id, kind, display_name, company_name) VALUES ($1, $2, 'company', 'b', $3)",
                        bot, user, str(bot))
    return bot


async def kept(db, user, text, *, bot=None, kind="fact", pinned=False, archived=False, age="1 day"):
    mid = uuid4()
    await db.q().execute(
        "INSERT INTO user_memories (id, user_id, bot_id, text, kind, pinned, origin, updated_at, archived_at) "
        f"VALUES ($1, $2, $3, $4, $5, $6, 'bot', now() - interval '{age}', CASE WHEN $7 THEN now() END)",
        mid, user, bot, text, kind, pinned, archived)
    return mid


async def rows_of(db, user):
    return {tuple(r.values()) for r in await db.q().fetch(
        "SELECT id, text, updated_at, archived_at FROM user_memories WHERE user_id = $1", user)}


async def test_reads_hold_the_persons_own_live_memories_only(db):
    db, made = db
    mine, theirs = await person(db, made), await person(db, made)
    bot, their_bot = await bot_of(db, mine), await bot_of(db, theirs)
    await kept(db, mine, "mine")
    await kept(db, mine, "mine bot", bot=bot)
    await kept(db, mine, "mine old", archived=True)
    await kept(db, theirs, "theirs")
    await kept(db, theirs, "theirs bot", bot=their_bot)

    assert await memories.memory_lines(db, mine) == ["mine"]
    assert sorted(await memories.memory_lines(db, mine, bot)) == ["mine", "mine bot"]
    assert [m["text"] for m in await memories.recall(db, mine)] == ["mine"]
    assert sorted(m["text"] for m in await memories.recall(db, mine, scope="all_bots")) == ["mine", "mine bot"]


@pytest.mark.parametrize("fact", [FACT, CLOSE])
async def test_a_save_never_rewrites_another_persons_or_another_scopes_memory(db, fact):
    db, made = db
    mine, theirs = await person(db, made), await person(db, made)
    bot = await bot_of(db, mine)
    await kept(db, theirs, FACT)
    await kept(db, mine, FACT, bot=bot)
    before = await rows_of(db, theirs)
    scoped = {r for r in await rows_of(db, mine)}

    saved = await memories.remember(db, mine, fact)

    assert saved["status"] == "added"
    assert await rows_of(db, theirs) == before
    assert scoped <= await rows_of(db, mine)


async def test_archiving_takes_only_the_savers_oldest_plain_memories(db, monkeypatch):
    db, made = db
    mine, theirs = await person(db, made), await person(db, made)
    await kept(db, theirs, "theirs old", age="9 days")
    await kept(db, theirs, "theirs new", age="1 hour")
    for name, kind, pinned in (("rule", "rule", False), ("decision", "decision", False), ("pinned", "fact", True),
                               ("plain", "fact", False)):
        await kept(db, mine, name, kind=kind, pinned=pinned, age="5 days")
    before = await rows_of(db, theirs)
    monkeypatch.setattr(memories, "KEEP_LIMIT", 1)

    await memories.remember(db, mine, "새로 말한 사실")

    live = {r["text"] for r in await db.q().fetch(
        "SELECT text FROM user_memories WHERE user_id = $1 AND archived_at IS NULL", mine)}
    assert live == {"rule", "decision", "pinned"} | ({"새로 말한 사실"} & live)
    assert "plain" not in live
    assert await rows_of(db, theirs) == before


async def test_another_persons_newer_memories_do_not_push_the_new_one_out(db, monkeypatch):
    db, made = db
    mine, theirs = await person(db, made), await person(db, made)
    await kept(db, theirs, "theirs", age="-1 hour")
    monkeypatch.setattr(memories, "KEEP_LIMIT", 1)

    saved = await memories.remember(db, mine, FACT)

    assert await db.q().fetchval("SELECT archived_at IS NULL FROM user_memories WHERE id = $1", UUID(saved["memory_id"]))


async def test_a_pinned_memory_outside_the_window_is_not_archived(db, monkeypatch):
    db, made = db
    mine = await person(db, made)
    await kept(db, mine, "rule", kind="rule", age="1 hour")
    pinned = await kept(db, mine, "pinned", pinned=True, age="5 days")
    monkeypatch.setattr(memories, "KEEP_LIMIT", 1)

    await memories.remember(db, mine, FACT)

    assert await db.q().fetchval("SELECT archived_at IS NULL FROM user_memories WHERE id = $1", pinned)


async def test_a_memory_forgotten_in_one_scope_can_be_saved_in_another(db, monkeypatch):
    db, made = db
    monkeypatch.setenv("AI_SHARED_SECRET", "test-secret")
    mine = await person(db, made)
    bot = await bot_of(db, mine)
    mid = await kept(db, mine, FACT, bot=bot)
    assert (await memories.forget(db, mine, mid, bot_id=bot))["forgotten"]

    assert (await memories.remember(db, mine, FACT))["status"] == "added"


async def test_nobody_forgets_another_persons_memory(db):
    db, made = db
    mine, theirs = await person(db, made), await person(db, made)
    mid = await kept(db, theirs, FACT)

    assert await memories.forget(db, mine, mid) == {"forgotten": False}
    assert len(await rows_of(db, theirs)) == 1


async def test_a_card_that_showed_another_text_deletes_nothing(db):
    db, made = db
    mine = await person(db, made)
    mid = await kept(db, mine, FACT)
    card = uuid4()
    await db.q().execute(
        "INSERT INTO approvals (id, user_id, kind, target_id, payload_hash, status, tool_args) "
        "VALUES ($1, $2, 'TOOL_ACTION', $3, 'h', 'APPROVED', $4::jsonb)",
        card, mine, mid, {"memory_hash": memories.memory_hash(str(card), "다른 글")})

    result = await memories.forget(db, mine, mid, card_id=str(card))

    assert result["reason"] == "CHANGED"
    assert len(await rows_of(db, mine)) == 1
