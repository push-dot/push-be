"""D-02/M-21/O-28/O-37 on a migrated Postgres: Bot-scoped memory, explicit cross-Bot reads,
tombstones and pinned/rule archive protection."""

from __future__ import annotations

import os
from uuid import uuid4

import pytest

from app.harness.personal import memories
from app.harness.personal.tools import RecallMemoriesArgs, _recall_memories
from app.harness.tools import ToolContext

asyncpg = pytest.importorskip("asyncpg")
URL = os.environ.get("BILLING_PG_URL", "")
pytestmark = pytest.mark.skipif(not URL, reason="BILLING_PG_URL is not set")


class _ConnPool:
    """A pool facade over one connection, so the test's outer transaction sees every write."""

    def __init__(self, conn):
        self.conn = conn

    def acquire(self):
        conn = self.conn

        class _Ctx:
            async def __aenter__(self):
                return conn

            async def __aexit__(self, *exc):
                return False

        return _Ctx()

    async def fetch(self, *args):
        return await self.conn.fetch(*args)

    async def fetchrow(self, *args):
        return await self.conn.fetchrow(*args)

    async def fetchval(self, *args):
        return await self.conn.fetchval(*args)

    async def execute(self, *args):
        return await self.conn.execute(*args)


@pytest.fixture
async def db():
    from app.db import DB, _init_conn

    conn = await asyncpg.connect(URL)
    await _init_conn(conn)
    tx = conn.transaction()
    await tx.start()
    made: list = []
    try:
        yield DB(_ConnPool(conn)), made
    finally:
        await tx.rollback()
        await conn.close()


async def person(db, made):
    user = uuid4()
    made.append(user)
    await db.q().execute(
        "INSERT INTO users (id, provider, provider_subject, display_name) "
        "VALUES ($1, 'test', $2, 'memory')",
        user,
        str(user),
    )
    return user


async def company_bot(db, user, name="ACME"):
    bot = uuid4()
    await db.q().execute(
        "INSERT INTO bots (id, user_id, kind, company_name, display_name) "
        "VALUES ($1, $2, 'company', $3, $4)",
        bot,
        user,
        name,
        f"{name} Bot",
    )
    return bot


def ctx_for(db, user, bot):
    return ToolContext(
        user_id=str(user),
        company_id=None,
        conversation_id=str(uuid4()),
        job_id=str(uuid4()),
        tool_call_id="call-1",
        db=db,
        core=None,
        bot_id=str(bot),
        bot_kind="company",
    )


async def audit_rows(db, user):
    return await db.q().fetch(
        "SELECT event_code, target_id, arg_keys FROM bot_audit_events "
        "WHERE actor_user_id = $1 ORDER BY created_at, id",
        user,
    )


async def test_company_bot_memory_is_isolated_from_the_automatic_prompt(db):
    db, made = db
    user = await person(db, made)
    bot_a = await company_bot(db, user, "A")
    bot_b = await company_bot(db, user, "B")
    await memories.remember(db, user, "A 회사 연봉은 6천 이상", bot_id=bot_a)
    await memories.remember(db, user, "B 회사는 재택 복지가 좋아요", bot_id=bot_b)
    await memories.remember(db, user, "원격 근무를 원해요")  # public

    a_lines = await memories.memory_lines(db, user, bot_a)
    b_lines = await memories.memory_lines(db, user, bot_b)
    public_lines = await memories.memory_lines(db, user)

    assert "A 회사 연봉은 6천 이상" in a_lines
    assert "B 회사는 재택 복지가 좋아요" not in a_lines
    assert "B 회사는 재택 복지가 좋아요" in b_lines
    assert "A 회사 연봉은 6천 이상" not in b_lines
    assert public_lines == ["원격 근무를 원해요"]


