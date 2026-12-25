"""D-02/M-21/O-28/O-37 on a migrated Postgres: Bot-scoped memory, explicit cross-Bot reads,
tombstones and pinned/rule archive protection."""

from __future__ import annotations

import os
from uuid import UUID, uuid4

import pytest

from app.harness.personal import memories
from app.harness.personal.memory_consent import switch_note, switch_state
from app.harness.personal.memory_tools import _recall_memories
from app.harness.personal.tool_args import RecallMemoriesArgs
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
    await db.q().execute(
        "INSERT INTO user_consents (user_id, conversation_memory, ai_transfer_version, ai_transfer_at) "
        "VALUES ($1, true, '1.0', now())", user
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


async def test_forget_blocks_re_adding_a_particle_variant_in_the_same_scope(db, monkeypatch):
    monkeypatch.setenv("AI_SHARED_SECRET", "test-key")
    db, made = db
    user = await person(db, made)
    bot_a = await company_bot(db, user, "A")
    saved = await memories.remember(db, user, "토스에서 일하고 싶어요.", bot_id=bot_a)
    assert saved["status"] == "added"

    gone = await memories.forget(db, user, saved["memory_id"], bot_id=bot_a)
    assert gone == {"forgotten": True, "memory_id": saved["memory_id"]}
    left = await db.q().fetchrow("SELECT norm_key, text FROM user_memory_tombstones WHERE user_id = $1", user)
    assert left["text"] is None and len(left["norm_key"]) == 64 and "토스" not in left["norm_key"]
    blocked = await memories.remember(db, user, "토스에서 일하고 싶어", bot_id=bot_a)
    assert blocked["status"] == "blocked_tombstone"
    assert (
        await db.q().fetchval(
            "SELECT count(*) FROM user_memories WHERE user_id = $1 AND bot_id = $2", user, bot_a
        )
        == 0
    )


async def switch(db, user, on, version="1.0"):
    await db.q().execute(
        "UPDATE user_consents SET conversation_memory = $2, conversation_memory_version = $3 WHERE user_id = $1",
        user, on, version)


async def test_with_the_switch_off_nothing_is_saved_or_read_and_the_saved_ones_stay(db):
    from app.harness.personal.memory_topics import read_topic, topic_titles, upsert_topic

    db, made = db
    user = await person(db, made)
    bot = await company_bot(db, user, "A")
    kept = await memories.remember(db, user, "원격 근무를 원해요")
    assert (await upsert_topic(db, user, "job", "이직", "본문"))["saved"] is True
    await switch(db, user, False)

    off = await memories.remember(db, user, "연봉은 6천 이상")
    assert (off["saved"], off["reason"]) == (False, "MEMORY_OFF")
    assert (await upsert_topic(db, user, "pay", "연봉", "본문"))["reason"] == "MEMORY_OFF"
    assert await memories.memory_lines(db, user) == []
    assert await memories.memory_lines(db, user, bot) == []
    for scope in ("current", "all_bots"):
        assert await memories.recall(db, user, scope=scope) == []
    assert await topic_titles(db, user) == []
    assert await read_topic(db, user, "job") is None
    assert await db.q().fetchval("SELECT count(*) FROM user_memories WHERE user_id = $1", user) == 1

    await switch(db, user, True)
    assert await memories.memory_lines(db, user) == ["원격 근무를 원해요"]
    await switch(db, user, False)
    assert (await memories.forget(db, user, kept["memory_id"]))["forgotten"] is True


async def test_only_the_new_wording_counts_once_it_is_required(db, monkeypatch):
    db, made = db
    user = await person(db, made)
    await memories.remember(db, user, "원격 근무를 원해요")
    monkeypatch.setenv("MEMORY_CONSENT_2_REQUIRED", "true")
    await switch(db, user, True, "1.1")
    assert await memories.memory_lines(db, user) == []
    assert (await memories.remember(db, user, "연봉은 6천 이상"))["reason"] == "MEMORY_OFF"
    assert "꺼져 있어요" in switch_note(await switch_state(db, user))
    await switch(db, user, True, "2.0")
    assert await memories.memory_lines(db, user) == ["원격 근무를 원해요"]
    assert "켜져 있어요" in switch_note(await switch_state(db, str(user)))
    assert switch_note(await switch_state(None, user)) is None


def test_the_hash_of_a_deleted_memory_is_the_same_in_core(monkeypatch):
    # The same vector is in services/core-api/test/memory-bot-scope-pg.test.ts.
    monkeypatch.setenv("AI_SHARED_SECRET", "test-key")
    uid = UUID("00000000-0000-4000-8000-000000000009")
    assert memories.tombstone_hash(uid, "토스에서 일하고 싶어요.") == "8c9ebe7b4ce4e61c0a756b6e19189a9fddf4675bf9090a2884d283e0336b12c9"
    monkeypatch.delenv("AI_SHARED_SECRET")
    assert memories.tombstone_hash(uid, "토스") is None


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


async def test_decision_kind_is_accepted_and_never_archived_by_the_keep_limit(db):
    db, made = db
    user = await person(db, made)
    bot = await company_bot(db, user, "A")
    decision = await memories.remember(
        db, user, "퇴사 시기는 내가 정해", bot_id=bot, kind="decision"
    )
    assert decision["saved"] is True
    row = await db.q().fetchrow(
        "SELECT kind, archived_at FROM user_memories WHERE id = $1", decision["memory_id"]
    )
    assert row["kind"] == "decision" and row["archived_at"] is None

    for i in range(memories.KEEP_LIMIT + 5):
        await memories.remember(db, user, f"결정과 무관한 사실 {i}번", bot_id=bot)
    row = await db.q().fetchrow(
        "SELECT archived_at FROM user_memories WHERE id = $1", decision["memory_id"]
    )
    assert row["archived_at"] is None


async def test_remember_reports_added_refreshed_too_long_and_schedule_status(db):
    db, made = db
    user = await person(db, made)
    bot = await company_bot(db, user, "A")

    added = await memories.remember(db, user, "토스에서 일하고 싶어요.", bot_id=bot)
    assert added["status"] == "added" and added["memory_id"]

    refreshed = await memories.remember(db, user, "토스에서 일하고 싶어", bot_id=bot)
    assert refreshed["status"] == "refreshed"
    assert refreshed["memory_id"] == added["memory_id"]

    before = await db.q().fetchval("SELECT count(*) FROM user_memories WHERE user_id = $1", user)
    long_text = "가" * (memories.TEXT_MAX + 40)
    too_long = await memories.remember(db, user, long_text, bot_id=bot)
    assert too_long["status"] == "too_long"
    assert too_long["reason"] == "TOO_LONG"
    assert too_long["limit"] == memories.TEXT_MAX
    assert too_long["length"] == len(long_text)
    assert (
        await db.q().fetchval("SELECT count(*) FROM user_memories WHERE user_id = $1", user)
        == before
    )

    before = await db.q().fetchval("SELECT count(*) FROM user_memories WHERE user_id = $1", user)
    rejected = await memories.remember(db, user, "내일 2시 1차 면접이 있어요", bot_id=bot)
    assert rejected["status"] == "rejected_schedule"
    assert (
        await db.q().fetchval("SELECT count(*) FROM user_memories WHERE user_id = $1", user)
        == before
    )


async def test_topic_titles_omit_the_body_and_are_scoped_like_memory(db):
    from app.harness.personal import memory_topics

    db, made = db
    user = await person(db, made)
    bot_a = await company_bot(db, user, "A")
    bot_b = await company_bot(db, user, "B")
    saved = await memory_topics.upsert_topic(
        db, user, "career", "이직 조건", "본문은 길고 자세해요", bot_id=bot_a
    )
    assert saved["saved"] is True

    assert await memory_topics.topic_titles(db, user, bot_a) == [
        {"slug": "career", "title": "이직 조건"}
    ]
    assert await memory_topics.topic_titles(db, user, bot_b) == []
    assert await memory_topics.read_topic(db, user, "career", bot_b) is None
    assert await memory_topics.read_topic(db, user, "career", bot_a) == {
        "slug": "career",
        "title": "이직 조건",
        "body": "본문은 길고 자세해요",
    }
    # Same slug in another Bot scope is a different row, and an edit stays in its scope.
    await memory_topics.upsert_topic(db, user, "career", "B 조건", "B 본문", bot_id=bot_b)
    assert await memory_topics.read_topic(db, user, "career", bot_a) == {
        "slug": "career",
        "title": "이직 조건",
        "body": "본문은 길고 자세해요",
    }
    assert await memory_topics.read_topic(db, user, "career", bot_b) == {
        "slug": "career",
        "title": "B 조건",
        "body": "B 본문",
    }


async def test_topics_merge_particle_only_titles_keep_source_and_refuse_forgotten_facts(db, monkeypatch):
    from app.harness.personal import memory_topics

    monkeypatch.setenv("AI_SHARED_SECRET", "test-key")

    db, made = db
    user = await person(db, made)
    bot = await company_bot(db, user, "A")
    conversation = uuid4()

    first = await memory_topics.upsert_topic(
        db, user, "career", "이직 준비", "첫 본문", bot_id=bot,
        conversation_id=conversation, tool="write_memory_topic",
    )
    assert first["saved"] is True
    second = await memory_topics.upsert_topic(
        db, user, "career-2", "이직 준비는", "둘째 본문", bot_id=bot,
        conversation_id=conversation, tool="write_memory_topic",
    )
    assert second["saved"] is True
    assert second["slug"] == "career"

    rows = await db.q().fetch(
        "SELECT slug, title, body, norm_key, source_conversation_id, source_tool "
        "FROM user_memory_topics WHERE user_id = $1",
        user,
    )
    assert len(rows) == 1
    assert rows[0]["slug"] == "career"
    assert rows[0]["title"] == "이직 준비는"
    assert rows[0]["body"] == "둘째 본문"
    assert rows[0]["norm_key"] == "이직준비"
    assert rows[0]["source_conversation_id"] == conversation
    assert rows[0]["source_tool"] == "write_memory_topic"

    saved = await memories.remember(db, user, "토스에서 일하고 싶어요.", bot_id=bot)
    assert saved["status"] == "added"
    gone = await memories.forget(db, user, saved["memory_id"], bot_id=bot)
    assert gone["forgotten"] is True
    blocked = await memory_topics.upsert_topic(
        db, user, "career", "이직 준비", "- 토스에서 일하고 싶어\n* 다른 사실", bot_id=bot,
        conversation_id=conversation, tool="write_memory_topic",
    )
    assert blocked == {
        "saved": False,
        "reason": "TOMBSTONE",
        "lines": ["토스에서 일하고 싶어"],
    }
    after = await db.q().fetch(
        "SELECT slug, title, body FROM user_memory_topics WHERE user_id = $1", user
    )
    assert len(after) == 1
    assert after[0]["body"] == "둘째 본문"


async def test_recent_outcomes_reads_the_application_timeline_directly(db):
    from app.harness.personal.memory_topics import recent_outcomes

    db, made = db
    user = await person(db, made)
    job = uuid4()
    application = uuid4()
    await db.q().execute(
        "INSERT INTO jobs (id, user_id, company, title, source_kind, source_text) "
        "VALUES ($1, $2, '토스', '백엔드', 'MANUAL', '')",
        job,
        user,
    )
    await db.q().execute(
        "INSERT INTO applications (id, user_id, job_id, company, title, stage) "
        "VALUES ($1, $2, $3, '토스', '백엔드', 'APPLIED')",
        application,
        user,
        job,
    )
    await db.q().execute(
        "INSERT INTO application_events (id, user_id, application_id, type, payload, created_at) "
        "VALUES ($1, $2, $3, 'STAGE_CHANGED', $4, '2026-11-20T01:00:00Z')",
        uuid4(),
        user,
        application,
        {"to": "APPLIED"},
    )
    first = await recent_outcomes(db, user)
    assert [item["type"] for item in first] == ["STAGE_CHANGED"]
    assert first[0]["company"] == "토스" and first[0]["stage"] == "APPLIED"

    await db.q().execute(
        "UPDATE applications SET stage = 'INTERVIEW', updated_at = now() WHERE id = $1", application
    )
    await db.q().execute(
        "INSERT INTO application_events (id, user_id, application_id, type, payload, created_at) "
        "VALUES ($1, $2, $3, 'STAGE_CHANGED', $4, '2026-11-21T01:00:00Z')",
        uuid4(),
        user,
        application,
        {"to": "INTERVIEW"},
    )
    second = await recent_outcomes(db, user)
    assert len(second) == 2
    assert second[0]["stage"] == "INTERVIEW"
    assert second[0]["payload"] == {"to": "INTERVIEW"}


async def test_worker_notes_append_instead_of_overwriting(db):
    from app.harness.personal import worker_notes

    db, made = db
    user = await person(db, made)
    bot = await company_bot(db, user, "A")
    first = await worker_notes.append_worker_note(db, user, "첫 메모", bot_id=bot)
    second = await worker_notes.append_worker_note(db, user, "둘째 메모", bot_id=bot)
    assert first and second and first != second
    notes = await worker_notes.list_worker_notes(db, user, bot_id=bot)
    assert len(notes) == 2
    assert {note["note"] for note in notes} == {"첫 메모", "둘째 메모"}
    assert not hasattr(worker_notes, "update_worker_note")