async def test_cross_bot_read_needs_an_explicit_scope_and_writes_an_audit_row(db):
    db, made = db
    user = await person(db, made)
    bot_a = await company_bot(db, user, "A")
    bot_b = await company_bot(db, user, "B")
    await memories.remember(db, user, "A 회사에서 오퍼를 받았어요", bot_id=bot_a)

    current = await _recall_memories(ctx_for(db, user, bot_b), RecallMemoriesArgs())
    assert current["items"] == []
    assert await audit_rows(db, user) == []

    other = await _recall_memories(
        ctx_for(db, user, bot_b), RecallMemoriesArgs(scope="bot", target_bot_id=bot_a)
    )
    assert [item["text"] for item in other["items"]] == ["A 회사에서 오퍼를 받았어요"]
    assert 'source="cross_bot_memory"' in other["text"]

    rows = await audit_rows(db, user)
    assert len(rows) == 1
    assert rows[0]["event_code"] == "memory.cross_bot_read"
    assert rows[0]["target_id"] == str(bot_a)
    assert rows[0]["arg_keys"] == ["memory_id", "query", "scope", "target_bot_id"]


async def test_forget_blocks_re_adding_a_particle_variant_in_the_same_scope(db):
    db, made = db
    user = await person(db, made)
    bot_a = await company_bot(db, user, "A")
    saved = await memories.remember(db, user, "토스에서 일하고 싶어요.", bot_id=bot_a)
    assert saved["status"] == "added"

    gone = await memories.forget(db, user, saved["memory_id"], bot_id=bot_a)
    assert gone == {"forgotten": True, "memory_id": saved["memory_id"]}
    blocked = await memories.remember(db, user, "토스에서 일하고 싶어", bot_id=bot_a)
    assert blocked["status"] == "blocked_tombstone"
    assert (
        await db.q().fetchval(
            "SELECT count(*) FROM user_memories WHERE user_id = $1 AND bot_id = $2", user, bot_a
        )
        == 0
    )


async def test_another_bot_cannot_forget_or_read_a_memory_by_id(db):
    db, made = db
    user = await person(db, made)
    bot_a = await company_bot(db, user, "A")
    bot_b = await company_bot(db, user, "B")
    saved = await memories.remember(db, user, "A 전용 사실", bot_id=bot_a)

    assert await memories.forget(db, user, saved["memory_id"], bot_id=bot_b) == {"forgotten": False}
    current = await _recall_memories(
        ctx_for(db, user, bot_b), RecallMemoriesArgs(memory_id=saved["memory_id"])
    )
    assert current["items"] == []
    assert (
        await db.q().fetchval(
            "SELECT count(*) FROM user_memories WHERE id = $1", saved["memory_id"]
        )
        == 1
    )


async def test_pinned_and_rule_memories_are_never_archived_by_the_keep_limit(db):
    db, made = db
    user = await person(db, made)
    bot = await company_bot(db, user, "A")
    rule = await memories.remember(
        db, user, "이직 제안은 항상 나에게 먼저 물어봐", bot_id=bot, kind="rule", pinned=True
    )
    for i in range(memories.KEEP_LIMIT + 5):
        await memories.remember(db, user, f"사실 {i}번", bot_id=bot)
    row = await db.q().fetchrow(
        "SELECT archived_at, pinned, kind FROM user_memories WHERE id = $1", rule["memory_id"]
    )
    assert row["archived_at"] is None
    assert row["pinned"] is True and row["kind"] == "rule"
    active = await db.q().fetchval(
        "SELECT count(*) FROM user_memories WHERE user_id = $1 AND archived_at IS NULL", user
    )
    assert active == memories.KEEP_LIMIT


async def test_remember_reports_added_refreshed_truncated_and_schedule_status(db):
    db, made = db
    user = await person(db, made)
    bot = await company_bot(db, user, "A")

    added = await memories.remember(db, user, "토스에서 일하고 싶어요.", bot_id=bot)
    assert added["status"] == "added" and added["memory_id"]

    refreshed = await memories.remember(db, user, "토스에서 일하고 싶어", bot_id=bot)
    assert refreshed["status"] == "refreshed"
    assert refreshed["memory_id"] == added["memory_id"]

    long_text = "가" * (memories.TEXT_MAX + 40)
    truncated = await memories.remember(db, user, long_text, bot_id=bot)
    assert truncated["status"] == "truncated"
    assert len(truncated["text"]) == memories.TEXT_MAX

    before = await db.q().fetchval(
        "SELECT count(*) FROM user_memories WHERE user_id = $1", user)
    rejected = await memories.remember(db, user, "내일 2시 1차 면접이 있어요", bot_id=bot)
    assert rejected["status"] == "rejected_schedule"
    assert await db.q().fetchval(
        "SELECT count(*) FROM user_memories WHERE user_id = $1", user) == before
